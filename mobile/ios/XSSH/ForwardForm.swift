import Foundation

/// 端口转发表单的纯逻辑(校验输入 → `ForwardSpec`,描述一条规则)。
/// 不碰界面和 Rust 会话,便于单测;规则和核心的 `validate_spec` 对齐(端口 1–65535、本机监听只绑回环)。
enum ForwardForm {
    enum InputError: Error, Equatable {
        case localPort
        case remoteHost
        case remotePort
    }

    /// 端口输入框的文字 → 1…65535 的端口;空 / 非数字 / 0 / 超范围 / 带符号或空格都不行。
    static func parsePort(_ text: String) -> UInt16? {
        let t = text.trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty, t.allSatisfy(\.isASCII), t.allSatisfy(\.isNumber),
              let n = UInt16(t), n >= 1 else { return nil }
        return n
    }

    /// 主机名只要不含空白和控制字符;空等于 127.0.0.1(核心也是这么处理的)。
    static func normalizedHost(_ text: String) -> String? {
        let t = text.trimmingCharacters(in: .whitespaces)
        if t.isEmpty { return "127.0.0.1" }
        guard t.unicodeScalars.allSatisfy({ !$0.properties.isWhitespace && !CharacterSet.controlCharacters.contains($0) }) else { return nil }
        return t
    }

    /// 校验表单。动态(SOCKS)转发不需要目标主机 / 端口。
    static func makeSpec(mode: ForwardMode, localPort: String, remoteHost: String,
                         remotePort: String) -> Result<ForwardSpec, InputError> {
        guard let local = parsePort(localPort) else { return .failure(.localPort) }
        switch mode {
        case .dynamic:
            return .success(ForwardSpec(mode: mode, localPort: local, remoteHost: "", remotePort: 0))
        case .local, .remote:
            guard let host = normalizedHost(remoteHost) else { return .failure(.remoteHost) }
            guard let port = parsePort(remotePort) else { return .failure(.remotePort) }
            return .success(ForwardSpec(mode: mode, localPort: local, remoteHost: host, remotePort: port))
        }
    }

    /// 一条规则的一行描述,和桌面版一致:`-L 8080 → 127.0.0.1:80`、`-R 9000 → localhost:3000`、`-D 1080`。
    static func summary(_ f: ForwardInfo) -> String {
        switch f.mode {
        case .local: "-L \(f.localPort) → \(f.remoteHost):\(f.remotePort)"
        case .remote: "-R \(f.localPort) → \(f.remoteHost):\(f.remotePort)"
        case .dynamic: "-D \(f.localPort)"
        }
    }

    /// 核心返回的转发错误文本(`forward: …` 前缀是稳定的,见核心的 `ForwardError`)归成几类,界面按类显示本地化文案。
    enum Failure: Equatable {
        case badPort
        case portInUse(UInt16)
        case already(UInt16)
        case denied
        case timeout
        case notFound
        case unavailable
        case other
    }

    static func classify(_ error: Error) -> Failure {
        if error is ForwardUnavailable { return .unavailable }
        let raw: String
        if let e = error as? FfiError { raw = e.userMessage } else { raw = error.localizedDescription }
        return classify(message: raw)
    }

    static func classify(message raw: String) -> Failure {
        guard let r = raw.range(of: "forward: ") else { return .other }
        let rest = raw[r.upperBound...]
        func port(after prefix: String) -> UInt16? {
            guard rest.hasPrefix(prefix) else { return nil }
            return UInt16(rest.dropFirst(prefix.count).prefix(while: \.isNumber))
        }
        if rest.hasPrefix("bad port") { return .badPort }
        if let p = port(after: "port in use: ") { return .portInUse(p) }
        if let p = port(after: "already forwarding: ") { return .already(p) }
        if rest.hasPrefix("denied") { return .denied }
        if rest.hasPrefix("timed out") { return .timeout }
        if rest.hasPrefix("not found") { return .notFound }
        return .other
    }

    /// 界面上的错误文案(本地化)。
    static func text(for failure: Failure) -> String {
        switch failure {
        case .badPort: String(localized: "Ports must be between 1 and 65535.")
        case .portInUse(let p): String(localized: "Port \(String(p)) is already in use on this device.")
        case .already(let p): String(localized: "Port \(String(p)) is already being forwarded.")
        case .denied: String(localized: "The server refused this forward.")
        case .timeout: String(localized: "Timed out. The connection may have dropped.")
        case .notFound: String(localized: "That forward no longer exists.")
        case .unavailable: String(localized: "The session is not connected.")
        case .other: String(localized: "Couldn't set up the forward.")
        }
    }
}
