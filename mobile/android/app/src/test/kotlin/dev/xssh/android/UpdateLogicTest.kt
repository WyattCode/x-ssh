package dev.xssh.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateLogicTest {

    @Test
    fun `versions compare numerically`() {
        assertEquals(0, compareVersions("0.3.0", "0.3.0"))
        assertTrue(compareVersions("0.3.1", "0.3.0")!! > 0)
        assertTrue(compareVersions("0.10.0", "0.9.9")!! > 0)
        assertTrue(compareVersions("1.0.0", "0.99.99")!! > 0)
        assertTrue(compareVersions("0.3.0", "0.3.1")!! < 0)
        assertNull(compareVersions("0.3", "0.3.0"))
        assertNull(compareVersions("v0.3.0", "0.3.0"))
        assertNull(compareVersions("0.3.0-beta", "0.3.0"))
    }

    @Test
    fun `parseGithubReleases keeps only published android releases with apk and checksum`() {
        val json = """
            [
              {
                "tag_name": "v0.8.9",
                "draft": false,
                "prerelease": false,
                "body": "desktop",
                "assets": [
                  {"name": "X-SSH-Setup-0.8.9.exe", "size": 81790295, "browser_download_url": "https://example.test/desktop.exe"}
                ]
              },
              {
                "tag_name": "android-v0.3.0",
                "draft": false,
                "prerelease": false,
                "body": "android notes",
                "assets": [
                  {"name": "xssh-android-0.3.0.apk.sha256", "size": 89, "browser_download_url": "https://example.test/0.3.0.apk.sha256"},
                  {"name": "xssh-android-0.3.0.apk", "size": 14058909, "browser_download_url": "https://example.test/0.3.0.apk"}
                ]
              },
              {
                "tag_name": "android-v0.4.0",
                "draft": true,
                "prerelease": false,
                "assets": [
                  {"name": "xssh-android-0.4.0.apk", "size": 1, "browser_download_url": "https://example.test/0.4.0.apk"},
                  {"name": "xssh-android-0.4.0.apk.sha256", "size": 1, "browser_download_url": "https://example.test/0.4.0.apk.sha256"}
                ]
              },
              {
                "tag_name": "android-v0.5.0",
                "draft": false,
                "prerelease": true,
                "assets": [
                  {"name": "xssh-android-0.5.0.apk", "size": 1, "browser_download_url": "https://example.test/0.5.0.apk"},
                  {"name": "xssh-android-0.5.0.apk.sha256", "size": 1, "browser_download_url": "https://example.test/0.5.0.apk.sha256"}
                ]
              },
              {
                "tag_name": "android-v0.2.2",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {"name": "xssh-android-0.2.2.apk", "size": 2, "browser_download_url": "https://example.test/0.2.2.apk"}
                ]
              }
            ]
        """.trimIndent()
        val list = parseGithubReleases(json)
        assertEquals(1, list.size)
        val r = list[0]
        assertEquals("0.3.0", r.version)
        assertEquals("android-v0.3.0", r.tag)
        assertEquals("xssh-android-0.3.0.apk", r.apkName)
        assertEquals("https://example.test/0.3.0.apk", r.apkUrl)
        assertEquals("https://example.test/0.3.0.apk.sha256", r.sha256Url)
        assertEquals(14058909L, r.apkSize)
        assertEquals("android notes", r.notes)
    }

    @Test
    fun `pickLatestUpdate chooses the highest newer version regardless of list order`() {
        val releases = listOf(
            release("0.3.0"),
            release("0.9.0"),
            release("0.10.0"),
            release("0.2.9"),
        )
        assertEquals("0.10.0", pickLatestUpdate(releases, "0.3.0")?.version)
        assertEquals("0.10.0", pickLatestUpdate(releases, "0.9.9")?.version)
        assertNull(pickLatestUpdate(releases, "0.10.0"))
        assertNull(pickLatestUpdate(releases, "1.0.0"))
        // 当前版本解析不了时不猜「有更新」。
        assertNull(pickLatestUpdate(releases, "dev"))
    }

    @Test
    fun `html fallback extracts android tags and ignores desktop ones`() {
        val html = """
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.3.0">Android 0.3.0</a>
            <a href="/WyattCode/x-ssh/releases/tag/v0.8.9">v0.8.9</a>
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.2.2">Android 0.2.2</a>
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.3.0">again</a>
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.2.1">Android 0.2.1</a>
        """.trimIndent()
        assertEquals(
            listOf("android-v0.3.0", "android-v0.2.2", "android-v0.2.1"),
            parseAndroidTagsFromHtml(html),
        )
    }

    @Test
    fun `releaseFromTag builds the conventional asset urls and rejects bad tags`() {
        val r = releaseFromTag("android-v0.3.0", "https://mirror.test/releases/download/")
        assertNotNull(r)
        assertEquals("0.3.0", r!!.version)
        assertEquals("xssh-android-0.3.0.apk", r.apkName)
        assertEquals("https://mirror.test/releases/download/android-v0.3.0/xssh-android-0.3.0.apk", r.apkUrl)
        assertEquals("https://mirror.test/releases/download/android-v0.3.0/xssh-android-0.3.0.apk.sha256", r.sha256Url)
        assertNull(releaseFromTag("android-v0.3.0/../evil"))
        assertNull(releaseFromTag("v0.3.0"))
    }

    @Test
    fun `sha256 file parsing accepts checksum lines and rejects junk`() {
        val hash = "49b3eb7d2ebf421139c57c66c4295ddd7a707677c47fe996b6241358b3d20d87"
        assertEquals(hash, parseSha256("$hash  xssh-android-0.3.0.apk\n"))
        assertEquals(hash, parseSha256("${hash.uppercase()}  file.apk"))
        assertEquals(hash, parseSha256("\uFEFF$hash  file.apk"))
        assertNull(parseSha256(""))
        assertNull(parseSha256("not a hash"))
        assertNull(parseSha256(hash.dropLast(1)))
        assertNull(parseSha256("z".repeat(64)))
    }

    @Test
    fun `sha256Hex matches the standard test vector`() {
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            sha256Hex("abc".toByteArray().inputStream()),
        )
    }

    @Test
    fun `http failures map to stable codes`() {
        assertEquals("update-rate-limited", classifyHttpError(403, "0"))
        assertEquals("update-rate-limited", classifyHttpError(429, "10"))
        assertEquals("update-rate-limited", classifyHttpError(403, null, "API rate limit exceeded"))
        assertEquals("update-check-failed", classifyHttpError(403, "59"))
        assertEquals("update-bad-release", classifyHttpError(404, "59"))
        assertEquals("update-check-failed", classifyHttpError(500, "59"))
    }

    @Test
    fun `malformed release json yields an empty list instead of throwing`() {
        assertTrue(parseGithubReleases("not json").isEmpty())
        assertTrue(parseGithubReleases("{}").isEmpty())
        assertTrue(parseGithubReleases("[]").isEmpty())
        assertNull(parseGithubReleasesOrNull("not json"))
        assertNull(parseGithubReleasesOrNull("{}"))
        assertEquals(emptyList<AndroidRelease>(), parseGithubReleasesOrNull("[]"))
    }

    @Test
    fun `release assets must use the conventional apk and sha256 names and be uploaded`() {
        fun json(apkName: String, shaName: String, apkState: String = "uploaded") = """
            [
              {
                "tag_name": "android-v0.3.0",
                "draft": false,
                "prerelease": false,
                "body": null,
                "assets": [
                  {"name": "$apkName", "state": "$apkState", "size": 10, "browser_download_url": "https://example.test/apk"},
                  {"name": "$shaName", "state": "uploaded", "size": 1, "browser_download_url": "https://example.test/sha"}
                ]
              }
            ]
        """.trimIndent()

        assertEquals(1, parseGithubReleases(json("xssh-android-0.3.0.apk", "xssh-android-0.3.0.apk.sha256")).size)
        assertTrue(parseGithubReleases(json("other.apk", "other.apk.sha256")).isEmpty())
        assertTrue(parseGithubReleases(json("xssh-android-0.3.0.apk", "other.apk.sha256")).isEmpty())
        assertTrue(parseGithubReleases(json("xssh-android-0.3.0.apk", "xssh-android-0.3.0.apk.sha256", "starter")).isEmpty())
        assertEquals("", parseGithubReleases(json("xssh-android-0.3.0.apk", "xssh-android-0.3.0.apk.sha256"))[0].notes)

        val nullUrl = """
            [
              {
                "tag_name": "android-v0.3.0",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {"name": "xssh-android-0.3.0.apk", "state": "uploaded", "browser_download_url": null},
                  {"name": "xssh-android-0.3.0.apk.sha256", "state": "uploaded", "browser_download_url": "https://example.test/sha"}
                ]
              }
            ]
        """.trimIndent()
        assertTrue(parseGithubReleases(nullUrl).isEmpty())
    }

    @Test
    fun `html fallback ignores other repos and tag suffixes`() {
        val html = """
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.3.0">Android 0.3.0</a>
            <a href="/Other/repo/releases/tag/android-v9.9.9">other repo</a>
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.3.1-beta">beta suffix</a>
            <a href="/WyattCode/x-ssh/releases/tag/android-v0.3.2.1">four parts</a>
            <a href="https://github.com/WyattCode/x-ssh/releases/tag/android-v0.4.0">absolute url</a>
        """.trimIndent()
        assertEquals(listOf("android-v0.3.0", "android-v0.4.0"), parseAndroidTagsFromHtml(html))
    }

    @Test
    fun `asset urls must match the configured download base exactly`() {
        val apk = "xssh-android-0.3.0.apk"
        val base = UPDATE_DOWNLOAD_BASE
        val url = "https://github.com/WyattCode/x-ssh/releases/download/android-v0.3.0/$apk"
        assertTrue(isAllowedAssetUrl(url, base, "android-v0.3.0", apk))
        assertTrue(isAllowedAssetUrl(url, "$base/", "android-v0.3.0", apk))
        assertFalse(isAllowedAssetUrl(url.replace("WyattCode/x-ssh", "evil/repo"), base, "android-v0.3.0", apk))
        assertFalse(isAllowedAssetUrl(url.replace("android-v0.3.0", "android-v0.3.1"), base, "android-v0.3.0", apk))
        assertFalse(isAllowedAssetUrl(url, base, "android-v0.3.0", "other.apk"))
    }

    @Test
    fun `apk file names map back to versions`() {
        assertEquals(SemVer(0, 3, 0), parseApkVersionFromName("xssh-android-0.3.0.apk"))
        assertNull(parseApkVersionFromName("xssh-android-0.3.0.apk.part"))
        assertNull(parseApkVersionFromName("other.apk"))
        assertNull(parseApkVersionFromName("xssh-android-0.3.0.apk.apk"))
    }

    private fun release(version: String) = AndroidRelease(
        version = version,
        tag = "android-v$version",
        apkName = "xssh-android-$version.apk",
        apkUrl = "https://example.test/$version.apk",
        sha256Url = "https://example.test/$version.apk.sha256",
        sha256 = "0".repeat(64),
    )
}
