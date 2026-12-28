// Invoke with node; do not add a hashbang. Vitest imports this module, and Vite 5
// misparses a hashbang followed by CRLF on Windows.
// Retry only the GitHub-hosted macOS runner acquisition failure seen in CI:
// the job was cancelled before checkout, with no runner and no executed steps.
// Real build failures and user cancellation never match the required annotations.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'

export const RUNNER_ACQUISITION_MESSAGE =
  'The job was not acquired by Runner of type hosted even after multiple attempts'
export const MAC_CAPACITY_MESSAGE =
  'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.'

const API_ROOT = 'https://api.github.com'
const defaultSleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))

export function runExclusionReason({ run, attempt, repository, maxAttempts }) {
  if (run?.name !== 'CI') return `Not the CI workflow: ${run?.name ?? 'missing run'}`
  if (!['push', 'workflow_dispatch'].includes(run.event)) {
    return `Event ${run.event ?? 'unknown'} is not eligible for automatic retry`
  }
  if (run.repository?.full_name !== repository || run.repository.fork !== false) {
    return 'Repository mismatch or fork'
  }
  if (run.head_repository?.full_name !== repository || run.head_repository.fork !== false) {
    return 'Head repository mismatch or fork'
  }
  if (run.run_attempt !== attempt) {
    return `Run moved to attempt ${run.run_attempt}; refusing to retry stale attempt ${attempt}`
  }
  if (run.status !== 'completed') return `Run is still ${run.status}`
  if (attempt >= maxAttempts) return `Attempt ${attempt} reached the limit of ${maxAttempts}`
  return ''
}

export function isRunnerAcquisitionFailure(job, annotations) {
  if (
    job?.name !== 'release-mac' ||
    job.status !== 'completed' ||
    job.conclusion !== 'cancelled' ||
    job.runner_id ||
    job.runner_name ||
    !Array.isArray(job.steps) ||
    job.steps.length !== 0
  ) {
    return false
  }
  const messages = new Set((annotations ?? []).map(annotation => annotation?.message))
  return messages.has(RUNNER_ACQUISITION_MESSAGE) && messages.has(MAC_CAPACITY_MESSAGE)
}

export function checkRunAnnotationsPath(job, repository) {
  try {
    const url = new URL(job?.check_run_url)
    const prefix = `/repos/${repository}/check-runs/`
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'api.github.com' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.startsWith(prefix)
    ) {
      return ''
    }
    const id = url.pathname.slice(prefix.length)
    return /^\d+$/.test(id) ? `/check-runs/${id}/annotations` : ''
  } catch {
    return ''
  }
}

export function retryDecision({ run, attempt, repository, maxAttempts, job, annotations }) {
  const excluded = runExclusionReason({ run, attempt, repository, maxAttempts })
  if (excluded) return { retry: false, reason: excluded }
  if (!isRunnerAcquisitionFailure(job, annotations)) {
    return {
      retry: false,
      reason: 'release-mac is not the exact zero-step hosted-runner acquisition failure'
    }
  }
  return {
    retry: true,
    reason: `Attempt ${attempt}/${maxAttempts} lost its hosted macOS runner before starting; retry is eligible`
  }
}

async function request({ fetchImpl, token, repository, path, method = 'GET', body }) {
  const response = await fetchImpl(`${API_ROOT}/repos/${repository}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  const text = await response.text()
  let data
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`GitHub API ${method} ${path} returned invalid JSON`)
    }
  }
  if (!response.ok) {
    throw new Error(
      `GitHub API ${method} ${path} failed (${response.status}): ${data?.message ?? text ?? 'unknown error'}`
    )
  }
  return { status: response.status, data }
}

export async function retryMacRunner({
  token,
  repository,
  runId,
  runAttempt,
  maxAttempts = 3,
  backoffMs = 60_000,
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  logger = console
}) {
  if (!token) throw new Error('GH_TOKEN is required')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '')) {
    throw new Error('GITHUB_REPOSITORY must be owner/repo')
  }
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error('CI_RUN_ID must be a positive integer')
  if (!Number.isSafeInteger(runAttempt) || runAttempt <= 0) {
    throw new Error('CI_RUN_ATTEMPT must be a positive integer')
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 50) {
    throw new Error('MAX_ATTEMPTS must be an integer from 1 to 50')
  }
  if (!Number.isFinite(backoffMs) || backoffMs < 0) throw new Error('Retry backoff must be non-negative')
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable')

  const call = (path, options = {}) => request({ fetchImpl, token, repository, path, ...options })
  const context = { attempt: runAttempt, repository, maxAttempts }
  const { data: run } = await call(`/actions/runs/${runId}`)
  const excluded = runExclusionReason({ run, ...context })
  if (excluded) {
    logger.log(excluded)
    return { retry: false, reason: excluded }
  }

  const { data: jobData } = await call(
    `/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100`
  )
  const macJobs = (jobData?.jobs ?? []).filter(job => job.name === 'release-mac')
  if (macJobs.length !== 1) {
    const reason = `Expected one release-mac job, found ${macJobs.length}`
    logger.log(reason)
    return { retry: false, reason }
  }
  const job = macJobs[0]
  const annotationsPath = checkRunAnnotationsPath(job, repository)
  if (!annotationsPath) {
    const reason = 'release-mac has no valid same-repository check_run_url'
    logger.log(reason)
    return { retry: false, reason }
  }
  const { data: annotations } = await call(annotationsPath)
  const decision = retryDecision({ run, ...context, job, annotations })
  logger.log(decision.reason)
  if (!decision.retry) return decision

  if (backoffMs > 0) {
    logger.log(`Waiting ${backoffMs / 1000}s before requesting attempt ${runAttempt + 1}`)
    await sleepImpl(backoffMs)
  }

  // A duplicate workflow_run delivery must not rerun an older attempt after a
  // human or another controller has already moved the run forward.
  const { data: currentRun } = await call(`/actions/runs/${runId}`)
  const staleReason = runExclusionReason({ run: currentRun, ...context })
  if (staleReason) {
    logger.log(staleReason)
    return { retry: false, reason: staleReason }
  }

  const { status } = await call(`/actions/jobs/${job.id}/rerun`, { method: 'POST', body: {} })
  if (status !== 201) throw new Error(`Unexpected rerun response status ${status}`)
  const reason = `Requested release-mac rerun for CI run ${runId}, attempt ${runAttempt + 1}`
  logger.log(reason)
  return { retry: true, reason }
}

async function main() {
  await retryMacRunner({
    token: process.env.GH_TOKEN,
    repository: process.env.GITHUB_REPOSITORY,
    runId: Number(process.env.CI_RUN_ID),
    runAttempt: Number(process.env.CI_RUN_ATTEMPT),
    maxAttempts: Number(process.env.MAX_ATTEMPTS ?? '3'),
    backoffMs: Number(process.env.RETRY_BACKOFF_SECONDS ?? '60') * 1000
  })
}

const invokedAsMain = process.argv[1]
  ? import.meta.url === pathToFileURL(resolve(process.argv[1])).href
  : false
if (invokedAsMain) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
