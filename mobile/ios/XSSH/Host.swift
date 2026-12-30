import Foundation
import Security
import os

/// 登录方式。老文件里没有这个字段 → 按密码处理。
enum AuthKind: String, Codable, Hashable, CaseIterable {
    case password, key
}

/// 一台主机的登录凭据。密码 / 私钥 / 私钥口令都只进钥匙串,不落在 hosts.json 里。
struct Credentials: Equatable {
    var password = ""
    var privateKey = ""
    var passphrase = ""
}

struct Host: Identifiable, Codable, Hashable {
    var id = UUID()
    var name = ""
    var address = ""
    var port = 22
    var username = ""
    var authKind: AuthKind = .password
    var lastUsed: Date?
    /// 列表里这台的颜色(0..<`paletteSize`)。添加时挑一个还没被用的,存下来,同一台永远是同一个颜色。
    var colorIndex: Int?
    static let paletteSize = 12

    init(id: UUID = UUID(), name: String = "", address: String = "", port: Int = 22,
         username: String = "", authKind: AuthKind = .password, lastUsed: Date? = nil) {
        self.id = id
        self.name = name
        self.address = address
        self.port = port
        self.username = username
        self.authKind = authKind
        self.lastUsed = lastUsed
    }

    /// 每个字段都容忍缺失:以后加字段不会让旧文件整个解码失败(解码失败 = 主机列表看起来被清空)。
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decode(UUID.self, forKey: .id)) ?? UUID()
        name = (try? c.decode(String.self, forKey: .name)) ?? ""
        address = (try? c.decode(String.self, forKey: .address)) ?? ""
        port = (try? c.decode(Int.self, forKey: .port)) ?? 22
        username = (try? c.decode(String.self, forKey: .username)) ?? ""
        authKind = (try? c.decode(AuthKind.self, forKey: .authKind)) ?? .password
        lastUsed = try? c.decode(Date.self, forKey: .lastUsed)
        colorIndex = try? c.decode(Int.self, forKey: .colorIndex)
    }

    var displayName: String { name.isEmpty ? address : name }

    static let portRange = 1...65535

    var isValid: Bool {
        let addr = address.trimmingCharacters(in: .whitespaces)
        let user = username.trimmingCharacters(in: .whitespaces)
        guard !addr.isEmpty, !user.isEmpty, Self.portRange.contains(port) else { return false }
        if addr.contains(where: { $0.isWhitespace || $0.isNewline }) { return false }
        // `host:ssh` (one colon, non-numeric suffix) is neither a hostname nor a
        // valid host:port — normalized() leaves it alone, so refuse it here.
        if addr.filter({ $0 == ":" }).count == 1, let colon = addr.firstIndex(of: ":"),
           Int(addr[addr.index(after: colon)...]) == nil {
            return false
        }
        return true
    }

    /// 去掉首尾空白;地址里写了 `user@host:port` 就拆开。
    func normalized() -> Host {
        var h = self
        h.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        h.username = username.trimmingCharacters(in: .whitespacesAndNewlines)
        var addr = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if let at = addr.lastIndex(of: "@") {
            if h.username.isEmpty {
                h.username = String(addr[..<at]).trimmingCharacters(in: .whitespaces)
            }
            addr = String(addr[addr.index(after: at)...])
        }
        // 只有一个冒号且后面全是数字才当端口(IPv6 字面量有多个冒号,不动)。
        if addr.filter({ $0 == ":" }).count == 1, let colon = addr.firstIndex(of: ":"),
           let p = Int(addr[addr.index(after: colon)...]) {
            h.port = p
            addr = String(addr[..<colon])
        }
        h.address = addr
        return h
    }
}

/// 主机列表存 Application Support/X-SSH/hosts.json;密码只进钥匙串,不落在 JSON 里。
/// 已信任的主机密钥指纹存 known_hosts.json(键是 host:port)。
/// 读写都走 `Durable`:写之前先备份旧文件;读到坏文件另存 .corrupt、改读备份,绝不拿空内容盖掉。
@Observable
final class HostStore {
    private(set) var hosts: [Host] = []
    private var known: [String: String] = [:]

    private let dir: URL

    init(directory: URL? = nil) {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        dir = directory ?? base.appendingPathComponent("X-SSH", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        hosts = Durable.read([Host].self, from: dir.appendingPathComponent("hosts.json")) ?? []
        // 老版本存的主机没有颜色:按现有顺序补上(尽量不重复),存回去。
        if hosts.contains(where: { $0.colorIndex == nil }) {
            var filled: [Host] = []
            for var h in hosts { if h.colorIndex == nil { h.colorIndex = Self.freeColorIndex(among: filled) }; filled.append(h) }
            hosts = filled
            if !persist("hosts.json", filled) { Logger(subsystem: "dev.xssh.ios", category: "hosts").error("couldn't save host colours; will retry next launch") }
        }
        known = Durable.read([String: String].self, from: dir.appendingPathComponent("known_hosts.json")) ?? [:]
        #if DEBUG
        seedFromLaunchArguments()
        #endif
    }

    #if DEBUG
    /// 模拟器里没法顺手敲表单:`-seedHost name:address:port:user:password` 直接塞一台主机,可重复(只在 Debug 构建里有)。
    private func seedFromLaunchArguments() {
        let args = ProcessInfo.processInfo.arguments
        for (i, arg) in args.enumerated() where arg == "-seedHost" && i + 1 < args.count {
            let f = args[i + 1].split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            guard f.count == 5, let port = Int(f[2]) else { continue }
            let host = Host(name: f[0], address: f[1], port: port, username: f[3])
            hosts.removeAll { $0.address == host.address && $0.port == host.port }
            _ = save(host, credentials: Credentials(password: f[4]))
        }
        // `-seedHostKey name:address:port:user:/path/to/private_key`:用文件里的私钥(无口令)建一台密钥登录的主机。
        for (i, arg) in args.enumerated() where arg == "-seedHostKey" && i + 1 < args.count {
            let f = args[i + 1].split(separator: ":", maxSplits: 4, omittingEmptySubsequences: false).map(String.init)
            guard f.count == 5, let port = Int(f[2]), let pem = try? String(contentsOfFile: f[4], encoding: .utf8) else { continue }
            let host = Host(name: f[0], address: f[1], port: port, username: f[3], authKind: .key)
            hosts.removeAll { $0.address == host.address && $0.port == host.port }
            _ = save(host, credentials: Credentials(privateKey: pem))
        }
    }
    #endif

    /// 还没被用过的颜色里编号最小的;全用过了就挑用得最少的。
    static func freeColorIndex(among hosts: [Host]) -> Int {
        var counts = Array(repeating: 0, count: Host.paletteSize)
        for h in hosts { if let i = h.colorIndex, counts.indices.contains(i) { counts[i] += 1 } }
        return counts.indices.min { (counts[$0], $0) < (counts[$1], $1) } ?? 0
    }

    /// 先写钥匙串再写列表:凭据存不进去就整个失败,不留一台「没有凭据」的主机。
    /// 换了登录方式,另一种方式的凭据一并清掉(不在钥匙串里留旧密码 / 旧私钥)。
    @discardableResult
    func save(_ host: Host, credentials: Credentials) -> Bool {
        var host = host.normalized()
        if host.colorIndex == nil { host.colorIndex = Self.freeColorIndex(among: hosts.filter { $0.id != host.id }) }
        let id = host.id.uuidString
        // Snapshot the Keychain entries so a failed hosts.json write can put
        // them back: otherwise the list on disk and the credentials diverge.
        let prevPassword = Keychain.get(id)
        let prevKey = Keychain.get(Self.keyAccount(id))
        let prevPassphrase = Keychain.get(Self.passphraseAccount(id))
        func restoreKeychain() {
            if let v = prevPassword { _ = Keychain.set(v, for: id) } else { Keychain.remove(id) }
            if let v = prevKey { _ = Keychain.set(v, for: Self.keyAccount(id)) } else { Keychain.remove(Self.keyAccount(id)) }
            if let v = prevPassphrase { _ = Keychain.set(v, for: Self.passphraseAccount(id)) } else { Keychain.remove(Self.passphraseAccount(id)) }
        }
        switch host.authKind {
        case .password:
            if credentials.password.isEmpty { Keychain.remove(id) }
            else if !Keychain.set(credentials.password, for: id) { restoreKeychain(); return false }
            Keychain.remove(Self.keyAccount(id)); Keychain.remove(Self.passphraseAccount(id))
        case .key:
            guard !credentials.privateKey.isEmpty, Keychain.set(credentials.privateKey, for: Self.keyAccount(id)) else { restoreKeychain(); return false }
            if credentials.passphrase.isEmpty { Keychain.remove(Self.passphraseAccount(id)) }
            else if !Keychain.set(credentials.passphrase, for: Self.passphraseAccount(id)) { restoreKeychain(); return false }
            Keychain.remove(id)
        }
        var next = hosts
        let old = hosts.first(where: { $0.id == host.id })
        if let i = next.firstIndex(where: { $0.id == host.id }) { next[i] = host } else { next.append(host) }
        guard persist("hosts.json", next) else { restoreKeychain(); return false }
        hosts = next
        // 改了地址 / 端口:旧目标上的信任记录若没有别的主机还在用,一起清掉 —— 否则
        // 之后新加同一 address:port 的主机会静默继承旧指纹。
        if let old, Self.knownKeyName(old) != Self.knownKeyName(host) {
            pruneKnownKeys(removing: old, remaining: next)
        }
        return true
    }

    @discardableResult
    func delete(_ host: Host) -> Bool {
        let next = hosts.filter { $0.id != host.id }
        guard persist("hosts.json", next) else { return false }
        hosts = next
        let id = host.id.uuidString
        Keychain.remove(id); Keychain.remove(Self.keyAccount(id)); Keychain.remove(Self.passphraseAccount(id))
        // 删掉主机后它信任过的主机密钥也一并清掉:否则之后新加同一 address:port 的主机
        // 会直接静默信任旧指纹(重装的服务器只报「密钥变了」,而不是首连确认)。
        pruneKnownKeys(removing: host, remaining: next)
        return true
    }

    /// 清掉 `host` 的 address:port 上的信任记录,前提是没有其他现存主机还指向同一个目标。
    private func pruneKnownKeys(removing host: Host, remaining: [Host]) {
        let name = Self.knownKeyName(host)
        guard known[name] != nil else { return }
        if remaining.contains(where: { Self.knownKeyName($0) == name }) { return }
        var next = known
        next.removeValue(forKey: name)
        if persist("known_hosts.json", next) { known = next }
    }

    func touch(_ host: Host) {
        guard let i = hosts.firstIndex(where: { $0.id == host.id }) else { return }
        var next = hosts
        next[i].lastUsed = Date()
        if persist("hosts.json", next) { hosts = next }
    }

    private static func keyAccount(_ id: String) -> String { "\(id).key" }
    private static func passphraseAccount(_ id: String) -> String { "\(id).keypass" }

    func credentials(for host: Host) -> Credentials {
        let id = host.id.uuidString
        return Credentials(password: Keychain.get(id) ?? "",
                           privateKey: Keychain.get(Self.keyAccount(id)) ?? "",
                           passphrase: Keychain.get(Self.passphraseAccount(id)) ?? "")
    }

    private static func knownKeyName(_ host: Host) -> String { "\(host.address.lowercased()):\(host.port)" }

    func knownKey(_ host: Host) -> String? { known[Self.knownKeyName(host)] }

    @discardableResult
    func trust(_ host: Host, fingerprint: String) -> Bool {
        var next = known
        next[Self.knownKeyName(host)] = fingerprint
        guard persist("known_hosts.json", next) else { return false }
        known = next
        return true
    }

    private func persist<T: Encodable>(_ name: String, _ value: T) -> Bool {
        do { try Durable.write(value, to: dir.appendingPathComponent(name)); return true } catch { return false }
    }
}

private enum Durable {
    static func read<T: Decodable>(_ type: T.Type, from url: URL) -> T? {
        let fm = FileManager.default
        let backup = url.appendingPathExtension("bak")
        for candidate in [url, backup] {
            guard let data = try? Data(contentsOf: candidate) else { continue }
            if let value = try? JSONDecoder().decode(T.self, from: data) { return value }
            // 读不出来:留着给人看,别让下一次保存把它盖了。
            if candidate == url {
                let corrupt = url.appendingPathExtension("corrupt")
                try? fm.removeItem(at: corrupt)
                try? fm.moveItem(at: url, to: corrupt)
            }
        }
        return nil
    }

    static func write<T: Encodable>(_ value: T, to url: URL) throws {
        let data = try JSONEncoder().encode(value)
        // 旧文件能解析才拿来当备份,半截的不能把好备份顶掉。
        if let old = try? Data(contentsOf: url), (try? JSONSerialization.jsonObject(with: old)) != nil {
            try? old.write(to: url.appendingPathExtension("bak"), options: [.atomic, .completeFileProtection])
        }
        try data.write(to: url, options: [.atomic, .completeFileProtection])
    }
}

enum Keychain {
    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "dev.xssh.ios",
         kSecAttrAccount as String: account]
    }

    /// 已有就原地更新,没有才新增 —— 不再「先删后加」,中间失败不会丢旧密码。
    static func set(_ value: String, for account: String) -> Bool {
        let data = Data(value.utf8)
        let status = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecSuccess { return true }
        guard status == errSecItemNotFound else { return false }
        var add = query(account)
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
    }

    static func get(_ account: String) -> String? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func remove(_ account: String) { SecItemDelete(query(account) as CFDictionary) }
}
