package dev.xssh.android

import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.annotation.PluralsRes
import androidx.annotation.StringRes
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withContext
import uniffi.xssh_ffi.FfiException
import uniffi.xssh_ffi.RemoteEntry
import uniffi.xssh_ffi.Session
import uniffi.xssh_ffi.Sftp
import uniffi.xssh_ffi.TransferListener

/* ─────────────────────────────── 远端文件(SFTP)的传输引擎 ───────────────────────────────

   SFTP 和终端共用同一条 SSH 连接(Rust 那边在同一连接上再开一个 sftp 子系统通道),
   不用再认证一次。通道第一次打开文件面板时才开,会话断开时一起关。

   传输跑在会话的作用域里,不跟着界面走:切回终端、切到别的会话,下载照样在跑,回来还看得到进度。
   一次跑一批;正在传时再开下载 / 上传 / 分享会**排队**,当前批结束后自动接着跑(M3.73)。
   文件内容不经过 Kotlin —— 目标 / 来源的文件描述符直接交给 Rust,边读边写。

   下载去哪儿(和浏览器一样,不每次都问):
   - 「下载」:系统「下载 / X-SSH」目录(MediaStore,Android 10+ 不要任何权限);文件夹按原样的层级放进去。
   - 「下载到…」:用户挑一个文件夹(系统文件夹选择器),一次性。
   - 「打开」:下到应用缓存 open/<批号>/,交给别的应用查看(FileProvider)。
   - 「分享」:下到 share/<批号>/,再交给系统分享面板(可落到别的应用);同一份 URI 也可给鼠标拖出用。
*/

/** 一批传输的进度:[done] / [total] 是整批的字节数,[name] 是正在传的那个,第 [index] 个、共 [count] 个。[count] 为 0 = 还在清点。 */
data class Transfer(
    val name: String,
    val upload: Boolean,
    val done: Long,
    val total: Long,
    val index: Int,
    val count: Int,
)

/**
 * 一句给人看的话:字符串资源 + 参数,到界面上再取成文字(这里没有 Context;取的时候也跟着当前界面语言)。
 * 参数本身也可以是 [FileText]。[raw] 是原话(服务端 / 系统给的错误文本),不翻译。[count] 不为 null 时 [id] 是复数资源。
 */
class FileText private constructor(
    val id: Int,
    val count: Int?,
    val args: List<Any>,
    val raw: String?,
) {
    companion object {
        fun of(@StringRes id: Int, vararg args: Any) = FileText(id, null, args.toList(), null)

        fun plural(@PluralsRes id: Int, count: Int, vararg args: Any) = FileText(id, count, args.toList(), null)

        fun raw(text: String) = FileText(0, null, emptyList(), text)
    }
}

/** 带着一句给人看的话的失败:[reason] 取的就是它。 */
class FileTextException(val text: FileText) : Exception()

/** 面板底部的一句提示。[action] 是跟在后面的按钮(「打开」)。[id] 让同一句话再来一次也能重新显示。 */
class Notice(
    val text: FileText,
    val error: Boolean,
    val action: Pair<FileText, () -> Unit>? = null,
    val id: Long = SystemClock.uptimeMillis(),
)

/** 要上传的一个本机文件。[name] 可以带 `/`(上传文件夹时是相对路径)。 */
data class UploadItem(val uri: Uri, val name: String, val size: Long)

/** 下载的目的地:系统下载目录下的 X-SSH。 */
const val DownloadFolder = "X-SSH"

/** 传输里的一步(一个文件)。[undo] 在它失败 / 被取消时清理半截产物。 */
private class Step(val name: String, val size: Long, val run: (TransferListener) -> Unit, val undo: () -> Unit = {})

class RemoteFiles(session: Session, private val scope: CoroutineScope) {
    /** 当前连接。断线重连后换成新的那条(见 [rebind]),旧连接上的 SFTP 通道随之作废。 */
    @Volatile
    private var session: Session = session

    /** 断线重连:改用新连接,旧通道丢掉,下次用到时在新连接上重开。 */
    fun rebind(newSession: Session) {
        // 换连接和摘掉旧句柄要在同一把锁里:先换 session 再 reset 的话,中间进来的
        // withSftp 会拿着旧连接的句柄去用(对端已经断了,白等 10 秒超时)。
        val old = synchronized(lock) {
            session = newSession
            sftp.also { sftp = null }
        }
        if (old != null) releaseWhenIdle(old)
    }

    private val lock = Any()
    private var sftp: Sftp? = null
    private var closed = false

    /** 上次看到的目录和内容:切回文件面板时先摆出来,再在后台刷新。只在主线程读写。 */
    var cwd: String? = null
    var cached: List<RemoteEntry>? = null

    private val _transfer = MutableStateFlow<Transfer?>(null)
    val transfer: StateFlow<Transfer?> = _transfer

    /** 还在排队、没开跑的批数(不含当前这批)。 */
    private val _queued = MutableStateFlow(0)
    val queued: StateFlow<Int> = _queued

    /** 我们自己改了远端(上传完成):面板据此重新列一次。 */
    private val _changed = MutableStateFlow(0)
    val changed: StateFlow<Int> = _changed

    private val _notice = MutableStateFlow<Notice?>(null)
    val notice: StateFlow<Notice?> = _notice

    /** 打开 / 分享落到本地后的 URI,供鼠标拖出复用(远端路径 → content URI)。 */
    private val cachedUris = mutableMapOf<String, Uri>()

    /** 缓存表变更次数:界面 collect 后才能在分享 / 打开完成后挂上拖源。 */
    private val _cacheEpoch = MutableStateFlow(0)
    val cacheEpoch: StateFlow<Int> = _cacheEpoch

    private data class Batch(
        val upload: Boolean,
        val label: String,
        val prepare: (Sftp) -> List<Step>,
        val finish: suspend (sent: Int, steps: List<Step>, failure: Throwable?, cancelled: Boolean) -> Unit,
        val cancelled: AtomicBoolean = AtomicBoolean(false),
    )

    private val batches = TransferQueue<Batch>()
    /** 当前批的取消句柄;读写都在 [lock] 里(取消侧无锁读,所以 @Volatile)。 */
    @Volatile
    private var currentCancel: AtomicBoolean? = null

    fun notify(text: FileText, error: Boolean = false, action: Pair<FileText, () -> Unit>? = null) {
        _notice.value = Notice(text, error, action)
    }

    /** 远端路径是否已有本地可拖出的 URI(打开 / 分享之后)。 */
    fun cachedUri(path: String): Uri? = synchronized(lock) { cachedUris[path] }

    /** 删掉某个批次的缓存目录时,把指向它的 URI 也清掉 —— 不然拖出去的还是已删除文件的 URI。 */
    private fun forgetCachedBatch(batchId: String) {
        synchronized(lock) {
            val stale = cachedUris.keys.filter { cachedUris[it]?.path?.contains(batchId) == true }
            if (stale.isEmpty()) return
            stale.forEach { cachedUris.remove(it) }
            _cacheEpoch.value++
        }
    }

    /** 每个通道当前有几个调用在用它(在途传输 / 列目录……),以及等着空闲后释放的通道。都由 [lock] 保护。 */
    private val inFlight = HashMap<Sftp, Int>()
    private val pendingRelease = HashSet<Sftp>()

    /** 阻塞调用(在 IO 线程)。通道没开就先开。 */
    private fun <T> withSftp(block: (Sftp) -> T): T {
        // 计数必须和「拿到句柄」在同一个锁里完成:先拿句柄再计数的话,中间一个并发的
        // reset() / rebind 看到计数为 0 就会把它 shutdown 掉。
        val s: Sftp = synchronized(lock) {
            if (closed) throw FileTextException(FileText.of(R.string.files_disconnected))
            sftp?.also { inFlight[it] = (inFlight[it] ?: 0) + 1 }
        } ?: openSftpOutsideLock()
        try {
            return block(s)
        } catch (t: CancellationException) {
            // 换目录会 cancel 上一次 list —— 通道本身没坏,别丢掉。
            throw t
        } catch (t: FfiException.Cancelled) {
            // 用户在传输里点了取消(进度回调返回 false):同样不是通道的错。
            throw t
        } catch (t: Throwable) {
            // 通道坏了(EOF、连接断了、子系统挂了):别把死句柄留给下一次调用 ——
            // 否则换目录 / 再传一次都还是同一个坏通道,要等用户点「重试」才会重开。
            // 只在它还是当前那一个时才丢(并发的 reset / rebind 可能已经换过了),
            // 释放照 reset() 的做法丢到 IO 线程,别在调用线程上等。
            val dropped = synchronized(lock) {
                if (shouldDropSftpHandle(sftp, s)) {
                    sftp = null
                    true
                } else {
                    false
                }
            }
            if (dropped) releaseWhenIdle(s)
            throw t
        } finally {
            var shouldRelease = false
            synchronized(lock) {
                val n = (inFlight[s] ?: 1) - 1
                if (n <= 0) {
                    inFlight.remove(s)
                    shouldRelease = pendingRelease.remove(s)
                } else {
                    inFlight[s] = n
                }
            }
            if (shouldRelease) scope.launch(Dispatchers.IO) { release(s) }
        }
    }

    /**
     * 在锁外开 SFTP 通道。
     *
     * 开通道是阻塞调用(死连接上最长 10 秒),不能在锁里做 —— 主线程在组合期读 [cachedUri]、
     * 点「重试」走 [reset] 都要这把锁,会被一起冻住。并发打开时用先存下的那个,自己这份放掉;
     * 开通道期间断线重连换了连接的话,这份属于旧连接,丢掉用新连接重开。
     */
    private fun openSftpOutsideLock(): Sftp {
        while (true) {
            val sess = session
            val candidate = sess.openSftp()
            val chosen = synchronized(lock) {
                val cur = sftp
                when {
                    closed || session !== sess -> null
                    cur != null -> {
                        // 别人先开好了:用它的,并在这里记一次在途计数(调用方不再加)。
                        inFlight[cur] = (inFlight[cur] ?: 0) + 1
                        cur
                    }
                    else -> {
                        sftp = candidate
                        inFlight[candidate] = (inFlight[candidate] ?: 0) + 1
                        candidate
                    }
                }
            }
            if (chosen != null) {
                if (chosen !== candidate) scope.launch(Dispatchers.IO) { release(candidate) }
                return chosen
            }
            if (synchronized(lock) { closed }) {
                scope.launch(Dispatchers.IO) { release(candidate) }
                throw FileTextException(FileText.of(R.string.files_disconnected))
            }
            scope.launch(Dispatchers.IO) { release(candidate) }
        }
    }

    /** 丢掉当前通道,下次用到时重开(列目录失败后点「重试」)。 */
    fun reset() {
        val old = synchronized(lock) { sftp.also { sftp = null } } ?: return
        releaseWhenIdle(old)
    }

    /** 释放一个不再当「当前通道」用的句柄:还有调用在用(在途传输 / 列目录)就等最后一个退出再
     *  shutdown,别把正在用的通道关掉(一个失败的状态操作 / 点重试不该打断在途传输)。 */
    private fun releaseWhenIdle(s: Sftp) {
        val idle = synchronized(lock) {
            if ((inFlight[s] ?: 0) <= 0) true
            else {
                pendingRelease.add(s)
                false
            }
        }
        if (idle) scope.launch(Dispatchers.IO) { release(s) }
    }

    private fun release(s: Sftp) {
        runCatching { s.shutdown() }
        runCatching { s.destroy() }
    }

    suspend fun home(): String = withContext(Dispatchers.IO) { withSftp { it.home() } }

    suspend fun list(path: String): List<RemoteEntry> = withContext(Dispatchers.IO) { withSftp { it.list(path) } }

    suspend fun isDir(path: String): Boolean = withContext(Dispatchers.IO) { withSftp { it.isDir(path) } }

    suspend fun mkdir(path: String) = withContext(Dispatchers.IO) { withSftp { it.mkdir(path) } }

    suspend fun rename(from: String, to: String) = withContext(Dispatchers.IO) { withSftp { it.rename(from, to) } }

    /** 删除;文件夹连同里面的东西一起删。符号链接只删链接本身,不跟进去。一项失败就停(抛出)。 */
    suspend fun remove(entries: List<RemoteEntry>) = withContext(Dispatchers.IO) {
        withSftp { s -> entries.forEach { removeTree(s, it.path, it.isDir && !it.isLink) } }
    }

    private fun removeTree(s: Sftp, path: String, dir: Boolean) {
        if (dir) s.list(path).forEach { removeTree(s, it.path, it.isDir && !it.isLink) }
        s.remove(path, dir)
    }

    /** 只取消当前这批;排队里的接着跑。 */
    fun cancelTransfer() {
        currentCancel?.set(true)
    }

    /** 取消当前批并丢掉排队;给 TransferBar「全部取消」和 [close] 用。 */
    fun cancelAllTransfers() {
        currentCancel?.set(true)
        val dropped = batches.cancelPending()
        _queued.value = batches.pendingCount
        if (dropped.isNotEmpty()) {
            notify(FileText.plural(R.plurals.files_queue_cleared, dropped.size, dropped.size))
        }
    }

    /**
     * 入队或立刻开跑:先 [prepare](在 IO 线程清点),再一个一个传。
     * 忙时入队并提示排位;当前批结束后自动 [poll] 下一批。
     */
    private fun runBatch(
        upload: Boolean,
        label: String,
        prepare: (Sftp) -> List<Step>,
        finish: suspend (sent: Int, steps: List<Step>, failure: Throwable?, cancelled: Boolean) -> Unit,
    ) {
        val batch = Batch(upload, label, prepare, finish)
        // 队列的空闲判定和 currentCancel 的赋值在同一把锁里:否则上一批的 finally 在
        // poll() 返回 null 之后、清 currentCancel 之前,新一批可能已经写好了自己的取消
        // 句柄,再被上一批清成 null,取消就失效了。
        val position: Int? = synchronized(lock) {
            val pos = batches.offer(batch)
            if (pos == null) currentCancel = batch.cancelled
            pos
        }
        _queued.value = batches.pendingCount
        if (position != null) {
            notify(FileText.plural(R.plurals.files_transfer_queued, position, position))
            return
        }
        launchBatch(batch)
    }

    private fun launchBatch(batch: Batch) {
        _transfer.value = Transfer(batch.label, batch.upload, 0, 0, 0, 0)
        scope.launch(Dispatchers.IO) {
            var steps = emptyList<Step>()
            var sent = 0
            var failure: Throwable? = null
            try {
                steps = withSftp(batch.prepare)
                val total = steps.sumOf { it.size.coerceAtLeast(0) }
                var base = 0L
                for ((index, step) in steps.withIndex()) {
                    if (batch.cancelled.get()) break
                    val at = Transfer(step.name, batch.upload, base, total, index, steps.size)
                    _transfer.value = at
                    val listener = object : TransferListener {
                        // A throw here becomes a Rust-side panic (uniffi turns
                        // callback failures into panic!) that unwinds *past*
                        // upload's temp-file cleanup — keep it impossible.
                        override fun progress(done: ULong, total: ULong): Boolean = try {
                            _transfer.value = at.copy(done = base + done.toLong())
                            !batch.cancelled.get()
                        } catch (t: Throwable) {
                            Log.w(TAG, "progress callback failed: ${t.message}")
                            !batch.cancelled.get()
                        }
                    }
                    val result = runCatching { step.run(listener) }
                    if (result.isFailure) {
                        runCatching { step.undo() }
                        failure = result.exceptionOrNull()
                        break
                    }
                    base += step.size.coerceAtLeast(0)
                    sent++
                }
            } catch (e: Throwable) {
                failure = e
            }
            _transfer.value = null
            val wasCancelled = batch.cancelled.get() || failure is FfiException.Cancelled
            // 收尾回调(开文件 / 弹分享)抛了、或这里被取消,下面的 poll() 也必须跑:
            // 否则 running 永远为真,之后的上传 / 下载全部卡在"排队中"。
            try {
                withContext(Dispatchers.Main) {
                    batch.finish(sent, steps, if (wasCancelled) null else failure, wasCancelled)
                }
            } catch (t: Throwable) {
                Log.w(TAG, "batch finish failed: ${t.message}")
            } finally {
                var next: Batch? = null
                synchronized(lock) {
                    next = batches.poll()
                    _queued.value = batches.pendingCount
                    if (next != null) currentCancel = next!!.cancelled
                    else if (currentCancel === batch.cancelled) currentCancel = null
                }
                next?.let { launchBatch(it) }
            }
        }
    }

    /** 把要下载的远端项展开成一个个文件(文件夹递归;指向目录的链接跳过,免得绕圈)。[rel] 是在目的地里的相对目录。 */
    private fun plan(s: Sftp, entry: RemoteEntry, rel: List<String>, out: MutableList<Pair<List<String>, RemoteEntry>>) {
        when {
            entry.isDir && !entry.isLink -> s.list(entry.path).forEach { plan(s, it, rel + localSafe(entry.name), out) }
            entry.isLink && s.isDir(entry.path) -> Unit
            else -> out += rel to entry
        }
    }

    private fun downloadSteps(
        s: Sftp,
        entries: List<RemoteEntry>,
        resolver: ContentResolver,
        sink: Sink,
        created: MutableList<Uri>,
    ): List<Step> {
        val jobs = mutableListOf<Pair<List<String>, RemoteEntry>>()
        entries.forEach { plan(s, it, emptyList(), jobs) }
        return jobs.map { (rel, entry) ->
            var target: Uri? = null
            Step(
                name = entry.name,
                size = entry.size.toLong(),
                run = { listener ->
                    val uri = sink.create(rel, localSafe(entry.name)).also { target = it }
                    val pfd = openForWrite(resolver, uri) ?: throw FileTextException(FileText.of(R.string.files_cannot_write, entry.name))
                    // use:通道没开成(还没交给 Rust)时描述符也要关;交出去之后 close 是空操作。
                    pfd.use { withSftp { it.downloadToFd(entry.path, pfd.detachFd(), listener) } }
                    sink.finish(uri)
                    created += uri
                },
                undo = { target?.let { runCatching { sink.discard(it) } } },
            )
        }
    }

    /** 下载到系统「下载 / X-SSH」。Android 9 及以下没有 MediaStore.Downloads,返回 false(界面改问目的地)。 */
    fun download(entries: List<RemoteEntry>, context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
        val app = context.applicationContext // 见 open():收尾回调里不攥 Activity
        val resolver = context.contentResolver
        val created = mutableListOf<Uri>()
        // 在版本判断之后、lambda 之外建好:这样编译器和 lint 都看得见"只有 Android 10+ 才会走到这里"。
        val sink = MediaStoreSink(resolver)
        runBatch(
            upload = false,
            label = entries.singleOrNull()?.name ?: context.resources.getQuantityString(R.plurals.files_items, entries.size, entries.size),
            prepare = { s -> downloadSteps(s, entries, resolver, sink, created) },
        ) { sent, steps, failure, wasCancelled ->
            reportDownload(app, sent, steps, failure, wasCancelled, created, FileText.of(R.string.files_downloads_folder, DownloadFolder))
        }
        return true
    }

    /** 下载到用户挑的文件夹 [tree](`ACTION_OPEN_DOCUMENT_TREE` 的结果)。 */
    fun downloadTo(entries: List<RemoteEntry>, tree: Uri, context: Context) {
        val app = context.applicationContext // 见 open():收尾回调里不攥 Activity
        val resolver = context.contentResolver
        val created = mutableListOf<Uri>()
        val where = treeName(resolver, tree)?.let(FileText::raw) ?: FileText.of(R.string.files_selected_folder)
        runBatch(
            upload = false,
            label = entries.singleOrNull()?.name ?: context.resources.getQuantityString(R.plurals.files_items, entries.size, entries.size),
            prepare = { s -> downloadSteps(s, entries, resolver, TreeSink(resolver, tree), created) },
        ) { sent, steps, failure, wasCancelled ->
            reportDownload(app, sent, steps, failure, wasCancelled, created, where)
        }
    }

    private fun reportDownload(
        context: Context,
        sent: Int,
        steps: List<Step>,
        failure: Throwable?,
        wasCancelled: Boolean,
        created: List<Uri>,
        where: FileText,
    ) {
        when {
            wasCancelled -> notify(
                if (sent > 0) FileText.plural(R.plurals.files_cancelled_downloaded, sent, sent) else FileText.of(R.string.files_cancelled),
            )
            failure != null -> notify(FileText.of(R.string.files_download_failed, failure.reason()), error = true)
            steps.isEmpty() -> notify(FileText.of(R.string.files_nothing_to_download))
            steps.size == 1 -> {
                val uri = created.firstOrNull()
                // 重名时系统会改成「xxx (1).conf」:提示里说实际存成的名字。
                val name = uri?.let { displayName(context.contentResolver, it) } ?: steps[0].name
                notify(
                    FileText.of(R.string.files_downloaded_one, name, where),
                    action = uri?.let { FileText.of(R.string.files_open) to { view(context, it, name) } },
                )
            }
            else -> notify(FileText.plural(R.plurals.files_downloaded_many, steps.size, steps.size, where))
        }
    }

    /** 打开:下载到应用缓存 open/<批号>/,再交给能看它的应用。 */
    fun open(entry: RemoteEntry, context: Context) {
        // 传输排在会话作用域里,可能比这个 Activity 活得久:收尾回调里只留 applicationContext,
        // 不能攥着 Activity(转屏 / 退出后它就泄漏了,再拿它去 startActivity 也是在一个死窗口上)。
        val app = context.applicationContext
        val batchId = UUID.randomUUID().toString()
        val dir = File(context.cacheDir, "open/$batchId")
        val file = File(dir, localSafe(entry.name))
        runBatch(
            upload = false,
            label = entry.name,
            prepare = {
                // 只清别的批,别动正在排队的。指向被删目录的 URI 缓存一并清掉。
                File(app.cacheDir, "open").listFiles()?.forEach { old ->
                    if (old.name != batchId) {
                        runCatching { old.deleteRecursively() }
                        forgetCachedBatch(old.name)
                    }
                }
                dir.mkdirs()
                listOf(
                    Step(
                        name = entry.name,
                        size = entry.size.toLong(),
                        run = { listener ->
                            val pfd = ParcelFileDescriptor.open(
                                file,
                                ParcelFileDescriptor.MODE_WRITE_ONLY or ParcelFileDescriptor.MODE_CREATE or
                                    ParcelFileDescriptor.MODE_TRUNCATE,
                            )
                            pfd.use { withSftp { it.downloadToFd(entry.path, pfd.detachFd(), listener) } }
                        },
                        undo = { file.delete(); runCatching { dir.delete() } },
                    ),
                )
            },
        ) { sent, _, failure, wasCancelled ->
            when {
                wasCancelled -> {
                    runCatching { dir.deleteRecursively() }
                    notify(FileText.of(R.string.files_cancelled))
                }
                failure != null -> {
                    runCatching { dir.deleteRecursively() }
                    notify(FileText.of(R.string.files_open_failed, failure.reason()), error = true)
                }
                sent == 1 -> {
                    val uri = androidx.core.content.FileProvider.getUriForFile(app, "${app.packageName}.files", file)
                    synchronized(lock) { cachedUris[entry.path] = uri; _cacheEpoch.value++ }
                    view(app, uri, entry.name)
                }
            }
        }
    }

    /**
     * 分享:下载到 share/<批号>/(目录递归展开成文件),再交给系统分享面板。
     * 走同一条传输队列,忙时自动排队。成功后 URI 写入 [cachedUris],Pad/Fold 鼠标可再拖出。
     */
    fun share(entries: List<RemoteEntry>, context: Context) {
        if (entries.isEmpty()) return
        val app = context.applicationContext // 见 open():收尾回调里不攥 Activity
        // 用调用方(Activity)的上下文现在取:应用内换的语言只套在 Activity 上,applicationContext 取到的是系统语言。
        val chooserTitle = context.getString(R.string.files_share)
        val batchId = UUID.randomUUID().toString()
        val dir = File(context.cacheDir, "share/$batchId")
        val created = mutableListOf<Pair<String, File>>() // remote path → local file
        runBatch(
            upload = false,
            label = entries.singleOrNull()?.name
                ?: context.resources.getQuantityString(R.plurals.files_items, entries.size, entries.size),
            prepare = { s ->
                File(app.cacheDir, "share").listFiles()?.forEach { old ->
                    if (old.name != batchId) {
                        runCatching { old.deleteRecursively() }
                        forgetCachedBatch(old.name)
                    }
                }
                dir.mkdirs()
                val jobs = mutableListOf<Pair<List<String>, RemoteEntry>>()
                entries.forEach { plan(s, it, emptyList(), jobs) }
                if (jobs.isEmpty()) emptyList()
                else jobs.map { (rel, entry) ->
                    val local = File(dir, (rel + localSafe(entry.name)).joinToString("/"))
                    Step(
                        name = entry.name,
                        size = entry.size.toLong(),
                        run = { listener ->
                            local.parentFile?.mkdirs()
                            val pfd = ParcelFileDescriptor.open(
                                local,
                                ParcelFileDescriptor.MODE_WRITE_ONLY or ParcelFileDescriptor.MODE_CREATE or
                                    ParcelFileDescriptor.MODE_TRUNCATE,
                            )
                            pfd.use { withSftp { it.downloadToFd(entry.path, pfd.detachFd(), listener) } }
                            created += entry.path to local
                        },
                        undo = { local.delete() },
                    )
                }
            },
        ) { sent, steps, failure, wasCancelled ->
            when {
                wasCancelled -> {
                    runCatching { dir.deleteRecursively() }
                    notify(
                        if (sent > 0) FileText.plural(R.plurals.files_cancelled_downloaded, sent, sent)
                        else FileText.of(R.string.files_cancelled),
                    )
                }
                failure != null -> {
                    runCatching { dir.deleteRecursively() }
                    notify(FileText.of(R.string.files_share_failed, failure.reason()), error = true)
                }
                steps.isEmpty() -> {
                    runCatching { dir.deleteRecursively() }
                    notify(FileText.of(R.string.files_nothing_to_share))
                }
                else -> {
                    val uris = created.map { (remote, file) ->
                        val uri = androidx.core.content.FileProvider.getUriForFile(
                            app,
                            "${app.packageName}.files",
                            file,
                        )
                        synchronized(lock) { cachedUris[remote] = uri }
                        uri
                    }
                    if (uris.isNotEmpty()) _cacheEpoch.value++
                    shareOut(app, uris, created.map { it.second.name }, chooserTitle)
                }
            }
        }
    }

    private fun shareOut(context: Context, uris: List<Uri>, names: List<String>, chooserTitle: String) {
        if (uris.isEmpty()) return
        val intent = if (uris.size == 1) {
            Intent(Intent.ACTION_SEND)
                .setType(viewMime(names[0]))
                .putExtra(Intent.EXTRA_STREAM, uris[0])
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE)
                .setType("*/*")
                .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
        }
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            // 传进来的是 applicationContext(不是 Activity):没有任务栈,必须 NEW_TASK。
            context.startActivity(
                Intent.createChooser(intent, chooserTitle).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        } catch (_: ActivityNotFoundException) {
            notify(FileText.of(R.string.files_no_app, names.firstOrNull() ?: ""), error = true)
        }
    }

    private fun view(context: Context, uri: Uri, name: String) {
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, viewMime(name))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            notify(FileText.of(R.string.files_no_app, name), error = true)
        }
    }

    /**
     * 上传到远端目录 [dir](同名文件覆盖)。[dirs] 是要先建好的子目录(上传文件夹时,相对 [dir],浅的在前)。
     */
    fun upload(dir: String, items: List<UploadItem>, context: Context, dirs: List<String> = emptyList()) {
        if (items.isEmpty() && dirs.isEmpty()) return
        val resolver = context.contentResolver
        val top = dirs.firstOrNull() ?: items.singleOrNull()?.name
        runBatch(
            upload = true,
            label = top ?: context.resources.getQuantityString(R.plurals.files_n_files, items.size, items.size),
            prepare = { s ->
                // 目录已经在了就接着用(合并);建不了又不是目录才算错。
                dirs.forEach { rel ->
                    val at = joinPath(dir, rel)
                    runCatching { s.mkdir(at) }.onFailure { if (!s.isDir(at)) throw it }
                }
                items.map { item ->
                    Step(
                        name = item.name.substringAfterLast('/'),
                        size = item.size.coerceAtLeast(0),
                        run = { listener ->
                            val pfd = resolver.openFileDescriptor(item.uri, "r") ?: throw FileTextException(FileText.of(R.string.files_cannot_read, item.name))
                            val size = pfd.statSize.takeIf { it >= 0 } ?: item.size.coerceAtLeast(0)
                            // 走 withSftp:通道在传输中死了就丢掉重连,别让下一次操作白白再失败一次。
                            pfd.use { withSftp { it.uploadFromFd(joinPath(dir, item.name), pfd.detachFd(), size.toULong(), listener) } }
                        },
                    )
                }
            },
        ) { sent, steps, failure, wasCancelled ->
            if (sent > 0 || dirs.isNotEmpty()) _changed.value++
            when {
                wasCancelled -> notify(
                    if (sent > 0) FileText.plural(R.plurals.files_cancelled_uploaded, sent, sent) else FileText.of(R.string.files_cancelled),
                )
                failure != null -> notify(FileText.of(R.string.files_upload_failed, failure.reason()), error = true)
                dirs.isNotEmpty() -> notify(FileText.plural(R.plurals.files_uploaded_folder, steps.size, dirs.first(), steps.size))
                steps.size == 1 -> notify(FileText.of(R.string.files_uploaded_one, steps[0].name))
                else -> notify(FileText.plural(R.plurals.files_uploaded_many, steps.size, steps.size))
            }
        }
    }

    fun close() {
        currentCancel?.set(true)
        batches.cancelPending()
        _queued.value = 0
        synchronized(lock) { cachedUris.clear() }
        val old = synchronized(lock) {
            closed = true
            sftp.also { sftp = null }
        } ?: return
        // 在途传输还在用这个句柄:等它们退出再释放(和 reset / rebind 一样),
        // 直接 release 会和阻塞中的 SFTP 调用并发 shutdown / destroy。
        releaseWhenIdle(old)
    }

    fun closeAsync() {
        scope.launch(Dispatchers.IO) { close() }
    }
}

/**
 * 远端给的名字落到本地之前清一遍:服务器说了算的字符串不能直接当路径用。
 * `/`、`\`、NUL 换成 `_`;空名字、`.`、`..`(会跳出目标目录)整个换成 `_`。
 */
internal fun localSafe(name: String): String {
    val t = name.replace('/', '_').replace('\\', '_').replace('\u0000', '_')
    return if (t.isBlank() || t == "." || t == "..") "_" else t
}

/* ─────────────────────────────── 下载目的地 ─────────────────────────────── */

private interface Sink {
    /** 在相对目录 [rel] 里建一个名叫 [name] 的新文件(重名由系统加「(1)」)。 */
    fun create(rel: List<String>, name: String): Uri

    /** 写完了(MediaStore 要把「待定」标记去掉,别的应用才看得见)。 */
    fun finish(uri: Uri) {}

    fun discard(uri: Uri)
}

/** 系统「下载 / X-SSH / 原来的层级」。不用任何权限,文件管理和别的应用都看得到。Android 10 才有这套接口。 */
@androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
private class MediaStoreSink(private val resolver: ContentResolver) : Sink {
    override fun create(rel: List<String>, name: String): Uri {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, fileMime(name))
            put(
                MediaStore.MediaColumns.RELATIVE_PATH,
                (listOf(Environment.DIRECTORY_DOWNLOADS, DownloadFolder) + rel).joinToString("/") + "/",
            )
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        return resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw FileTextException(FileText.of(R.string.files_cannot_create_in_downloads, name))
    }

    override fun finish(uri: Uri) {
        resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
    }

    override fun discard(uri: Uri) {
        resolver.delete(uri, null, null)
    }
}

/** 用户挑的文件夹(文档树)。子目录按需建一次、记住。 */
private class TreeSink(private val resolver: ContentResolver, tree: Uri) : Sink {
    private val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    private val dirs = mutableMapOf<List<String>, Uri>(emptyList<String>() to root)

    private fun dir(rel: List<String>): Uri = dirs.getOrPut(rel) {
        val parent = dir(rel.dropLast(1))
        DocumentsContract.createDocument(resolver, parent, DocumentsContract.Document.MIME_TYPE_DIR, rel.last())
            ?: throw FileTextException(FileText.of(R.string.files_cannot_create_folder, rel.last()))
    }

    override fun create(rel: List<String>, name: String): Uri =
        DocumentsContract.createDocument(resolver, dir(rel), fileMime(name), name) ?: throw FileTextException(FileText.of(R.string.files_cannot_create, name))

    override fun discard(uri: Uri) {
        DocumentsContract.deleteDocument(resolver, uri)
    }
}

/** 一个 content:// 的显示名。 */
private fun displayName(resolver: ContentResolver, uri: Uri): String? = runCatching {
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) c.getString(0) else null
    }
}.getOrNull()

/** 文档树(用户挑的文件夹)的名字,给提示用。 */
private fun treeName(resolver: ContentResolver, tree: Uri): String? = runCatching {
    val doc = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    resolver.query(doc, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst()) c.getString(0) else null
    }
}.getOrNull()

/**
 * 本机文件夹(用户挑的文档树)展开成要上传的文件和要先建的目录。相对路径以文件夹自己的名字开头。
 * 返回 (目录, 文件);目录浅的在前。
 */
fun walkLocalTree(resolver: ContentResolver, tree: Uri): Pair<List<String>, List<UploadItem>> {
    val rootId = DocumentsContract.getTreeDocumentId(tree)
    val rootName = treeName(resolver, tree)?.let { localSafe(it) } ?: "folder"
    val dirs = mutableListOf(rootName)
    val files = mutableListOf<UploadItem>()
    fun walk(docId: String, rel: String) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        )
        val found = mutableListOf<Triple<String, String, Pair<Boolean, Long>>>()
        resolver.query(children, columns, null, null, null)?.use { c ->
            while (c.moveToNext()) {
                val name = localSafe(c.getString(1))
                val dir = c.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR
                found += Triple(c.getString(0), name, dir to (if (c.isNull(3)) -1L else c.getLong(3)))
            }
        }
        found.forEach { (id, name, info) ->
            val (dir, size) = info
            if (dir) {
                dirs += "$rel/$name"
                walk(id, "$rel/$name")
            } else {
                files += UploadItem(DocumentsContract.buildDocumentUriUsingTree(tree, id), "$rel/$name", size)
            }
        }
    }
    walk(rootId, rootName)
    return dirs to files
}

/** 有的文档提供方不认 "wt"(写 + 截断),退回 "w"。 */
private fun openForWrite(resolver: ContentResolver, uri: Uri) =
    runCatching { resolver.openFileDescriptor(uri, "wt") }.getOrNull() ?: resolver.openFileDescriptor(uri, "w")

/** 给人看的失败原因:核心的错误文本就是服务端 / 系统给的原话;我们自己的失败带着翻译好的那句。 */
fun Throwable.reason(): FileText =
    (this as? FileTextException)?.text ?: FileText.raw(message?.ifBlank { null } ?: javaClass.simpleName)

private fun extension(name: String) = name.substringAfterLast('.', "").lowercase(Locale.ROOT)

/** 存文件时的类型:按扩展名猜,猜不出就是二进制(MediaStore 不会因此改名)。 */
private fun fileMime(name: String): String =
    MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension(name)) ?: "application/octet-stream"

/** 服务器上常见、但系统不认识的纯文本(配置、日志、脚本、没扩展名的)。 */
private val TextLike = setOf(
    "", "conf", "cfg", "ini", "log", "env", "yaml", "yml", "toml", "sh", "bash", "zsh", "py", "rb", "go", "rs",
    "service", "properties", "gradle", "kts", "md", "csv", "sql", "lock", "gitignore", "dockerfile",
)

/** 打开时给别的应用的类型:认不出、又像文本的按纯文本给,至少能用文本编辑器看。 */
private fun viewMime(name: String): String {
    val ext = extension(name)
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
        ?: if (ext in TextLike || '.' !in name) "text/plain" else "*/*"
}

/** SFTP 路径总是 `/` 分隔(和 Rust 的 `sftp::join` 一致)。 */
fun joinPath(dir: String, name: String): String = if (dir.endsWith('/')) dir + name else "$dir/$name"

/** 折叠绝对路径里的 `.` / `..` / 重复的斜杠;`..` 到根就停在根。 */
fun normalizeRemotePath(path: String): String {
    val out = ArrayDeque<String>()
    for (seg in path.split('/')) {
        when (seg) {
            "", "." -> Unit
            ".." -> out.removeLastOrNull()
            else -> out.addLast(seg)
        }
    }
    return "/" + out.joinToString("/")
}

fun parentPath(path: String): String {
    val trimmed = path.trimEnd('/')
    val at = trimmed.lastIndexOf('/')
    return if (at <= 0) "/" else trimmed.substring(0, at)
}

fun formatSize(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val units = arrayOf("KB", "MB", "GB", "TB")
    var value = bytes / 1024.0
    var unit = 0
    while (value >= 1024 && unit < units.lastIndex) {
        value /= 1024
        unit++
    }
    return String.format(Locale.ROOT, if (value < 10) "%.1f %s" else "%.0f %s", value, units[unit])
}

/** 本机文件的名字和大小(系统文件选择器 / 拖进来的 content://)。 */
fun describe(resolver: ContentResolver, uri: Uri): UploadItem {
    var name: String? = null
    var size = -1L
    runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                name = c.getString(0)
                if (!c.isNull(1)) size = c.getLong(1)
            }
        }
    }
    val fallback = uri.lastPathSegment?.substringAfterLast('/')?.ifBlank { null } ?: "file"
    // 名字里带 `/`、`\`、`.`/`..` 会被远端当成目录或跳出去,统一清掉。
    return UploadItem(uri, localSafe(name ?: fallback), size)
}
