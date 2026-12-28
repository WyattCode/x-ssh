package dev.xssh.android

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.text.format.Formatter
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * 设置页里的「更新」一节(手机整页 / 平板浮层共用,和语言 / 配色 / 字体同一份 [SettingsContent])。
 *
 * 流程:检查更新(启动时也会静默查一次)→ 发现新版本 → 下载(进度 / 取消)→
 * SHA-256 校验通过 → 安装(系统确认页;首次要授权「安装未知应用」)。
 * 文案只标状态,不写操作说明 —— 和设置页其余部分一致。
 */
@Composable
fun UpdateSection() {
    val p = LocalXssh.current
    val context = LocalContext.current
    val state by AppUpdater.state.collectAsState()
    val version = remember { AppUpdater.currentVersion(context) }
    var autoCheck by remember { mutableStateOf(AppUpdater.autoCheckEnabled(context)) }
    val installFailed = stringResource(R.string.set_update_err_install)

    // 用户去系统设置里打开「安装未知应用」后回到本页,如果已授权就直接接着装。
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        if (AppUpdater.canInstall(context)) {
            if (!AppUpdater.install(context)) {
                Toast.makeText(context, installFailed, Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun startInstall() {
        if (AppUpdater.canInstall(context)) {
            if (!AppUpdater.install(context)) {
                Toast.makeText(context, installFailed, Toast.LENGTH_SHORT).show()
            }
        } else {
            // 不能带 FLAG_ACTIVITY_NEW_TASK:新任务里启动的 Activity 不把结果回传给
            // ActivityResultLauncher,用户授权回来就不会自动接着装。
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${context.packageName}")
            }
            try {
                permissionLauncher.launch(intent)
            } catch (_: Exception) {
                AppUpdater.openInstallPermission(context)
            }
        }
    }

    FormTitle(stringResource(R.string.set_update))
    FormGroup {
        // 当前版本
        Row(
            Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = BoxPad),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(stringResource(R.string.set_update_current), color = p.text, fontSize = 16.sp, modifier = Modifier.weight(1f))
            Text(version, color = p.textDim, fontSize = 14.sp, fontFamily = XsshFonts.monoUi)
        }
        FormDivider()
        // 检查更新 + 状态
        val busy = state is UpdateState.Checking || state is UpdateState.Downloading
        val failedCheck = state as? UpdateState.Failed
        val failedDuringDownload = failedCheck?.duringDownload == true && failedCheck.release != null
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(enabled = !busy, role = Role.Button) { AppUpdater.check(context) }
                .padding(horizontal = BoxPad),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    stringResource(R.string.set_update_check),
                    color = if (busy) p.textDim else p.text,
                    fontSize = 16.sp,
                )
                // 检查失败的长错误文案放在标题下面,避免和标题挤在同一行把标题压没。
                if (failedCheck != null && !failedDuringDownload) {
                    Spacer(Modifier.height(2.dp))
                    Text(updateErrorText(failedCheck.code), color = p.warn, fontSize = 13.sp)
                }
            }
            when (val s = state) {
                is UpdateState.Checking -> {
                    CircularProgressIndicator(Modifier.size(16.dp), color = p.textDim, strokeWidth = 2.dp, trackColor = p.bgElev2)
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.set_update_checking), color = p.textDim, fontSize = 14.sp)
                }
                is UpdateState.Fresh -> Text(stringResource(R.string.set_update_fresh), color = p.textDim, fontSize = 14.sp)
                is UpdateState.Available -> Text(
                    stringResource(R.string.set_update_available, s.release.version),
                    color = p.accent,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
                is UpdateState.Downloaded -> Text(
                    stringResource(R.string.set_update_available, s.release.version),
                    color = p.accent,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
                is UpdateState.Failed -> {
                    val release = s.release
                    if (s.duringDownload && release != null) {
                        Text(
                            stringResource(R.string.set_update_available, release.version),
                            color = p.accent,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
                is UpdateState.Downloading -> Text(
                    stringResource(R.string.set_update_available, s.release.version),
                    color = p.accent,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
                UpdateState.Idle -> Text("›", color = p.textDim, fontSize = 20.sp)
            }
        }

        when (val s = state) {
            is UpdateState.Available -> {
                FormDivider()
                UpdateActionRow(
                    title = stringResource(R.string.set_update_download),
                    trailing = if (s.release.apkSize > 0) Formatter.formatShortFileSize(context, s.release.apkSize) else "",
                    accent = true,
                ) { AppUpdater.download(context) }
            }
            is UpdateState.Downloading -> {
                FormDivider()
                val fraction = if (s.total > 0) (s.done.toFloat() / s.total.toFloat()).coerceIn(0f, 1f) else 0f
                Column(Modifier.fillMaxWidth().padding(horizontal = BoxPad, vertical = 10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        val label = if (s.total > 0) {
                            stringResource(R.string.set_update_downloading, (fraction * 100f).toInt())
                        } else {
                            stringResource(
                                R.string.set_update_downloading_size,
                                Formatter.formatShortFileSize(context, s.done),
                            )
                        }
                        Text(label, color = p.text, fontSize = 15.sp, modifier = Modifier.weight(1f))
                        Box(
                            Modifier
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(role = Role.Button) { AppUpdater.cancelDownload() }
                                .padding(horizontal = 12.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(stringResource(R.string.set_update_cancel), color = p.textDim, fontSize = 14.sp)
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(4.dp)
                            .clip(RoundedCornerShape(2.dp))
                            .background(p.bgElev2),
                    ) {
                        Box(
                            Modifier
                                .fillMaxWidth(fraction)
                                .height(4.dp)
                                .background(p.accent),
                        )
                    }
                }
            }
            is UpdateState.Downloaded -> {
                FormDivider()
                UpdateActionRow(
                    title = stringResource(R.string.set_update_install),
                    trailing = s.release.version,
                    accent = true,
                ) { startInstall() }
            }
            is UpdateState.Failed -> {
                val downloaded = s.downloaded
                if (s.duringDownload && s.release != null) {
                    FormDivider()
                    UpdateActionRow(
                        title = stringResource(R.string.set_update_retry),
                        subtitle = updateErrorText(s.code),
                        accent = false,
                        subtitleColor = p.warn,
                    ) { AppUpdater.download(context) }
                } else if (downloaded != null) {
                    // 检查失败,但之前下载好的安装包还在:安装入口不能消失。
                    FormDivider()
                    UpdateActionRow(
                        title = stringResource(R.string.set_update_install),
                        trailing = downloaded.release.version,
                        accent = true,
                    ) { startInstall() }
                }
            }
            else -> Unit
        }

        FormDivider()
        Row(
            Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = BoxPad),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(stringResource(R.string.set_update_auto), color = p.text, fontSize = 16.sp, modifier = Modifier.weight(1f))
            XsshSwitch(autoCheck) {
                autoCheck = it
                AppUpdater.setAutoCheck(context, it)
                if (it) AppUpdater.autoCheckIfDue(context)
            }
        }
    }
}

@Composable
private fun UpdateActionRow(
    title: String,
    trailing: String = "",
    accent: Boolean,
    trailingColor: androidx.compose.ui.graphics.Color? = null,
    subtitle: String = "",
    subtitleColor: androidx.compose.ui.graphics.Color? = null,
    onClick: () -> Unit,
) {
    val p = LocalXssh.current
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button) { onClick() }
            .padding(horizontal = BoxPad, vertical = if (subtitle.isEmpty()) 0.dp else 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                title,
                color = if (accent) p.accent else p.text,
                fontSize = 16.sp,
                fontWeight = if (accent) FontWeight.Medium else FontWeight.Normal,
            )
            if (subtitle.isNotEmpty()) {
                Spacer(Modifier.height(2.dp))
                Text(subtitle, color = subtitleColor ?: p.textDim, fontSize = 13.sp)
            }
        }
        if (trailing.isNotEmpty()) {
            Spacer(Modifier.width(8.dp))
            Text(trailing, color = trailingColor ?: p.textDim, fontSize = 14.sp, maxLines = 1)
        }
    }
}

@Composable
private fun updateErrorText(code: String): String = when (code) {
    "update-rate-limited" -> stringResource(R.string.set_update_err_rate_limited)
    "update-network" -> stringResource(R.string.set_update_err_network)
    "update-check-timeout" -> stringResource(R.string.set_update_err_timeout)
    "update-no-space" -> stringResource(R.string.set_update_err_space)
    "update-sha-mismatch" -> stringResource(R.string.set_update_err_sha)
    "update-download-failed" -> stringResource(R.string.set_update_err_download)
    "update-bad-release" -> stringResource(R.string.set_update_err_bad_release)
    else -> stringResource(R.string.set_update_err_check)
}
