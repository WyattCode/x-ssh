import { describe, expect, it, vi } from 'vitest'
import {
  MAC_CAPACITY_MESSAGE,
  RUNNER_ACQUISITION_MESSAGE,
  checkRunAnnotationsPath,
  isRunnerAcquisitionFailure,
  retryDecision,
  retryMacRunner
} from '../scripts/retry-mac-runner.mjs'

const repository = 'WyattCode/x-ssh'
const run = {
  name: 'CI',
  event: 'push',
  status: 'completed',
  run_attempt: 1,
  repository: { full_name: repository, fork: false },
  head_repository: { full_name: repository, fork: false }
}
const job = {
  id: 99,
  check_run_url: `https://api.github.com/repos/${repository}/check-runs/100`,
  name: 'release-mac',
  status: 'completed',
  conclusion: 'cancelled',
  runner_id: 0,
  runner_name: '',
  steps: []
}
const annotations = [
  { message: RUNNER_ACQUISITION_MESSAGE },
  { message: MAC_CAPACITY_MESSAGE }
]

function decision(overrides = {}) {
  return retryDecision({
    run,
    attempt: 1,
    repository,
    maxAttempts: 3,
    job,
    annotations,
    ...overrides
  })
}

function response(status: number, data?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (data === undefined ? '' : JSON.stringify(data))
  }
}

describe('macOS runner retry decision', () => {
  it('accepts only the documented zero-step capacity cancellation', () => {
    expect(decision()).toMatchObject({ retry: true })
    expect(isRunnerAcquisitionFailure(job, annotations)).toBe(true)
  })

  it('uses a validated check_run_url independently of the job ID', () => {
    expect(checkRunAnnotationsPath(job, repository)).toBe('/check-runs/100/annotations')
    expect(
      checkRunAnnotationsPath(
        { ...job, check_run_url: `https://example.com/repos/${repository}/check-runs/100` },
        repository
      )
    ).toBe('')
  })

  it('does not retry a real build failure', () => {
    expect(
      decision({ job: { ...job, conclusion: 'failure', runner_id: 123, steps: [{ name: 'Build' }] } })
        .retry
    ).toBe(false)
  })

  it('does not retry user cancellation or a missing capacity annotation', () => {
    expect(decision({ annotations: [{ message: 'The run was canceled by WyattCode' }] }).retry).toBe(false)
    expect(decision({ annotations: [annotations[0]] }).retry).toBe(false)
  })

  it('does not retry beyond the attempt limit or for untrusted event sources', () => {
    expect(decision({ run: { ...run, run_attempt: 3 }, attempt: 3 }).retry).toBe(false)
    expect(decision({ run: { ...run, event: 'pull_request' } }).retry).toBe(false)
    expect(decision({ run: { ...run, repository: { full_name: 'fork/x-ssh' } } }).retry).toBe(false)
    expect(
      decision({ run: { ...run, repository: { full_name: repository, fork: true } } }).retry
    ).toBe(false)
    expect(
      decision({
        run: { ...run, head_repository: { full_name: repository, fork: true } }
      }).retry
    ).toBe(false)
  })
})

describe('macOS runner retry API flow', () => {
  it('rechecks the attempt and reruns only release-mac', async () => {
    const calls: Array<{ url: string; options?: { method?: string } }> = []
    const fetchImpl = vi.fn(async (url: string, options?: { method?: string }) => {
      calls.push({ url, options })
      if (url.endsWith('/actions/runs/42')) return response(200, run)
      if (url.includes('/actions/runs/42/attempts/1/jobs')) return response(200, { jobs: [job] })
      if (url.endsWith('/check-runs/100/annotations')) return response(200, annotations)
      if (url.endsWith('/actions/jobs/99/rerun')) return response(201)
      throw new Error(`Unexpected URL ${url}`)
    })
    const sleepImpl = vi.fn(async () => {})

    const result = await retryMacRunner({
      token: 'token',
      repository,
      runId: 42,
      runAttempt: 1,
      backoffMs: 1000,
      fetchImpl,
      sleepImpl,
      logger: { log: () => {} }
    })

    expect(result.retry).toBe(true)
    expect(sleepImpl).toHaveBeenCalledWith(1000)
    expect(calls.filter(call => call.options?.method === 'POST')).toHaveLength(1)
    expect(calls.some(call => call.url === `https://api.github.com/repos/${repository}/check-runs/100/annotations`)).toBe(true)
    expect(calls.at(-1)?.url).toBe(`https://api.github.com/repos/${repository}/actions/jobs/99/rerun`)
  })

  it('does not issue a rerun when the attempt changes during backoff', async () => {
    let runReads = 0
    const fetchImpl = vi.fn(async (url: string, options?: { method?: string }) => {
      if (url.endsWith('/actions/runs/42')) {
        runReads += 1
        return response(
          200,
          runReads === 1 ? run : { ...run, run_attempt: 2, status: 'in_progress' }
        )
      }
      if (url.includes('/actions/runs/42/attempts/1/jobs')) return response(200, { jobs: [job] })
      if (url.endsWith('/check-runs/100/annotations')) return response(200, annotations)
      if (options?.method === 'POST') throw new Error('stale attempt must not be rerun')
      throw new Error(`Unexpected URL ${url}`)
    })

    const result = await retryMacRunner({
      token: 'token',
      repository,
      runId: 42,
      runAttempt: 1,
      backoffMs: 1,
      fetchImpl,
      sleepImpl: async () => {},
      logger: { log: () => {} }
    })

    expect(result.retry).toBe(false)
    expect(result.reason).toContain('stale attempt')
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })
})
