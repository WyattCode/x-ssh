package dev.xssh.android

import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.SeekableTransitionState
import androidx.compose.animation.core.rememberTransition
import android.graphics.drawable.ColorDrawable
import android.graphics.Color
import android.content.res.Configuration
import android.os.Bundle
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.PredictiveBackHandler
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.dp
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.Menu
import android.widget.Toast

class MainActivity : ComponentActivity() {
    /**
     * 系统的键盘快捷键面板(按住 Meta 或 Meta+/)里列出本应用的快捷键 ——
     * 快捷键要"找得到",不能只写在代码里(HIG:键盘快捷键的可发现性)。
     */
    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val ctrlShift = KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON
        // 只在平板形态(Tablet 工具栏)里生效的快捷键:手机上按它们不会被当成应用快捷键
        // (isShellShortcut 只在 tablet != null 时放行),而是作为控制字节发给远端 ——
        // 系统面板里不能宣传按了会出事的键。
        val tablet = detectChrome(this) == Chrome.Tablet
        val shortcuts = listOfNotNull(
            KeyboardShortcutInfo(getString(R.string.main_sc_new_host), KeyEvent.KEYCODE_N, ctrlShift),
            KeyboardShortcutInfo(getString(R.string.main_sc_search), KeyEvent.KEYCODE_F, ctrlShift),
            if (tablet) KeyboardShortcutInfo(getString(R.string.main_sc_edit_host), KeyEvent.KEYCODE_E, ctrlShift) else null,
            if (tablet) KeyboardShortcutInfo(getString(R.string.main_sc_sidebar), KeyEvent.KEYCODE_S, ctrlShift) else null,
            if (tablet) KeyboardShortcutInfo(getString(R.string.main_sc_next_session), KeyEvent.KEYCODE_TAB, KeyEvent.META_CTRL_ON) else null,
            if (tablet) KeyboardShortcutInfo(getString(R.string.main_sc_prev_session), KeyEvent.KEYCODE_TAB, ctrlShift) else null,
            if (tablet) KeyboardShortcutInfo(getString(R.string.main_sc_close_session), KeyEvent.KEYCODE_W, ctrlShift) else null,
            if (tablet) KeyboardShortcutInfo(getString(R.string.main_sc_toggle_files), KeyEvent.KEYCODE_O, ctrlShift) else null,
            KeyboardShortcutInfo(getString(R.string.main_sc_paste), KeyEvent.KEYCODE_V, ctrlShift),
            KeyboardShortcutInfo(getString(R.string.main_sc_ime), KeyEvent.KEYCODE_SPACE, ctrlShift),
            KeyboardShortcutInfo(getString(R.string.main_sc_zoom_in), KeyEvent.KEYCODE_EQUALS, ctrlShift),
            KeyboardShortcutInfo(getString(R.string.main_sc_zoom_out), KeyEvent.KEYCODE_MINUS, ctrlShift),
        )
        data += KeyboardShortcutGroup("X-SSH", shortcuts)
    }

    /** Android 12 及更早:应用内选的界面语言要自己套上(13 起系统按应用语言处理,见 [AppLanguages])。 */
    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(AppLanguages.wrap(newBase))
    }

    override fun onStart() {
        super.onStart()
        AppVisibility.onStart()
    }

    override fun onStop() {
        AppVisibility.onStop()
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        XsshFonts.init(this)
        AppLanguages.appContext = applicationContext
        // 应用内更新:启动时按设置静默检查一次(24 小时最多一次,失败不打扰)。
        AppUpdater.init(applicationContext)
        val debuggable = applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0
        // 调试录制只在可调试的包里可用(还要有 files/record 标记文件才真的录)。
        if (debuggable) {
            DebugRecorder.dir = filesDir
        }
        // 开发用:adb start 带 --es devAutoConnect <地址> [--es devUser u] [--es devPassword p]
        // 可直接进入终端联调/自动化。仅在可调试包生效:MainActivity 是 exported 的,
        // 正式包里开着这个入口等于任何已安装应用都能强制本应用拨号到任意主机。
        val dev = if (!debuggable) null else intent?.getStringExtra("devAutoConnect")?.takeIf { it.isNotBlank() }?.let { address ->
            // 端口用 --ei devPort 或 --es devPort;私钥用 --es devKeyPath 指向 App 私有目录里的文件。
            val port = intent.getIntExtra("devPort", 0).takeIf { it > 0 }
                ?: intent.getStringExtra("devPort")?.toIntOrNull()
                ?: 22
            DevTarget(
                address = address,
                user = intent.getStringExtra("devUser"),
                password = intent.getStringExtra("devPassword"),
                port = port,
                keyPath = intent.getStringExtra("devKeyPath"),
            )
        }
        // 只有深色:冷启动底色直接给黑,不让系统先闪一下白。
        applyNightMode(this)
        window.setBackgroundDrawable(ColorDrawable(Color.BLACK))

        setContent {
            XsshTheme {
                // 每一帧的窗口形态(尺寸档 + 铰链)只算一次,所有界面从这里取。
                CompositionLocalProvider(
                    LocalAdaptive provides rememberAdaptive(),
                    LocalChrome provides remember { detectChrome(this) },
                ) {
                    App(dev)
                }
            }
        }
    }
}

/** 固定成夜间模式(Android 12+,系统会记住),系统画启动窗口时也走深色。 */
private fun applyNightMode(context: android.content.Context) {
    if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.S) return
    val manager = context.getSystemService(android.app.UiModeManager::class.java) ?: return
    runCatching { manager.setApplicationNightMode(android.app.UiModeManager.MODE_NIGHT_YES) }
}

/** 开发联调用目标(仅来自 adb intent extra,不落盘)。 */
data class DevTarget(
    val address: String,
    val user: String?,
    val password: String?,
    val port: Int = 22,
    val keyPath: String? = null,
)

sealed interface Screen {
    data object Home : Screen

    /** 单栏的主机详情页(卡片上的 ⓘ)。只记 id:编辑保存后回来显示的是新内容。 */
    data class HostInfo(val hostId: String) : Screen

    /** 选终端字体。 */
    data object Fonts : Screen

    /** [back]:从哪一页进来的,返回回到那里(详情页进来的回详情页)。 */
    data class Editor(val host: Host?, val back: Screen = Home) : Screen
    /** [dead]:从文件页断线退回来时带上的已断会话(见 TerminalScreen 的 initialSession)。 */
    data class Terminal(val host: Host, val back: Screen = Home, val dead: TerminalSession? = null) : Screen

    /** 某条连接的文件页(从终端推进来,返回回到终端)。[host] 是打开文件页的那一侧
     *  的主机(双栏里可能是右窗格);[terminal] 保留原来的终端页 —— 回到它才能恢复双栏,
     *  只带回被点的那一侧会把另一栏折叠掉。 */
    data class Files(val terminal: Terminal, val host: Host = terminal.host) : Screen
}

/** 返回回到哪一页。 */
private fun Screen.parent(): Screen = when (this) {
    Screen.Home -> Screen.Home
    is Screen.HostInfo -> Screen.Home
    Screen.Fonts -> Screen.Home
    is Screen.Editor -> back
    is Screen.Terminal -> back
    is Screen.Files -> terminal
}

/** 页面的层级:往深处走是"推入",往浅处走是"退出"(决定页面从哪边滑)。 */
private fun Screen.depth(): Int = when (this) {
    Screen.Home -> 0
    is Screen.HostInfo, Screen.Fonts -> 1
    else -> parent().depth() + 1
}

/**
 * 全部已保存的主机。跳板机按 id 引用另一台主机(见 [Host.jumpHostId]),
 * 编辑页选它、详情页显示它、终端连接时解锁它,都要从这里现查 —— 不必把列表一层层往下传。
 */
val LocalHosts = compositionLocalOf<List<Host>> { emptyList() }

/**
 * 应用壳:主机 → 终端 / 编辑器。布局形态由 [LocalAdaptive] 决定,各界面自己适配。
 */
@Composable
fun App(devTarget: DevTarget? = null) {
    val context = LocalContext.current
    val store = remember { HostStore(context) }
    var hosts by remember { mutableStateOf(orderHosts(store.load())) }

    // 启动静默检查发现新版本时提示一次;之后可在设置页的「更新」一节里下载 / 安装。
    val updateState by AppUpdater.state.collectAsState()
    LaunchedEffect(updateState) {
        val version = AppUpdater.consumeAutoNotice() ?: return@LaunchedEffect
        Toast.makeText(context, context.getString(R.string.set_update_available, version), Toast.LENGTH_LONG).show()
    }

    LaunchedEffect(Unit) {
        if (store.loadFailed) {
            android.widget.Toast.makeText(
                context,
                R.string.hosts_load_failed,
                android.widget.Toast.LENGTH_LONG,
            ).show()
        }
    }

    // 正开着的是哪条会话 —— 这一项要活过 Activity 重建。
    //
    // `configChanges` 挡掉了折叠、旋转、改字号这些,但挡不掉全部(系统语言、
    // 分屏进出的某些路径都会重建)。重建之后 SSH 会话在 SessionRegistry 里还活着,
    // 丢的只是"我刚才在哪一屏" —— 表现就是正敲着命令突然被踢回主机列表。
    var termHostId by rememberSaveable { mutableStateOf<String?>(null) }
    // 进程被系统杀掉后重新打开:saved state 里还留着上一次的 termHostId,但 SessionRegistry 已经空了。
    // 内屏 / 平板分支不像手机分支有「会话还活着才接着显示」的守卫,放着不管会自己钻进终端重新拨号
    // (加锁主机还会平白弹一次指纹框)。只在第一次组合时按一次(这时没有「刚点下去还在连」的情况)。
    remember {
        val id = termHostId
        if (id != null && devTarget == null && SessionRegistry[id] == null) termHostId = null
    }
    // 折叠屏双终端的右侧会话 id。合上外屏**不清** —— 会话仍在 SessionRegistry,展开后原样配对。
    var termCompanionId by rememberSaveable { mutableStateOf<String?>(null) }
    // 双终端当前收键盘的那一侧。
    var paneFocusSide by rememberSaveable { mutableStateOf(PaneSide.Left.name) }
    val paneFocus = runCatching { PaneSide.valueOf(paneFocusSide) }.getOrDefault(PaneSide.Left)
    fun setPaneFocus(side: PaneSide) { paneFocusSide = side.name }
    // 正开着设置页。在设置里换了语言,系统会重建整个界面 —— 不记着的话,一换语言就被踢回主机页。
    var onSettings by rememberSaveable { mutableStateOf(false) }
    var screen by remember {
        // 在**第一次组合时**就算出来,不要等副作用 —— 否则会先渲染一帧主机页再跳走。
        val restored = termHostId
            ?.takeIf { SessionRegistry[it] != null }
            ?.let { id -> hosts.firstOrNull { it.id == id } }
        mutableStateOf<Screen>(
            when {
                restored != null -> Screen.Terminal(restored)
                onSettings -> Screen.Fonts
                else -> Screen.Home
            },
        )
    }
    LaunchedEffect(screen) { onSettings = screen == Screen.Fonts }
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        val target = devTarget ?: return@LaunchedEffect
        val existing = hosts.firstOrNull {
            (it.address == target.address || it.label == target.address) && it.port == target.port
        }
        val host = existing ?: Host(
            name = target.address,
            address = target.address,
            port = target.port,
            username = target.user.orEmpty(),
            auth = if (target.password != null) AuthKind.PASSWORD else AuthKind.KEY,
            keyPath = target.keyPath ?: context.filesDir.resolve("xssh_dev_key").absolutePath,
            password = target.password.orEmpty(),
        )
        selectedId = host.id
        termHostId = host.id
        screen = Screen.Terminal(host)
    }

    /** 写盘并更新内存。返回 false = 没写进去(已弹提示):调用方不要跳走 / 关编辑页,否则刚填的编辑静默丢失。 */
    fun persist(list: List<Host>): Boolean {
        // 存和显示都走同一个顺序(置顶 → 最近使用 → 添加顺序);
        // 存排序后的列表,插入顺序作为并列时的兜底也一并固化下来。
        // 先给还没有色点编号的主机分配一个(新建的、老数据),再排序落盘。
        val sorted = orderHosts(assignColors(list))
        // 数据安全护栏:内存里一台主机都没有、磁盘上却还有主机时,唯一可能的来路是
        // Activity 重建后 load 失败(密钥没就绪 → getOrDefault(空) —— 见 HostStore.load)。
        // 此时绝不能把空表落盘:2026-10-10 真机上发生过一次,一次普通的"确认删除"
        // 就把用户全部主机抹掉了(靠会话开头的备份才恢复)。正常删掉最后一台主机
        // 不走这里 —— 那时内存里还有 1 台,不会命中这个条件。
        if (sorted.isEmpty() && hosts.isEmpty() && store.hasProtectedDiskData()) {
            android.util.Log.e("XsshData", "refusing to persist an empty host list over existing data")
            Toast.makeText(context, R.string.hosts_persist_refused, Toast.LENGTH_LONG).show()
            return false
        }
        // 先写盘,写进去了才改内存:写失败时界面上的列表和磁盘还是一致的。
        // (否则界面显示"已保存"的新列表,下次启动却从磁盘读回旧列表,用户以为改丢了。)
        if (!store.save(sorted)) {
            android.util.Log.e("XsshData", "host list write failed")
            Toast.makeText(context, R.string.hosts_save_failed, Toast.LENGTH_LONG).show()
            return false
        }
        hosts = sorted
        // 密码 / 私钥 / 口令封不上时 save 会沿用旧密文 —— 其他字段照常存好了,
        // 但"新密码已保存"是假的,必须说出来,否则用户以为改成功了。
        if (store.lastSaveSealFailed) {
            Toast.makeText(context, R.string.host_seal_failed, Toast.LENGTH_LONG).show()
        }
        return true
    }

    // 平板:窗口够宽(≥ 600dp)就是平板那一整套交互;小窗、窄分屏缩到手机宽度时退回手机的页面,
    // 按钮按直板机的底栏摆。两套共用上面这些状态,窗口来回缩放时正在看的东西不丢。
    val chrome = LocalChrome.current
    CompositionLocalProvider(LocalHosts provides hosts) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (chrome == Chrome.Tablet && maxWidth >= 600.dp) {
            TabletApp(
                hosts = hosts,
                selectedId = selectedId,
                onSelect = { selectedId = it },
                termHostId = termHostId?.takeIf { id -> hosts.any { it.id == id } },
                onOpenTerminal = { termHostId = it.id },
                onCloseTerminal = { termHostId = null },
                onSave = { host ->
                    val list = hosts.toMutableList()
                    val index = list.indexOfFirst { it.id == host.id }
                    if (index >= 0) list[index] = host else list.add(host)
                    val ok = persist(list)
                    if (ok) selectedId = host.id
                    ok
                },
                onDelete = { host ->
                    if (persist(hosts.filterNot { it.id == host.id })) {
                        if (selectedId == host.id) selectedId = null
                        if (termHostId == host.id) termHostId = null
                        true
                    } else false
                },
                onTrustKey = { host, fingerprint ->
                    // 换一个 Host 实例 → 终端的 remember(host) 失效 → 带着新指纹重连。
                    // 追加信任,不抹掉这台主机已有的其它主机密钥。
                    persist(hosts.map { if (it.id == host.id) it.withTrustedHostKey(fingerprint) else it })
                },
                onPin = { pinned -> persist(hosts.map { if (it.id == pinned.id) pinned else it }) },
                onConnected = { id ->
                    persist(hosts.map { if (it.id == id) it.copy(lastUsed = System.currentTimeMillis()) else it })
                },
            )
        } else if (chrome == Chrome.Rail && LocalAdaptive.current.splits(maxWidth)) {
            // 折叠屏内屏:抽屉 + 终端右栏(iPhone Duo 内屏同款,见 Duo.kt)。状态和平板共用上面这些。
            DuoApp(
                hosts = hosts,
                selectedId = selectedId,
                onSelect = { selectedId = it },
                termHostId = termHostId?.takeIf { id -> hosts.any { it.id == id } },
                onOpenTerminal = { termHostId = it.id },
                onCloseTerminal = { termHostId = null },
                onSave = { host ->
                    val list = hosts.toMutableList()
                    val index = list.indexOfFirst { it.id == host.id }
                    if (index >= 0) list[index] = host else list.add(host)
                    val ok = persist(list)
                    if (ok) selectedId = host.id
                    ok
                },
                onDelete = { host ->
                    val ok = persist(hosts.filterNot { it.id == host.id })
                    if (ok) {
                        if (selectedId == host.id) selectedId = null
                        if (termHostId == host.id) termHostId = null
                    }
                    ok
                },
                onTrustKey = { host, fingerprint ->
                    persist(hosts.map { if (it.id == host.id) it.withTrustedHostKey(fingerprint) else it })
                },
                onConnected = { id ->
                    persist(hosts.map { if (it.id == id) it.copy(lastUsed = System.currentTimeMillis()) else it })
                },
            )
        } else {
            CompositionLocalProvider(
                LocalChrome provides if (chrome == Chrome.Tablet) Chrome.BottomBar else chrome,
            ) {
                // 从平板布局缩进来:右栏开着终端就接着显示它,否则回主机页。
                LaunchedEffect(Unit) {
                    // dev 跳转刚把 screen 推到终端,会话此刻还没登记 —— 这道"没有活会话就退回
                    // 首页"的守卫会把 dev 跳转本身踢掉(真机外屏宽度才踩到,平板分支没有这道守卫)。
                    if (devTarget != null) return@LaunchedEffect
                    // **会话还活着才接着显示**。只看 `termHostId` 的话,进程被系统杀掉之后
                    // 重新打开(saved state 还在、SessionRegistry 已经空了),会一闪主机页
                    // 然后自己钻进终端、重新拨号 —— 加锁的主机还会平白弹一次指纹框。
                    // 上面 `screen` 的初始化早就加了这道判断,这里漏了(见 `remember { … }`)。
                    val open = termHostId
                        ?.takeIf { SessionRegistry[it] != null }
                        ?.let { id -> hosts.firstOrNull { it.id == id } }
                    // 没有活会话(内屏上正在连接 / 等确认 / 失败时折上):外屏回主机页,同时把 termHostId 一并清掉,
                    // 否则再展开时内屏会为这个残留的 id 重新拨号(加锁主机还会平白再弹一次指纹框)。
                    if (open == null && termHostId != null) termHostId = null
                    screen = when {
                        open != null -> Screen.Terminal(open)
                        screen is Screen.Terminal -> Screen.Home
                        else -> screen
                    }
                }
                PhoneFlow(
                    wide = LocalAdaptive.current.splits(maxWidth),
                    screen = screen,
                    onScreen = { screen = it },
                    hosts = hosts,
                    selectedId = selectedId,
                    onSelect = { selectedId = it },
                    onTerminalHost = { id ->
                        termHostId = id
                        // 显式切到单会话(首页点连接 / 返回清掉)时副窗格一起清。
                        if (id == null) termCompanionId = null
                    },
                    termCompanionId = termCompanionId,
                    onTerminalCompanion = { termCompanionId = it },
                    paneFocus = paneFocus,
                    onPaneFocus = { setPaneFocus(it) },
                    persist = ::persist,
                )
            }
        }
    }
    }
}

/** 手机 / 折叠屏(以及缩成手机宽度的平板小窗)的页面流:主机页 → 终端 / 编辑页,整页推入。 */
@Composable
private fun PhoneFlow(
    /** 主机页现在是不是左右两栏(折叠屏内屏横屏、直板机横屏)。 */
    wide: Boolean,
    screen: Screen,
    onScreen: (Screen) -> Unit,
    hosts: List<Host>,
    selectedId: String?,
    onSelect: (String?) -> Unit,
    onTerminalHost: (String?) -> Unit,
    /** 双终端右侧会话;null = 单窗格。 */
    termCompanionId: String?,
    onTerminalCompanion: (String?) -> Unit,
    paneFocus: PaneSide,
    onPaneFocus: (PaneSide) -> Unit,
    persist: (List<Host>) -> Boolean,
) {
    // 返回手势的协程里要读"现在"是哪一屏,不是开始拖动那一刻的参数值。
    val currentScreen by rememberUpdatedState(screen)

    // 页面切换:iOS 的导航推入 —— 进编辑页 / 终端从右边推进来,返回主机页时滑出去。
    // 用可拖动的过渡:返回手势拉到一半,页面就停在一半,跟着手指走;松手才决定回不回去。
    val seek = remember { SeekableTransitionState(screen) }
    val scope = rememberCoroutineScope()
    // 拖动返回期间页面位移要和手指成正比:弹簧曲线按时间取进度,拉到 40% 画面就已经走完九成。
    val dragging = remember { mutableStateOf(false) }
    val windowInfo = LocalWindowInfo.current
    // 窗口换形态(展开 / 合上)引起的换页不滑:页面是"变成"另一种摆法,不是往前往后走。
    val snapNext = remember { booleanArrayOf(false) }
    LaunchedEffect(screen) {
        if (seek.currentState != screen || seek.targetState != screen) {
            if (snapNext[0]) seek.snapTo(screen) else seek.animateTo(screen)
        }
        snapNext[0] = false
    }

    // ── 展开 / 合上 ────────────────────────────────────────────────
    // 用户是不是"正在看某台主机的详情":单栏里推进了详情页,或者双栏里亲手点了一台。
    // 自动选中的第一台不算 —— 否则一合上,外屏就总停在详情页,而外屏首先是"点一下就连"的遥控器。
    var viewingDetail by rememberSaveable { mutableStateOf(false) }
    val latestHosts by rememberUpdatedState(hosts)
    val latestSelected by rememberUpdatedState(selectedId)
    LaunchedEffect(wide) {
        val now = currentScreen
        when {
            // 外屏看着详情 → 展开:变成双栏、右边就是这台。
            wide && now is Screen.HostInfo -> {
                onSelect(now.hostId)
                snapNext[0] = true
                onScreen(Screen.Home)
            }
            // 内屏右栏看着一台 → 合上:外屏接着显示这台的详情页,返回回到列表。
            !wide && now == Screen.Home && viewingDetail -> {
                val id = latestSelected?.takeIf { id -> latestHosts.any { it.id == id } }
                if (id != null) {
                    snapNext[0] = true
                    onScreen(Screen.HostInfo(id))
                } else {
                    viewingDetail = false
                }
            }
        }
    }
    /** 双栏时详情页不单独存在:回到它 = 回到主机页(右边选中它)。只算落点,不改状态。 */
    fun resolve(target: Screen): Screen = if (wide && target is Screen.HostInfo) Screen.Home else target

    /** 真的回到 [target] 时才改状态 —— 返回手势拉到一半又放回去,什么都不能变。 */
    fun arrive(target: Screen) {
        if (wide && target is Screen.HostInfo) onSelect(target.hostId)
        if (target == Screen.Home && !wide) viewingDetail = false
    }

    fun land(target: Screen): Screen = resolve(target).also { arrive(target) }
    PredictiveBackHandler(enabled = screen != Screen.Home) { gesture ->
        dragging.value = true
        // 双终端:第一次返回先收成单窗格(两个会话都还活着),第二次才离开终端。
        val dualNow = currentScreen is Screen.Terminal && wide &&
            termCompanionId != null &&
            termCompanionId != (currentScreen as Screen.Terminal).host.id
        if (dualNow) {
            try {
                var startX = Float.NaN
                gesture.collect { event ->
                    if (startX.isNaN()) startX = event.touchX
                    val width = windowInfo.containerSize.width.coerceAtLeast(1)
                    // 不换页,只跟手一点反馈:进度到了就收副窗格。
                    seek.seekTo(((event.touchX - startX) / width).coerceIn(0f, 1f), currentScreen)
                }
                onTerminalCompanion(null)
                onPaneFocus(PaneSide.Left)
                seek.snapTo(currentScreen)
                dragging.value = false
            } catch (e: CancellationException) {
                scope.launch {
                    seek.animateTo(seek.currentState, Motion.page())
                    dragging.value = false
                }
                throw e
            }
            return@PredictiveBackHandler
        }
        val parent = currentScreen.parent()
        val target = resolve(parent)
        try {
            // 用手指的实际位置算进度,不用系统给的 progress:那个值带缓动,
            // 在这台机器上拉到屏幕三分之一就到 0.95,页面早早滑完,不再跟手。
            var startX = Float.NaN
            gesture.collect { event ->
                if (startX.isNaN()) startX = event.touchX
                val width = windowInfo.containerSize.width.coerceAtLeast(1)
                seek.seekTo(((event.touchX - startX) / width).coerceIn(0f, 1f), target)
            }
            // 松手:从手指停下的位置接着滑完。
            seek.animateTo(target, Motion.page())
            // 返回只是离开这一屏,会话照跑(主机页会显示「运行中」)。
            if (target !is Screen.Terminal && target !is Screen.Files) onTerminalHost(null)
            arrive(parent)
            onScreen(target)
            // 页面已经停在目标上了,之后的推入 / 退出恢复成弹簧曲线。
            dragging.value = false
        } catch (e: CancellationException) {
            // 手势取消(拉了一半又放回去):弹回原页。
            scope.launch {
                seek.animateTo(seek.currentState, Motion.page())
                dragging.value = false
            }
            throw e
        } finally {
            if (currentScreen == target) dragging.value = false
        }
    }

    val page: @Composable (Screen) -> Unit = { current ->
       when (current) {
        is Screen.Home -> HomeScreen(
            hosts = hosts,
            selectedId = selectedId,
            onSelect = {
                onSelect(it.id)
                viewingDetail = true
            },
            onAutoSelect = { onSelect(it.id) },
            onConnect = {
                // 从双栏连出去:回来再合上时回列表,不停在详情页。
                viewingDetail = false
                onTerminalCompanion(null)
                onPaneFocus(PaneSide.Left)
                onTerminalHost(it.id)
                onScreen(Screen.Terminal(it))
            },
            onInfo = {
                onSelect(it.id)
                viewingDetail = true
                onScreen(Screen.HostInfo(it.id))
            },
            onFonts = { onScreen(Screen.Fonts) },
            onNew = { onScreen(Screen.Editor(null)) },
            onEdit = { onScreen(Screen.Editor(it)) },
            onDelete = { host ->
                // 和 Duo / 平板一致:删主机同时关掉它还在后台跑的会话,别留一条孤儿连接。
                if (persist(hosts.filterNot { it.id == host.id })) {
                    SessionRegistry.close(host.id)
                    if (termHostId == host.id) onTerminalHost(null)
                    if (termCompanionId == host.id) onTerminalCompanion(null)
                    if (selectedId == host.id) onSelect(null)
                }
            },
            onPin = { pinned -> persist(hosts.map { if (it.id == pinned.id) pinned else it }) },
        )

        is Screen.HostInfo -> {
            val host = hosts.firstOrNull { it.id == current.hostId }
            // 主机没了(删掉了):这一页没东西可看。
            LaunchedEffect(host == null) { if (host == null) onScreen(land(Screen.Home)) }
            if (host != null) {
                HostInfoScreen(
                    host = host,
                    onBack = { onScreen(land(Screen.Home)) },
                    onConnect = {
                        onTerminalCompanion(null)
                        onPaneFocus(PaneSide.Left)
                        onTerminalHost(it.id)
                        onScreen(Screen.Terminal(it, back = current))
                    },
                    onEdit = { onScreen(Screen.Editor(it, back = current)) },
                    onDelete = { gone ->
                        if (persist(hosts.filterNot { it.id == gone.id })) {
                            SessionRegistry.close(gone.id)
                            if (termHostId == gone.id) onTerminalHost(null)
                            if (termCompanionId == gone.id) onTerminalCompanion(null)
                            if (selectedId == gone.id) onSelect(null)
                            onScreen(land(Screen.Home))
                        }
                    },
                    onPin = { pinned -> persist(hosts.map { if (it.id == pinned.id) pinned else it }) },
                )
            }
        }

        Screen.Fonts -> SettingsScreen(
            onBack = { onScreen(Screen.Home) },
            // 「会话快照」恢复后连那一台(和主页点连接同一套:先清掉分屏的副窗格)。
            onOpenHost = { host ->
                onTerminalCompanion(null)
                onPaneFocus(PaneSide.Left)
                onTerminalHost(host.id)
                onScreen(Screen.Terminal(host))
            },
        )

        is Screen.Editor -> HostEditorScreen(
            initial = current.host,
            onBack = { onScreen(land(current.back)) },
            onSave = { host ->
                val list = hosts.toMutableList()
                val index = list.indexOfFirst { it.id == host.id }
                if (index >= 0) list[index] = host else list.add(host)
                // 写盘失败时留在编辑页(能重试);直接跳走会把刚填的编辑静默丢掉。
                if (persist(list)) {
                    onSelect(host.id)
                    onScreen(land(current.back))
                }
            },
            onDelete = { host ->
                if (persist(hosts.filterNot { it.id == host.id })) {
                    SessionRegistry.close(host.id)
                    if (termHostId == host.id) onTerminalHost(null)
                    if (termCompanionId == host.id) onTerminalCompanion(null)
                    if (selectedId == host.id) onSelect(null)
                    onScreen(land(Screen.Home))
                }
            },
        )

        is Screen.Terminal -> {
            val panes = resolveDualPanes(wide, current.host.id, termCompanionId, paneFocus)
            var pickingBeside by remember(current.host.id) { mutableStateOf(false) }
            fun hostOf(id: String?): Host? = id?.let { hid ->
                hosts.firstOrNull { it.id == hid }
                    // 屏幕自己带着的那份(有完整凭据)优先于会话里清掉明文的那份:
                    // 否则 dev 跳转这类不在主机表里的主机,连上后实例一换,remember(host) 失效就悄悄重连。
                    ?: current.host.takeIf { it.id == hid }
                    ?: SessionRegistry[hid]?.host
            }
            fun trustKey(host: Host, fingerprint: String) {
                // 换一个 Host 实例 → 终端屏的 remember(host) 失效 → 带着新指纹重连。
                // 追加信任,不抹掉这台主机已有的其它主机密钥。
                val trusted = host.withTrustedHostKey(fingerprint)
                if (hosts.any { it.id == trusted.id }) {
                    persist(hosts.map { if (it.id == trusted.id) it.withTrustedHostKey(fingerprint) else it })
                }
                // 主窗格指纹变了要换 Screen 里的 Host 实例以触发重连。
                if (current.host.id == trusted.id) onScreen(current.copy(host = trusted))
            }
            // 跳板机的指纹存到跳板机那台上;主机表一变,终端屏拿到新的跳板机实例,随之重连。
            fun trustJumpKey(jump: Host, fingerprint: String) {
                persist(hosts.map { if (it.id == jump.id) it.withTrustedHostKey(fingerprint) else it })
            }
            // 连上 / 接管的那一刻记一笔"最近使用"(失败和自动重连不算)。
            fun connected(id: String) {
                persist(hosts.map { if (it.id == id) it.copy(lastUsed = System.currentTimeMillis()) else it })
            }
            if (pickingBeside) {
                PickBesideSessionDialog(
                    excludeId = current.host.id,
                    hosts = hosts,
                    onPick = { picked ->
                        val next = openBeside(current.host.id, termCompanionId, picked.id)
                        onTerminalHost(next.first)
                        onTerminalCompanion(next.second)
                        onPaneFocus(next.third)
                        pickingBeside = false
                    },
                    onDismiss = { pickingBeside = false },
                )
            }
            if (panes.dual) {
                val left = hostOf(panes.leftId)
                val right = hostOf(panes.rightId)
                if (left != null && right != null) {
                    DualTerminalPanes(
                        left = left,
                        right = right,
                        focus = panes.focus,
                        onFocus = onPaneFocus,
                        onExitPane = { side ->
                            // 关掉这一侧的会话,另一侧留下。
                            val closing = if (side == PaneSide.Left) left.id else right.id
                            SessionRegistry.close(closing)
                            val next = closeFocusedPane(current.host.id, termCompanionId, side)
                            onTerminalHost(next.first)
                            onTerminalCompanion(next.second)
                            onPaneFocus(next.third)
                            if (next.first == null) onScreen(land(current.back))
                            else {
                                hostOf(next.first)?.let { keep ->
                                    onScreen(Screen.Terminal(keep, back = current.back))
                                }
                            }
                        },
                        onSwap = {
                            val (a, b) = swapPanes(current.host.id, termCompanionId)
                            onTerminalHost(a)
                            onTerminalCompanion(b)
                            onPaneFocus(if (paneFocus == PaneSide.Left) PaneSide.Right else PaneSide.Left)
                            hostOf(a)?.let { onScreen(Screen.Terminal(it, back = current.back)) }
                        },
                        onOpenBeside = { pickingBeside = true },
                        onTrustKey = ::trustKey,
                        onTrustJumpKey = ::trustJumpKey,
                        // 保留原来的终端页(双栏 / 主窗格)当返回目标;文件页只换成被点那一侧的主机。
                        onFiles = { h -> onScreen(Screen.Files(current, h)) },
                        onEditHost = { h ->
                            onTerminalHost(null)
                            onScreen(Screen.Editor(h, back = current.back))
                        },
                        onConnected = ::connected,
                        deadSession = current.dead,
                    )
                }
            } else {
                val shown = hostOf(panes.leftId) ?: current.host
                TerminalScreen(
                    host = shown,
                    // 断线会话属于哪台主机就只给哪台(窄屏只显示副窗格时别把别台的死会话塞进来)。
                    initialSession = current.dead?.takeIf { it.hostId == shown.id },
                    onExit = {
                        onTerminalHost(null)
                        onScreen(land(current.back))
                    },
                    onTrustKey = { fingerprint -> trustKey(shown, fingerprint) },
                    onTrustJumpKey = ::trustJumpKey,
                    // 文件页记着被点那一侧的主机,返回仍是原来的终端页(展开后双栏不塌)。
                    onFiles = { onScreen(Screen.Files(current, shown)) },
                    onConnected = ::connected,
                    onEditHost = {
                        onTerminalHost(null)
                        onScreen(Screen.Editor(shown, back = current.back))
                    },
                    onEditJump = { jump ->
                        onTerminalHost(null)
                        onScreen(Screen.Editor(jump, back = current.back))
                    },
                    onOpenBeside = { pickingBeside = true },
                    onSwitchHost = { host ->
                        onTerminalHost(host.id)
                        onScreen(Screen.Terminal(host))
                    },
                )
            }
        }

        is Screen.Files -> {
            val session = SessionRegistry.sessions.collectAsState().value[current.host.id]
            // 断线时把最后那份会话对象带回去:终端页拿到它才会摆「已断开 · 重新连接」,
            // 而不是当成新开的一屏立刻自动拨号(加锁主机还会平白弹一次指纹框)。
            var lastSession by remember(current.host.id) { mutableStateOf<TerminalSession?>(null) }
            LaunchedEffect(session) { if (session != null) lastSession = session }
            // 连接断了(对端关了 / 被断开):没有文件可看,退回终端页(那里有「重新连接」)。
            LaunchedEffect(session == null) { if (session == null) onScreen(current.terminal.copy(dead = lastSession)) }
            if (session != null) {
                FilesPane(
                    host = current.host,
                    session = session,
                    chrome = FilesChrome.Phone(onLeave = { onScreen(current.terminal) }),
                    focusRequest = 1,
                )
            }
        }
       }
    }

    // 同一台主机的终端换了实例(信任新指纹后重连)不算换页,不做动画。
    // 主机页的 rememberSaveable(列表滚到哪)存在 holder 里,推进去再回来还在;
    // 编辑页和终端每次都是新开的,不用存。
    val pages = rememberSaveableStateHolder()
    rememberTransition(seek, label = "page").AnimatedContent(
        contentKey = {
            when (it) {
                Screen.Home -> "home"
                is Screen.HostInfo -> "info:" + it.hostId
                Screen.Fonts -> "fonts"
                is Screen.Editor -> "editor"
                is Screen.Terminal -> "term:" + it.host.id + ":" + (termCompanionId ?: "")
                is Screen.Files -> "files:" + it.host.id
            }
        },
        transitionSpec = { with(Motion) { push(forward = targetState.depth() > initialState.depth(), linear = dragging.value) } },
    ) { current ->
        if (current == Screen.Home) pages.SaveableStateProvider("home") { page(current) } else page(current)
    }
}
