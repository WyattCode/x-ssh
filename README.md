# X-SSH

以**命令面板**为核心的极简 SSH 客户端。基于 Electron + Vue 3。

整个产品围绕一个理念:**按下 `Ctrl/Cmd+K`,一切都在这里发生** —— 连接、切换、
管理主机。没有臃肿的侧边栏,没有层层嵌套的对话框。输入 `user@host` 回车即连。

## 下载

[![Latest release](https://img.shields.io/github/v/release/WyattCode/x-ssh)](https://github.com/WyattCode/x-ssh/releases)

**[下载最新版 X-SSH](https://github.com/WyattCode/x-ssh/releases/latest)**

| 平台 | 文件 |
| --- | --- |
| Windows x64 | `X-SSH-Setup-<version>.exe` |
| macOS (Apple Silicon) | `X-SSH-<version>-arm64.dmg`,或 `X-SSH-<version>-arm64-mac.zip`(解压得到 `X-SSH.app`) |

发布页同时附 `SHA256SUMS-macos.txt`(dmg 与 zip 各一行,共两行)。在安装目录里执行下面
这条**逐条比对**(而不是只打印哈希再肉眼对照),每一行都输出 `OK` 再继续:

```bash
shasum -a 256 -c SHA256SUMS-macos.txt
```

### Windows

- 安装包**还没有代码签名**,首次运行 Windows 可能弹蓝底提示"Windows 已保护你的
  电脑":点「更多信息」→「仍要运行」即可。它表示"没人给这个程序背书",不代表检测到了恶意代码。

### macOS(ad-hoc 签名、未公证)

macOS 版在 GitHub Actions 的 Apple Silicon 机器上构建,**没有 Apple Developer
签名,也没有经过 Apple 公证**;安装包里的 App 使用 ad-hoc 签名(自 0.8.11 起)。
这是一个管理你 SSH 私钥和主机凭据的工具,所以请先读完下面两条再决定是否打开,不要
把"让提示消失"当成目的。

双击后可能看到两种不同提示,含义和处置方式也不同:

1. **"无法打开 X-SSH,因为 Apple 无法验证 X-SSH 是否包含恶意软件。"**
   这是 Gatekeeper 对未公证应用的默认拦截,属于预期行为。系统允许的放行路径是:
   打开 `系统设置 → 隐私与安全性`,在页面底部找到关于 X-SSH 的条目,点「仍要打开」,
   再在弹窗里确认。macOS 只会为这一份 App 记录这一次授权,不会全局放宽。

2. **"X-SSH 已损坏,无法打开。你应该将它移到废纸篓。"**
   这**不是**文件损坏,也不是检测到病毒。0.8.10 及更早的 macOS 包没有把 App 包
   整体签名(Gatekeeper 因此把带 `com.apple.quarantine` 的 App 判为损坏);0.8.11
   起已改为完整的 ad-hoc 签名,正常情况下只会出现上面第 1 种提示。若仍看到此提示,
   先核对哈希,再移除这一个 App 的隔离属性。**顺序不能颠倒:先核对哈希、确认每行都
   输出 `OK`,再动扩展属性。**

   ```bash
   # 1) 在下载目录里逐条比对,全部 OK 才继续
   shasum -a 256 -c SHA256SUMS-macos.txt
   # 2) 再放行,只针对这一个 App 路径
   xattr -dr com.apple.quarantine /Applications/X-SSH.app
   ```

   这条命令只清掉"这是从网上下载的"这个标记,不改动 App 内任何代码。**它等于你个人
   决定信任这份二进制** —— 它不会替你验证来源,所以第 1 步不是可选项。
   边界:只对上面那一条 App 路径执行,**不要加 `sudo`,也不要对 `/Applications`、
   `~/Downloads` 等上层目录执行。**

   更保守的路子(一个管私钥的工具,建议优先试它):不装 dmg、不碰 `/Applications` ——
   把 `X-SSH-<version>-arm64-mac.zip` 解压到 `~/Applications`,先按上面第 1 步核对哈希,
   再 `open ~/Applications/X-SSH.app`,走上面第 1 种提示的「仍要打开」流程即可,
   不需要执行任何 `xattr`。

如果你不接受以上任何一项:可以从源码自行构建 ——
`git clone && npm ci && npm run dist:mac`(需要 macOS + Xcode 命令行工具)。

### 更新

- **Windows(自动更新)**:应用会对照本仓库的 GitHub Releases 检查新版本;发现后
  在后台自动下载安装器,你**下一次退出 X-SSH 时自动安装**。如实说明信任边界:
  安装包**没有 Authenticode 签名**,更新清单(`latest.yml`)**也没有清单签名**
  (electron-builder 26 不签清单)。更新的信任锚点因此只有两条:①清单与产物只从
  `WyattCode/x-ssh` 的 GitHub Releases 拉取;②electron-updater 对下载产物逐字节
  比对清单中的 sha512。正因为未签名,构建配置显式设了
  `build.win.verifyUpdateCodeSignature=false` —— electron-updater 默认的
  发布者签名(Authenticode/publisherName)校验会永远拒装未签名包,关掉它是让自动
  更新能工作的唯一降级点,除此之外没有关闭任何校验。
- **macOS(只提示,不自动装)**:mac 包是 ad-hoc 签名,Squirrel.Mac 要求更新包与
  运行中的 App 为同一 Team ID 签名,自动替换只会静默失败 —— 所以 macOS 只做到
  「发现新版本 → 提示」,然后到「设置 → 检查更新」点「前往下载」,按上文 macOS
  一节的哈希校验流程下载新 dmg/zip **覆盖安装**。mac 的 `zip` 产物与
  `latest-mac.yml` 是更新检查的 feed 入口,必须保留;将来正式签名后才开自动更新。
- **两平台通用**:「设置 → 检查更新」可随时手动检查;「启动时自动检查更新」开关
  默认开,可在设置里关闭。更新源固定为本仓库 GitHub Releases,不自架服务器;
  仅环境变量 `XSSH_UPDATE_FEED_URL`(必须 https)可临时把清单指向别的地址,且它
  只改拉取位置、无法关闭任何校验(生效时会打醒目日志)。

### 通用

- 主机、已信任指纹与设置:Windows 在 `%APPDATA%\X-SSH`,macOS 在
  `~/Library/Application Support/X-SSH`。卸载不清除它,重装即恢复。

## 产品定义

- **零摩擦连接** —— 输入 `user@host`、`host:2222` 或 `user@host:22` 即可连接。
- **键盘优先** —— 所有操作都能不碰鼠标完成。
- **专注的终端** —— GPU 渲染的 xterm,没有多余的界面元素。
- **默认安静** —— 跟随系统的明暗主题、克制的配色、充足的留白。
- **安全可靠** —— 密钥/密码不出主进程,主机指纹首次即信任并持续校验。

## 功能

**连接**
- 快速连接:`user@host` / `host:端口` / `user@host:端口` / `user@[IPv6]:端口`,回车即连
- 命令面板(`Ctrl/Cmd+K`):模糊搜索已保存主机与操作,内联输入密码
- 已保存主机:本地持久化;密码(可选)经 Electron `safeStorage` 按设备加密
- 认证:密码 / 私钥 / SSH agent
- 已保存的密码主机若无存储密码,连接时内联提示输入(而非直接失败)
- **断线重连**:会话失败或断开后,标签内一键重连(参数保留在内存);
  网络掉线时自动重试(**指数退避 + 抖动**,达重试上限停止),
  可在设置中关闭;重启应用后可**自动恢复并重连**上次的标签(设置 → 通用)
- **跳板机 (ProxyJump)**:通过另一台已保存主机建立隧道后再连接目标
- **本地端口转发**:连接后在本机监听端口并转发到远端(可配置多条)
- **单主机连接参数**:每台主机可单独覆盖保活间隔(0 关闭)与连接超时,留空跟随全局
- **主机分组**:保存主机时可选分组,欢迎页与命令面板按组展示;主机栏点击分组标题可折叠/展开并持久化(搜索时自动展开);多选主机后可批量「连接所选」(无保存密码的密码主机会跳过并提示)或移动分组;主机右键菜单可复制 `user@host[:port]`
- **OpenSSH 配置导入/导出**:从 `~/.ssh/config` 批量导入主机(含 ProxyJump/IdentityFile/ServerAliveInterval/ConnectTimeout);导入/导出均支持 `LocalForward` / `RemoteForward` / `DynamicForward`(IPv6 端点自动加方括号)

**终端**
- GPU 终端(xterm.js + WebGL),自适应尺寸
- **右键菜单**:复制 / 粘贴 / 查找 / 全选 / 复制全部输出 / 保存输出到文件 / 重新连接 / 断开连接 / 清屏
- **复制粘贴快捷键**:`Ctrl+C`(有选中时复制,否则发送中断)、`Ctrl+V` 粘贴,
  以及标准的 `Ctrl+Shift+C/V`
- **终端内搜索**(`Ctrl+F` / `Ctrl+Shift+F`):上一个/下一个、区分大小写、正则表达式(`.*` 按钮;正则模式固定区分大小写并禁用 `Aa`;非法正则标红并清除高亮/选区/计数)
- **字体缩放**(`Ctrl+=` / `Ctrl+-` / `Ctrl+0`),持久化且所有终端同步
- **自定义配色方案**:可选的终端配色(Nord / Dracula / Solarized / One Dark / Gruvbox / Monokai),也可跟随应用明暗主题
- **多行粘贴确认**:粘贴包含多行内容前先确认,避免误执行一串命令
- **粘贴清理**(可选/默认开):粘贴时移除 OSC/转义等终端控制序列,避免对 shell 做非预期操作

**多会话与界面**
- 多标签,带连接状态点
- **标签右键菜单**:重新连接 / 复制会话 / 关闭 / 关闭其他
- **重新打开关闭的标签页**:`Ctrl/Cmd+Shift+T` 或命令面板恢复最近关闭的标签页(保留分屏布局并重新连接)
- **嵌套分屏**:按当前面板反复分屏可成 **2×2 网格**;分隔条可**拖拽调整比例**;
  `Ctrl+Shift+D` 左右分屏,`Ctrl+Shift+\` 上下分屏,`Ctrl+Shift+W` 关闭当前面板,
  `Ctrl+Shift+O` 按屏幕顺序切换焦点面板
 - **实时输入广播**:对当前标签页开启后,在一个窗格输入会同步发送到本标签页所有已连接窗格(终端自动回复不会广播);状态栏/标签/窗格标题显示广播状态,窗格断开后自动关闭
- **断开与重连**:终端右键菜单或命令面板可主动断开当前连接(保留输出与标签页,显示「会话已关闭」横幅);`Ctrl/Cmd+Shift+R` 或命令面板可重新连接当前面板
- **状态栏**:当前主机、连接时长、跳板/端口转发标记、主机密钥信任态,以及**全局传输进度按钮**
- **主机颜色标记**:标签左侧显示保存主机的专属颜色
- **命令面板分组**:按「快速连接 / 主机 / 命令片段 / 操作」分组展示;支持复制/关闭当前标签页、重连当前面板等操作
- 日/夜主题切换按钮,终端配色同步切换,选择持久化

- **命令片段 & 通知**
- **命令片段**:在设置或命令面板新建常用命令,选中即发送到当前终端;
  支持**分组**与 `{变量}` 占位符(发送时逐个填写)
- **桌面通知**:连接断开、文件传输完成时发送系统通知(可在设置中关闭)
- **批量重连**:命令面板可一次重连所有失败或已关闭的面板
- **界面语言**:简体中文 / English 可切换(设置 → 通用)

**文件与网络**
- **SFTP 文件管理器**:右侧文件抽屉,是一个轻量远程文件管理器
  - 浏览:面包屑路径导航、上级/主目录、按名称/大小/时间排序、显示修改时间
  - 传输:上传(**文件或文件夹**,选择或**拖拽**,递归)、下载;**从抽屉拖文件/文件夹到本地**;
    底部**实时进度条**;**下载断点续传**(中断后重传会从已有部分继续);
    **跨面板全局传输**:状态栏显示进行中的传输数,点开查看所有会话的实时进度并可取消;
    传输在窗口最小化/抽屉关闭时仍在后台运行,完成时**系统通知**并记入历史
  - 操作:新建文件夹、新建文件、重命名、复制路径、删除(目录递归,删除前**自绘确认框**)
  - **打包/解压**:远程文件/文件夹一键打包成 tar.gz 下载;**上传归档后自动解压**到当前目录
  - **最近访问 & 书签**:书签菜单内嵌「最近访问」MRU 目录;可收藏常用目录
  - **本机双面板**:内嵌本机文件浏览器(大小/修改时间/新建/重命名/删除),拖拽上传与下载;支持 `Ctrl`/`Shift` 多选后一次拖拽上传多个文件,并可用快捷键(Ctrl+A 全选 / Delete 删除 / F2 重命名 / Enter 进入)
  - **在线编辑**:右键文本文件「编辑」用内置编辑器改并存回;或「用外部程序打开」,
    用系统默认或自定义编辑器编辑,**每次保存自动回传**(轮询 mtime,兼容原子保存;
    外部编辑器在命令面板中配置)
  - **右键菜单**:文件 → 下载·编辑·外部打开·复制路径·重命名·删除;
    空白处 → 新建文件夹·新建文件·上传文件·上传文件夹·刷新

**安全**
- **主机密钥 TOFU 校验**:首次连接记录服务器 SHA-256 指纹到 `known_hosts.json`;
  再次连接若指纹变更则中止并醒目告警(疑似中间人)。确认服务器已重装时,可一键
  「信任新密钥并重连」。
- **已知主机管理**:设置 →「安全」页可查看并删除已记录的主机密钥条目;支持从 OpenSSH `~/.ssh/known_hosts` 导入并合并指纹(哈希条目只匹配已保存主机,跳过 `@cert-authority`/`@revoked`/通配符)
- **加密私钥**:支持带 passphrase 的私钥,可选择在本机加密保存 passphrase。
- **SSH 密钥库**:主机编辑器内一键生成(ed25519/rsa/ecdsa)或导入私钥,存入独立密钥库;密钥可跨主机复用、删除。

## 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl/Cmd+K` | 打开命令面板 |
| `Ctrl/Cmd+T` | 新建连接 |
| `Ctrl/Cmd+W` | 关闭当前标签 |
| `Ctrl/Cmd+Shift+T` | 重新打开最近关闭的标签页 |
| `Ctrl/Cmd+Shift+R` | 重新连接当前面板 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 下/上一个标签 |
| `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown` | 左移/右移标签(macOS: `⌘⇧←` / `⌘⇧→`) |
| `Ctrl+1`…`Ctrl+8` / `Ctrl+9` | 跳到第 N 个标签 / 最后一个标签 |
| `Ctrl+Shift+D` / `Ctrl+Shift+\` | 左右分屏 / 上下分屏(按当前面板,可成 2×2) |
| `Ctrl+Shift+W` | 关闭当前面板 |
| `Ctrl+Shift+O` | 切换分屏内的焦点面板 |
| `Ctrl+Shift+B` | 开关当前标签页的输入广播 |
| `Ctrl+Shift+E` | 打开/关闭文件传输面板(SFTP) |
| `Ctrl+,` | 打开/关闭设置 |
| `Ctrl+/` | 打开设置的「快捷键」一页 |
| `Ctrl+Shift+P` | 命令面板(同 `Ctrl+K`) |
| `Shift+PageUp` / `Shift+PageDown` | 终端回滚翻页 |
| `Ctrl+F` | 终端内搜索 |
| `Ctrl+C` / `Ctrl+V` | 复制(有选中时)/ 粘贴 |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 重置整个界面(UI + 终端) |
| `↑` `↓` `Enter` `Esc` | 命令面板导航 |

## 开发

```bash
npm install
npm run dev        # electron-vite 开发模式（HMR）
```

## 构建

```bash
npm run typecheck  # tsc（主进程）+ vue-tsc（渲染层）
npm run build      # 打包到 ./out
npm run test       # Vitest 单元测试
npm run lint:i18n  # 校验 zh/en 键对称、占位符与缺失静态键
npm start          # 预览生产构建
```

## 架构

```
src/
  shared/    类型 + IPC 通道名（各层共用）
  main/      Electron 主进程
    ssh.ts         SshManager —— 每会话一个 ssh2 Client + shell 通道
    store.ts       HostStore —— hosts.json + 加密的 secrets.bin
    knownHosts.ts  KnownHosts —— known_hosts.json（主机指纹 TOFU）
    index.ts       窗口 + IPC 装配
  preload/   contextBridge → window.api（类型安全）
  renderer/  Vue 3 应用
    stores/sessions.ts   Pinia：标签、主机、面板状态
    composables/         theme（明暗）、fontSize（字号）
    components/          TerminalView、CommandPalette、HostEditor、TabBar
    lib/                 模糊匹配、快速连接解析
```

SSH 逻辑位于主进程(Node 的 `ssh2`)。按键 渲染层 → IPC → `stream.write`;
服务器输出 `stream.data` → IPC → xterm。渲染层不直接接触网络或文件系统。

### 说明

- 私钥与已保存密码永不离开主进程;渲染层只传 `hostId`,由主进程解析密钥。
- 若 GPU 进程不可用(部分远程桌面/老旧驱动),用 `--disable-gpu` 启动;应用也会
  在渲染进程崩溃时自动重载一次。
