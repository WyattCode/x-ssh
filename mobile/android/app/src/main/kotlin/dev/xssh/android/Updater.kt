package dev.xssh.android

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * 应用内更新:检查本仓库 GitHub Releases 的 `android-vX.Y.Z` → 下载 APK → 校验 SHA-256 → 交给系统安装器。
 *
 * Android 不允许普通应用静默替换自己:安装这一步一定会弹系统的确认页(「安装未知应用」权限也要用户点)。
 * 因此这里的「自动」= 启动时自动检查(默认开,24 小时最多一次);发现新版本后用户点下载,
 * 下载过程在后台线程完成并校验 SHA-256,用户只需在系统安装页点一下「安装」。
 *
 * 和桌面版 `src/main/updater.ts` 一样:
 * - 更新源固定为本仓库的 GitHub Releases;只有可调试包能通过 SharedPreferences `xssh_update_debug`
 *   的 `feed_base` 覆盖(本机联调用),正式包一律忽略(避免把更新源变成任意代码入口)。
 * - 校验文件 `.apk.sha256` 与安装包同属一次 Release;校验不过就删掉临时文件并报错,绝不落成可安装文件。
 */
sealed interface UpdateState {
    data object Idle : UpdateState
    data object Checking : UpdateState
    data class Fresh(val current: String) : UpdateState
    data class Available(val release: AndroidRelease, val current: String) : UpdateState
    data class Downloading(
        val release: AndroidRelease,
        val current: String,
        val done: Long,
        val total: Long,
    ) : UpdateState
    data class Downloaded(val release: AndroidRelease, val current: String, val path: String) : UpdateState
    data class Failed(
        val code: String,
        val duringDownload: Boolean = false,
        val release: AndroidRelease? = null,
    ) : UpdateState
}

/** 内部失败:只带稳定机器码,原始异常 / HTTP 详情只进日志。 */
private class UpdateFailure(val code: String) : Exception(code)

internal data class UpdateEndpoints(
    val apiUrl: String,
    val releasesPageUrl: String,
    val downloadBase: String,
)

/** 更新源。只有可调试包能改(本机联调 / 自动化用),正式包固定走本仓库 GitHub Releases。 */
internal fun updateEndpoints(context: Context): UpdateEndpoints {
    val debuggable = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
    val override = if (debuggable) {
        context.getSharedPreferences("xssh_update_debug", Context.MODE_PRIVATE)
            .getString("feed_base", null)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
    } else null
    if (override != null) {
        val base = override.trimEnd('/')
        return UpdateEndpoints(
            apiUrl = "$base/releases",
            releasesPageUrl = "$base/releases-page",
            downloadBase = "$base/download",
        )
    }
    return UpdateEndpoints(UPDATE_API_URL, UPDATE_RELEASES_PAGE, UPDATE_DOWNLOAD_BASE)
}

object AppUpdater {
    private const val TAG = "XsshUpdate"
    private const val PREFS = "xssh_ui"
    private const val KEY_AUTO = "autoUpdateCheck"
    private const val KEY_LAST_CHECK = "lastUpdateCheckAt"
    private const val CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000L
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000
    private const val MAX_TEXT_BYTES = 2 * 1024 * 1024
    private const val PROGRESS_STEP_MS = 100L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow<UpdateState>(UpdateState.Idle)
    val state: StateFlow<UpdateState> = _state.asStateFlow()
    private var checkJob: Job? = null
    private var downloadJob: Job? = null
    /** 最近一次发现的可用更新;下载失败后「重试下载」还要用它(失败状态只带 release 给界面显示)。 */
    private var lastAvailable: UpdateState.Available? = null
    /** 启动静默检查发现了新版本时记下版本号,由界面取走弹一次提示(手动检查不弹,设置页里已有状态)。 */
    private var autoNotice: String? = null

    /** 当前安装包的 versionName;取不到时退回 0.0.0(只会让检查失败,不会误判有更新)。 */
    fun currentVersion(context: Context): String = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName
            ?.takeIf { it.isNotBlank() } ?: "0.0.0"
    } catch (_: Exception) {
        "0.0.0"
    }

    /** 启动时调用一次:读取自动检查设置,到点(24h)就静默检查。 */
    fun init(context: Context) {
        autoCheckIfDue(context)
    }

    fun autoCheckEnabled(context: Context): Boolean =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_AUTO, true)

    fun setAutoCheck(context: Context, enabled: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_AUTO, enabled).apply()
    }

    private fun lastCheckAt(context: Context): Long =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(KEY_LAST_CHECK, 0L)

    private fun markChecked(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply()
    }

    /** 界面取走「启动自动检查发现新版本」的一次性提示;没有就返回 null。 */
    fun consumeAutoNotice(): String? {
        val s = _state.value
        if (s !is UpdateState.Available && s !is UpdateState.Downloaded) {
            autoNotice = null
            return null
        }
        val v = autoNotice
        autoNotice = null
        return v
    }

    fun autoCheckIfDue(context: Context) {
        if (!autoCheckEnabled(context)) return
        val now = System.currentTimeMillis()
        if (now - lastCheckAt(context) < CHECK_INTERVAL_MS) return
        when (_state.value) {
            is UpdateState.Checking, is UpdateState.Downloading,
            is UpdateState.Available, is UpdateState.Downloaded -> return
            else -> Unit
        }
        check(context, manual = false)
    }

    /** 手动 / 自动检查。自动检查失败保持静默(回到 Idle);手动检查把错误码显示出来。 */
    fun check(context: Context, manual: Boolean = true) {
        if (checkJob?.isActive == true) return
        if (_state.value is UpdateState.Downloading) return
        val appContext = context.applicationContext
        lastAvailable = null
        autoNotice = null
        checkJob = scope.launch {
            _state.value = UpdateState.Checking
            try {
                val release = withContext(Dispatchers.IO) { fetchLatestRelease(appContext) }
                val cur = currentVersion(appContext)
                if (parseSemVer(cur) == null) throw UpdateFailure("update-check-failed")
                if (release == null) {
                    _state.value = UpdateState.Fresh(cur)
                } else {
                    // 校验已下载文件要读整个 APK(十几 MB),放 IO 线程,别卡主线程。
                    val existing = withContext(Dispatchers.IO) {
                        val file = downloadedFile(appContext, release)
                        if (file.isFile && fileMatchesSha(file, release.sha256)) {
                            file
                        } else {
                            if (file.exists()) file.delete()
                            null
                        }
                    }
                    if (!manual) autoNotice = release.version
                    if (existing != null) {
                        _state.value = UpdateState.Downloaded(release, cur, existing.absolutePath)
                    } else {
                        val available = UpdateState.Available(release, cur)
                        lastAvailable = available
                        _state.value = available
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: UpdateFailure) {
                Log.w(TAG, "update check failed: ${e.code}")
                _state.value = if (manual) UpdateState.Failed(e.code, duringDownload = false) else UpdateState.Idle
            } catch (e: Exception) {
                Log.w(TAG, "update check failed: ${e.javaClass.simpleName}")
                _state.value = if (manual) UpdateState.Failed("update-check-failed", duringDownload = false) else UpdateState.Idle
            } finally {
                markChecked(appContext)
                checkJob = null
            }
        }
    }

    /** 开始下载当前「发现新版本」的 APK;进度通过 [state] 广播。 */
    fun download(context: Context) {
        val st = _state.value
        if (st is UpdateState.Downloaded || st is UpdateState.Downloading || st is UpdateState.Checking) return
        val available = (st as? UpdateState.Available) ?: lastAvailable ?: return
        if (downloadJob?.isActive == true) return
        val appContext = context.applicationContext
        val release = available.release
        val cur = available.current
        val userAgent = "X-SSH-Android/$cur"
        downloadJob = scope.launch {
            val dir = File(appContext.filesDir, "updates").apply { mkdirs() }
            val dest = File(dir, release.apkName)
            val part = File(dir, release.apkName + ".part")
            try {
                // 只留当前这一版:旧版本下载过的安装包 / 残留的 .part 一并清掉,不越积越多。
                withContext(Dispatchers.IO) {
                    dir.listFiles()?.forEach { f ->
                        if (f.name != dest.name && f.name != part.name) runCatching { f.delete() }
                    }
                }
                _state.value = UpdateState.Downloading(release, cur, 0L, release.apkSize.coerceAtLeast(0))
                val path = withContext(Dispatchers.IO) {
                    downloadApk(
                        url = release.apkUrl,
                        part = part,
                        expectedSha = release.sha256,
                        userAgent = userAgent,
                        knownSize = release.apkSize,
                    ) { done, total ->
                        _state.value = UpdateState.Downloading(release, cur, done, total)
                    }
                    // 校验通过后才把 .part 改名成正式文件(同目录 rename 是原子的)。
                    if (dest.exists()) dest.delete()
                    if (!part.renameTo(dest)) {
                        part.copyTo(dest, overwrite = true)
                        part.delete()
                    }
                    dest.absolutePath
                }
                _state.value = UpdateState.Downloaded(release, cur, path)
            } catch (e: CancellationException) {
                part.delete()
                if (_state.value is UpdateState.Downloading) {
                    val available = UpdateState.Available(release, cur)
                    lastAvailable = available
                    _state.value = available
                }
                throw e
            } catch (e: UpdateFailure) {
                part.delete()
                Log.w(TAG, "update download failed: ${e.code}")
                _state.value = UpdateState.Failed(e.code, duringDownload = true, release = release)
            } catch (e: Exception) {
                part.delete()
                Log.w(TAG, "update download failed: ${e.javaClass.simpleName}")
                _state.value = UpdateState.Failed("update-download-failed", duringDownload = true, release = release)
            } finally {
                downloadJob = null
            }
        }
    }

    fun cancelDownload() {
        downloadJob?.cancel()
    }

    /** 已下载好的安装包;状态不是 Downloaded 或文件没了返回 null。 */
    fun downloadedApk(): File? {
        val s = _state.value as? UpdateState.Downloaded ?: return null
        return File(s.path).takeIf { it.isFile }
    }

    /** 系统是否允许本应用请求安装 APK(「安装未知应用」开关)。 */
    fun canInstall(context: Context): Boolean =
        context.packageManager.canRequestPackageInstalls()

    /** 打开系统的「安装未知应用」授权页(用户回来后再点安装)。 */
    fun openInstallPermission(context: Context) {
        try {
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "could not open install permission settings: ${e.javaClass.simpleName}")
        }
    }

    /** 把已校验的 APK 交给系统安装器;权限不足或打不开返回 false。 */
    fun install(context: Context): Boolean {
        val file = downloadedApk() ?: return false
        if (!canInstall(context)) return false
        return try {
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            true
        } catch (e: Exception) {
            Log.w(TAG, "could not launch installer: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun downloadedFile(context: Context, release: AndroidRelease): File =
        File(File(context.filesDir, "updates"), release.apkName)

    private fun fetchLatestRelease(context: Context): AndroidRelease? {
        val ep = updateEndpoints(context)
        val userAgent = "X-SSH-Android/${currentVersion(context)}"
        Log.i(TAG, "checking ${ep.apiUrl}")
        var releases: List<AndroidRelease>? = null
        var apiFailure: String? = null
        try {
            val json = httpGetText(ep.apiUrl, userAgent, "application/vnd.github+json")
            releases = parseGithubReleases(json)
        } catch (e: UpdateFailure) {
            apiFailure = e.code
        }
        // API 被限流 / 失败 / 翻不到 Android 发布时,退回 releases 网页(和桌面版一样绕开 api.github.com)。
        if (releases.isNullOrEmpty()) {
            try {
                val html = httpGetText(ep.releasesPageUrl, userAgent, "text/html")
                val tags = parseAndroidTagsFromHtml(html)
                val fromPage = tags.mapNotNull { releaseFromTag(it, ep.downloadBase) }
                if (fromPage.isNotEmpty()) releases = fromPage
                else if (releases == null) throw UpdateFailure(apiFailure ?: "update-check-failed")
            } catch (e: UpdateFailure) {
                throw UpdateFailure(apiFailure ?: e.code)
            }
        }
        val cur = currentVersion(context)
        val best = pickLatestUpdate(releases, cur) ?: return null
        val shaText = httpGetText(best.sha256Url, userAgent, "text/plain")
        val sha = parseSha256(shaText) ?: throw UpdateFailure("update-bad-release")
        return best.copy(sha256 = sha)
    }

    private fun openConnection(url: String, userAgent: String, accept: String?): HttpURLConnection {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = CONNECT_TIMEOUT_MS
        conn.readTimeout = READ_TIMEOUT_MS
        conn.instanceFollowRedirects = true
        conn.setRequestProperty("User-Agent", userAgent)
        if (accept != null) conn.setRequestProperty("Accept", accept)
        return conn
    }

    private fun httpGetText(url: String, userAgent: String, accept: String?): String {
        var conn: HttpURLConnection? = null
        try {
            conn = openConnection(url, userAgent, accept)
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                val remaining = conn.getHeaderField("x-ratelimit-remaining")
                val body = try {
                    conn.errorStream?.bufferedReader()?.use { it.readText().take(4096) } ?: ""
                } catch (_: Exception) {
                    ""
                }
                throw UpdateFailure(classifyHttpError(code, remaining, body))
            }
            val bytes = conn.inputStream.use { readLimited(it, MAX_TEXT_BYTES) }
            return bytes.toString(Charsets.UTF_8)
        } catch (e: UpdateFailure) {
            throw e
        } catch (e: IOException) {
            Log.w(TAG, "GET failed: ${e.javaClass.simpleName}: ${e.message}")
            throw UpdateFailure("update-network")
        } finally {
            conn?.disconnect()
        }
    }

    private fun readLimited(input: InputStream, max: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (out.size() + n > max) throw UpdateFailure("update-check-failed")
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    private suspend fun downloadApk(
        url: String,
        part: File,
        expectedSha: String,
        userAgent: String,
        knownSize: Long,
        onProgress: (Long, Long) -> Unit,
    ) {
        var conn: HttpURLConnection? = null
        try {
            conn = openConnection(url, userAgent, "application/octet-stream")
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                throw UpdateFailure("update-download-failed")
            }
            val headerLength = conn.contentLengthLong
            val total = if (headerLength > 0) headerLength else knownSize.coerceAtLeast(0)
            val parent = part.parentFile
            if (parent != null && total > 0 && parent.usableSpace < total + 1_048_576L) {
                throw UpdateFailure("update-no-space")
            }
            val digest = MessageDigest.getInstance("SHA-256")
            var done = 0L
            var lastReport = 0L
            conn.inputStream.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        digest.update(buf, 0, n)
                        done += n
                        val now = System.currentTimeMillis()
                        if (now - lastReport >= PROGRESS_STEP_MS || (total > 0 && done >= total)) {
                            lastReport = now
                            onProgress(done, total)
                        }
                    }
                }
            }
            onProgress(done, total)
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actual.equals(expectedSha, ignoreCase = true)) {
                throw UpdateFailure("update-sha-mismatch")
            }
        } catch (e: UpdateFailure) {
            throw e
        } catch (e: IOException) {
            val msg = e.message.orEmpty()
            val code = if (msg.contains("ENOSPC", ignoreCase = true) || msg.contains("No space left", ignoreCase = true)) {
                "update-no-space"
            } else {
                "update-download-failed"
            }
            throw UpdateFailure(code)
        } finally {
            conn?.disconnect()
        }
    }

    private fun fileMatchesSha(file: File, sha: String): Boolean {
        if (sha.isEmpty() || !file.isFile) return false
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    digest.update(buf, 0, n)
                }
            }
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            actual.equals(sha, ignoreCase = true)
        } catch (_: Exception) {
            false
        }
    }
}
