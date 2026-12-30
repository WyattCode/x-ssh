//! SSH 会话:连接、认证、PTY/命令通道。
//!
//! 设计:核心自己持有 tokio 运行时,对外暴露同步 API(移动端 UI / uniffi 直接调用),
//! 服务端消息通过 [`Shell::poll_msg`] 拉取;输出字节喂给 [`crate::terminal::Terminal`] 上屏,
//! 终端应答([`crate::terminal::TerminalEvent::Write`])写回 [`Shell::write`]。

use std::collections::HashMap;
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelId, MethodKind};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use crate::forward::{
    dest_host, socks5_fail_reply, socks5_greeting, socks5_greeting_len, socks5_parse_connect,
    socks5_success_reply, validate_spec, ForwardError, ForwardId, ForwardInfo, ForwardMode,
    ForwardSpec, SocksErr,
};

/// 连接 + 认证总超时。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 连接建立之后的单步操作(开通道、写数据、改窗口、断开)的上限。
///
/// 原来这些都是裸的 `block_on`:TCP 已经悄悄断了(息屏后 Wi-Fi 省电、
/// 系统后台限网)而客户端还不知道时,开通道会一直等服务端回应 ——
/// 界面就永远停在「正在连接」,只有杀进程才能恢复。
pub(crate) const STEP_TIMEOUT: Duration = Duration::from_secs(10);

/// 断开 / 拆转发时,等服务端确认"取消远程转发"的总时长上限(和 `disconnect` 的 3 秒一致)。
const FORWARD_CLEANUP_TIMEOUT: Duration = Duration::from_secs(3);

/// 认证方式。
///
/// `Debug` 是手写的,密码 / 私钥内容 / 口令一律打成 `<redacted>`:原来是派生的,
/// 任何一处 `{:?}`(日志、断言失败、`Target` 的 `Debug` 里带着它)都会把明文打出来。
#[derive(Clone)]
pub enum Auth {
    /// 密码认证。
    Password(String),
    /// 私钥文件认证(可带口令)。
    KeyFile { path: PathBuf, passphrase: Option<String> },
    /// 私钥内容认证(OpenSSH / PEM 文本)。移动端把导入的私钥加密存在应用里,
    /// 连接时只在内存里解密交过来,磁盘上不落明文文件。
    KeyData { pem: String, passphrase: Option<String> },
}

impl std::fmt::Debug for Auth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        const HIDDEN: &str = "<redacted>";
        match self {
            Auth::Password(_) => f.debug_tuple("Password").field(&HIDDEN).finish(),
            Auth::KeyFile { path, passphrase } => f
                .debug_struct("KeyFile")
                .field("path", path)
                .field("passphrase", &passphrase.as_ref().map(|_| HIDDEN))
                .finish(),
            Auth::KeyData { passphrase, .. } => f
                .debug_struct("KeyData")
                .field("pem", &HIDDEN)
                .field("passphrase", &passphrase.as_ref().map(|_| HIDDEN))
                .finish(),
        }
    }
}

/// 导入私钥时要给用户看的信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyInfo {
    /// 算法名,如 `ssh-ed25519`、`rsa-sha2-512`。
    pub algorithm: String,
    /// 公钥指纹 `SHA256:…`(和 `ssh-keygen -lf` 一致,方便对照服务器上的 authorized_keys)。
    pub fingerprint: String,
    /// 公钥一行(`ssh-ed25519 AAAA…`),可以直接贴进服务器的 authorized_keys。
    pub public_key: String,
}

/// 解析私钥文本。带口令的私钥没给口令时返回 [`SshError::KeyEncrypted`],
/// 界面据此提示"这把私钥有口令"而不是笼统的"格式不对"。
pub fn parse_private_key(pem: &str, passphrase: Option<&str>) -> Result<russh::keys::PrivateKey, SshError> {
    let pem = pem.trim();
    let passphrase = passphrase.filter(|p| !p.is_empty());
    match russh::keys::decode_secret_key(pem, passphrase) {
        Ok(key) => Ok(key),
        Err(err) => {
            if matches!(err, russh::keys::Error::KeyIsEncrypted) {
                return Err(SshError::KeyEncrypted);
            }
            // 给了口令但钥匙其实没加密(未加密 PKCS#8 带多余口令会走解密分支失败):
            // 不带口令再试一次,能解开就用它。
            if passphrase.is_some() && let Ok(key) = russh::keys::decode_secret_key(pem, None) {
                return Ok(key);
            }
            // 口令填错时报的是解密 / 校验一类的错误,不是"已加密"。先确认这把钥匙本身带口令,
            // 带的话就是口令不对 —— 别让用户以为文件格式有问题。
            // PKCS#8 加密私钥 / PPK / 其它 cipher 的旧 PEM 不报 KeyIsEncrypted,按容器头认。
            let locked = matches!(russh::keys::decode_secret_key(pem, None), Err(russh::keys::Error::KeyIsEncrypted))
                || looks_encrypted(pem);
            if locked { Err(SshError::KeyEncrypted) } else { Err(SshError::Key(err.to_string())) }
        }
    }
}

/// 加密容器但不是 russh 认得的 `KeyIsEncrypted` 形态(PKCS#8 加密私钥、PuTTY PPK、
/// 其它 cipher 的旧 PEM):界面要提示「这把私钥有口令」,而不是「格式不对」。
fn looks_encrypted(pem: &str) -> bool {
    if pem.contains("-----BEGIN ENCRYPTED PRIVATE KEY-----") {
        return true;
    }
    for line in pem.lines().map(str::trim).take(64) {
        if line.is_empty() {
            break;
        }
        if line.eq_ignore_ascii_case("Proc-Type: 4,ENCRYPTED") {
            return true;
        }
        if let Some(rest) = line.strip_prefix("Encryption:") {
            let v = rest.trim();
            if !v.is_empty() && !v.eq_ignore_ascii_case("none") {
                return true;
            }
        }
    }
    false
}

/// 在设备上新生成的一把私钥:OpenSSH 格式文本(给了口令就是加密过的)+ 公开信息。
/// `Debug` 手写:私钥内容打成 `<redacted>`(和 `Auth` 一样,别让日志 / 崩溃报告带走私钥)。
#[derive(Clone)]
pub struct GeneratedKey {
    pub pem: String,
    pub info: KeyInfo,
}

impl std::fmt::Debug for GeneratedKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GeneratedKey")
            .field("pem", &"<redacted>")
            .field("info", &self.info)
            .finish()
    }
}

/// 生成一把 ed25519 密钥(现在服务器都认、最短、最快)。[comment] 写进公钥末尾,
/// 方便在服务器的 authorized_keys 里认出是哪台设备的钥匙。
pub fn generate_ed25519(comment: &str, passphrase: Option<&str>) -> Result<GeneratedKey, SshError> {
    use russh::keys::ssh_key::{Algorithm, LineEnding};
    let mut rng = rand::rng();
    let mut key = russh::keys::PrivateKey::random(&mut rng, Algorithm::Ed25519)
        .map_err(|err| SshError::Key(err.to_string()))?;
    key.set_comment(comment);
    let public = key.public_key();
    let info = KeyInfo {
        algorithm: public.algorithm().to_string(),
        fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        public_key: public.to_openssh().map_err(|err| SshError::Key(err.to_string()))?,
    };
    let stored = match passphrase.filter(|p| !p.is_empty()) {
        Some(p) => key.encrypt(&mut rng, p).map_err(|err| SshError::Key(err.to_string()))?,
        None => key,
    };
    let pem = stored.to_openssh(LineEnding::LF).map_err(|err| SshError::Key(err.to_string()))?;
    Ok(GeneratedKey { pem: pem.to_string(), info })
}

/// 校验一把私钥,返回算法、指纹和公钥(导入时用)。
pub fn inspect_private_key(pem: &str, passphrase: Option<&str>) -> Result<KeyInfo, SshError> {
    let key = parse_private_key(pem, passphrase)?;
    let public = key.public_key();
    Ok(KeyInfo {
        algorithm: public.algorithm().to_string(),
        fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        public_key: public.to_openssh().map_err(|err| SshError::Key(err.to_string()))?,
    })
}

/// 连接目标。
#[derive(Debug, Clone)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: Auth,
    /// 已信任的服务端主机密钥指纹(SHA256)。None = 还没信任过任何密钥。
    pub known_key: Option<String>,
    /// 跳板机(ProxyJump):先登录这台,再让它开一条隧道(`direct-tcpip`)到本目标,
    /// 目标的 SSH 握手整个走在隧道里 —— 跳板机只转发加密后的字节,看不到里面的内容。
    ///
    /// 只支持一层:跳板机自己的 `jump` 不看(和桌面版的 `jumpHostId` 一致)。
    /// 两台主机的密钥各验各的,不认识 / 变了都会停下来,见 [`SshError::Jump`]。
    pub jump: Option<Box<Target>>,
}

/// 服务端主机密钥的校验结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyVerdict {
    /// 与已信任的指纹一致。
    Trusted,
    /// 还没有信任过这台主机的任何密钥(首次连接)。
    Unknown,
    /// 与已信任的指纹不一致 —— 服务器重装,或者有人在中间。
    Changed,
}

/// 纯函数:拿实际指纹和已信任的比对。
///
/// `known` 可以是一把指纹,也可以是多行(每行一把)——一台主机允许同时信任多把
/// 主机密钥,服务端轮换时旧的不必作废。指纹是 "SHA256:" + base64,base64 大小写
/// 有意义 —— 必须逐字节相等;忽略大小写会把两把不同的密钥判成同一把。
pub fn verify_host_key(known: Option<&str>, actual: &str) -> HostKeyVerdict {
    let actual = canonical_fingerprint(actual);
    let keys: Vec<String> = known
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(|k| {
            k.lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(canonical_fingerprint)
                .collect()
        })
        .unwrap_or_default();
    if keys.is_empty() {
        HostKeyVerdict::Unknown
    } else if keys.contains(&actual) {
        HostKeyVerdict::Trusted
    } else {
        HostKeyVerdict::Changed
    }
}

/// 把指纹写法归一:去首尾空白、`SHA256:` 前缀补齐(前缀大小写不论,缺了就补)、去掉末尾的 base64 填充 `=`。
///
/// 为什么:`ssh-keygen -lf` 输出不带填充,但从别处(脚本 / 其它客户端)拷来的常带 `=`,也有人只贴了
/// base64 本体 —— 这些是同一把密钥,不该误报「密钥变了」。只动前缀和填充;base64 本体的大小写
/// 保持原样(大小写敏感,见 [`verify_host_key`])。
fn canonical_fingerprint(raw: &str) -> String {
    let t = raw.trim();
    let body = match t.get(..7) {
        Some(p) if p.eq_ignore_ascii_case("SHA256:") => &t[7..],
        _ => t,
    };
    format!("SHA256:{}", body.trim().trim_end_matches('='))
}

/// 服务端消息(按通道标注,为将来的端口转发复用)。
#[derive(Debug)]
pub enum ServerMsg {
    Data { channel: ChannelId, data: Vec<u8> },
    ExtendedData { channel: ChannelId, data: Vec<u8> },
    Eof { channel: ChannelId },
    Close { channel: ChannelId },
    ExitStatus { channel: ChannelId, status: u32 },
    /// 连接整体断开(网络错误或服务端主动断开):必须让 UI 知道,否则界面会假死。
    Disconnected,
}

/// 终端事件队列的消息数上限。
///
/// 远端可以狂喷输出(`cat` 大文件、`yes`),UI 消费慢或进程被冻结时无界队列会把内存吃光。
/// 有界队列 + Handler 里的 `send().await` 形成真背压:队列满时 russh 的会话循环停住,
/// TCP 接收窗口随之关闭,远端自然被限速 —— 终端输出一个字节都不丢,内存有明确上限。
/// 宿主每帧轮询会清空整个队列(见 xssh-ffi 的 `while let Some(..) = poll_msg()`),
/// 正常消费根本到不了上限;256 条只留给 UI 卡顿的瞬间兜底。
const EVENT_QUEUE_CAPACITY: usize = 256;

/// 连接与 UI 共用的那一条事件队列;跳板机的 Handler 也共用它(见 [`Ssh::connect`])。
fn event_queue() -> (mpsc::Sender<ServerMsg>, mpsc::Receiver<ServerMsg>) {
    mpsc::channel(EVENT_QUEUE_CAPACITY)
}

/// SSH 错误。
#[derive(Debug)]
pub enum SshError {
    Io(std::io::Error),
    Key(String),
    /// 私钥有口令,但没给口令(或口令不对)。
    KeyEncrypted,
    /// SFTP 操作失败(没有权限、文件不存在、服务器没开 sftp 子系统……),带服务器给的原因。
    Sftp(String),
    /// 用户取消了传输。
    Cancelled,
    AuthFailed,
    /// 连接/认证超时(默认 15 秒),避免 UI 无限"连接中"。
    Timeout,
    /// 本连接已有通道占用事件流(当前每个连接只支持一个通道)。
    ChannelInUse,
    /// 首次见到这台主机的密钥,需要用户确认后再连。
    HostKeyUnknown { fingerprint: String },
    /// 主机密钥与已信任的不一致,连接已拒绝。
    HostKeyChanged { expected: String, actual: String },
    /// 跳板机这一跳失败了(连不上、认证失败、主机密钥不认识 / 变了……),里面是原因。
    ///
    /// 单独包一层:同样是「主机密钥不认识」,是跳板机的还是目标的,界面要存到不同的主机上;
    /// 同样是「认证失败」,用户要去改的也是不同主机的密码。
    Jump(Box<SshError>),
    /// 跳板机登录成功了,但它不肯 / 没能开隧道到目标(目标地址不对、跳板机连不过去、
    /// 服务器关了 `AllowTcpForwarding`)。带跳板机给的原因。
    Tunnel(String),
    /// 端口转发失败(前缀 `forward: `,界面按前缀翻译)。
    Forward(ForwardError),
    Russh(russh::Error),
}

impl fmt::Display for SshError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "io: {err}"),
            Self::Key(err) => write!(f, "key: {err}"),
            Self::KeyEncrypted => write!(f, "private key is encrypted: passphrase missing or wrong"),
            Self::Sftp(err) => write!(f, "sftp: {err}"),
            Self::Cancelled => write!(f, "cancelled"),
            Self::AuthFailed => write!(f, "authentication failed"),
            Self::Timeout => write!(f, "connection timed out"),
            Self::ChannelInUse => write!(f, "connection already has an active channel"),
            Self::HostKeyUnknown { fingerprint } => {
                write!(f, "unknown host key {fingerprint}")
            }
            Self::HostKeyChanged { expected, actual } => {
                write!(f, "host key changed: expected {expected}, got {actual}")
            }
            // 这两句的开头是给宿主认的(Android 按前缀换成中文),别改措辞。
            Self::Jump(inner) => write!(f, "jump host: {inner}"),
            Self::Tunnel(reason) => write!(f, "jump host could not open a tunnel: {reason}"),
            Self::Forward(err) => write!(f, "{err}"),
            Self::Russh(err) => write!(f, "ssh: {err}"),
        }
    }
}

impl std::error::Error for SshError {}

impl From<std::io::Error> for SshError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

impl From<ForwardError> for SshError {
    fn from(err: ForwardError) -> Self {
        Self::Forward(err)
    }
}

impl From<russh::Error> for SshError {
    fn from(err: russh::Error) -> Self {
        Self::Russh(err)
    }
}

/// russh 回调 → 消息队列。
struct Handler {
    tx: mpsc::Sender<ServerMsg>,
    server_key: Arc<Mutex<Option<String>>>,
    /// 已信任的指纹;None 表示首次连接,握手会被拒绝并交给上层确认。
    known_key: Option<String>,
    verdict: Arc<Mutex<Option<HostKeyVerdict>>>,
    /// 终端(shell)通道的编号。只有它的数据和开关事件进消息队列:
    /// 同一条连接上的 SFTP 通道自己读自己的字节流,它的数据要是也进来,二进制会被当成终端输出画上屏,
    /// 它一关闭,终端还会以为自己断了。
    shell_channel: Arc<Mutex<Option<ChannelId>>>,
    /// 远端端口转发(-R):服务器监听端口 → 本机目标。没有对应规则的 forwarded-tcpip 直接拒。
    remote_dests: RemoteDests,
    /// 目标连接的 Handler 被丢弃时置真(跳板机的 Handler 不设)。跳板机共用同一个消息
    /// 队列的发送端时,"发送端全没了"永远不会成立;靠这个标记让 `poll_msg` 仍能报断线。
    target_dead: Option<Arc<AtomicBool>>,
}

impl Drop for Handler {
    fn drop(&mut self) {
        if let Some(flag) = &self.target_dead {
            flag.store(true, Ordering::Release);
        }
    }
}

impl Handler {
    fn is_shell(&self, channel: ChannelId) -> bool {
        self.shell_channel.lock().map(|slot| *slot == Some(channel)).unwrap_or(false)
    }
}

impl client::Handler for Handler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // 只接受已信任的密钥。首次连接与指纹变更都在这里拒绝握手,由 connect()
        // 翻译成带指纹的错误交给 UI 确认 —— 免得默默信任任何服务器。
        let fingerprint = server_key_fingerprint(server_public_key);
        let verdict = verify_host_key(self.known_key.as_deref(), &fingerprint);
        if let Ok(mut slot) = self.server_key.lock() {
            *slot = Some(fingerprint);
        }
        if let Ok(mut slot) = self.verdict.lock() {
            *slot = Some(verdict.clone());
        }
        Ok(verdict == HostKeyVerdict::Trusted)
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.is_shell(channel) {
            // 队列满 = 背压:等消费方追上来再发,绝不丢终端字节。
            let _ = self.tx.send(ServerMsg::Data { channel, data: data.to_vec() }).await;
        }
        Ok(())
    }

    async fn extended_data(
        &mut self,
        channel: ChannelId,
        _ext: u32,
        data: &[u8],
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.is_shell(channel) {
            let _ = self.tx.send(ServerMsg::ExtendedData { channel, data: data.to_vec() }).await;
        }
        Ok(())
    }

    async fn exit_status(
        &mut self,
        channel: ChannelId,
        exit_status: u32,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.is_shell(channel) {
            let _ = self.tx.send(ServerMsg::ExitStatus { channel, status: exit_status }).await;
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.is_shell(channel) {
            let _ = self.tx.send(ServerMsg::Eof { channel }).await;
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        if self.is_shell(channel) {
            let _ = self.tx.send(ServerMsg::Close { channel }).await;
        }
        Ok(())
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let dest = self
            .remote_dests
            .lock()
            .ok()
            .and_then(|m| m.get(&connected_port).map(|d| (d.host.clone(), d.port)));
        let Some((host, port)) = dest else {
            // 丢掉 reply = 拒绝这条通道。
            drop(reply);
            return Ok(());
        };
        reply.accept().await;
        // Convert before connecting: a raw Channel has no Drop that sends
        // CHANNEL_CLOSE, so a failed connect (or an abort while connecting) would
        // leak the server-side channel; ChannelStream closes on drop.
        let mut stream = channel.into_stream();
        let conn = tokio::spawn(async move {
            let mut tcp = match TcpStream::connect((host.as_str(), port)).await {
                Ok(t) => t,
                Err(_) => return,
            };
            let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
        })
        .abort_handle();
        // 记在这条转发名下:拆转发时连同已建立的连接一起断(见 `RemoteDest`)。
        // 接受通道的这一小段时间里转发已经被拆了,就当场断掉。
        match self.remote_dests.lock().ok().as_mut().and_then(|m| m.get_mut(&connected_port)) {
            Some(dest) => {
                dest.conns.retain(|c| !c.is_finished());
                dest.conns.push(conn);
            }
            None => conn.abort(),
        }
        Ok(())
    }

    async fn disconnected(
        &mut self,
        _reason: client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        let _ = self.tx.send(ServerMsg::Disconnected).await;
        Ok(())
    }
}

fn server_key_fingerprint(key: &PublicKeyOrCertificate) -> String {
    key.public_key().fingerprint(HashAlg::Sha256).to_string()
}

/// 一跳握手时记下的东西:服务端给了哪个指纹、我们判成了什么。
///
/// 握手被我们自己(`check_server_key` 返回 false)拒掉时,russh 只报一个笼统的错;
/// 靠这份记录翻译成带指纹的具体原因,界面才能让用户比对、确认。
#[derive(Default)]
struct Probe {
    server_key: Arc<Mutex<Option<String>>>,
    verdict: Arc<Mutex<Option<HostKeyVerdict>>>,
}

impl Probe {
    fn handler(
        &self,
        tx: mpsc::Sender<ServerMsg>,
        known_key: Option<String>,
        shell_channel: Arc<Mutex<Option<ChannelId>>>,
        remote_dests: RemoteDests,
        target_dead: Option<Arc<AtomicBool>>,
    ) -> Handler {
        Handler {
            tx,
            server_key: self.server_key.clone(),
            known_key,
            verdict: self.verdict.clone(),
            shell_channel,
            remote_dests,
            target_dead,
        }
    }

    /// 握手走到了服务端亮出主机密钥那一步没有。
    fn saw_key(&self) -> bool {
        self.server_key.lock().map(|slot| slot.is_some()).unwrap_or(false)
    }

    fn fingerprint(&self) -> String {
        self.server_key.lock().ok().and_then(|slot| slot.clone()).unwrap_or_default()
    }

    /// 握手失败的原因:是我们因为主机密钥拒掉的,就换成带指纹的错误;否则原样。
    fn explain(&self, err: SshError, known_key: Option<&str>) -> SshError {
        match self.verdict.lock().ok().and_then(|slot| slot.clone()) {
            Some(HostKeyVerdict::Unknown) => SshError::HostKeyUnknown { fingerprint: self.fingerprint() },
            Some(HostKeyVerdict::Changed) => SshError::HostKeyChanged {
                expected: known_key.unwrap_or_default().to_string(),
                actual: self.fingerprint(),
            },
            _ => err,
        }
    }
}

/// keyboard-interactive 最多回应几轮服务器的提问。密码型服务器一般 1 轮;
/// 再多说明在要验证码之类我们答不了的东西,别无限循环。
const KBDINT_MAX_ROUNDS: usize = 3;

/// 决定对一轮 keyboard-interactive 提问怎么答,返回 (答案, 密码是否已经发出去过);`None` = 答不了。
/// - 0 个问题(有的服务器先发一个只带说明文字的空请求):答空列表,**不算已经回答过**。
/// - 还没发过密码:每个问题都答密码(PAM 的 "Password:" 就是这么来的)。
/// - 密码已经发过、又来新问题(验证码 / 二次密码):`None`,调用方按认证失败处理 ——
///   不会把密码重复发给第二个问题。
fn kbdint_step(password_sent: bool, prompt_count: usize, password: &str) -> Option<(Vec<String>, bool)> {
    if prompt_count == 0 {
        return Some((Vec::new(), password_sent));
    }
    if password_sent {
        None
    } else {
        Some((vec![password.to_string(); prompt_count], true))
    }
}

/// 密码认证被拒后要不要再用 keyboard-interactive 试同一个密码。
/// 只在服务器点名了 keyboard-interactive、**并且已经不再接受 password** 时才试:
/// OpenSSH 默认两样都开,密码输错时两样都还在清单里 —— 那时再试一遍只会让一次输错记成两次失败
/// (更容易撞上 MaxAuthTries / fail2ban / pam_faillock),而且不会有不同的结果。
fn should_try_kbdint(remaining: &[MethodKind]) -> bool {
    remaining.contains(&MethodKind::KeyboardInteractive) && !remaining.contains(&MethodKind::Password)
}

/// 用 keyboard-interactive 把 [password] 答给服务器。成功返回 `true`,被拒或答不了返回 `false`。
async fn keyboard_interactive_with_password(
    handle: &mut Handle<Handler>,
    username: &str,
    password: &str,
) -> Result<bool, SshError> {
    let mut resp = handle.authenticate_keyboard_interactive_start(username.to_string(), None).await?;
    let mut password_sent = false;
    for _ in 0..KBDINT_MAX_ROUNDS {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let Some((answers, sent)) = kbdint_step(password_sent, prompts.len(), password) else {
                    return Ok(false);
                };
                password_sent = sent;
                resp = handle.authenticate_keyboard_interactive_respond(answers).await?;
            }
        }
    }
    // 轮数用完还在提问。
    Ok(matches!(resp, KeyboardInteractiveAuthResponse::Success))
}

/// 从 [Auth] 取出私钥。`KeyFile` 读文件、`KeyData` 直接解析,两者走同一套
/// 「口令缺失 / 口令错 = [`SshError::KeyEncrypted`]」分类 —— 界面据此提示填口令,
/// 重连策略据此停手;笼统的 `Key` 会被当成"私钥格式不对"反复重试。
fn private_key_for_auth(auth: &Auth) -> Result<russh::keys::PrivateKey, SshError> {
    match auth {
        Auth::KeyFile { path, passphrase } => {
            let pem = std::fs::read_to_string(path)
                .map_err(|err| SshError::Key(err.to_string()))?;
            parse_private_key(&pem, passphrase.as_deref())
        }
        Auth::KeyData { pem, passphrase } => parse_private_key(pem, passphrase.as_deref()),
        Auth::Password(_) => Err(SshError::AuthFailed),
    }
}

/// 用 [target] 里的凭据认证一条刚握完手的连接(跳板机和目标共用)。
async fn authenticate(handle: &mut Handle<Handler>, target: &Target) -> Result<(), SshError> {
    let success = match &target.auth {
        Auth::Password(password) => {
            match handle.authenticate_password(target.username.clone(), password.as_str()).await? {
                AuthResult::Success => true,
                // 只开了 keyboard-interactive(没开 password)的服务器很常见(PAM / 2FA 前置):
                // 密码认证被拒、而服务器点名了 keyboard-interactive 时,用同一个密码再试一遍。
                AuthResult::Failure { remaining_methods, .. } if should_try_kbdint(&remaining_methods) => {
                    keyboard_interactive_with_password(handle, &target.username, password.as_str()).await?
                }
                AuthResult::Failure { .. } => false,
            }
        }
        Auth::KeyFile { .. } | Auth::KeyData { .. } => {
            let key = private_key_for_auth(&target.auth)?;
            let hash = handle.best_supported_rsa_hash().await?.flatten();
            handle
                .authenticate_publickey(target.username.clone(), PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await?
                .success()
        }
    };
    if success { Ok(()) } else { Err(SshError::AuthFailed) }
}

/// 一条已认证的 SSH 连接。
pub struct Ssh {
    runtime: Arc<tokio::runtime::Runtime>,
    handle: Arc<Handle<Handler>>,
    /// 经跳板机连的话,跳板机那条连接。隧道长在它上面,它一断目标就断 —— 必须和目标活得一样久。
    jump: Option<Handle<Handler>>,
    events: Option<mpsc::Receiver<ServerMsg>>,
    server_key: String,
    shell_channel: Arc<Mutex<Option<ChannelId>>>,
    /// 目标连接的 Handler 已丢弃(见 [`Handler::target_dead`])。
    target_dead: Arc<AtomicBool>,
    /// 正在跑的端口转发(本机监听 / 远端监听)。断开时全部拆掉。
    forwards: ForwardBook,
}

/// 一条远程转发:服务器那头的连接要接到本机的哪里,以及这条转发上正开着的连接。
///
/// 从表里拿掉(拆转发 / 断开 / 会话析构)就把这些连接一起断:本地和 SOCKS 转发拆掉时
/// 已建立的连接会跟着断(监听任务里的 `JoinSet`),远程转发原来不会 —— 界面上已经「停止」,
/// 连进来的连接却还在后台继续走。
struct RemoteDest {
    host: String,
    port: u16,
    conns: Vec<AbortHandle>,
}

impl Drop for RemoteDest {
    fn drop(&mut self) {
        for conn in &self.conns {
            conn.abort();
        }
    }
}

/// 服务器端口 → 那条远程转发。连接处理器(收到服务器开来的通道)和台账共用。
type RemoteDests = Arc<Mutex<HashMap<u32, RemoteDest>>>;

/// 一条连接上的转发台账。
struct ForwardBook {
    next_id: AtomicU64,
    /// 串行化转发表的改动(`add_forward` / `remove_forward` / `close_all_forwards`):
    /// 「查重 → 开监听 → 登记」要一气呵成,拆转发 / 全拆也不能和它在 `remote_dests` 上交错。
    /// 不碰 `forwards()` 读路径(它只锁 `live`),所以列表查询不会被它卡住。
    add_lock: Mutex<()>,
    live: Mutex<HashMap<ForwardId, LiveForward>>,
    remote_dests: RemoteDests,
}

struct LiveForward {
    spec: ForwardSpec,
    abort: AbortHandle,
}

impl ForwardBook {
    fn new(remote_dests: RemoteDests) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            add_lock: Mutex::new(()),
            live: Mutex::new(HashMap::new()),
            remote_dests,
        }
    }

    fn list(&self) -> Vec<ForwardInfo> {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<_> = live
            .iter()
            .map(|(&id, lf)| ForwardInfo {
                id,
                spec: lf.spec.clone(),
            })
            .collect();
        out.sort_by_key(|i| i.id);
        out
    }

    fn has(&self, mode: ForwardMode, port: u16) -> bool {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .any(|lf| lf.spec.mode == mode && lf.spec.local_port == port)
    }
}

impl Ssh {
    /// 连接并完成认证(阻塞直到握手与认证结束)。设了 [`Target::jump`] 就先连跳板机、再经它的隧道连目标。
    pub fn connect(target: &Target) -> Result<Self, SshError> {
        let runtime = Arc::new(
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .thread_name("xssh-net")
                .build()?,
        );

        let (tx, rx) = event_queue();

        let config = Arc::new(client::Config {
            inactivity_timeout: None,
            // 15s 一次、连丢 2 次判死:死连接 30~45s 内就会报出来(原来 30s×3 要 90s)。
            // 手机上 TCP 悄悄断掉是常态,早一点知道,界面就早一点能重连。
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 2,
            ..Default::default()
        });

        let shell_channel = Arc::new(Mutex::new(None));
        let probe = Probe::default();
        let jump_probe = Probe::default();
        // 目标 Handler 丢弃时置真(跳板机的 Handler 不设):跳板机也拿着同一个事件队列的
        // 发送端,目标那头突然断掉时发送端不会全没,`poll_msg` 的「全没了」兜底不成立。
        let target_dead = Arc::new(AtomicBool::new(false));

        let connected = runtime.block_on(async {
            // 第一跳:跳板机。它的 Handler 和目标**共用一个消息队列** —— 跳板机断了,隧道随之断,
            // 终端要立刻收到 `Disconnected` 好去重连,而不是等目标那头的心跳慢慢超时。
            // 它不登记终端通道,所以隧道里的字节不会被当成终端输出(那些字节走隧道自己的流)。
            let jump = match target.jump.as_deref() {
                None => None,
                Some(hop) => {
                    let handler = jump_probe.handler(
                        tx.clone(),
                        hop.known_key.clone(),
                        Arc::new(Mutex::new(None)),
                        Arc::new(Mutex::new(HashMap::new())),
                        None,
                    );
                    let reached = tokio::time::timeout(CONNECT_TIMEOUT, async {
                        let mut handle = client::connect(config.clone(), (hop.host.as_str(), hop.port), handler).await?;
                        authenticate(&mut handle, hop).await?;
                        Ok::<_, SshError>(handle)
                    })
                    .await
                    .unwrap_or(Err(SshError::Timeout));
                    let handle = reached
                        .map_err(|err| SshError::Jump(Box::new(jump_probe.explain(err, hop.known_key.as_deref()))))?;
                    Some(handle)
                }
            };

            let remote_dests: RemoteDests =
                Arc::new(Mutex::new(HashMap::new()));
            let handler = probe.handler(
                tx,
                target.known_key.clone(),
                shell_channel.clone(),
                remote_dests.clone(),
                Some(target_dead.clone()),
            );
            let reached = tokio::time::timeout(CONNECT_TIMEOUT, async {
                let mut handle = match &jump {
                    None => client::connect(config, (target.host.as_str(), target.port), handler).await?,
                    Some(jump) => {
                        // 发起方地址填什么都行(服务器只拿来记日志),OpenSSH 的 ProxyJump 也是这么填的。
                        let channel = jump
                            .channel_open_direct_tcpip(target.host.clone(), u32::from(target.port), "127.0.0.1", 0)
                            .await
                            .map_err(|err| SshError::Tunnel(err.to_string()))?;
                        client::connect_stream(config, channel.into_stream(), handler).await?
                    }
                };
                authenticate(&mut handle, target).await?;
                Ok::<_, SshError>(handle)
            })
            .await
            .unwrap_or(Err(SshError::Timeout))
            .map_err(|err| match err {
                // 经跳板机时,目标还没亮出主机密钥连接就断了:隧道那头根本没有 SSH 服务
                // (端口不对、目标没开机)。有的服务器(Windows 的 OpenSSH)会先答应开隧道、
                // 连不过去再关掉,报出来的只是一句「对方断开」—— 要说清楚是隧道没通。
                SshError::Russh(_) | SshError::Io(_) if jump.is_some() && !probe.saw_key() => {
                    SshError::Tunnel(format!("closed before the server answered ({err})"))
                }
                err => probe.explain(err, target.known_key.as_deref()),
            });

            match reached {
                Ok(handle) => Ok((handle, jump, remote_dests)),
                Err(err) => {
                    // 跳板机连上了、目标没连上:跳板机那条别漏在外面。
                    if let Some(jump) = jump {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(3),
                            jump.disconnect(russh::Disconnect::ByApplication, "", "en"),
                        )
                        .await;
                    }
                    Err(err)
                }
            }
        });
        let (handle, jump, remote_dests) = match connected {
            Ok(v) => v,
            Err(err) => {
                // 连接失败时不要让运行时析构去等阻塞池里的任务:DNS 解析(getaddrinfo)跑在
                // `spawn_blocking` 线程上,解析服务器没响应时能卡几十秒,`Runtime::drop`
                // 会一直等它 —— 15 秒的连接超时就被拖没了。失败路径上还没有 Shell / Sftp
                // 持有这个 Arc,`try_unwrap` 正常都能成功;拿不到就照常 drop。
                if let Ok(rt) = Arc::try_unwrap(runtime) {
                    rt.shutdown_background();
                }
                return Err(err);
            }
        };

        Ok(Self {
            runtime,
            handle: Arc::new(handle),
            jump,
            events: Some(rx),
            server_key: probe.fingerprint(),
            shell_channel,
            target_dead,
            forwards: ForwardBook::new(remote_dests),
        })
    }

    /// 在这条连接上再开一个 SFTP 通道(不影响终端)。服务器没开 sftp 子系统时报错。
    pub fn open_sftp(&self) -> Result<crate::sftp::Sftp, SshError> {
        let session = self.runtime.block_on(async {
            tokio::time::timeout(STEP_TIMEOUT, async {
                let channel = self.handle.channel_open_session().await?;
                channel.request_subsystem(true, "sftp").await?;
                // russh-sftp 自己给每个请求卡 10 秒(`Config::default().request_timeout_secs`)。
                // 传输块的超时在 sftp.rs 里是 30 秒(慢链路),得把库这层放宽到 35 秒,
                // 否则慢链路上 64 KiB 一块还没等完就被库判超时;控制步骤仍由外层的
                // STEP_TIMEOUT(10 秒)先卡住。
                let config = russh_sftp::client::Config { request_timeout_secs: 35, ..Default::default() };
                russh_sftp::client::SftpSession::new_with_config(channel.into_stream(), config)
                    .await
                    .map_err(|err| SshError::Sftp(err.to_string()))
            })
            .await
        });
        let session = session.map_err(|_| SshError::Timeout)??;
        Ok(crate::sftp::Sftp::new(self.runtime.clone(), session))
    }

    /// 服务端主机密钥指纹(SHA256)。
    pub fn server_key(&self) -> &str {
        &self.server_key
    }

    /// 打开交互式 PTY shell。
    pub fn open_shell(&mut self, cols: u16, rows: u16, term: &str) -> Result<Shell, SshError> {
        self.open_channel(cols, rows, term, None)
    }

    /// 打开 PTY 并执行命令(脚本式,不进入交互 shell)。
    pub fn open_exec(
        &mut self,
        cols: u16,
        rows: u16,
        term: &str,
        command: &str,
    ) -> Result<Shell, SshError> {
        self.open_channel(cols, rows, term, Some(command))
    }

    fn open_channel(
        &mut self,
        cols: u16,
        rows: u16,
        term: &str,
        command: Option<&str>,
    ) -> Result<Shell, SshError> {
        let mut events = self.events.take().ok_or(SshError::ChannelInUse)?;
        let shell_channel = self.shell_channel.clone();
        let previous_channel = shell_channel.lock().ok().and_then(|slot| *slot);
        let channel = self.runtime.block_on(async {
            tokio::time::timeout(STEP_TIMEOUT, async {
                let channel = self.handle.channel_open_session().await?;
                // 通道一开就登记成"终端的"——必须在请求 shell **之前**。Handler 只转发登记过的通道,
                // 服务端在应答 shell 请求后紧跟着就发欢迎语和第一个提示符;等 request_shell 返回再登记的话,
                // 这几段数据到的时候通道还没登记,会被当成别的通道(SFTP)的数据丢掉,终端开出来是空的。
                if let Ok(mut slot) = shell_channel.lock() {
                    *slot = Some(channel.id());
                }
                channel.request_pty(false, term, cols as u32, rows as u32, 0, 0, &[]).await?;
                match command {
                    Some(command) => channel.exec(false, command).await?,
                    None => channel.request_shell(false).await?,
                }
                Ok::<_, russh::Error>(channel)
            })
            .await
        });
        let channel = match channel {
            // 失败路径必须把 events 放回去:连接本身还活着,丢了它之后每次
            // open_channel 都是 ChannelInUse,这条连接就废了。(已打开的
            // channel 随 drop 留给服务端按通道超时收尾。)
            Ok(Ok(c)) => c,
            Ok(Err(e)) => {
                // The failed channel was registered before request_pty/request_shell:
                // restore the previous one so late data/exit-status for that dead
                // channel is not routed into the next shell's queue — and drop
                // whatever the dead channel already queued there (a real disconnect
                // is still reported by the closed-channel branch in poll_msg).
                while events.try_recv().is_ok() {}
                self.events = Some(events);
                if let Ok(mut slot) = shell_channel.lock() {
                    *slot = previous_channel;
                }
                return Err(e.into());
            }
            Err(_) => {
                while events.try_recv().is_ok() {}
                self.events = Some(events);
                if let Ok(mut slot) = shell_channel.lock() {
                    *slot = previous_channel;
                }
                return Err(SshError::Timeout);
            }
        };


        // russh 收到通道数据时,先 `send().await` 塞进通道**自己的**消息队列(容量
        // channel_buffer_size,默认 100),然后才调我们 Handler 的回调。我们只用回调,
        // 从不读那个队列 —— 第 100 条消息之后 send 就永远等下去,russh 的会话循环整个卡住:
        // 收不到数据、发不出按键、保活和断开也都处理不了。
        //
        // 实测:Codex 恢复历史会话,输出正好在第 99 条停住,输入框再也画不出来;
        // 本机连敲 400 个字符,写到一百多个时超时。平时 shell 里每一次回显、每一段输出
        // 都是一条消息,所以**任何会话**用上一阵子都会冻住 —— "连过几次就卡住"也是它。
        //
        // 拆成读写两半,读的那一半交给后台任务一直读空(内容丢掉,数据走回调那条路)。
        let (mut reader, writer) = channel.split();
        self.runtime.spawn(async move { while reader.wait().await.is_some() {} });

        Ok(Shell {
            runtime: self.runtime.clone(),
            tx: Mutex::new(writer),
            rx: Mutex::new(ShellReadState { events, gone: false, target_dead: self.target_dead.clone() }),
        })
    }

    /// 开一条端口转发(本机 / 远端 / SOCKS)。失败不伤终端通道。
    pub fn add_forward(&self, spec: ForwardSpec) -> Result<ForwardInfo, SshError> {
        validate_spec(&spec)?;
        let _adding = self.forwards.add_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.forwards.has(spec.mode, spec.local_port) {
            return Err(ForwardError::Already {
                port: spec.local_port,
            }
            .into());
        }
        let id = self.forwards.next_id.fetch_add(1, Ordering::Relaxed);
        let abort = match spec.mode {
            ForwardMode::Local => self.spawn_local_listener(&spec)?,
            ForwardMode::Dynamic => self.spawn_dynamic_listener(spec.local_port)?,
            ForwardMode::Remote => self.start_remote_forward(&spec)?,
        };
        let info = ForwardInfo {
            id,
            spec: spec.clone(),
        };
        self.forwards
            .live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, LiveForward { spec, abort });
        Ok(info)
    }

    /// 按编号拆掉一条转发。
    pub fn remove_forward(&self, id: ForwardId) -> Result<(), SshError> {
        // Hold the mutation lock across the bookkeeping AND the server-side
        // cancel: a concurrent add_forward for the same remote port would
        // otherwise insert its remote_dests entry between our remove and cancel,
        // and our cancel_tcpip_forward would kill the new forward's listener
        // (and this remove would delete the new remote_dests entry).
        let _adding = self.forwards.add_lock.lock().unwrap_or_else(|e| e.into_inner());
        let lf = self
            .forwards
            .live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id)
            .ok_or(ForwardError::NotFound { id })?;
        lf.abort.abort();
        if lf.spec.mode == ForwardMode::Remote {
            let port = u32::from(lf.spec.local_port);
            if let Ok(mut map) = self.forwards.remote_dests.lock() {
                map.remove(&port);
            }
            self.cancel_remote_forwards(vec![port]);
        }
        Ok(())
    }

    /// 让服务端取消这些远程转发。连接已经悄悄断了时服务端不会回话,原来这里没有超时,
    /// 一次拆转发 / 断开要等到保活放弃(三四十秒)。整批最多等 [`FORWARD_CLEANUP_TIMEOUT`]。
    fn cancel_remote_forwards(&self, ports: Vec<u32>) {
        if ports.is_empty() {
            return;
        }
        let handle = self.handle.clone();
        // 计时器要在 async 块里面构造(见 `disconnect` 里的说明)。
        self.runtime.block_on(async move {
            let _ = tokio::time::timeout(FORWARD_CLEANUP_TIMEOUT, async {
                for port in ports {
                    let _ = handle.cancel_tcpip_forward("127.0.0.1", port).await;
                }
            })
            .await;
        });
    }

    /// 当前这条连接上开着的转发。
    pub fn forwards(&self) -> Vec<ForwardInfo> {
        self.forwards.list()
    }

    /// 拆掉全部转发(断开前调用)。
    pub fn close_all_forwards(&self) {
        // Serialize with add_forward (and remove_forward): an in-flight add must
        // either be drained here or publish after us — never slip between the
        // drain and the remote cancel.
        let _adding = self.forwards.add_lock.lock().unwrap_or_else(|e| e.into_inner());
        // 先把表清空、放掉锁,再去等网络:原来是握着 `live` 的锁一路 `block_on`,
        // 这期间任何调 `forwards()` 的线程都跟着卡住。
        let drained: Vec<LiveForward> = {
            let mut live = self.forwards.live.lock().unwrap_or_else(|e| e.into_inner());
            live.drain().map(|(_, lf)| lf).collect()
        };
        let mut remote_ports = Vec::new();
        for lf in drained {
            lf.abort.abort();
            if lf.spec.mode == ForwardMode::Remote {
                let port = u32::from(lf.spec.local_port);
                if let Ok(mut map) = self.forwards.remote_dests.lock() {
                    map.remove(&port);
                }
                remote_ports.push(port);
            }
        }
        self.cancel_remote_forwards(remote_ports);
    }

    fn spawn_local_listener(&self, spec: &ForwardSpec) -> Result<AbortHandle, SshError> {
        let listener = self.runtime.block_on(bind_local(spec.local_port))?;
        let handle = self.handle.clone();
        let dest = dest_host(&spec.remote_host).to_string();
        let dest_port = u32::from(spec.remote_port);
        let origin = u32::from(spec.local_port);
        let join = self.runtime.spawn(async move {
            // 每条连接放进 JoinSet:监听任务被 abort(拆转发)时 JoinSet 一并析构,
            // 已建立的连接跟着断,不会拆了转发还有连接挂在后台。
            let mut conns = tokio::task::JoinSet::new();
            loop {
                let Some(tcp) = accept_next(&listener).await else { continue };
                while conns.try_join_next().is_some() {}
                let handle = handle.clone();
                let dest = dest.clone();
                conns.spawn(async move {
                    let _ = pipe_direct(handle, tcp, dest, dest_port, origin).await;
                });
            }
        });
        Ok(join.abort_handle())
    }

    fn spawn_dynamic_listener(&self, local_port: u16) -> Result<AbortHandle, SshError> {
        let listener = self.runtime.block_on(bind_local(local_port))?;
        let handle = self.handle.clone();
        let join = self.runtime.spawn(async move {
            let mut conns = tokio::task::JoinSet::new();
            loop {
                let Some(tcp) = accept_next(&listener).await else { continue };
                while conns.try_join_next().is_some() {}
                let handle = handle.clone();
                conns.spawn(async move {
                    let _ = pipe_socks(handle, tcp).await;
                });
            }
        });
        Ok(join.abort_handle())
    }

    fn start_remote_forward(&self, spec: &ForwardSpec) -> Result<AbortHandle, SshError> {
        let port = u32::from(spec.local_port);
        let dest = RemoteDest {
            host: dest_host(&spec.remote_host).to_string(),
            port: spec.remote_port,
            conns: Vec::new(),
        };
        // 登记要在向服务端请求监听**之前**:服务端一应答,排在 backlog 里的
        // 连接可能立刻打开 `forwarded-tcpip` 通道,比这个线程插表还早 ——
        // 处理器查不到目标就会把那条连接拒掉(第一个连接偶发被丢)。
        if let Ok(mut map) = self.forwards.remote_dests.lock() {
            map.insert(port, dest);
        }
        let handle = self.handle.clone();
        let ack = self.runtime.block_on(async {
            // 服务端不回话(连接悄悄断了)时别一直等:和其他每一步一样有上限。
            match tokio::time::timeout(STEP_TIMEOUT, handle.tcpip_forward("127.0.0.1", port)).await {
                Ok(result) => result.map_err(|e| ForwardError::Denied {
                    reason: e.to_string(),
                }),
                Err(_) => Err(ForwardError::Timeout),
            }
        });
        if let Err(e) = ack {
            if let Ok(mut map) = self.forwards.remote_dests.lock() {
                map.remove(&port);
            }
            return Err(e.into());
        }
        // 这个任务只是占位(AbortHandle 用来在拆转发时收掉):服务端的取消在
        // remove_forward / close_all_forwards 里做,abort 不会执行 await 之后的代码。
        let join = self.runtime.spawn(async move {
            std::future::pending::<()>().await;
        });
        Ok(join.abort_handle())
    }

    /// 断开连接。
    pub fn disconnect(&self) {
        self.close_all_forwards();
        // 死连接上断开可能等不到回音;最多等 3 秒,别把调用方(会话收尾)卡住。
        // 计时器必须在 async 块**里面**构造:写成 block_on 的参数的话,它在进入运行时
        // 之前就被求值,tokio 找不到当前运行时直接 panic("no reactor running")。
        self.runtime.block_on(async {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                self.handle.disconnect(russh::Disconnect::ByApplication, "", "en"),
            )
            .await;
            // 目标先断、跳板机后断:反过来的话目标的断开消息走不出去(隧道已经没了)。
            if let Some(jump) = &self.jump {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    jump.disconnect(russh::Disconnect::ByApplication, "", "en"),
                )
                .await;
            }
        });
    }
}

async fn bind_local(port: u16) -> Result<TcpListener, SshError> {
    TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AddrInUse {
                SshError::from(ForwardError::PortInUse { port })
            } else {
                SshError::Io(e)
            }
        })
}

/// Opens a direct-tcpip channel with a timeout. A timed-out open is not simply
/// dropped: russh would keep the half-open channel in its table until the
/// session ends once the server's confirmation arrives later. The open keeps
/// running in a task and closes the channel if nobody is waiting for it.
async fn open_direct_tcpip(
    handle: &Arc<Handle<Handler>>,
    host: String,
    port: u32,
    origin_port: u32,
) -> Result<russh::Channel<russh::client::Msg>, ()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let h = handle.clone();
    tokio::spawn(async move {
        let res = h
            .channel_open_direct_tcpip(host, port, "127.0.0.1", origin_port)
            .await;
        if let Err(Ok(channel)) = tx.send(res) {
            let _ = channel.close().await;
        }
    });
    let mut rx = rx;
    match tokio::time::timeout(STEP_TIMEOUT, &mut rx).await {
        Ok(Ok(Ok(channel))) => Ok(channel),
        _ => {
            // The opener may have sent the channel just as the timeout fired:
            // close the receiver and drain it so a successfully opened channel
            // is closed instead of leaked (a later send fails and the opener
            // closes its channel itself).
            rx.close();
            if let Ok(Ok(channel)) = rx.try_recv() {
                let _ = channel.close().await;
            }
            Err(())
        }
    }
}

async fn pipe_direct(
    handle: Arc<Handle<Handler>>,
    mut tcp: TcpStream,
    dest_host: String,
    dest_port: u32,
    origin_port: u32,
) -> Result<(), ()> {
    let channel = open_direct_tcpip(&handle, dest_host, dest_port, origin_port).await?;
    let mut stream = channel.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
    Ok(())
}

/// 接一条进来的连接。出错返回 `None`(调用方接着等下一条),不结束监听。
///
/// `accept` 的错几乎都是一时的:文件描述符用光(手机上每个进程的上限很低,SOCKS 代理后面挂个浏览器就可能撞上)、
/// 对端在排队时就断了。原来一出错就退出循环 —— 转发在台账里还"开着",端口却再也没人接,
/// 已经建立的连接也跟着被掐掉。歇一下再接:描述符是别的连接关掉后才会空出来的,立刻重试只会空转。
async fn accept_next(listener: &TcpListener) -> Option<TcpStream> {
    match listener.accept().await {
        Ok((tcp, _)) => Some(tcp),
        Err(_) => {
            tokio::time::sleep(ACCEPT_RETRY_DELAY).await;
            None
        }
    }
}

/// `accept` 出错后隔多久再试。
const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(100);

/// SOCKS5 握手(问候 + CONNECT 请求)的总时限。本机别的应用连上来却不说话,不能把任务挂一辈子。
const SOCKS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// 握手阶段最多缓存多少字节:合法的问候 + CONNECT 请求远小于这个数,超了就是乱发的。
const SOCKS_HANDSHAKE_MAX_BYTES: usize = 1024;

/// 读完 SOCKS5 握手,返回要连的目标。出错时已按协议给客户端回过失败码。
async fn socks_handshake(tcp: &mut TcpStream) -> Result<(String, u16), ()> {
    let mut buf = Vec::with_capacity(64);
    loop {
        let mut tmp = [0u8; 64];
        let n = tcp.read(&mut tmp).await.map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.len() > SOCKS_HANDSHAKE_MAX_BYTES {
            return Err(());
        }
        match socks5_greeting(&buf) {
            None => continue,
            Some(Err(_)) => {
                let _ = tcp.write_all(&[0x05, 0xFF]).await;
                return Err(());
            }
            Some(Ok(reply)) => {
                tcp.write_all(&reply).await.map_err(|_| ())?;
                let len = socks5_greeting_len(&buf).unwrap_or(buf.len());
                buf.drain(..len.min(buf.len()));
                break;
            }
        }
    }
    loop {
        match socks5_parse_connect(&buf) {
            Ok(None) => {
                let mut tmp = [0u8; 256];
                let n = tcp.read(&mut tmp).await.map_err(|_| ())?;
                if n == 0 {
                    return Err(());
                }
                buf.extend_from_slice(&tmp[..n]);
                if buf.len() > SOCKS_HANDSHAKE_MAX_BYTES {
                    return Err(());
                }
            }
            Ok(Some(target)) => return Ok(target),
            Err(SocksErr::BadCommand) => {
                let _ = tcp.write_all(&socks5_fail_reply(0x07)).await;
                return Err(());
            }
            Err(_) => {
                let _ = tcp.write_all(&socks5_fail_reply(0x01)).await;
                return Err(());
            }
        }
    }
}

async fn pipe_socks(handle: Arc<Handle<Handler>>, mut tcp: TcpStream) -> Result<(), ()> {
    let (host, port) = tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, socks_handshake(&mut tcp))
        .await
        .map_err(|_| ())??;
    let channel = match open_direct_tcpip(&handle, host, u32::from(port), 0).await {
        Ok(c) => c,
        Err(_) => {
            let _ = tcp.write_all(&socks5_fail_reply(0x05)).await;
            return Err(());
        }
    };
    // Convert before the fallible write: if it fails (client gone) the raw
    // channel would be dropped without CHANNEL_CLOSE; the stream closes on drop.
    let mut stream = channel.into_stream();
    tcp.write_all(&socks5_success_reply()).await.map_err(|_| ())?;
    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
    Ok(())
}

impl Drop for Ssh {
    fn drop(&mut self) {
        // 只 abort 监听任务、清表;不再 block_on(取消远端转发) ——
        // Drop 时运行时可能正在拆,block_on 会恐慌。disconnect() 里会做完整清理。
        let mut live = self.forwards.live.lock().unwrap_or_else(|e| e.into_inner());
        for (_, lf) in live.drain() {
            lf.abort.abort();
        }
        if let Ok(mut map) = self.forwards.remote_dests.lock() {
            map.clear();
        }
    }
}

/// 一个已开启的通道(shell 或 exec)。
///
/// **读写两把锁,状态互不相交**:写侧([`Shell::tx`]:通道写半)和读侧([`Shell::rx`]:
/// 事件队列 + 断线标记)各自加锁。原因是 `write` 在通道窗口耗尽 / 连接断了的时候
/// 会一直阻塞到 `STEP_TIMEOUT`(10s)为止;如果读写共用一把锁,轮询线程
/// (`poll_msg`,事件队列的唯一排空者)会被卡住的写饿死 —— 队列排不空,
/// russh 的会话循环就永远停在 `Handler::data` 的 `send().await` 上,窗口调整
/// (window adjust)永远处理不到,输入输出冻结最长 10 秒(M3.260 复核确认的 P2)。
/// 拆开后 `poll_msg` 只拿 `rx` 锁,永远不会被卡住的写挡住;写侧操作之间仍由
/// `tx` 锁串行化,写出顺序与原来完全一致。
pub struct Shell {
    // 持有运行时的**强引用**(和 [`crate::sftp::Sftp`] 一样),不是只借一个 `Handle`:
    // 宿主销毁 `Ssh`(拿着运行时的所有者)的同时,轮询线程可能正停在这里的 `block_on(timeout(..))` 里;
    // 运行时一关,那个计时器被轮询时 tokio 直接 panic("... is being shutdown")。
    runtime: Arc<tokio::runtime::Runtime>,
    /// 写侧:通道写半。write / resize / eof / close 都拿这把锁串行执行。
    tx: Mutex<russh::ChannelWriteHalf<client::Msg>>,
    /// 读侧:事件队列 + 断线标记。`poll_msg` 独享这把锁。
    rx: Mutex<ShellReadState>,
}

/// [`Shell`] 的读侧状态。与写侧(`tx`)不相交,两把锁互不干扰。
struct ShellReadState {
    events: mpsc::Receiver<ServerMsg>,
    /// 已经把「连接断了」报给过调用方(只报一次)。
    gone: bool,
    /// 目标连接的 Handler 已丢弃(见 [`Handler::target_dead`])。
    target_dead: Arc<AtomicBool>,
}

// FFI 层直接持有 `Shell`(不再套外层锁,见 xssh-ffi 的 `Shell` 注释),这要求
// `Shell: Send + Sync`。上面两把 `Mutex` 保证了这一点;将来谁再往 `Shell` 里加
// 非 `Send` 的字段,会在这里报错,而不是等到 FFI 层才炸。
const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Shell>();
};

impl Shell {
    /// 发送按键/粘贴数据。
    pub fn write(&self, bytes: &[u8]) -> Result<(), SshError> {
        // 通道窗口用完、连接又断了时 data() 会一直等窗口调整,这里最多阻塞
        // STEP_TIMEOUT。`tx` 锁只和其他写侧操作互斥 —— 轮询走 `rx` 锁,不会被
        // 这里挡住:队列照常排空,会话循环照常推进,窗口调整最终会被处理。
        let channel = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        self.runtime
            .block_on(async { tokio::time::timeout(STEP_TIMEOUT, channel.data(bytes)).await })
            .map_err(|_| SshError::Timeout)??;
        Ok(())
    }

    /// 通知远端窗口尺寸变化。
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), SshError> {
        let channel = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        self.runtime
            .block_on(async {
                tokio::time::timeout(
                    STEP_TIMEOUT,
                    channel.window_change(cols as u32, rows as u32, 0, 0),
                )
                .await
            })
            .map_err(|_| SshError::Timeout)??;
        Ok(())
    }

    /// 非阻塞取一条服务端消息。
    ///
    /// 只拿 `rx` 锁:与写侧(`tx`)完全不相交,卡住的写永远饿不到队列排空
    /// (拆两把锁的全部意义,见 [`Shell`] 的类型注释)。
    pub fn poll_msg(&self) -> Option<ServerMsg> {
        let mut read = self.rx.lock().unwrap_or_else(|e| e.into_inner());
        match read.events.try_recv() {
            Ok(msg) => {
                if matches!(msg, ServerMsg::Disconnected) {
                    read.gone = true;
                }
                Some(msg)
            }
            Err(mpsc::error::TryRecvError::Empty) => {
                // 目标连接的 Handler 已经丢了(会话循环退出,可能没调 disconnected):
                // 跳板机还拿着一个发送端,「全没了」永远不成立 —— 用标记补报一次。
                if read.target_dead.load(Ordering::Acquire) && !read.gone {
                    read.gone = true;
                    Some(ServerMsg::Disconnected)
                } else {
                    None
                }
            }
            // 发送端全没了 = russh 的会话循环已经退出。对方突然消失(进程被杀、机器重启)时,russh 关写端失败会
            // 直接返回,**不调** `Handler::disconnected`,那条 `Disconnected` 就永远不来 —— 界面一直以为还连着。
            // 这里补报一次。
            Err(mpsc::error::TryRecvError::Disconnected) => {
                if read.gone {
                    None
                } else {
                    read.gone = true;
                    Some(ServerMsg::Disconnected)
                }
            }
        }
    }

    /// 半关闭(发送 EOF)。
    pub fn eof(&self) -> Result<(), SshError> {
        // 与 write/resize 同一套纪律:死连接上 socket 写缓冲塞满时,russh 的
        // 会话循环会卡在 flush_into 上,不加超时这里就永久等下去。
        let channel = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        self.runtime
            .block_on(async { tokio::time::timeout(STEP_TIMEOUT, channel.eof()).await })
            .map_err(|_| SshError::Timeout)??;
        Ok(())
    }

    /// 关闭通道。
    pub fn close(&self) -> Result<(), SshError> {
        let channel = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        self.runtime
            .block_on(async { tokio::time::timeout(STEP_TIMEOUT, channel.close()).await })
            .map_err(|_| SshError::Timeout)??;
        Ok(())
    }
}


#[cfg(test)]
mod tests {
    use super::{inspect_private_key, kbdint_step, private_key_for_auth, should_try_kbdint, socks_handshake, verify_host_key, Auth, HostKeyVerdict, SshError, Target};

    /// 事件队列的契约:有界、满时让发送方等待(背压),而不是悄悄丢消息。
    /// 终端输出一个字节都不能少 —— [`Handler::data`] / [`Handler::extended_data`]
    /// 依赖的 `send().await` 靠的就是这个语义。
    #[test]
    fn event_queue_is_bounded_and_backpressures_instead_of_dropping() {
        use std::time::Duration;

        use super::{EVENT_QUEUE_CAPACITY, ServerMsg, event_queue};

        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let (tx, mut rx) = event_queue();
        rt.block_on(async {
            // 填到上限:一条不丢,内存有明确天花板。
            for _ in 0..EVENT_QUEUE_CAPACITY {
                tx.send(ServerMsg::Disconnected).await.unwrap();
            }
            assert_eq!(rx.len(), EVENT_QUEUE_CAPACITY);

            // 队列已满:下一条发送被挂住。这正是 Handler 依赖的背压 ——
            // russh 的会话循环停在这里,TCP 接收窗口关闭,远端被自然限速。
            let blocked = tokio::time::timeout(
                Duration::from_millis(50),
                tx.send(ServerMsg::Disconnected),
            )
            .await;
            assert!(blocked.is_err(), "队列满时发送方应等待,而不是丢消息");

            // 消费方取走一条后发送方立刻恢复,队列仍停在上限:不丢字节、不打乱顺序、不再增长。
            assert!(matches!(rx.try_recv(), Ok(ServerMsg::Disconnected)));
            tokio::time::timeout(Duration::from_millis(50), tx.send(ServerMsg::Disconnected))
                .await
                .expect("消费方追上后发送方应恢复")
                .unwrap();
            assert_eq!(rx.len(), EVENT_QUEUE_CAPACITY);
        });
    }

    // 测试夹具:一把从生成起就公开的密钥,从未用于任何服务器。
    // 它在这份源码里明文可见是有意为之——公开的东西不是秘密。
    const PLAIN_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACBfJAUSHpq7751Mpl33TUIS4d6fBTmXQrXxpR85p/+41gAAAKhaYMZCWmDG
QgAAAAtzc2gtZWQyNTUxOQAAACBfJAUSHpq7751Mpl33TUIS4d6fBTmXQrXxpR85p/+41g
AAAEDzILRbUCNh7d6Onxw9zEijELWe5NWSrpZ5Ob5mZxWFSl8kBRIemrvvnUymXfdNQhLh
3p8FOZdCtfGlHzmn/7jWAAAAJHgtc3NoIHRlc3QgZml4dHVyZSwgcHVibGljIGJ5IGRlc2
lnbgE=
-----END OPENSSH PRIVATE KEY-----";
    /// 口令是 `pw123`。
    const LOCKED_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABBQCtsCCr
TRwHJBuROFDL/mAAAAGAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIGRBDoymD33KF+rJ
xRoF6FGbWdc5/5fFutOEfWQPF9wdAAAAsPnUp2WAOR4DEWdpn+HpiLv3W1wp7ZS7M7p+1B
SZ5ZidCSqnNMXPH47150yMU4/wxo48fVIC4v9IlGPuQhO8CX0mRlNlDrsHZ4TFuDh7XiZq
2I/teVSBhyAAreknBV2mEbE8i5kwQlizrjw+SE0UVMSiJRT9TuQtVM1/xEaGFpZmHZZoYn
dioxMPLPFmeyBOpHWcVTyesLJHbIA37SLvbIV0s0xJX2B2Es0mLxalNy7d
-----END OPENSSH PRIVATE KEY-----";

    /// 在回环上起一对 TCP:返回 (客户端流, 服务端流)。
    async fn tcp_pair() -> (tokio::net::TcpStream, tokio::net::TcpStream) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (client, server) = tokio::join!(tokio::net::TcpStream::connect(addr), listener.accept());
        (client.unwrap(), server.unwrap().0)
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
    }

    #[test]
    fn socks_handshake_parses_greeting_and_connect() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        block_on(async {
            let (mut client, mut server) = tcp_pair().await;
            let driver = async {
                client.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
                let mut reply = [0u8; 2];
                client.read_exact(&mut reply).await.unwrap();
                assert_eq!(reply, [0x05, 0x00]);
                let mut req = vec![0x05, 0x01, 0x00, 0x03, 11];
                req.extend_from_slice(b"example.com");
                req.extend_from_slice(&443u16.to_be_bytes());
                client.write_all(&req).await.unwrap();
            };
            let (got, ()) = tokio::join!(socks_handshake(&mut server), driver);
            assert_eq!(got, Ok(("example.com".to_string(), 443)));
        });
    }

    #[test]
    fn socks_handshake_rejects_oversized_garbage_instead_of_buffering_forever() {
        use tokio::io::AsyncWriteExt;
        block_on(async {
            let (mut client, mut server) = tcp_pair().await;
            // 不是合法问候、也一直凑不成完整一条:原来会无限攒进缓冲区。
            let flood = async {
                for _ in 0..40 {
                    if client.write_all(&[0x05; 64]).await.is_err() {
                        break;
                    }
                }
            };
            let (got, ()) = tokio::join!(socks_handshake(&mut server), flood);
            assert_eq!(got, Err(()));
        });
    }

    #[test]
    fn socks_handshake_ends_when_client_hangs_up() {
        block_on(async {
            let (client, mut server) = tcp_pair().await;
            drop(client);
            assert_eq!(socks_handshake(&mut server).await, Err(()));
        });
    }

    #[test]
    fn kbdint_fallback_only_when_password_method_is_gone() {
        use russh::MethodKind::{KeyboardInteractive as K, Password as P, PublicKey as Pk};
        // 只开 keyboard-interactive:密码方式已被服务器关掉,值得换这条路。
        assert!(should_try_kbdint(&[K]));
        assert!(should_try_kbdint(&[Pk, K]));
        // 默认的 OpenSSH:两样都开,密码输错 —— 不再多试一次。
        assert!(!should_try_kbdint(&[P, K]));
        assert!(!should_try_kbdint(&[P]));
        assert!(!should_try_kbdint(&[]));
    }

    #[test]
    fn kbdint_first_prompts_are_answered_with_the_password() {
        assert_eq!(kbdint_step(false, 1, "pw"), Some((vec!["pw".to_string()], true)));
        assert_eq!(
            kbdint_step(false, 2, "pw"),
            Some((vec!["pw".to_string(), "pw".to_string()], true))
        );
    }

    #[test]
    fn kbdint_empty_request_is_answered_with_nothing_and_does_not_count_as_answered() {
        assert_eq!(kbdint_step(false, 0, "pw"), Some((vec![], false)));
        assert_eq!(kbdint_step(true, 0, "pw"), Some((vec![], true)));
    }

    #[test]
    fn kbdint_new_prompts_after_the_password_are_not_answered_with_it() {
        // 密码已经发过,又来验证码 / 二次密码:不重复发密码,直接放弃。
        assert_eq!(kbdint_step(true, 1, "pw"), None);
        assert_eq!(kbdint_step(true, 3, "pw"), None);
    }

    #[test]
    fn kbdint_password_prompt_after_a_leading_empty_request_still_gets_the_password() {
        // 服务器先发只带说明文字的空请求、真正的密码提示在第二轮:第二轮仍要答密码;之后再来问题才放弃。
        let (a1, sent) = kbdint_step(false, 0, "pw").unwrap();
        assert!(a1.is_empty() && !sent);
        let (a2, sent) = kbdint_step(sent, 1, "pw").unwrap();
        assert_eq!(a2, vec!["pw".to_string()]);
        assert!(sent);
        assert_eq!(kbdint_step(sent, 1, "pw"), None);
    }

    #[test]
    fn inspects_an_unencrypted_key() {
        let info = inspect_private_key(PLAIN_KEY, None).expect("应能解析");
        assert_eq!(info.algorithm, "ssh-ed25519");
        // 和 `ssh-keygen -lf plain.pub` 的输出一致。
        assert_eq!(info.fingerprint, "SHA256:E815YwKGOeKXgokX2FAp5JjteGK0Q1f8XfHWACoS63Y");
        assert!(info.public_key.starts_with("ssh-ed25519 AAAA"));
    }

    #[test]
    fn encrypted_key_needs_the_passphrase() {
        assert!(matches!(inspect_private_key(LOCKED_KEY, None), Err(SshError::KeyEncrypted)));
        assert!(matches!(inspect_private_key(LOCKED_KEY, Some("")), Err(SshError::KeyEncrypted)));
        assert!(matches!(inspect_private_key(LOCKED_KEY, Some("wrong")), Err(SshError::KeyEncrypted)));
        let info = inspect_private_key(LOCKED_KEY, Some("pw123")).expect("口令正确应能解开");
        assert_eq!(info.algorithm, "ssh-ed25519");
    }

    #[test]
    fn key_file_auth_classifies_encrypted_keys_as_key_encrypted() {
        // 老的 `Auth::KeyFile`(keyPath)路径:带口令的私钥没给 / 给错口令时,必须和
        // `KeyData` 一样报 `KeyEncrypted`,不能落成笼统的 `Key`(界面就不会提示填口令,
        // 重连策略还会把它当成可重试错误反复拨号)。
        let path = std::env::temp_dir().join(format!("xssh-keyfile-auth-{}.key", std::process::id()));
        std::fs::write(&path, LOCKED_KEY).expect("写临时私钥");
        let missing_pass = Auth::KeyFile { path: path.clone(), passphrase: None };
        assert!(matches!(private_key_for_auth(&missing_pass), Err(SshError::KeyEncrypted)));
        let wrong_pass = Auth::KeyFile { path: path.clone(), passphrase: Some("wrong".into()) };
        assert!(matches!(private_key_for_auth(&wrong_pass), Err(SshError::KeyEncrypted)));
        let right_pass = Auth::KeyFile { path: path.clone(), passphrase: Some("pw123".into()) };
        assert!(private_key_for_auth(&right_pass).is_ok());
        let no_file = Auth::KeyFile { path: path.with_extension("nope"), passphrase: None };
        assert!(matches!(private_key_for_auth(&no_file), Err(SshError::Key(_))));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn generated_key_round_trips() {
        let plain = super::generate_ed25519("xssh@pad", None).expect("生成");
        assert!(plain.pem.contains("BEGIN OPENSSH PRIVATE KEY"));
        assert!(plain.info.public_key.starts_with("ssh-ed25519 ") && plain.info.public_key.ends_with("xssh@pad"));
        // 生成出来的私钥自己能解开,指纹一致。
        let again = inspect_private_key(&plain.pem, None).expect("能解析");
        assert_eq!(again.fingerprint, plain.info.fingerprint);

        let locked = super::generate_ed25519("xssh@pad", Some("secret")).expect("生成带口令的");
        assert!(matches!(inspect_private_key(&locked.pem, None), Err(SshError::KeyEncrypted)));
        let opened = inspect_private_key(&locked.pem, Some("secret")).expect("口令能解开");
        assert_eq!(opened.fingerprint, locked.info.fingerprint);
        // 两次生成的不是同一把钥匙。
        assert_ne!(plain.info.fingerprint, locked.info.fingerprint);
    }

    #[test]
    fn garbage_is_not_a_key() {
        assert!(matches!(inspect_private_key("hello", None), Err(SshError::Key(_))));
        // 公钥不是私钥。
        assert!(matches!(
            inspect_private_key("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAII5fZMWMnKRAHj0B6NI8R66WU8JcxUHiZzzMtt0m+G8x test", None),
            Err(SshError::Key(_))
        ));
    }

    #[test]
    fn first_connection_is_unknown() {
        assert_eq!(verify_host_key(None, "SHA256:aaa"), HostKeyVerdict::Unknown);
        // 空字符串等同于"没存过",别把它当成一个要比对的指纹。
        assert_eq!(verify_host_key(Some(""), "SHA256:aaa"), HostKeyVerdict::Unknown);
        assert_eq!(verify_host_key(Some("  "), "SHA256:aaa"), HostKeyVerdict::Unknown);
    }

    #[test]
    fn same_fingerprint_is_trusted() {
        assert_eq!(verify_host_key(Some("SHA256:aaa"), "SHA256:aaa"), HostKeyVerdict::Trusted);
        // 只忽略首尾空白(存取时容易混进来),内容本身一个字符都不能差。
        assert_eq!(
            verify_host_key(Some(" SHA256:aaa "), "SHA256:aaa
"),
            HostKeyVerdict::Trusted
        );
        // base64 是大小写敏感的:换了大小写就是另一把密钥。
        assert_eq!(
            verify_host_key(Some("SHA256:aaa"), "SHA256:AAA"),
            HostKeyVerdict::Changed
        );
    }

    #[test]
    fn fingerprint_spelling_is_normalized_but_body_case_is_not() {
        // 末尾 base64 填充 `=`、缺 `SHA256:` 前缀、前缀大小写:都是同一把密钥。
        assert_eq!(verify_host_key(Some("SHA256:aaa="), "SHA256:aaa"), HostKeyVerdict::Trusted);
        assert_eq!(verify_host_key(Some("SHA256:aaa"), "SHA256:aaa=="), HostKeyVerdict::Trusted);
        assert_eq!(verify_host_key(Some("aaa"), "SHA256:aaa"), HostKeyVerdict::Trusted);
        assert_eq!(verify_host_key(Some("sha256:aaa"), "SHA256:aaa"), HostKeyVerdict::Trusted);
        // 多行里每一行都归一。
        assert_eq!(verify_host_key(Some("bbb=\nSHA256:aaa="), "SHA256:aaa"), HostKeyVerdict::Trusted);
        // 归一不放宽比对:本体大小写、内容仍要逐字符相同。
        assert_eq!(verify_host_key(Some("aaa="), "SHA256:AAA"), HostKeyVerdict::Changed);
        assert_eq!(verify_host_key(Some("SHA256:aaa="), "SHA256:aab"), HostKeyVerdict::Changed);
        // 只剩前缀 / 只剩空白的"指纹"不会误配真实指纹。
        assert_eq!(verify_host_key(Some("SHA256:"), "SHA256:aaa"), HostKeyVerdict::Changed);
    }

    #[test]
    fn different_fingerprint_is_a_change() {
        assert_eq!(verify_host_key(Some("SHA256:aaa"), "SHA256:bbb"), HostKeyVerdict::Changed);
        // 前缀相同也不算通过。
        assert_eq!(verify_host_key(Some("SHA256:aaa"), "SHA256:aaab"), HostKeyVerdict::Changed);
    }

    #[test]
    fn any_of_several_trusted_keys_is_accepted() {
        let known = "SHA256:aaa\nSHA256:bbb\nSHA256:ccc";
        assert_eq!(verify_host_key(Some(known), "SHA256:bbb"), HostKeyVerdict::Trusted);
        assert_eq!(verify_host_key(Some(known), "SHA256:aaa"), HostKeyVerdict::Trusted);
        assert_eq!(verify_host_key(Some(known), "SHA256:zzz"), HostKeyVerdict::Changed);
        // 空行 / 首尾空白不影响。
        let spaced = "  SHA256:aaa  \n\n  SHA256:bbb  ";
        assert_eq!(verify_host_key(Some(spaced), "SHA256:bbb"), HostKeyVerdict::Trusted);
    }

    /// 凭据不能出现在 `Debug` 输出里 —— 包括整个 `Target`(它的 `Debug` 会带着 `auth`)。
    #[test]
    fn debug_output_never_contains_credentials() {
        let target = Target {
            host: "h".into(),
            port: 22,
            username: "u".into(),
            auth: Auth::Password("hunter2-secret".into()),
            known_key: None,
            jump: Some(Box::new(Target {
                host: "j".into(),
                port: 22,
                username: "u".into(),
                auth: Auth::KeyData {
                    pem: "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETKEYBODY".into(),
                    passphrase: Some("pass-secret".into()),
                },
                known_key: None,
                jump: None,
            })),
        };
        let text = format!("{target:?}");
        for secret in ["hunter2-secret", "SECRETKEYBODY", "pass-secret", "BEGIN OPENSSH"] {
            assert!(!text.contains(secret), "Debug 输出里不该有 {secret}: {text}");
        }
        assert!(text.contains("<redacted>"));
        let file = format!("{:?}", Auth::KeyFile { path: "/k".into(), passphrase: Some("kf-secret".into()) });
        assert!(!file.contains("kf-secret") && file.contains("/k"), "{file}");
    }
}