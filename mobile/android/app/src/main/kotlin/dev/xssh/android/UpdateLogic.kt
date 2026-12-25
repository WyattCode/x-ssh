package dev.xssh.android

import org.json.JSONArray
import java.io.InputStream
import java.security.MessageDigest
import java.util.regex.Pattern

/**
 * 应用内更新的纯逻辑(不碰 Android API,单测直接在 JVM 上跑)。
 *
 * 更新源 = 本仓库的 GitHub Releases,只认标签 `android-vX.Y.Z` 的正式发布;
 * 安装包与同一次发布里的 `.apk.sha256` 一起下载,校验通过才允许安装。
 * 和桌面版 `src/main/updater.ts` 同一条信任边界:清单和产物都只从本仓库的
 * GitHub Releases 拉,客户端对安装包做 SHA-256 比对 —— 这里没有任何跳过校验的开关。
 */

const val UPDATE_REPO = "WyattCode/x-ssh"
const val UPDATE_API_URL = "https://api.github.com/repos/$UPDATE_REPO/releases?per_page=100"
const val UPDATE_RELEASES_PAGE = "https://github.com/$UPDATE_REPO/releases?q=android"
const val UPDATE_DOWNLOAD_BASE = "https://github.com/$UPDATE_REPO/releases/download"

/** 正式版本号:`主.次.修订`,和桌面版 `package.json` 的版本规则一致。 */
private val SemVerPattern = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$")
private val AndroidTagPattern = Regex("^android-v(\\d+\\.\\d+\\.\\d+)$")
private val Sha256Pattern = Regex("^[0-9a-fA-F]{64}$")

data class SemVer(val major: Int, val minor: Int, val patch: Int) : Comparable<SemVer> {
    override fun compareTo(other: SemVer): Int =
        compareValuesBy(this, other, { it.major }, { it.minor }, { it.patch })

    override fun toString(): String = "$major.$minor.$patch"
}

fun parseSemVer(text: String): SemVer? {
    val m = SemVerPattern.matchEntire(text.trim()) ?: return null
    return SemVer(
        m.groupValues[1].toIntOrNull() ?: return null,
        m.groupValues[2].toIntOrNull() ?: return null,
        m.groupValues[3].toIntOrNull() ?: return null,
    )
}

/** 版本比较:任一方不是 `X.Y.Z` 时返回 null(调用方当检查失败处理,不乱猜)。 */
fun compareVersions(a: String, b: String): Int? {
    val va = parseSemVer(a) ?: return null
    val vb = parseSemVer(b) ?: return null
    return va.compareTo(vb)
}

/**
 * 一次 Android 发布。`sha256` 在检查阶段从同一次发布的 `.apk.sha256` 取回并校验格式;
 * `apkSize` 未知时为 -1(网页兜底拿不到资产大小)。
 */
data class AndroidRelease(
    val version: String,
    val tag: String,
    val apkName: String,
    val apkUrl: String,
    val sha256Url: String,
    val apkSize: Long = -1L,
    val sha256: String = "",
    val notes: String = "",
)

/**
 * 解析 GitHub `GET /repos/{owner}/{repo}/releases` 的 JSON;不是合法 JSON 数组时返回 null
 * (和「合法 JSON、只是没有 Android 发布」的空列表区分开,调用方据此决定是否报错)。
 * 只保留:未 draft、未 prerelease、标签是 `android-vX.Y.Z`、同时带约定命名的
 * `xssh-android-<version>.apk` 和同名 `.sha256` 资产(且已上传完成)的发布。
 */
fun parseGithubReleasesOrNull(json: String): List<AndroidRelease>? {
    val arr = try {
        JSONArray(json)
    } catch (_: Exception) {
        return null
    }
    val out = mutableListOf<AndroidRelease>()
    for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        if (obj.optBoolean("draft", false) || obj.optBoolean("prerelease", false)) continue
        val tag = obj.optString("tag_name")
        val version = AndroidTagPattern.matchEntire(tag)?.groupValues?.get(1) ?: continue
        val assets = obj.optJSONArray("assets") ?: continue
        val expectedApk = "xssh-android-$version.apk"
        val expectedSha = "$expectedApk.sha256"
        var apkUrl = ""
        var apkSize = -1L
        var shaUrl = ""
        for (j in 0 until assets.length()) {
            val a = assets.optJSONObject(j) ?: continue
            // 正在上传 / 未完成的资产不能下载;没有 state 字段的测试数据按可用处理。
            val state = if (a.isNull("state")) "" else a.optString("state")
            if (state.isNotEmpty() && state != "uploaded") continue
            val name = if (a.isNull("name")) "" else a.optString("name")
            val url = if (a.isNull("browser_download_url")) "" else a.optString("browser_download_url")
            if (name.isEmpty() || url.isEmpty()) continue
            if (name == expectedApk) {
                apkUrl = url
                apkSize = a.optLong("size", -1L)
            } else if (name == expectedSha) {
                shaUrl = url
            }
        }
        if (apkUrl.isEmpty() || shaUrl.isEmpty()) continue
        out += AndroidRelease(
            version = version,
            tag = tag,
            apkName = expectedApk,
            apkUrl = apkUrl,
            sha256Url = shaUrl,
            apkSize = apkSize,
            notes = if (obj.isNull("body")) "" else obj.optString("body"),
        )
    }
    return out
}

/** 和 [parseGithubReleasesOrNull] 相同,只是把非法 JSON 也当作空列表。 */
fun parseGithubReleases(json: String): List<AndroidRelease> =
    parseGithubReleasesOrNull(json) ?: emptyList()

/** 从下载文件名 `xssh-android-<version>.apk` 取版本号;其他文件返回 null。 */
fun parseApkVersionFromName(name: String): SemVer? {
    if (!name.startsWith("xssh-android-") || !name.endsWith(".apk")) return null
    return parseSemVer(name.removePrefix("xssh-android-").removeSuffix(".apk"))
}

/** 在发布列表里挑出比当前版本新的最高版本;没有更新返回 null。 */
fun pickLatestUpdate(releases: List<AndroidRelease>, current: String): AndroidRelease? {
    val cur = parseSemVer(current) ?: return null
    return releases
        .mapNotNull { r -> parseSemVer(r.version)?.let { r to it } }
        .filter { it.second > cur }
        .maxByOrNull { it.second }
        ?.first
}

/**
 * API 被限流或翻不到时的网页兜底:从
 * `https://github.com/WyattCode/x-ssh/releases?q=android` 的 HTML 里取标签。
 * 只取链接里的 `android-vX.Y.Z`,保持页面顺序并去重。
 */
fun parseAndroidTagsFromHtml(html: String): List<String> {
    // 只认本仓库的 tag 链接,且版本号后不能紧跟 -beta / .1 之类后缀(否则会拼出不存在的资产地址)。
    val re = Regex("/${Pattern.quote(UPDATE_REPO)}/releases/tag/(android-v\\d+\\.\\d+\\.\\d+)(?![0-9A-Za-z._-])")
    return re.findAll(html).map { it.groupValues[1] }.distinct().toList()
}

/** 按 GitHub Release 的资产命名约定拼出下载地址。 */
fun expectedAssetUrl(downloadBase: String, tag: String, name: String): String =
    "${downloadBase.trimEnd('/')}/$tag/$name"

/** 校验 API 返回的资产地址确实落在预期更新源和预期资产路径上(防止信任边界外的 URL)。 */
fun isAllowedAssetUrl(url: String, downloadBase: String, tag: String, name: String): Boolean =
    url == expectedAssetUrl(downloadBase, tag, name)

/**
 * 按 Release 的命名约定从标签拼出安装包地址(网页兜底路径;API 路径用资产自带的 URL)。
 * 标签必须严格是 `android-vX.Y.Z`,不接受任意字符串拼 URL。
 */
fun releaseFromTag(tag: String, downloadBase: String = UPDATE_DOWNLOAD_BASE): AndroidRelease? {
    val version = AndroidTagPattern.matchEntire(tag)?.groupValues?.get(1) ?: return null
    val apkName = "xssh-android-$version.apk"
    val url = expectedAssetUrl(downloadBase, tag, apkName)
    return AndroidRelease(
        version = version,
        tag = tag,
        apkName = apkName,
        apkUrl = url,
        sha256Url = "$url.sha256",
    )
}

/**
 * 解析 `.sha256` 文件(格式:`<64 位十六进制>  <文件名>`,和 `sha256sum` 一致)。
 * 第一行第一个词必须是 64 位十六进制;不合格返回 null(调用方拒绝安装)。
 */
fun parseSha256(text: String): String? {
    val line = text.removePrefix("\uFEFF").lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: return null
    val token = line.split(Regex("\\s+")).firstOrNull() ?: return null
    return if (Sha256Pattern.matches(token)) token.lowercase() else null
}

fun sha256Hex(input: InputStream): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(64 * 1024)
    while (true) {
        val n = input.read(buf)
        if (n < 0) break
        digest.update(buf, 0, n)
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

/**
 * HTTP 失败 → 稳定错误码(界面按当前语言取文案)。
 * 403 不一概当限流:GitHub 的限流 403 会带 `x-ratelimit-remaining: 0` 或 "rate limit" 文本。
 */
fun classifyHttpError(status: Int, rateRemaining: String?, body: String = ""): String {
    val limited = status == 429 ||
        rateRemaining?.trim() == "0" ||
        body.contains("rate limit", ignoreCase = true)
    return when {
        limited -> "update-rate-limited"
        status == 404 -> "update-bad-release"
        else -> "update-check-failed"
    }
}
