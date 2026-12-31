# 发版记录:v0.8.20(2026-12-31)

- 提交 `425db35` `chore: release 0.8.20`(`package.json` / `package-lock.json` → 0.8.20;`CHANGELOG.md` `## [Unreleased]` → `## [0.8.20] - 2026-12-31`,汇总 M3.261–M3.291 全部修复);标注标签 `v0.8.20` 已推送。
- tag CI `52905462837` 成功(test-build / rust-core / release / release-mac);main CI `52905458599` 成功。
- GitHub Release `v0.8.20` 已发布且为 Latest(draft=false / pre=false):Windows `X-SSH-Setup-0.8.20.exe` + blockmap + `latest.yml`;macOS `X-SSH-0.8.20-arm64.dmg` / `X-SSH-0.8.20-arm64-mac.zip` + blockmap + `latest-mac.yml` + `SHA256SUMS-macos.txt`。

---

# 会话记录:M3.291(2026-12-31,全面审查项目:Android 余下模块 + iOS KeyCapture/TerminalModel/TerminalScreen 余下部分审查 + 修复 6 条)

## 审查方式

- 2 个只读审查代理:1) Android `Forwards.kt` / `HostEditorScreen.kt` / `Sessions.kt` / `Snapshots.kt` / `Snippets.kt`;2) iOS `KeyCapture.swift` / `TerminalModel.swift` / `TerminalScreen.swift` 余下部分。确认 Android 6 条(P2 2 / P3 4)+ iOS 7 条(P2 3 / P3 4)。本轮修复 Android 3 条 + iOS 3 条;其余(Android:片段孤儿、重复校验错误不重滚、部分损坏加载后删不掉最后一条;iOS:手势取消清理需 `@GestureState` 重构、KeyCapture 的 Option+非字母 / Shift+方向键 / Ctrl+数字注册、滚动条 / 捏合手势取消)记入已知问题,待后续预算。

## 改动

### Android(`HostEditorScreen.kt` / `Sessions.kt`)
- **读私钥文件期间的登录方式切换被覆盖**(P2,`importKeyFrom`):在慢速读文件前取 `keyOpSeq`,读完若已变化(切到密码登录 / 另一次导入)返回 null,不再在 `importKey` 里重新自增后覆盖用户的切换。
- **改凭据后仍复用旧会话**(P2,`Sessions.kt` `connectKey`):`connectKey` 加入密码 / 私钥 / 口令及跳板机凭据的 SHA-256 摘要,改凭据后旧会话不再复用(重连不再用旧凭据);摘要避免把明文再复制一份到 key 字符串里。
- **自动分组主机一进编辑页就 dirty、保存别的字段把 groupLocked 翻成 true**(P3):`dirty` 与保存都按 `groupFieldsForSave` 两侧比较。
- **部分条目损坏加载后删不掉最后一条片段 / 快照**(P3,`Snippets.kt` / `Snapshots.kt` `hasProtectedDiskData`):部分跳过时 `loadFailed` 为真但 JSON 本身能解析,空表保存被误挡;改为只在 JSON 无法解析时保护(原文已由 `keepCorruptCopy` 另存)。
- **重复相同校验错误不再滚回顶部**(P3,`HostEditorScreen.kt`):`HostDraft` 加 `errorTick` + `fail(UiText)`,所有错误赋值走它,`LaunchedEffect` 以 `errorTick` 为键(同样的错误再点保存也会滚回顶部)。

### iOS(`TerminalModel.swift`)
- **粘贴不过滤控制字符、空粘贴留下粘滞修饰键**(P2):`paste()` 先读剪贴板再改状态;过滤 C0/C1 控制字符(保留 TAB/CR/LF;复制来的 ANSI 输出不再注入 ESC 序列),并去掉文本里自带的 `ESC[200~`。
- **听写 / 输入法提交的 LF 未归一化成 CR**(P2):`send()` 把 CRLF / LF 归一成 CR(raw-mode 程序里不再变成 Ctrl+J)。
- **输入时旧选区不清**(P3):`send` / `sendMeta` / `sendRaw` / `press` / `paste` 先 `selectClear()`。

## 验证

- iOS:`swiftc -parse TerminalModel.swift` 通过。
- Android:本机无 SDK / kotlinc,静态复核(签名、调用点、import、成员初始化顺序)。
- 未改桌面 / Rust;`git diff --check` 干净;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52824351857`(`beae557`)成功;`main` CI `52824991879`(`52ae9c9`,M3.291 复核修复)成功;`main` CI `52826216779`(`75e06aa`,Snippets / Snapshots 最后一条可删)成功;`main` CI `52827616992`(`74899a5`,HostEditor 重复校验错误重滚)成功。

## 复核结果

- 独立差异复核(只读代理,`aa59464..beae557`):确认 3 条并修复:
  1. **高**:`SessionRegistry.open()` 自建 `wantedKey` 未含凭据摘要,与 `TerminalSession.connectKey` 不再相等 → 有密码 / 私钥的主机每次 `open()` 都判为过期、杀掉活会话重连;抽出共享 `connectKeyOf(host, jump)` / `credentialDigest`,两处共用(`TerminalSession.connectKey` 仍在 `val host = host.copy(明文清空)` 之前用构造参数计算)。
  2. **中**:iOS `selectClear()` 以视口内的 `selection != nil` 为守卫,选区滚出视口后核心仍持有选区却不清;去掉守卫,输入路径无条件清。
  3. **低**:`importKeyFrom` 的 `keyOpSeq` 检查与 `importKey` 自增非原子;`importKey` 新增 `expectedOp`,用 `compareAndSet` 原子检查并自增。
- 复核确认:`host` 在 `TerminalSession` 属性初始化里解析为构造参数(未清空明文)、`jump` 字段存在、`HostDraft` 分组 dirty / 保存语义对新 / 自动分组 / 锁定 / `groupNone` 主机一致、iOS 粘贴过滤可编译且保留 TAB/CR/LF。
- 复核后验证:`swiftc -parse TerminalModel.swift` 通过;Android 静态复核(`importKey` 两处调用点、`connectKeyOf` 两处调用点);`git diff --check` 干净。

---

# 会话记录:M3.290(2026-12-31,全面审查项目:桌面主进程辅助模块 + ssh.ts 余下部分审查 + 修复 15 条)

## 审查方式

- 2 个只读审查代理:1) 桌面主进程辅助模块(`localRename` / `durableFile` / `x11` / `x11Server` / `reachability` / `userVerify` / `ipcGuard` / `windowPlacement` / `sessionHistory` / `imeTrace` / `macLights` / `sshConfigInclude` / `knownHostsImport` / `friendlyError` / `settings` / `localAccess`);2) 桌面 `ssh.ts` 余下部分(`execRemote` / compare / ping / tmux / 文本读写 / 目录树 / 主机密钥信任 / 认证 / 代理 / 复用主连接 / 审计 / saveBuffer)。确认主进程辅助 9 条(P2 4 / P3 5)+ ssh.ts 5 条(P2 3 / P3 2),修复 14 条。

## 改动

### 桌面(`src/main/ssh.ts`)
- **代理连接失败总报 `session-missing`**(P2):catch 里先 `sessions.delete(id)` 再 `stillWanted()`(检查的是 map 里的同一 client,删后恒为 false),代理错误码(`proxy-handshake-timeout` / `socks5-*` / `http-proxy-failed`)永远到不了渲染层;改为先取 `wanted` 再删。
- **uploadJob 成功终态事件缺 `remoteDir`**(P2):成功分支直接 `emitProgress` 漏了 `remoteDir`,持久化历史里「定位」永远不出现;补上。
- **syncJob 成功终态事件缺 `localDir` / `remoteDir`**(P2):补 `localDir` / `remoteDir` / `index`(与逐文件事件一致)。
- **tmuxAttachOrCreate 对已销毁流返回 true**(P2):加与 `write()` 相同的 `destroyed / !writable / writableEnded` 守卫并 try/catch 写入。
- **syncJob 取消 / 失败终态事件名为空**(P3):传 `'sync'`(空名 toast 显示「 · 失败」、历史条目无名)。

### 桌面(`localRename.ts` / `durableFile.ts` / `x11.ts` / `x11Server.ts` / `reachability.ts`)
- **仅大小写改名在 macOS / Windows 报 target-exists**(P2,`localRename.ts`):`lstat(to)` 解析到同一 inode;同 dev/ino 时放行 `rename`。同时进程内串行化 `renameNoReplace`,避免并发 lstat→rename 互相覆盖。
- **`sweepTemps` 认不出 `writeFileAtomic` 的临时名**(P3,`durableFile.ts`):正则同时匹配 `<pid>.<8hex>.tmp`;`writeNow` 临时文件写失败也清理。
- **XQuartz 的 DISPLAY(`/private/tmp/…/org.xquartz:0`)被当成远程主机**(P2,`x11.ts`):`localX11Target` 不把含 `/` 的主机当 host,`isLoopbackHost` 对含 `/` 的返回 true。
- **`ensureLocalXServer` 单槽 warming 丢并发 boot**(P3,`x11Server.ts`):改为 `Map<key, Promise>`;超时的 boot 不再泄漏进程(kill 掉并清 `child`);`spawn` 传 `env`;`writeAtomic` 临时名加随机后缀且失败清理。
- **`sshPortOpen` 假定 banner 一次到达**(P3,`reachability.ts`):累积数据到 ≥4 字节或换行再判断 `SSH-`,分片 banner 下也会回写版本行并正确判 open。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`git diff --check` 通过。
- 未改 Rust / Android / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52819770330`(`0ca2891`)成功;`main` CI `52820802037`(`aa59464`,M3.290 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`837b95f..0ca2891`):确认 1 条并修复 —— `localRename` 仅凭同 `dev/ino` 放行会误放:某些虚拟 / 网络文件系统对所有条目报 `ino = 0`(任意两文件同 inode → 覆盖已存在目标),两个硬链接同 inode 时 `rename` 也是空操作却报成功;改为只在 `ino !== 0`、同目录且文件名仅大小写不同时放行。
- 其余复核点(`ssh.ts` 代理 catch / 终态事件字段、`durableFile` 清理与正则、`x11` 路径 DISPLAY、`x11Server` warming Map / kill / env / writeAtomic、`reachability` 分片 banner)无缺陷。
- 复核后验证:`tsc`(node)通过;`localRename` / `durableFile` / `x11` / `x11Server` 测试 4 文件 46 通过 | 2 skip;`git diff --check` 干净。

---

# 会话记录:M3.289(2026-12-31,全面审查项目:桌面 SftpDrawer.vue + SettingsDialog.vue 余下部分审查 + 修复 22 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `SftpDrawer.vue`(3830 行)余下部分;2) `SettingsDialog.vue`(2857 行)余下部分。确认 SftpDrawer 11 条(P2 5 / P3 6)+ SettingsDialog 8 条(P2 5 / P3 3),修复 19 条。

## 改动

### 桌面(`SftpDrawer.vue` / `src/main/index.ts`)
- **键盘快捷键作用到错误的窗格**(P2):远程 pane 加 `@mousedown` 清 `localActive`;`.pane-bar` 改 `@click.self.stop`(点其输入框 / 按钮保持本地激活,点条本身仍交回远程);`toggleLocal` 关本地窗格时清 `localActive`。
- **Esc 打断输入法组词**(P2):路径 / 新建 / 重命名输入、过滤框、本地弹窗 / 同步 / 部署 / 预览对话框的 Esc 全部改为 `isImeKey` 守卫后再 `preventDefault` / 关闭(`onEditEsc` / `onFilterEsc` / `onDialogEsc`)。
- **`onKeydown` 抢走聚焦按钮的 Enter / 菜单打开时的 Delete**(P2):聚焦按钮 / 链接时 Enter 交给原生;下拉菜单打开时除 Esc 外不处理(并让 Esc 也关 `localMenu`)。
- **watch-sync 启动竞态**(P2):`startSync` 捕获 sid 与 `alive`,drawer 关闭 / 切会话后才返回的 `watchStart` 立刻 `watchStop` 且不置 `watchActive`。
- **失败 / 取消的传输行在文件面板内联列表消失**(P2):`activeTransfers` 保留 `!done || error || isCancelled` 的行。
- **本地窗格在授权根上翻不再弹目录选择器**(P2):main `localList` 改为抛 `local-path-denied`(只有 `localHome` 弹选择器);`refreshLocal` 成功后才提交 `localPath`,失败保持原目录。
- **拖到本地窗格时远端显示上传遮罩**(P3):`onDragEnter` 忽略 `.pane.local` 内的事件。
- **列表处于 error / loading 时新建出隐形输入框并锁死键盘**(P3):`startCreate` 在 loading / error 时直接返回。
- **窗口缩放后书签 / 本地右键菜单留在原地**(P3):`onWindowResize` 同时关 `bookmarksMenu` / `localMenu`。
- **单文件另存为下载后不刷新本地窗格**(P3):成功时 `await refreshLocal()`。
- **F2 对被过滤隐藏的选区启动无输入框的重命名**(P3):`startRename` 只对 `sorted` 里可见的条目生效;重命名 / 新建状态下 Esc 即使没有输入框也能取消。

### 桌面(`SettingsDialog.vue`)
- **`disableMasterLock` 不刷新主机、不重连待恢复标签**(P2):成功后 `await store.loadHosts(); store.connectPendingAfterUnlock()`(同 `unlockNow` / `resetMasterLock`)。
- **`disableMasterLock` / `resetMasterLock` 不接锁 IPC 拒绝**(P2):catch 后 toast `lock.saveFail`。
- **录制快捷键接受 `+` 存出匹配一切按键的 chord**(P2):`recordChord` 拒绝 `+` 与 Dead / Unidentified / Process。
- **更新面板在 checking / error 时保留旧的 phase / fresh**(P2):checking 清 `phase` / `percent`,error 清 `fresh` / `phase`(`checkForUpdates` 同步)。
- **备份间隔输入框显示值与保存值不一致**(P2):非法输入恢复显示,钳制后 `syncNumberBox`(输入 5000 存 720 并显示 720)。
- **录制状态跨 tab 残留**(P3):切 tab 时清 `recording`(捕获元素随 Shortcuts 页卸载)。
- **`loadSecretsStatus` 失败把坏库提示清掉**(P3):catch 保留旧值。
- **`backupNow` 没有 try/finally**(P3):invoke 拒绝不再卡住 `backupBusy`,并 toast `set.sec.backupFail`。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`lint-i18n-main`、`check-esm-imports`、`git diff --check` 通过。
- 未改 Rust / Android / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52815001690`(`f443aa9`)成功;`main` CI `52816402490`(`837b95f`,M3.289 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`920d2e9..f443aa9`):确认 3 条并全部修复 ——
  - 更新面板在检查 / 失败时没清 `fresh` / `latest` / `url`:检查中标题仍显示旧的「已是最新 / 有更新」,失败后仍显示「有更新」+ 打开按钮;检查开始与错误分支一并清掉,并在标题模板加 `checking` 分支显示「正在检查…」。
  - `onDragEnter` 跳过 `.pane.local` 但 `onDragLeave` 没跳:从本地拖回远程时 `dragDepth` 被本地 leave 减成 0,上传遮罩立即消失;`onDragLeave` 加同样守卫。
  - `onDialogEsc` 未 `stopPropagation`:Esc 关对话框后事件冒泡到抽屉 `onKeydown`,顺带清掉背后的选区;补 `preventDefault` + `stopPropagation`(同 `onEditEsc`)。
- 其余复核点(`.self.stop` 修饰符顺序、`menuOpen` / 按钮 Enter 守卫、`localList` 抛错无其他调用方依赖旧回显、`isCancelled`、`alive` / `startSync`、`onEditEsc` / `onFilterEsc`、`startRename` / `startCreate`、`recordChord` / `syncNumberBox` / 锁刷新 / `backupNow`)无缺陷。
- 复核后验证:桌面 `vue-tsc` 通过 + vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n` 通过;`git diff --check` 干净。

---

# 会话记录:M3.288(2026-12-31,全面审查项目:桌面 HostEditor.vue 余下部分 + Android HomeScreen / RemoteFiles 余下部分审查 + 修复 15 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `HostEditor.vue`(2383 行)余下部分(表单状态 / 保存 / 密钥管理 / 错误映射 / 焦点 / 异步竞态);2) Android `HomeScreen.kt` 与 `RemoteFiles.kt` 余下部分。确认桌面 11 条(P2 4 / P3 7)+ Android 2 条(P2 2;`HomeScreen.kt` 无确认缺陷),修复 13 条。

## 改动

### 桌面(`HostEditor.vue` / `lib/keyError.ts`)
- **输入法组词时 Esc 关掉编辑页 / 生成密钥浮层**(P2):`onEsc` / `onSheetEsc` 加 `isImeKey` 守卫。
- **未提交的标签 / 新组草稿漏到另一台主机、Esc 不提示**(P2):打开时清空 `tagDraft` / `newGroupDraft`,两者纳入 `formSnapshot`。
- **密钥错误码不翻译 / 删除密钥失败提示为空**(P2):删掉过时的 `keyOpError`,`deleteKey` 改用 `keyErrorMessage(r, t)`;`keyError.ts` 默认分支走 `mainErrorText`(`keygen-failed` / `access-denied` / `raw-error:` 正确本地化 / 去前缀)。
- **`pickKey` 无并发 / 过期守卫**(P2):加 `picking` 守卫与 `openSeq` / `props.open` 检查(双击不开两个对话框,迟到结果丢弃)。
- **密钥口令检查信任未加载的密钥列表**(P2):新增 `keysLoaded`,列表加载中且未失败时对非空 `keyPath` 视为未知 → 阻止保存(导入加密密钥后不等列表就保存的问题);列表读取失败维持旧行为。
- **`save()` 被阻止时静默返回**(P3):改 toast `saveBlockReason()`(口令缺失等也有提示)。
- **保存提示聚焦错字段**(P3):`goToMissing` 按 `saveBlockReason()` 聚焦端口 / 密钥口令输入框。
- **生成密钥浮层里 Ctrl/Cmd+Enter 保存了主机**(P3):`onEnter` 在 `keyModal.open` 时返回;打开时复位 `keyModal.open` / `error` / `busy`;`generateKey` 加 `openSeq` 守卫。
- **新组 / 标签输入吞掉 Ctrl/Cmd+Enter**(P3):修饰键 Enter 放行给 `onEnter`。
- **`props.host` 在打开状态下变化被忽略**(P3):打开 watcher 同时监听 `props.host`(同一主机刷新保留编辑,换主机 / 重新打开重置表单)。
- **`remove()` 无忙碌 / 过期守卫**(P3):`deletingHost` 守卫 + `openSeq` / `props.open` 检查(双击不重复确认,迟到不关掉新面板)。

### Android(`RemoteFiles.kt`)
- **`close()` 在传输进行中直接释放 SFTP 句柄**(P2):改用 `releaseWhenIdle(old)`(与 `reset` / `rebind` 一致),不再和阻塞中的 SFTP 调用并发 `shutdown` / `destroy`。
- **`currentCancel` 被上一批 finally 清掉**(P2):`currentCancel` 加 `@Volatile`;队列 `offer` / `poll` 与 `currentCancel` 赋值 / 清空放在同一把 `lock` 里,新一批的取消句柄不再被上一批清成 null;`startBatch` 改名 `launchBatch`。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(签名、调用点、锁顺序、`@Volatile`)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52810283303`(`0427733`)成功;`main` CI `52811529019`(`920d2e9`,M3.288 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`22bafd9..0427733`):确认 2 条并全部修复 ——
  - `keyPassphraseMissing` 的 `&& !keysFailed.value` 多余:列表失败后重试 / 重开时,加载中 `keysLoaded=false` 但 `keysFailed` 仍为 true → 守卫被跳过、口令检查放行;改为只看 `!keysLoaded`(`keysLoaded` 读取成功 / 失败都会置 true,失败时照旧放行)。
  - 仅代理端口非法时保存提示仍聚焦 `#he-port`(主端口合法,且在 `conn` 页);代理端口输入框加 `id="he-proxy-port"`,`goToMissing` 在仅代理端口非法时切到 `net` 页并聚焦它。
- 其余复核点(`RemoteFiles.kt` 锁序 / `currentCancel` 交接 / `launchBatch` 引用、`HostEditor` 打开 watcher 状态机、TDZ、`generateKey` seq、`onEnter` / `onEsc`、`remove()`、密码选择器、`keyError.ts` 无循环依赖且测试仍过)无缺陷。
- 复核后验证:桌面 `vue-tsc` 通过 + vitest **129 文件 1175 通过 | 2 skip**;`git diff --check` 干净。

---

# 会话记录:M3.287(2026-12-31,全面审查项目:Rust ssh.rs 连接 / 通道 / 转发 + 桌面 TerminalView.vue 余下部分审查 + 修复 9 条)

## 审查方式

- 2 个只读审查代理:1) Rust `xssh-core/src/ssh.rs`(374–1450 行:Handler 回调、键盘交互认证、`connect` / `open_channel`、转发表与监听任务、`open_direct_tcpip` / `pipe_socks`、`Shell` 读写);2) 桌面 `TerminalView.vue`(1495 行)余下部分(xterm 生命周期、输入 / IME、选区 / 粘贴、搜索、右键菜单、事件订阅清理)。确认 Rust 5 条(P1 2 / P2 3)+ 桌面 4 条(P2 2 / P3 2),修复 9 条。

## 改动

### 核心(Rust,`xssh-core/src/ssh.rs`)
- **forwarded-tcpip 通道在连接失败 / abort 时泄漏**(P1):raw `Channel` 没有会发 `CHANNEL_CLOSE` 的 `Drop`;`reply.accept()` 后立刻 `channel.into_stream()` 再连本机目标(`ChannelStream` drop 会关通道)。
- **跳板机共用事件队列发送端,`poll_msg` 的「发送端全没了」兜底失效**(P1):目标那头突然断掉时跳板机 Handler 还握着 `tx` 克隆,界面永远以为连着。目标 Handler 加 `target_dead: Option<Arc<AtomicBool>>`(跳板机 `None`),`Drop` 置真;`ShellReadState` 带同一标记,`poll_msg` 在队列空且 `target_dead` 时补报一次 `Disconnected`。
- **`pipe_socks` 写成功应答失败 / abort 时泄漏通道**(P2):先 `into_stream()` 再写应答,失败时流 drop 关通道。
- **`open_direct_tcpip` 超时竞态丢通道**(P2):超时后 `rx.close()` 再 `try_recv()` 取出刚好发出的通道并 `close()`;之后 opener 的 `send` 失败会自己关通道。
- **转发表并发竞态**(P2):`remove_forward` / `close_all_forwards` 也拿 `add_lock`(覆盖台账改动与服务端 cancel):旧 remove 不会删掉同端口新转发的 `remote_dests` / 误取消新监听,全拆不会漏掉并发的 add。

### 桌面(`TerminalView.vue`)
- **右键菜单上再右键 / 中键冒泡到终端**(P2):遮罩加 `@contextmenu.prevent.stop`、`@auxclick.stop`,`inTerminalChrome` 增加 `.ctx-overlay, .ctx`。
- **切换标签 / 页面后菜单仍开着**(P2):`visible` / `focused` 变 false 时 `menu.open = false`。
- **关搜索后最后一个匹配仍是选区**(P3):`closeSearch` 加 `term?.clearSelection()`。
- **自定义按键处理器按物理 `e.code` 匹配字母快捷键**(P3):Dvorak / Colemak 下 Ctrl+C / Ctrl+V / Mod+F 等不生效;改为按 `e.key` 匹配(与 app 层 / `chordMatches` 一致,非拉丁布局回退物理键)。

## 验证

- Rust:`cargo test --workspace` **78 通过**(live_ssh 7 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 通过。
- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`git diff --check` 通过。
- 未改 Android / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52804568496`(`afb4dd7`)成功。

## 复核结果

- 独立差异复核(只读代理,`dbb91b8..afb4dd7`):无确认缺陷。逐项核对:`Handler` 在会话循环退出时被丢弃、`target_dead` 只在此时置真(失败连接无 `Ssh` / `Shell`);合成的 `Disconnected` 只报一次且排在队列里的那条之后;`ChannelStream` 内含 `ChannelCloseOnDrop` 且 `Send`;oneshot 在 `rx.close()` 后要么已缓冲(取到并关一次)要么 `send` 返回 `Err(value)` 由 opener 自己关;`add_lock` 无嵌套 `block_on` / 锁序一致;`TerminalView` 的 `letter()` 覆盖 Shift / CapsLock / 死键 / 非拉丁布局,无残留 `Key*` 字母匹配,`menu` 声明在 watcher 之前。

---

# 会话记录:M3.286(2026-12-31,全面审查项目:桌面小型 / 中型组件 + Android TerminalScreen / Tablet 余下部分审查 + 修复 19 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `App.vue`、`StatusBar`、`LockScreen`、`PublishKeyDialog`、`CompareBar`、`SessionReplayDialog`、`TmuxDialog`、`PermDialog`、`ForwardDialog`、`StartScreen`、`DirDiffDialog`、`SplitHostPicker`、`SnippetVarsDialog`、`AppSidebar`、`TooltipLayer`、`ZoomHud`、`OsIcon`;2) Android `TerminalScreen.kt`(2869 行)与 `Tablet.kt`(1744 行)余下部分。确认桌面 10 条(P2 5 / P3 5)+ Android 4 条(P2 3 / P3 1),修复 14 条。

## 改动

### 桌面(`PublishKeyDialog.vue` / `App.vue` / `StatusBar.vue` / `TooltipLayer.vue` / `PermDialog.vue` / `TmuxDialog.vue` / `CompareBar.vue` / `DirDiffDialog.vue` / `AppSidebar.vue` / `mainError.ts`)
- **PublishKeyDialog 迟到结果漏进重开的对话框**(P2):publish / revoke 原来不区分「哪一次打开」;加 `runSeq`(打开 / 关闭都自增),迟到结果 / 错误丢弃,关闭时复位 busy;revoke 失败也 toast(原来只写横幅,关掉就丢)。
- **App.vue 外部编辑 / 打开方式的错误码原样显示**(P2):`openErr` 改用 `mainErrorOr`(fs-not-found 等走表),`mainError.ts` 补 `program-not-allowed` → `sfp.programNotAllowed`、`editor-missing` → `sfp.editorMissing`。
- **StatusBar 后台连上的窗格首次查看时 uptime 从 0 开始**(P2):连接时间原来只跟踪活动窗格;改为跟踪所有窗格的 `(id, status, sshSessionId)` 转换,活动窗格只读表。
- **TooltipLayer 悬停时 Vue 移除 title 后离开会恢复旧 title**(P2):观察器 `takeRecords()` 丢弃自己移除 title 的记录,`next === null` 视为 Vue 移除了绑定(清掉 originalTitle 并隐藏提示)。
- **PermDialog 不识别输入法 Enter / Esc,忙碌时取消也不停止 chmod**(P2):`onKey` 加 `isImeKey` 守卫;取消路径置 `aborted`,apply 循环停止且不再重复 emit close。
- **TmuxDialog 迟到结果 / 缺对话框语义 / 输入法 Enter**(P3):list / attach 加 `runSeq`(重开后不覆盖列表、不关掉新对话框);补 `role="dialog" aria-modal aria-label`;名字输入 Enter 走 `isImeKey` 守卫。
- **CompareBar 3+ 主机全都没取到版本时显示「版本不一致 … ?」**(P3):改用 `cmp.sumVersionUnknown`。
- **DirDiffDialog 改路径后仍显示旧结果**(P3):编辑任一路径清 `done` / `err`。
- **AppSidebar 拖动丢失 pointer capture 时监听器残留**(P3):加 `lostpointercapture` 并做幂等清理。

### Android(`Tablet.kt` / `TerminalScreen.kt`)
- **Tablet 点运行中的会话 / 主机行仍停在文件页**(P2):`connect()` 清掉 `filesFor` 里该主机(与 Duo 一致)。
- **无实体键盘的平板退出搜索后焦点留在搜索框**(P2):`TerminalScreen` 的 `tablet.focusRequest` 效果在 `!hardKeyboard` 且终端未握焦点时 `focusManager.clearFocus()`(清掉搜索框焦点,`searchFocused` 归 false、`inTerminal` 恢复);终端已握焦点时不动(不收软键盘)。
- **Duo 状态不随对端断开更新**(P3):`session.frame` 是 StateFlow,`.value` 不是快照读取;改为 `collectAsState()` 取 `alive`。
- **离开终端时把别的终端改过的字号写回旧值**(P2):字号加 `fontDirty`(本屏自己改过才置真,写盘成功清掉),`onDispose` 只在 dirty 时补写,不再拿 pending 和 pref 比较;所有本屏改字号的入口走 `setFontSize`。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`lint-i18n-main`、`check-esm-imports`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(import、类型、调用点、`collectAsState` 可用、状态委托捕获)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52795525343`(`410e1f6`)成功;`main` CI `52799535342`(`dbb91b8`,M3.286 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`1e6b810..410e1f6`):确认 5 条并全部修复 ——
  - `PermDialog` 底部「取消」按钮仍直接 `emit('close')` 绕过 `cancel()`(忙碌时取消不置 `aborted`);改用 `cancel`。
  - `DirDiffDialog` 扫描进行中改路径后,迟到的 `run()` 仍把旧路径对的结果标 `done=true`;加 `runSeq` + 路径快照比较,过期的丢弃。
  - `TooltipLayer` 的 `next === null` 分支没清延迟显示计时器和 `state.text`,600ms 延迟里的旧提示仍会弹出;补 `clearShowTimer()` 与清空文本。
  - Android `TerminalScreen` 直接读 `frame.collectAsState().value` 会在 Duo 里每帧重组整个界面;改为 `derivedStateOf` 只取 `alive`。
  - `App.vue` 的 `invalid-name` 走 `err.invalidName`(只提路径分隔符),对 `editExternal` / `openWith` 不准确;保留 `sfp.invalidName` 覆盖。
- 其余复核点(`mainError.ts` 键唯一、`StatusBar` 监听、`PublishKeyDialog` / `TmuxDialog` `runSeq`、`AppSidebar` capture、`CompareBar`、Android 焦点 / 字号逻辑、`Tablet.kt`)无缺陷。
- 复核后验证:桌面 `tsc`(node)/ `vue-tsc` 通过 + vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n` 通过;`git diff --check` 干净。

---

# 会话记录:M3.285(2026-12-30,全面审查项目:iOS HostsView + 桌面 ssh.ts 持续同步 / 传输 / 暂存上传审查 + 修复 15 条)

## 审查方式

- 2 个只读审查代理(首轮两个代理因模型重试卡住无输出,终止后换更窄范围重跑):1) iOS `HostsView.swift`(及与 `XSSHApp.swift` / `Host.swift` / `HostKeyCard.swift` 的契约);2) 桌面 `src/main/ssh.ts` 的持续同步(`startWatchSync` / `runWatchPass` / 基线)、`downloadJob` / `uploadJob`(限速 / 暂停 / 续传)、`replaceRemote` / `stagedUpload`、树遍历。确认 iOS 6 条(P2 3 / P3 3)+ 桌面 4 条(P2 3 / P3 1),修复 10 条。

## 改动

### iOS(`HostsView.swift` / `XSSHApp.swift` / `Localizable.xcstrings`)
- **取消 / 失败的文件选择或空剪贴板粘贴会取消旧私钥还在跑的解析**(P2):失败分支原来 `keyInspect?.cancel()`,旧私钥不变但 `keyInfo` 一直为 nil,Save 永久灰着;不再取消、忽略 `NSUserCancelledError`(取消选择不算错误)。
- **折叠 / 展开时编辑页被拆掉、未保存输入丢失**(P2):`RootView` 的 `.id(sizeClass == .compact)` 会重建整棵 `HostsView` 子树,`@State editing` / `isNew` / `query` 全丢;把三者提升到 `RootView`(`editingHost` / `editingIsNew` / `hostQuery`),以 `@Binding` 传给 `HostsView`。
- **纯空白用户名 + `user@host` 能通过 `canSave` 却保存空用户名**(P2/P3):`applyTarget` 原来查 `host.username.isEmpty`(纯空白不算空),改为 `host.username = n.username`(已去空白、必要时从地址取)。
- **换密钥后旧口令残留**(P3):粘贴 / 导入的 PEM 变化时清空 `credentials.passphrase`(原来会带着旧口令保存 / 连接)。
- **生成密钥失败清掉旧密钥的 `keyInfo`**(P3):失败时保留旧密钥的 `keyInfo`(只报生成错误),仅当为空时重新解析旧密钥。
- **读屏**(P3):行 `accessibilityValue` 补「Waiting for confirmation」;状态行的「点一下切换时刻 / 时长」手势补 `.accessibilityAction`(`Toggle connected time`,三语加入 `Localizable.xcstrings`)。

### 桌面(`src/main/ssh.ts`)
- **持续同步同步后重设基线会吞掉同步期间的编辑**(P2,`runWatchPass`):同步后重走两树,对同步期间在源侧变化的条目保留同步前的快照(新出现的条目从基线删掉),下一轮重新检出;`both` 模式只在编辑确实比另一侧新(`mtimeMs` 更大)时保留 —— 远端 mtime 是传输时间,盲目保留会让下一轮下载旧内容覆盖编辑。新增 `keepChanged`。
- **`replaceRemote` 回退路径把同名目录改名成 `.xssh-old-*` 再换成文件**(P2):没有 posix-rename 扩展的服务器上,文件覆盖同名目录时目录被挪走、`unlink` 清理失败留下隐藏目录;`stat` 发现目标是目录时直接抛原始 rename 错误。
- **限速是每流各一份且 5 秒 sleep 上限会丢掉欠账**(P2,`pipeStream`):并发 > 1 时总吞吐达 N × rate;低速率(低于 chunk/5s)时每次 sleep 重置窗口,单流也超限。改为按 job 共享 `jobBuckets`(同一 job 的所有流共用一份预算),分片 sleep(≤1s)不丢欠账;速率变化时重开窗口;`clearJobRate` 在 job 释放时一并清桶(替换 4 处 `jobRate.delete`)。
- **本地符号链接在树遍历里不可见**(P3,`walkLocalTree`):本地符号链接既不进 `localMap`,远端同名文件会被 `deleteExtras` 当成多余删掉。符号链接记为 `{link: true}` 条目(算「存在」、不上传、不触发删除;`down` 模式可被远端覆盖、`both` 模式不动它);新增 `TreeEntry` 类型。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`lint-i18n-main`、`check-esm-imports`、`git diff --check` 通过。
- iOS:`swiftc -parse HostsView.swift XSSHApp.swift` 通过;`Localizable.xcstrings` JSON 合法(119 条)。
- 未改 Rust / Android;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52784470539`(`4169a8f`)成功;`main` CI `52787475830`(`1e6b810`,M3.285 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`e27962d..4169a8f`):确认 5 条并全部修复 ——
  - `walkLocalTree` 符号链接分支调了 `assertLocal`(经 `realpath` 跟随链接),指向授权目录外的符号链接会让整棵树遍历失败、同步停摆;去掉该调用(父目录已断言、`lstat` 不跟随链接)。
  - 把 `editing` 提升到 `RootView` 仍不够:`.sheet` 修饰符还在被 `.id(sizeClass == .compact)` 重建的子树里,折叠时 `HostEditor` 连同 `@State` 草稿一起重建;`.sheet` 移到 `RootView.body`(`content` 之外)。
  - 解析进行中设置的动作错误(空剪贴板 / 导入失败 / 生成失败)会被晚到的解析成功 `keyProblem = nil` 吞掉;新增 `keyProblemFromParse`,解析成功只清自己报的错。
  - `both` 模式同步期间的删除在 `keepChanged` 的 `allow` 回调里因 post 快照缺条目返回 false,不会被重新检出;改为 `!l || !r || l.mtimeMs > r.mtimeMs`(远端对称)。
  - 读屏自定义操作挂在了所有行上;改为 `ClockToggleAction` 只在连着的行上暴露。
- 其余复核点(iOS 成员初始化顺序、`applyTarget` 调用点、xcstrings、`TreeEntry` 迁移、`replaceRemote` 类型、共享限速桶数学 / 清理、`both` 模式快照先取快照再比较)无缺陷。
- 复核后验证:桌面 `tsc`(node)/ `vue-tsc` 通过 + vitest **129 文件 1175 通过 | 2 skip**;iOS `swiftc -parse HostsView.swift XSSHApp.swift` 通过;`git diff --check` 干净。

---

# 会话记录:M3.284(2026-12-30,全面审查项目:桌面 main index.ts 处理器与生命周期 + Android Components/Duo/ConnectGate 审查 + 修复 15 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `src/main/index.ts`(3650 行)的 IPC 处理器、窗口 / 应用生命周期、安全边界;2) Android `Components.kt` / `Duo.kt` / `ConnectGate.kt` 及与 `MainActivity.kt` / `Tablet.kt` / `TerminalScreen.kt` 的契约。确认桌面 9 条(P2 3 / P3 6;另有 1 条 Windows 关机推断项未改,记入已知)+ Android 1 条(P2),修复 10 条。

## 改动

### 桌面(`src/main/index.ts` / `src/main/ssh.ts` / `composables/theme.ts`)
- **退出时外部编辑器最后一次保存被丢**(P2):`win.on('closed')` 启动的外部编辑最后推送(`closingEdits`)原来只在后台跑,`will-quit` 只等 `settings.flush()`(≤3s)就退出。现在把该 Promise 存到模块变量,`will-quit` 同时等 `settings.flush()` 与它(有挂起时上限 10s,否则 3s)。
- **渲染进程崩溃 / reload 后主进程会话、转发、监听、传输泄漏**(P2):`render-process-gone` 触发 `win.reload()` 前先跑外部编辑 stop(最多 3s,把最后保存推上去),再只对崩溃时存在的 session id 调 `disconnect`(新增 `SshManager.sessionIds()` / `cancelAllTransfers()`),不会误杀 reload 后新开的会话。
- **macOS `open-url` 冷启动 URL 被丢**(P2):`open-url` 在 ready 之前就会发出,监听器原来注册在 `whenReady` 回调里;移到模块顶层。
- **`scheduleAutoBackup` 并发调用泄漏 interval**(P3):两次并发 `rescheduleBackup` 各自在 await 设置后赋值 `backupTimer`,先装的 interval 被覆盖成孤儿;读完设置后再清一次再赋值。
- **`startWatchSync` 未钳制 `intervalSec`**(P3):超大 / 非有限值使 `setInterval` 溢出成 1ms 紧循环;钳制到 1..3600 秒(非有限 / ≤0 用 5)。
- **`sftpEditExternal` / `sftpOpenWith` 的文件名检查不含 Windows 规则**(P3):`name` 会落到临时目录,原来只查 `basename(name) === name`,Windows 保留字符 / 冒号 ADS / 尾点可绕过;改用共享 `isSafeEntryName(name).ok`。
- **`keysPublish` / `keysRevoke` 的 `withTempHosts` 不在错误边界内**(P3):`store.list()` 抛错(hosts.json 不可读)时 invoke 直接 reject,`PublishKeyDialog.vue` 无 catch,静默失败;两处加 try/catch → `keyFail(e)`。
- **`themeSet` 泄漏内部原始错误字符串**(P3):写设置失败改回稳定码 `settings-write-failed`,`theme.ts` 用 `mainErrorOr(r.error, 'app.themeFail', t)` 映射。
- **未设置权限处理器**(P3):Electron 默认放行 permission 请求;`whenReady` 里对 `session.defaultSession` 安装 `setPermissionRequestHandler` / `setPermissionCheckHandler` 一律拒绝(渲染层不用任何需权限的 Web API,剪贴板 / 文件对话框都走 IPC)。
- 未改(推断,记入已知):Windows 关机时 `minimizeToTray` 的 `close` preventDefault 是否拦关机取决于 Electron 是否在会话结束时触发 `close`(文档只写 `query-session-end`),未确认,暂不动。

### Android(`Duo.kt` / `MainActivity.kt`)
- **Duo 删除主机写盘失败时仍先断活会话 / 关终端**(P2):`DuoApp` 的 `onDelete` 改为返回 `Boolean`(`MainActivity` 返回 `persist` 结果),写盘成功才 `SessionRegistry.close(host.id)` 与 `onCloseTerminal()`(与 Tablet 同一条路径)。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`lint-i18n-main`、`check-esm-imports`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(`onDelete` 签名、调用点、返回类型、`persist` 返回 Boolean)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52769769170`(`0ff4074`)成功;`main` CI `52771618517`(`e27962d`,M3.284 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`3511e5a..0ff4074`):确认 5 条并全部修复 ——
  - 崩溃重建时 `cancelAllTransfers()` 会连 reload 后新渲染进程刚开的传输一起取消;改为 `cancelTransfersForSessions(ids)`(只取消崩溃时那些 session 的任务)。
  - `settings-write-failed` 没有 `MAIN_ERROR_KEYS` 行,`mainErrorText` 对未知 kebab 码原样透传,toast 会显示字面码;加 `'settings-write-failed': 'set.gen.writeFail'`。
  - `closingEdits` 单槽:macOS 上先后关两个窗口时前一个的 flush 被覆盖、退出只等后一个;改为 `pendingEditFlushes` 集合,`will-quit` 等全部。
  - 崩溃路径的编辑 flush 未进 `pendingEditFlushes`:若随后窗口关闭 / 退出,`closed` 见 `stops` 为空立即 `disposeAll`,截断崩溃前的最后推送;崩溃路径 flush 也登记进集合,`closed` 等全部挂起 flush 后再释放会话。
  - `isSafeEntryName` 在所有平台拒绝 `\`,把 POSIX 远端合法(含反斜杠)的文件名也挡了;改为 `isSafeStagedName`:Windows 用完整规则,POSIX 只查空 / `.` / `..` / 分隔符 / NUL。
- 其余复核点(`open-url` 模块顶层注册无 TDZ、`will-quit` 重入、`disconnect` 对复用主连接、`editCleanups` 清空时机、`scheduleAutoBackup` 重清、`keyFail`、权限处理器、`startWatchSync` 钳制、Android `onDelete` 签名)无缺陷。
- 复核后验证:桌面 `tsc`(node)/ `vue-tsc` 通过 + vitest **129 文件 1175 通过 | 2 skip**;`git diff --check` 干净。

---

# 会话记录:M3.283(2026-12-30,全面审查项目:Rust terminal.rs / sftp.rs + 桌面 ForwardsPage / PaneNode / renderer lib 审查 + 修复 10 条)

## 审查方式

- 2 个只读审查代理:1) Rust `xssh-core/src/terminal.rs`(VT 解析 / 屏幕缓冲 / 选区 / 同步更新)与 `sftp.rs`(路径 / 暂存上传 / sweep / 列目录);2) 桌面 `ForwardsPage.vue`、`PaneNode.vue` 与 renderer `lib/` 未审 helper(`reconnect` / `shortcuts` / `imeBridge` / `imeSync` / `target` / `transferFormat` / `highlight` / `terminalThemes` / `webglAtlasPatch`)。确认 Rust 1 条(P3)+ 桌面 5 条(P2 1 / P3 4),全部修复(6 条)。

## 改动

### 桌面(`PaneNode.vue` / `ForwardsPage.vue` / `terminalThemes.ts` / `webglAtlasPatch.ts`)
- **分屏分隔条拖动比例漏了「这一对的占比」**(P2,`PaneNode.vue`):`setPaneRatio` 的 ratio 是这对里的比例(`sizes[i] = pair * r`),指针位移对应的增量应为 `(p - start) / (span * pair)`;原来除以 `span`,三栏以上时分隔条只跟指针走 `pair` 倍的距离、和光标错位。
- **目标自己的 host key 被拒时失败卡片显示跳板机用户名**(P3,`PaneNode.vue`):`failUser` 只在 `hostKeyHost` 与目标地址不同(确实是被拒的跳板跳)时才用 `params.jump.username`,否则用目标用户名。
- **端口输入框接受 `1e3` / `0x16` / 带空格**(P3,`ForwardsPage.vue`):只认 `/^\d+$/`(trim 后)的十进制数字,再转 `Number`(与 `target.ts` 的端口解析规则一致)。
- **`themeFor` 对原型键返回 `undefined` 主题**(P3,`terminalThemes.ts`):`PRESET_BY_ID` 查表改为 `Object.hasOwn`,设置里的 `constructor` / `toString` 之类不再取到 `undefined` 的 palette。
- **图集 `clearTexture` 的「已空」判定永远不成立**(P3,`webglAtlasPatch.ts`):addon-webgl 0.18 的 `Page.clear()` 不清 `_glyphs`,清过一次后 `glyphs.length` 仍 > 0,早退不可达、每次 `clearTextureAtlas()` 都全清并让共享图集的所有终端重建渲染模型。改为给页原型打补丁:清过的页记 `__xsshCleared`(补丁的 `clear` 置真、`addGlyph` 置假),`clearTexture` 用「已清过或从未有字形」判空(合并页没有标记且 `glyphs` 非空,仍会清)。更新对应单测。

### 核心(Rust,`xssh-core/src/sftp.rs`)
- **长文件名(>211 字节,NAME_MAX 内)上传失败**(P3):暂存名原来是在目标名后拼 `.xssh-part-{id}` / `.xssh-owner-{id}` / `.xssh-old-{id}`(加 42–44 字节),目标名 212–255 字节(长中文 / emoji 文件名)时服务器拒绝创建暂存文件(ENAMETOOLONG),报 `cannot-create-upload-temp`。改为同目录固定短名 `.xssh-part-{id}` / `.xssh-old-{id}` / `.xssh-owner-{id}`,目标文件名写进标记内容(`MAGIC + 目标名`),`sweep_owned` 从标记内容取回目标名;旧格式标记(`{target}.xssh-owner-{id}`)仍被识别以清理遗留;标记被中断(内容只有 MAGIC / 目标名非法)时保留备份不误删,只清可删的临时文件。`create_temp` 一并返回备份路径。补单测(短名解析 / 标记内容→目标名 / 旧格式兼容 / 非法目标名)。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`check-esm-imports`、`git diff --check` 通过。
- Rust:`cargo test --workspace` **78 通过**(live_ssh 7 ignored)+ 其余 1 通过;`cargo clippy --workspace --all-targets -- -D warnings` 通过。
- 未改 Android / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52754559796`(`ca06122`,M3.282 复核修复)成功;`main` CI `52761089043`(`6210a18`)成功;`main` CI `52764093327`(`3511e5a`,M3.283 复核修复)成功。

## 复核结果

- 独立差异复核(只读代理,`ca06122..6210a18`):确认 4 条并全部修复 ——
  - 渲染层 `pane.params` 里没有 main 才填的 `params.jump`,跳板跳被拒时 `failUser` 的跳板分支是死代码;改为按 `jumpHostId` 从主机列表取跳板用户名,`viaJump` 同时比较 host 与 port。
  - `sweep_owned` 的标记大小上限按 POSIX NAME_MAX 取 255,Windows 服务器上更长的 UTF-8 文件名(255 个 UTF-16 单元最多 765 字节)标记会永远被跳过;上限放宽到 1024 并保持 `marker_target` 校验。
  - `tests/live_ssh.rs` 残留断言仍按旧命名 `{target}.xssh-part-` 过滤(空转);改为匹配 `.xssh-part-` / `.xssh-owner-` / `.xssh-old-` 前缀(兼容旧命名)。
  - `owned_names` 对 `.xssh-owner-` 前缀但非 32 位 hex 的名字提前返回 None,导致目标名本身以 `.xssh-owner-` 开头的旧格式标记认不出;改为落到旧格式解析(并改成 let-chain 过 clippy)。
- 其余复核点(心跳重写 MAGIC 保留目标名字节、`parent`/`join`、旧格式大小过滤、备份路径等价、拖动比例数学、图集页原型补丁幂等、`themeFor`、`portNum`)无缺陷。
- 复核后验证:桌面 `vue-tsc` 通过 + vitest **129 文件 1175 通过 | 2 skip**;Rust `cargo test --workspace` 78 通过 + `cargo clippy --workspace --all-targets -- -D warnings` 通过;`git diff --check` 干净。

---

# 会话记录:M3.282(2026-12-30,全面审查项目:Android Files.kt + 桌面 sessions store 余下部分审查 + 修复 8 条)

## 审查方式

- 2 个只读审查代理:1) Android `Files.kt` 及其与 `RemoteFiles.kt` / `Session.kt` / `Duo.kt` 的契约;2) 桌面 `stores/sessions.ts` 余下部分(标签 / 窗格生命周期、重连、锁、设置加载、快照、广播)。确认 Android 6 条(P2 2 / P3 4)+ 桌面 2 条(P2 1 / P3 1),修复 7 条(Android 改名冲突一条为服务器相关,记入已知问题)。

## 改动

### Android(`Files.kt` / `Duo.kt`)
- **Duo 文件页永远拿不到键盘焦点**(P2):`Duo.kt` 给 `FilesPane` 传 `focusRequest = 1`(0 是「这一栏正在退场」哨兵,`Files.kt` 的 `LaunchedEffect` 遇到 0 直接返回)。
- **手机页 / Duo 菜单关闭后焦点不恢复**(P2):`FilesPane` 用 `CompositionLocalProvider(LocalRestoreFocus provides { paneFocus.requestFocus() })` 包住整个页面,`ContextMenu` 关闭时焦点回到列表。
- **CancellationException 被报成操作失败**(P2):重命名 / 新建文件夹 / 删除 / 文件夹遍历 / 重试五处 `onFailure` 判断取消后不再发假报错(删除也不在已取消的 scope 里 `refresh`)。
- **手机单栏键盘光标不可见**(P3):行高亮条件加上 `entry.path == cursor`(否则方向键 / 首字母跳转选中了看不见的一行)。
- **Escape 退多选 / `clearSelection` 后 `anchor` 过期**(P3):Escape 收起时 `anchor = cursor`,清空选区时 `anchor = null`。
- **菜单「打开」后仍停在勾选模式**(P3):`open()` 清 `selectMode`。
- 已知问题(记录,未改):重命名到已存在名字没有冲突确认(依赖服务器行为,SFTP v3 下会直接失败并显示原始报错)。

### 桌面(`stores/sessions.ts`)
- **`persistTabs` 可能因嵌套代理结构化克隆失败导致 openTabs 一直存不下去**(P2):`serializeTab` 的 `params` 改为 `toPlain(p.params)` 深拷贝(浅拷贝后 `portForwards` 等嵌套数组仍是 Vue 代理)。
- **`restoreTabsFrom` 直接引用快照的 params**(P3):改为 `toPlain(p.params)` 克隆,之后对窗格的修改不再改到内存里的快照。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n` / `lint-i18n-mobile`、`check-esm-imports`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(签名、调用点、作用域、import 逐处核对;`LocalRestoreFocus` 同包可见、`CancellationException` 已导入)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52752496531`(`316e434`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 复核结果

- 独立差异复核(只读代理,`7ead230..316e434`):确认 1 条并修复 —— 勾选模式里光标行被取消勾选后 `selected` 仍因 `entry.path == cursor` 画成已勾选(行上的勾与 `marked` / 操作集合不一致),改为 `(entry.path == cursor && !selectMode)`;其余复核点(括号配平、`LocalRestoreFocus` 可见性、`paneFocus` 作用域、Kotlin 标签、`toPlain` 类型与字段保留)无缺陷。

---

# 会话记录:M3.281(2026-12-30,全面审查项目:iOS 小组件 + Rust FFI 契约审查 + 修复 9 条)

## 审查方式

- 2 个只读审查代理:1) iOS `Backend.swift` / `ForwardsSheet.swift` / `FoldState.swift` / `HostKeyCard.swift` / `ForwardForm.swift` / `BrandMark.swift`;2) Rust FFI `xssh-ffi/src/lib.rs` 及其调用的 core 契约。确认 iOS 5 条(P2 2 / P3 3)+ Rust 4 条(P2 1 / P3 3),修复 9 条(其中 2 条 Rust P3——超时 `tcpip_forward` 遗留远端监听、超时 `Sftp::list` 泄漏目录句柄——需要改核心异步流程,记入已知问题)。

## 改动

### iOS(`Backend.swift` / `ForwardsSheet.swift`)
- **EOF 被当成整条会话结束**(P2,`Backend.swift`):只 `close` / `disconnected` 置 `closed`,`.eof` 半关闭忽略,继续轮询等 exit-status / close(原来提前拆连接与转发、丢掉退出码)。
- **添加转发的迟到成功回调清掉新输入**(P2,`ForwardsSheet.swift`):记录提交时的端口,回调里只在当前值仍等于提交值时清空。
- **左滑 Stop 无视 `forwardBusy`**(P3):加 `.disabled(model.forwardBusy)`。
- **键盘提交绕过禁用状态的 Add**(P3):`submit()` 开头 `guard !model.forwardBusy`。
- **排队中被取消的 `connect` 仍会拨号**(P3,`Backend.swift`):队列块开头与 `Session.connect` 之后检查 `isCurrent(gen)`,过期直接断开返回。

### Rust(`xssh-core/src/ssh.rs` / `xssh-ffi/src/lib.rs`)
- **加密 PKCS#8 / PPK / 其它 cipher 旧 PEM 被当成无效私钥而不是 `KeyEncrypted`**(P2):`parse_private_key` 失败时先做「多余口令 + 未加密钥匙」回退(`decode_secret_key(pem, None)`),再按错误或容器头(`BEGIN ENCRYPTED PRIVATE KEY`、`Proc-Type: 4,ENCRYPTED`、PPK `Encryption: <cipher>`)判定 `KeyEncrypted`。
- **`GeneratedKey` 的 `Debug` 暴露私钥 PEM**(P3):core 与 FFI 两处改为手写 `Debug`(`pem` 打 `<redacted>`),与 `Auth` / `AuthMethod` 一致。

## 已知问题(记录,未改)

- Rust:超时的 `tcpip_forward` 可能留下服务端远端监听(未发 `cancel_tcpip_forward`);超时的 `Sftp::list` 泄漏服务端目录句柄(需改 `read_dir` 为显式 `opendir/readdir/close` 带守卫)。

## 验证

- Rust:`cargo test --workspace` **78 通过**(live_ssh 7 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 通过。
- iOS:`swiftc -parse Backend.swift ForwardsSheet.swift` 通过。
- 桌面未改;`git diff --check` 干净;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52687853458`(`bc36ab9`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- `main` CI `52688757651`(`147d6c4`,纯文档)成功。
- `main` CI `52689745621`(`e80a088`,纯文档)成功。

---

# 会话记录:M3.280(2026-12-30,全面审查项目:桌面 SettingsDialog + Android HostEditor/ConnectGate/Form 审查 + 修复 20 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `SettingsDialog.vue` 及其调用的 store / IPC;2) Android `HostEditorScreen.kt` / `ConnectGate.kt` / `Form.kt`。确认桌面 13 条(P2 5 / P3 8)+ Android 9 条(P2 5 / P3 4;`Form.kt` 无问题),全部修复。

## 改动

### 桌面(`SettingsDialog.vue` / `stores/sessions.ts` / `main/index.ts` / `preload/index.ts`)
- **整包恢复后已知主机密钥列表不刷新**(P2):`importAllData` 的 `Promise.all` 加上 `store.loadKnownHosts()`。
- **钥匙库 / 主机列表重置失败仍报成功**(P2):`resetSecrets` / `resetHosts` 检查 main 返回的 `{ ok }`,失败 toast 失败原因且不收起重置入口。
- **选备份目录时设置写盘失败无提示**(P2):main `backupPickDir` 包 try/catch 返回 `settings-write-failed`;渲染层 try/catch。
- **导入 OpenSSH config 在 hosts.json 读不出来 / 写盘失败时无反馈**(P2):main 包 try/catch 返回 `{ ok:false, count:0, error }`;渲染层 try/catch toast。
- **保留键列表漏了写死的 Mod+B**(P2):加入 `RESERVED_CHORDS`;非 macOS 同时保留 `Mod+Shift+c/v`(终端写死复制 / 粘贴)。
- **键位重绑 / 重置写盘失败不回滚**(P3):`recordChord` / `resetBinding` 失败恢复原键位。
- **字段写入失败不回滚**(P3):accent(编辑中记录上次落盘值)、cursor / 字体 / 主题 / keepalive / 超时 / 重试 / 并发 / 限速 / tmux 会话名,保存失败恢复原值。
- **「立即备份」在自动备份关闭时永远失败**(P3):`writeAutoBackupSync(manual = true)` 手动路径只要目录已配置;`dataBackupNow` 只要求目录。
- **设置主口令无重入守卫 / 失败响应把锁状态写成 undefined**(P3):`saveMasterLock` 加 `lockBusy` 守卫;preload 类型 `enabled?/locked?`;store 只在布尔时赋值。
- **锁屏后当前口令留在输入框**(P3):`lockApp` 清空 `currentPass`。
- **known_hosts 文件损坏时「忘记」显示原始英文**(P3):main 返回 `known-hosts-corrupt`,对话框映射到 `set.sec.knownImportCorrupt`。
- **超时 / 并发输入 0 变成默认值且输入框显示与存储不一致**(P3):只在 `NaN` 时用默认值,夹到边界后手动同步输入框文本(keepalive / 超时 / 重试 / 并发 / 限速)。

### Android(`HostEditorScreen.kt` / `ConnectGate.kt` / `TerminalScreen.kt`)
- **更换私钥时保留旧口令**(P2):导入不同 PEM 时先清 `keyPassphrase` / `keyLocked`;`KeyEncrypted` 分支清掉失败的口令。
- **异步导入 / 生成互相覆盖或把登录方式翻回 KEY**(P2):`HostDraft.keyOpSeq` 序号,后一次操作 / 切到密码登录让在跑的结果作废;结果只在序号仍匹配时应用。
- **友好错误映射盖掉「没有局域网权限」提示**(P2):`ConnectGate` 只在 `rawError == failure`(正文就是原文)时替换为 friendly 文案。
- **双栏里未聚焦一侧的确认页 / 连接页抢焦点并多画轨道**(P2):`ConnectGate` / `HostKeyGate` / `GatePage` 增加 `focused` 参数,只有聚焦侧请求焦点、画轨道;`TerminalScreen` 五处调用传 `focused`。
- **加锁主机 / 旧 keyPath 主机的私钥区按 `keyData.isEmpty()` 分支**(P2):改用 `draft.hasKey`(导入 / 更换文案、只有没有私钥时才给「生成新密钥」);有私钥但无明文(加锁 / keyPath)时不显示「复制公钥」,并显示口令格。
- **校验错误滚在下面看不到**(P3):`LaunchedEffect(error)` 把表单滚回顶部。
- **插上实体键盘时抢走正在输入的输入框焦点**(P3):根焦点只在首次进入时请求一次。

## 复核后补修(差异复核 8 条,`d36e981` 之上)

- **双栏里未聚焦一侧的确认页 / 连接页永远拿不到焦点**(P2,`ConnectGate.kt` / `TerminalScreen.kt`):`GatePage` 增加 `onFocusRequest` 与点击要焦点的 `pointerInput`(同 `TerminalView`),焦点效果改为 `LaunchedEffect(inDrawer, focused)`;`HostKeyGate` / `ConnectGate` 透传,`TerminalScreen` 五处调用传 `onFocusRequest`。
- **导入无效 / 被取代的密钥前就把旧口令与口令格清掉**(P2,`HostEditorScreen.kt`):只在 `op == keyOpSeq` 通过后写 `keyPassphrase` / `keyLocked`;`catch (Exception)` 也做序号检查。
- **keyPath / 加锁私钥新露出的口令格保存时被丢掉**(P2):`build()` 里 `keyPassphrase.isNotEmpty()` 也算 `keyLocked`。
- **首次插上实体键盘仍抢输入焦点**(P2):根焦点只在进页面时(且当时接着键盘)请求一次。
- **`clearAccent` / `fixAccent` 成功后不更新 `savedAccent`**(P3):成功后同步记录。
- **`keyOpSeq` 非原子 `++`**(P3):改 `AtomicInteger`(`incrementAndGet()` / `get()`)。
- **被取代的生成密钥被报成「生成失败」**(P3):`generateKey` 被取代返回空串,调用方静默;`importKey` 取代时也不报无效文件。
- **known_hosts 损坏时「忘记」用了导入专属文案**(P3):改 `err.knownHostsUnreadable`。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n` / `lint-i18n-mobile` / `lint-i18n-main`、`check-esm-imports`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(签名、调用点、作用域、import 逐处核对;`ConnectGate.kt` 补 pointer 相关 import)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52679865822`(`d36e981`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- `main` CI `52681297442`(`937c7ab`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.279(2026-12-30,全面审查项目:桌面 SftpDrawer + CommandPalette/HostRail/TabBar 审查 + 修复 32 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `SftpDrawer.vue` 及其调用的 SFTP store / 错误映射;2) 桌面 `CommandPalette.vue` / `HostRail.vue` / `TabBar.vue`。确认 SftpDrawer 17 条(P1 1 / P2 9 / P3 7)+ 面板 / 侧栏 / 标签条 15 条(P1 2 / P2 4 / P3 9),全部修复。

## 改动

### 命令面板 / 主机侧栏 / 标签条
- **关闭命令面板后焦点落到 body,终端收不到输入**(P1,`CommandPalette.vue`):关闭分支在无其他对话框时 `store.focusTerminal()`。
- **面板里「删除快照」不确认就删**(P1):改走带 `confirm` 的 `deleteSnap()`。
- **快速连接行盖住同地址的已保存主机**(P2):解析出的地址匹配已保存主机(同 host / 端口,未写用户名或相同)时不再出快速连接行。
- **`fuzzyScore` 匹配分 ≤ -1 被当成不匹配**(P2,`lib/fuzzy.ts`):匹配分下限夹到 0(长文本的惩罚不再把真匹配压到哨兵 -1 以下)。
- **启动时主机在线探测被跳过**(P2,`HostRail.vue`):空→加载完也算新主机,不再等 3 分钟。
- **标签溢出时激活的标签不滚进视野**(P2,`TabBar.vue`):watch `activeId` / 可见标签并 `scrollIntoView`。
- **标签全关后过滤还在**(P3):`tabs.length === 0` 时清空过滤。
- **空格激活的是焦点所在行而不是高亮行**(P3,`CommandPalette.vue`):空格按高亮行执行(输入框内照常打空格)。
- **搜索框里 Ctrl/⌘+E 被当成「编辑主机」**(P3):目标为 INPUT 时放行(Emacs 行尾)。
- **密码提示异步保存期间取消仍会连接**(P3):捕获提示与密码,await 后提示已变则放弃。
- **HostRail 对话框守卫是缺 `.picker-overlay` 的旧副本**(P3):改用 `ANY_MODAL_SELECTOR`。
- **Shift+点击无已存密码的密码主机落到新标签而不是分屏**(P3):提示 `cmp.needsPassword` 并返回。
- **面板主机行不显示分组 / 主机密钥状态**(P3):渲染 `sub-tail` 与 `key-badge`(用已有 `pal.trusted` / `pal.unknown`)。
- **`duplicate()` 复制第 0 栏而不是当前聚焦栏**(P3,`stores/sessions.ts`):取 `activePaneId` 对应栏。
- **标签右键菜单不算模态**(P3,`TabBar.vue` / `lib/modals.ts`):`.ctx-overlay` 加入 `MODAL_ROOTS`;菜单打开时聚焦、Esc 关闭、标签消失即关;关闭按钮改为可聚焦 `<button>`。

### SFTP 抽屉(`SftpDrawer.vue` / `sftpError.ts` / `transferFormat.ts` / `main/ssh.ts` / `main/index.ts` / `shared/fsUtils.ts`)
- **恢复上传在切换窗格后把剩余文件传到另一台服务器**(P1):`resumePending` 开头捕获 `sid`,全程用它和归属判断。
- **本地「主目录」保留旧目录选区 / 取消选择器后路径变空**(P2):`refreshLocal(h)` 传参(触发清选区),空路径直接返回。
- **内联重命名 / 新建失败时列表被错误横幅顶掉、快捷键锁死**(P2):失败只 toast,保留行内输入框与焦点。
- **选中计数与操作对象在过滤时不一致**(P2):`selectedEntries()` 从完整 `entries` 取。
- **远程框选 / 右键后键盘仍作用在本地窗格**(P2):两处清 `localActive`。
- **关闭抽屉内对话框 / 内联编辑后焦点落到 body**(P2):新增 `refocusDrawer()`,在预览 / 同步 / 部署 / 权限 / 本地新建 / 路径编辑 / diff / 重命名成功等关闭点调用。
- **远程「主目录」回到第一次打开的目录而不是主目录**(P2):`goHome()` 调 `load()`(main 解析 `realpath('.')`),删掉 `homePath`。
- **目录读取失败显示 Electron IPC 包装原文**(P2):catch 用 `ipcReason`;main `sftp:list` 包 `friendlyError`。
- **多种传输 / SFTP 机器码原样显示**(P2):`sftpErrorText` 先剥 `raw-error:` 再认 `delete-failed:N`、`files-failed:`、`checksum-mismatch:`、`sync-items-failed:`;新增 `pack-failed` / `nothing-to-pack` / `local-path-denied` 映射(三语);`formatTransferError` 末尾交 `mainErrorText`(传输行 / 通知 / 历史一致);`packAndDownload` 失败只回 `pack-failed`(原始 tar 输出进日志);删 `transferStatusText` 不可达分支。
- **下载成功事件丢目标目录 / 条目,多文件历史「在文件夹中显示」拼出 `items:N`**(P2):`ssh.ts` 成功事件改 `emit(label, true, undefined, true)`;`revealHistory` 多文件直接开 `localDir`。
- **预览失败显示机器码**(P3):走 `sftpErr`。
- **恢复循环覆盖期间新入队的传输 / 取消的下载算成已恢复**(P3):合并当前队列;只在 `r.ok` 计数。
- **本地 / 远程右键菜单目标跨目录导航过期**(P3):目录变化时关菜单并清目标。
- **`windowsParent` 把 UNC 共享根变成 `\\server`**(P3,`shared/fsUtils.ts`):共享根返回自身。
- **文件夹选择器多文件下载后本地窗格不刷新**(P3):成功后 `refreshLocal()`。
- **换会话时远程过滤词残留**(P3):会话切换清 `filterText`。

## 复核后补修(差异复核 6 条 + CI 修复,`81f2d9f` 之上)

- **TransferPanel 多文件下载历史「在文件夹中显示」拼出 `items:N`**(P2):多文件直接开 `localDir`;错误走 `sftpErrorText`(不再显示原始码)。
- **SftpDrawer 焦点恢复漏了部署 / 同步成功与内联编辑取消 / 空输入路径**(P2):部署成功、同步(单次 / 持续)成功、Esc 取消路径编辑 / 新建 / 重命名、空输入 / 未改名回车都调 `refocusDrawer()`。
- **命令面板密码提示在 Ctrl/⌘+K 关掉面板后仍会连接**(P2):关闭分支清 `pending` / `password` / `broadcastOpen`;`submitPassword` 在 `!store.paletteOpen` 或提示已变时放弃。
- **打包下载成功后历史记成 `/tmp` 源目录**(P3,`ssh.ts`):`downloadJob` 加 `historyRemoteDir` 参数,打包传源目录并省掉临时 `remotePath`。
- **标签右键菜单拿过焦点后关闭不还焦点**(P3,`TabBar.vue`):`closeTabMenu` / `closeLayoutMenu` 关闭后无对话框且已连接时 `store.focusTerminal()`。
- **`sftpErrorText` / `formatTransferError` 对空 `raw-error:` 返回空串**(P3):剥前缀后为空回 `err.unknown`。
- **CI `52669800392`(`81f2d9f`)失败:`lint:i18n` 的 `lint-i18n-main` 报 `ssh.ts:4286`**:`verifyChecksum` 里嵌套模板字符串(`\`'\${…replace(/'/g, \`'\\\\''\`)}'\``)让扫描器字符串状态错位,后续区域被当成字符串(中文注释被当成字面量,且之后真正的中文字面量会被漏检)。改成字符串拼接(`"'" + … + "'"`,等价),扫描器恢复正确解析全文件。
- `main` CI `52673768119`(`71a2a02`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n` / `lint-i18n-mobile` / `lint-i18n-main`、`check-esm-imports`、`git diff --check` 通过。
- 未改 Rust / Android / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。

---

# 会话记录:M3.278(2026-12-30,全面审查项目:桌面主进程核心(store/keyManager/lock/knownHosts/sshConfigParse) + Android Tablet/HomeScreen 审查 + 修复 25 条)

## 审查方式

- 2 个只读审查代理:1) 桌面主进程核心 `store.ts` / `keyManager.ts` / `lock.ts` / `settings.ts` / `knownHosts.ts` / `knownHostsImport.ts` / `userVerify.ts` / `sshConfigParse.ts`;2) Android `Tablet.kt` / `HomeScreen.kt`。确认桌面 14 条(P2 3 / P3 11)+ Android 11 条(P2 7 / P3 4),全部修复。

## 改动

### 桌面主进程(`src/main`)
- **hosts.json 与钥匙库同时损坏时恢复按钮死锁**(P2,`store.ts`):`resetSecrets()` 改走只写钥匙库(不经 `persist()` 的主机列表守卫);`resetHosts()` 只在 `hostsUnwritten` 时回滚并恢复守卫(钥匙库写失败不再把刚修好的 hosts.json 又标回损坏)。
- **导出 / 自动备份把读不出来的数据当空的写出去**(P2):`exportJson()` 在 `hostsLoadFailed` 抛 `hosts-load-failed`、`secretsLoadFailed` 抛 `secrets-unreadable`;`exportSshConfig()` 在 `hostsLoadFailed` 抛 `hosts-load-failed`(不再用空配置覆盖 `~/.ssh/config`)。
- **无 OS 加密时导入带密码的备份假成功**(P2):`importJson()` 在 `newSecrets` 非空且 `!safeStorage.isEncryptionAvailable()` 时抛 `secrets-unavailable`,不动现有数据。
- **非空但全部无效的备份被当成空列表恢复**(P3):`data.hosts.length > 0 && imported.length === 0` 抛 `invalid-backup`。
- **解密后的钥匙库 JSON 不做形状校验**(P3):`null` / 数组 / 非字符串值按读不出来处理(走 `.bak` 或 `secretsLoadFailed`),不再让后续保存把密码写成 `[]`。
- **`KnownHosts` 写盘失败内存不回滚**(P3,`knownHosts.ts`):`set` / `forget` / `merge` / `importAll` 失败时还原 `map`(及 `importAll` 的 `loadFailed`)。
- **备份里非字符串指纹让恢复中途抛错**(P3):`collectEntryFps` 跳过非字符串。
- **主机键大小写 / IPv6 方括号不归一**(P3):`KnownHosts.key` trim + 小写 + 去方括号;渲染层 `hostKeyKnown` 同一套归一化。
- **锁屏下 `disable` / `reset` 写盘失败后半解锁**(P3,`lock.ts`):`unlockedBefore` 在 `verify()` 之前取。
- **生成 / 导入私钥非原子写**(P3,`keyManager.ts`):`writePrivateKey` 临时文件 + rename,失败不留半截私钥。
- **带口令私钥没有 `.pub` 导入后公钥永远不可用**(P3):缺 `.pub` 时先 `ssh-keygen -y -P ''` 探测,带口令的拒为 `invalid-key`(和 `.pub` 格式不对的分支一致)。
- **`ServerAliveInterval` / `ConnectTimeout` 接受 `1e1` / `0x1e` / `+30`**(P3,`sshConfigParse.ts`):只认 `/^\d+$/`(和 `Port` 一致)。
- **`userVerify:setEnabled` 写设置失败直接 reject**(P3,`userVerifyIpc.ts`):改为返回 `{ ...status, ok:false, error:'settings-write-failed' }`;preload 类型补 `ok?` / `error?`;SettingsDialog 弹 `hello.saveFail` 提示(三语新增 key)。
- **`writeFileAtomic` 不重试 Windows 瞬态 rename 锁**(P3,`durableFile.ts`):和 `writeNow` 同一套 8 次重试。

### Android(`Tablet.kt` / `HomeScreen.kt` / `MainActivity.kt`)
- **返回键先关终端而不是清搜索**(P2,`Tablet.kt`):两个 `BackHandler` 合成一个(先清搜索并还焦点,再关终端)。
- **终端开着时搜索 / 键盘选中不可见且不滚动**(P2):`detailId` 在搜索中 / 搜索框聚焦时跟 `shown`;列表滚动效果同时看 `detailId` 与 `terminalId`(会话行也滚进视野)。
- **右栏 / 回车 / 编辑 / 删除指向被筛掉的主机**(P2):`shown` 改为从 `filtered` 取。
- **删除主机先断活会话再写盘**(P2):`TabletApp.onDelete` 改返回 `Boolean`,写盘成功才 `disconnect`。
- **设置浮层关闭后不还焦点**(P2):焦点效果 keys 加 `fontSheet` 并加守卫。
- **HomeScreen 搜索框不赶在输入法前拦导航键 / 不跟踪组词**(P2):`ImeBuffer` + `TextFieldValue` composition 跟踪,`SearchNavKeys` 在没组词时拦截;`SearchNavKeys` 改为包内可见复用。
- **HomeScreen 鼠标点击后根焦点丢失**(P2):加 `onFocusChanged` 兜底(同平板)。
- **没有主机时进不了设置**(P3):`FirstRun` 字标可点进设置(同列表页)。
- **平板搜索清空按钮抢焦点**(P3):`focusProperties { canFocus = false }`。
- **终端占键盘时右键菜单提示错误**(P3):`inTerminal` 时不写 Enter / Delete,编辑写 `Ctrl+Shift+E`。
- **`lastSessions` / `deadFor` 留着已删主机的会话**(P3):按 `hosts` 清理。

## 复核后补修(差异复核 6 条,`5dbe203` 之上)

- **`KnownHosts.key` 归一化没用到旧数据与渲染层查找**(P2):`loadOnce` 把旧键按现行规则重排(冲突时合并指纹);新增共享 `hostKeyName`,渲染层 `hostKeyKnown` / `PaneNode` 旧指纹查找两边都归一化。
- **新错误码在设置页显示成 `raw-error:`**(P2/P3):`exportJson` / `exportSshConfig` / `importJson` 改抛裸码(`hosts-load-failed` / `secrets-unreadable` / `secrets-unavailable`);`MAIN_ERROR_KEYS` + 三语 i18n 新增 `hosts-load-failed` / `secrets-unreadable` / `secrets-unavailable` / `known-hosts-unreadable`;设置页 `backupErr` 与整包导出 / 导入都走 `mainErrorOr`。
- **Android 搜索组词状态在清空 / 关闭后不复位**(P2/P3):平板清空按钮与失焦时复位 `searchComposing` / `searchIme`;HomeScreen 在 `searching` 关闭或 `query` 变空时复位。
- **`importJson` 会把非字符串密码写进钥匙库**(P3):只收字符串值(否则下次启动整库形状校验失败)。
- **`writePrivateKey` 临时文件会被 `list()` 当成密钥**(P3):临时文件名改为隐藏文件(`.<name>.<pid>.<uuid>.tmp`,`shouldSkipKeyFile` 跳过点文件)。
- **整包备份仍把读不出来的 `known_hosts` 导成 `[]`**(P3):`buildBackupPayload` / `dataExportAll` 在 `knownHosts.status().loadFailed` 时抛 `known-hosts-unreadable`。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint-i18n`、`check-esm-imports`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(签名、调用点、作用域、import 逐处核对)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52659608114`(`5dbe203`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- `main` CI `52663903464`(`a8b3bcb`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.277(2026-12-30,全面审查项目:iOS HostsView/KeyCapture 审查 + 修复 5 条)

## 审查方式

- 1 个只读审查代理:iOS `HostsView.swift` / `KeyCapture.swift` / `Host.swift`(主机列表、编辑校验、私钥粘贴/导入、硬件键盘与快捷键面板)。确认 5 条(P2 3 / P3 2),全部修复。

## 改动(`mobile/ios/XSSH`)

- **删除主机 / 改地址后 `known_hosts` 残留信任记录**(P2,`Host.swift`):`HostStore.delete` 与 `save` 改地址端口时调用 `pruneKnownKeys` —— 没有其他现存主机还指向同一 `address:port` 才删;之后新加同目标主机会重新走首连确认。
- **快捷键面板长按的连发任务在手势被取消后不停**(P2,`KeyCapture.swift` `KeyCap`):SwiftUI 取消手势不走 `onEnded`。改用 `@GestureState`(`updating`) + `onChange` 驱动按下 / 松开,取消时状态复位即停连发;`onDisappear` 同样收尾。
- **硬件 Option 与带修饰的方向键/功能键字节错误**(P2,`KeyCapture.swift` / `TerminalModel.swift`):注册 `.alternate` 字母 / 符号命令,`sendMeta` 固定发 `ESC` + 原字符(不再被系统组合成 `∫`);`press(_:)` 把粘滞 Ctrl / Alt 编码成 xterm 修饰参数 `CSI 1;mX` / `CSI n;m~`(原来 `Alt+↑` 发成 `ESC ESC [ A`),并同时收掉两个标志。
- **粘贴 / 导入新密钥时旧 `keyInfo` 未作废**(P3,`HostsView.swift`):两处改 `refreshKeyInfo(clear: true)`;粘贴 / 导入失败时 `keyProblem` 在 `keyInfo` 非空时也显示出来。
- **地址里带端口时非法手打端口被放行并悄悄覆盖**(P3,`HostsView.swift`):`canSave` 拒绝非空但非法的 `portText`;`applyTarget` 不再用地址里的端口覆盖非法输入(脚注错误保留)。

## 复核后补修(差异复核 3 条,`9a500b3` 之上)

- **纯空白端口框与地址内端口并存时保存成 0**(P2,`HostsView.swift`):脚注、`canSave`、`applyTarget` 统一用 `portTextBlank`(trim 后为空)判据。
- **`Alt+Esc / Alt+Tab / Alt+Shift+Tab` 丢了 ESC 前缀**(P3,`TerminalModel.swift` `press`):在清标志前记下 `alt`,这三个键照旧加 ESC。
- **关闭跟随后首个输出包仍跳到新尾部**(P2/P3,`TerminalView.vue`):`pin` 改为在 fit 之后、写入之前取(非延迟 fit 路径同样取),写完后 `baseY > pin` 用 `scrollToLine(pin)` 钉回原视口,缓冲满(`baseY` 未增)才退回 `scrollLines(-1)`。

## 验证

- iOS:`swiftc -parse` 改动文件通过;`vue-tsc` 通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`git diff --check` 干净。
- 未改 Rust / Android;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52647704102`(`9a500b3`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- `main` CI `52650490061`(`e561caa`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.276(2026-12-30,全面审查项目:桌面终端/主机编辑三审 + Android 终端/主活动三审 + 修复 19 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `TerminalView.vue` / `HostEditor.vue` 三审(焦点、跟随、搜索、日志、表单校验、密钥库);2) Android `TerminalScreen.kt` / `MainActivity.kt` / `Duo.kt` 三审(导航、手势/粘滞键、双栏、平板工具栏、快捷键面板)。确认 19 条(桌面 14:P1 1 / P2 6 / P3 7;Android 5:P2 2 / P2-P3 1 / P3 2),全部修复;另手工发现并修复 TransferPanel 原始错误码显示(`05064d7`,单独提交)。

## 改动

### 桌面渲染层(`TerminalView.vue` / `HostEditor.vue` / `TransferPanel.vue` / `lib/logSessions.ts`)
- **终端抢走打开中对话框的焦点**(P1,`TerminalView.vue`):后台自动重连完成或窗格变可见时无条件 `term.focus()`,输入进了 SSH。新增 `focusTerminal()` 检查 `ANY_MODAL_SELECTOR`(自动聚焦的四处 + `defineExpose.focus`)。
- **「跟随输出:关」在贴底时仍然跟随**(P2):xterm 自己在 `ydisp == ybase` 且非用户滚动状态时跟着新行滚,只跳过 `scrollToBottom()` 不够。输出写完(`write(data, cb)` / `writeSync` 后)把视口 `scrollToLine` 钉回写之前那一行(往上的位移顺带把 xterm 置成用户滚动状态)。
- **分屏重建后日志录制状态丢失**(P2):`logOn` 从组件内提升到 `lib/logSessions.ts`(模块级 Set,按 sessionId),重建后菜单仍显示「停止记录」。
- **OSC 7 前缀被拆在两个 chunk 里时丢失**(P3):`\x1b]7;` 本身被拆开时保留最多 3 字符尾巴。
- **搜索命中 >1000 时计数错误**(P3):SearchAddon 高亮上限 1000,`resultIndex` 恒为 -1 时显示 `1000+` 而不是假的 `1/1000`。
- **搜索栏 / 跟随条上的右键、中键泄漏到终端菜单 / 粘贴**(P3):`onContextMenu` / `onAuxClick` 忽略 `.search-bar, .follow-bar` 内的目标。
- **macOS 吞掉 Ctrl+Tab**(P3):macOS 切页键是 ⌥⌘→/←(可重绑循环处理),硬编码的 Ctrl+Tab 拦截只在非 macOS 生效。
- **钥匙库写入失败后 `store.hosts` 不刷新**(P2,`HostEditor.vue`):`secrets-` 失败时 hosts.json 已经写入,先 `hosts.list()` 刷新再报错。
- **换密钥后旧口令仍被复用**(P2):`setKeyPath()` 在 `keyPath` 变化时清空 `passphrase`(选择 / 导入 / 生成 / 删除密钥都走它)。
- **校验缺口**(P2):`canSave` / `saveBlockReason` 用 trim 后的 host/username;主机端口与代理端口要求 1..65535 整数(`fw.badPort`);`onConnectDelayMs` 夹到 0..30000。
- **生成密钥面板焦点**(P2):`openGenerate` 先 `open = true` 再 `nextTick` 聚焦(原来聚焦时输入框还没渲染);生成成功后焦点回面板。
- **保存提示聚焦错的字段**(P3):给用户名输入框加 `id="he-user"`,按真正缺的字段聚焦。
- **新建分组输入框 Enter/Esc 后焦点丢失**(P3):焦点回到 `#he-group`。
- **删除密钥忙标记太晚**(P3):在 `confirm` 之前就占住 `deletingId`,双击不会排两个确认框再删两次。
- **TransferPanel 显示原始错误码**(`05064d7`):活动残行 / 历史行的错误经 `formatTransferError` + `sftpErrorText` 翻译;历史徽章用 `histStatusLabel`(状态),错误单独一行。

### Android(`MainActivity.kt` / `TerminalScreen.kt` / `Duo.kt`)
- **双栏从右窗格进文件页再返回把左窗格折叠掉**(P2):`Screen.Files(terminal, host = terminal.host)` 保留原终端页作返回目标,文件页只记被点那一侧的主机;单栏窄屏也只把属于该主机的死会话传给终端(`initialSession = dead?.takeIf { hostId == shown.id }`)。
- **粘滞 Ctrl/Alt 在粘贴 / 菜单清屏 / 拖放后残留**(P2):三处都清 `ctrl`/`alt` 并清选区(和按键 / 片段一致)。
- **Duo:对端断线后点主机行不重连**(P2/P3):`onStatus` 已把 `gate` 清成 null 时,只要点的是当前主机且不在 `running`(且有过会话)就 `retryNonce++`。
- **平板重连确认页没有工具栏**(P3):`TerminalView` 收 `frame` 参数,「密钥变了 / 跳板机没了」两处早返回包进 `frame { … }`。
- **快捷键面板在手机上宣传平板专属键**(P3):`onProvideKeyboardShortcuts` 按 `detectChrome(this) == Chrome.Tablet` 过滤 Ctrl+Shift+E/S/W/O、Ctrl+Tab。

## 复核后补修(差异复核 3 条,`12318bd` 之上)

- **延迟 fit 后 `pin` 失效 / 缓冲满时按行号回钉是空操作**(`TerminalView.vue`):「跟随输出:关」改为在写入完成回调里判断 —— 开着跟随且未上滚才 `scrollToBottom()`;关着跟随时若仍贴底(`viewportY >= baseY`,缓冲满时 ybase 不增长,差值回钉是 0)就 `scrollLines(-1)` 让 xterm 离开跟随状态。不再在 fit 之前抓行号。
- **`writeWithPendingFit` 的 `after` 若抛错会重写一遍数据**(`TerminalView.vue`):`after` 移到 try/catch 之外,只有同步写成功才调用。
- **默认标签用未 trim 的用户名 / 地址**(`HostEditor.vue`):改为 trim 后的值,和保存字段一致。

## 验证

- 桌面:`tsc`(node)/ `vue-tsc` 通过;完整 vitest **1175 通过 | 2 skip**;`lint-i18n`、`check-esm-imports`、`git diff --check` 通过。
- Android:本机无 SDK / kotlinc,静态复核(签名、调用点、作用域逐处核对)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52644275938`(`12318bd`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.275(2026-12-30,全面审查项目:桌面 ssh.ts 连接半区三审 + iOS 模型/界面三审 + 修复 12 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `src/main/ssh.ts` 连接半区三审(`connect` / 跳板机 / 代理握手 / 主机密钥 / 认证 / `disconnect`);2) iOS `TerminalModel.swift` / `TerminalScreen.swift` / `XSSHApp.swift` 三审(状态机、滚动、手势、焦点、导航)。共确认 13 条(桌面 6 + iOS 7;P2 6 / P3 7),修复 12 条,1 条(iOS 侧栏手柄手势被取消后仍停在滑开态,平台无取消回调)记录。

## 改动

### 桌面(`src/main/ssh.ts`)
- **代理握手摘掉唯一 data 监听后 socket 仍在流动,隧道首包可能丢**(P2,SOCKS5 / HTTP CONNECT 握手):`cleanup()` 后 `unshift(leftover)` / `res()`,在 ssh2 挂上自己的监听前到达的字节(SSH banner)被丢。现在 `cleanup()` 前 `sock.pause()`(ssh2 监听后自己 `resume()`)。
- **SOCKS5 CONNECT 应答在 4 字节时读 `buf[4]`**(P2):`atyp === 3` 时域名长度字节还没到时 `buf[4]` 为 undefined → `hdrLen = NaN` → 提前 `res()` 并把头部当隧道数据。补 `buf.length < 5` 检查。
- **握手未完成时客户端关闭不 settle**(P2,`connect` 的 `close` 处理):`disconnect()` 在认证中途调 `client.end()`、或服务端发 `SSH_MSG_DISCONNECT` 时只来 `close` 不来 `error` → Promise 挂到 60 秒 `connectTimer` 才以 `connect-timeout`(transient) 结算(用户取消的连接 60 秒后被自动重试)。`close` 处理里未结算时按 `session-missing`(已断开)/ `connection-lost`(transient) 结算;`connectTimer` 改为先 `settle` 再 `disconnect`(否则被 close 抢先成 session-missing,`connectTimeout.test.ts` 两项)。
- **同步 `client.connect()` 抛错丢 machine code**(P2):ssh2 在 `connect()` 里同步解析私钥,带口令的密钥没给口令时抛在这里 —— 原来只回 `friendlyError`,没有 `passphraseConnectCode` / `auth_failed` 码,渲染层不弹口令框、还一直重试。补上同样的 code 计算并销毁 `config.sock`。
- **跳板机失败丢分类**(P3,`connectJump` / `connect` 的 jump catch):`authConfig` 的 `no-private-key`、`error` 的 `auth_failed`、`transient` / `retryDelayMs` 都没传;`connectJump` 还没有 `close` 处理(没 error 的关闭挂到外层超时)。`KeyError` 加 `transient` / `retryDelayMs`,`connect` 的 jump catch 透传;补 `close` 处理。
- **`connectProxy` 的 `track` 钩子没被 `connect()` 用**(P3):握手期间 `disconnect()` 要等 15 秒代理握手超时。新增 `handshakeSockets` 表 + `trackHandshakeSocket`,`releaseSessionResources` 开头销毁该会话的握手 socket。

### iOS(`mobile/ios/XSSH`)
- **快速拖滚动条时滚动量重复叠加**(P2,`TerminalModel.swift` `scrollTo` + `TerminalScreen` 滚动条):`barOffset`(普通屏)要等下一帧才更新,两次拖动事件之间按旧值算差值 → 滑块冲过头。记 `pendingBarOffset` 作基准,帧追上(或手势滚动 / 重连)时清。
- **重连保留上一会话的标题 / 选区 / 光标 / 滚动位置**(P2,`TerminalModel.swift` `connect`):只清了 `rows` —— 旧标题一直挂在导航栏,旧选区 / 光标画在空画面上。进入 `.connecting` 时清标题、行、选区、光标、滚动位置、备用屏状态与 `pendingBarOffset`。
- **手势被系统打断(没走 `onEnded`)留下粘滞状态**(P2,`TerminalScreen.swift` `terminalDrag`):`pressStart` 卡旧值 → 下一次触摸滚动按旧 `dragLast` 跳、长按选择起不来。`onChanged` 发现 `startLocation` 变了就当新手势重置;`onDisappear` 另清 `scrolling` / `dragLast` / `barDragging` / `pinchBase`。
- **编辑正在连着的主机的连接参数后仍复用旧会话**(P2,`XSSHApp.swift` `open`):只比 `host.id` —— 改地址 / 端口 / 用户 / 认证 / 凭据后点回那台还是旧连接。`TerminalModel` 记 `connectKey`(地址 / 端口 / 用户 / 认证 / 凭据),`open` 要求 `connectKey` 一致才复用(同 Android)。
- **会话断掉后端口转发面板还开着**(P3,`TerminalModel.swift` `state.didSet`):离开 `.connected` 时 `showsForwards = false`。
- **TouchSpy 用固定侧栏宽度而不是实际宽度**(P3,`XSSHApp.swift`):半折 / 窄窗时点会话区域不显示手柄;改用 `shownSidebarWidth`。
- 未改(记录):`SidebarHandle` 拖动手势被系统取消后 `slide` 停在滑开态(SwiftUI 无手势取消回调);下一次拖动会按新 translation 重算。

## 复核后补修(差异复核 4 条,`749306a` 之上)

- **握手完成后的代理 socket 仍留在 `handshakeSockets` 里**(高,`ssh.ts`):`releaseSessionResources` 在 `disconnect()` 时会 `destroy()` 已经交给 ssh2 的传输 socket —— 跳过 `SSH_MSG_DISCONNECT` 优雅断开,复用这条连接的其他多路复用会话被一起杀掉。`config.sock = psock` 后 `untrackHandshakeSocket`。
- **`connectProxy` 没有 `close` 监听**(中,`ssh.ts`):socket 在握手中被关(对端关闭 / 调用方 destroy)时 Promise 要等 15 秒(未 unref)握手定时器。补 `sock.on('close', () => fail('conn-closed'))`;`connect()` 的代理 catch 里 `!stillWanted()` 时回 `session-missing`。
- **`pendingBarOffset` 只在帧精确相等时清**(中,`TerminalModel.swift`):新输出改变历史行数 / 切备用屏后目标过期,后续拖动按旧目标算差值。`apply(.frame)` 里帧追上、`historyLen` 变化或切到备用屏都作废。
- **`open` 里 `hosts.credentials(for:)` 调 3 次**(低,`XSSHApp.swift`):每次读钥匙串;只读一次。

## 验证

- 桌面:`tsc`(node)通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`git diff --check` 干净。
- iOS:`swiftc -parse` 三个改动文件通过。
- 未改 Rust / Android;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52634990999`(`749306a`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- `main` CI `52637702396`(`40932c7`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- `main` CI `52639480908`(`05064d7`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.274(2026-12-30,全面审查项目:Rust FFI/开发工具 + Android 数据/加密层二轮 + 修复 14 条)

## 审查方式

- 2 个只读审查代理:1) Rust `xssh-ffi/src/lib.rs`、`xssh-devssh` / `xssh-devpty`、`xssh-core/src/forward.rs`(二轮);2) Android 数据 / 加密层二轮(`HostStore` / `Secrets` / `Session` / `Sessions` / `RemoteFiles` / `Snapshots` / `Snippets` / `Forwards`)。共确认 16 条(Rust 6 + Android 10;P2 3 / P3 13),修复 14 条,2 条经核实不改 / 记录(见下)。

## 改动

### Rust(`mobile/core`)
- **`socks5_greeting_len` 违反文档契约**(P3,`forward.rs`):缓冲区不够整个 greeting 也返回 `Some(len)`(调用方按这个长度切片会 panic)。补 `buf.len() < len → None`;加 1 项测试。
- **开发工具 `--cols/--rows` 无界截断**(P3,`xssh-devssh` / `xssh-devpty`):`usize as u16` 把 70000 截成 4464,0 还能发 0×0 PTY;和 FFI 一样夹到 `2..=1000` / `1..=1000`,PTY 与本地 `Terminal::new` 用同一个值。
- **远端转发超时被报成「服务器拒绝」**(P3,`ssh.rs` `start_remote_forward` + `forward.rs`):加 `ForwardError::Timeout`(Display `forward: timed out`);Android `forwardErrorKind` 认 `timed out` → 新字符串 `fwd_err_timeout`(三语),iOS `ForwardForm` 加 `.timeout` 分类 + 文案 + 测试。
- **远端转发的目标登记在 `tcpip_forward` 应答之后**(P3,`ssh.rs` `start_remote_forward`):服务端一应答,backlog 里排着的连接可能立刻打开 `forwarded-tcpip`,处理器查不到目标就把第一条连接拒掉。改为先登记、失败再摘掉。
- **`start_remote_forward` 的 `pending().await` 后面是死代码**(P3,`ssh.rs`):`abort()` 不会执行 await 之后的代码 —— 删掉误导性的 `cancel_tcpip_forward` / `map.remove`(服务端取消本来就在 `remove_forward` / `close_all_forwards` 里做)。
- 未改(记录):超时的 `open_direct_tcpip` 等待任务(`tokio::spawn`)不随转发拆除 abort —— 它要等服务器回话后关掉半开通道,russh 的 `Handle` 随会话结束一起释放,每个会话有界;写进 `mobile/HANDOVER.md` 已知问题。

### Android(`mobile/android/app/src/main/kotlin/dev/xssh/android`)
- **并发 `open()` 参数不同时把活会话挤成孤儿**(P2,`Sessions.kt`):最终登记块只在同 `connectKey` 时复用,否则直接覆盖 map 项 —— 被覆盖的会话(轮询循环、SSH 连接)再也关不掉。现在锁内记下被替换的旧会话,锁外 `shutdown()`。
- **轮询协程在 `outbox` / `writer` 初始化之前启动**(P2,`Sessions.kt`):`job` 声明在 `outbox` / `writer` 之前,对端秒断时轮询线程可能看到未初始化字段(NPE 逃出 `scope.launch`)。把 `outbox` / `writer` 挪到 `job` 之前。
- **`_frame` / `_linkState` 非原子读-改-写**(P2,`Sessions.kt`):写协程的 `publishFrame` 与轮询线程 / `shutdown` 并发 `copy` 回写,可能把 `alive = false` 盖回 `true`(界面还显示连着、输入静默丢)。全部改 `MutableStateFlow.update { }`。
- **`rebind()` 先换连接再摘旧句柄**(P3,`RemoteFiles.kt`):中间进来的 `withSftp` 拿旧连接的句柄用(白等 10 秒)。换连接与摘句柄放进同一把锁,锁外 `releaseWhenIdle`。
- **`parsePortForwards` 把未知 mode 当 LOCAL、不校验主机**(P3,`Forwards.kt`):未知 / 缺失 mode 的 REMOTE 规则会被静默反转成手机监听;空主机进 FFI。改为未知 mode 丢弃、LOCAL/REMOTE 要求非空且无空白主机(与 `validateForward` 一致),删掉不再用的 `ForwardMode.fromWire`;更新测试。
- **一条坏片段让整张片段表消失**(P3,`Snippets.kt`):逐条解析,坏的跳过,其余照常可用;有跳过时 `loadFailed` + 留坏数据副本。
- **快照里被跳过的坏条目再保存就永久丢**(P3,`Snapshots.kt`):`parseSnapshots` 返回 (列表, 丢弃数),有丢弃时 `loadFailed` + `keepCorruptCopy`。
- **主机空 / 重复 id 被接受,`diskRecords()` 按 id 折叠**(P3,`HostStore.kt`):加载时空白 / 重复 id 换新 UUID;磁盘上有重复 / 空 id 时 `diskRecords()` 整表不按 id 兜底(避免把别台的密文抄过来)。
- **`close(hostId)` 不取消正在握手的 `open()`**(P3,`Sessions.kt`):加每主机关闭代数,握手前后比对,变了就关掉新连接并抛 `Cancelled`(删除 / 关闭主机不再冒出后台会话)。
- 未改(记录):`withSftp(batch.prepare)` 把本地错误当通道故障 —— 核对 `prepare` 里只有 SFTP 调用与 `File.listFiles/mkdirs`(不抛),`FileTextException` 都发生在 `Step.run` 里、不在 `withSftp` 内;不改。

## 验证

- Rust:`cargo test --workspace` 78 通过(live_ssh 7 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 干净。
- iOS:`swiftc -parse *.swift` 通过。
- Android:本机无法编译;逐行核对 + 审查代理静态审。
- 未改桌面;`git diff --check` 干净;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52627432229`(`3b95743`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 复核结果(只读复核代理审 M3.274 diff)

- 挑出 3 条并已修(复核代理还用 kotlinc 2.4.20 编过改动的 Kotlin 片段,确认语法/推断无误):
  1. `parsePortForwards` 把老数据里空 `remoteHost` 的 LOCAL/REMOTE 规则直接丢掉(核心 `dest_host` / `ruleLabel` 本来就按 `127.0.0.1` 处理),下一次保存就永久没了 —— 改为空主机归一成 `127.0.0.1`,只拒绝带空白的主机;测试更新。
  2. iOS 新文案 `Timed out. The connection may have dropped.` 没进 `Localizable.xcstrings`(中文会回退英文)—— 补 en / zh-Hans / zh-Hant 三条。
  3. `diskRecords()` 遇到重复 / 空 id 整表返回空,其它唯一 id 主机的不可读密文(明文为空、靠磁盘兜底)会在下一次保存时丢 —— 改为只去掉重复 id 的兜底,其余唯一 id 照常兜底。
- 复跑:xcstrings JSON 合法;`swiftc -parse` 通过;`git diff --check` 干净。
- `main` CI `52630246193`(`70cdc04`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.273(2026-12-30,全面审查项目:桌面 index.ts 二轮 + Android UI 状态层二轮 + 修复 12 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `src/main/index.ts` 二轮审(窗口生命周期、IPC 处理器、菜单 / 托盘 / 快捷键、更新 / 备份 / 锁定);2) Android `HostEditorScreen` / `Snippets` / `Updater` / `Forwards` / `DualTerminal` / `DualPanes` / `ConnectGate` / `UpdateSettings` 等二轮审(UI 状态 / 异步竞态)。共确认 13 条(桌面 6 + Android 7;P2 3 / P3 10),修复 12 条,1 条(保存中仍可编辑表单)记录为已知问题。

## 改动

### 桌面(`src/main/index.ts`)
- **`sftpDownloadMany` 的授权 / 校验在 try 之外**(P2):`grantDirectory` / `assertTree` / `confirmOverwriteLocal` 抛错时 IPC 直接拒绝(渲染层没有 catch → 无提示、未处理拒绝);挪进 try,和其它 handler 一样回 `{ok:false,error}`。
- **macOS 点 Dock 图标不恢复隐藏 / 最小化的窗口**(P3,`activate`):原来只在 0 个窗口时新建 —— 开了「关闭时最小化到托盘」后隐藏的窗口点 Dock 没反应。现在有窗口就 restore/show/focus。
- **片段的保存 / 删除是队列外读-改-写**(P3,`saveSnippet` / `deleteSnippet`):并发保存互相覆盖;改走 `settings.update('snippets', …)`(和 M3.265 的连接日志 / 会话历史一致)。
- **编辑 / 打开外部程序失败时临时目录残留**(P3,`sftpEditExternal` / `sftpOpenWith`):`downloadTree` 失败时 `rm(dir)`。
- **`sftpEditExternal` 相对路径的 remoteDir 算错**(P3):`slice(0, -1)` 得到 `file.tx`;改 `lastIndexOf('/') > 0` 才切,否则 `/`。
- **`sftpPackDownload` 没校验 items / archiveName**(P3):补 `validDownloadItems` 与 `isSafeEntryName(archiveName)`。

### Android(`mobile/android/app/src/main/kotlin/dev/xssh/android`)
- **关掉生物识别锁后内存里的 `locked*` 还留着旧密文**(P2,`HostEditorScreen.kt` `buildHostForSave`):`disableLock` 产出的是普通密钥密文,原来放进 `lockedPassword` 等字段 —— `unlockCredentials` 优先 `locked*`,下一次连接用的是**旧密码**;清空密码保存时 `writeSecret` 还会把旧密文原样写回磁盘。现在关锁后把密文解回明文放回明文字段(用户新输入优先)、`locked*` 清空。
- **端口填 0 / 65536+ 被静默夹成 1 / 65535**(P3,`HostEditorScreen.kt` `HostDraft.build`):改为校验失败报「端口要在 1 到 65535 之间」(复用 `fwd_err_bad_port`)。
- **转发表单允许空远端主机**(P3,`Forwards.kt`):`validateForward` 加 `BadHost`(LOCAL / REMOTE 的主机不能为空或带空白),界面报新字符串 `fwd_err_bad_host`(三种语言);加 2 项单测。
- **`unlockSecret` 的普通密文分支在调用线程上解密**(P3,`SecretUnlock.kt`):`Secrets.open` 可能加载 / 首次生成密钥库密钥;挪到 `Dispatchers.IO`。
- **ForwardSheet 成功后旧错误还在**(P3,`Forwards.kt`):成功 remove / add 与打开添加表单时清 `toast`。
- **更新下载取消 / 失败在主线程删文件**(P3,`Updater.kt`):删除挪到 `Dispatchers.IO`(取消路径 `NonCancellable + Dispatchers.IO`)。
- 未改(记录):保存进行中表单字段 / 密钥导入生成仍可操作(之后的编辑会被快照丢弃,极端下与草稿交错)—— 要改得给整张表单 / 导入生成加 `enabled` 门控,留作已知问题。

## 验证

- 桌面:`tsc`(node)通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`lint:i18n-mobile` 通过;`git diff --check` 干净。
- Android 本机无法编译:逐行核对 + 只读审查代理静态审;新增单测(无法本机跑)。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52614757806`(`66759bc`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 复核结果(只读复核代理审 M3.273 diff)

- 桌面改动无缺陷;Android 挑出 2 条并已修:
  1. `Updater.kt` 的 `UpdateFailure` / `Exception` 清理块用普通 `withContext(Dispatchers.IO)` —— 取消竞态进入时直接抛 `CancellationException`,清理与下面的状态复位都被跳过,`_state` 停在 `Downloading` 后下载再也起不来。三处清理统一 `NonCancellable + Dispatchers.IO`;删掉重复的 `withContext` import。
  2. `HostEditorScreen.kt` 关锁分支若 `Secrets.open` 失败(密钥库临时故障)返回空明文 + `locked* = null` 会把凭据永久丢掉 —— 解不开的那一条保留普通密文在 `locked*` 兜底(明文非空 / 解成功才清)。
- 复跑:无桌面改动;逐行核对 Kotlin(本机无法编译)。
- `main` CI `52617145324`(`6e11dfc`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.272(2026-12-30,全面审查项目:桌面渲染层状态层二轮 + Rust 核心三审 + 修复 12 条)

## 审查方式

- 2 个只读审查代理:1) 渲染层状态层二轮审(`stores/sessions.ts`、`composables/*`、`lib/*`、`App.vue` 快捷键 / 焦点);2) Rust 核心三审(`ssh.rs` / `terminal.rs` / `sftp.rs` / `forward.rs` / `xssh-ffi/src/lib.rs`)。共确认 12 条(渲染层 8 + Rust 4;P2 2 / P3 10),全部修复。

## 改动

### 桌面渲染层(`src/renderer/src`)
- **并排主机选择器不被全局快捷键 / 焦点守卫当成模态**(P2,`lib/modals.ts`):`.picker-overlay` 漏在 `MODAL_ROOTS` 外 —— 选择器开着时 `Mod+K` 在它下面开命令面板、`Mod+W` 关标签、关闭会话横幅会抢焦点。加进 `MODAL_ROOTS`。
- **传输面板遮罩不计入 Windows 标题栏变暗**(P3,`composables/captionDim.ts`):`.tpanel-backdrop` 加进 `SCRIM_ROOTS`(不进 `MODAL_ROOTS`,面板本来就不锁焦点)。
- **命令面板打开时再按面板快捷键关不掉**(P2,`App.vue`):`inEditable` 早退在面板快捷键例外之前 —— 面板搜索框有焦点,快捷键永远到不了。把「面板是唯一模态 + 匹配 palette/palette2 → `togglePalette(false)`」挪到 `inEditable` 之前。
- **`reorderGroup` 写盘失败不回滚 / 无提示**(P3,`stores/sessions.ts`):检查 `ok === false` 与拒绝,回滚 `groupOrder` 并 toast(保持 `settings.set(` 同行,`settingsKeys` 白名单扫描靠它)。
- **`setTransferQueue` 写盘失败不回滚**(P3,`stores/sessions.ts`):照 `setDownloadQueue` 加 try/catch + `ok` 检查 + 回滚 + toast。
- **`splitWithHost` 把 `host_key_changed` 当失败并抢回焦点**(P3,`stores/sessions.ts`):`waitingForTrust` 同时认 `host_key_unknown` / `host_key_changed`。
- **同步失败通知显示原始 `sync-items-failed:N`**(P3,`lib/transferFormat.ts`):补该 code 的本地化映射;删掉未使用的 `xferErr`。
- **数字跳转 / 侧栏快捷键不拒绝另一平台的修饰键**(P3,`App.vue`):macOS 上 `Ctrl+⌘+1`、Windows 上 `Ctrl+Win+B` 也触发了快捷键(本该留给 shell);加 `!wrongMod`。

### Rust 核心(`mobile/core/xssh-core/src`)
- **失败的 `open_channel` 把死通道的残留消息留给下一条 shell**(P3,`ssh.rs`):`request_pty` / `request_shell` 失败或超时恢复 `events` 前没排空共享接收端 —— 下一条 shell 可能立刻读到 `Close` / `ExitStatus` 或垃圾数据。恢复前排空(`try_recv` 清空;真断线由 `poll_msg` 的通道关闭分支兜底)。
- **转发连接(SOCKS / 本地 `-L`)的 `channel_open_direct_tcpip` 没有超时**(P3,`ssh.rs` `pipe_direct` / `pipe_socks`):连接悄悄死掉时挂到保活放弃(30-45 秒);包 `STEP_TIMEOUT`,SOCKS 超时回 0x05。
- **SFTP 文件句柄不显式关闭,泄漏 russh-sftp 的句柄计数**(P3,`sftp.rs`):`File::drop` 只 `close_nowait` 不扣 `handles` —— 服务端声明 `max_open_handles` 时,下载到上限后每次 open 都失败。下载(成功 / 取消 / 出错)末尾 `file.shutdown().await`;上传错误路径在删 marker 前也 `lease.shutdown()`(Windows OpenSSH 不能删打开中的文件)。
- **`screen_lines()` 把行尾真实的 NBSP / 全角空格也裁掉**(P3,`terminal.rs`):`trim_end()` 改成 `trim_end_matches(' ')`(和 `screen_runs` 一致);加 1 项测试。

## 验证

- 桌面:`vue-tsc`(web)通过;完整 vitest **129 文件 1175 通过 | 2 skip**;`git diff --check` 干净。
- Rust:`cargo test --workspace` 78 通过(live_ssh 7 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 干净。
- 未改 iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52606293132`(`095489a`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 复核结果(只读复核代理审 M3.272 diff)

- 渲染层改动无缺陷;Rust 挑出 1 条并已修:超时取消 `channel_open_direct_tcpip` 后 russh 仍把半开通道留在表里(确认晚到时没人读,通道直到会话结束才释放)—— 改为在后台任务里继续等打开结果,没人等就 `channel.close()` 掉;`pipe_direct` / `pipe_socks` 共用 `open_direct_tcpip` 助手。
- 复跑:`cargo test --workspace` 78 通过;`cargo clippy --workspace --all-targets -- -D warnings` 干净。
- `main` CI `52609356262`(`0d04a73`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.271(2026-12-30,全面审查项目:桌面 ssh.ts 二轮 + iOS UI 层三审 + 修复 14 条)

## 审查方式

- 2 个只读审查代理:1) 桌面 `src/main/ssh.ts` 的传输 / 转发 / exec / SFTP 子系统二轮审(上传下载同步、端口转发 SOCKS5、X11 钩子、复用主连接、取消清理);2) iOS UI 层三审(`TerminalScreen` / `XSSHApp` / `HostsView` / `KeyCapture` / `ForwardsSheet` / `ForwardForm` / `FoldState` / `HostKeyCard` / `Backend`)。共确认 15 条(桌面 7 + iOS 8;P2 5 / P3 10),14 条修复,1 条经核实不改(见下)。

## 改动

### 桌面(`src/main/ssh.ts`)
- **复用主连接时 `client.shell` 同步抛错泄漏主连接引用与会话项**(P2,`openReuseShell` / 新连接 `openShell`):主连接已不可写("Not connected")时 `client.shell()` 同步抛,`connect()` 已做过 `m.refs++` / `sessions.set(id)` → 永不释放、Promise 直接拒绝而不是 `ConnectResult` 错误。两处 `client.shell` 包 try/catch:复用路径 `releaseMaster` + `sessions.delete` + `status:error` + settle;新连接路径 `client.end()` + `status:error` + settle。
- **中断的下载在会话释放 / 超 500 条淘汰后留下孤儿临时文件**(P3,`releaseSessionResources` / 下载末尾淘汰):从 `partialDownloads` 删掉的条目顺手 `unlink` 它的 `.xssh-part-*`(已经无法续传,不删永远留在用户目录里)。
- **下行同步完成时审计 / 终态进度仍写成 `up`**(P3,`syncJob`,M3.265 修复不完整):终态和初始进度事件用 `syncDir = mode === 'down' ? 'down' : 'up'`。
- **`pauseTransfer` / `setTransferRate` 对未知 / 已结束 job 泄漏映射项**(P3):加 `if (!this.jobSession.has(id)) return`(与 `cancelTransfer` 一致)。
- **远端转发管道对端突然关闭时另一侧 socket 不关**(P3,`openRemoteForward` handler):补 `inSock.on('close', () => dest.destroy())` / `dest.on('close', () => inSock.destroy())`。
- **转发 / SOCKS 失败路径留下半开 socket**(P3):失败应答 `socket.end()` 改成 `socket.end(() => socket.destroy())`;`handleSocks` 与本地转发 accept 加 `socket.on('error', () => socket.destroy())`(避免未处理 error 事件)。
- 未改(记录):`openRemoteForward` 迟到成功回调在「已有更新的 pending 尝试」时清理旧监听 —— 服务器对同一端口的 forwardIn 请求按序处理,旧请求成功意味着新请求必然失败,现有清理是合理的;不改。

### iOS(`mobile/ios/XSSH`)
- **生成 / 粘贴失败 / 导入失败不取消在跑的密钥解析**(P2,`HostsView.swift`):250ms 防抖 + 后台 `inspectKey` 的旧任务晚到会覆盖刚生成的新密钥 `keyInfo` / `keyProblem`(显示旧指纹 / 「需要口令」、保存被禁)。`generate()`、`pasteKey()` 空剪贴板、`importKey` 失败分支都 `keyInspect?.cancel()`。
- **改口令后的防抖窗口里「保存」还按旧口令的结论放行**(P2,`HostsView.swift`):`onChange(passphrase)` 改为 `refreshKeyInfo(clear: true)` 同步作废旧 `keyInfo` / `keyProblem`。
- **打开主机编辑页时同步解析私钥(含 PBKDF2)卡主线程**(P3,`HostsView.swift` `HostEditor.init`):`keyInfo` 初值改 nil,`.task` 里 `refreshKeyInfo(debounce: false)` 后台解析。
- **删除主机写盘失败静默无事发生**(P3,`HostsView.swift`):`store.delete` 返回 false 时弹「Couldn't Delete」提示。
- **转发面板关掉后迟到回调仍能写错误 / 对端断开后回调仍落地**(P3,`ForwardsSheet.swift` / `TerminalModel.swift`):`onAppear` 也 `clearForwardError()`;`state.didSet` 离开 `.connected` 时 `connEpoch += 1`。
- **竖折缝只压到 rect 一部分时不避让**(P3,`FoldState.swift` `usableRect`):接缝与 rect 相交就按左右两块取宽的一边。
- **长按选区的 0.4 秒定时器不随页面消失取消**(P3,`TerminalScreen.swift`):`.onDisappear` 取消 `pressTask` 并复位选区状态。
- **Ctrl+退格在软键盘路径发 DEL 而不是 ^H**(P3,`TerminalModel.swift` `control`):补 `0x7F → 0x08`(和 Android / xterm 一致;`send` 本来就会用掉粘滞 Ctrl、`emit` 会加 Alt 前缀)。

## 验证

- 桌面:`tsc`(node)通过;完整 vitest **129 文件 1174 通过 | 2 skip**;`git diff --check` 干净。
- iOS 无 xcframework:`swiftc -parse` 六个改动文件通过;逐行核对。
- 未改 Rust;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52598946527`(`9b00227`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 复核结果(只读复核代理审 M3.271 diff)

- iOS 改动无缺陷;桌面 `ssh.ts` 挑出 3 条并已修:
  1. 远端转发新加的 `close` 处理器会在正常关闭时把对端还有缓冲数据的一侧直接 `destroy()`(截断)—— 改成只在对方还没 `writableEnded` 时强制销毁。
  2. 会话释放时清理 `partialDownloads` 漏掉「正在流式下载」的那条(它的表项是在 catch 里才写的,释放时还不存在)—— catch 里若 `!sessions.has(sessionId)` 直接删暂存文件、不入表;加 1 项测试(B8b),B8 测试补上活会话。
  3. 500 条淘汰可能删掉「正在续传」的下载的暂存文件(续传开始时条目仍在表里,写完才删)—— 下载开始即把旧条目从表里取出(失败再写回),表里只留真正中断的。
- 复跑:`tsc`(node)通过;vitest **1175 通过 | 2 skip**(新增 1 项);`git diff --check` 干净。
- `main` CI `52601921264`(`36a27ee`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.270(2026-12-30,全面审查项目:桌面渲染层二轮 + Android 终端视图/输入层审查 + 修复 18 条)

## 审查方式

- 2 个只读审查代理:1) 桌面渲染层大组件二轮审(`SftpDrawer` / `SettingsDialog` / `HostEditor` / `HostRail` / `CommandPalette` / `TabBar` / `PaneNode` / `ForwardsPage` / `HistorySearch` / `TextEditor` / `TransferPanel` / `ForwardDialog` / `SessionReplayDialog` / `SplitHostPicker` / `StartScreen`);2) Android `TerminalScreen` 的 `TerminalView` / 按键 / IME / 画布部分(614-2787 行)+ `HardwareKeys.kt` + `Session.kt`。共确认 18 条(渲染层 10 + Android 8;P1 1 / P2 8 / P3 9),全部按根因修复。

## 改动

### 桌面渲染层(`src/renderer/src/components`)
- **多选删除途中换目录 / 换面板会删错目录里的同名文件**(P1,`SftpDrawer.vue` `delSelected` / `localDelSelected`):循环每次 `await` 后才读 `path.value` / `localPath.value` / `props.sessionId`,途中导航就把剩下的名字套到新目录上。现在循环前快照目录 / 会话;删完只在还停在原目录时刷新。
- **从「安全」页直接打开设置时安全状态不加载**(P2,`SettingsDialog.vue`):对话框只在打开时挂载,`watch(settingsOpen && tab==='security')` 没有 `immediate`,初始即 true 永远不触发 —— 审计日志空、坏保险库检测不到、Hello 状态不加载。加 `{ immediate: true }`。
- **标签页内联重命名输入框拿不到焦点并抛错**(P2,`TabBar.vue`):`v-for` 里的字符串 ref 是数组,`editEl.value?.focus()` 在 `nextTick` 里抛 TypeError,输入框既不聚焦也不全选。按数组解包后再 focus/select。
- **保存中关掉编辑器 / 换文件,迟到的写结果污染新文件**(P2,`TextEditor.vue`):`save()` 没有序号守卫 —— 关掉后打开文件 B,文件 A 的迟到成功把 `original` 设成 A 的内容(B 被标成脏 / 干净错乱),错误提示也串到 B。加 `loadSeq` 比对(`open`/`path` 变化都重载并复位 `saving`),过期的结果直接丢。
- **Tab 到某一行后回车执行的是高亮那行而不是聚焦那行**(P2,`CommandPalette.vue`):容器上的 `onKey` 拦截回车并 `preventDefault()`,激活 `items[selected]`。给行按钮加 `@focus` 把 `selected` 同步到聚焦行(方向键移动高亮后回车仍按高亮走)。
- **保存中关掉主机编辑再打开另一台,旧保存完成会把新编辑器关掉**(P2,`HostEditor.vue`):加 `openSeq`(开 / 关都递增,打开时复位 `saving`),保存完成 / 出错只在序号未变时改状态、`emit('close')`。
- **预览读图跨会话串图**(P3,`SftpDrawer.vue`):`previewSeq` 不随会话变化递增,旧会话的图会填进新面板的预览。会话变化 / 面板关闭时 `closePreview()`。
- **自动备份开关 / 间隔忽略写设置失败**(P3,`SettingsDialog.vue` `toggleAutoBackup` / `onBackupHours`):`saveSetting` 返回 false 时界面仍显示新值并继续重排定时器。失败时回滚开关 / 输入框并跳过重排。
- **转发页表单连按两次回车并发添加**(P3,`ForwardsPage.vue` `add`):入口没有 `busy` 守卫(输入框回车不受禁用按钮限制),会并发 `addForwardTo` / `saveHost`。入口加 `if (busy.value) return`。
- **历史搜索加载无序号 / 关闭守卫**(P3,`HistorySearch.vue`):快速关开或首次失败晚到时旧结果 / 旧错误覆盖新列表。加 `loadSeq`,关闭时递增,过期结果丢弃。

### Android(`mobile/android/app/src/main/kotlin/dev/xssh/android`)
- **IME 提交的 CRLF 会多送一个回车**(P2,`Session.kt` `sendText`):`out.replace("\n", "\r")` 把 `"ls\r\n"` 变成 `"ls\r\r"`;改为先 `\r\n → \r` 再 `\n → \r`。
- **没插实体键盘时关掉菜单 / 浮层后软键盘没了**(P2,`TerminalScreen.kt` `restoreFocus`):`focusInput()` 在 `!hardKeyboard` 时直接返回,菜单拿走的焦点回不到隐藏输入框。现在无实体键盘时 `requestFocus()` + `keyboard?.show()`。
- **换会话时 `TerminalView` 状态沿用旧会话**(P3,潜伏,`TerminalScreen.kt`):`grid` / `cellPx` / 主题 effect 不随 `live` 变,换会话后新会话仍按旧尺寸排。`TerminalView` 调用外包 `key(session)`。
- **语音输入的前导逗号标记漏到下一轮输入**(P3,`TerminalScreen.kt` `HiddenImeField`):`voiceComma` 提交后不清,下一轮无组字阶段的提交(粘贴 `,foo`)前导逗号被吃掉。记下本轮语音原文 `voiceRaw`,只对同一段文字的陈旧重发 / 续写去逗号;新组字或非延续的新提交清标记。
- **IME 提交的 Ctrl 映射不全**(P3,`Session.kt` `sendText`):只认 a-z 和 `[` `@`,Ctrl+`/` 等发原字符。改为共用 `KeyEncoder.control`(公开)。
- **软键盘退格绕过粘滞修饰键 / 选区**(P3,`TerminalScreen.kt` `HiddenImeField` `onBackspace`):直接发 `0x7F`,Ctrl / Alt 粘着到下一个键、选区不清、Ctrl+退格不发 `^H`。按实体键盘同样规则处理(用掉粘滞键、清选区、Alt 加 ESC 前缀)。
- **外接键盘 AltGr 布局字符被当 Ctrl/Alt 组合**(P3,`HardwareKeys.kt` `printable`):带修饰键取出的字符与不带不同(`@`、`€`…)时按布局字符原样发,不再进 Ctrl 映射 / ESC 前缀。
- **捏合调字号后 400ms 内离开页面字号不落盘**(P3,`TerminalScreen.kt`):`LaunchedEffect` 防抖被取消。加 `DisposableEffect` 在销毁时补写未落盘的字号。

## 验证

- 桌面:`vue-tsc`(web)通过;完整 vitest **129 文件 1174 通过 | 2 skip**;`electron-vite build` 通过;`git diff --check` 干净。
- Android 本机无法编译(无 Android SDK / gradle):逐行核对 + 只读审查代理静态审。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52590101808`(`db76cbe`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

## 复核结果(只读复核代理审 M3.270 diff)

- 挑出 3 条并已修:
  1. `SettingsDialog` 的 `{ immediate: true }` watch 在 `setup()` 里就调用 `loadConnLog` / `loadSecretsStatus`,而它们用的 `const connLog` / `secretsBad` 声明在后面 —— TDZ `ReferenceError`,安全页打开时仍加载不到。改为在 `onMounted` 里按当前页补一次加载(watch 去掉 immediate)。
  2. `HardwareKeys.printable` 的 AltGr 分支 `Character.toChars(fullCode)` 没排除 `COMBINING_ACCENT`(死键是负值会抛异常)—— 补 `fullCode > 0 && fullCode and COMBINING_ACCENT == 0`。
  3. `DisposableEffect` 补写字号与 `key(session)` 重建竞争:新块在旧块 `onDispose` 之前读到旧字号,400ms 后又把旧值写回去 —— 记 `initialFontSize`,没改过就不写盘。
- 复跑:`vue-tsc` 通过;vitest 1174 通过 | 2 skip;`git diff --check` 干净。
- `main` CI `52593561672`(`de804b5`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.269(2026-12-30,全面审查项目:桌面 preload / shared 模块审查 + M3.268 diff 复核 + 修复 10 条)

## 审查方式

- 2 个只读审查代理:1) `src/preload/index.ts` 与 `src/shared/*` 未深审模块(`backup` / `compare` / `dim` / `fsUtils` / `hostOs` / `hostTiming` / `ipc` / `launchTarget` / `publicKey` / `settingsKeys` / `sshConfigExport` / `uploadPlan` / `zoom` / `types`);2) 复核 M3.268 提交(`753a8fd..1ee031e`)的 diff。共确认 9 条(共享模块 8 + 复核 1),另复核提到 1 条既有问题(导入覆盖不可读保险库前不留副本),一并修复。

## 改动

### 共享模块(`src/shared`)/ preload
- **导出 ssh config 时反斜杠不转义,整份配置可能被 ssh 拒绝**(P1/P2,`sshConfigExport.ts` `quoteConfigValue`):OpenSSH 在双引号内把 `\` 当转义 —— `User "a\"` 报 `invalid quotes` 整份配置作废,`"\\server\share"` 被解析成 `\server\share`(单反斜杠被吃掉)。实测 `ssh -G -F` 复现;现在先 `\\` 再 `\"`;更新测试期望。
- **主机别名里的引号 / 反斜杠直接写进 `Host` 行**(P1/P2,`sshConfigExport.ts` `aliasBase`):`Host web'` / `Host web"` 报 `invalid quotes` 整份配置作废,`Host "web"` 被 ssh 归一成 `web` 与真 `web` 撞名。`aliasBase` 把 `"'\\` 也换成 `-`;加测试。
- **`.tar` 用 `tar xzf` 解压失败**(P2,`fsUtils.ts` `buildExtractCommand`):上传解压对话框允许选 `.tar`,原来一律 `tar xzf`(报 not in gzip format);现在只有 `.tar.gz` / `.tgz` / `.gz` 用 `xzf`,其余 `xf`;加测试。
- **发布公钥时 `authorized_keys` 末尾没换行会把两把钥匙粘成一行**(P2,`publicKey.ts` `publishKeyCommand`):追加前先检查文件非空且最后一个字节不是换行,是则补 `\n`。
- **`x-ssh://` URL 的用户名没解码**(P2,`launchTarget.ts` `targetFromUrl`):WHATWG URL 的 `username` 仍是百分号编码(`john%20doe`),连接会用编码后的字面用户名;改 `decodeURIComponent`(非法转义抛错被 catch → null);加测试。
- **`snapLevel` 双重取整把 124.6% 吸到 130%**(P3,`zoom.ts`):先 `levelToPercent` 取整到 125 再 `snapPercent` → 130;改为直接从 `levelToFactor(level) * 100` 取整;加测试。
- **`validatePublicKey` 接受非 4 倍数的 base64**(P3,`publicKey.ts`):`ssh-ed25519 A` 能通过;补 `length % 4 === 0`;加测试。
- **preload 仍暴露已作废的 `connLog.push`**(P3,`preload/index.ts` / `shared/ipc.ts` / `main/index.ts`):主进程 B12 起一律拒绝渲染层写审计日志(`{ok:false}`),渲染层也不调用;删掉 preload 方法、IPC 通道 / handler 与 `connLogIpc.ts`(+ 它的测试)。
- **`importJson` 覆盖不可读保险库前不留副本**(复核提到,`store.ts`):和 `resetSecrets` 一致,`secretsLoadFailed` 时先拷一份 `secrets.bin.unreadable-<时间>` 再覆盖;加测试。

### Android(复核 M3.268 引入的回归)
- **Duo 内屏抽屉点分组标题折叠不了**(`HomeScreen.kt` / `Duo.kt`):`HostListPane` 的 `collapsed` 提到上层后,第三个调用点(Duo)没传,落到默认空实现。`Duo.kt` 自己持有 `collapsed` 并传入;`HostListPane` 的 `collapsed` / `onCollapsedChange` 去掉默认值,漏传会编译报错。

## 验证

- 桌面:`tsc`(node)+`vue-tsc`(web)通过;完整 vitest **129 文件 1174 通过 | 2 skip**(新增 6 项、删 connLogIpc 1 项);`lint:i18n` / `lint:i18n-main` / `check:contrast` / `check-esm-imports` 通过;`electron-vite build` 通过。
- `ssh -G -F` 实测确认引号 / 反斜杠行为。
- Android 无法本机编译:逐行核对 + diff 复核代理确认其余 M3.268 改动无缺陷。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52581709351`(`a390b98`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.268(2026-12-30,全面审查项目:桌面主进程剩余模块 + Android Compose UI 层审查 + 修复 17 条)

## 审查方式

- 2 个只读审查代理:桌面主进程此前未深审的模块(`x11` / `x11Server` / `updater` / `localAccess` / `reachability` / `windowPlacement` / `userVerify*` / `ipcGuard` / `connLogIpc` / `imeTrace` / `macLights` / `sessionHistory` / `friendlyError` / `localRename` / `keyAuth` / `durableFile` / `knownHostsImport` / `testHostKey` / `sshConfigParse` / `sshConfigInclude` / `keyManager` / `store` / `settings` / `knownHosts` / `lock`)与 Android Compose UI 层(`Components` / `HomeScreen` / `Files` / `TerminalScrollBar` / `HardwareKeys` / `FontPicker` / `Form` / `UpdateSettings` / `Motion` / `Theme` / `Icons` / `Adaptive` / `DualPanes` / `DualTerminal` / `SessionService` / `ConnectGate` / `JumpField` / `GroupField` / `HostGroups` / `TerminalSchemes` / `Secrets` UI / `SecretUnlock` / `Reconnect`)。共确认 17 条(桌面 10 + Android 7;P2 3 / P3 14),逐条对照源码核实后按根因修复。

## 改动

### 桌面主进程(`src/main`)
- **设置写盘失败后内存留着没落盘的值**(P2,`settings.ts` `write`):先改 `this.data[key]` 再 `writeDurable`,写失败不回滚 —— `get()` 返回未持久化的值(如 `winHelloKeyGate: false` 写失败后本次会话里 Windows Hello 门禁被静默关掉)。现在写失败把旧值放回(原本没有这个键就删掉);加 1 项测试。
- **`save()` 在无系统加密时报错却把密码留在内存**(P3,`store.ts`):`persist()` 跳过保险库、`secrets-unavailable` 抛出时 `this.secrets` 没回滚,`list()` 显示「已存密码」重启却没了;现在抛错前恢复 `secrets` / `secretsLoadFailed`(主机编辑保留 —— hosts.json 已写)。
- **`importJson` 保险库写失败把内存主机表回滚成旧列表**(P3,`store.ts`):`persist()` 先写 hosts.json 再写保险库,保险库失败时 hosts.json 已是导入后的列表;原来无条件回滚内存,下一次保存会把导入静默写回旧列表。现在只在 `hostsUnwritten` 时回滚主机表,保险库照旧回滚;加 1 项测试。
- **`setOs` / `touch` 在保险库失败时回滚内存**(P3,`store.ts`):同样只在 `hostsUnwritten` 时回滚,磁盘上已写入的 OS / 最近使用时间不再被下一次保存写旧;加 1 项测试(`setOs`)。
- **Windows Hello 探针被策略拦住也被缓存成「不可用」**(P3,`userVerify.ts` `availability`):PowerShell 跑起来但没有 `AVAIL:` 行或 `AVAIL:Error:` 时 `parseAvailabilityOutput` 返回 `failed`,原来仍置 `conclusive = true` 缓存 60 秒 —— 期间 `ensureForKeyUse` 直接放行跳过 Hello。现在只有拿到明确回答才缓存;加 1 项测试。
- **不可信帧的 `userVerifySetEnabled` 返回真实状态并触发 PowerShell**(P3,`userVerifyIpc.ts`):与 `userVerifyStatus` 一致返回净化后的固定对象。
- **生成密钥时公钥写 / 读失败留下孤立私钥**(P3,`keyManager.ts` `generate`):`writeFile(priv)` 之后的写 / 读包 try/catch,失败删掉半成品密钥对。
- **`Port 22.5` / `Port 1e3` 被当成合法端口**(P3,`sshConfigParse.ts`):`Number()` 接受小数 / 指数形式,OpenSSH 只认十进制整数并回落 22;现在先验 `/^\d+$/`;加 1 项测试。
- **`DISPLAY=[::1]:1` 解析失败回落成 `127.0.0.1:6000`**(P3,`x11.ts` `localX11Target`):正则支持方括号 IPv6 主机;加 1 项测试。
- **并发启动不同 display 的本地 X server 互相顶掉**(P3,`x11Server.ts` `ensureLocalXServer`):`warming` 原来不按目标区分,第二个 display 拿到第一个的 Promise(报 `ready` 但端口没起)。现在按 `host:port:display` 键控,同目标才共享。

### Android(`mobile/android/app/src/main/kotlin/dev/xssh/android`)
- **列表未加载完时上传直接覆盖同名文件**(P2,`Files.kt` `startUpload` / `pickFolder`):`entries == null`(刚进目录 / 列失败)时按空列表算冲突数为 0,不弹替换确认。现在先补列一次 `files.list(dir)`;补列也失败就按冲突处理(让用户确认)。
- **两栏主机页 ↑↓ 键不按屏幕显示顺序走**(P2,`HomeScreen.kt`):原来在 `filtered` 上走,而列表显示的是分组排序 + 折叠后的行 —— 会跳序,还能落在折叠组里看不见的主机上。把折叠集合 `collapsed` 提到页面持有并传给 `HostListPane`,↑↓ 按 `buildHostEntries` 的实际行序走。
- **失败页「重试」在本地快速同文案失败后失效**(P2,`ConnectGate.kt` / `TerminalScreen.kt`):`acted` 以 `failure` 字符串为 key,解锁失败 / 缺密码这类同步失败在同一帧里从 null 又变回同一句话,key 没变 → 一次性守卫不复位,重试按钮 / 回车从此没反应。重试前先 `error = null`(触发一次重组),确保守卫复位。
- **手机文件列表键盘定位 / 回退偏移一两行**(P3,`Files.kt`):手机 `LazyColumn` 前面垫了「标题」和「上一级」两项,`scrollIntoView` 与 `load()` 的 `scrollToItem` 用 entries 下标直接滚 —— 加上 `lead` 偏移。
- **单栏 Ctrl+A 全选后看不见选区**(P3,`Files.kt`):只设 `marked` 不设 `selectMode`,单栏行上没有勾选标记、点一下又是打开文件;现在同时 `selectMode = list.isNotEmpty()`。
- **会话行相对时间不随新输出更新**(P3,`HomeScreen.kt`):`remember(tick)` 改为 `remember(tick, session.lastOutputAt)`。
- **读屏「删除」自定义操作第二下没有确认提示**(P3,`HomeScreen.kt`):`confirming` 时把操作标签换成「确认删除」(读屏用户看不到滑出的确认块)。

## 验证

- 桌面:`tsc`(node)+`vue-tsc`(web)通过;完整 vitest **1169 通过 | 2 skip**(新增 6 项);`lint:i18n` / `lint:i18n-main` / `lint:i18n-mobile` / `check:contrast` / `check-esm-imports` 通过;`electron-vite build` 通过。
- Android 本机无法编译(无 Android SDK / gradle):逐行核对 + 只读审查代理静态审。
- 未改 Rust / iOS;未发版、未改 Release;`v0.8.19` 仍为 Latest。
- `main` CI `52574836084`(`1ee031e`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.267(2026-12-29,全面审查项目:Android Kotlin / iOS Swift 二轮审查 + 修复 14 条)

## 审查方式

- 2 个只读审查代理:Android Kotlin 核心逻辑二轮审(`Session` / `Sessions` / `HostStore` / `Secrets` / `RemoteFiles` / `Forwards` / `Snapshots` / `Snippets` / `Updater` / `MainActivity` / `HostEditorScreen` / `Files` / `TerminalScreen` 等)与 iOS Swift 全量二轮审。共确认 18 条(Android 9 + iOS 9;P2 6 / P3 12),14 条修复(含 M3.263 记下的平板 / Duo 文件页断线自动重拨那条),5 条记录为已知问题 / 未改;另派只读复核代理审本轮 diff。

## 改动

### Android(`mobile/android/app/src/main/kotlin/dev/xssh/android`)
- **文件页断线退回终端立刻自动重拨**(Tablet / Duo,`Tablet.kt` / `Duo.kt` / `TerminalScreen.kt`):M3.263 只修了手机端;平板 / Duo 现在同样记下每台主机最后一份活着的会话(`lastSessions` / `deadFor`),文件页会话消失时把已断会话作为 `initialSession` 交给 `TerminalScreen` 摆「已断开 · 重新连接」;明确点主机(`connect` / `onSwitchHost`)或会话恢复时清掉标记。`TerminalScreen` 把已断会话的 Duo 状态报成 `None` 而不是 `Live`。
- **一次失败的状态操作 / 点重试会把在途传输的 SFTP 通道关掉**(P2,`RemoteFiles.kt`):`withSftp` 原来对任何错误都丢句柄并 `release(s)`(shutdown + destroy),正在用同一个 `Sftp` 对象的上传 / 下载批次跟着失败。现在按句柄记在途调用数(`inFlight`),`releaseWhenIdle` 等最后一个调用退出再 shutdown;`reset()` 同样走它。
- **编辑主机的连接参数后旧会话仍被复用**(P2,`Sessions.kt`):`TerminalSession` 记下建会话时的连接目标(`connectKey`:地址 / 端口 / 用户名 / 认证方式 / 密钥路径 / 跳板机目标);`SessionRegistry.open` 只在 `connectKey` 一致时复用活会话,改过端点就摘掉旧会话(`shutdown`)并按新配置重连。
- **网络恢复信号在没订阅时丢失**(P3,`Sessions.kt`):无 replay 的 `MutableSharedFlow.tryEmit` 没人等就丢,卡在阻塞拨号 / 刚失败还没开始等的会话要睡满退避;改为 `AtomicLong` 计数,`awaitRetry` 每 200ms 查一次。
- **写盘失败后一次性守卫永久锁死**(P3,`HostInfo.kt` / `HostEditorScreen.kt`):`actOnce` / `deleteOnce` 置位后不复位,保存失败留在页面时删除 / 连接按钮永远点不动;`LaunchedEffect` 1.5 秒后放开。
- **快照坏数据被静默覆盖 / 写失败无感**(P3,`Snapshots.kt`):`SnapshotStore` 补 `loadFailed` / `hasProtectedDiskData` / 坏数据留 `list.corrupt`;`save` 改 `commit()` 返回 Boolean,空表且磁盘有受保护数据时拒绝覆盖;`prepend` / `delete` 写失败时返回原列表。
- 未改(记录):`persist()` / `HostStore.save/load` 在主线程做 Keystore 加解密与 `commit()`(每次连接都触发,主机多 / 私钥大时有卡顿 / ANR 风险,改法要把整条保存链路挪到 IO);信任主机密钥时忽略 `persist` 失败(磁盘满时信任只在内存生效,下次再问;要改得让 `onTrust*` 返回成功与否);打开 / 分享第二个文件会删掉上一批缓存目录(可能是「一次一批」的有意策略);`ForwardSheet` 在主线程调阻塞 FFI(当前入口全被注释,潜伏)。

### iOS(`mobile/ios/XSSH`)
- **长按连发 Task 不随键盘面板消失而取消**(P2,`KeyCapture.swift`):面板被移除(连接断开 / 收起 / 布局切换)时 SwiftUI 不调 `onEnded`,连发循环永远跑(12.5Hz 继续发键、强引用 model / Backend 泄漏);`.onDisappear` 里取消并复位。
- **口令每敲一键都在主线程解密私钥**(P2,`HostsView.swift`):`refreshKeyInfo` 同步调 `inspectKey`(含 PBKDF2);改为 250ms 防抖 + `Task.detached` 执行 + 取消令牌(`KeyInspectOutcome` 枚举带回结果)。
- **`measured` 丢掉只有单元格像素变化的更新**(P3,`TerminalModel.swift`):网格不变、cellPixels 变了时直接 return —— 问像素尺寸的程序(CSI 14t / 16t)拿不到新值;抽出 `scheduleResize()`,仅 cellPixels 变化且已连接时也补发。
- **备用屏滚动条估算与实际滚动脱节**(P3,`TerminalModel.swift`):一次拖动超过 `maxEvents` 时只发 `count` 个事件却按原始 `lines` 记位置;改为按实际发出的事件数记账(`trackAltScroll`)。
- **Ctrl 粘住**(P3,`TerminalModel.swift`):多字符 `send`(听写 / 输入法提交)不清 `ctrlArmed`,下一次单字被莫名转成控制码;现在总是清掉,仅单标量时映射控制码。
- **转发回调不认连接代际**(P3,`TerminalModel.swift`):`addForward` / `removeForward` / `refreshForwards` 的迟到回调可能落到重连后的新会话上;加 `connEpoch`(`connect` / `disconnect` 递增,回调比对),离开 `.connected` 时清 `forwardError` / `forwardBusy`。
- **主机校验缺口**(P3,`Host.swift`):`isValid` 拒绝地址里的空白与「单冒号 + 非数字后缀」(`host:ssh`);`normalized()` 对从 `user@host` 拆出的用户名做 trim。
- **地址里的端口覆盖手填端口**(P3,`HostsView.swift` `applyTarget`):粘 `host:2222` 后把 Port 改成 2200 再保存,原来会被地址里的 2222 覆盖;现在手改过端口(与建会话时的端口不同)时以手填为准。
- 未改(记录):`HostStore.delete` / `restoreKeychain` 不检查 Keychain 删除 / 回写失败(钥匙串被锁时可能留下孤儿条目或回滚丢凭据;删除弹窗本身已检查 `store.delete` 返回值)。

## 验证

- Android 本机无法编译(无 Android SDK / gradle;CI 也不构建 Android UI):逐行核对 + 只读复核代理审 diff。
- iOS 无 xcframework 不能整包编译:`swiftc -parse` 四个改动文件通过。
- 未改桌面 / Rust;未发版、未改 Release;`v0.8.19` 仍为 Latest。

## 复核结果(只读复核代理审本轮 diff)

- 代理只审完 Android 部分,挑出 4 条并已修:
  1. 平板 / Duo 断线那一帧 `deadFor` 还没被 `LaunchedEffect` 填上,`TerminalScreen` 已拿 null 启动自动连接 —— 组合期直接从 `lastSessions` 取(文件页标记还在时)作 `initialSession`。
  2. `RemoteFiles` 在途计数原来在拿到句柄之后才加,中间并发 `reset()` 会看到 0 并 shutdown —— 计数挪进 `openSftpOutsideLock` 发布句柄的同一把锁里(两条分支都计)。
  3. `awaitRetry` 的起点在拨号之后采样,拨号期间网络恢复的信号已计入、下一次等待仍睡满 —— 拨号前记 `networkEpochNow()`,作为 `since` 传给 `awaitRetry`。
  4. 并发 `open()` 的最终登记块复用活会话时没比 `connectKey` —— 补上。
  - 另 1 条「最后一张快照删不掉」经核对为误报:合法 JSON 列表的 `hasProtectedDiskData()` 为 false(只有解析失败才拦),删最后一张可正常写盘。
- iOS 改动另派代理复审,挑出 2 条并已修:
  1. `HostsView.applyTarget` 的 `typedChanged` 比的是 `portText` 与 `host.port`,但地址带端口时没同步 `host.port` —— 新主机(22)粘 `h1:2222` 后再粘 `h2:2200` 会被误判成「手改过端口」,端口留在 2222。现在地址供端口时同时更新 `host.port`。
  2. `measured` 只在 `.connected` 时补发「仅 cellPixels 变化」的重排;连接中(`.connecting`)换字号 / 换屏的 cellPixels 变化被丢且 `connectFinished` 只比 cols/rows。记 `connectedCell`,`connectFinished` 一并比对补发。
  - 另确认 uniffi 0.32.1 生成的 `KeyInfo` / `FfiError` 带 `Sendable` 扩展(跨 `Task.detached` 无碍)、`connEpoch` 在 `connect()`(含 `trust()`)与 `disconnect()` 都递增。
- 复跑:`swiftc -parse` 四个 Swift 文件通过;桌面 vitest 1163 passed | 2 skipped;Rust `cargo test --workspace` 77 passed(未改 Rust / 桌面)。
- `main` CI `52564872200`(`753a8fd`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.266(2026-12-29,全面审查项目:桌面终端 / IME 深审 + Rust 核心二轮审查 + 修复 13 条)

## 审查方式

- 2 个只读审查代理:一个深审桌面终端面(`TerminalView.vue`、`imeBridge.ts`、`imeSync.ts`、`webglAtlasPatch.ts`、`terminalBuffer.ts`、`terminalLinks.ts`、`osc52.ts`),一个二轮审 Rust 核心(`terminal.rs`、`ssh.rs`、`sftp.rs`、`forward.rs`、`xssh-ffi/lib.rs`)。共确认 16 条(终端 7 + Rust 9;P2 5 / P3 11),13 条修复,1 条(CRLF 归一化)经复核撤回,2 条(Rust FFI 两处结构性限制)记录为已知问题 / 契约说明;另派只读复核代理审本轮 diff。

## 改动

### 桌面终端(`TerminalView.vue`、`lib/terminalModes.ts`、`lib/imeBridge.ts`、`main/ssh.ts`、`preload`)
- **重挂载回放丢失终端模式**(P2):分屏 / 合屏会拆掉重建 `TerminalView`,新实例拿到的是 256 KiB 截断后的历史回放 —— 头部被裁掉后,`\x1b[?1049h`(备用屏)、`\x1b[?2004h`(bracketed paste)、`\x1b[?1h` 等模式序列不在回放里,tmux / vim 输入在分屏后失效。现在卸载前用 xterm 的 `term.modes` / 缓冲区类型生成模式前导(`lib/terminalModes.ts`,按会话存、取一次即删),经 `ssh.attach(sessionId, preamble)` 由主进程拼在回放前;`sendData` 的历史裁剪改在换行边界切(不再从行中 / 转义序列中 / 代理对中间开始回放)。鼠标上报编码(1006)不在 xterm `IModes` 里,未含。
- **`scanCwd` 丢掉末尾不完整 OSC 7**(P3):同一块里既有完整 OSC 7 又有下一个的半个前缀时,原来 `oscTail = ''` 把后者丢了;改为保留最后一个完整序列之后的部分。
- **bracketed paste 里的 CRLF**(P3,`imeBridge.ts` `bracketMultiline`):Windows IME 多行提交带 `\r\n` 原样进 bracketed paste —— 复核指出归一化会让镜像(按 textarea 的 UTF-16 单元 1:1 追踪)与线上字节差一个单元,后续改字会多删一个字符;该条本身依赖 shell 行为(推测),按复核意见**撤回**,保持 1:1。
- **搜索框在 IME 组字中就跑搜索**(P3):`@input` 直接 `runSearch`,拼音组字每步都全屏扫描并滚动视口;加 `compositionstart` / `compositionend` 守卫,提交后再搜。
- **搜索重开残留旧查询 / 0/0**(P3):`openSearch` 重开后不重跑查询;现在有查询时重跑一次。
- **`openLink` 未处理拒绝**(P3):`openExternal` 被拒时无提示 + 未处理拒绝;补 `.catch` 弹同一 toast。
- **WebGL 上下文丢失后不再观察回退画布**(P3):`canvasRo` 只在挂载时观察一次,上下文丢失后 xterm 换新 canvas 不再被观察;抽出 `observeCanvases()`,丢失回调里下一拍重观察。

### Rust 核心(`mobile/core/xssh-core`、`xssh-ffi`)
- **改名超时被当成"没搬走"并删掉恢复标记**(P2,`sftp.rs` `upload`):覆盖上传时 `rename(target → backup)` 超时(10s)但服务端可能仍在 35s 内执行 —— 原来删临时文件和 `.xssh-owner-<id>` 标记,原文件成了无标记的 `.xssh-old-<id>`,永远不被恢复。现在超时保留临时文件和标记并返回 `SshError::Timeout`;只有服务端明确拒绝(`Ok(Err)`)才清理。
- **悬空相对符号链接解析到根 / 吞掉 `read_link` 超时**(P2,`sftp.rs` `parent` / `upload`):`parent("link")` 原来返回 `/`,`join("/", "target")` 变成 `/target`;`read_link` 超时落到 `_ => path` 会直接覆盖链接本身。现在裸相对路径的上一级是 `.`;超时上抛(`Ok(Err)` 才回退原路径);加测试。
- **取消 / 出错后仍等租约刷新**(P2,`sftp.rs` `upload`):`refreshed`(`rewind` + `write_all` + `shutdown`,各 10s)原来无条件 await,取消后清理前还多等最多 30s;只在 `outcome` 为 `Ok` 时刷新。
- **`tick()` 的 `stop_sync` 绕过组合字符上限**(P3,`terminal.rs`):`CSI ?2026h` 缓冲最多 2 MiB 在 150ms 超时时一次性回放,不经过 `trim_cursor_cells`;补一次调用。
- **`open_channel` 失败留下旧的 `shell_channel` 登记**(P3,`ssh.rs`):`request_pty` / `request_shell` 失败或超时后,之前登记的通道 id 没恢复 —— 死通道迟到的数据 / 关闭会被当成下一个 shell 的;失败路径恢复原值。
- **中断的 `create_temp` 留下 0 字节标记永不清理**(P3,`sftp.rs`):`sweep_owned` 只认完整 `OWNER_MAGIC`;现在前缀(含空)也算自己的、超过 TTL 照样清;加测试。
- **隐藏宽字符在 `screen_lines()` 少一列**(P3,`terminal.rs`):conceal 的宽字符只补一个空格、占位单元被跳过;占位单元带 `HIDDEN` 时也补空格;加测试。
- **`TransferListener::progress` 重入契约**(P2,`xssh-ffi/lib.rs`):回调在运行时内部同步调用,同线程再进阻塞 FFI 会 panic;Kotlin 侧回调只写 StateFlow + 读原子布尔,不触发;补契约注释(不在这里调阻塞 FFI / 不抛异常)。
- 考虑未改:`Session::disconnect` 持 `Mutex<Ssh>` 跨网络等待(最长 ~9s),并发 `open_shell` / `forwards` 会被挡住;改法要把 FFI 层 `Mutex<Ssh>` 拆成共享访问,风险大,现有客户端都在工作线程调用,记入 `mobile/HANDOVER` 已知问题。

## 验证

- 桌面:`tsc`(node)+`vue-tsc`(web)通过;完整 vitest **130 文件 1163 通过 | 2 skip**(新增 4 项:`terminalModes`);`electron-vite build` 通过。
- Rust:`cargo test --workspace` 77 通过(live_ssh 7 ignored;新增断言在既有测试内);`cargo clippy --workspace --all-targets -- -D warnings` 干净。
- `main` CI `52523205765`(`135a99d`)、`52526521215`(`22d4bea`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

## 复核结果(只读复核代理审本轮 diff)

- 终端 / Rust 改动逐项核对:`sendData` 换行裁剪、`scanCwd` 尾保留、`openLink` / `observeCanvases`、Rust `parent` / `read_link` / 租约 / 改名超时 / `marker_is_ours`、`terminal.rs` 两处、`ssh.rs` 通道恢复均无回归。挑出 2 条并已处理:
  1. **备用屏前导把普通屏冲掉**:回放本身还含 `\x1b[?1049h` 时再在前面加一次,普通屏输出会画进备用屏并被回放自己的 `?1049h` 清掉,退出全屏后普通屏空白;现在回放里已含 alt 进入(`?1049h` / `?1047h` / `?47h`)时不再前置 `?1049h`。
  2. **bracketed paste 的 CRLF→LF 让 IME 镜像错位**:镜像按 textarea 的 UTF-16 单元 1:1 追踪,线上少一个单元会让后续改字多删一个字符;该条本身是推测(shell 相关),已撤回,保持原样。
  - 另按复核推测清理:关搜索时重置 `searchComposing`。
- 复跑:`tsc` / `vue-tsc` 通过;vitest 130 文件 1163 通过 | 2 skip;`cargo test --workspace` 77 通过、clippy 干净。

---

# 会话记录:M3.265(2026-12-29,全面审查项目:桌面主进程 index.ts / ssh.ts 全量审查 + 修复 19 条已确认缺陷)

## 审查方式

- 2 个只读审查代理分别全量审 `src/main/index.ts`(3500 行:IPC / 窗口 / 托盘 / 备份 / 更新 / 锁)与 `src/main/ssh.ts`(4350 行:连接 / 跳板 / 代理 / 转发 / SFTP / 同步 / 执行)。共确认 20 条(index 10 + ssh 10;P1 3 / P2 10 / P3 7),19 条对照源码核实后按根因修复,1 条(quiet 同步仍写审计)意图不明未改;另派只读复核代理审本轮 diff。

## 改动

### `src/main/index.ts`
- **已存密码 / 口令 / 代理口令只发给对应主机**(P1,`ssh:connect`):原来只要带 `hostId` 就把 vault 里的密码 / 口令 / 代理口令填进 `params` —— 被攻破的渲染层可传自己的 `host` / `proxy` 拿到这些密钥(代理口令甚至在任何主机密钥校验之前就发出去)。现在先查保存的主机,只有 `host` / `port` / `username` 与保存的一致才注入密码 / 口令(口令还要求 `keyPath` 一致);保存主机的代理一律取自 profile 本身(`params.proxy = h.proxy`),不再信任渲染层传的代理。
- **设置读-改-写进写队列**(P2,`settings.ts` 新增 `update(key, fn)`):`pushConnLog` 与关窗时的会话历史合并原来 `get()` 后 `set()` —— 两个并发事件各自读到同一份旧列表,后写的丢掉先写的;关窗那次 `set` 还在微任务里才入队,`will-quit` 的 `flush()` 等不到它(最后一次会话输出丢失)。两处改用 `settings.update`。
- **导出 / 自动备份改原子写**(P2,`durableFile.ts` 新增 `writeFileAtomic`):6 处 `writeFile`(自动备份、主机 JSON / ssh_config 导出、全部数据导出、历史日志导出、终端缓冲区保存)写盘失败时会把已有文件截断;改为同目录临时文件 + rename。
- **`dataBackupNow` 的锁竞态**(P3):`r.reason === 'locked'` 原来落到 `backupDisabled` 文案;改为返回 `'app-locked'`,渲染层 `backupNow` 映射为 `app.locked`。
- **下载列表校验**(P3):`sftpDownloadMany` / `sftpDownloadTo` 的 `items` 未校验 —— `it.name = '../x'` 让覆盖探测 `join(dir, name)` 走到授权目录外、非数组会让 IPC reject;新增 `validDownloadItems`(数组 + `name` 单段 `isSafeEntryName`)。
- **`sftpPackDownload` 永不 reject**(P3):加 try/catch 返回 `{ok:false, error}`(与兄弟 handler 一致)。
- **`minimizeToTray` 写成功后才改内存**(P2):原来写盘失败也改了缓存,渲染层回滚开关但主进程行为变了。
- **全局快捷键替换失败保留旧键**(P2,`setGlobalShowHide`):原来先注销旧键再注册新键,新键被占用 / 非法时旧键也没了;改为先注册新键、成功后注销旧键。
- **macOS `activate` 重读窗口位置**(P3):原来复用启动时的 `windowBounds`,关窗后点 Dock 图标回到旧尺寸 / 位置。

### `src/main/ssh.ts`
- **UTF-8 分块解码**(P1):shell stdout / stderr(`connect`、`openReuseShell`)、`execRemote`、`quietExec` 原来每块 `toString('utf8')` —— 多字节字符(CJK、制表符、emoji)跨 SSH 包被截断成 U+FFFD,终端、历史缓冲、日志都永久损坏。改用 `StringDecoder` 跨块解码,close 时 flush。
- **连接等待期间取消不再泄漏连接**(P1,`connect`):`disconnect()` 发生在 `knownHosts.load` / `connectJump` / `connectProxy` / `authConfig` 等待期间时,原来照样 `client.connect()` 并开 shell,`!session` 分支只关 stream —— 留下一条没人能关的已认证连接(和跳板 / 代理)。现在每个 await 后检查会话仍在(`stillWanted()`),不在则销毁跳板 / 代理 / 客户端并返回 `session-missing`;shell 回调的 `!session || settled` 分支也 `client.end()` + 关跳板 / 代理;`openReuseShell` 的同一分支补 `releaseMaster`。
- **"保留两者"不再可能覆盖已有文件**(P2,`uniqueRemote`):`stat` 任何错误都被当"名字可用" —— 权限 / 超时 / 符号链接环时会把已有文件经 `replaceRemote` 原子覆盖;现在只有 `code === 2`(NO_SUCH_FILE)算可用,其余错误上抛。
- **`.xssh-old-<uuid>` 备份不再静默残留**(P2,`replaceRemote`):`unlink(old)` 原来吞掉所有错误;改为 reject + 重试 3 次,仍失败 `console.warn`(不把已完成的传输判失败)。
- **SOCKS5 不支持请求给出应答**(P2,`handleSocks` / `parseSocksRequest`):BIND / UDP ASSOCIATE / 未知 ATYP 原来返回 null 当"等更多字节" —— 客户端永远等、socket 挂到会话结束;现在返回 `unsupported` + 应答码(0x07 / 0x08)并关闭。问候也校验 VER=5 且客户端提供 NOAUTH(否则回 0x05 0xFF 并关闭)。`parseSocksRequest` 导出并加 2 项测试。
- **限速对在途传输立即生效**(P2,`pipeStream`):速率原来每次 pipeStream 捕获一次,`setTransferRate` 改 / 清限速只影响下一个文件;改为每块读 `jobRate`。
- **`syncJob` 审计方向**(P3):`mode: 'down'` 原来登记成 `'up'`;按 mode 登记。
- **下载续传不再静默截断**(P3,`downloadJob`):续传用 `flags: 'a'` 打开暂存文件 —— 暂存文件在 stat 与 open 之间消失时会新建空文件只写尾部再改名成目标;改为 `{ flags: 'r+', start: offset }`(文件不在则 ENOENT 报错)。
- **信号杀死按失败处理**(P3,`remoteExec`):`exit` 事件 `code = null` + `signal` 原来当成功;现在记下 signal 并 reject `remote-exit:<signal>`。
- 考虑未改:静默的持续同步仍写传输审计(是否故意不明)。

## 验证

- 桌面:`tsc`(node)+`vue-tsc`(web)通过;完整 vitest **129 文件 1159 通过 | 2 skip**(新增 5 项:SOCKS 应答 2 项、`settings.update` 并发合并、`writeFileAtomic` 替换 / 保留权限);`lint:i18n` / `lint:i18n-main` / `check:contrast` / `check-esm-imports` 通过;`electron-vite build` 通过。
- `main` CI `52514767785`(`179a2bf`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

## 复核结果(只读复核代理审本轮 diff)

- 19 条修复逐项核对:已存密钥门控与渲染层所有构造路径(`quickConnect` / `splitWithHost` / 调色板 / 恢复标签)一致;`settings.update` 同步入队、与 `set()` 合并、`''`/null 删除语义与失败传播均正确;StringDecoder 在 `releaseSessionResources` 之前 flush;`connect()` 各早退路径都释放跳板 / 代理 / 客户端;SOCKS5 问候与新测试一致;`r+` + `start` 对续传有效。挑出 4 条并已修:
  1. `pipeStream` 每块读速率后,从无限速切到限速时窗口起点仍是传输开始 —— 会一次性放出 `rate × 已过时间` 的突发;速率变化时重置窗口(`lastRate`)。
  2. `execRemote` 的 stdout / stderr 共用一个 StringDecoder(交错时半截多字节被拼到另一流)—— 拆成两个解码器。
  3. `writeFileAtomic` 新建 inode 会丢掉已有文件的权限(0600 导出 / 备份被放宽成 0644)—— 存在时沿用原 mode。
  4. `writeFileAtomic` 临时文件名固定(同路径并发写共用并互相截断)—— 加随机后缀。
- 复跑:`tsc` / `vue-tsc` 通过;vitest 129 文件 1159 通过 | 2 skip;`electron-vite build` 通过。

---

# 会话记录:M3.264(2026-12-29,全面审查项目:桌面渲染层全量审查 + 修复 17 条已确认缺陷)

## 审查方式

- 2 个只读审查代理分别全量审渲染层组件(`src/renderer/src/components/*.vue`)与渲染层状态 / 库(`stores/sessions.ts`、`lib/*`、`composables/*`、`App.vue`)。共确认 18 条(P2 8 / P3 10),17 条对照源码核实后按根因修复,1 条(confirm 双击)证据不足未改;另派只读复核代理审本轮 diff、只读代理静态审 iOS Swift。

## 改动

### 渲染层状态 / 库(`src/renderer/src/lib`、`composables`、`stores`)
- **片段变量替换**(`composables/snippetVars.ts`):`fillSnippetText` 原来逐变量 `String.replace(regex, value)` —— 值里的 `$$` / `$&` / `$1` 被当替换模式(命令被悄悄改坏),值里的 `{别的变量}` 还会被后续变量二次展开。改为单次扫描 + 替换函数(字面量插入、不再重扫);加 1 项测试。
- **默认列拆分快捷键**(`lib/shortcuts.ts`):默认 `Mod+Shift+\` 在 US 等布局上 Shift 把 `\` 合成为 `|`,`e.key === '\\'` 永远不匹配 —— 快捷键失效并漏进 shell。`chordMatches` 对 `\` 同时接受 `e.code === 'Backslash'`;加 1 项测试。
- **强调色文字对比度**(`lib/contrast.ts`、`App.vue` `accentContrast`):白 / 黑文字的分界是相对亮度 0.179,不是 0.45 / 0.5 —— 中灰自定义强调色(#808080)原来配白字(3.95:1 不达 AA),`nudgeToContrast` 往白走永远到不了 4.5:1。两处阈值改为 0.179;对比度测试补一条中灰底用例。
- **语法高亮**(`lib/highlight.ts`):内建名判断原来用 `spec.builtins.includes(word)`(子串匹配,`on` / `doc` / `win` 等标识符被染成内建色),改用已有的 `built` Set;块注释原来不分语言同时认 `/*` 和 `<!--`(XML 文本里出现 `/*` 后面全被当注释),`blockAt` 改为只认语言声明的那一种。
- **SFTP 书签写入失败回滚**(`stores/sessions.ts` `toggleSftpBookmark`):`settings.set` 的 invoke 被拒时原来既不回滚也不提示(未处理拒绝),和 `addSftpRecent` 一致地加 try/catch 回滚 + toast。
- **重连定时器不再孤儿化**(`stores/sessions.ts` `scheduleReconnect`):分配新定时器前先清掉旧 `reconnectTimer` —— 唤醒 / 联网复活与在途重试竞争时,旧定时器失去引用、`cancelReconnect` 够不着且会多拨一次。
- **关闭会话横幅不再抢模态框焦点**(`App.vue`、`lib/modals.ts`):横幅聚焦守卫原来只查 `.overlay, .layer, .modal-layer`,漏掉 `.key-layer` / `.dlg-layer` / `.sv-backdrop` 等 8 类对话框根;`modals.ts` 导出 `ANY_MODAL_SELECTOR`(全部根 + `.modal-layer`),App.vue 改用它。
- **数字跳转标签不再穿透设置 / 转发浮层**(`App.vue`):`Mod+1…9` 原来不查 `store.sheet` 也不查 `e.altKey`,浮层开着时按数字会切标签并把浮层关掉;补 `!e.altKey && !store.sheet`。

### 渲染层组件(`src/renderer/src/components`、`App.vue`)
- **密钥登录必须选私钥**(`HostEditor.vue`):`canSave()` 原来不要求 `form.keyPath`,`host.keyRequired` 的 toast 在 `if (!canSave())` 里是死代码 —— 空私钥的主机能保存,连接时才报 `needs_key`。`canSave` / `saveBlockReason` 补上 keyPath 要求;另:`keyPassphraseMissing()` 只在 `form.keyPath === props.host.keyPath` 时才认已存口令(口令按主机 id 存,换一把加密密钥后旧口令不该放行)。
- **自动备份开关 / 间隔不再读到旧设置**(`SettingsDialog.vue`):`toggleAutoBackup` / `onBackupHours` 原来 `void saveSetting(...)` 后立刻 `rescheduleBackup()`,主进程读到写盘前的值(开启后不装定时器、改间隔不生效);改为 async 并先 await 写设置再 await 重排。
- **展开 / 停靠文件面板不再停掉持续同步**(`App.vue`):原来 `sftpFull` 两个 v-if 分支各挂一个 `SftpDrawer`,切换时卸载触发 `onBeforeUnmount` 的 `watchStop` —— 刚开的持续同步(含删多余文件)被静默停掉、新面板还显示没在同步。合并为单个实例(外层 div `files-full` / `files-dock`(`display: contents`),`:page="store.sftpFull"`,`@toggle-full="store.setSftpFull(!store.sftpFull)"`)。
- **本机面板标题栏点击不再被冒泡改回**(`SftpDrawer.vue`):`.pane-bar @click="localActive = false"` 缺 `.stop`,冒泡到 section 又置回 `true` —— 点标题栏后快捷键仍路由到本机面板;改 `@click.stop`。
- **图片预览 MIME 与竞态**(`SftpDrawer.vue`):`data:image/${ext}` 对 svg / jpg / ico 是无效 MIME(浏览器显示破图且无错误行),改为映射表(`image/svg+xml` / `image/jpeg` / `image/x-icon`);`previewFile` 加 `previewSeq` 守卫,关掉 / 换图后晚到的 `readBinary` 不再覆盖当前预览。
- **Icon 监听器泄漏**(`Icon.vue`):DPR 的 `resize` 监听与自续 `matchMedia` 闭包原来写在 `<script setup>` 里,每个挂载过的 Icon 各一份且从不移除;提到普通 `<script lang="ts">` 模块作用域(全应用一份)。
- **会话回放读取竞态**(`SessionReplayDialog.vue`):`load()` 加 `loadSeq` 守卫与 `store.replayOpen` 检查,关窗 / 换文件后晚到的读取结果不再写回;关窗 watch 里递增 `loadSeq`。
- **分屏拖动条清理**(`PaneNode.vue`):拖动加 `pointercancel` 监听,并用模块级 `endDrag` 在新拖动与 `onBeforeUnmount` 时收尾 —— 松手在窗口外或拖动中节点卸载不再卡住拖动。

### 主进程小模块(`src/main`,第 3 个只读审查代理)
- **密钥列表把注释当算法**(`keyManager.ts`):`ssh-keygen -lf` 输出 `<bits> <指纹> <注释> (<TYPE>)`,原来取第 3 字段当 `type` —— 密钥列表 / 发布选择器显示的是注释(`x-ssh-<id>` / `user@host`)。新增 `parseKeygenInfo` 取末尾括号里的算法并映射为公钥算法名(ED25519→ssh-ed25519、RSA→ssh-rsa、DSA→ssh-dss、`*-SK`),有 `.pub` 伴生文件时优先取它的第一字段(ECDSA 曲线名只在 `.pub` 里);加单测。
- **删除主机后的回滚与代理口令**(`store.ts` `delete`):(1) `persist()` 先写 hosts.json 再写 vault,原来 vault 失败也把 `this.hosts` 回滚 —— 与刚写下的 hosts.json 矛盾,下次无关保存会把主机复活;现在只在 `hostsUnwritten` 时回滚(与 `save` / `patch` 一致)。(2) 删除主机时顺带删掉 `proxy:<id>` 口令(原来遗留在 vault 里)。
- **首次加载竞态**(`store.ts` `ensureLoaded`、`settings.ts` `ensure`、`knownHosts.ts` `load`):并发首次调用各自读盘,后完成的读会覆盖另一个调用已经改过的内存状态;改为共享同一个 load Promise。
- **`Include a b` 多路径**(`sshConfigInclude.ts`):OpenSSH 允许一行多个路径(空白分隔、可带引号),原来整段当一个路径解析、静默忽略;`splitSpecs` 拆分后逐个解析。加测试。
- **glob 块的指令泄漏进全局默认**(`sshConfigParse.ts`):`Host *.internal` 这类没有字面名的块原来进 `defaults`,其 User / Port 等被套到每个导入的主机上;现在只有纯 `Host *` 才提供默认值,其余 glob / 否定块跳过。加测试。
- **`forget()` 写失败仍保持解锁**(`lock.ts`):先清 hash / salt 并置 `unlocked = true` 再 `settings.set` —— 写失败时内存已无锁、磁盘还有锁;改为失败回滚内存状态。
- **known_hosts 导入校验**(`knownHosts.ts` `importAll`):备份 JSON 里缺 host / 端口非法的条目原来生成 `undefined:22` 之类的键;按 `merge` 的规则校验 host / port / firstSeen。
- 考虑未改:`store.importJson` 在 hosts.json 不可读时仍拒绝恢复(有「重置主机列表」显式入口,保留不覆盖不可读文件的守卫);`confirm.ts` 排队确认被双击确认下一条(证据不足)。

### iOS(`mobile/ios/XSSH`,只静态审 / 改;无 xcframework 不可整包编译)
- **抽屉宽度切换中途被取消会把界面卡成不可见**(`XSSHApp.swift` `setDrawer`):`syncSidebarWidth(animated: true)` 的 ~190ms 淡出窗口里若 `setDrawer`(切换 / 折叠 / 布局变化)取消 `widthTween`,原来不清 `dip` / `widthTween` —— 内容永远 `opacity 0` + `allowsHitTesting(false)`。现在取消时收尾:落到目标宽度并 `dip = false`。
- **弹层打开时隐藏输入框抢焦点**(`KeyCapture.swift`、`XSSHApp.swift`):`KeyCapture` 的 250ms 重取焦点闭包和 `updateUIView` 的 async 聚焦只查 `window != nil`,端口转发面板 / 主机编辑弹层盖在上面时会把焦点从弹层输入框偷走,实体键盘快捷键还会打进终端;转发面板打开时 `wantsKeyboard` 传 false,两处聚焦再加 `rootViewController.presentedViewController == nil` 守卫。

## 验证

- 桌面:`tsc`(node)+`vue-tsc`(web)通过;完整 vitest **129 文件 1154 通过 | 2 skip**(新增 6 项 + 1 项内断言);`lint:i18n` / `lint:i18n-mobile` / `lint:i18n-main` / `check:contrast` 通过;`electron-vite build` 与 `check-esm-imports` 通过。
- Rust:`cargo test --workspace` 78 通过(live_ssh 7 ignored),`clippy --workspace --all-targets -- -D warnings` 干净(本轮未改 Rust,复跑确认)。
- `main` CI `52385430365`(`b004175`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped;后续 `52386670566`(`bd8ce76` 文档)、`52388997871`(`d600b43` iOS)、`52393089586`(`8734b0e` iOS 跟进)均成功。
- iOS 无 xcframework 不能整包编译:`swiftc -parse` 两个改动文件通过;改动由只读审查代理确认、主线程逐行核对。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

## 复核结果(只读复核代理审本轮 diff)

- 17 条修复逐项核对通过(含 `shortcuts.test.ts` 的 `ev()` 透传 `code`、Icon 的 `<script>` + `<script setup>` 双块编译、App.vue 单实例 `files-dock` 包装);挑出 2 条不完整,均已修:`PaneNode` 的 `endDrag` 原在 `<script setup>` 里(每实例一份,不是模块级)—— 挪进普通 `<script lang="ts">` 块;`SftpDrawer` 的 `previewSeq` 没在 `onBeforeUnmount` 递增 —— 抽屉关闭后在途的 `readBinary` 仍会改状态 / 弹 toast,补上。
- 复跑:`vue-tsc` 通过;vitest 129 文件 1150 通过 | 2 skip;`electron-vite build` 通过。
- iOS 复核(只读代理审 Swift diff):`setDrawer` 的 dip 收尾正确;挑出 1 条本轮引入的回归并已修 —— 弹层打开时 `presentedViewController` 守卫直接放弃拿焦点,弹层关掉后视图不会再收到 `updateUIView`,键盘 / 实体键盘快捷键回不来。现在 `CaptureField.takeFocusIfWanted()` 在弹层(含收场动画)期间每 0.4 秒重试、收掉即聚焦,`updateUIView` 与 `resignFirstResponder` 重取闭包都走它;顺带补上 `syncSidebarWidth` 任务体开头的 `Task.isCancelled` 检查(任务开跑前被取消仍会 `dip = true`)。复核代理确认 follow-up 无残留缺陷。
- 主进程小模块复核(只读代理审 diff):`parseKeygenInfo` / `.pub` 优先 / `delete` 回滚与代理口令 / `forget` 回滚 / `importAll` 校验 / `Host *` 判定均确认;挑出 2 条并已修:(1) 首次加载 Promise 被拒后会永久缓存(`load()` 在 mkdir 等失败后所有调用都返回同一拒绝)—— 改为失败时清空以便重试;(2) `Include` 拆分器不认引号拼接(`"a b"c`)与行内 `#` 注释 —— 改为按 OpenSSH 规则逐字符扫描(引号任意位置切换、`\"` / `\\` 转义、未加引号的 `#` 截断),加测试。
- `main` CI `52399112586`(`57a259c`)、`52401687291`(`557466f`)成功:test-build / rust-core / release 成功,release-mac 按设计 skipped。

---

# 会话记录:M3.263(2026-12-29,全面审查项目:Rust 核心 / Android / 桌面各修一批已确认缺陷)

## 审查方式

- 2 个只读审查代理全量审 Rust 核心 + FFI(`mobile/core/**`)与 Android Kotlin(80 个文件),主线程自查桌面主进程(`src/main/**`)。共确认 Rust 7 条、Android 10 条发现,加桌面自查 2 条,按根因修复;另派 2 个只读复核代理审本轮全部 diff。

## 改动

### Rust 核心(`mobile/core/xssh-core`)
- **终端事件队列合并 + 封顶**(`terminal.rs`):远端一帧最多能灌 8 MiB(256×32 KiB),`EventQueue::send_event` 原来无界 push —— BEL / DSR / 颜色查询 / OSC 标题洪水每字节都能生成一个事件(8 MiB BEL ≈ 8.4M 个事件、几百 MB),能把手机 OOM。现在相邻 Bell / Title / ClipboardStore 合并(只留最后一个),连续 PtyWrite 拼成一段(单段 ≤256 KiB),队列到 4096 条后新事件直接丢;应答一个字节不少(测试:1 MiB BEL 只剩 1 个事件、1 MiB DSR 洪水合并成 6 段且总字节精确、混合洪水 ≤4096 条后照常工作)。
- **KeyFile 加密分类**(`ssh.rs`):`Auth::KeyFile`(老 keyPath / dev 路径)原来把所有解析错误都报成 `SshError::Key`,带口令的私钥没给 / 给错口令也一样 —— 界面不会提示填口令、重连策略当可重试错误反复拨号。现在抽出 `private_key_for_auth` 走 `parse_private_key`(和 KeyData 同一套),加测试。
- **连接失败不再被 DNS 阻塞拖过 15s 超时**(`ssh.rs`):`Ssh::connect` 失败时 drop `Arc<Runtime>` 会等阻塞池里的 `getaddrinfo` 跑完;现在失败路径 `Arc::try_unwrap(runtime).shutdown_background()` 立刻返回。
- **SFTP 每步加超时**(`sftp.rs`):控制步骤(home / list / read_dir / is_dir / mkdir / remove / rename,以及 upload 的 canonicalize / stat / 建临时文件 / 改名 / 删备份)用 `STEP_TIMEOUT`(10s),下载 / 上传的 64 KiB 块读写用 30s(`CHUNK_TIMEOUT`,慢链路不误杀);远端 sftp-server 卡死时 `block_on` 不再永远等下去(宿主取消只在块间检查)。`STEP_TIMEOUT` 提为 `pub(crate)` 共用。`Ssh::open_sftp` 改用 `SftpSession::new_with_config` 把 russh-sftp 自己的每请求超时从默认 10s 放到 35s(否则慢链路上 64 KiB 一块还没等完就被库判超时,30s 块超时形同虚设;控制步骤仍由外层 10s 先卡住)。
- **悬空符号链接上传**(`sftp.rs`):`canonicalize` 对悬空链接失败时用 `read_link` 解析目标(相对链接按父目录展开),把内容写到链接目标上,不把链接本身换成普通文件。
- **devpty**(`xssh-devpty`):PTY 读端退出后 `recv_timeout` 立刻返回 Disconnected,循环空转 100% CPU;改为睡 `IO_TICK`。
- 新增 Rust 测试 5 个(terminal 4 + ssh 1),共 77 通过。

### Android(`mobile/android/app/src/main/kotlin/dev/xssh/android`)
- **「全部断开」/ 删除主机关掉的会话把画面标成已断**(`Sessions.kt`):`shutdown()` 原来不更新 `_frame` / `_linkState`,还开着的终端屏一直显示连着、输入被静默丢掉、不出「重新连接」。
- **手机端删除主机同时关会话**(`MainActivity.kt`):主页 / 详情 / 编辑页三处删除原来不调 `SessionRegistry.close`,留下后台孤儿会话(平板 / Duo 早已关);顺手清掉匹配的 termHostId / termCompanionId。
- **写盘失败不再静默丢编辑**(`MainActivity.kt`、`Tablet.kt`、`Duo.kt`):`persist` 改返回 Boolean;手机编辑页 / 删除、平板浮层 / Duo 浮层在写盘失败时留在原地(浮层不关、不跳页),可重试。
- **文件页断线退回终端不再自动重拨**(`MainActivity.kt`、`TerminalScreen.kt`、`DualTerminal.kt`):`Screen.Terminal` 带 `dead`、`TerminalScreen` 加 `initialSession`,文件页看到会话没了时把最后那份已断会话带回去,终端页摆「已断开 · 重新连接」而不是新开一屏立刻自动拨号(加锁主机还会平白弹指纹)。
- **平板文件页标记随会话摘掉**(`Tablet.kt`):`filesFor` 原来不清理,重连后右栏跳回文件页而不是终端;按 Duo 的做法在会话离开时摘掉。
- **选区判据改用核心状态**(`Sessions.kt`、`TerminalScreen.kt`):`TerminalFrame` 加 `hasSelection`(发布帧时从 `live.hasSelection` 取),菜单 / 右键 / 选区胶囊不再用视口裁剪后的 `selection` —— 选区滚出视口后手机右键不再变成粘贴、平板菜单仍有「复制」。
- **文件删除确认不再崩**(`Files.kt`):弹窗开着时列表刷新导致被删条目一个都不在时 `last = -1`,`list.take(-1)` 抛 IllegalArgumentException;加 `last >= 0` 守卫。
- **SFTP 开通道移出锁外**(`RemoteFiles.kt`):`withSftp` 原来在 `synchronized(lock)` 里调阻塞的 `session.openSftp()`(死连接最长 10 秒),主线程组合期读 `cachedUri()` / 点重试走 `reset()` 会被一起冻住;改为锁外开、并发打开只留一份、开通道期间换连接则重开。
- **缓存 URI 随批次目录清理**(`RemoteFiles.kt`):打开 / 分享删旧批次目录时,把指向它的 `cachedUris` 一并清掉,拖出的不再是已删文件的 URI。
- **检查更新失败不再冲掉已下载的安装包**(`Updater.kt`、`UpdateSettings.kt`):`Failed` 带 `downloaded`,失败时保留之前下载好的 APK,设置页继续显示「安装」。

### 桌面(`src/main`)
- **应用内文本编辑器保存改走暂存**(`ssh.ts`):`writeTextFile` 原来直接 `sftp.writeFile(path)`(打开即截断),掉线 / 写失败会留下半截远端文件 —— 和 F3 修过的上传 / 外部编辑同源。现在先 `realpath` 解析符号链接(别把链接换成普通文件),写 `${target}.xssh-part-<uuid>`(`wx`、保留原权限位、`ownsTemp` 只在 `open` 后为真),再 `replaceRemote`(posix-rename 或备份换入),失败清自己的临时文件;补 4 个测试(暂存 / 符号链接 / 写失败 / 不删非自己建的临时文件)。
- **批量发公钥 / 后台识别 OS 取回代理密码**(`index.ts`):`withTempHosts` 与 `quietParams` 从 `store.list()` 拿 `h.proxy`(list 已剥掉密码),只有交互式连接会 `getProxyPassword` —— 需要认证的代理上这两条路径必失败;补上取回。

## 验证

- `cargo test --workspace` 全绿(77 通过;live_ssh 7 项按设计 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 干净。
- 桌面:`tsc`(node)+`vue-tsc`(web)通过;完整 vitest **129 文件 1148 通过 | 2 skip**(新增 4 项);`lint:i18n` / `check:contrast` 通过。
- Kotlin 本机未编译(无 Android SDK / gradle;CI 也不构建 Android UI):逐行核对 + 独立复核代理审本轮 diff。
- `main` CI `52373506139`(`909a8f2`)成功:rust-core / test-build / release 成功,release-mac 按设计 skipped。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

## 复核结果(2 个只读复核代理审本轮 diff)

- Rust + 桌面复核:Rust 部分(事件队列合并/封顶、KeyFile 分类、shutdown_background、SFTP 超时、悬空链接、devpty)与 `index.ts` 代理密码均确认正确。桌面 `writeTextFile` 挑出 3 条,均已修:`realpath` 解析符号链接(原来会把链接换成普通文件)、`ownsTemp` 只在 `open` 后为真(原来 `writeFile` 失败会误删同名临时文件)、以及 `russh-sftp` 默认每请求 10s 超时(在 `open_sftp` 用 `new_with_config` 放到 35s,30s 块超时才真的生效)。
- Android 复核:签名 / 调用点 / 类型逐项核对通过(唯一编译问题 `filesFor.filter{...}` 返回 List 已在本轮改 `.toSet()` 后复核确认)。挑出 2 条,均已修:`TerminalScreen` 的 `live` 初始化改为 `SessionRegistry[host.id] ?: initialSession`(否则重连后 `persist(lastUsed)` 换新 Host 实例会让 `remember(host)` 重跑,把画面打回已断会话);`Updater.check()` 的 `keepDownloaded` 也从 `Failed.downloaded` 取(连续两次失败不再丢已下载的包)。
- 复跑:`cargo test --workspace` 77 通过、clippy 干净;vitest 129 文件 1148 通过 | 2 skip;`tsc` / `vue-tsc` 通过。

---

# 会话记录:M3.262(2026-12-29,移动端复核跟进:轮询线程不再阻塞写、保存中禁删、矮窗口卡片按钮固定)

## 改动

- **复核 M3.260 / M3.261(2 个只读审查代理)**:Rust 核心 / FFI 确认无 P0/P1(两把锁状态不相交、无嵌套;`Send+Sync` 静态断言;有界队列语义与毒化恢复均正确);发现 1 条残留 P2 —— 轮询线程自己仍会调阻塞的 `shell.write`(终端应答)。Kotlin 侧确认 1 条 P2(保存中删除仍会取消保存)+ 1 条 P3(`close()` 先 disconnect 后 drop shell)。
- **终端应答不再在轮询线程上直写**(`Session.kt` / `Sessions.kt`):`LiveTerminal.pumpOnce` 的 `TerminalEvent.Write` 原来直接 `shell.write`(通道窗口耗尽 / 连接断时阻塞到 10 秒),轮询线程一停队列排不空,会话循环停在 `Handler::data` 的 `send().await` 上 —— 停顿自我维持到超时。现在 `pump(onWrite)` 把应答交给 `TerminalSession` 的 outbox 写协程(`live.writeResponse`),和用户输入同一条队列;轮询线程只负责收和喂。
- **保存进行中不再允许删除**(`HostEditorScreen.kt`、`Tablet.kt` `HostSheet`):M3.260 挡住了返回键 / 关闭 / Esc / 取消,但漏了删除 —— 保存中删主机(手机两下确认)或关掉平板浮层(`sheet = null`)都会取消在跑的保存协程,和原来静默丢编辑是同一类;现在两处删除都在 `saving` 时直接忽略。
- **`LiveTerminal.close()` 先丢 shell 再 disconnect**(`Session.kt`,与 `reattach` 同序):shell 一 drop 事件接收端就没了,背压停住的 `send().await` 立刻返回,`disconnect()` 不用等命令通道腾位(最坏 3 秒超时)。
- **矮窗口(≤~480dp)下平板 / 横屏连接页卡片的按钮不再被切掉**(`ConnectGate.kt`):正文可滚,按钮钉在卡片底部(手机版此前已钉底)。`mobile/HANDOVER` 已知问题勾掉。
- 记录同步:根 `CHANGELOG.md` / `mobile/android/CHANGELOG.md` `[Unreleased]`;`mobile/HANDOVER.md` 已知问题更新,并记一条 iOS 串行队列残留(`Backend` 单队列 `send`/`tick` 共用,写卡住时 `tick` 也停;本机无 xcframework 未动 Swift)。

## 验证

- `cargo test --workspace` 全绿(xssh-core 72 通过;live_ssh 7 项按设计 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 干净 —— 本轮 Rust 未改,复核确认。
- Kotlin 改动本机未编译(无 Android SDK / gradle;CI 也不构建 Android UI,见 `ci.yml:44`):逐行复核 + 审查代理确认 API 用法(`weight(1f, fill = false)` 在 ColumnScope 内、`return@FormAction`、outbox 的 `Channel.trySend` 线程安全、`saving` 在 `HostSheet` 作用域内)。
- 真机回归未做(480dp 卡片、保存中删除、背压 + 终端应答)。
- `main` CI `52343973172`(`66af38d`)成功:rust-core / test-build / release 成功,release-mac 按设计 skipped。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

---

# 会话记录:M3.261(2026-12-29,移动端 P2 修复:Shell 读写拆锁,卡住的写不再饿死队列排空)

## 改动

- **`ssh::Shell` 拆成读 / 写两把锁**(`mobile/core/xssh-core/src/ssh.rs`):原来 `Shell` 一把字段、FFI 层整体套 `Mutex<ssh::Shell>` —— `write`(通道窗口耗尽 / 连接断时最长阻塞 `STEP_TIMEOUT` 10s)与 `poll_msg`(事件队列唯一排空者)共用同一把锁。队列满(M3.260 的背压)且 russh 会话循环停在 `Handler::data` 的 `send().await` 上时,若一次需要会话推进的写(发送窗口 / 出站通道满)正握着锁,轮询拿不到锁排不空队列,停顿自我维持到 10 秒超时(M3.260 复核确认的 P2)。现在写侧(`tx`:`ChannelWriteHalf`)与读侧(`rx`:事件队列 + 断线标记)各自一把锁,状态完全不相交;`poll_msg` 改 `&self` 只拿 `rx`,卡住的写永远挡不住队列排空;写侧操作仍由 `tx` 串行,写出顺序与原来一致。锁毒化沿用仓库既有的 `unwrap_or_else(|e| e.into_inner())` 恢复纪律。
- **FFI 层去掉外层锁**(`mobile/core/xssh-ffi/src/lib.rs`):`Shell` 直接持有 `ssh::Shell`(两把 `Mutex` 保证 `Send + Sync`,core 里加了静态断言);再套一层锁会把 `poll` / `write` 重新串行化,拆锁就白拆了。`Ssh` / `Term` 不动。
- 调用方适配:`poll_msg` 改 `&self` 后,`live_ssh.rs`、`xssh-devssh` 里 `let mut shell` 去掉多余的 `mut`。无 Kotlin 改动,uniffi 接口签名不变(绑定不用重生成)。

## 验证

- `cargo test --workspace` 全绿(xssh-core 72 通过;live_ssh 7 项按设计 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 干净 —— 与 CI `rust-core` job 同一命令。
- `main` CI `52333431321`(`900d3a0`)成功:rust-core / test-build / release 成功,release-mac 按设计 skipped。
- 两把锁的状态不相交是逐字段核对的:`runtime` / `tx`(通道写半)只有 write / resize / eof / close 碰;`rx`(队列 + `gone`)只有 `poll_msg` 碰;`block_on` 里的 future 不碰任何一把锁,跨 `block_on` 持 std `Mutex` 不会互卡。
- 真机回归未做(本机无 Android SDK);"喷满 256 条的同时来一次需要会话推进的写"这条触发路径只能在真机 / 真实服务器上构造,与 M3.260 的背压修复一样留给下次真机验证。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

---

# 会话记录:M3.260(2026-12-28,移动端两处修复:编辑保存取消、终端队列背压)

## 改动

- **Android 主机编辑保存不再随页面离开被取消**:保存协程挂在 `rememberCoroutineScope()` 上,而 `buildHostForSave` 是可取消的 suspend 函数(密钥库、生物识别),此前保存进行中离开页面(返回键 / 关闭按钮 / Esc / 平板浮层取消)会取消协程,用户刚填的编辑静默丢失。现在保存进行中挡住一切出口:`HostEditorScreen` 加 `BackHandler(enabled = saving)`,关闭按钮与 Esc 改走 `leave()`;`Tablet.kt` 浮层的 `cancel()` 保存期间直接返回。重复保存防护(`saving`)不变,`onSave` 仍恰好一次,失败仍在页面报错;不跨页面持有 Activity 引用。
- **移动端 Rust 终端事件队列有界 + 背压**(`mobile/core/xssh-core/src/ssh.rs`):此前 `mpsc::unbounded_channel`,远端狂喷输出(`cat` 大文件 / `yes`)且 UI 消费慢或进程冻结时内存无界增长。现在 `event_queue()` 上限 256 条,Handler 的数据与控制消息(ExitStatus / Eof / Close / Disconnected)一律 `send().await`:队列满时 russh 会话循环停住,TCP 接收窗口关闭,远端自然限速 —— 终端字节零丢失、顺序保持、内存有界。FFI 端每帧取空整个队列(`while let Some(..) = poll_msg()`),正常消费到不了上限;256 条只给 UI 卡顿瞬间兜底。新增单测 `event_queue_is_bounded_and_backpressures_instead_of_dropping`(填到上限一条不丢、满时发送挂起、消费追上即恢复且队列停在上限)。
- 记录同步:`mobile/HANDOVER.md` 的「没修的 Rust 问题」清单勾掉队列一项、新增一条 M3.260 复核确认的 P2(见下),M3.1 节「往 unbounded_channel 里堆」的旧表述加注(前台服务仍必要:冻结可能让 NAT 映射过期、连接静默死掉);根 CHANGELOG 与 `mobile/android/CHANGELOG.md` 的 `[Unreleased]` 同步。

## 验证

- `cargo test --workspace` 全绿(xssh-core 72 通过,含新测试;live_ssh 7 项按设计 ignored);`cargo clippy --workspace --all-targets -- -D warnings` 干净 —— 与 CI `rust-core` job 同一命令。
- Kotlin 改动本机未编译(无 Android SDK / gradle,`local.properties` 指向 Windows 路径;CI 也不构建 Android UI,见 `ci.yml:44` 注释)。改动小且只用标准 API(`BackHandler` 与既有 `rememberLauncherForActivityResult` 同包),经逐行复核;下次打包 / 真机一并验。
- 死锁复核:`poll_msg` 用 `try_recv` 不阻塞;FFI 只在取空循环里持 `Shell` 锁,发送方不需要该锁;`is_shell` 用另一把 `shell_channel` 锁。队列满时会话循环停在 `send().await`,泵(16/96/250ms)排空队列即解除;正常后台轮询(250ms 只收数据)保证到不了上限。进程真被冻结时没人轮询:远端输出把 TCP 接收窗口填满、对端自然限速(零丢失);冻结本身可能让移动网络 NAT 映射过期、连接静默死掉,thaw 后由客户端自己的 keepalive 发现(30~45 秒)—— 冻结的进程丢掉会话是预期,前台服务就是为了让进程别被冻结。**已知未修(P2,复核确认)**:会话循环被背压停住时,若 ffi `Shell::write` 握着与 `poll` 同一把 mutex 且 `channel.data()` 需要会话循环推进,写会阻塞到 10 秒超时、泵拿不到锁排不空队列,停顿自我维持到超时(丢那一次输入后自愈);触发窄、影响有界、无永久死锁。修法是把 `Mutex<ssh::Shell>` 拆成收(poll)与写半各自一把锁,已记入 `mobile/HANDOVER.md` 未修清单(**M3.261 已修**:拆成 `tx` / `rx` 两把锁,`poll_msg` 改 `&self`,FFI 去掉外层锁,见上)。
- 未发版、未改 Release;`v0.8.19` 仍为 Latest。

---

# 会话记录:M3.259(2026-12-28,修复 release-mac runner 分配取消)

## 改动

- 根因已由 Check Run annotation 确认:`release-mac` 在 checkout 前因 GitHub hosted arm64 容量不足被取消，`runner_id=0`、零步骤，不是应用构建失败；`macos-15`/`macos-26` 共用容量，换标签不是可靠修复。
- `abe8ed3 ci: retry macOS runner acquisition failures`：`ci.yml` 的 `release-mac` 改为仅 tag 或 `workflow_dispatch` 触发，避免 routine main push 以及同次 main+tag 发布重复争用 Mac；main 仍跑 `test-build`、`rust-core` 和 Windows `release`。
- 新增 `.github/workflows/retry-mac.yml` 与 `scripts/retry-mac-runner.mjs`：CI 完成后的独立 Linux 控制器最多允许 3 次尝试、退避 60s；只有零步骤、无 runner、同时具有 hosted runner 未分配和 arm64 容量两条精确 annotation 的 `release-mac` 才重跑。真实构建失败、人工取消、PR/fork、过期 attempt 和达到上限均不重试。
- 控制器始终 checkout 默认分支、不持久化凭据；annotation 经过同仓库 HTTPS `check_run_url` 校验，job ID 仅用于 rerun POST；删除重复的手动重试入口，避免非规范化 ID 绕过 concurrency group。
- 独立复核的 3 个 P2（check-run ID 与 job ID 可能不同、手动 ID 并发组、fork 过滤）已修复并加测试。`fe7b0f0 fix(ci): keep retry module loadable on Windows` 再移除脚本 shebang/执行位：Vite 5 在 Windows CRLF 下会错误转换 import 的 hashbang（vitejs/vite#23034）。

## 验证

- 本地完整 vitest **129 文件 1144 通过 | 2 skip**（新增 7 项）；`tsc`(node)+`vue-tsc`(web)、`node --check`、workflow YAML/权限/触发结构检查、`git diff --check` 全部通过。真实 GitHub API 正反案例配合 mock POST 验证：容量取消可识别，成功 run 不发 POST。
- `main` CI `52276639917`（`fe7b0f0`）成功：Windows `test-build` 129 文件全绿，`rust-core`、`release` 成功，`release-mac` 按新条件 **skipped**。此前 `abe8ed3` 的 Windows run `52275539078` 暴露 CRLF/hashbang 解析问题，已由 `fe7b0f0` 修复并重跑绿色。
- 自动控制器实测：`52276126384` 对非目标失败正确 no-op；`52277683553` 对成功 CI 正确跳过。
- 真实恢复链路 `52253618108`（仅 main，不发布 Release）：attempt 2 再次因容量在 15 分钟零步骤取消；控制器 `52280127626` 精确识别并 60s 后成功请求 attempt 3。attempt 3 分配 runner，`release-mac` 1m40s 完成构建、ad-hoc 签名、`latest-mac.yml`、checksums 和 artifact 上传，整次 run 成功；其他 job 的起止时间保持 attempt 1，证明没有重跑。成功后的控制器 `52280589148` 正确跳过。
- GitHub Mac 容量仍是外部限制，3 次尝试后仍不可用会保留红色供人工/本机处理；本轮不保证消除所有排队，而是减少无效请求并自动恢复可确认为容量取消的任务。
- 未发版、未改 Release；`v0.8.19` 仍为 Latest。

---

# 会话记录:M3.258(2026-12-28,发版 v0.8.19 与偶发测试修复)

## 改动

- 发布 `0.8.19`：`12eb6e4 chore: release 0.8.19`（`package.json` / `package-lock.json` 0.8.19，CHANGELOG `[0.8.19] - 2026-12-28`），annotated tag `v0.8.19` 已推。
- 修复 CI 偶发失败：`main` run `52248729023`（`b3f863f`，仅文档提交）`test-build` 的 `keyReview.test.ts > F7 imports a private key with an invalid companion .pub` 抛 `invalid-key`。根因是 ssh2@1.17.0 `generateKeyPairSync('ed25519')` 约 1/256 概率产出损坏公钥 blob（即 `KeyManager.generate` 重试绕过的缺陷），测试直接用原始 ssh2 生成源密钥。改为经 `KeyManager.generate` 生成源密钥；`keyManager.test.ts` 的「accepts a freshly generated real key pair」同样改为最多抽 16 个候选直到有效。提交 `0f2eee3`。

## 验证

- 完整 vitest **128 文件 1137 通过 | 2 skip**；`tsc`(node)+`vue-tsc`(web)、`lint:i18n`、`check:contrast`、`electron-vite build`+`check-esm-imports` 通过。
- `main` CI `52250317455`（`0f2eee3`）四 job 全绿。
- tag CI `52249695356`：`test-build`、`rust-core`、`release`(Windows)成功；`release-mac` 排队 15 分钟后被 GitHub 取消（同 v0.8.17，非代码问题），改为本机 macOS arm64 构建上传。

## 发版(v0.8.19,2026-12-28)

- 发布提交 `12eb6e4 chore: release 0.8.19`，annotated tag `v0.8.19` 已推送。
- 本机 macOS 构建：`node node_modules/electron-vite/bin/electron-vite.js build && node scripts/check-esm-imports.mjs`，`CSC_IDENTITY_AUTO_DISCOVERY=false node scripts/build-mac.mjs --publish never`（`node_modules/.bin/electron-vite` 无执行位，直接 node 调用；首次未带 `--publish never` 时因无 GH_TOKEN 失败，产物未写出，重跑后正常）。
- 本机 macOS 产物校验：zip 内 `X-SSH.app` 版本 `0.8.19`、`codesign --verify --deep --strict` 通过（`Signature=adhoc`、`Sealed Resources ... files=129`），含 `sshcrypto.node`/`cpufeatures.node`；`verify-release-manifest.mjs` 通过；`hdiutil verify` 通过；sha256 写入 `SHA256SUMS-macos.txt`。
- Release `v0.8.19` 非 draft/prerelease，已标记 **Latest**，9 个资产齐全：`X-SSH-Setup-0.8.19.exe` 81,806,785 B、`X-SSH-0.8.19-arm64.dmg` 101,620,372 B、`X-SSH-0.8.19-arm64-mac.zip` 98,169,440 B、两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。
- 重新下载校验：`shasum -a 256 -c` 两行 OK；`verify-release-manifest.mjs` 对 `latest.yml`（1 项）与 `latest-mac.yml`（2 项）sha512/size 全部通过；`releases/latest/download/latest.yml` 与 `latest-mac.yml` 302 → `v0.8.19` 且内容为 0.8.19；下载 zip 内 app `codesign --verify --deep --strict` 通过。
- 未验证：Windows 真机自动更新、macOS 带 quarantine 双击、Android/iOS 未在本机编译且移动端未发版。

---

# 会话记录:M3.257(2026-12-28,v0.8.18..HEAD 二次复核)

## 改动

- 2 个只读审查代理对未发布区间 `v0.8.18..HEAD`（`e347983`、`2730380`、`f566047`、`32d01ab`）做二次复核:主进程/共享层 1 个、渲染层 1 个。**无 P0/P1/P2 发现,无代码改动。**
- 仅 3 条 P3（信息性,不改）:
  - `ssh.ts` `addForward` 的 `openRule` try/catch 在 `isValidForwardRule` 守卫后不可达（`in-use` 标签精度问题,与既有异步失败路径一致）。
  - `knownHostsImport.ts` 端口 22 候选含 `[host]:22`,与既有 `matchesHashedHost` 行为一致,撤销范围是 OpenSSH 超集（只会多撤销、不会多信任）。
  - `HostEditor` 丢弃 toast 把 invalid+duplicate 合并计数,与文案「无效或端口重复」一致。

## 验证

- 完整 vitest **128 文件 1137 通过 | 2 skip**;`tsc`(node)+`vue-tsc`(web)、`lint:i18n`、`check-esm-imports` 通过（审查代理执行）。
- 审查代理确认:撤销行计数单计且无消费方依赖旧值;`openForwards` 的 `opened` Set 不会把失败规则报成生效;远程规则 `remotePort` 生产方均保证有效;`moveTab` 四个边界方向正确;`normalizeForwards` 对 NaN/小数/超范围全部拒绝;新快捷键在终端键处理器里正确冒泡到窗口层;`host.fwDropped` toast 不受对话框关闭影响。

---

# 会话记录:M3.256(2026-12-28,标签移动快捷键)

## 改动

- 新增可改键动作 `moveTabLeft` / `moveTabRight`：Windows/Linux 默认 `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown`（Chrome/Firefox 移动标签惯例），macOS 默认 `⌘⇧←` / `⌘⇧→`（iTerm2 惯例;箭头键在 mac 上无 compose 风险,与 `⌥⌘→` 切换标签并存）。
- store 新增 `moveTabOffset(dir)`：活动标签移一格,端点循环;复用 `moveTab`（持久化 `persistTabs`),移动后 `setActive` 保持该标签活动。
- App.vue 挂 handlers（`onTerm` 守卫,与 close/reopen 同类）；`SettingsDialog` `DESC_KEY` 补两项；三语 `sck.moveTabLeft/Right`。
- README 快捷键表、CHANGELOG `[Unreleased]` Added 同步。

## 验证

- 新增 `stores/moveTab.test.ts`(3 项:右移保持活动、末位循环、单标签 no-op);`shortcuts.test.ts` 的「无重复绑定」断言覆盖新动作(PageUp/PageDown 与 mac 箭头都不与现有冲突),19 项通过。
- 完整 vitest **128 文件 1137 通过 | 2 skip**;`tsc`(node)+`vue-tsc`(web)、`lint:i18n`(桌面/手机/main)、`check:contrast`、`electron-vite build`+`check-esm-imports` 通过。

---

# 会话记录:M3.255(2026-12-28,端口转发规范化)

## 改动

- 新增 `src/shared/forwards.ts`:`isValidForwardPort` / `isValidForwardRule` / `forwardKey` / `normalizeForwards`(过滤非法端口与重复 `mode:localPort`,首个生效,invalid/duplicate 分开计数)。
- 修复链:主机编辑器允许键入超范围/小数端口(min/max 只约束步进器),旧版可持久化此类规则 → 连接时 `openRule` 里 `server.listen()` 同步抛 `ERR_SOCKET_BAD_PORT` → 连接 IIFE 未处理异常,转发静默失效且无任何提示。
- `HostEditor.save()` 与 `ForwardsPage` 保存分支都走 `normalizeForwards`,丢弃规则时 toast `host.fwDropped`(三语)。
- `ssh.ts` `openForwards`:监听端口非法的规则按绑定失败上报(不再逃逸);同 key 重复规则只开第一个;`openRule` 包 try/catch。`addForward`(IPC 边界)全量校验规则,`openRule` 同步抛错按 `in-use` 返回。
- 新增 `forwards.test.ts`(5 项);既有的 `forwardReview`/`round2Audit` 存根测试对无 `remotePort` 规则保持兼容(`openForwards` 只校验监听端口——只有它能让 `listen()` 抛错)。

## 验证

- 完整 vitest **127 文件 1134 通过 | 2 skip**;`tsc`(node) + `vue-tsc`(web)、`lint:i18n`、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 审查代理复核:确认 normalized 形状与旧过滤等价、toast 只发一次、`opened` Set 与 `waitForListen` 会话移除无冲突、真实 `portForwards` 生产方均带 `remotePort`;发现 ForwardsPage 保存分支漏规范化已补,`addForward` 的 `in-use` 归类精度问题记为 P3 可接受。

---

# 会话记录:M3.254(2026-12-28,v0.8.18 二次复核)

## 改动

- 2 个只读审查代理复核 `v0.8.17..v0.8.18`（`2a6eed5` 修复 + `a773c9b` 气泡移除），确认无 P0/P1;修复 3 个 P2/P3:
  - `knownHostsImport.ts` `revokedHostMatches`:裸主机名的 `@revoked` 仅匹配端口 22（镜像 `matchesHashedHost` 约定,非默认端口按 OpenSSH 需 `[host]:port`）。
  - `knownHostsImport.ts`:因撤销跳过的普通行不再重复计入 `skippedMarkers`（撤销行本身已计一次）。
  - 移除 `a773c9b` 后遗留的 `rail.hint` 三语文案（唯一消费者已删）。
- `CHANGELOG.md` 增加 `[Unreleased]` 段记录跟进项;测试断言同步（撤销行计数 2→1）。

## 验证

- 完整 vitest **126 文件 1129 通过 | 2 skip**;`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 发布资产校验（v0.8.18）:Release 非 draft/prerelease、标记 Latest,9 资产齐全;重新下载三件套 sha512 与 `latest.yml`/`latest-mac.yml` 一致、`SHA256SUMS-macos.txt` sha256 一致;zip 内 app 版本 `0.8.18`、`codesign --verify --deep --strict` 通过（adhoc）、`hdiutil verify` 通过、含 `sshcrypto.node`/`cpufeatures.node`;`releases/latest/download/latest.yml` 302 → v0.8.18。
- 审查代理附带确认:`StartScreen.vue` 重写除删除残留死文本外逐字节一致;HostRail 截断检测/定时器/可访问性无回归。

---

# 会话记录:M3.253(2026-12-27,v0.8.17 二次复核)

## 改动

- 2 个只读审查代理加人工复核 `v0.8.15..v0.8.17` 改动，修复确认问题：
  - `known_hosts` 导入按主机模式应用 `@revoked`（`@revoked bad.example.com` 不再误伤其他主机，`@revoked *` 或匹配主机时跳过同一 blob 的普通条目）；哈希主机匹配按 OpenSSH 规则小写化。
  - `ssh_config` 导入还原带引号的 `HostName` / `User` / `IdentityFile` / `ProxyJump` 及超时值；带反斜杠的转发端点不再导出/导入，避免与 OpenSSH 解析结果不一致。
  - `quietExec` 总超时计入跳板通道打开（30s）与代理握手（15s），跳板缺少 `readyTimeoutMs` 时按 `baseConfig` 默认 20s 计。
  - 快速连接端口改为严格十进制（拒绝 `1e2` / `0x16` / `22.`）。
  - 修复 `c39a796` 在 `StartScreen.vue` 的 `<script>` / `<style>` 外残留文本与 CRLF 行尾；去掉重复的跳板口令读取。
- 新增/更新回归测试：`knownHostsImport.test.ts`（哈希大小写、`@revoked` 作用域）、`sshConfigParse.test.ts`（引号值、反斜杠转发）、`sshConfigExport.test.ts`（引号值往返、反斜杠转发跳过）、`target.test.ts`（严格十进制端口）。

## 验证

- 完整 vitest **126 文件 1129 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。

---

# 会话记录:M3.252(2026-12-27,发布 v0.8.17)

## 改动

- 发布 `v0.8.17`:版本号、CHANGELOG 定版(`[0.8.17] - 2026-12-27`),包含移除连接时左上角悬停提示气泡的修复。
- 发布提交 `0162a23 chore: release 0.8.17`,annotated tag `v0.8.17` 已推送。
- 发现 `v0.8.16` 已提前发布但缺少 macOS 资产,且未包含本次气泡修复;已取消其排队中的 CI、删除该 Release 与 tag,改发 `v0.8.17`。

## 验证

- tag CI `52114009763` 的 `test-build`、`rust-core`、`release`(Windows)均成功;`release-mac` 排队未启动,已取消并改在本机 macOS arm64 构建上传。
- Release `v0.8.17` 非 draft / prerelease,为 **Latest**,9 个资产齐全:Windows exe + blockmap、macOS dmg/zip + 两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。
- 本机 macOS 产物校验:`verify-release-manifest.mjs` 通过;zip 内 `X-SSH.app` 版本 `0.8.17`、`codesign --verify --deep --strict` 通过(`Signature=adhoc`、`Sealed Resources ... files=129`),含 `sshcrypto.node`/`cpufeatures.node`;`hdiutil verify` 通过;sha256 写入 `SHA256SUMS-macos.txt`;`releases/latest/download/latest.yml` 与 `latest-mac.yml` 均指向 `0.8.17`。

---

# 会话记录:M3.251(2026-12-27,移除连接时左上角提示气泡)

## 改动

- `HostRail.vue`:主机行 `setRowTip` 不再为正常宽度的行设置通用「并排打开 (Shift+点击)」`title`,仅当地址或名称被截断时才显示完整文本;状态圆点移除原始 `stateOf` 英文 `title`。
- `TooltipLayer.vue`:新增 `dismiss()`,在 `pointerdown` 时立即收起提示并取消待显示定时器,但保留被悬停元素的 `title` 抑制状态(避免点击后原生提示接着弹出);`mouseout`/`blur` 仍由 `release()` 恢复。

## 验证

- 完整 vitest **126 文件 1123 通过 | 2 skip**;`tsc`(node) + `vue-tsc`(web)、`lint:i18n`(桌面/手机/main)、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。

---

# 会话记录:M3.250(2026-12-27,v0.8.15 二次复核)

## 改动

- 3 个只读审查代理加人工复核 `v0.8.14..v0.8.15` 改动，修复 8 个确认问题：
  - `known_hosts` 导入遇到 `!` 否定模式时跳过整行，不再导入 OpenSSH 实际拒绝的密钥。
  - 跳板机的保活/连接超时覆盖现在应用到 `connectJump`（一次性任务、后台探测、交互连接），探测总超时计入跳板超时。
  - 导出的带引号转发端点（含 `"` 或 `\`）在导入时正确去引号还原。
  - 主机栏折叠分组时移除该组已选主机；全部折叠时不再误显示「没有匹配的主机」。
  - 裸 IPv6 不再被 `:\d+$` 误判为显式端口，已保存 IPv6 主机在快速连接/起始页正确匹配与去重；地址显示与复制统一加方括号。
  - 分组折叠设置写入串行化并保留已确认值，较早失败的写入不会回滚较新的切换。
  - SSH 配置中空值的 `ServerAliveInterval` / `ConnectTimeout` 被忽略。
- 新增/更新回归测试：`knownHostsImport.test.ts`（否定模式）、`target.test.ts`（`hasExplicitPort`）、`sshConfigExport.test.ts`（引号端点往返）、`groupCollapse.test.ts`（并发失败回滚）。

## 验证

- 完整 vitest **126 文件 1123 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。

---

# 会话记录:M3.249(2026-12-27,发布 v0.8.15)

## 改动

- 将 0.8.14 之后累积的功能发布为 `v0.8.15`：版本号、CHANGELOG 定版（`[0.8.15] - 2026-12-27`）。
- 发布提交 `507ba05 chore: release 0.8.15`，annotated tag `v0.8.15` 已推送。

## 验证

- tag CI `52101797132` 四个 job 全绿：`test-build`、`rust-core`、`release`、`release-mac`（含整包 ad-hoc 签名校验、`latest-mac.yml` 校验）。
- Release `v0.8.15` 非 draft / prerelease，已标记为 **Latest**，9 个资产齐全。
- 重新下载校验：三件套大小与清单一致，`shasum -a 256 -c SHA256SUMS-macos.txt` 两行 OK；sha512(base64) 与 `latest.yml` / `latest-mac.yml` 一致；`releases/latest/download/latest.yml` 302 → `v0.8.15`；zip 内 `X-SSH.app` `codesign --verify --deep --strict` 通过（`Signature=adhoc`、`Sealed Resources ... files=127`、版本 `0.8.15`）；`hdiutil verify` 通过。

---

# 会话记录:M3.248(2026-12-27,命令面板标签操作)

## 改动

- 命令面板新增「复制当前标签页」（`store.duplicate`）与「关闭当前标签页」（`store.closeTabSafe`，遵循关闭确认）。
- 三语 i18n、README/CHANGELOG 更新。

## 验证

- 完整 vitest **126 文件 1119 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 独立审查代理复核，修复「复制当前标签页」关键词缺少「当前」导致按显示标题无法搜索的问题。

---

# 会话记录:M3.246(2026-12-27,终端右键菜单重连)

## 改动

- 终端右键菜单新增「重新连接」项，通过 `paneBySession` 找到当前窗格并调用 `store.reconnect(pane.id)`；对已断开但保留 `sshSessionId` 的窗格同样可用。
- README/CHANGELOG 更新。

## 验证

- 完整 vitest **126 文件 1119 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。

---

# 会话记录:M3.245(2026-12-27,批量连接所选主机)

## 改动

- 主机栏多选操作条新增「连接所选」：筛选未保存密码的密码主机并提示跳过数量，其余主机并行 `open(h, false)` 各开一个标签页；操作条 `flex-wrap: wrap` 适配窄宽度。
- 三语 i18n 新增 `rail.connectSelected` / `rail.bulkNeedsPassword`，README/CHANGELOG 更新。

## 验证

- 完整 vitest **126 文件 1119 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。

---

# 会话记录:M3.244(2026-12-27,终端搜索正则表达式)

## 改动

- 终端搜索栏新增 `.*` 正则开关（`aria-pressed`），使用 xterm SearchAddon 的 `regex` 选项；正则模式固定区分大小写并禁用 `Aa`，避免 SearchAddon 在大小写不敏感路径 lower-case 整个模式把 `\D`/`\S`/`\W`/`\B` 语义反转。
- 非法正则时输入框/计数标红并清除装饰、选区与计数，不调用搜索插件；空查询清空时同样清除选区。
- 三语 i18n 补充 `term.regexTip` / `term.regexInvalid` / `term.regexCaseTip`，README/CHANGELOG 更新。

## 验证

- 完整 vitest **126 文件 1119 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 独立审查代理复核，修复大小写不敏感正则转义损坏、非法正则残留选区、缺少 `aria-pressed` 3 个问题，以及正则开关关闭后错误保留区分大小写状态的问题（有效大小写仅在正则开启时强制为 true，不覆盖用户的字面搜索 `Aa` 偏好）。

---

# 会话记录:M3.243(2026-12-27,主机分组折叠)

## 改动

- `sessions` 新增 `collapsedGroups: string[]`，初始化从设置读取，`setGroupCollapsed(name, collapsed)` 写入并失败回滚；`collapsedGroups` 加入 `RENDERER_SETTABLE_KEYS`。
- HostRail 分组标题可点击或键盘 Enter/Space 折叠/展开（`onGroupKey` 带 `isImeKey` 守卫，避免中文输入法提交 Enter 误触）；折叠时隐藏组内主机，搜索时强制展开；拖拽/移动到折叠分组（含未分组）会自动展开目标分组；补充 caret 图标、focus-visible 与折叠样式。
- 未分组分组使用稳定键 `''`（不随界面语言变化）；`isCollapsed` 遵守 `showHeads`（只剩未分组时不隐藏主机）；`visibleOrder` 排除折叠分组，空过滤框 Enter 不会打开隐藏主机；行菜单「移出分组」也自动展开未分组。
- 新增 `groupCollapse.test.ts`（3 项：折叠/展开持久化、写入失败回滚、未分组稳定键）。

## 验证

- 完整 vitest **126 文件 1119 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 修复全量测试暴露的 settings 白名单与 Enter IME 守卫两条约束；独立审查代理复核发现 4 个折叠边界问题（隐藏主机可被 Enter 打开、未分组本地化键、无标题时全部隐藏、移入折叠未分组不展开）并已全部修复。

---

# 会话记录:M3.242(2026-12-27,主动断开当前面板)

## 改动

- `sessions.disconnectPane(paneId)`：仅对已连接窗格生效，取消自动重连定时器、`retireSession`、清延迟/转发标记、调用主进程 `ssh.disconnect`，保留 `sshSessionId` 与终端输出并把状态置为 `closed`（显示会话已关闭横幅），必要时关闭广播并持久化标签。
- 终端右键菜单新增「断开连接」（非 connected 禁用），命令面板新增「断开当前面板」（仅 connected 显示），三语 i18n。
- 修复命令面板执行断开后横幅未获焦点：`bannerShown` watcher 改为 `nextTick` 后再检查 overlay 并聚焦，避免同 tick 的 palette overlay 阻止聚焦。

## 验证

- 新增 `disconnectPane.test.ts`（2 项：保留 id/清转发与延迟/重复调用无操作；取消定时器并关闭广播）。
- 完整 vitest **125 文件 1116 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 独立审查代理复核，修复 P3 焦点时序问题。

---

# 会话记录:M3.241(2026-12-27,重连当前面板快捷键)

## 改动

- 新增可改键快捷键 `Mod+Shift+R`（设置 → 快捷键 → 连接与标签）与命令面板「重新连接当前面板」，调用 `store.reconnect(activePane.id)` 断开并重建当前焦点窗格会话。
- 同步 `SettingsDialog` 动作描述映射与三语 i18n，README 快捷键表补充。

## 验证

- 完整 vitest **124 文件 1114 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。

---

# 会话记录:M3.240(2026-12-27,OpenSSH 端口转发导入/导出补全)

## 改动

- `buildSshConfig` 导出 `portForwards`：`LocalForward` / `RemoteForward` / `DynamicForward`；空远端主机写 `127.0.0.1`，IPv6 端点自动加方括号，跳过非法端口/空白主机。
- `parseSshConfig` 新增 `RemoteForward`、`DynamicForward` 解析，支持 `[bind:]port` 监听地址与 `[IPv6]:port` 端点（解析后去方括号），`Host *` 默认块仍不继承转发规则。
- 补充导出/解析/往返测试（`sshConfigExport.test.ts` 16 项、`sshConfigParse.test.ts` 14 项）。

## 验证

- 完整 vitest **124 文件 1114 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过；`ssh -G -F` 实测导出配置可被 OpenSSH 解析。
- 独立审查代理复核，修复转发端点中引号/反斜杠未转义导致整份配置被 ssh 拒绝的问题（现经 `quoteConfigValue` 转义）。

---

# 会话记录:M3.239(2026-12-27,终端输出复制与保存)

## 新增

- 终端右键菜单新增「复制全部输出」与「保存输出…」：读取 xterm 当前回滚缓冲区 + 可视区域，合并软换行（`translateToString(true)` 仅去除 NULL 填充格、保留真实空格与宽字符换行）、去掉尾部空行；保存通过主进程系统保存对话框写入 `.txt`/`.log`（32 MB 上限），不依赖会话日志。
- 剪贴板写入 IPC 改为返回是否成功（2,000,000 字符上限）；终端复制/全选/OSC 52/鼠标释放复制、历史复制、主机复制地址、SFTP 复制路径失败时提示，不再静默成功。
- 终端保存错误使用 `mainErrorOr` 本地化，并补充 `file-too-large` 映射。

## 验证

- 新增 `terminalBuffer.test.ts`（6 项）与 `releaseCopy.test.ts` 拒绝写入用例。
- 完整 vitest **124 文件 1108 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 独立审查代理复核，修复软换行宽字符填充格、剪贴板静默失败、保存错误本地化 3 个问题。

---

# 会话记录:M3.238(2026-12-27,持续迭代总结)

## 本轮新增/完善（均在 `main`，未发版）

- `e71df91` 实时输入广播（按标签页）：状态栏/命令面板/`Mod+Shift+B`，只广播用户输入，自动回复留在原窗格。
- `80dae36` 导入 OpenSSH `known_hosts`：安全设置合并指纹，支持明文/`[host]:port`/哈希条目（匹配已保存主机），跳过标记/通配符/无效行。
- `7f67f4a` 单主机保活/连接超时覆盖：主机编辑器网络页、主进程连接/一次性连接/后台探测均生效，ssh config 导入导出同步。
- `98f38e2` 重新打开关闭的标签页：`Mod+Shift+T`/命令面板，最近 10 个内存快照，锁定清空。
- `070c1e5` 批量重连失败面板：命令面板一次重连所有失败/已关闭窗格，走 `reconnect()` 清理旧 session。
- `4a4ae20` 复制主机地址 + IPv6 快速连接：主机菜单复制 `user@host[:port]`，`parseTarget`/`formatTarget` 支持括号/裸 IPv6 与 zone。
- `3f55b01` 裸 IPv6 在主机栏也给出快速连接建议。

## 验证

- 完整 vitest **123 文件 1101 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 远端 `main` 已同步到 `3f55b01`；`80dae36`/`7f67f4a`/`98f38e2`/`070c1e5` 的 main CI 成功；`3f55b01` 的 `test-build`/`rust-core`/`release` 成功，`release-mac` 仍排队。
- 未发版（`v0.8.14` 仍为 Latest）；未做真机 GUI 点击验证。

---

# 会话记录:M3.237(2026-12-27,主机地址复制与 IPv6 快速连接、known_hosts 默认路径)

## 功能/完善

- 主机栏右键菜单新增「复制地址」，复制 `user@host[:port]` 并 toast 结果；IPv6 主机自动加方括号（`user@[2001:db8::1]:2222`）。
- 快速连接解析器 `parseTarget` 支持 `[IPv6]`、`[IPv6]:port`、`user@[IPv6]:port` 与裸 IPv6；用 `URL` 校验真实 IPv6 语法（支持 IPv4 尾段与 `%zone`，拒绝 `[1:2:3]`、`[::::]`、`12:30:45`）；新增 `formatTarget` 供 HostRail/StartScreen 生成快速连接种子与复制地址，避免 IPv6 方括号丢失导致端口误判；HostRail 对裸 IPv6 也视为明确地址给出快速连接建议。
- known_hosts 导入对话框在 `~/.ssh/known_hosts` 存在时默认定位到该文件。
- 复核发现并修复：复制地址最初未给 IPv6 加括号；快速连接种子格式化会剥掉方括号导致非 22 端口 IPv6 被误解析；IPv6 字符正则过宽/过窄（接受非法字面量、拒绝 IPv4 尾段与 zone）。

## 验证

- `target.test.ts` 扩到 14 项（IPv6 括号/裸地址/IPv4 尾段/zone/非法语法/formatTarget 往返）；新增复制地址与默认路径文案。
- 完整 vitest **123 文件 1101 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 未做真机 GUI 点击验证；未发版。

---

# 会话记录:M3.236(2026-12-27,新增批量重连失败面板)

## 功能

- 命令面板新增「重连所有失败面板」：统计所有标签页中状态为 `error` 或 `closed` 的窗格，逐个走 `reconnect()` 路径重连（取消挂起定时器、清理旧 session id、必要时发送 exit），应用锁定时不执行并提示。
- 面板动作仅在存在失败/已关闭窗格时出现，副标题显示数量，执行后 toast 提示开始重连数量。

## 复核

- 审查代理发现并修复：`reconnectFailedPanes` 原先直接调用 `runConnect`，干净关闭（`exit`）的窗格仍保留旧 `sshSessionId`，重连失败时终端仍盖在错误卡片上；现改为调用 `reconnect(pane.id)`，并补测试断言旧 id 被清理、失败后显示 error 状态。

## 验证

- 新增 `stores/reconnectFailed.test.ts`（2 项：跨标签重连失败/关闭窗格、锁定时不执行）。
- 完整 vitest **123 文件 1096 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 未做真机 GUI 点击验证；未发版。

---

# 会话记录:M3.235(2026-12-27,新增重新打开关闭的标签页)

## 功能

- 关闭标签页（含 `closePane` 关闭最后一个窗格、关闭其他/全部）时把标签快照压入运行时栈 `closedTabs`（最多 10 个，最新在后）；快照保留标题、分屏布局树、活动窗格索引、窗格参数与 SFTP 目录，运行时保留快速连接密码/口令（仅内存；应用锁定 `loadLockStatus`/`lockNow` 时清空）。
- 快捷键 `Mod+Shift+T`（设置里可改键）或命令面板「重新打开关闭的标签页」弹出最近关闭的快照，经 `restoreTabsFrom` 重新分配 pane/tab id、切到该标签页、关闭 SFTP 全屏视图并重新连接各窗格；空栈时提示没有可重新打开的标签页。
- 复核发现并修复：`reopenClosedTab` 未清 `sftpFull`，重连成功后会被展开的 SFTP 全屏视图替换掉终端；现已在切换前清零并补测试。

## 验证

- 新增 `stores/reopenTab.test.ts`（4 项：关闭/恢复新 id、关闭最后窗格、栈顺序与空栈、上锁清空快照）与快捷键断言。
- 完整 vitest **122 文件 1094 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 未做真机 GUI 点击验证；未发版。

---

# 会话记录:M3.234(2026-12-27,新增单主机保活/连接超时覆盖)

## 功能

- 主机编辑器「网络」页新增「保活间隔」与「连接超时」两项：留空跟随全局设置，保活间隔 0 表示关闭该主机保活；保存时按 0–600 / 1–300 秒夹取，非法输入视为跟随全局。
- `Host` 新增可选 `keepaliveSec` / `connectTimeoutSec`；`shared/hostTiming.ts` 提供 `clampHostTiming`、`resolveKeepaliveMs`、`resolveConnectTimeoutMs`（主进程与编辑器共用）。
- 主进程在普通 `ssh:connect`、发布/撤销公钥的一次性连接（`withTempHosts`）、后台 OS 探测（`quietParams`）应用主机覆盖；`quietExec` 把 `keepaliveMs` / `readyTimeoutMs` 传给 `baseConfig`，未显式指定总超时时用 `max(20s, readyTimeoutMs + 5s)`，显式 `timeoutMs` 仍优先。
- OpenSSH 配置导入/导出同步：导出写 `ServerAliveInterval` / `ConnectTimeout`，导入解析同名关键字（0–600 / 1–300，首值优先，支持 `Host *` 默认）并映射到 `Host`。

## 复核

- 审查代理发现并修复：`quietExec` 原来忽略 `quietParams` 附带的 `keepaliveMs` / `readyTimeoutMs`（仍用固定 12s/20s），现已传入并同步总超时；补 `hostTiming`、ssh config 解析/导出测试。

## 验证

- 完整 vitest **121 文件 1090 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 未做真机 GUI 点击验证；未发版。

---

# 会话记录:M3.233(2026-12-27,新增 OpenSSH known_hosts 导入)

## 功能

- 设置 → 安全 → 主机密钥新增「导入 OpenSSH known_hosts」：主进程用系统文件选择器读取文件（最多 8 MB），解析后合并进 `known_hosts.json`，不删除已有指纹；`known_hosts.json` 损坏时拒绝写入。
- 解析器 `src/main/knownHostsImport.ts` 支持明文 `host`、`[host]:port`、逗号多主机与 `|1|salt|hash` 哈希条目；哈希条目用 HMAC-SHA1 只匹配已保存主机（支持默认端口 `host`/`[host]:22` 与非常用端口 `[host]:port`），跳过 `@cert-authority`/`@revoked`、通配符/否定模式与无效行并统计跳过数量；指纹为 key blob 的 SHA-256 hex，与 ssh2 `hostHash:'sha256'` 一致。
- `KnownHosts.merge` 保留已有指纹与 `firstSeen`，只追加新指纹；`knownHosts:import` IPC 只由主进程打开文件选择器（渲染层不能传路径），预加载/共享类型同步。
- 二次复核发现并修复：8 MB 超限/非文件使用独立错误码与专门文案（不再误用 2 MB 编辑器限制提示）；同一行多个非法主机 token 不再重复计入 skippedInvalid。

## 验证

- 新增 `main/knownHostsImport.test.ts`（5 项）、`knownHosts.test.ts` 补 merge 测试（12 项）。
- 完整 vitest **120 文件 1082 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 未做真机 GUI 点击验证；未发版。

---

# 会话记录:M3.232(2026-12-27,新增实时输入广播（按标签页）)

## 功能

- 分屏多主机时，可对当前标签页开启「输入广播」：在一个窗格输入的文字、快捷键和粘贴会同时发送到本标签页所有已连接窗格；终端自动回复（DA、光标位置、鼠标/焦点报告）与 IME 异步删除等非用户输入不广播，只留在原窗格。
- 入口：状态栏「广播」按钮、命令面板「开启/关闭输入广播（当前标签页）」、快捷键 `Mod+Shift+B`（可在设置 → 快捷键改键）。
- 状态显示：标签页与分屏窗格标题显示广播标记，状态栏按钮高亮，开启/关闭有 toast；少于两个已连接窗格时不允许开启（状态栏隐藏、命令面板不提供）；窗格断开/错误/关闭/布局替换后自动关闭；广播状态下多行粘贴确认会明确提示将同时粘贴到几个窗格。
- 纯规则拆在 `lib/broadcast.ts`（`isBroadcastInputEvent` / `connectedSessionIds` / `broadcastInputTargets`）；`imeBridge` 透传 DOM 事件类型，IME 提交标记 `ime`，xterm 定时器触发的 IME 删除（`DEL` 且无 DOM 事件）同样标记为用户输入；`TerminalView` 改为经 `store.sendInput` 路由。
- 二次复核发现并修复两点：IME 异步删除在广播模式下只发到原窗格（已把 timer `DEL` 标记为 `ime`）；命令面板在只有一台已连接窗格时仍显示广播动作（已改为与状态栏一致的已连接数判断）。

## 验证

- 新增 `lib/broadcast.test.ts`（8 项）、`stores/broadcastInput.test.ts`（6 项）、`components/broadcastWiring.test.ts`（4 项）；`shortcuts.test.ts` 补 `broadcast` 默认键断言。
- 完整 vitest **119 文件 1076 通过 | 2 skip**；`tsc`(node) + `vue-tsc`(web)、`lint:i18n`（桌面/手机/main）、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 未做真机 GUI 点击验证（本机 Electron 依赖目录是 Windows 版，无桌面交互测试环境）；未发版。

---

# 会话记录:M3.231(2026-12-27,离线提示误报修复 + 整个顶栏着色;v0.8.14 已发)

## 用户报告

- 截图显示顶栏出现「网络已断开，离线中」,但实际有外网、SSH 会话正常(45 ms / 52s);用户要求离线时整个顶栏都应着黄色,而不是单独一条横幅。
- 原因:离线状态直接取 Chromium 的 `navigator.onLine`,它跟随 Windows NLA 的「Internet 连接」判定,代理/VPN/NCSI 受限时会误报 `false`;旧实现只在标签栏上方插入一条独立 `.offline-banner`。

## 修复

- 新增 `src/shared/network.ts` 的 `hasActiveNetworkInterface`:主进程通过 `os.networkInterfaces()` 检查是否存在非 loopback、非 APIPA(`169.254/16`)、非 IPv6 link-local(`fe80::/10`)的接口;`navigator.onLine === false` 时用 IPC `app:networkStatus` 复核,任一来源在线即不显示离线。
- 离线期间(或 Chromium 持续报告离线时)每 5 秒复核一次,即使没有 `online`/`offline` 事件也能从误报或后续真实断网中恢复;`powerMonitor` 唤醒时同样复核;离线 toast 去重。
- 移除 `.offline-banner`;离线时 `HostRail` 顶栏、`TabBar`、当前活动标签页、Windows 标题栏按钮区域统一使用 `--warn` 25%/35% 混色;离线文案内嵌到标签栏拖拽区,预留弹性空间并在窄窗口省略(带 `title`),不再被多标签挤成 0 宽。
- 离线顶栏将 `--text-dim`/`--text-faint` 向 `--text` 混合、生产标记使用 `--text`,25%/35% 黄底上最小对比度 5.11:1(满足 AA 4.5:1);Windows 标题栏按钮颜色由主进程 `offlineBarColor` 使用同一混色公式(`mixHex`)同步。
- 提交:`5027867`(初版)、`bf1b506`(二次复核修复)、`e6ca344`(`chore: release 0.8.14`);tag `v0.8.13` 已删除,`v0.8.14` 已推。

## 二次复核

- 两个只读审查代理复核 `5027867`:确认并修复了离线标签被多标签挤成 0 宽、离线顶栏次级文字对比度不足(最低 2.77:1)两个问题;同时自查修复 Chromium 持续报离线时轮询被提前停止、IPv6 link-local 仅排除 `fe80:` 未覆盖 `fe90::`–`febf::` 两个问题。
- 修复后重新计算对比度:暗色/亮色离线栏与活动标签上最小 5.11:1;`check-contrast` 通过。

## 验证

- `tsc`(node)+ `vue-tsc`(web)、`lint:i18n`(桌面/手机/main)、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 完整 vitest **116 文件 1058 通过 | 2 skip**(新增 `network.test.ts`、`dim.test.ts` `mixHex` 用例)。
- 本机实跑 `hasActiveNetworkInterface(os.networkInterfaces())` 返回 `true`。
- 未验证:Windows 真机离线/在线切换、Windows 标题栏按钮实际观感;macOS 带 quarantine 双击;Android/iOS 未编译。

## 发版(v0.8.14,2026-12-27)

- tag CI run `52006960213`:`test-build`、`rust-core`、`release`(Windows)成功;`release-mac` 因 GitHub `macos-26` runner 排队被取消两次(每次约 15 分钟,非代码问题)。
- 改为本机 macOS arm64(Xcode 27.3、Node 22.24.0)执行 `npm rebuild ssh2 cpu-features` 后本地构建 dmg/zip;校验:zip 内 app `codesign --verify --deep --strict` 通过(`Signature=adhoc`、`Sealed Resources ... files=129`、含 `sshcrypto.node`/`cpufeatures.node`),`verify-release-manifest.mjs` 通过,`hdiutil verify` 通过,sha256 写入 `SHA256SUMS-macos.txt`。
- 手动上传 6 个 macOS 资产到 Release `v0.8.14`;Release 非 draft/prerelease,已标为 **Latest**,9 个资产齐全:
  - `X-SSH-Setup-0.8.14.exe` 81,794,933 B
  - `X-SSH-0.8.14-arm64.dmg` 101,629,802 B
  - `X-SSH-0.8.14-arm64-mac.zip` 98,157,439 B
  - 两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`
- 校验:`releases/latest/download/latest.yml` 与 `latest-mac.yml` 均 302 → `v0.8.14`;`latest.yml`/`latest-mac.yml` 中 size 与 sha512 和本地产物一致;`SHA256SUMS-macos.txt` 两行 sha256 与本地一致。
- 未验:Windows 真机 `0.8.12 → 0.8.14` 自动更新;打包后的 macOS app 在带 quarantine 的浏览器下载场景实机双击。

---

# 会话记录:M3.230(2026-12-27,全面修复提交、v0.8.12 发布与校验)

## 提交与发布

- 审查修复提交 `e9b1d20`(`fix: 全面审查并修复连接、转发、主锁、密钥与移动端问题`,47 文件,+1381/-331),只包含本次审查修复;工作区原有 249 个 CRLF 级差异文件与未跟踪的 `pelican-bicycle.html` 未动。
- 版本提交 `d1aef94`(`chore: release 0.8.12`):`package.json` / `package-lock.json` 0.8.12,CHANGELOG `[Unreleased]` 改为 `[0.8.12] - 2026-12-27`。
- `e9b1d20`、`d1aef94` 已推 `origin/main`;annotated tag `v0.8.12`(`c15a30c`)已推。
- CI tag run `51990721887` 四个 job 全绿:`test-build`、`rust-core`、`release`、`release-mac`(macOS job 18:47:49Z–18:50:06Z,含整包 ad-hoc 签名校验与 `latest-mac.yml` 校验)。
- Release `v0.8.12` 非 draft/prerelease,已标为 Latest;9 个资产齐全:`X-SSH-Setup-0.8.12.exe` 81,793,920 B、`X-SSH-0.8.12-arm64.dmg` 100,229,913 B、`X-SSH-0.8.12-arm64-mac.zip` 100,200,484 B、两个 blockmap、`latest.yml`(341 B)、`latest-mac.yml`(503 B)、`SHA256SUMS-macos.txt`(182 B)。
- 从 GitHub 重新下载校验:三件套大小与两份清单一致,`shasum -a 256 -c` 两行 OK,sha512(base64) 与 `latest.yml`/`latest-mac.yml` 完全一致;`releases/latest/download/latest.yml` / `latest-mac.yml` 均 302 → `v0.8.12`;zip 内 app `codesign --verify --deep --strict` 通过(`Identifier=com.wyatt.ssh`、`Signature=adhoc`、`Sealed Resources ... files=127`),Info.plist 版本 0.8.12;`hdiutil verify` 校验 dmg 通过。
- 未验:Windows 真机 0.8.11 → 0.8.12 自动更新;打包后的 macOS app 在带 quarantine 的浏览器下载场景实机双击;Android/iOS 未在本机编译,移动端未发版。

---

# 会话记录:M3.229(2026-12-26,全项目只读审查 + 全面修复;v0.8.12 已发)

## 审查方式

- 8 个并行只读审查代理(桌面主进程 SSH/工具模块、主进程 IPC/安全边界、渲染层状态与 lib、Vue 组件、Rust core+FFI、Android、iOS、构建/发布配置)+ 逐条读源码复核;工作区原有 CRLF 差异未动。
- 修复清单与逐条说明见 `CHANGELOG.md` `[Unreleased]`。所有确认的问题都按根因修复,并给 X11 回退 cookie、KeyManager 保留名补了回归断言。

## 主要修复

- **主进程/安全**:打包下载目录授权 + `walkError`;延迟 `onConnect` 写已关闭流崩溃;0 字节断点下载 EEXIST;`execRemote` 超时通道泄漏/输出上限;X11 回退 cookie 可被客户端读到;`pipeStream` 背压取消挂起;转发/连接边界(`pendingRemoteForwards` 超时清理、`safeForwardOut/In` 单次回调、`partialDownloads` 清理与上限、`connect-timeout` transient);可执行文件授权集合(editor/openers/openWith)+ 危险扩展名拦截;保存对话框 `defaultPath` 清洗;`isAppUrl` 精确校验 + IPC 发送者 URL 校验;`userVerify:status` 发送者校验;`readBinaryFile` 流式封顶;`KeyManager` id 校验与导入大小上限;托盘/窗口清理生命周期。
- **渲染层**:启动事件监听提前到首次 await 前;`runConnect` 捕获 IPC 拒绝;多窗格转发删除归属(含克隆临时规则副本),主进程仅在 `removed:true` 时写删除审计;`latency`/`compare` 清理与主题回滚;SFTP 续传/历史按主机隔离;`TextEditor` 保存快照;命令面板密码清空;HostEditor 重复跳板机选项;SettingsDialog 重复 toast;SftpDrawer 对话框聚焦/Enter/错误文案/重复 toast;PermDialog/SnippetVarsDialog 按钮 Enter。
- **移动端**:Rust 覆盖上传拒绝目录目标、核心禁用 OSC 52;Android 加锁主机编辑后重新封存并清明文、重连保留错误分类并在取消/reattach 失败时释放 transport、SAF 上传名 `localSafe`、dev 入口仅调试包;iOS `HostStore.save` 失败回滚 Keychain、`delete` 返回结果、终端手势扣除折叠偏移、leaving 时禁命中、Info.plist 版本变量。
- **文档**:`docs/signing.md` 同步当前 NSIS/签名配置;CI 的 Electron/esbuild 校验错误文案指向 `package.json` 的 `allowScripts`(npm 12+ 的安装脚本白名单,已保留)。

## 二次复核(同日)

- 4 个只读复核代理逐段审阅本次 diff(忽略 CRLF),确认并修复:
  - Android `Sessions.kt` 重连重构丢失 `result` 导致编译失败/错误分类丢失(同时补 `Session`/`Shell` 导入,取消与 reattach 失败均释放新 transport)。
  - `allowScripts` 是 npm 12+ 的安装脚本白名单,首次复核误删,已原样恢复;CI 错误文案改为 `package.json allowScripts`。
  - `revealHistory` 的 `path-invalid` 不再本地化:在 `sftpErrorText` 补 `path-invalid`/`file-too-large` 映射。
  - 并发 `setPref` 回滚竞态:加请求序号与 `confirmedPref`,失败(含 IPC 异常)回到最后一次确认值。
  - 旧版无归属历史/上传条目操作被隐藏:恢复显式操作;上传/下载/历史补 `hostKey`(快速连接)与 session→owner 缓存,旧条目仍可续传;修正续传成功计数。
  - `closePane`/`applyLayoutPreset` 补清理 `latency`。
  - 设置页手工输入 opener 路径流程被授权校验打断:新增 opener 改为原生选择器选程序;危险扩展名补充 `.py/.pyw/.scf/.cpl/.msc` 等与 Windows 尾随点/空格、ADS 冒号;脚本宿主/启动器/解释器拒绝作为 editor/opener。
  - `openRemoteForward` 超时后迟到回调可能清掉新预约/停掉新监听:预约改为 token Map,仅清理自己且仅当端口未被新规则占用。
  - X11 回退文件:修复 `readLocalX11Cookie` 回退读取导致 `ensureXauthority` 二次调用返回损坏主文件;回退文件改为主 Xauthority 同目录 sibling(`${primary}.xssh-alt-${display}`),不再用共享 tmpdir 可预测路径。

## 验证

- `tsc`(node)+ `vue-tsc`(web)通过;`lint:i18n`(桌面/手机/main)、`check:contrast`、`electron-vite build` + `check-esm-imports` 通过。
- 完整 vitest **115 文件 1053 通过 | 2 skip**(含 KeyManager 保留名/导入坏 `.pub`/加密密钥坏 `.pub`/稳定排序测试、X11 回退 cookie 断言、sftpError 映射、主锁并发/epoch/串行化测试、远端转发超时/取消/迟到回调测试、连接超时/迟到 shell 测试)。
- Rust: `cargo test --workspace` 71 通过 + 1 通过(live 测试 7 ignored),`cargo clippy --workspace --all-targets -- -D warnings` 通过。
- 未验证:本机没有 Android SDK/gradle、iOS `Core/XSSHCore.xcframework` 未构建,所以 Android Kotlin 与 iOS Swift 改动未编译(二次复核时人工核对了 Android 导入/类型);未在 Windows/macOS 真机运行;未发版。

## 全面修复补充(同日)

- 对照 `docs/reviews/REVIEW_DGX2_B.md` 逐条复核旧审查遗留:F7/F10/F11/F13 及 F4 收尾修复:
  - `validatePublicKey` 放宽空白/证书/`ssh-dss` 并统一规范化为 `type blob [comment]`;导入时合法 `.pub` 格式不再误删私钥,坏 `.pub` 在无口令时派生公钥、加密密钥时明确失败(不再静默留下无法发布/撤销的密钥),`publicKey()` 对损坏 `.pub` 回退派生;密钥列表同 mtime 按 id 稳定排序。
  - `MasterLock` 并发相同口令共享一次 scrypt;epoch 变化不计失败/退避;`setPassphrase`/`forget` 串行化并隔离 `settingPassphrase` 期间的 verify,避免内存与落盘锁状态分叉。
  - 连接结果新增 `openedForwards`,状态栏/转发页只统计实际绑定成功的规则;绑定失败的临时规则也可移除;临时规则行会汇总并清理被 split/duplicate/layout 克隆到其他窗格的副本。
  - `closeForwards` 取消本会话在途远端转发预约,超时/取消后的迟到回调按 token 判定,且仅当存在活跃 handler 时才跳过 `unforwardIn`;补 F4/F12 回归测试(`forwardReview`、`connectTimeout`)。
  - 移除渲染层已失效的 `connLog.push` 写入(主进程 `SshManager` 审计已覆盖传输/转发;`removeForward` 仅在 `removed:true` 时写删除审计)。
  - 原生可执行授权集合改为共享初始化 Promise,避免并发首次读取时丢失刚通过选择器加入的授权。
- 验证:完整 vitest **115 文件 1053 通过 | 2 skip**;typecheck(node/web)、i18n lint、contrast、electron-vite build + ESM 检查通过;Rust `cargo test --workspace` 71 + 1 通过(7 ignored),clippy `-D warnings` 通过。

---

# 会话记录:M3.228(2026-12-26,macOS 安装包 Gatekeeper 报「已损坏」修复;v0.8.11 已发)

## 根因(用户报告 macOS 安装包损坏)

- 下载 0.8.10 的 `X-SSH-0.8.10-arm64.dmg` 校验：`hdiutil verify` 通过，文件本身没坏。
- 挂载后 `codesign --verify --deep --strict X-SSH.app` 报 `code has no resources but signature indicates they must be present`；`codesign -dv` 显示 `Signature=adhoc flags=0x20002(adhoc,linker-signed)`、`Info.plist=not bound`、`Sealed Resources=none`。即只有 Electron 可执行文件自带的 linker ad-hoc 签名，整个 App 包没有签名/封印。
- 原因：`.github/workflows/ci.yml` 的 `release-mac` 设了 `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`，且 `package.json` 的 `build.mac` 没有显式 `identity`；electron-builder 26 没有自动 ad-hoc 回退，直接跳过签名。App 的 Info.plist/资源在打包时被改写后，linker 签名失效，带 `com.apple.quarantine` 的下载被 Gatekeeper 判为「已损坏，应该将它移到废纸篓」。0.8.9 同样存在（已下载对比确认）。
- 临时绕过（0.8.10 及更早）：`xattr -dr com.apple.quarantine /Applications/X-SSH.app`（README 已写明）。

## 修复

- `package.json` `build.mac` 增加 `identity: "-"` + `hardenedRuntime: false`（显式整包 ad-hoc 签名；ad-hoc + hardened runtime 会拒绝 Electron 框架，所以必须关）。
- `release-mac` 新增 `Verify macOS app signature`：解压 zip，`codesign --verify --deep --strict`，并断言 `Signature=adhoc` 与 `Sealed Resources`。
- README macOS 一节改为「ad-hoc 签名、未公证」，区分 0.8.11 起与 0.8.10 及更早；`scripts/build-mac.mjs` 注释同步。
- 本机 `node scripts/build-mac.mjs --publish never` 验证：签名日志 `identityName=-`，zip 内 app `codesign --verify` 通过，`Signature=adhoc`、`Sealed Resources ... files=14`，dmg checksum VALID。

## 发版(v0.8.11,2026-12-26)

- 提交 `0a3164d`（含版本 0.8.11 / CHANGELOG `[0.8.11]` / README / CI / build-mac 注释）；annotated tag `v0.8.11`(`4434e64`)已推送。
- CI tag run `51833433496`：attempt 1 的 `release-mac` 在 macos-26 排队 15 分钟后被 GitHub 取消（`runner_name=""`、steps 0，同批 main run 的 release-mac 成功；与代码无关）；`gh run rerun --failed` attempt 2 全绿（test-build / rust-core / release / release-mac，含新增 Verify macOS app signature）。
- Release `v0.8.11` 非 draft/prerelease，已标为 Latest；9 个资产齐全：`X-SSH-Setup-0.8.11.exe` 81,790,382 B、`X-SSH-0.8.11-arm64.dmg` 100,243,092 B、`X-SSH-0.8.11-arm64-mac.zip` 100,196,648 B、两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。
- 从 GitHub 重新下载校验：sha512/size 与两份清单一致，`shasum -a 256 -c` 两行 OK；zip 内 app `codesign --verify --deep --strict` 通过，`Identifier=com.wyatt.ssh`、`Signature=adhoc`、`Sealed Resources ... files=127`；`releases/latest/download/latest.yml` / `latest-mac.yml` 均 302 → `v0.8.11`。
- 未验：Windows 真机 0.8.10 → 0.8.11 自动更新；打包后的 macOS app 在带 quarantine 的浏览器下载场景实机双击（已用 codesign 验证整包签名有效）。

---

# 会话记录:M3.227(2026-12-26,桌面端界面细节全面审查与打磨;v0.8.10 已发)

## 做了什么(细节见 CHANGELOG [0.8.10])

- **最严重的实机缺陷**:`TerminalView` 的 `urlRegex` 带 `gi` 标志,而 `@xterm/addon-web-links@0.11` 的 `WebLinkProvider.computeLink` 会执行 `new RegExp(regex.source, (regex.flags || '') + 'g')` → `gig` 非法标志,每次终端链接扫描都抛 `SyntaxError`(控制台连续异常、URL 链接完全失效)。抽出无 `g` 的 `lib/terminalLinks.ts` + `terminalLinks.test.ts`(3 条)。
- **端口转发弹窗(状态栏徽标打开)**:原来只读 `activePane.params.portForwards`(临时规则),主机保存的转发规则已运行、徽标显示「1 端口」时弹窗却显示「当前会话没有端口转发」。改读 `forwardGroups` 同一组;删除保存规则先停用再写回主机配置;重开清空上次错误/输入;端口输入框收窄、远端主机加宽。
- **会话回放**:关闭后重开仍显示上次日志/路径 → 重开清空回到选择文件提示。
- **界面细节**:Toast 从右上(52px)移到底部右侧、状态栏/并排对照条上方,不再盖窗格标题和编辑器保存/关闭按钮;并排对照状态栏增加上下内边距;主机分组标题计数/自动标签基线对齐;主机密钥信任页指纹单行显示(idle 卡片放宽到 380px);命令面板片段截断补省略号、完整文本进悬停提示、编辑按钮点击区加大;并排主机选择器占位符改为「搜索主机…」、加系统图标与完整地址提示;发布公钥主机列表长地址省略、行高统一;端口转发表单五字段在默认宽度一行排开;终端编辑器长文件名省略;长提示框换行不再截断;状态栏徽标、历史搜索与几个浮动对话框关闭按钮点击区加大;Tmux 长会话名省略;端口转发分组标题长主机名省略。

## 验证

- `tsc` node/web 通过;`node scripts/lint-i18n.mjs`、`node scripts/check-contrast.mjs`、`node scripts/check-esm-imports.mjs`、`electron-vite build` 通过;完整 vitest **114 文件 1040 通过 | 2 skip**(含新增 `terminalLinks.test.ts` 3 条)。
- 真实 Electron 窗口(CDP,本机临时 profile):首页/设置五个标签/新建主机四个标签+生成密钥/终端连接/并排分屏/并排对照条/SFTP/端口转发页+快速弹窗/命令面板/历史搜索/tmux/发布公钥/锁定页;深色/浅色/英文、1280×820 与 700×460;终端连接后控制台 `exceptionThrown` = 0;验证了长指纹单行、分组标题对齐、发布公钥行高统一、转发弹窗列出已保存规则并删除成功、重开清空错误、长提示框换行、Toast 不挡窗格标题/编辑器按钮。

## 没验证 / 已知

- 未在 Windows 真机跑;macOS 是在 Electron 42 开发窗口(CDP)验的,不是打包后的 `X-SSH.app`;未测 50%/250% 缩放。工作区原有 300 个 CRLF 级差异文件未动。

## 发版(v0.8.10,2026-12-26)

- **提交与 tag**:界面审查提交 `9b0208f` 推到 `origin/main`;`3484393` `chore: release 0.8.10`(package.json + package-lock 0.8.10,CHANGELOG `[0.8.10] - 2026-12-26`);annotated tag `v0.8.10`(`f7a09e9`)已推送。
- **CI**:tag run `51828211112` 四个 job 全绿(`test-build`、`rust-core`、`release`、`release-mac`,两个 Publish 步骤成功,`release-mac` 的 `Verify update manifest against artifacts` 通过)。
- **Release**:`v0.8.10` 非 draft/prerelease,已标为 Latest;9 个资产齐全:`X-SSH-Setup-0.8.10.exe` 81,790,748 B、`X-SSH-0.8.10-arm64.dmg` 101,159,380 B、`X-SSH-0.8.10-arm64-mac.zip` 101,161,427 B、两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。下载三件套实算 sha512(base64)/size 与两份清单完全一致,`shasum -a 256 -c` 两行 OK;zip 内 `Info.plist` 0.8.10,exe 版本串 0.8.10;`releases/latest/download/latest.yml` 与 `latest-mac.yml` 均 302 → `v0.8.10` 且内容 `version: 0.8.10`。
- **未验**:Windows 真机 0.8.9 → 0.8.10 自动更新链路、打包后 macOS app 实跑未做。

---

# 会话记录:M3.226(2026-12-24,自动分组单台也成组 + 编辑页下拉如实显示结果;v0.8.9 已发)

## 发版注意(2026-12-26 补)

- 桌面端更新清单入口是 `github.com/WyattCode/x-ssh/releases/latest/download/latest.yml`(electron-updater `github` provider)。**发任何非桌面 Release(如 Android `android-v*`)时必须加 `--latest=false`**,否则 GitHub 的 Latest 会指向该 Release,`releases/latest` 缺 `latest.yml` → 所有 PC 客户端更新检查 404。
- Android 0.3.1 发布后踩过这个坑,已 `gh release edit v0.8.9 --latest` 把桌面版重新标为 Latest 并验证 `latest.yml` / `latest-mac.yml` 302 → `v0.8.9`。

## 做了什么(细节见 CHANGELOG [0.8.9])

- **起因**:用户贴了两张截图(主机栏「未分组 1 / DGX Spark 0」+ 编辑主机弹窗分组显示「自动（跟随名称）」),报「BUG」。
- **根因**:`autoGroupNames` 要求同一前缀至少两台才成组,单台的「DGX Spark 0」被当成未分组;编辑页 `autoGroupOfHost` 只在 `g.auto` 的组里找主机,找不到时下拉只显示「自动（跟随名称）」不带结果,看起来像自动分组没生效。
- **修复**(`9b2be25`):
  - `src/shared/hostGroups.ts` `autoGroupNames`:去掉 ≥2 门槛,任何名字是「前缀 + 数字」且没被用户决定过的主机都按前缀成组(单台也成组);`splitSeries` 的 1–3 位数字限制不变(「Ubuntu 26.04」「Ubuntu 26.04 5090」仍不算)。
  - `HostEditor.vue`:下拉的自动项始终带结果——已归组显示「自动（跟随名称） · 组名」,没有结果时显示「自动（跟随名称） · 未分组」;`autoGroupOfHost` 改用 `effectiveGroups(store.hosts, store.autoGroup)` 直接取这台主机的实际组(顺带修了组里混有手动成员时 `g.auto` 为 false 查不到组名的问题)。
  - 设置说明 `set.autoGroupDesc`(简/繁/英)去掉「至少两台」;Android `HostGroups.kt` 同步去掉 ≥2 门槛,`HostGroupsTest.kt` 用例同步;两端 CHANGELOG 记录。
- **二次复核**(`677ddb7`):
  - `autoGroupOfHost` 原来拿 `props.host?.id` 去查已保存的 `store.hosts`:新建主机恒为空、编辑中改名字也不更新,新文案下新建「DGX Spark 1」会显示「未分组」而保存后其实归「DGX Spark」。改成用表单当前内容造一个草稿主机(替换或追加进 `store.hosts`)再跑 `effectiveGroups`,输入名称时实时显示实际会归入的组(新建主机也能预览);不因当前选了手动分组/不分组而提前返回,自动项始终预览「切到自动会归到哪」。
  - `rail.autoTip` 悬停提示改成单台也适用的说法(「手动移走或选「不分组」后不再自动归组」,简/繁/英)。
  - `hostGroups.test.ts` 补 2 条:单台带编号主机 `buildGroups` 出独立自动组;名字匹配手动组的主机自动并入该组、自身 `auto` 为真而组 `auto` 为假(对应编辑页取组名的修正)。
- **发 v0.8.9**(`7006885` `chore: release 0.8.9`):package.json + package-lock 0.8.9,CHANGELOG `[0.8.9] - 2026-12-24`;打 annotated tag `v0.8.9` 并推 `origin/main` + tag。

## 验证

- `hostGroups.test.ts` 22 条通过;完整 vitest **113 文件 1037 通过 | 2 skip**;`typecheck:node` / `typecheck:web`、`lint:i18n`(桌面 + 手机 + main)、`check:contrast`、`electron-vite build` + `check-esm-imports` 全过。
- 用 `node` 直接跑 `buildGroups`/`effectiveGroups`:AI TOP ATOM 0/2 → 组「AI TOP ATOM」(auto),DGX Spark 0 → 组「DGX Spark」(auto);手动放进 Lab 的 DGX Spark 0 + 未锁定的 DGX Spark 1 → 1 归「DGX Spark」(auto)。
- tag CI run `51595299280` 四个 job 全绿(test-build 含完整 vitest / rust-core / release / release-mac,两个 Publish 步骤成功,release-mac 的 `latest-mac.yml` 校验步骤通过)。
- **v0.8.9 发布**:Release 非 draft/prerelease,publishedAt 2026-12-24T13:37:30Z,9 个资产齐全:`X-SSH-Setup-0.8.9.exe` 81,790,295 B、`X-SSH-0.8.9-arm64.dmg` 101,157,660 B、`X-SSH-0.8.9-arm64-mac.zip` 101,160,990 B、两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。下载三件套实算 sha256(`shasum -a 256 -c` 两行 OK)/ sha512(base64)/ size 与两份清单完全一致;zip 内 app 0.8.9、asar 0.8.9,渲染包含新设置说明「就按前缀自动成组」且无旧「且至少两台时自动成组」。

## 没验证 / 已知

- 没在真窗口里打开编辑主机弹窗核对新下拉文案(只过了类型检查 / 构建 / 逻辑单测)。
- Android 端 Kotlin 改动本机没有 gradle / Android SDK,没编译也没跑 Kotlin 单测(改动与桌面 `hostGroups.ts` 镜像)。
- 规则变化后,单台「Rocky 10」这类名字也会归到「Rocky」组(原来要两台);不想成组可在编辑页选「不分组」锁定。
- 0.8.8 → 0.8.9 真机自动更新没验;`HANDOVER.md` 里那段字面截断占位仍未动。

---

# 会话记录:M3.225(2026-12-21,终端花屏排查与修复:WebGL 字形图集补丁;v0.8.8 已发)

## 做了什么(细节见 CHANGELOG [0.8.8])

- **起因**:用户贴了一张 X-SSH 桌面端跑 Codex TUI 的截图(标签页 AI TOP ATOM 0 / 2、DGX Spark 0),终端文字随机变成彩色方块 / 别的字形碎片,要求排查花屏。
- **诊断**:放大截图:坏格要么是整格纯色块(颜色=该处文字前景色),要么是别的字形碎片叠在一起 → WebGL 字形图集纹理采样错乱,不是远程输出 / SSH 数据问题。对照本机 `@xterm/addon-webgl@0.18.0`(配 xterm 5.5)源码 + 上游 issue:xtermjs/xterm.js#5986 / PR #5987 / Chromium issue 502262228(「random solid blocks ~1 character cell over terminal text, aggravated by fractional display scales」)。0.18 里两个 bug:① `_bindAtlasPageTexture` 上传图集页后调 `gl.generateMipmap()`,某些 GPU / 驱动栈上 `GL_INVALID_OPERATION`(ANGLE `allocateMipmapLevelsForGeneration`),非整数缩放下采样到损坏的 mip 层 → 整格纯色块;② 页版本号是每页独立计数器,合并 / 删除移位后可能与纹理单元上次上传的版本号碰撞,`render()` 跳过上传 → 采样旧页纹理(别的字形碎片)。上游 0.20-beta 才修(要去 xterm 6.1 beta),稳定版 0.19.0 仍带 bug。
- **修复**(`src/renderer/src/lib/webglAtlasPatch.ts` + `TerminalView.vue` `loadAddon` 后 `patchWebglAddon(webgl)`,三个提交):
  - `64d8c97`:替换 `GlyphRenderer._bindAtlasPageTexture`(去 mipmap、设 `TEXTURE_MIN/MAG_FILTER=LINEAR`);`render` 包装里按页对象身份同步——页对象换到纹理单元就强制重传(`version=-1`),覆盖版本碰撞。
  - `e16a04a`:补两条同文件残留:① `beginFrame()` 的 `_requestClearModel` 从不复位(首次合并后每帧全量重绘);② `_createNewPage` 找不到 4 个同宽可合并页时会超限或抛错,按上游 0.20 清空全部页重来(过滤空字形页)。
  - `45e9234`(二次复核发现):上一版的 beginFrame 复位是图集上的共享布尔值,多终端共享同一 `TextureAtlas` 时第一个渲染器复位后其它渲染器不再全量重建 → 改成与上游 0.20 相同的「图集上单调递增 `__xsshPageLayoutVersion`(合并 / 清空 / evict +1) + 每个 GlyphRenderer 各自记 `_seenLayoutVersion`」;顺带修 `clearTexture()`(0.18 只看第 0 页 currentRow,第 0 页为空时整个图集不清;改成检查所有页)。图集类没打上补丁时退回原 beginFrame。
  - 补丁只改类原型、对私有成员缺失做保护(升级 addon 后什么都不做);`webglAtlasPatch.test.ts` 15 条。
- **发 v0.8.8**:本地门禁全过(typecheck、lint:i18n、check:contrast、vitest **113 文件 1035 通过 | 2 skip**、build;本机 `node_modules` 补装了 `@rollup/rollup-darwin-arm64@4.62.2`(`--no-save --package-lock=false`,不改 package / lock)后 vitest / build 能在本机跑);`7d3baa4` `chore: release 0.8.8`(package.json + package-lock 0.8.8,CHANGELOG `[0.8.8]`),打 tag `v0.8.8` 并推 `origin/main`。

## 验证

- tag CI run `50649328994` 四个 job 全绿(test-build 含完整 vitest / rust-core / release / release-mac,两个 Publish 步骤成功,release-mac 的 `latest-mac.yml` 校验步骤通过)。
- **v0.8.8 发布**:Release 非 draft/prerelease,9 个资产齐全:`X-SSH-Setup-0.8.8.exe` 81,790,371 B、`X-SSH-0.8.8-arm64.dmg` 101,157,701 B、`X-SSH-0.8.8-arm64-mac.zip` 101,160,990 B、两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。下载三件套实算 sha256(`shasum -a 256 -c` 两行 OK)/ sha512(base64)/ size 与两份清单完全一致;zip 内 app 0.8.8、asar 0.8.8、渲染包里 `term.loadAddon(webgl); patchWebglAddon(webgl);` 与补丁代码(`__xsshPageLayoutVersion` / `_seenLayoutVersion` / `__xsshAtlasClassPatched`)都在。

## 没验证 / 已知

- **花屏修复没在出问题的真机 GPU 上复现验证**:上游 issue 是 GPU / 驱动 / 后端相关;本机只能单测(假 GL 对象)+ 构建产物检查。需在用户那台 Windows 机器上跑 Codex 观察(装 0.8.8 或等自动更新)。
- 0.8.7 → 0.8.8 真机自动更新没验。
- 没有把 0.18 的其它图集行为都对齐 0.20(如 0.20 用 `_lastSeenPageLayoutVersion` 取代 `_requestClearModel`,我们只是不再读它);addon 升级后要重看 `webglAtlasPatch.test.ts` 里对已装 addon 私有成员的钉住。
- `HANDOVER.md` 602–605 行的字面截断占位仍未动。

---

# 会话记录:M3.224(2026-12-19,macOS v0.8.6 全面审查 + 三条审查发现的修复 + 二次复核两处补洞)

## 做了什么(细节见 CHANGELOG [Unreleased])

- **macOS v0.8.6 全面审查**(用户问「macOS版本呢？审查了吗？」→「全面审查」):
  - 发布链路:tag `v0.8.6` → `b8ee958`;CI run `50289037609` 四个 job 全绿,`release-mac` 12:00:10→12:01:54 UTC(交接写时还 queued,之后跑完);日志 `[build-mac] icon: build/icon.icon (Liquid Glass via actool)`;Release 非 draft/prerelease。
  - 产物核对:下载 dmg(101,153,789 B)/ zip(101,159,006 B),`shasum -a 256 -c SHA256SUMS-macos.txt` 两行 OK,sha512(base64)/size 与 `latest-mac.yml` 完全一致;zip 与 dmg 内 `app.asar`/`Info.plist` 字节相同;Info.plist 0.8.6 / arm64 / Electron 33.4.11 / `CFBundleIdentifier=com.wyatt.ssh`(有意,`2465b7c`)/ `CFBundleIconName=Icon` / 最低 11.0;`Assets.car` 1.53MB + `icon.icns` 43KB;二进制 `ELECTRON_RUN_AS_NODE` 可执行;asar 内 `package.json` 0.8.6、`allowsAutoDownload` 仅 win32 为 true;渲染包里确认无 `APP_COPY_TTL_MS`、`openMenu` 用 `programOwnsTerminal({mouseTracking, altScreen})`。
  - 签名:ad-hoc/linker-signed,`codesign -v` 不通过——README 写明的未签名未公证预期状态。
  - 没做:没在 GUI 里启动 mac 包;本机 `node_modules` 缺 `@rollup/rollup-darwin-arm64`(Windows 装的依赖),本地跑不了 vitest / 重建 renderer,改为直接查产物内代码。
- **修复三条审查发现**(`2c82710`、`c0bd995`,CHANGELOG [Unreleased]):
  1. `TerminalView.vue`:释放终端后 `lastAppCopy` 残留——之前程序退出后进 vim/less 右键「复制」会拿到上一个程序(Codex/tmux)的旧文本。新增 `syncProgramOwnership()`:终端每次解析完输出,只要当前没有程序占着终端(备用屏或鼠标跟踪)就清空 `lastAppCopy`;占用判定抽成 `terminalOwnedByProgram()`,`openMenu` 与 OSC 52 gate 共用。`terminalAppCopy.test.ts` 同步更新。
  2. `scripts/verify-release-manifest.mjs` 支持第二参数指定清单文件(默认 `latest.yml`);`release-mac` 构建后新增「Verify update manifest against artifacts」对 `latest-mac.yml` 校验;两个发布步骤 `fail_on_unmatched_files` 改 `true`。
  3. 文档:README Windows 文件名 `X-SSH Setup <version>.exe` → `X-SSH-Setup-<version>.exe`;CHANGELOG [0.8.6] 提示文案补「macOS 为 Option」。
- **二次复核**(`e28985f`):读了本机 xterm 5.5 `WriteBuffer` 源码,发现 `onWriteParsed` 只在 `write()` 排空后触发、`writeSync` 不触发——① `writeWithPendingFit` 走 `core.writeSync`,延迟 fit 的 120ms 窗口内清不到,现在 `writeSync` 后也调 `syncProgramOwnership()`;② 只在「占用→释放」跳变时清不够(OSC 52 gate 10 秒窗口残留可能让提示符下写入的 `lastAppCopy` 活到下一个程序),改成非占用一律清、删掉 `programOwned` 状态。顺手修了测试正则被注释打断的问题。
- **发 v0.8.7**:本地门禁通过(typecheck、lint:i18n、check:contrast;vitest/build 本机缺 `@rollup/rollup-darwin-arm64` 没跑,由 CI 跑);`b140e56` `chore: release 0.8.7`(package.json + package-lock 0.8.7,CHANGELOG `[0.8.7]`),打 tag `v0.8.7` 并推 `origin/main`。

## 验证

- 本机:`typecheck:node` / `typecheck:web` 通过;`terminalAppCopy.test.ts` 的 9 条断言用 node 直接跑过;`verify-release-manifest.mjs` 夹具测试(mac 清单 2 条 / 默认 latest.yml / 缺文件 exit 1 / `../` 路径拦截 exit 1);ci.yml 用 js-yaml 解析确认新步骤与发布配置。
- 推送 `a9c449c..e28985f` 到 `origin/main`,CI run `50501275220` 四个 job 全绿(test-build 含完整 vitest / rust-core / release / release-mac),其中 release-mac 新增的「Verify update manifest against artifacts」步骤对真实构建产出的 `latest-mac.yml` 校验通过。
- **v0.8.7 发布**:tag CI run `50502920834` 四个 job 全绿(两个 Publish 步骤都成功);Release v0.8.7 非 draft/prerelease,9 个资产齐全:`X-SSH-Setup-0.8.7.exe` 81,789,487 B、`X-SSH-0.8.7-arm64.dmg` 101,154,271 B、`X-SSH-0.8.7-arm64-mac.zip` 101,159,433 B、两个 blockmap、`latest.yml`、`latest-mac.yml`、`SHA256SUMS-macos.txt`。下载三件套实算 sha256(`shasum -a 256 -c` 两行 OK)/ sha512(base64) / size 与两份清单完全一致;zip 内 app 0.8.7、渲染包里有 `syncProgramOwnership`(无 `APP_COPY_TTL_MS`、`writeSync` 后也调用)。main push 与 docs 的 run 也都绿。
- 工作区 321 个文件显示 M 只是 CRLF/LF 差异(HEAD 是 LF,工作区是 CRLF,`git diff --ignore-cr-at-eol` 为空);本次改过的文件已转回 LF,真实改动为 0。

## 没验证 / 已知

- **右键复制修复(0.8.6 的改动 + 0.8.7 的残留修复)仍未在真实 Codex / tmux 会话手测**(Windows / macOS 都没测)。
- **0.8.6 → 0.8.7 真机自动更新没验**(需 Windows 真机);mac 包仍未在 GUI 里启动过(只核对了产物内容与二进制可执行)。
- 完整 vitest 本机跑不了(缺 `@rollup/rollup-darwin-arm64`),以 CI 为准。
- 0.8.6 已发布且带「跨程序残留旧文本」的回归;修复随 v0.8.7 发布。
- `HANDOVER.md` 602–605 行的字面截断占位仍未动。

---

# 会话记录:M3.223(2026-12-18,右键菜单「复制」在占用鼠标的程序里不再变灰;v0.8.6 已发并真机验通)

## 做了什么(细节见 CHANGELOG [0.8.6])

- **起因**:用户反馈「右键复制经常被抢占」,具体是菜单「复制」是灰的——在 Codex / tmux / vim 这类占用鼠标的程序里,程序自己画选区、终端没有选区,右键「复制」靠 `lastAppCopy`(程序上一次 OSC 52 复制的文本);但它在任意按键(`term.onKey`)和 2 分钟 TTL(`APP_COPY_TTL_MS`)后就被清掉,在 Codex 里选完字接着打字、或稍等一会儿再右键就灰了。
- **改法**(`TerminalView.vue`):删掉 `term.onKey` 的清零与 `APP_COPY_TTL_MS` 过期;`openMenu` 里用 `programOwnsTerminal`(备用屏或鼠标跟踪)判断是否把 `lastAppCopy` 作为菜单「复制」的目标,不再只看鼠标跟踪。没有任何程序复制可用时仍显示「按住 Shift 拖动」提示。新增 `terminalAppCopy.test.ts` 静态钉住(无按键清零 / 无 TTL / 按 programOwnsTerminal 取值)。
- **发 v0.8.6**:本地门禁通过(typecheck、vitest **112 文件 1018 通过** | 2 个 `localAccess.test.ts` 软链接 EPERM 环境失败、lint:i18n、check:contrast);`b8ee958` `chore: release 0.8.6`(package.json + package-lock 0.8.6,CHANGELOG `[0.8.6]`),打 tag `v0.8.6` 并推 `origin/main`。

## 验证

- CI:Windows 侧 `test-build` / `rust-core` / `release` 全绿,Release v0.8.6 已发布(`latest.yml` + `X-SSH-Setup-0.8.6.exe` 81789369 B + blockmap);`release-mac` 长时间 queued 等 macOS runner(用户问「为什么这么久」:Windows 已发完,卡的是 mac 排队,不阻塞 Windows 包)。
- 真机 0.8.5 → 0.8.6:`available(0.8.6)` → `downloading` 4% → `downloaded`(约 6 s;pending exe sha512 与 `latest.yml` 一致)→ 关窗约 8 s 静默装成 0.8.6.0(注册表 0.8.6)→ 启动 `idle/fresh/latest 0.8.6`、UA `x-ssh/0.8.6`;连启两次都正常。
- 首次启动 0.8.6 时有一次 CDP 连不上、进程退出(疑与安装器刚结束的竞态),无崩溃事件 / 转储,随后三次启动都正常,未深究。

## 没验证 / 已知

- **右键复制修复没在真实 Codex / tmux 会话里手测**(只有静态测试 + typecheck);需用户在实际会话里选字→打字→右键确认。
- 若程序从不发 OSC 52(或 base64 超过 65536 字节上限被闸门拒绝),菜单「复制」仍会是灰的并显示 Shift 拖动提示。
- `release-mac` 截至写完仍在 queued,不影响 Windows 发布。
- 顺带发现:`HANDOVER.md` 第 602–605 行有一段字面量 `... [OUTPUT TRUNCATED - 201,391 chars omitted ...] ...`(之前某次会话把截断的工具输出写进了交接文档,丢了一段历史记录),本次未动。

---

# 会话记录:M3.222(2026-12-18,v0.8.4 发布 + Windows 真机自动更新链路验通;真机更新检查曾被仓库转私有卡住;二次审核两处小修;v0.8.5 已发并真机验通)

## 做了什么(细节见 CHANGELOG [0.8.4])

- **发 v0.8.4**:本地门禁通过(typecheck 0 错、vitest **111 文件 1015 通过** | 2 个 `localAccess.test.ts` 软链接 EPERM 失败——Windows 无建软链接权限的原有环境失败,非 skip;`lint:i18n`、`check:contrast`、`build` 通过);`849cd6a` `chore: release 0.8.4`(package.json + package-lock 0.8.4;package-lock 之前还停在 0.8.1,借补装依赖一并同步),打 tag `v0.8.4` 并推 `origin/main`。CI 四个 job 全绿;Release 9 个资产齐全(`X-SSH-Setup-0.8.4.exe` 81199326 B + blockmap + `latest.yml` + mac dmg/zip/blockmap/`latest-mac.yml`/`SHA256SUMS-macos.txt`),下载的安装包 sha512/size 与 `latest.yml` 一致。0.8.4 桌面端内容 = `f472c80`(命令面板新开标签标记不变量 + 设置禁用开关行样式)+ 12-14 已审过的核心 / iOS 改动(见 M3.221)。
- **本机 Windows 环境备忘**:PATH 里没有 node/npm;`D:\Apps\WinPlay\resources\node\node.exe`(v24.19.0)可直接跑 `node_modules` 里的工具;缺 npm 时从 registry 下 npm tarball 跑 `npm-cli.js`(npm 12.2.3)补装依赖(`node_modules` 原来停在 0.8.0 前,缺 `electron-updater`,typecheck 报 Cannot find module;`npm install` 补了 8 个包)。
- **真机升级**:本机原来装的是 0.7.1(`D:\Apps\X-SSH`,用户手动关掉后)用 `X-SSH-Setup-0.8.3.exe /S` 原地升级成 0.8.3(oneClick 会先按卸载注册表 `UninstallString` 把旧的卸掉;注册表 DisplayVersion 0.8.3、exe ProductVersion 0.8.3.0)。第一次启动 0.8.3 经 CDP(`--remote-debugging-port=9222` 读 `window.api.getUpdateState()`)看到 `error: update-channel-404`、没开始下载——**根因是仓库当时是 private**:未认证访问 `api.github.com/repos/WyattCode/x-ssh/releases/latest` 与 `releases/latest/download/latest.yml` 都是 404(GitHub 对私有仓库匿名返回 404),electron-updater 不带 token 拿不到清单。仓库 `updated_at` 为 `2026-12-06T19:56:52Z`(约 12-07 03:56 +0800,0.8.3 发完不久);README 的下载链接、更新说明都依赖公开 Releases(11-01 起仓库是 public)。
- **转回 public 后验通整条链路**(用户确认):`gh repo edit WyattCode/x-ssh --visibility public`;匿名 `releases/latest/download/latest.yml` 可读(0.8.4)。启动 0.8.3 → CDP 看到状态 `available(0.8.4)` → `downloaded`(约 6 s;`%LOCALAPPDATA%\x-ssh-updater\pending\X-SSH-Setup-0.8.4.exe` 81199326 B,实算 sha512 与 `latest.yml` 一致,`update-info.json` 齐全)→ CDP `window.close()` 正常退出 → 库内建退出安装静默跑完(约 8–10 s,无向导)→ `X-SSH.exe` ProductVersion 0.8.4.0、注册表 DisplayVersion 0.8.4 → 启动 0.8.4,状态 `idle + fresh + latest 0.8.4`,UA `x-ssh/0.8.4`。**0.8.2 的 NSIS 命名修复、oneClick 静默安装、库内建退出安装钩子在真 Windows 上全部验过。**
- **二次审核(2026-12-18)**:独立审查代理 + 自查——`f472c80` 逻辑无缺陷(所有入口/关闭路径核过)、发布元数据一致、12-14 核心/iOS 改动无新问题。两处小发现已修:
  1. CHANGELOG [0.8.4] 原措辞说「面板已开着时再按新建标签快捷键」会触发泄漏,实际 v0.8.3 里 `App.vue` 的 `modalCount()` 守卫已拦掉非 palette 快捷键、`+` 按钮也被 `inset:0` 的 `.overlay` 盖住,该路径不可达;`f472c80` 的修复是存储层不变量加固。措辞已改准确。
  2. 既有小 bug:`toggleHello` 只判 `unavailable` 不判 `helloBusy`,`helloBusy` 期间行显示禁用样式但点击/空格仍会重入、并把 `helloBusy` 提前清掉;已加 `|| helloBusy.value` 守卫 + 静态测试(`settingsSwitchA11y.test.ts`),记在 CHANGELOG [Unreleased]。
- **更新提示 toast 文案压到单行(同日)**:`app.updateAvailableWin` / `app.updateDownloaded` / `app.updateAvailableMac` 三语共 9 条压短(原 Windows 两句在 toast 360px 宽里折成两行);在运行中的 0.8.4 里注入真实 `.toast` DOM(含 15px 图标 + gap)实测:旧文案 52px 高 → 新文案 36px 单行,英文两条原超宽的两句也换成了单行版本(记在 CHANGELOG [Unreleased])。

## 验证

- 本地门禁 + 构建通过;CI 四个 job 全绿;v0.8.4 产物 sha512/size 与清单一致;0.8.3 安装器 sha512 与 v0.8.3 `latest.yml` 一致。
- **Windows 真机自动更新全链路**:0.8.3 → 检查到 0.8.4 → 自动下载(sha512 核对一致)→ 退出静默安装 → 0.8.4 启动且「已是最新」(见上)。
- 仓库私有期间的 404 被正确归成稳定机器码 `update-channel-404`(界面不露原文)。

## 没验证 / 已知

- 本机现停在 0.8.5(`D:\Apps\X-SSH`,真机升级上来的);`%LOCALAPPDATA%\x-ssh-updater\pending\` 留着 0.8.5 的下载缓存(下次检查会复用/清理,没删)。
- 本机 `api.github.com` 匿名限额(60/h/IP)当时已打满(403),但 electron-updater 走的是 `github.com/.../releases/latest` 网页端点 + `releases/download/...` 直链,不经过 api.github.com;限额耗尽时的客户端行为仍未测。
- **仓库别再转 private**:私有期间匿名 `latest.yml` 404,0.8.x 客户端全部显示「找不到更新源(清单不存在)」。要私有化必须先另建公开 feed(独立 releases 仓库 / 静态 feed,改 `build.publish` 发新版)。
- **v0.8.5 已发并真机验通(同日)**:`ba9da46` `chore: release 0.8.5`(含 `5e60d10` `toggleHello` 守卫、`91516d1` 更新 toast 文案压单行、CHANGELOG 措辞更正),tag `v0.8.5` 推送;CI 四个 job 全绿,Release 9 个资产,`X-SSH-Setup-0.8.5.exe` 81789042 B 与 `latest.yml` 一致。真机 0.8.4 → 0.8.5:`available(0.8.5)` → `downloading` 3%→78% → `downloaded`(12 s,pending exe sha512 与清单一致)→ 关窗约 8 s 静默装成 0.8.5.0(注册表 0.8.5)→ 启动 `idle/fresh/latest 0.8.5`、UA `x-ssh/0.8.5`;安装包 `app.asar` 里新文案在、旧句 0 处。

---

# 会话记录:M3.221(2026-12-06,补记 v0.8.2 / 0.8.3 的缺口 + 桌面端三个遗留小问题;v0.8.3 已推送并打标签,另有 iOS 真机安装 + TestFlight 新构建;12-14 四、五次复核的修复已推送,TestFlight 构建 4,两台 iPhone 真机已装)

## 做了什么(细节见 CHANGELOG [0.8.2] / [0.8.3])

- **补记(这两版当时没写交接)**:v0.8.2(11-26,已发)修 Windows 自动更新 404(NSIS 产物名钉成 `X-SSH-Setup-${version}.exe`)、产物改 `oneClick:true` 真静默安装、生成密钥后 `parseKey` 往返校验、CI 发布前 `scripts/verify-release-manifest.mjs` 校验清单与产物一致。0.8.3(11-27,**已写进 CHANGELOG、`package.json` 已是 0.8.3,但没打标签、没发**)含:「+」选已连着的主机新开标签页、带口令生成密钥补显式 cipher(`aes256-gcm@openssh.com`)、RSA/ECDSA 补默认位数(3072 / 256)并对非法位数抛 `invalid-bits`。Android 另有 `1efa462`(平板侧栏键盘选中项自动滚进可见区)尚未进任何 Android 标签。
- **本轮新修(已并入 [0.8.3] 一节)**:①设置里 22 个开关行加 `role="switch"` / `tabindex` / `aria-checked` + 空格键切换 + 焦点描边(只绑空格,回车绑 `.prevent` 违反 `imeEnterCoverage` 规则);②「＋新建片段」三语文案去掉重复的前导 `+`;③更新检查 403 不再一律归限流,只认 429 / `x-ratelimit-remaining: 0` / "rate limit" 文本。

## 验证

- vitest **111 文件 1012 通过 | 2 skip**、`typecheck` 0 错、`lint:i18n`、`check:contrast` 通过。新增 `settingsSwitchA11y.test.ts`(源码静态钉住 22 行)与 `updater.test.ts` 两条 403 用例。
- 基线(改动前)是 110 文件 1009 通过。

## 没验证 / 已知

- **开关的键盘操作没在真窗口里点过**(只有静态测试 + 类型检查):Tab 顺序、空格切换、焦点描边的实际观感待看。
- 0.8.2 的 Windows 真静默安装、NSIS 命名修复、清单断言只有单测与 CI 依据,**Windows 真机仍没验**。
- **本机原先没有 Rust 工具链和 `xcodegen`,本轮已装 / 下载**(见下一条);node 在 `~/.local/node/bin`,不在默认 PATH,跑 npm / npx 前先 `export PATH=$HOME/.local/node/bin:$PATH`。
- 上一条记录点名但没做的里,**Rust 核心已做完下面 6 项(本轮装了 rustup stable 1.100.1 + iOS 两个目标,装在 `~/.cargo` / `~/.rustup`,没改 PATH,用时 `export PATH=$HOME/.cargo/bin:$PATH`)**,见下一节;**没做**:密钥 / 密码用完抹除(`Auth` 在 UniFFI 边界是普通 `String`,要改类型,动面太大)、服务端数据队列 `mpsc::unbounded`(换成有界会改背压语义,要单独设计)、转发监听在 127.0.0.1 且 SOCKS 无认证(产品取舍)、`HostKeyChanged.expected` 带整个信任列表。
- iOS:**端口转发已做**(见下一节);SFTP / 多标签 / 快照**还没做**。`xcodegen` 本机原本没有,本轮由用户在终端里跑过(官方 2.49.0,放在 scratchpad,用完会丢),**新增 Swift 文件后要重新 `xcodegen generate`**;新版 xcodegen 会把 `LastUpgradeCheck` 改成 1600、给 scheme 加 `buildArchitectures`,已手动还原成原值,免得提交里带无关改动。

## iOS 端口转发(本轮)

- 新增 `ForwardForm.swift`(纯逻辑:端口 / 主机校验、`ForwardSpec` 生成、一行描述 `-L 8080 → host:80`、核心 `forward: …` 错误分类)、`ForwardsSheet.swift`(弹层:已开的转发列表 + 新建本地 / 远程 / SOCKS)、`XSSHTests/ForwardFormTests.swift`(6 条)。`Backend` 新增 `forwards` / `addForward` / `removeForward`(都在串行队列上,`add_forward` 里有 `block_on`,不能放主线程);`TerminalModel` 新增 `forwards` / `forwardError` / `forwardBusy` 与开 / 拆方法,离开 `.connected` 状态时清空列表。入口:外屏系统工具栏、直板机控制条、内屏右侧竖条各一颗 `arrow.left.arrow.right`。25 条三语文案进了 `Localizable.xcstrings`。
- **验证(模拟器 iPhone Duo + 本机临时 sshd)**:内屏连上后点竖条里的按钮开弹层 → 本地端口 18022 → 目标 127.0.0.1:2222 → 添加 → 列表出现 `-L 18022 → 127.0.0.1:2222`,Mac 上 `lsof` 看到 `XSSH` 进程监听 127.0.0.1:18022,**用 `ssh -p 18022` 穿过它真的登录并执行了命令**;点「停止」后监听消失、列表回到「还没有转发」。过程中发现并修了一个真问题:数字键盘没有回车 / 完成键,还盖住「添加」按钮(第一次手测点到键盘上,把端口敲成 22221)——现在键盘上方有「完成」按钮,表单可下划收键盘,内屏弹层默认大尺寸。
- **没验证**:外屏(窄)和直板机控制条里的入口没在屏上看过(第 6 颗按钮会不会把控制条撑得太宽 / 外屏竖条放不放得下);远程转发和 SOCKS 两种没从界面开过(核心层有真服务器测试);错误文案(端口占用等)没在界面上触发过;App 切后台后转发是否被系统挂起没测;英文 / 繁体界面没看。
- 手测时第一次点「添加」被键盘收起的动画吞掉了,要点第二次才生效——模拟器里的点击时机问题还是真有的小延迟,没深究。

## Rust 核心加固(本轮,`mobile/core/xssh-core`)

- **键盘交互式登录**:密码认证被拒、且服务器 `remaining_methods` 点名 `keyboard-interactive` **并且已不再列 `password`** 时(`should_try_kbdint`),用同一个密码回答(`keyboard_interactive_with_password`);默认的 OpenSSH 两样都开,密码输错时不再多试一次,免得一次输错记成两次失败(三次复核时改的)。第 1 轮每个问题都答密码;之后再出现新问题(验证码 / 二次密码)就放弃按 `AuthFailed` 处理,不会把密码重复发给第二个问题;最多 3 轮。判定逻辑是纯函数 `kbdint_step`(状态:密码是否已发出去过),有 4 条单测;二次复核时发现并修了一个真 bug:服务器先发一个不带问题的空请求、真正的密码提示在第二轮时,按"轮次"判断会把它当成第二个问题放弃,现在按"密码是否已发过"判断。**没对真实的只开 keyboard-interactive 的服务器跑过**(本机 sshd 走 PAM 要真实系统密码,没配)。
- **指纹规范化**:`canonical_fingerprint` 去末尾 base64 填充 `=`、补缺的 `SHA256:` 前缀(前缀大小写不论),两边都归一后再比;本体大小写和内容仍逐字符比对。
- **SOCKS 握手**:握手抽成 `socks_handshake`,总时限 10 秒(`SOCKS_HANDSHAKE_TIMEOUT`)、缓冲上限 1024 字节;沉默 / 乱发的本机客户端会被断开。
- **转发**:`add_forward` 加 `add_lock` 串行化「查重→开监听→登记」;本地 / 动态转发的每条连接放进 `JoinSet`,拆转发(监听任务被 abort)时已建立的连接一并断开,原来拆了转发连接还挂在后台。**注意**:并发查重那条真机测试没有变异敏感性(同端口 `bind` 本来就会撞),锁是防御性的;拆转发断连接、SOCKS 超时两条还原代码后确实会红。
- **SFTP 列表**:丢掉名字为空 / `.` / `..` / 含 `/` 或 NUL 的目录项(恶意服务器可借 `../../x` 逃出当前目录)。
- **验证**:核心库 71 条单测通过,`clippy -D warnings` 干净;**对本机 `sshd`(127.0.0.1:2222,临时起、已关)跑了 `live_ssh` 全部 7 条**:原有 4 条(shell 往返、SFTP 往返、取消上传不动目标、跳板机)+ 新增 3 条(拆转发断连接、并发同端口只一个赢、沉默 SOCKS 被断开)全过。iOS:重新编 `XSSHCore.xcframework` 后 `xcodebuild test` 全过(FFI 接口没变,绑定不用重新生成)。
- **Android 要拿到这些改动必须重打 `.so`**(当时以为本机没有 NDK;其实工具链在 `/Volumes/MDATA/android-toolchain`,见下面 12-14 一节。**安卓不归这条线管**);iOS 的 `XSSHCore.xcframework` 本机已按新核心重编(在 `mobile/ios/Core/`,被 gitignore)。


## 提交、推送、发版与真机(本轮收尾)

- **提交与推送**:本轮改动按区域拆成 5 个提交并已推到 `origin/main`:`ee5edfb` 桌面端、`4c29dae` Rust 核心、`1e97db9` iOS 端口转发、`f932b9d` 交接、`70f2c2c` 登录回退收紧。**`v0.8.3` 标签已打在 `f932b9d` 并推送**(CI 在标签推送时构建发布 GitHub Release,我没看 CI 结果)。`70f2c2c` 在标签之后,只改 Rust 核心与交接,不影响桌面包。CHANGELOG 里 `[0.8.3]` 的日期仍是 2026-11-27,没改。
- **三次复核发现并修了一个真问题(`70f2c2c`)**:原来密码被拒、只要服务器点名 keyboard-interactive 就用同一个密码再试一遍。OpenSSH 默认两样都开,密码输错时清单里两样都在,于是一次输错记成两次失败,更容易撞 `MaxAuthTries` / fail2ban / `pam_faillock`。现在只有清单里有 keyboard-interactive **且没有 password** 时才回退(`should_try_kbdint`,+1 条单测)。仍没对真实的「只开 keyboard-interactive」服务器跑过。
- **复核时留着没改的小问题**:① 转发面板点「添加」会立刻清空端口输入框,添加失败(比如端口被占)时要重输;② 本地 / 动态转发的 `accept` 出错(如文件描述符耗尽)会让监听循环退出,转发连同已建立的连接一起断(原有行为,现在多了连接一并断开)。
- **真机安装**:用 Debug 配置、团队 `U94V7JWVGH` 构建并 `devicectl device install app` 装到用户的真机「Wy?s iPhone Air」(UDID `00008150-001219A60288401C`)。装前先 `mobile/tools/build-ios-core.sh` 重编了 xcframework(含 `70f2c2c`)。**没启动、没在真机上操作过**;首次运行要在「设置 → 通用 → VPN 与设备管理」信任开发者。
- **TestFlight 上传(用户明确要求后做的)**:`xcodebuild archive`(`generic/platform=iOS`、`DEVELOPMENT_TEAM=U94V7JWVGH`、`-allowProvisioningUpdates`)→ `xcodebuild -exportArchive`,`ExportOptions.plist` 为 `method=app-store-connect`、`destination=upload`、`teamID=U94V7JWVGH`、`manageAppVersionAndBuildNumber=true`、`signingStyle=automatic`。输出 `Upload succeeded` / `EXPORT SUCCEEDED`。版本号仍是 0.1.0,构建号由 Xcode 自动递增。**我没登录 App Store Connect,不知道具体构建号,也没看处理结果**;出口合规若还在等回答,要在网页上点掉,构建才能分发给测试员。`ExportOptions.plist` 和归档只放在 scratchpad,**仓库里没有**,下次要用得重写(内容就是上面这几项)。
- 这个构建含 iOS 端口转发,但**外屏 / 直板机入口、远程与 SOCKS 转发、错误文案、英文与繁体界面仍没人在屏上看过**,测试员反馈前别当已验证。

## 四、五次复核(2026-12-14,已推送;TestFlight 构建 4;两台 iPhone 真机已装)

上面「复核时留着没改的小问题」两条这一轮都修了;「没人在屏上看过」的那几项这一轮在模拟器里看过了(见下)。

- **Bug(iOS / Rust)**:
  - 远端 `exit` 后转发还活着:shell 结束时界面显示「会话已结束」、转发列表清空,但 SSH 连接和监听端口没收掉,端口继续被占、流量继续走,直到重连或关页面。`Backend.tick()` 在 `closed` 时调 `tearDown()`。
  - `accept` 出错后转发"假死":监听循环一出错就退出,台账里还显示开着、端口没人接、已建立的连接也被掐。改成 `accept_next()`:出错歇 100ms 接着接(`mobile/core/xssh-core/src/ssh.rs`,本地和 SOCKS 两处)。
  - 添加失败时表单被清空:`TerminalModel.addForward(_:onAdded:)`,只有开成功才清空输入框。
- **Bug(桌面)**:「+」/ 新建标签快捷键的 `paletteNewTab` 标记会漏到下一次 Ctrl+K —— 命令面板已经开着时再按快捷键,面板的 open watch 不会再跑,标记没人消费,下一次 Ctrl+K 对已连接主机按回车会开出重复标签。`openNewTabPalette()` 在面板已开时直接返回,`togglePalette()` 关闭时清标记;`paletteNewTab.test.ts` 补 2 条。
- **iOS 端口转发面板重做(`ForwardsSheet.swift`)**,对齐主机编辑页:
  - 每格输入的标题常驻在上方一行小字(原来标题只是占位文字,填上数字就分不清哪格是哪个端口,目标主机那格只显示 `127.0.0.1`)。
  - 弹层一律 `.large`(原来直板机半高:「添加」贴底、说明被裁、黑底弹层压黑底终端分不出边界)。
  - 等宽字体、绿色 `# ` 小节标题、关闭按钮在紧凑宽度下放底部工具栏。
  - 端口框改 `.numbersAndPunctuation`(带回车键),回车跳下一格、最后一格回车直接添加;去掉键盘上方悬浮的「完成」。
  - 改了任意一格就清掉上一次的错误提示;已开启列表里很长的主机名先缩小再从中间省略。
- **其它界面**:会话未连接 / 已结束时三处端口转发入口变暗、点不动(`TerminalScreen` 的工具栏项和 `barButton`、`RootView.BarItem.disabled`);直板机控制条按钮宽度改成 44–56pt 自适应(六颗 56pt 的按钮在 375pt 宽屏上放不下)。桌面设置里 `.row.toggle.disabled` 原来只有类名没有样式(Windows Hello 不可用时那一行和能点的一样),补了禁止光标 / 不变色 / 开关变淡。
- **模拟器实测**(回环测试 sshd,`-seedHostKey` + `-autoOpen` + `-autoTrust`):直板机(iPhone Air)上本地 / 远程 / SOCKS 三种转发都开成功并从 Mac 连通;停止后端口关闭;`exit` 后端口关闭、服务器端会话进程消失、「重新连接」可用;端口被占时提示正确且内容保留;iPhone Duo 外屏 / 内屏的入口和面板正常,折叠切换不断线;简中 / 英文 / 繁中文案完整。
- **门禁**:vitest 111 文件 1014 通过 | 2 skip、`typecheck`、`lint:i18n`;Rust `cargo test -p xssh-core --lib` 71 通过、clippy `-D warnings` 干净;iOS `xcodebuild test` 16 通过。`ios/Core` 的 xcframework 已按新核心重编。
- **仍没验证**:
  - 桌面端没在真实窗口里看过 —— 本机 `node_modules/electron/dist/Electron.app` 缺 `Contents/Frameworks`(Electron 安装不完整),`npm run dev` 起不来;要先重装 electron。
  - Windows Hello 开关禁用样式(只在 Windows 出现)、真机、键盘交互式登录对真实服务器、375pt 宽屏上的控制条(没有对应尺寸的模拟器)。
  - Android 没有带这轮修复的正式构建:`accept_next` 这条核心修复要等负责安卓的人重编 `.so` 才进 Android(见下面「安卓的边界」)。
- **留着没动**:keyboard-interactive 对 `echo=true` 的提示也会答密码(同一台服务器,风险低);`invalid-bits` 在渲染端没有专门译文(界面上选不到非法位数,走通用的「操作失败」)。
- **提交**:`03d04ed` 核心、`71d8a03` iOS、`f472c80` 桌面、`1e6e9ce` 交接,另有 `858cb75` 交接。**已全部推到 `origin/main`**(用户确认后推的)。**没有打新标签**:桌面端这轮的两处修复(新开标签标记、禁用开关样式)还没进任何已发布版本,线上仍是 0.8.3。
- **TestFlight(用户明确要求后上传)**:同上一次的流程(`xcodebuild archive` → `-exportArchive`,ExportOptions 不变),日志 `UPLOAD SUCCEEDED with no errors`,**版本 0.1.0、构建号 4**,含上面全部 iOS / 核心修改。App Store Connect 那边的处理结果、出口合规问答没看,要在网页上确认。
- **TestFlight「测试内容」文案**:上一次给用户的那份对构建 4 仍适用,只有键盘那条过时了 —— 现在是带回车键的键盘(回车跳下一格、最后一格回车直接添加),不再有键盘上方的「完成」;另加了「`exit` 后转发失效、按钮变暗、重连恢复」「失败时内容不清空」「长主机名」「小屏控制条」几条。新文案已在对话里给了用户,由用户自己贴到 App Store Connect。
- **真机安装(用户要求)**:Debug 配置、团队 `U94V7JWVGH`、`-destination generic/platform=iOS` 构建一次,`xcrun devicectl device install app` 装到两台:「Wy 的 iPhone Air」(`00008150-001219A60288401C`)和「Wy 的 iPhone Duo」(`00008160-00014C6436D0000A`),都返回 `App installed`。**只装了,没在真机上启动或操作**,真机表现仍待用户反馈。
- **安卓的边界(用户 12-14 明确说「安卓不归你管」)**:这条线只管桌面、Rust 核心和 iOS;不构建 `mobile/android`、不对用户的安卓手机跑 adb、不改安卓代码,除非用户明确要求。核心改动影响安卓时在汇报里说一声即可。
  - 这次在用户说这句话之前已经动过的:用 `/Volumes/MDATA/android-toolchain`(`env.sh` + 里面的 `cargo-ndk`、NDK 28.2、Gradle 9.8)重编了 `app/src/main/jniLibs/arm64-v8a/libxssh_ffi.so`、重打了 `app/build/outputs/apk/debug/app-debug.apk`(都被 gitignore,没进提交,安卓代码一行没改);对无线调试连着的 `192.168.10.164:36073`(型号 `M261DB`)发过几次 adb 查询和一次安装,全部超时,**没装上任何东西**。
- **现场**:两台模拟器(`QA iPhone Air`、`iPhone Duo`)里留着一台测试主机 `Local`(`127.0.0.1:2222`);测试 sshd 已停。

---

# 会话记录:M3.220(2026-11-25,应用内更新一轮二次审核 + 独立审查的收尾修复:v0.8.1 已发)

## 六次复核(2026-12-14,提交 `d795b0e`,**未推送**;真机和 TestFlight 上仍是旧代码)

范围:Rust 核心、iOS、桌面端 `keyManager.ts`(只读,没发现问题)。安卓没碰。

**修了什么**

- **停止远程转发不断已建立的连接**(`mobile/core/xssh-core/src/ssh.rs`):`server_channel_open_forwarded_tcpip` 里接进来的连接原来是裸 `tokio::spawn`,拆转发只取消了服务器上的监听,已连进来的连接照旧在后台走;本地 / SOCKS 转发靠监听任务里的 `JoinSet` 会一起断。现在 `remote_dests` 的值换成 `RemoteDest { host, port, conns: Vec<AbortHandle> }`(类型别名 `RemoteDests`),`Drop` 时中止名下所有连接 —— 拆转发、`disconnect`、`Ssh` 析构都是从表里拿掉这一项,所以三条路都覆盖了。接受通道那一小段时间里转发已被拆的,当场中止。
- **已有密钥时点「生成」直接换掉**(`mobile/ios/XSSH/HostsView.swift`):换前换后界面几乎一样,保存后旧私钥从钥匙串删除、找不回来。现在已有密钥时先弹 `confirmationDialog`(三个新文案,简 / 繁 / 英都在 `Localizable.xcstrings`);没有密钥时仍直接生成。
- **主机编辑页脚注字号偏大**(同文件):表单整体设了正文大小的等宽字体,脚注(私钥说明、端口错误提示)要自己收回 `.footnote`,和端口转发面板一致。

**验证**

- `cargo test -p xssh-core --lib` 71 通过;`cargo clippy -p xssh-core -p xssh-ffi --all-targets -- -D warnings` 干净。
- `xcodebuild test`(QA iPhone Air)16 通过;重编了 `XSSHCore.xcframework`。
- 模拟器实测(loopback sshd):远程转发 18090 上挂一条连接,点「停止」—— 修之前连接一直开着,修之后约 2 秒内关闭。替换密钥的确认弹窗出现,点外面取消后指纹不变。
- 桌面端这轮没改动,没重跑。

**没做 / 没验**

- 没推送、没重传 TestFlight、没重装真机。
- 信任 / 密钥变更 / 连接失败卡片这轮没看;确认弹窗只看了简体,英文和繁体只确认了文案在 catalog 里。
- `server_channel_open_forwarded_tcpip` 里连本机目标的 `TcpStream::connect` 仍没有超时(目标不通时靠系统默认超时),没改。
- **核心改动影响安卓**:安卓重编 `.so` 后远程转发的行为会跟着变(停止时断开已有连接)。安卓不归这条线管,没动、没编。
- 提交时工作区里还有别人未提交的安卓文件和 `mobile/HANDOVER.md` 里一行安卓记录,没带进提交。
- **写交接文档时出过一次事故**:我的脚本把 `mobile/HANDOVER.md` 的工作区副本清空了。已提交内容从 `HEAD` 恢复;那一行未提交的安卓记录(「二次复核后又看了…」)是照安卓那个会话记录里的编辑命令重新套上去的,`git diff` 与事故前一致(仍是那 1 行改动),但请负责安卓的人提交前再看一眼。


## 做了什么(细节见 CHANGELOG [0.8.1])

- v0.8.0 发布后对 updater 做**二次审核 + 独立代码审查**,修 9 条:①打包形态彻底忽略 `XSSH_UPDATE_FEED_URL`(electron-builder 26 不签更新清单,客户端只校验清单自述的 sha512,打包态认环境变量 = 能设变量的人可以让 Windows 静默装任意代码,且版本只升不降、装上洗不掉;覆盖改为仅未打包生效,打包版带该变量启动打醒目日志);②删掉 `before-quit` 里的手动 `quitAndInstall`(`autoInstallOnAppQuit=true` 时库自带退出安装钩子,而 `will-quit` 的 preventDefault 会让 before-quit 多轮派发、手动调用又把内部的 `quitAndInstallCalled` 复位开门,可能并发两个安装器,且手动调用是非静默会弹向导);③异常原文不再上界面(主进程分 5 个稳定机器码 `update-channel-404`/`update-rate-limited`/`update-check-timeout`/`update-network`/`update-check-failed`,广播与 IPC 只带码、原文只进 `host.log`,三语短句);④检查更新加 20 s 超时;⑤新增 `app:getUpdateState` 回读并把 `start()` 移到建窗口之后;⑥「已是最新」不再挂「前往下载」;⑦删卡片里死的名/备注展示与占位;⑧`scripts/lint-i18n.mjs` 加中文半角标点禁令(半角逗号、半角冒号后接汉字即报错);⑨切语言时错误文案跟随重算(展示走 computed,不存成品文案)。
- 独立审查(子 Agent)追加 8 条收尾:超时注释改成实话(库对 `checkForUpdates` 去重,挂死任务未 settle 前再点只是复用同一任务,超时只解界面阻塞、真重试要重启进程,库无取消 API);`not-available` 允许从 `error` 迁入(迟到的"其实没更新"要清掉过期的超时提示);`AppUpdateState` 新增 `fresh`,「检查确认无更新」成为状态机里看得见的状态;超时单测改走注入假时钟并断言 `clearTimeoutFn`;新增"迟到 reject 不产生 unhandledRejection"用例;删死导出 `getAutoUpdater`;删三语孤儿文案 `set.gen.updateParseFail`;`onMounted` 改成先订阅后回读。
- 审查给的两条"既有通病"**没并入本版**(设置里开关的键盘可达性是全仓 20 个开关同构问题;「＋新建片段」双加号是 0.8.0 之前就有的),另开单处理。

## 验证

- 门禁:`typecheck` 0 错、vitest **107 文件 974 通过 | 2 skip**、`lint:i18n`(主进程无硬编码中文,26 文件)、`check:contrast`(66 tokens AA)。
- **真包界面实测(mac zip 产物,7 个场景)**:检查确认无更新 → 卡片「已是最新版本 0.8.0」且只有「检查」一个按钮(1.2 s);关掉面板重开仍是这句话(修之前退回「版本未知」);再点一次检查状态不乱(308 ms);把包内 `app-update.yml` 指到不存在的路径 → 红字「找不到更新源(清单不存在)」,界面全文扫不到 HttpError/Headers/cf-ray/node_modules/堆栈,英文原文只在主进程日志(250 ms);把包内 feed 指到本地假源(9.9.9) → 「发现新版本 9.9.9」+「检查」「前往下载」两按钮(128 ms),关面板重开不丢,**状态流只有 checking→available,再等 10 s 不出现 downloading/downloaded**(mac 不自动下载守住)。
- 打包态忽略 feed 覆盖:真包带 `XSSH_UPDATE_FEED_URL=https://127.0.0.1:8499` 启动,日志打 "…IGNORED in packaged builds…" 并走默认 GitHub 源(未 setFeedURL)。
- 变异核对:拆掉 `isPackaged` 闸门、拆掉错误分类分支、拆掉超时释放 `checking` 三处,现有测试都会红(独立审查跑过)。

## 没验证 / 已知

- **Windows 真机仍然没验**:自动下载 + 退出时"库内建静默安装"这条新写法没跑过真机;打包态忽略 feed 覆盖在 Windows 上的表现同样没实测。0.8.1 是它在真实用户手上的第一次。
- 切语言时错误文案跟随重算只有静态依据(`t` 读 `lang.value`)+ 状态机单测,没做真机切语言复测。
- 匿名 GitHub Releases API 限流(60 次/小时/IP)下的反复检查未测;`update-rate-limited` 把所有 403 归为"太频繁",代理/仓库权限类 403 会被这个文案误导(已知取舍)。
- ≤0.7.x 用户包里没有 updater 代码,收不到任何提示,只能手动重装(结构性事实,本版未做迁移引导)。
- 包仍未签名、未公证 —— **2026-11-25 用户明确决定不买签名**(Apple Developer 与 Windows 证书都不要):mac 就停在「提示 + 打开发布页」、**不开自动更新**,Windows 保持未签名 + `verifyUpdateCodeSignature=false`(自动下载/退出安装照旧)。以后不必再提签名方案。

---

# 会话记录:M3.219(2026-11-25,应用内检查更新接入:v0.8.0 已发)

## 做了什么(细节见 CHANGELOG [0.8.0])

- 接入 `electron-updater@^6`(6.8.11;electron-builder 仍是 26.15.3,**没升级**——Ed25519 更新清单签名是 v27 才有的强制项,升 v27 要一起搬 `mac.sign` 配置,单独立项)。`build.publish` = provider github / WyattCode / x-ssh。核心状态机新增 `src/main/updater.ts`(纯函数 + 可注入假 autoUpdater),IPC 沿用 `app:checkUpdate` 并新增 `app:updateState` 广播,设置新增「启动时自动检查更新」(默认开)。
- 平台分工是产品决定:**Windows** 检查→自动下载→下次退出时安装,因此 `win.verifyUpdateCodeSignature=false`(未签名包过不了 electron-updater 默认的 Authenticode/publisherName 校验会永远拒装;这是唯一显式降级点,产物 sha512 校验照旧,代码里没有任何“跳过校验”开关)。**macOS 只提示 + 打开发布页,绝不自动替换**(Squirrel.Mac 要求更新包与运行中 app 同 Team ID 签名,我们是 ad-hoc)。
- `XSSH_UPDATE_FEED_URL` 只接受合法 https,生效时打醒目日志,且不可能借此关掉任何校验。CI 两个 release job 的上传列表追加 `latest.yml` / `latest-mac.yml`(feed 入口,缺了客户端一律 404),**不需要新增 secret**(上传用现成的 `GITHUB_TOKEN`)。

## 验证

- 门禁:`typecheck` 0 错、vitest **107 文件 963 通过 | 2 skip**、`lint:i18n`(主进程无硬编码中文,26 文件)、`check:contrast`(66 tokens)。
- 真包实测(mac zip + 本地 HTTPS 假 feed,feed 里 version=9.9.9):renderer 侧状态流 `checking → available(9.9.9)`,**没有** `downloading`/`downloaded`(mac 不许自动下载这条守住)。默认 GitHub 源经真 TLS 打到 github.com(线上 v0.7.1 release 里还没有 `latest-mac.yml` → HTTP 404 → 走 error 态,app 不崩)。
- electron-builder 26.15.3 在 `--publish never` 下确实生成 `latest-mac.yml`(version / sha512 / size 齐全),这条是打包实跑确认,不是文档推断。
- 过程中修掉一个**单测全绿但真包启动即挂**的 bug:`(await import('electron-updater')).autoUpdater` 在打包后拿到 CJS 命名空间,顶层没有 `autoUpdater` → `au` 为 undefined → `au.setFeedURL` 抛错且被 catch 吞成一行日志。改成 `mod.autoUpdater ?? mod.default?.autoUpdater` 并在拿不到时抛可读英文错;新增 6 条“模块形状”测试(顶层形状 / default-only / 两者皆无)。

## 没验证 / 已知

- **Windows 真机没验**:自动下载与 `quitAndInstall`(和设置持久化的 before-quit 顺序有交互)只过单测,要在真 Windows 上跑一次才算。
- **更新链路对外真正生效要等下一次 tag**:CI 从 v0.8.0 起才上传 `latest*.yml`;而且 **已装 0.7.x 及更早的用户不会收到任何提示**(他们的包里没有 updater 代码),只能靠发版说明引导手动重装一次。
- 匿名访问 GitHub Releases API 有限流(60 次/小时/IP),启动自动检查 + 手动多次检查是否会被限流,未测。
- 本地假 feed 那轮用了自签证书 + `--ignore-certificate-errors`(Chromium 不认自签),公网真证书链路只在“默认源打到 github.com”那轮间接覆盖。
- 包仍未签名、未公证。mac 侧要开自动更新必须先有 Apple Developer ID(¥688/年,Team ID 定了不能换)。

---

# 会话记录:M3.218(2026-11-24,红绿灯标定重测,100% 档一起压到顶栏正中:v0.7.1 已发)

## 做了什么(细节见 CHANGELOG [0.7.1])

- `src/main/macLights.ts`:删掉"缩放 = 1.0 时传 `null` 交回系统默认"这条特例(系统默认是给 28pt 标题栏调的,灯心 13.5 pt,而 100% 档顶栏中线在 19.25 pt,调档时肉眼可见跳一下)。全档走同一公式。
- 标定常量按 3840×2160(dpr 2.0)屏逐像素重测:灯心 = 推的 y + 7.25 pt(按钮框高约 14.5 pt,旧常量把灯按 22 pt 高算),可见色带中线 = 20 × 缩放 − 0.75 pt ⇒ **推的 y = 20 × 缩放 − 8.0**(旧的是 20 × 缩放 − 5.75,且 120 % 档另有 +1.25 特例,一并删)。
- 测试(`macLights.test.ts`)改成 100% 档断言有明确 y、且与相邻档共斜率;斜率测试扩到 1.5 / 2.5。

## 验证

- 门禁:`npm run typecheck` 0 错、vitest **106 文件 936 通过 | 2 skip**、`lint:i18n`、`check:contrast`(66 tokens)。
- **真实像素逐档核验**(这次补上了 M3.215 留的坑):50/100/120/150/200/240/250 % 各档截整屏、扫红/绿/底色带与顶栏色带。灯心与顶栏中线偏差 +0.25…+1.00 pt(≤2 设备像素,修前 −5.75…+2.75);灯心 x 七档全等(693.5 px);相邻档纵向位移正好 40 px / 每 1.0 倍率(= 20 pt,严格线性)。50% 档灯到第一个标签控件还留 8 pt。
- 测量自校验:每档要求"量到的色带高度 = 80 px × 倍率"才认这一帧 —— 截图链路会把合成帧冻住(页面 `devicePixelRatio` 跟着缩放变,截屏还是老那一帧),不合格的重启 app 再测。

## 没验证 / 已知

- 110 % / 130 % 等档没单独量,按线性外推(斜率在三段区间实测一致)。
- 常量仍是这台 4K 屏 + 当前 macOS / Electron 33.4.11 的测量值,大版本升级要重测。
- 屏被锁或合成帧冻结时这套截屏验证会得出假数据,判据与恢复办法已记在 skill `electron-mac-release-pipeline`。
- 包未签名、未公证(同 0.7.0)。

---

# 会话记录:M3.217(2026-11-23,macOS 出包链路 + 顶栏红绿灯跟随缩放:v0.7.0 已发)

## 做了什么(细节见 CHANGELOG [0.7.0])

- macOS(Apple Silicon)出包:`scripts/build-mac.mjs` **实跑一次** `xcrun actool --version` 判断能不能出 `.icon`(Liquid Glass),跑不通才回落 `.icns`;`scripts/make-mac-icon.mjs`(`npm run icon:mac`)从 `build/icon.svg` 拼 `.iconset` 出 `.icns`,仓库不留临时文件。CI 新增 `release-mac`,`needs: release`,附 `SHA256SUMS-macos.txt`;`CSC_IDENTITY_AUTO_DISCOVERY=false`,包未签名。
- 顶栏红绿灯:撤掉 `207dce5` 的 `zoom: 1/--zf` 反向缩放,改成主进程按缩放档调 `setWindowButtonPosition`(新 `src/main/macLights.ts` + 纯函数测试);进出全屏后重推;`XSSH_MAC_LIGHTS=1` 打 set/readback 日志。
- 给灯留的边距改成按屏幕点保底:`styles/global.css` 的 `max(78px, 70px / --zf)`(专注模式生效的是这条,权重高于 `TabBar.vue` 内那条)、`HostRail.vue` 的 `max(82px, 70px / --zf)`;`--zf` 由 `AppSidebar.vue` / `TabBar.vue` 设在各自根元素上。
- `workflow_dispatch` 也跑 release/release-mac(打 tag 前可先验通链路);README 写明校验文件是两行(dmg+zip)。

## 验证

- CI run `45166359039` 四个 job 全绿(`test-build` / `rust-core` / `release` / 首次 `release-mac`);mac job 日志有 `[build-mac] icon: build/icon.icon (Liquid Glass via actool)` —— macos-26 runner 上 `actool` 可用,而**本机 `actool` 退 134**(从没跑过 `xcodebuild -runFirstLaunch`),本机走 `.icns` 回落,两条路都见过。
- 灯位(Electron 33.4.11,dpr 2.0):10% 阶梯逐档 `setWindowButtonPosition` 与 `getWindowButtonPosition` 读回一致(1.2 → y18.25/18,2.0 → y34.25/34,1.0 → null 交回系统默认)。`getWindowButtonPosition` 存在(d.ts 2641),读回按整 pt 取整。
- 顶栏与边距(CDP 实测):各档 `.tabbar` `zoom:1`(反向缩放确认已撤);专注模式左边距 120/200/50 % = 78/78/140 CSS px(= 93.6/156/70 pt),灯占 x 13.0…64.6 pt,最低倍率也不压到控件。
- 界面走查 7 屏(默认 / 200 % / 50 % / 命令面板 / 设置 / 新建主机 / 专注模式 50 %):无错位、无裁切、无叠字。
- 门禁:`npm run typecheck` 0 错、vitest **106 文件 934 通过 | 2 skip**、`lint:i18n`、`check:contrast`(66 tokens)。两个独立审查 Agent:逻辑与安全通过;提的 3 处注释/文档矛盾(`composables/zoom.ts`、CHANGELOG 旧条、`global.css` 阈值算错)与 `setMacLights` 空吞异常都已修。

## 没验证 / 已知

- **红绿灯的真实像素位置没人亲眼看过**:本机 `screencapture` 只出壁纸(录屏权限没授给跑 Agent 的 python),CDP 截图不含系统控件。要看真实效果得开 `release/mac-arm64/X-SSH.app`。默认 120 % 档灯比系统默认位低约 5.2 pt,是方案本身的取舍。
- 包未签名、未公证(没有 Developer ID);`codesign -dv` 报 `Identifier=Electron`(继承 Electron 的 ad-hoc 签名),以后上自动更新必须换正式签名。
- `macLights.ts` 里的常量(13.0 / 18.8 / 5.75 pt)是像素测量值,macOS 或 Electron 大版本变了要重测;该 API 无 getter 之外的方式确认 OS 最终画在哪。
- 托盘图标在明/暗菜单栏下的着色、⌘W 在有标签页时关标签还是关窗口:未验。

---

# 会话记录:M3.216(2026-11-23,错误提示不再露出内部错误码 + 主机栏同系统图标压暗:v0.6.57 已发)

## 做了什么(细节见 CHANGELOG [0.6.57])

- `lib/mainError.ts`:新增 `mainErrorOr(err, fallbackKey, t)`(= `mainErrorText` 或调用方自己的默认文案,空字符串也退回默认);`TextEditor.vue` 打开 / 保存失败改走 `sftpErrorText`(原来直接打印 `r.error`,`raw-error:` 前缀都露出来);`ForwardDialog` / `ForwardsPage` / `HistorySearch` / `CommandPalette` / `SettingsDialog` 里同样的 `r.error ?? t(…)` 都换成 `mainErrorOr`(+ 测试)。
- `DirDiffDialog.vue`:失败分支里三次连续给 `err.value` 赋值、最后一次把转好的文案盖掉,改成只算一次(`diffErr` 先认 `sync-list-failed`,其余走 `sftpErrorText`);catch 里用 `ipcReason(e)`。`SessionReplayDialog.vue`:`path-invalid` 那行是没有赋值的孤立表达式,改成链式三元。
- `PublishKeyDialog.vue`:失败行的错误原来渲染三遍(`hostOpError` / `pubErr` / `mapError` 是同一个函数的别名),改成一遍;没有密钥时下拉框显示禁用的「还没有密钥」(`keyPub.noKeys`)。
- `HostRail.vue`:`quietGroups`(按 `allGroups` 判断:组内至少 2 台、系统 id 已知且全相同)给 `OsIcon` 加 `quiet` 类,`filter: saturate(.35) brightness(.85)` + `opacity .8`;悬停和当前打开的那一行恢复原色。`StartScreen.vue`:提示里的「Shift」换成 `start.splitKey`(Shift+点击 / Shift+click / Shift+點擊)。

## 验证

- 真实窗口(CDP):编辑器打开 `nginx.conf`(测试用假 SFTP 不支持读)→ 显示「Operation unsupported」,不带前缀;发布公钥对话框的空下拉框;主机栏压暗和悬停恢复,深色和浅色主题都看了;另走查了启动页、命令面板、主机栏筛选 / 多选、终端查找和右键菜单、分屏、文件页菜单、权限 / 删除确认、转发 / 发布公钥 / 回放对话框。
- 类型检查、i18n lint 通过;测试 932 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 没用真实数据看压暗效果(测试配置里的系统图标是手动设的);系统不同的分组图标不变。
- 错误提示框(右上角、距顶 52px)会盖住文本编辑器右上角的「保存」「关闭」几秒钟;要改得挪提示框,影响所有界面,没动。
- 50% / 60% 缩放下的标题栏细线、多显示器不同缩放比例、NVIDIA 绿和 CentOS 等图标的品牌色在真实数据下的样子。
- 发版顺序:先合并远程、推 `main`,最后才打标签(0.6.56 是先打标签后发现落后,标签后来强制挪过)。

---

# 会话记录:M3.215(2026-11-23,标签页键盘操作 + 全界面二次审查的小修:v0.6.56 已发)

## 做了什么(细节见 CHANGELOG [0.6.56])

- `TabBar.vue`:`role="tablist"` / `aria-selected`;标签栏是一个 Tab 停靠点(`stopId`:当前标签,被过滤隐藏时是第一个),左右 / Home / End 切换并把焦点留在标签栏,Enter / 空格调 `store.focusTerminal()` 交还终端;点击标签也调一次 `focusTerminal()`。
- `TerminalView.vue`:`focusInTabStrip()`(焦点在 `[role=tablist]` 里时,切换标签带来的 `visible` / `focused` / 挂载聚焦不抢焦点);`termFocusTick` 的监听改成渲染后再判断 `focused && visible`(点击别的标签时,这个窗格要等本次渲染才知道自己是当前窗格)。
- `StartScreen.vue`:输入框 `role="combobox"` + `aria-activedescendant`,建议列表项有 id。
- `lib/tooltipText.ts`:`splitTip` 只认「修饰键 + 键」(`Ctrl+K`、`⌘⇧P`),不再把括号里恰好含 Alt / Shift 字样的说明当快捷键(+ 测试)。
- `HostEditor.vue`:换主机时 `sections.jump` 也复位;删掉没用的 `onConnectSummary` / `appearanceSummary`;「命令延迟」输入框回到标签列,单位另成 `host.onConnectDelayUnit`。
- `TooltipLayer.vue`:主机行提示的位置越过 `aside` 的右边线;`LockScreen.vue`:新 `lock.prompt`;`SftpDrawer.vue`:路径栏靠左(`.crumb.last { margin-right: auto }`)、窄栏下标题对齐第一行工具;`SettingsDialog.vue`:`.r-desc` 加 `text-wrap: pretty` + `overflow-wrap: anywhere`。
- `i18n.ts`:17 处汉字之间的半角标点改全角;`sck.palette2` 加「(备用)」;`lock.setHint` 重写;英文的 `host.hostPh` / `host.passwordAsk` / `tmux.newPh` 缩短。

## 验证

- 真实窗口(CDP):Tab 键进入标签栏 → 左右 / Home / End 切换且焦点留在标签上(连着终端的标签也是)→ Enter 后焦点到 xterm;点击标签后焦点在终端;启动页组合框属性;主机行提示的左边在侧栏边线右侧 6 像素。走查了启动页、命令面板、主机编辑四个标签、设置五个标签、文件页、转发页、锁定页、tmux / 历史 / 传输面板、浅色主题、723 像素宽窗口、英文 / 繁体。
- 类型检查、i18n lint 通过;测试 931 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。`quietExec.test.ts` 全量跑时失败过一次,单独跑和再跑全量都过,像是偶发。

## 没验证 / 已知

- 在终端里按 Tab 是发给 shell 的,键盘用户进了终端就没法 Tab 回标签栏(终端的固有限制)。
- 50% / 60% 缩放下的标题栏细线、多显示器不同缩放比例;NVIDIA 绿、CentOS 等图标的品牌色;canvas 量不准 CJK 占位符宽度,简体 / 繁体主机地址输入框的占位符在窄窗口下是否截断,靠肉眼看着是够的。

---

# 会话记录:M3.214(2026-11-23,主机栏品牌色 + 工具图标圆角高亮 + 统一提示框:v0.6.55 已发)

## 做了什么(细节见 CHANGELOG [0.6.55])

- `HostRail.vue`:去掉 0.6.50 加的 `.rail-os :deep(.os-tile)` 中性色覆盖(品牌色回到 `OsIcon` 自己的逻辑),只留圆角 6 和 `svg` 68%;`setRowTip()`(`@pointerenter`,先于 `TooltipLayer` 的 `mouseover` 执行)按行里地址 / 名字是否被截断(`scrollWidth > clientWidth`)设置 `row.title`;`.rail-more` 有自己的 `title`。
- `TabBar.vue`:`.tool::before`(inset 6px、圆角)承担悬停 / 选中底色;焦点框 `outline-offset: -6px; border-radius: 12px`。
- `TooltipLayer.vue`(早就存在的统一提示层,不是系统提示):`.rail-host` 内的提示贴在行右边;`splitTip()`(新 `lib/tooltipText.ts` + 测试)把括号里的快捷键拆成 `<kbd>`;**修了嵌套 title 的 Bug**:`onOver` 里目标在已悬停元素内部、且找到的带 title 祖先包含该元素时,视为仍在悬停,不切换。
- i18n:`rail.hint` 改为「并排打开 (Shift+点击)」(三语种)。

## 验证

- 真实鼠标移动(`mv.cjs` + CDP `mouseMoved`):行 → 「…」→ 行 → 右上角工具;长地址行(测试配置里手加的 `gpu-cluster-17`)显示完整地址。浅色主题:主机行提示、布局图标高亮、「+」的提示。类型检查、构建通过;测试 929 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 英文 / 繁体下的提示文案、右上角文件图标的悬停、提示框在窗口右边缘附近的位置;`splitTip` 靠关键词判断括号里是不是快捷键。
- 品牌色:测试环境只有 Ubuntu 橙和通用图标,NVIDIA 绿、CentOS 等没亲眼核对。

---

# 会话记录:M3.213(2026-11-22,细线按屏幕缩放算 + 启动页窄栏:v0.6.54 已发)

## 做了什么(细节见 CHANGELOG [0.6.54])

- `src/main/index.ts` `windowOverlay()`:高度 = `Math.max(8, Math.floor((39 * overlayFactor * scale - 1) / scale))`,`scale` 取窗口所在显示器的 `scaleFactor`(没有窗口时取主屏)。0.6.53 只用了 `Math.floor(39 * factor)`,在 180% / 200% 仍盖住细线第一行。**实测方法**:`shotwin.ps1` 截真窗口,逐档设置缩放(`window.api.zoom.set(Math.log(p/100)/Math.log(1.2))`),比较页面区域和窗口右端(按钮下面)的细线行;`par.cjs` 逐行比较按钮下面和页面的颜色(浅色主题)。
- `StartScreen.vue`:`.col` 加 `container-type: inline-size`;`@container (max-width: 440px)` 里名字列改回自适应宽度。

## 验证

- 70% ~ 250% 细线一致(深色);浅色 80 / 120 / 150 / 200 逐行颜色一致;窄栏 300 ~ 520 宽度量过名字、地址宽度。类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 50% / 60% 缩放下按钮下面没有细线(Windows 按钮条最小高度);多显示器不同缩放没拖动实测。
- 主机行的原生悬停提示盖住下面一台(原有,未处理);设置、端口转发、命令面板、文件面板这轮没重新走查。

---

# 会话记录:M3.212(2026-11-22,细线通栏 + 启动页对齐 + 主机栏图标放大:v0.6.53 已发)

## 做了什么(细节见 CHANGELOG [0.6.53])

- `src/main/index.ts` `windowOverlay()`:高度 `Math.round(39 * overlayFactor)` → `Math.floor(...)`。实测(`PrintWindow` 截真窗口、量像素亮度):120% 缩放、系统缩放 1.5 时,细线占物理像素第 70、71 两行,覆盖条原来盖到第 70 行,按钮下面只剩一行;改后两行都在。其它缩放档只靠推导(覆盖条不再超过 39 × 缩放),没逐档量。
- `StartScreen.vue`:`.list` 用 `margin: 0 -10px` 抵消行的内边距,h2 / `.keys` / `.none` 去掉 10px 缩进;`.item b` 固定 190px 宽。
- `HostRail.vue`:`OsIcon` 26 → 28,`.rail-os :deep(.os-tile svg)` 宽高 68%。

## 验证

- 真窗口前后对比截图(启动页、主机栏、细线放大 4 倍);测试配置里手改 `hosts.json` 的 `lastUsedAt` 凑出 4 行最近使用。类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 浅色主题下按钮下面那一小条的颜色是否和页面一致(`windowOverlay` 的浅色底是 `#eef0f3`);其它缩放档的细线;英文 / 繁体下的启动页。
- 主机行的悬停提示会盖住下面一台(原有);「未分组」比英文分组标题大一号(未处理)。

---

# 会话记录:M3.211(2026-11-22,启动页匹配列表 + 最近使用只列用过的:v0.6.52 已发)

## 做了什么(细节见 CHANGELOG [0.6.52])

- `StartScreen.vue`:`suggestions`(按 完全相同 / 名字开头 / 名字包含 / 地址包含 排序,最多 5 台,末尾加 `{ kind: 'new' }`);`parseTarget` 把不带点的裸词当搜索词返回 null,这里对 `^[a-zA-Z0-9][a-zA-Z0-9_-]*$` 的裸词补一个 `root@词` 的新地址项;`onKey`(上下、回车、Esc);`activate(undefined)` 时把输入交给 `paletteSeed`。`recent` 先过滤 `lastUsedAt`。
- i18n:`start.asNew` / `start.newConn`;英文 `start.palette` 改成 Palette(三条提示要放进 520px 的一行)。

## 验证

- 实际操作过:多台匹配、无匹配只剩新地址、已保存主机的完整地址(不重复出新地址项)、带空格无匹配(进命令面板并带字)、上下键、Esc、回车直连、鼠标点第二行。全新配置加一台没连过的主机:不显示「最近使用」。英文 / 繁体新文案、英文提示行高度量过。
- 类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 主机名特别长时,那一行的地址会被挤掉。匹配列表没有 `aria-activedescendant`。

---

# 会话记录:M3.210(2026-11-22,启动页紧凑版:v0.6.51 已发)

## 做了什么(细节见 CHANGELOG [0.6.51])

- `StartScreen.vue`:模板和样式整体重写(单行 `.item` 列表,取最近 4 台;`.go` 细线框;`.col` 垂直居中);`onEnter` 里不含 `@` 的输入先按主机名匹配(完全同名或唯一包含 → 直接连;多台 → `paletteSeed` + 打开命令面板)。去掉了 `reachOf` 和 `OsIcon`。
- `HostRail.vue`:图标 24 → 26,颜色从 `--text-dim` 调到接近 `--text`。
- i18n:新增 `start.ph`;英文 `start.rail` / `start.split` 改短。

## 验证

- 截图看过:有主机、空配置(全新 user-data-dir)、英文 + 浅色、主机栏收起。实际操作过:输入唯一匹配的主机名回车直连、输入多台匹配的字打开命令面板。
- 类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 英文快捷键文案改短后没再截图;窄窗口没看。
- 不含 `@` 的输入只要唯一包含于某台主机名就直接连,可能把想新建的裸主机名连到已保存的主机上。
- 「最近使用」不足 4 台用过的主机时会用没连过的凑数(原有)。

---

# 会话记录:M3.209(2026-11-22,主机栏紧凑两行 + 主机弹窗第二轮:v0.6.50 已发)

## 做了什么(细节见 CHANGELOG [0.6.50])

- `HostRail.vue`(只加了文件末尾一段样式 + 图标尺寸 28 → 24):`.rail-label` 亮色;`.rail-os :deep(.os-tile)` 统一成中性底、灰色图形;`.dot.online` 不显示、`.dot.offline` 空心圈;搜索框细线框;锁图标颜色;列表底部 mask 渐隐。`stateOf()` 逻辑没动。
- `HostEditor.vue`:面板 600×430;`.row >` 的输入控件 `max-width: 300px`;终端分类改成普通行(`row stack` 是标签在上、输入在下);`goToMissing()`;`.sub` 无底色;`.sub .box-select select` 去掉内层框。**遗留**:`onConnectSummary` / `appearanceSummary` 和 `sections.onConnect` / `sections.appearance` 模板已不用,没删。
- i18n:`rail.filter` 改为「搜索」;英文 `host.termTheme` / `host.termFont` 改短(标签列 84px 放不下)。

## 验证

- 主机弹窗:四个分类、网络全部展开、密钥认证、英文 + 浅色主题截图看过;脚本检查过英文和繁体下没有折行的标签。主机栏:多选、解锁拖动、底部渐隐、空心圈截图看过。
- 类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 用户那边「DGX SPARK」分组标题是大写,是分组名本身存成了大写,不是样式。
- 主机行的悬停提示会盖住下面一台(原有)。大多数主机连不通时空心圈会很多。
- 启动页、左右并排没走查。

---

# 会话记录:M3.208(2026-11-22,标签栏焦点框 / 搜索框 / 菜单 Esc:v0.6.49 已发)

## 做了什么(细节见 CHANGELOG [0.6.49])

- `TabBar.vue`:`.tool` / `.rail-toggle` 的 `:focus-visible` 改成向内画(全局的按钮焦点框在盒子外 2px,而这两种格子和标签栏同高,上下边被裁掉);搜索框样式和计数;`onMenuEsc`(window 捕获阶段)关闭布局菜单和标签右键菜单并 `stopPropagation`。

## 验证

- 布局菜单 Esc、键盘焦点落在工具图标上、点布局图标再按 Esc 的路径,截图 / DOM 看过。脚本检查过主界面每一类可聚焦控件的焦点框是否被容器裁掉。
- 类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 标签右键菜单的 Esc 只改了代码(脚本没能弹出菜单);弹窗内控件的焦点框没排查;浅色主题和英文下没看。
- 标签本身 `tabindex=-1`,Tab 键到不了;主机栏展开 + 搜索框打开 + 窄窗口时标签条只剩一个半标签。

---

# 会话记录:M3.207(2026-11-22,主机弹窗分栏 + 命令面板紧凑单行 + 全屏程序下的闪跳:v0.6.48 已发)

## 做了什么(细节见 CHANGELOG [0.6.48])

- `HostEditor.vue`:左侧分类 `tab`(conn / org / net / term),右侧各 `section` 用 `v-show`;`tabMarked()` 画小绿点;输入控件统一成透明 + 细线框;`bodyRo`(ResizeObserver 观察正文的各个分类)负责重算「更多设置」按钮(只靠 `onUpdated` 时展开一行后不出现)。
- `TerminalView.vue`:`fitDeferred()` 先发新尺寸、本地暂不改,`writeWithPendingFit()` 在远端数据到达时把改尺寸和这批数据同步写入(xterm 内部的 `_core.writeSync`,有回退)再同帧重画;`DEFER_FIT_MS = 120`。只用于一次性的宽度变化和窗口尺寸稳定之后,字体 / DPR 等仍走立即的 `doFit()`。
- `CommandPalette.vue`:单行行样式;`livePane()` / `switchTo()`(已连接的主机回车切过去);`actionMode`(`>` 前缀);Ctrl+E 编辑;广播操作 `keepOpen`,打开面板时清 `broadcastOpen`。

## 验证

- 测试服务器改成收到尺寸变化后延迟 45ms 整屏重画,逐帧录屏:修之前退出专注模式有两帧折行错乱,修之后没有。
- 主机弹窗:新建、编辑、密钥认证、四个分类、英文、浅色主题截图看过。命令面板:切换到已连接主机、`>` 模式、Ctrl+E、广播输入框、英文 / 繁体文案实际操作过。
- 类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证 / 已知

- 真实主机(几十毫秒延迟、tmux / Claude Code)上的闪跳没看过;等重画的 120ms 里若主机正好有别的输出(tail -f、按键回显),仍可能闪一下。
- `_core.writeSync` 和 `_renderService._renderRows` 都是 xterm 私有方法:升级 xterm 后要重新逐帧录屏。
- 命令面板的 Shift+Enter 并排、密码输入子界面没实际操作;繁体下的主机分栏弹窗、启动页、左右并排没走查。
- 设置和端口转发弹窗里的输入框还是灰底,没有跟着统一。

---

# 会话记录:M3.206(2026-11-22,收起主机栏终端闪黑 + 失败提示前缀:v0.6.47 已发)

## 做了什么(细节见 CHANGELOG [0.6.47])

- `TerminalView.vue`:`paintNow()` 在 `fit.fit()` 之后和画布尺寸变化(`canvasRo`,device-pixel-content-box 的 ResizeObserver,建在 xterm 自己的之后)时同帧重画。原因:WebGL 渲染器改画布尺寸会清空画布,而它的重画排在下一帧。**调用的是 xterm 私有方法 `_core._renderService._renderRows`**(有保护,改名后不报错,只是闪黑会回来):升级 xterm 后要重新逐帧录屏确认。
- `lib/ipcError.ts`(有测试):去掉 Electron 给 invoke 失败加的包装;用在 `HostEditor.vue`、`ForwardsPage.vue`、`SftpDrawer.vue`。

## 验证

- 逐帧录屏(CDP `Page.startScreencast`):修之前收起那一下有一帧终端亮像素为 0,修之后多次收起 / 展开没有空白帧。
- 保存失败用只读的 hosts.json 真实触发过;端口转发和同步监视两处提示只改了代码,没触发。
- 类型检查、构建通过;测试 926 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。

## 没验证

- 拖动主机栏宽度、调整窗口大小、并排面板没有单独录屏;跑 tmux / htop 的真实主机没看过。

---

# 会话记录:M3.205(2026-11-22,主机弹窗细节 + 主机栏图标加大:v0.6.46 已发)

## 做了什么(细节见 CHANGELOG [0.6.46])

- 主机栏顶部 / 底部图标 `ink` 10.1 → 11.1(`HostRail.vue`、`AppSidebar.vue`)。
- `HostEditor.vue`:保存按钮「缺字段」时用 `.blocked` 描边样式并在旁边显示原因(只限这个状态,不是全局 `.btn-primary:disabled`,否则其它「忙碌时禁用」的主按钮会闪成描边);名称框常显下划线;标签行输入底;滚动条悬停才显示;`.more-anchor`(正文下边缘的零高度锚点)承载渐隐和「更多设置」按钮,按钮消失前把焦点还给弹窗(否则 Esc 失效)。

## 验证

- 构建通过;测试 922 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有)。
- 运行的应用里看过:空表单、填好、滚到底、压窄到 430px、英文界面;保存失败的红字条是手动插入模拟的。

## 没验证

- 繁体界面;真实的保存失败。

---

# 会话记录:M3.204(2026-11-22,界面整体重做:单一外壳 + 居中弹窗 + 主机分组排序 + 新扁平 logo + 缩放整十:v0.6.45 已发)

> 起因:用户逐轮看真实界面提出的一长串问题。每一轮都用真窗口截图 / 像素测量验证(`PrintWindow` 截应用窗口,连系统画的最小化 / 最大化 / 关闭一起量),不只看 CDP 页面截图。

## 做了什么(细节见 CHANGELOG [0.6.45])

- **单一外壳**:去掉「连接 / 终端 / 文件」多页面,只有主机栏 + 标签栏 + 状态行;设置 / 端口转发 / 编辑主机是居中弹窗(`ModalShell.vue`),文件(SFTP)是右侧并排面板,可展开。启动页 `StartScreen.vue`。
- **缩放**:`shared/zoom.ts`,只走 50…250% 的整十档,默认 120%;Windows 右上角系统按钮高度跟标签栏(39×缩放,留出最后 1px 细线);弹窗时系统按钮按各弹窗遮罩深浅变暗(`captionDim.ts`)。
- **主机分组与排序**(`shared/hostGroups.ts`,有测试):按名称「前缀 + 数字」自动成组(只是显示规则,不写数据),手动分组用 `group` + `groupLocked`,手动顺序用 `order`;批量移动走 `hosts:patch`(一次写盘);排序锁 `sortLocked`;默认排序改为名称自然序。
- **logo**:桌面首页的 `BrandLockup.vue`(矢量,原版「SSH」字形 + 扁平 X);`build/icon-src/flat/make.cjs`(应用 / 托盘图标)和 `lockup.cjs`(桌面 / Android / iOS 横向 logo 的 PNG)是生成脚本,**不要再跑旧的 `make_icons.py`**(会覆盖回旧版)。iOS `BrandMark.swift` 里写死的横向 logo 宽高比跟着改成 557/113。
- **顶栏 / 底栏**:主机栏标题行和标签栏同高 40px,底栏和状态行同高 40px(`--band-top` / `--band-bot`);图标统一大小、颜色和系统按钮一样亮,方框和线宽对齐到整数屏幕像素(`lib/iconSnap.ts`,有测试)。

## 验证

- 类型检查、i18n、对比度、构建全过;测试 922 通过,另 2 个是 `localAccess.test.ts` 的软链接 EPERM(原有,与本次无关)。
- 真窗口量过:顶栏 / 底栏高度、图标中线、图标大小和亮度、清晰度(边缘发虚像素的占比)。

## 没验证 / 已知

- Windows 右上角系统按钮下那条细线在真实窗口里是否连上、弹窗时那块变暗的实际效果:我这边的页面截图抓不到,只用窗口截图间接看过。
- Mac 顶栏(避开红绿灯的处理)和用 CSS 缩放的元素里的图标清晰度没实机看过。
- 拖放只用合成事件测过,没有真实鼠标拖过。
- 手机端只换了横向 logo 图片和 iOS 一个宽高比常量,没编译 iOS;命令面板里的分组仍只认手动设的分组,不认自动分组。
- 标签条在 210% 以上缩放且同时开主机栏和文件面板时被挤得很窄,标签名会被截断。

# 会话记录:M3.203(2026-11-20,SFTP 上传一律失败 + Windows 同步下载失败:v0.6.44 已发)

> 起因:用户截图——上传文件提示「1.png · 失败」「1 个文件失败」。
> **验证方式**:用 Git for Windows 自带的真 OpenSSH `sftp-server.exe`(外面套一层 ssh2 `Server` 转发 subsystem),在 **Electron 自带的 Node**(`ELECTRON_RUN_AS_NODE=1 electron.exe node_modules/vitest/vitest.mjs run …`)里跑 `SshManager` 的全部 SFTP 操作。普通 Node 26 和 Electron 33 的 Node 20 在流事件上行为不同,不要只用 `npx vitest`。

## 根因

- **上传全挂(自 v0.6.38,提交 657d8d7「先写临时文件再改名」)**:`pipeStream` 的 `close` 处理要求 `writable.writableFinished`,但 ssh2 的 SFTP `WriteStream._final()` 里先 `destroy()` 再 `cb()`,正常结束只发 `close`、不发 `finish`,`writableFinished` 一直是 false → 每次都抛 `transfer-closed-before-finish`,临时文件被清掉。现在以 `writableFinished || (writableEnded && !errored)` 为成功。`writableEnded` 能代表「数据全写完」,因为只有在读完并等完 drain 之后才调 `end()`,而 `_final` 要等所有 `_write` 回调(服务器确认)之后才执行。
- 之前测试全绿是因为用的是**模拟的 Writable**,它们会发 `finish`。新的 `src/main/uploadComplete.test.ts` 里 `ssh2LikeWrite` 模拟 ssh2 的真实行为。以后给 ssh2 流写测试,要模仿「`_final` 里销毁」。
- **服务器不支持 `posix-rename@openssh.com`**:ssh2 的 `ext_openssh_rename` 在扩展没被通告时**同步抛** `Error("Server does not support this extended request")`(没有 `code`),旧代码只认 `code === 8`。新增 `replaceRemote()`:抛错 / code 8 → 退回普通 rename;目标已存在则先挪成 `.xssh-old-<uuid>`,改名成功后删,失败放回。手机端 Rust 早就是这个思路(`sftp.rs` 的 backup)。
- **Windows 同步下载全挂(自 2026-09 daab5a0)**:`syncJob` 里 `this.parentOf(item.local)` 用 POSIX 函数算 Windows 路径的上一级,得 `/`,去 `mkdir C:\` → EPERM。改成 `dirname(item.local)`。

## 这次排查过、结论正常的

- 用真服务器跑了约 45 项:上传(小 / 大 / 空 / 文件夹 / 25 并发 / 中文空格名 / 覆盖 / keep)、下载(文件 / 文件夹 / 校验和 / 覆盖)、读写文本和二进制、putFileSilent、createFile、rename、chmod、删除、diffDirs、syncJob 三个方向 + deleteExtras + 嵌套、取消 / 暂停上传、取消下载。都正常。
- 手机端 Rust:`cargo test -p xssh-core --test live_ssh -- --ignored`(要设 `XSSH_TEST_HOST/PORT/USER/KEY`)对同一个服务器跑 `cancelled_upload_leaves_the_target_alone` 和 `sftp_round_trip_alongside_shell`,通过。这两个测试默认 `ignored`,CI 不跑。

## 已知 / 没动

- 下载中途取消会在目标文件夹留下 `<name>.xssh-part-<uuid>`:是 `downloadJob` 有意保留以便续传(`partialDownloads`),不是 bug;但用户不再重试就一直留着。
- 没有在用户的 DGX Spark 上实测;chmod / 保留权限只能在真 Linux 上验证(本机后端是 NTFS)。
- Android 0.2.2 的 Kotlin 带了 11-17 同批提交,但 `.so` 仍是 11-14 的旧库。

# 会话记录:M3.202(2026-11-19,界面同类问题全面清理——聚焦蓝框、中文标点、透底、等宽字体:v0.6.43 已发)

> 起因:v0.6.41 只修了命令面板一处的蓝框和英文逗号;用户随后在主机编辑页看到一模一样的问题,要求按「同类问题全软件排查」来做。
> **验证方式**:这次是把构建产物真的开起来截图看的(见下「怎么走查」),不是只跑检查。

## 根因与改法

- **蓝框**:`styles/global.css` 有一条 `input:focus-visible, textarea:focus-visible, [tabindex]:focus-visible { outline … !important }` 的兜底规则。文本输入框永远匹配 `:focus-visible`(鼠标点击也算),于是每个输入框都被强制画 2px 框,叠在各组件自己的聚焦提示上。现在这条规则**只管非文本控件**(checkbox / radio / range / color / file)和 `tabindex` 不为 `-1` 的元素;文本输入框全局 `outline: none`,**各自负责聚焦提示**。新增文本输入框时必须自带提示(有边框的变 accent 边;无边框的用下划线 / 行底色 / 容器边框)。
- 这次补了提示的:`HostEditor .p-name`(下划线)、`HistorySearch .bar:focus-within`、`TabBar .filter-box:focus-within`、`ForwardDialog .fw-in:focus`、`TmuxDialog .tm-new input:focus`、`CommandPalette .search:focus`。`TextEditor` 的编辑区没有额外提示,只有光标。
- **`tabindex="-1"` 不再描边**:那些是只由脚本聚焦的面板 / 滚动区(设置页 `.content`、各对话框),之前会给整页画一个蓝框。
- **中文标点**:`lib/i18n.ts` 的 zh / zh-TW 和 `src/main/index.ts` 里的中文字符串,紧邻汉字的 `, ; : ? ( )` 全部换成全角,共 339 行。**保留**「中文 (English)」这种括号里全是拉丁字母、前面带空格的写法。以后新增中文文案请直接用全角标点。
- **透底**:没有自带 `backdrop-filter` 模糊却用了半透明背景的面板改为不透明:命令面板(0.6.41)、`ConfirmDialog .dialog`、`HistorySearch .panel`、`TextEditor .editor`、全局 `.pm-dialog`。带 14px 以上模糊的菜单 / toast / 缩放提示是有意的毛玻璃,没动。
- **等宽字体里的中文**:等宽字体会把汉字逐个拉开。命令面板的说明文字、主机分组名、`.mono` 输入框的 placeholder 改用界面字体;只有地址和命令本身保持等宽。
- 其它:主机编辑页端口前的冒号改成「端口」标签;颜色去掉两个近似色(`#4dabf7`、`#fab005`),换成 `#a9744f`、`#94a3b8`,旧颜色的主机通过 `swatches` 计算属性多显示一个色块保持可选中;设置页切换分页时滚动回顶;tmux / 广播框标题去掉菜单项带来的「…」;命令面板 Enter 提示按选中项显示「连接 / 执行」。

## 怎么走查(下次照做)

- 构建后用独立数据目录起一个实例,避开单实例锁和用户真实数据:`node_modules/electron/dist/electron.exe . --remote-debugging-port=9333 --user-data-dir=<临时目录>`,再通过 CDP(`Page.captureScreenshot` / `Runtime.evaluate` / `Input.*`)驱动和截图。
- 要看「连上才有」的界面,用 `ssh2` 的 `Server` 在 127.0.0.1 起一个假服务器(接受任意密码,给一个回显 shell 和一个只读 SFTP 列表),再用 `window.api.hosts.save(...)` 塞几台演示主机。
- 结束后只杀这个 electron.exe 和假服务器的 node 进程。

## 没做 / 已知

- **Android 的 `strings.xml` 有同样的半角标点**(zh、zh-Hant 各约 50 行),没改——改了要重新出 Android 包,等用户决定。
- 没逐个截图看的:权限对话框、目录对比、公钥发布、会话回放、锁屏、文本编辑器。
- SFTP 页头部的主机地址不显示端口(连非 22 端口也只显示 `user@host`),这次没动。

# 会话记录:M3.201(2026-11-20,终端网址链接不再吞中文;iOS 审查收尾:v0.6.42 已发)

> 起因:用户截图指出 `http://192.168.10.213:8888/v1。使用现有密钥…` 整句中文都带着下划线。
> **真机没验过**:只在 Node 里拿样例过了正则、类型检查通过、CI 绿;没有在装好的应用里点过链接。

- 根因:`TerminalView.vue` 里 `WebLinksAddon` 用的是 xterm 默认网址正则,一直匹配到下一个空白;中文句子没有空格,整句被当成链接(悬停高亮、点击还会打开带中文的网址)。
- 修法(#43):给插件传自己的 `urlRegex`:**保留默认正则排除的所有字符,只多排除非 ASCII(`\u0080-\uffff`)**。第一版只写了 ASCII 白名单,把引号和尖括号放进了链接中间,`["http://a","http://b"]` 会连成一个链接、HTML 的 `href="…">` 会把标记吞进去,二次审查才查出来;别再把允许范围放宽。
- 取舍:路径里带未编码中文的网址(`http://h/中文`)只会链到 `http://h/`。要点开完整地址得是已编码形式。
- 合并时遇到:Windows 那边同时在发版(0.6.40、0.6.41),分支落后于 main,`gh pr update-branch` 后要重跑 CI 才能合;这个仓库没开自动合并,`--auto` 会报错。
- iOS 一侧同期合并了 #42(不涉及版本号、没打 tag):换主机后键盘失灵、会话结束卡死、对方突然断线不提示、主机页「搜索 / 新建」靠右下角。TestFlight 第 2 个构建(版本仍 0.1.0)已在用户明确要求下上传。**注意**:`mobile/HANDOVER.md` 审查 ⑦ 写的「直板机终端控制条靠右」已被用户否掉,现在是居中,以代码为准。

# 会话记录:M3.200(2026-11-19,连接弹窗(命令面板)外观整理:v0.6.41 已发)

> 起因:用户截图指出连接弹窗的问题——搜索框一圈蓝色描边被圆角裁切、弹窗半透明透出背后内容、看不出哪台已连。
> **真机没验过**:只有类型检查 + i18n 检查 + 对比度检查 + 构建;没人在装好的应用里看过效果。

- 改动都在 `src/renderer/src/components/CommandPalette.vue` 和 `lib/i18n.ts`(新增 `pal.hostsRecent` / `pal.connected` / `pal.newHostShort`)。
- 搜索框:用 `.palette .search:focus-visible { outline: none !important }` 压过 `global.css` 的全局聚焦描边(那条是 `!important` 的兜底规则,必须靠更高优先级 + `!important` 才盖得住),聚焦改为下边线变 accent。密码框、广播框共用 `.search`,一起变。
- 弹窗背景由 90% 透明混色改为不透明 `--bg-elev`。
- 「已连接」标记:只认 `status === 'connected'` 且带 `hostId` 的 pane;连接中的、直接输地址连的不标。回车仍然是再开一个连接,没改成跳到已有标签。
- 端口 22 不显示;搜索本来就不匹配端口(`paletteHostScore`),所以不影响搜索。
- 底部「新建主机」按钮:`onKey` 里 Enter 落在 `.hint-new` 上时直接放行,否则会去连高亮的主机。列表行自己(也是 button)用 Tab 聚焦后按 Enter 仍是激活高亮行而非聚焦行,这是原有行为,没动。
- 已知没处理:列表最后一行被滚动区域切一半;底部提示的「Enter 连接」对命令片段/操作行措辞不准。

# 会话记录:M3.199(2026-11-19,终端「选中即复制」与远端剪贴板:v0.6.39、v0.6.40 已发)

> 起因:用户在 Codex / tmux 里右键被提示「程序占用了鼠标」,选完还得再点复制;随后又报「Codex 里选中没复制上」。
> **真机没验过**:这一节的行为都只有单测 + 类型检查 + 构建产物核对,没人在装好的应用里点过;macOS 一侧完全没跑过。

## 一、v0.6.39(`d82aac5` + `c55d6f8`,已推 main、已打 tag)

- **选中即复制,永远开着,两端一致**。`lib/releaseCopy.ts`:终端上按下鼠标 → 这次手势里选区**变过** → 松开时写一次剪贴板。
  「变过」靠 `term.onSelectionChange`(清空和新选区都会触发;双击选词是在 mousedown 里就选好的,所以 `down()` 挂在捕获阶段、抢在 xterm 之前)。
  只点一下、没产生新选区 → 不写。**走过的弯路**:第一版是「按住 Shift 才复制」,第二版拿选区位置做前后比对(双击会被判成没变),都已删掉。
- 设置里的「选中即复制」开关、`store.copyOnSelect`、`settingsKeys` 里的键、三语文案一并删除;`settings.json` 里的旧值不再读,留着无害。
- 右键菜单「全选」之后直接复制(它没有鼠标松开这一步)。
- macOS 开了 `macOptionClickForcesSelection`:程序占用鼠标时 Windows 用 Shift 拖选、**Mac 用 Option**(此前 Mac 上这种情况选不了字)。提示文案按平台取 `term.shiftSelectHint` / `term.optionSelectHint`。
  **代价**:xterm 的「Option+点击移动光标」在 Mac 上大概率失效(两个选项互斥),没验证。
- CI:标签 `v0.6.39` 的 run #201 绿;**同一个提交在 `main` 上的 run #200 红**,日志要登录才看得到,原因未知(疑似不稳定用例)。

## 二、v0.6.40(0.6.39 之后的改动)

- **`allowRemoteClipboard` 默认开**(`sessions.ts`:初值 `true`,读取 `!== false`)。原因:Codex 的选区是它自己画的,复制走 OSC 52;
  0.6.38 默认关掉之后它照样提示「Copy sent to terminal」,本机剪贴板却是空的,用户无从得知。
- **闸门从「每秒一次」换成「程序占着终端 + 用户刚操作过才放行」**(`lib/osc52.ts`,`OSC52_USER_WINDOW_MS = 10_000`):
  只认该终端上的真实 `keydown` / 鼠标按下 / 从该终端开始的鼠标松开 / 终端右键菜单的选择,而且**操作那一刻**终端必须已在备用屏或鼠标跟踪模式(`programOwnsTerminal`)。
  **第一版只有时间窗(5 秒),是错的**:在提示符下对 `cat 文件` / 嵌套 `ssh` 按回车本身就是一次按键,恶意输出紧跟着到,照样放行 —— 二次审查才抓到。
  模式在按键时取样而不是写入时,所以输出里自己切备用屏不能给自己开窗。
  **不要改成 `term.onData`** —— 终端对远端查询的自动应答也走 onData,远端可以自己给自己开窗。
  已知限制:提示符下脚本直接打印 OSC 52 不再生效;占着终端的程序内部(分页器看恶意文件)按键仍放行;片段面板 / 命令面板触发的动作不算用户操作。
  大小上限(base64 ≤

... [OUTPUT TRUNCATED - 201,391 chars omitted out of 251,316 total] ...

alog、ForwardDialog、PublishKeyDialog、SessionReplayDialog、FileDiff、DirDiffDialog。**注**:`PermDialog/FileDiff/DirDiffDialog` 由父级 `v-if` 挂载、无 `open` prop,故传 `() => true`。
2. **主机编辑器关闭脏检查**:Esc / X / 点遮罩 / 页脚"取消"统一走新的 `requestClose()`——与打开时快照(`formSnapshot()` 含 password/passphrase,因为输了口令又关掉同样是丢数据)比较,有改动先弹确认(三语言新键 `host.discardConfirm`/`host.discard`);生成密钥弹层开着时仍先关弹层。保存成功/删除成功后的关闭**不走**该检查。
3. **遮罩触发统一**:TransferPanel、SnippetVarsDialog 的 `@click.self` → `@mousedown.self`(与其余 13 处一致,避免拖选文本时误关)。
4. **安卓硬编码颜色收进调色板**:6 处 `Color(0xFF...)` 之前每处都带 `if (p.dark)` 双分支(显示正确),现收进 `XsshPalette` 的 4 个新语义字段:`switchThumb`(分段/开关滑块)、`keyFace`/`keyFacePressed`(按键面板)、`barBg`(终端工具条)。深浅两套都填好。
5. **安卓触控尺寸**:改用 `Modifier.minimumInteractiveComponentSize()` 而不是直接放大尺寸——**只扩触摸热区到平台最小值(48dp),可见视觉尺寸一点不变**。应用于 `ToolbarIcon`(40dp)、`SidebarRow` 关闭键(28dp)、`SidebarSearch` 清除键(24dp)、`Segmented` 分段项、`XsshSwitch` 开关。(先前误用 `heightIn(TouchMin)` 会把可见轨道也撑大,已改正。)

**仍未做**(有意搁置,理由:收益低/风险高):安卓 `HostEditorScreen` 的 `remember` 无 key(当前导航流不可达);平板 HoverTip 在触摸设备上的表现;桌面 `--row-sel` 已删。

# 会话记录:第二十一次会话(2026-10-17 凌晨,第三轮走查:安卓 Compose 首次界面走查 + 全局一致性 + 覆层契约)

用户要求"再走查一遍所有代码,特别是 UI 细节"。这轮刻意选**前两轮没覆盖的面**:① 安卓 Compose 界面(此前从未做过界面专项走查)、② 桌面外壳/主题/全局样式一致性、③ 所有覆层的交互契约一致性。三个并行代理报 30 余条,核实后**修 22 条**。验证:桌面 typecheck(node+web)、vitest 324、build、lint:i18n;安卓 BUILD SUCCESSFUL。

**最高危(DirDiffDialog 整个外壳无样式)**:`DirDiffDialog.vue` 用的 `.pm-overlay/.pm-dialog/.pm-head/.pm-x/.pm-foot/.pm-btn` 只在 **PermDialog 的 scoped 样式**里定义(scoped 不跨组件生效),`sync-field`/`sync-dialog` 更是全库无定义 → 目录对比对话框**没有遮罩定位、不居中、无背景**,点遮罩关闭也几乎点不中。修:把这套外壳(12 条规则)提到 `global.css` 作为共享对话框壳,PermDialog 改为消费全局;DirDiffDialog 的 `sync-*` 改为通用 `dialog-field`;`pm-err` 同样提全局。**这是可复用的教训:任何被两个组件共用的类名都不能只写在其中一个的 scoped 里。**

**已修其余项**:
- 桌面外壳:`--accent-contrast` 从未定义(4 个对话框靠 `#fff` 兜底,浅强调色下按钮文字不可读)——在 global.css 三处主题定义,并由 App.vue 按强调色**亮度**自动算黑白(复用 `accentSoft` 的位置);`--row-sel/--row-sel-ring` 定义了却零消费(含 App.vue 的 setProperty)→ 删除;App.vue 的横幅抢焦点守卫只查 `.overlay`,漏掉 HostEditor 的 `.layer` → 补;StatusBar 一整套 `.fw-*` 死样式 → 删除。
- 覆层契约:`DirDiffDialog/ForwardDialog/LockScreen/SessionReplayDialog/PublishKeyDialog/FileDiff` 6 个对话框**打开时无焦点**(Esc 完全失效)——全部补 `onMounted` 聚焦 + `tabindex="-1"`;LockScreen 是**全屏拦截层**却要手动点击才能输入 → 自动聚焦;**ConfirmDialog 的 danger 确认默认聚焦破坏性按钮**(回车即删)→ danger 时聚焦取消;ForwardDialog 删除转发**无确认**(转发页同操作有)→ 补 confirm+danger;HostEditor 生成密钥弹层开着时 Esc 只关弹层、点遮罩却关整个编辑器(丢表单)→ 遮罩也先关弹层;SnippetVarsDialog 的 Enter 未过滤 IME 组字 → 中文输入法选词的回车会误提交命令。
- 快捷键:终端聚焦时 **Mod+Shift+F 双触发**(终端的 "mod+F 也开搜索" 分支没排除 Shift,同时又冒泡到全局 history)——分支加 `!e.shiftKey`。
- 原生界面:主进程 **19 处原生对话框文案硬编码简体中文**(覆盖确认、导出/导入、选目录等),语言设为 en/zh-TW 的用户会看到中文弹窗,而托盘菜单早已本地化 → 建 `NL` 字典 + `dl(key)` 异步查询(与 `TRAY_LABELS`/`resolveLang` 同源)。
- 安卓(首次界面走查):**首次进文件页列表区整块空白**(loading 时渲染空串)——加 `CenterBusy` 转圈 + 列表占位 spinner;`Segmented` 分段控件触控高仅 ~32dp、`XsshSwitch` 开关 32dp——补到 48dp 热区(视觉尺寸不变)。

**记录未修**(低危,理由充分):12 处 `Color(0xFF...)` 硬编码但**均带 `if (p.dark)` 双分支**、深浅都对,属可接受的现状;安卓开关图标 40dp / 侧栏清除键 24dp(鼠标场景为主);全体模态无焦点陷阱(Tab 可逃逸到背景,系统性改动,单开一轮更合适);HostEditor 关闭无脏检查(需设计"是否保存"三选);遮罩触发方式 `click.self`(2 处)与 `mousedown.self`(13 处)不统一(低危);`HostEditorScreen` 的 `remember` 无 key(当前导航流下不可达)。

**⚠️ 下次打安卓 APK 前**:本轮又改了 Rust 无关但改了 Kotlin,`.so` 不受影响(未动 Rust),但需正常 `installDebug`。

# 会话记录:第二十次会话(2026-10-16 晚,界面细节专项走查:3 个并行审查代理 + 逐条亲自验证)

用户要求"全面审核代码,检查所有界面细节"。三个并行代理按 HANDOVER 沉淀的界面规范(圆角变量/交互状态/节奏/三语言/空态)分块深读全部 29 个组件 + global.css + i18n,报 31 条;核实后**修掉 19 条**,其余记录。验证:typecheck、vitest 324、build、lint:i18n(新增 4 键三字典)全过。

**已修(按组件)**:
- **TransferPanel / SnippetVarsDialog:11+5 处引用从未定义的 CSS 变量**(`--bg2/--bg3/--muted`)——面板背景透明、文字直接叠在终端上。映射到 --bg-elev/--bg-elev-2/--text-dim。(代理多报了一个 --err,实际不存在。)
- **CommandPalette**:① 广播框回车**双触发**——submitBroadcast 同步关面板后事件继续冒泡到 onKey,落入通用 Enter 分支误激活选中项(输入框加 `.stop`);② 键盘 ↑↓ **从不滚动选中项进视野**,长列表下盲选(加 listEl + watch(selected) → scrollIntoView nearest);③ 空态只有一行字(补 search 图标);④ `.sub` 无 ellipsis(长 IPv6 撑行)。
- **PaneNode**:错误/关闭卡 `width: min(300px, 86vw)` 基于视口,极窄窗格中溢出且**重连按钮滚动不可达**(flex center 的经典裁切)。改 `min(300px, 100%)` + `margin: auto`。分割条命中区 1px 难以起步,加 ::before 隐形热区。
- **HostEditor**:① 有托管密钥后「浏览」入口消失,外部路径旧主机在 select 里显示空白(保留浏览 + 动态补当前路径项);② 生成密钥弹层开着时焦点漂到背景,Esc 直接关整个编辑器**丢未保存表单**(面板 Esc 先判弹层);③ 保存按钮禁用无原因(title 三语言 `host.saveDisabled`)。
- **SettingsDialog**:① 数字框清空瞬间把默认值写盘(保活被静默清 0)且框被强制写回——空输入不再提交;② 备份间隔无上限(5000h 直接入库,与 max=720 矛盾)——钳 1..720;③ 清空连接日志无二次确认(全页唯一裸奔的破坏性操作)——加确认框;④ 强调色板默认 '#6ea8fe' 硬编码暗色值(**未修**,记录)。
- **ForwardsPage/ForwardDialog**:端口校验缺 `Number.isInteger`(80.5 可通过,与 ForwardsPage 不一致);对话框无焦点 Esc 失效(已 focus)。
- **StatusBar**:长主机名把右侧徽章推出窗外(seg.host min-width:0 + host-text ellipsis)。
- **TerminalView**:右键菜单快捷键硬编码 Ctrl,macOS 实际是 ⌘(用 TabBar 同款 modKey)。
- **HistorySearch**:精确化关键词后高亮索引越界、回车静默失效(watch results 钳位);500 条截断时计数撒谎(MAX_RESULTS+ 提示)。
- **SftpDrawer**:连续同步不随抽屉卸载停止(deleteExtras 场景 UI 不可见仍删文件)——onBeforeUnmount 补 watchStop。
- **snippetVars**:变量留空回车直接把残缺命令发进终端——必填校验 + 高亮 + `snip.varsRequired` 三字典。

**记录未修**(低危/改动大):HostEditor 生成弹层的 Tab 圈禁(Esc 已修,焦点圈禁要 inert);颜色色板 title 是原始色值(要 12 色×3 语言的键);按下缩小反馈在侧栏 nav / 分组 tab 缺失(纯打磨);CommandPalette pending 态遮罩点击直接关面板(与 Esc 的"返回搜索"不一致);TransferPanel 失败行不留原因展示且无 ETA;SettingsDialog 数字框未做草稿态(空输入守卫已覆盖主要危害)。

# 会话记录:第十九次会话(2026-10-16 下午,全代码审查:4 个并行审查代理 + 逐条亲自验证)

用户要求"审查所有代码"。分四块并行深读(桌面主进程+shared / 桌面渲染层 / 移动 Kotlin / 移动 Rust),共报 24 条;**每条都亲自读上下文核实后才动手**,修掉 18 条,其余记录。验证:桌面 typecheck + vitest 324、build;Rust cargo test 36 + clippy 干净;Kotlin testDebugUnitTest BUILD SUCCESSFUL。

**已修(确认级缺陷,按危害排)**:
1. **【高·桌面】`data:exportAll` 与自动备份的 `allowLocked` 正好写反**(index.ts:1070/376):锁定状态下手动导出把**全部明文密码**写进用户选的文件(主锁形同虚设),而计划自动备份反而被锁卡死、异常被吞、静默停摆 —— 与 store.ts 注释"allowLocked 供 scheduled auto-backup 使用"完全相反。已对调。
2. **【高·桌面】同步的目录枚举失败被静默吞掉,`deleteExtras` 据此批量删除真实文件**(ssh.ts walkLocalTree/walkRemoteTree):readdir/stat 任一失败 → 部分 map → "读不到"被当成"不存在" → 1543 行起逐个 `unlink`。现在 walk 返回 `boolean`(任何读失败 = false 且传播),四个调用点全部处理:syncJob 直接中止(抛"目录枚举失败,本次同步已中止")、refreshWatchBaseline 保留旧基线、runWatchPass 跳过本轮、diffDirs 抛错不再显示错误 diff。
3. **【高·移动】通知点开会压入第二个 MainActivity**:Manifest 无 `launchMode`、PendingIntent 无 flags → 双实例各自持有 hosts 状态,`persist` 互相覆盖(空表护栏防不了"非空但陈旧")。已加 `launchMode="singleTask"` + Intent flags。**注意**:devAutoConnect 只在 onCreate 读,singleTask 下重复 start 走 onNewIntent,行为不变。
4. **【高·桌面】下载恢复队列按**失败的旧会话 id**执行,重连后全部失败还被整队清空**(sessions.ts queueDownload / SftpDrawer.resumeDownloads)。`DownloadQueueOp` 加 `hostId`(入队时从 paneBySession 取,progress 事件先于掉线事件到达,所以通常拿得到),resume 时按 hostId 映射到该主机现在的活会话;映射不到或仍失败的 op **保留在队列**(新增 `setDownloadQueue`),不再丢记录。顺带修了 showResume 误看 `transferQueue` 的笔误。
5. **【中·桌面】锁定状态下 `lock:setPassphrase` 不验证旧口令即可换新口令并解锁**(lock.ts)——与 `reset` 特意防"桌边的人"的注释矛盾。已加 `enabled && !unlocked → 拒绝`。
6. **【中·桌面】`disposeAll` 不关转发监听和 master 的跳板隧道**(ssh.ts):macOS 关窗(进程存活)后端口被旧转发占死、跳板连接泄漏。已补 `closeForwards(session)` 与 masters 的 jumpClient/sock 收尾。
7. **【中·移动】自动重连握手进行中会话被关闭 → 刚建成的 transport 整条泄漏**(Sessions.kt reconnect):`withContext(IO)` 里 openTransport 完成后协程已取消,结果被丢弃。已在取回后用 `NonCancellable` 检查 `!job.isActive`,先 `close()` 再放弃。
8. **【中·桌面】连续同步(尤其 + 删除多余文件)不随抽屉卸载停止**(SftpDrawer onBeforeUnmount):关抽屉后 main 里的 watcher 继续轮询删除,UI 无入口停止。卸载时已补 `watchStop`。
9. **【中·桌面】SFTP 目录读取无乱序守卫**(SftpDrawer.load):快速导航时旧响应后到会回填错误目录。已加 `loadSeq` + sessionId 双守卫。
10. **【中·Rust】通道打开失败后 `events` 被 take 走不归还**(ssh.rs open_channel):这条连接从此永久 `ChannelInUse`。失败分支已归还;已打开的 channel 留给服务端按超时收尾。
11. **【中·桌面】快照恢复永不落盘**(openSnapshot):closeTab 逐个 persist 空列表,restoreTabsFrom 后没有 persist → 重启全部消失。已补。
12. **【中·Rust,潜在】`Shell::eof/close` 是仅有的两个没有 STEP_TIMEOUT 的写路径**(ssh.rs:660+):死连接 + 写缓冲塞满会话循环卡死。已与 write/resize 同一套超时。当前 FFI 未导出它们,属预防。
13. **【低】杂项**:Rust `Term::new/resize` 无尺寸上限(u32 巨值 → 分配失败 abort,已钳 1000);桌面恢复/解锁重连预置的 `reconnectAttempt` 成功后不清(下次掉线跳过 1s 档,runConnect 成功已清);glob 转义漏 `\` 和 `]`(Windows 文件名匹配失败);OpenSSH config 导出把代理明文密码嵌进 ProxyCommand(已改为注释占位);移动端 SFTP progress 回调抛异常会在 Rust 侧 panic 并绕过上传临时文件清理(Kotlin 侧已 try/catch);安卓前台服务在"最后会话刚清 + 新 startForegroundService"窗口内不调 startForeground 会 5 秒崩(onStartCommand 已无条件调)。

**记录未修**(低危/改动大/已知设计):settings 跨进程 read-modify-write 的丢失更新窗口(durableFile 队列是 per-process 的);`keyManager` 生成密钥时 passphrase 经 argv 明文可见于进程列表(ssh-keygen 无 stdin 选项,askpass 方案太绕);Rust Handler 的 unbounded 队列无背压(与 HANDOVER 已知的"没人收就堆"同源,是会话轮询存在的理由);移动端编辑页保存协程挂在 rememberCoroutineScope 上、离开页面静默丢弃。

**⚠️ 下次打安卓 APK 前**:本轮改了 Rust(ssh.rs/terminal.rs),必须先 `cargo ndk` 重编 .so(HANDOVER 坑 5),否则 APK 里是旧核心。桌面 `D:\Apps\X-SSH` 未更新到本批(仍是 0.4.2)——重新 package + robocopy 即可。

# 会话记录:第十八次会话(2026-10-16 凌晨,"连接被服务器重置"排查与修复)

用户报:服务器百分百正常,但关程序一段时间后回来连接经常失败("连接被服务器重置"),手动重试几次才连上;任何第三方 SSH 都没有这个问题。截图:Ubuntu 26.04 5090(user@192.168.1.101,**端口是 22**,标签里的 5090 是主机名的一部分)。

**根因(现场实测钉死,不是猜的)**:该服务器是 **OpenSSH 10.2p1**,`PerSourcePenalties` **默认开启**——它给"做了连接却不认证"的客户端地址记分(noauth),累计超过 min(15s) 后直接拒绝该地址的新连接,拒绝时发送明文 **"Not allowed at this time"** 后断开(客户端表现为 ECONNRESET)。从这台 PC 实测:连续 8 条预认证连接后,ssh2 连接在该地址上**拒绝/放行交替**——罚分就在阈值附近摆。喂罚分的两个来源都是 X-SSH 自己:① **在线探测**(ping 偶发 4s 超时 → `sshPortOpen` 的预认证连接;每 3 分钟 + 窗口可见都探);② **失败后的自动重连**(每次被拒的连接本身就是一条 noauth,重试在给罚分续命——滚雪球)。停止重试后罚分衰减 → "重试几次就连上"。第三方 SSH 不做探测、不自动重试,所以没有这个问题。连接日志(`connectionLog`)证实 10-10 18:37–18:39 有 6 连败,之后 18:46 才 connect 成功。验证命令:`journalctl -u ssh --since -1h | grep -i "penal"`(服务器侧可见拒绝记录)。

**修复(桌面端,4 文件 + 测试)**:
- `src/shared/reachability.ts`:`SshProbeOutcome`('open'/'closed'/'down')、`sshProbeOutcome()`、`SSH_PROBE_COOLDOWN_MS`(10 分钟)、`sshProbeCoolingDown()`。**探测过 sshd 的主机进入冷却**:ping 失败的那一轮不再每 3 分钟敲一次 SSH 端口,10 分钟内直接沿用 'online';拒绝/超时的主机不冷却(没有罚分可喂,且要尽快发现恢复)。**冷却的代价**:主机真下线时圆点最多晚 10 分钟变灰。
- `src/main/reachability.ts`:`sshPortOpen` 改返三态(任何对端数据=‘open’,含罚分拒绝文本;ECONNREFUSED='closed';其余='down'),模块级 `sshProbeMemo` 按 `host:port` 记忆。注意老版 sshd(9.8/9.9)静默拒绝时客户端只看到 RST,归 'down' 仍会重试——用户这台 10.2 发文本,已覆盖。
- `src/main/friendlyError.ts`:'not allowed at this time' → 专用文案("服务器暂时拒绝连接:该地址触发了连接频率限制…");导出 `isTransientConnectError()`(reset/超时/unreachable/罚分=瞬态;**认证失败/主机密钥绝不瞬态**)与 `penaltyRetryDelayMs()`(罚分拒绝 → 30s,让衰减跑完再试)。
- `src/shared/types.ts`:`ConnectResult` 加 `transient` / `retryDelayMs`;`src/main/ssh.ts` 的 `client.on('error')` 出口在 friendlyError **之前**用原始错误标注。
- `src/renderer/src/lib/reconnect.ts`:`retryDelayMs(attempt, random, minDelayMs)` = 退避但不低于下限(罚分场景 30s 起步,重试不再喂罚分)。
- `src/renderer/src/stores/sessions.ts`:`scheduleReconnect(paneId, { minDelayMs, keepError })`(keepError 时延迟期保持失败卡 + 文案尾缀"将自动重试",不闪"正在重连");**`runConnect` 失败且 `result.transient` 时自动进入重连循环**(以前只有已建立会话掉线才重试,初始失败全靠手点);守卫 `!pane.reconnectAttempt` 防循环内双重调度;`reconnect()` 的 `cancelReconnect` 保证用户手动重连接管定时器。
- i18n:+1 键 `app.autoRetrySoon`(三字典);`npm run lint:i18n` 桌面 734×3 / 移动端对称。
- 测试 311 → **324** 全绿:`friendlyError.test.ts` 新建(含阴性对照:认证失败绝不瞬态),`shared/reachability.test.ts` +4(冷却的阳性/阴性/过期/未探测),`reconnect.test.ts` +3(retryDelayMs 的下限/抖动)。typecheck、build 通过。

**没做的(下次可做)**:手机端同样会被罚分滚雪球(M3.60 自动重连 12 次、M3.68 首连重试 3 次都没有对"被拒"拉长间隔)——把 `penaltyRetryDelayMs` 的思路移植过去;服务器侧一劳永逸的办法是 `sshd_config` 加 `PerSourcePenaltyExemptList 192.168.1.0/24`(内网全豁免),已在回复里给用户。

**二次复核(同日)**:diff 全读,逐点验证——`finish` 幂等(data 后 end/close 竞态安全;移除的 'end' 处理由 'close' 兜底,行为等价);`locked`/`jump_needs_password` 在进入连接前返回(不经过 error 出口,无 transient 字段,绝不会自动重试);`transient: !keyRejected && …` 保证指纹卡不被自动重试顶掉;循环内失败由回调自己调度(`reconnectAttempt` 守卫防双重),用户手点 `reconnect()` 的 `cancelReconnect` 接管定时器,pane 关闭后 `findPane` 为 null 安全返回;罚分下限全程透传,`keepError` 只作用于首次等待;冷却只对 'open'(见过 sshd)生效。**修掉 1 处认知**:原以为 `client.on('close')` 的掉线 error 也会带 transient——实际 settled 标志挡住,不影响。记录不改:老版 sshd(<9.9)静默 RST 归 'down' 仍每轮重试(用户 10.2 发文本已覆盖);冷却中真下线晚 10 分钟变灰;已建立会话掉线的重连没接 30s 下限(掉线前连接认证过,不是罚分主体)。验证:324 全绿 ×2、typecheck、build。

# 会话记录:第十七次会话(2026-10-15,移动端复核修复 + 0.4.1 发版)

细节在 `mobile/HANDOVER.md` M3.68。桌面侧只有发版:

- 0.4.1 已推 `main`(`668d81e`)+ tag `v0.4.1`,CI 两条都绿,Release 里有安装包。随后 `e609645` 改正 CHANGELOG(我最初把 macOS 条目误记在 0.4.1 下,其实在 0.4.0 tag 里)。
- 发版前跑过:`typecheck`、`lint:i18n`、`vitest` 311、`build`,安卓单测 JVM 全绿。
- 这台 PC 的 `D:\Apps\X-SSH` 已更新到 0.4.1(用户授权代关进程,优雅关闭 4 个进程,哈希核对一致);**之前装的是比 0.4.0 更早的构建**,具体哪一版没核。装完没启动、没点界面。
- 工作区只剩未跟踪的 `.workbuddy/`(不是我们的,没动)。

# 会话记录:二次复核(2026-10-03,启动闪跳 + 主机密钥确认)

- **启动闪跳的补漏**:启动偏好是窗口创建那一刻读的,渲染进程崩溃后主进程会 `win.reload()` 一次,重载拿到的是旧值。`loadSettings`
  恢复读这五项,但**只在设置里有值且和当前不同时才改**(正常启动两边相同、什么都不动);缩放同理(`App.vue` 读设置里的 `zoom`,和当前不同才恢复)。
- **主机密钥确认(第十五次会话那批)审出 8 条,全修**:
  1. **卡片上没有指纹** —— 用户点「信任」时根本看不到在信任什么,等于多点一下的静默信任。现在卡片显示「服务器出示的指纹」,
     密钥变更时再显示「之前记录的指纹」(划线);格式和 `ssh-keygen -lf` 一样(`SHA256:` + base64 无填充,`shared/hostKey.ts formatFingerprint`,
     存储仍是 sha256 hex)。设置 → 安全的 known_hosts 列表也改成这个格式。
  2. 主机密钥类报错原来显示主进程硬编码的中文、跳板机不说是哪一台(交接文档写的「已按语言翻译」与代码不符)。现在按 `code` + `keyHost`
     走四条新文案(未信任 / 变更 × 目标 / 跳板机,带 `{host}`),三字典齐全;这类情况不再弹 toast(卡片已经说明)。
  3. `ssh:trustHostKey` 原来什么都不校验。现在 `SshManager` 记住每个 host:port **最近一次被拒的那把钥匙**(`noteRejected` / `takeRejectedKey`),
     只有和它完全一致才写入(用一次就作废),外加类型 / 64 位 hex 校验;信任动作记连接日志(`trust-host-key`)。渲染层收到拒绝就直接重连,
     让卡片按服务器当前出示的钥匙重新出现。
  4. 换了新钥匙时 `firstSeen` 重置(原来沿用旧钥匙的日期)。5. 钥匙 / 主机 / 端口三项一起赋值(原来钥匙可能沿用上一台的)。
  6. 跳板机 `keyPort` 默认 22。7. 删掉了「没有指纹就忘掉目标记录」的兜底(会忘错机器)。8. 主机密钥被拒时自动重连不再重试(原来最多重试 6 次、卡片一直不出现)。
  新测试:`shared/hostKey.test.ts`(3 条,和 node 的 base64 对照)、`connect.test.ts` 加一条「只能信任刚被拒的那把、换钥匙 / 换端口都不行、只能用一次」。
  桩页面截图核对了未信任 / 变更两种卡片。typecheck、vitest 299、lint:i18n、build 都过。

# 会话记录:启动闪跳修复(2026-10-03)

用户:侧栏收起的状态下打开程序会闪跳。原因:侧栏收起 / 宽度 / 专注模式、连接页的卡片 / 列表和排序都在 `loadSettings` 里**异步**读,
第一帧按默认值(展开 224px)画出来,读到设置后再收起、还带 0.2s 宽度动画;缩放比例也是挂载后才在 `App.vue` 里恢复,先画一帧 100%。
现在这些都放进主进程启动时同步交给页面的 `UiPrefs`(`readUiPrefs` → 启动参数 → preload `api.prefs`):store 的 `state()` 直接用它们
做初值(`bootPrefs`),`loadSettings` **不再重读**这五项(否则第一帧一个值、过一会儿又来一个);preload 里在页面任何脚本之前就
`webFrame.setZoomLevel(prefs.zoom)`。验证:桩页面在第一个 `.sidebar` 出现时量宽度 = 最终宽度(收起 64 / 展开 300)、启动期间
没有任何 `sidebar:width` 过渡;真程序用临时 `--user-data-dir`(预置 settings.json)+ CDP 读到 `api.prefs` 正确、侧栏一开始就是 64、
列表视图直接是列表。typecheck、vitest 295、build 都过。

# 会话记录:第十五次会话(2026-10-03,凭据安全收尾,桌面侧)

用户方向:把上一轮排好的两层做完——**TOFU 统一(桌面版首次改人工确认)** 与 **凭据 zeroize**。
移动端 M3.65(字标)那批未提交改动**不属于本会话**,未动;「语言」指桌面版(已在 `f6fef73` 做完),
只补了「待亲眼看」。本会话的全部改动 = 凭据/密钥安全那一层。

- **TOFU 统一(桌面版,8 个文件 + 测试)**:见「架构要点」新增条。改动:`shared/types.ts`(`ConnectResult`
  加 code / key / keyHost / keyPort)、`main/ssh.ts`(`connect` / `connectJump` 两处 `hostVerifier` 未知 / 变更
  统一拒绝;跳板失败改抛带身份的 `KeyError`;`connect` catch 透传;两个 verifier 统一 `String(hashedKey)`
  归一化)、`main/index.ts`(新 IPC `ssh:trustHostKey` 显式写指纹)、`shared/ipc.ts` / `preload/index.ts`
  (通道 + 暴露)、`renderer/src/stores/sessions.ts`(`Pane` 存 `hostKey / hostKeyHost / hostKeyPort`;
  `trustAndReconnect` 改「显式写入 → 重连」,无指纹时退回原 forget 路径)、`components/PaneNode.vue`
  (unknown 也走确认卡,按钮 / 文案按 unknown vs changed 区分)、`lib/i18n.ts`(三字典各 4 键)。
  测试:`src/main/connect.test.ts`(新,真 ssh2 服务器 5 条:已记录直通 / 未记录拒且不留痕 / 变更拒
  保留旧记录 / 未记录跳板在凭据送出前拒且不给隧道 / 已批准跳板走 direct-tcpip **双向**通道连到目标
  shell——ssh2 服务端对 `direct-tcpip` 发 `'tcpip'` 事件,数据是 `{destIP, destPort}`,**字段名是
  `destIP` 不是 `destAddr`**,客户端发的 `forwardOut` 目标地址在 `srcIP`/`srcPort` 里,**别按 RFC 想当然**)。
  验证:`typecheck`、`npm.cmd test`(295)、`lint:i18n`、`build` 全过。**应用内点验只做了第一种形态**
  (首次连接未信任卡,证据见「下一步」;② 变更卡、③ 跳板机卡未验,装 `D:\Apps\X-SSH` 后补)。
  点验用临时 profile(`--user-data-dir` 指向 `%APPDATA%\x-ssh-verify-15`)+ 回环假 sshd(ssh2 真服务器,
  ed25519 主机密钥持久化在 PEM 里以便跨重启身份稳定),全程不碰真实 userData;收尾已核对真实
  `known_hosts.json` 仍是 28 条、`hosts.json` 15 台、无 `127.0.0.1` 测试残留,临时目录与副本已删。
- **凭据 zeroize(核查,无代码改动)**:Rust 核心**认证完成后不长期持有明文凭据**——`Ssh` 结构体不含
  `Auth` 字段(russh `Handle` 不持有凭据,`Target.auth` 是 `connect` 的栈局部,返回即 drop);`russh::Method::Password`
  与 `ssh-key` 各算法的私钥在 Drop 时 zeroize(逐行核过 registry 源码:`russh-0.63.3` `auth.rs`、
  `ssh-key-0.7.0-rc.11` 各算法模块)。`SshError` 各支的 Display 全是固定短语(如「The key is encrypted」),
  不回显口令 / PEM —— 经 `FfiError::Message` 进 logcat / 界面这条路不泄凭据。所以 T2 的结论就是
  「**核心侧无需新增零化代码**」,证据写进了 `mobile/HANDOVER.md` §6。
  **唯一长期持有者是 Kotlin 侧**:`HostStore.load` 启动即把保存过凭据的主机全部解密成 `String`
  常驻进程列表;`String` 不可变,清零也留字节,只能等 GC(会话级 `credentials=null` 已做)。列为已知残留,
  下次单独立项(要重定义 `Host` / `Secrets` / `unlockCredentials` 契约,不是小活)。

# 会话记录:第三次复核(2026-09-30,后台识别 + 连接页新改动)

两个子代理分别审主进程(后台识别)和渲染层(连接页等),自己跑了几何审计 + 真实键鼠验证。修掉的:

- **后台识别(`quietExec` / `detectMissingOs`)**:超时从一开始就算(原来在跳板 / 代理连好之后才开始计时 —— 代理接了 TCP 不回握手就永远挂住,整个运行期不再识别);`connectProxy` 加 15s 握手超时,并把 socket 立刻交给调用方(`track`),超时时能关掉;所有退出路径(超时、出错、`client.connect` 同步抛错 —— 加密私钥没存口令时 ssh2 会同步抛)都关掉跳板、代理 socket 和客户端;真连接里 authConfig 失败也会关代理 socket 了。**跳板机密钥也必须已记录**(原来 `connectJump` 会在后台首次信任跳板机并送出保存的凭据)。忙标志在第一个 await 之前占住(两次探测同时结束会并行跑两轮、同一台登两次)。`store.setOs(id, os, at)`:地址已被改掉就不写(否则把旧机器的系统写到新地址上)。锁定 / 没有可用凭据时不算「试过」;中途关掉开关会停。登录被拒(密码错)或 shell 答不上来的地址记进 `osDetectFailed`(main 专用设置键),**一周内不再试** —— 原来每次启动都会用错密码登录失败一次;失败也记连接日志(`error` / `os-detect`)。`/usr/lib/os-release` 也读;`OsIcon` 的 arch 判断改成整词(Archcraft 不再冒用 Arch 标志)。测试新增 3 条(跳板密钥未记录拒绝、代理不回握手时按时超时且关闭 socket —— 做过阴性对照、坏私钥快速失败)。
- **搜索框快速连接**:「22.04」「web.prod」、半截 IP 这类不再被当成地址 —— 建议只在写了 `user@` / `:端口`、或正好是某台已保存主机的地址、或筛选结果为空时出现;回车:有建议走建议,否则筛选只剩一台就连它。已保存主机按不区分大小写的地址匹配(端口 / 用户名写了才比),建议里显示那台主机的名称和 user@host。建议只响应左键单击。
- **需要输密码的已保存主机**:点卡片 / ▶ / 回车 / 打开 SFTP / 端口转发页的「连接」原来都打开一个空的命令面板,现在 `store.askPasswordFor(host)` 让面板直接停在这台的输密码步骤(`palettePasswordFor`)。
- **卡片细节**:悬停让位只在窄卡片(或没有时间的宽卡片)上发生(原来宽卡片悬停也会让名字重新截断);显示 ⋯ 的条件从 `:focus-within` 改成 `:has(:focus-visible)`,菜单只有从键盘打开时才把焦点送进去 / 送回来 —— 原来右键或点 ⋯ 后焦点留在卡片上,⋯ 一直不消失、时间一直隐藏;Menu 键打开的菜单能用上下键。「已连接」只数已保存的主机。离线点去掉 0.6 透明度(浅色主题下对比度太低)。
- **最窄窗口**(容器 ≤ 560px):页头工具另起一行、统计 2×2、列表行去掉地址列(原来 ＋ 被裁掉、统计文字挤出边界、列表 ▶ 被裁)。注意这几条要写成 `.page-head .page-actions` / `.rows .hrow`,文件后面同优先级的规则会盖掉它们。
- **端口转发**:「连接」按钮连接中禁用(原来能连点开出多个会话)。**SFTP 页**本机栏名称 / 路径至少 80px(通配框先让),路径行字号颜色和远程一致。删了 `.sel-count`、`.state` 等无用样式,合并重复的 `.live`。

验证:typecheck、vitest 290、lint:i18n、build 都过;`run30.js`(搜索框各种输入 + 右键后焦点)、`run31/32.js`(700 / 1267 / 1440 宽)截图核对。

# 会话记录:新界面第二次全面复核(2026-09-29)

用户要求「二次复核所有 UI 和细节以及设计的逻辑合理性」。做法:三个子代理分块读代码(页面框架 / 主机编辑 + 设置 / SFTP + 终端 + 主进程),
自己用无头 Electron 把每页深浅色、宽窄窗口截一遍并跑 DOM 检查(溢出、截断、无标签的图标按钮),再用真实键鼠事件逐条验证修复。
修掉的(细节分别记在上面「架构要点」对应条目里):

- **连接页**:排序菜单被卡片盖住(水印时代留下的每段 `z-index:1` 各自成层,全删了);「打开 SFTP」要等连上才换页 —— 原来连失败也跳到 SFTP 页,显示的是**另一台已连主机的文件**(`store.openSftpFor`,连接中按钮变灰防重复点);`Ctrl+F` / `/` 有对话框时不再把焦点抢到背后的搜索框;卡片 / 行支持空格键,⋯ 菜单键盘打开时焦点进菜单、上下键移动、关掉回到按钮;搜索无结果改成图标 + 「没有与「xx」匹配的主机」+ 清除按钮,这时不再显示「新建连接」格子;窄窗口时搜索框可收缩、卡片最小宽不超过内容宽;启动恢复标签期间不先闪一下连接页(`booted`)。
- **主机编辑**:地址拆分误伤、点标签行删标签、焦点丢失后 Esc 失效(见上);私钥没有托管密钥时补回「浏览…」;四段说明文字(跳板机 / 代理 / 端口转发 / 连接后执行)放回展开面板里;地址占位缩短成「域名、IP 或 user@host:port」(原来被截断);颜色块有名字。
- **设置**:Esc、录快捷键、连接日志、窄屏、分段控件浅色(见上);备份几行补上标题(「主机备份(JSON)」「完整备份」「~/.ssh/config」),OpenSSH 那行按钮原来写的是「导出备份…」,改成「导入… / 导出…」。
- **端口转发**:见上「端口转发页」。
- **SFTP**:本机面板上放下文件后投放层一直盖着远程列表(放下事件在本机面板被拦住,外层计数没清零)—— 现在 `onLocalDrop` 和 `dragend` 都清零,且只有从系统或本机面板拖进来的文件才显示投放层(远程行之间拖动不显示「放下上传」);对话框里的文本框 / 下拉打字不再触发文件快捷键(在部署命令框按退格原来会让本机面板返回上一级,按 Delete 会弹出删除本机文件);筛选隐藏的行自动取消选择(原来「删除(2)」实际只删 1 个);菜单打开后按实际尺寸收回窗口内(原来按 170×210 估,文件菜单下半截会出屏);行悬停按钮会把焦点切到远程面板。
- **其他**:命令面板的主机用系统图标、选中用 `--selected`;命令面板里的片段和 tmux 附加会先切到终端页(原来在连接页也会往看不见的终端里打命令);没有标签时终端页不显示搜索 / 布局按钮;浅色主题的 `--ok` / `--warn` / `--danger` 加深(黄字在白底上原来约 1.4:1);macOS:非终端页顶部 20px 可拖窗口、侧栏字标下移让出红绿灯、专注模式时标签栏左边让出 78px(`<html class="mac">`,`main.ts`)。
- 主进程:系统探测超时的计时器清掉。

没改、记一下:探测系统用的 exec 在 authorized_keys 带 `command=` 的主机上会让强制命令多跑一次(无终端),目前没有开关;SFTP 页没有「再开一台」的入口(从连接页卡片菜单「打开 SFTP」)。
验证:typecheck、vitest 281、`lint:i18n`、build 都过;`scratchpad/ui/run19.js` 用真实键鼠验证了上面每条交互修复。

# 会话记录:第十二次会话后半(2026-09-27 晚,提交 `f6fef73`)

- **繁体中文 + 跟随系统**:`i18n.ts` 加 `zh-TW` 字典(台湾用语,640 条),设置里语言四个按钮,`src/shared/lang.ts` 做系统语言识别,
  托盘菜单也按同一套规则。没存过语言时**从默认简体改成了跟随系统**(英文 Windows 上会显示英文)。
- **设置 / 主机列表防丢失**:见上面「架构要点」里「设置文件不能丢」那两条(`durableFile.ts`、`will-quit` 等写完)。
- **右键复制**:见「架构要点」里「右键「复制」在 Codex 这类程序里是灰的」。
- 部署:`D:\Apps\X-SSH` 已是这版(robocopy 后 `app.asar` / `X-SSH.exe` 哈希与 `release\win-unpacked` 一致)。
  桌面快捷方式那个 `%USERPROFILE%\Desktop\X-SSH` 目录现在不存在,只部署了 `D:\Apps\X-SSH`。
- 测试 267 条(新增 `settings.test.ts` 8、`store.test.ts` 3、`durableFile.test.ts` 7、`lang.test.ts` 20);
  `store.test.ts` 与 settings 的"半截文件"用例拿旧实现跑全失败(阴性对照)。
- 移动端这一轮见 `mobile/HANDOVER.md` M3.60–M3.62。

# 会话记录:第十二次会话复核(2026-09-27)

把上一个会话(第十、十一次)留在工作区、还没提交的改动逐文件读了一遍,找出 2 个 bug;
用户又要求把复核中发现的老问题一起修掉。全部在 `e90222a` 里提交。

**这批改动里的 bug**

1. **移动端「密码 读不出来」永远不出现**。`brokenSecrets` 拿 `Host.locked*` 去判,可 `HostStore.load`
   只往 `locked*` 里放**加锁**的密文,而加锁的又被排除在外 —— 一条都报不出来。测试之所以绿,
   是因为它手工造了 `Host(lockedPassword = 普通密文)`,一个 `load` 永远产生不了的状态。
   改成 `load` 解密时就记下 `Host.unreadableSecrets`(顺带不再在每次重组时解密三条)。
   `SecretState` / `readPlainOrNull` / `brokenSecrets` 删掉,`UnreadableSecretsTest` 只用 `load` 真会给的形态;
   阴性对照做过。详见 `mobile/HANDOVER.md` M3.58 第 3 条。
2. **条目名检查把 Windows 规则套到了所有平台**(`shared/localPaths.ts`)。同一套检查也管重命名和删除**已有**文件,
   于是 macOS / Linux 上 `backup-10:30.tar` 这种名字列得出来、删不掉也改不了名。Windows 专属规则
   (保留字符、结尾的点和空格)现在只在 Windows 上生效;NUL 和越权写法各平台都拒。补了 4 条测试。

**顺带修掉的老问题(改动之前就有)**

3. **本地面板在 macOS / Linux 上拼出反斜杠**:原来一律 `dir + '\\' + name`,得到 `/Users/me\notes.txt`。
   现在 `localJoin` / `localParent`(`shared/fsUtils.ts`)看路径本身的形态选规则。
4. **在 `C:\Users` 点「上一级」到了奇怪的地方**:原来得到 `C:`,而 Windows 把 `C:` 理解成
   "C 盘上的当前目录"(`path.normalize('C:')` 是 `C:.`)。现在落在 `C:\`,`C:\` 再往上还是它自己。
5. **递归改权限让文件夹进不去**:原来文件和文件夹一律用同一个权限,选 644 递归下去,所有文件夹都没了执行位。
   现在文件夹凡是有读权限的位置同时加上执行位(chmod 的 `X`,`treeDirMode`),文件严格按所选;
   单个条目、不递归时照原样。勾选框文案同步改了(中英文)。

**小整理**:`decideStatusEvent` 的 `markClosed` 改名 `setStatus`(它对 connecting / connected 也用);
`index.ts` 里一个顶层函数缩进错了、两处注释顶格;`formatBytes` 的注释提到一个不存在的参数。

**验证**:桌面 typecheck 干净、vitest 229 个、`electron-vite build`、`lint:i18n` 都过;安卓 33 个 JVM 单测过。
**没在运行中的桌面应用里点过** —— 改权限和本地面板这两块只有单测覆盖,下次用桌面版时顺手试一下。

# 会话记录:全面复核与修复(2026-09-26)

## 二次复核(同日,PC 端)

改完之后又自己通读了一遍改动,查出并修掉 5 个问题。这一步值得单记 —— 测试全绿并不等于逻辑对。

**真 bug 两个**

1. **`resolveInside` 拒绝一切根目录下的操作**(`shared/localPaths.ts`)。包含性判据写成 `base + sep`,
   而 `normalize("C:\\")` 会保留尾分隔符,于是前缀变成 `C:\\` —— **驱动器根目录下什么都建不出来**,
   带尾斜杠的目录同样中招。改成"路径已以分隔符结尾就不再补一个"。
   补了两条测试,并用阴性对照确认它们在旧逻辑下会失败(正好那两条挂)。
   真实路径上端到端验过:家目录能列(65 项)、`C:\` 下能建、四种越权写法仍全被拒。
2. **`closePane` 里的 `pane.sshSessionId!`**(`stores/sessions.ts`)。`await confirm(...)` 会让出,
   期间会话可能掉线把 id 清掉,之后这个断言就把 `undefined` 发过了 IPC。改成重新读一次再判空。

**我自己留下的三处噪音**

- `decideStatusEvent` 的 `retired` 参数是死的(真正的判断在 `applyEvent` 里提前返回,抽函数时写在了两层),
  另外 `reconnectAttempt` / `connectRetries` / `notify` 传了或返回了却没人读。接口收成实际用到的三个,
  那条测死分支的测试也删了。
- `TransferPanel` 里 `statusText` 和 `isCancelled` 导了没用(改包装函数时留下的)。
- 三处拒绝返回值是英文 `invalid name`,而它们会直接显示在新建/重命名弹窗里,旁边的错误都走 `friendlyError` 是中文。
  统一改成中文。另有一处注释写着 "refusals are logged" 但代码里没有日志,改成与实现相符。

**顺带核实的**

- `emitProgress` 是所有进度事件的唯一出口,而三条取消路径都是「先发终止事件、后删 `cancelledJobs`」,
  所以新加的 `cancelled` 标志每次都读得到 —— 逻辑成立。
- `settings:set` 的 15 处**直接调用**(绕过 `store.saveSetting`、拿不到拒绝日志)用的键全在白名单里;
  测试的扫描模式原本只覆盖两种写法,第三种是巧合命中,已写明确。

**复核中发现但没动的**:`ForwardDialog`、`PaneNode`、`App.vue`、`glob.ts` 里还有几处非空断言,
都在这一轮没碰过的代码里,逐处判断需要各自的上下文 —— 属于重构,不该混进来。

**这一轮踩的坑(工具层面)**

- **PowerShell 的 `Set-Content -Encoding UTF8` 会写 BOM**,用它改 `App.vue` 时加了 BOM 并把 9 个中文字符变成乱码
  (还会按 LF 重写、丢掉 CRLF)。已从 git 还原,之后改写文件一律走 Node。
- **`\u001b` 在 Node 里既是「ESC 字符」也是「反斜杠-u-0-0-1-b 这段文本」**,用它做查找替换会把已经正确的转义也一起改掉。
  Rust 字节串又要 `\x1b` 而不是 `\u{1b}`(后者编译不过)。这一处来回改了三遍才对。
- **测试期望值自己写错一次**(`ESC[1;2A` vs `1;3A`):公式是 `1 + Alt(2) + Ctrl(4)`,Shift 那一位由实体键盘分支另算。

通读全部代码后做的一轮修复。范围:**真缺陷 + 重复实现 + 测试盲区**,不做架构重构。
每一条都跑过 `typecheck` / `build` / `lint:i18n` / 桌面 `test` / `cargo test` / `clippy` / 安卓 `testDebugUnitTest`。

## 一、真缺陷(每条都有测试钉着)

### 移动端(会永久丢凭据的那一类)

1. **加锁主机 + 换登录方式会丢凭据**。`HostDraft.build()` 里三条 `locked*` 密文是无条件透传的,`carriedSecrets()` 把规则抽出来并配测试。
2. **加锁记录可能带上一条普通密钥的密文**(最严重)。`buildHostForSave` 兜底沿用旧密文时没看它是不是 `L:` 前缀 —— 那一条落盘后 `Secrets.open` 只认普通密钥、`readLocked` 只认 `L:`,`lockSecrets` 却写着 true,密码**两边都读不出来**。`carriedLocked()` 拒绝这种组合。
   - **阴性对照做过**:把修复临时禁用,只有为它命名的那条测试失败,其余全过。
3. **"没存过"和"存了但读不出来"分不开**。重装/密钥库被清之后 `Secrets.open` 返回空串,界面说「未保存」,用户以为从没存过而反复重填。~~新增 `SecretState` / `readPlainOrNull`~~ —— **这一版从没生效过,第十二次会话重做**(见下面「第十二次会话复核」第 1 条)。

### 桌面端

4. **`settings:set` 接受任意键**:而 `masterLock` 就在同一个 settings 文件里 —— 渲染层改掉它,内存里的 `MasterLock` 要到下次启动才发现。现在有白名单(`shared/settingsKeys.ts`)。
   - 补完白名单后跑了一次源码扫描核对,**发现漏了 `sftpTransferHistory`**;这条审计固化成测试,加了新键忘了登记会**测试失败**而不是运行时静默。
5. **`local:*` 五个 handler 的路径只做 `join`**:`local:delete` 还带递归。`join(dir, "../..")` 走得出去,`join(dir, "/etc/passwd")` 顶掉 dir。现在条目名必须是单段(`shared/localPaths.ts`),越权、Windows 保留名、兄弟目录前缀都有测试。
6. **重连竞态**:`reconnect()` 里 `void disconnect()` 之后立刻清 `sshSessionId`,而那条会话的事件随后才到 —— 被当成新会话掉线,自动重连失效、甚至把刚建好的连接判成 error。`retiredSessions` 认得出主动退役的会话。
7. **`errorCode` 只在连接成功时清除**:一个曾以 `locked` 失败的 pane,`handleNetworkOnline` 的 `!errorCode` 判据会**永久为假**,自动恢复对它失效。改成重试开始时就清。
8. **取消态在英文界面被当成失败**:`SftpDrawer` 与 `TransferPanel` 各写一份取消判定,都匹配中文 `"已取消"`,而英文的 `sfp.cancelled` 是 `"Cancelled"`。主进程现在写结构化的 `cancelled` 标志,不再靠比对文案。

## 二、重复实现收敛

- `transferFormat.ts`:`fmtSize`/`fmtBytes`/`fmtAgo`/`timeAgo`/`isCancelled`/`statusText`/`pct` 原来在两个组件里各一份(略有出入,取消判定就是因此分叉的),现在一处。
- `fsUtils.ts` 新增 `windowsJoin`/`windowsParent`(本地面板用,与 POSIX 版刻意分开:远端恒为 POSIX,本地是这台机器),配 7 个边界测试。
  (第十二次会话:本地面板改用按路径形态选规则的 `localJoin` / `localParent`,macOS / Linux 不再拼出反斜杠。)
- `Lock.reset` 与 `disable` 的实现逐字相同 → 抽 `forget()`。
- `store.ts` 里两处 `const { x: _p } = …; void _p` 的绕法 → `stripRuntimeFlags()`。

## 三、清理

- **`App.vue` 里 92 行死样式**(`.idle*`)。注意:`PaneNode.vue` 在**用**这些类名,但它有自己完整的一份副本(带 `position: absolute`,那才是生效的);App.vue 那份在 `<style scoped>` 下永远不适用。删之前扫过子组件确认。
- `CommandPalette` 的 `if (store.snapshots.length || true)` 恒真分支、`selected.value = 0` 的重复赋值。
- `index.ts` 里一个悬空的文档注释(常量早就挪走了)。
- **主进程 21 处非空断言归零**:`requireSshManager()` 让假设显式,能早于窗口创建的 handler 自己判空。
- **5 个裸控制字符**。`HardwareKeys.kt` 的 `ESC`、`DEL`、**NUL** 是作为真实字节写进源码的(编辑器里看不见、评审也看不见 —— 手册里记的坑 56 就是这个),`FontPicker.kt`/`TerminalScreen.kt` 的 U+001F 分隔符、`terminal.rs` 的 ESC 同理。全部换成转义,值不变。

## 四、测试与工具

- **桌面端 140 → 218** 个用例。新增 `settingsKeys`、`localPaths`、`reconnect`、`transferFormat`、`fileMode` 五组。
- **安卓端从零建起 JVM 单测**(`app/src/test/`,原来一个测试目录都没有):`CredentialCarryTest`、~~`SecretStateTest`~~(第十二次会话换成 `UnreadableSecretsTest`)、`LocalNetworkTest`、`KeyEncoderTest`,共 32 个。为此在 `build.gradle.kts` 加了 `testOptions` 与 JUnit。
  - `KeyEncoderTest` 值得留着:按键编码错了**不会报错**,发出去的是合法但错误的字节,远端要么插进正文要么不认。DECCKM(应用光标)、Ctrl 映射、SGR/X10 滚轮、括号粘贴都钉住了。
- **`scripts/lint-i18n-mobile.mjs`**(新):校验 `values/` 与 `values-en/` 的键集合与占位符对称,并检查 Kotlin 里的 `R.string.*` 都有定义。已并入 `npm run lint:i18n`。它同时报出「还没迁移的硬编码中文界面串」的**数量**(现 41 条,分布在 7 个文件),这个数就是迁移进度。
- **CI 增加 `rust-core` 作业**:`cargo test --workspace` + `cargo clippy -- -D warnings`。移动端核心不需要设备,本来就该进 CI。

## 五、组件拆分(保守)

只把**边界清楚、自成一体的**挪出去,不动内部逻辑:`SftpDrawer` 2961 → 2571 行。
- `PermDialog.vue`(chmod):连样式一起搬走,位运算抽成 `fileMode.ts` 并配 16 个测试(八进制/位/符号三种表示必须一致 —— 显示错了会把错权限应用到真文件上)。
- `DirDiffDialog.vue`(目录对比):只读,自带扫描。
- `SettingsDialog.vue` 1935 行**没动**:它的各个分区共享大量状态,按现在的把握拆容易把行为改掉。留作下次。

## 六、这一轮自己踩的坑(记下来)

- **PowerShell 的 `Set-Content -Encoding UTF8` 会写 BOM**。用它改 `App.vue` 时加了 BOM 并把 9 个中文字符变成乱码(9800 行的 `Set-Content` 还会按 LF 重写、丢掉 CRLF)。已从 git 还原,之后所有文件改写一律走 Node。`strings.xml` 也被这个坑过一次。**改这个仓库里的非 ASCII 文件,不要用 PowerShell 写回。**
- **`\u001b` 在 Node 里既是「ESC 字符」也是「反斜杠-u-0-0-1-b 这段文本」**,用它做查找替换会把已经正确的转义也一起改掉。Rust 字节串又要 `\x1b` 而不是 `\u{1b}`(后者根本编译不过)。这一处我来回改了三遍才对。
- 测试期望值自己写错一次(`ESC[1;2A` vs `1;3A`):**公式是 `1 + Alt(2) + Ctrl(4)`**,Shift 那一位由实体键盘分支另算。

## 七、还没做

- 移动端 41 条硬编码中文串迁到 `strings.xml`(需要给 7 个 Compose 文件引入资源,改动面不小,而且要在真机上过一遍)。
- `masterLock` 那条路还能更严:目前只是拒绝渲染层写,没校验值本身。
- 桌面端仍然**没有组件测试**(218 个用例全在纯逻辑层)。

---

# 更早的会话记录
### A. 既有功能(第 1~3 轮,已完成并打包)
本地端口转发、代理跳转、分组 + OpenSSH 导入、命令片段、已知主机、通知、状态栏、标签颜色、命令面板、多行粘贴确认、自定义终端主题、下载断点恢复、i18n 框架;全站 i18n 迁移;欢迎页 `user@host` + `<code>` 强调;`documentElement.lang` 初始化。

### B. 本轮新增功能(全部 typecheck/build 通过)
1. **SSH Agent 转发 `-A`** — 主机级 `Host.agentForward`;主进程 `config.agentForward` + 自动取 agent socket(`ssh.ts`、`HostEditor.vue`、`shared/types.ts`)。
2. **连接后自动命令** — 主机级 `Host.onConnect`;shell 就绪后 `stream.write(onConnect + '\n')`(`ssh.ts`)。
3. **标签拖拽排序** — `TabBar.vue`(draggable/`dragstart`/`drop`)+ `store.moveTab(fromId,toId)`。
4. **命名会话快照** — `Snapshot` 类型、`store.saveSnapshot/deleteSnapshot/openSnapshot/loadSnapshots`;持久化到 settings `snapshots`;命令面板新增「会话快照」区(一键保存 + 恢复列表)。
5. **命令片段确认** — `Snippet.confirm`;`store.sendSnippet` 异步 + `useConfirm` 弹窗;`SettingsDialog` 片段表单加「发送前确认」勾选。
6. **命令历史跨重启持久化** — 关窗(`win.on('closed')`)把 `sshManager.historyList()` 合并写入 settings `sessionHistory`(上限 300 条);`history:list` 返回 [persisted, ...live]。
7. **上传断点续传** — 上传前 `statSize` 比对远端,`start=offset` 续传,远端>=本机则跳过并计入进度。
8. **SFTP 双面板(本机侧)** — 抽屉工具栏「本机」切换;本机目录浏览(nav/双击/上级);拖拽本机文件到远程面板即上传(自定义 MIME `application/x-ssh-local`)。新增 IPC `local:list`/`local:home` + preload `api.local.list/home` + main handler。

### C. 复核修复(本轮)
- `submitQuick` 命中已保存主机时,`quickConnect` 返回 `'needs-password'` 未处理 → 补 `.then` 打开命令面板输密码。
- **删除**了欢迎页快速连接输入框(`>_ 输入 ssh://…`)。相关代码全部清除:`parseAddr`/`submitQuick`/`quickText`/`quickInitial`、`HostEditor` 的 `initial` prop、`.quick` CSS、i18n 键 `app.quickPh`。

## 本会话改动文件
- `src/main/ssh.ts`: agent forward、`onConnect`、上传断点续传、`stat` 导入。
- `src/main/index.ts`: `history:list` 合并 persisted、`local:list`/`local:home` handler、`win.on('closed')` 持久化历史、`stat`/`readdir` 导入、`LocalEntry` 导入。
- `src/shared/types.ts`: `Host.agentForward/onConnect`、`ConnectParams.agentForward/onConnect`、`Snippet.confirm`、新 `LocalEntry` 接口。
- `src/shared/ipc.ts`: 新增 `localList`/`localHome`。
- `src/preload/index.ts`: 新增 `api.local`。
- `src/renderer/src/stores/sessions.ts`: `moveTab`、`Snapshot` 类型与 actions、`restoreTabsFrom`(复用/兼容旧格式)、`sendSnippet` 异步 + confirm、`quickConnect` 传 agentForward/onConnect、模块级 `useConfirm`。
- `src/renderer/src/components/CommandPalette.vue`: 会话快照区;`sendSnippet` 改 `void`。
- `src/renderer/src/components/TabBar.vue`: 拖拽排序。
- `src/renderer/src/components/SftpDrawer.vue`: 本机双面板(状态/函数/模板/CSS)、`onDrop` 读取自定义载荷。
- `src/renderer/src/components/SettingsDialog.vue`: 片段 confirm 表单。
- `src/renderer/src/components/HostEditor.vue`: agentForward/onConnect 表单项(本轮已还原 `initial`)。
- `src/renderer/src/App.vue`: 移除欢迎页快速连接输入及配套逻辑/CSS (本轮);`loadSnapshots` 挂载。
- `src/renderer/src/lib/i18n.ts`: 新增/删除多个键,保持 zh/en 一致。