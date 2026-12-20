import Foundation
#if canImport(Security)
import Security
#endif

/// Where the device token lives. The Keychain in the apps, memory in tests.
public protocol SecretStore: Sendable {
    func read(_ account: String) -> String?
    func write(_ value: String, account: String) throws
    func delete(_ account: String)
}

public final class MemorySecretStore: SecretStore, @unchecked Sendable {
    private var values: [String: String] = [:]
    private let lock = NSLock()

    public init() {}

    public func read(_ account: String) -> String? {
        lock.withLock { values[account] }
    }

    public func write(_ value: String, account: String) throws {
        lock.withLock { values[account] = value }
    }

    public func delete(_ account: String) {
        _ = lock.withLock { values.removeValue(forKey: account) }
    }
}

#if canImport(Security)
public struct KeychainError: Error, Equatable {
    public let status: OSStatus
}

/// Generic-password items in the Keychain. Readable after the first unlock, so background
/// uploads and intents on a locked device work; never synced or backed up to another device.
public struct KeychainSecretStore: SecretStore {
    public let service: String
    /// A shared Keychain access group, or nil for the app's own.
    public let accessGroup: String?

    public init(service: String = "springbud", accessGroup: String? = nil) {
        self.service = service
        self.accessGroup = accessGroup
    }

    private func query(_ account: String) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let accessGroup { q[kSecAttrAccessGroup as String] = accessGroup }
        return q
    }

    public func read(_ account: String) -> String? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    public func write(_ value: String, account: String) throws {
        let data = Data(value.utf8)
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query(account) as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = query(account)
            add.merge(update) { _, new in new }
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func delete(_ account: String) {
        SecItemDelete(query(account) as CFDictionary)
    }
}
#endif

/// The pairing: which server, and this device's token on it.
public struct PairedServer: Sendable, Equatable {
    public var serverURL: URL
    public var deviceID: String?
    public var deviceName: String?
    public var isAdmin: Bool

    public init(serverURL: URL, deviceID: String? = nil, deviceName: String? = nil, isAdmin: Bool = false) {
        self.serverURL = serverURL
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.isAdmin = isAdmin
    }
}

/// Reads and writes the pairing. The server URL and device id are not secret and live in
/// `UserDefaults` (the app group, so widgets can see whether the app is paired); the token is
/// only ever in the `SecretStore`.
public struct CredentialStore: Sendable {
    public static let tokenAccount = "device-token"
    private static let urlKey = "springbud.serverURL"
    private static let deviceKey = "springbud.deviceID"
    private static let nameKey = "springbud.deviceName"
    private static let adminKey = "springbud.isAdmin"

    public let secrets: any SecretStore
    private let defaultsSuite: String?

    public init(secrets: any SecretStore, defaultsSuite: String? = nil) {
        self.secrets = secrets
        self.defaultsSuite = defaultsSuite
    }

    private var defaults: UserDefaults {
        defaultsSuite.flatMap { UserDefaults(suiteName: $0) } ?? .standard
    }

    public var token: String? { secrets.read(Self.tokenAccount) }

    public var serverURL: URL? {
        defaults.string(forKey: Self.urlKey).flatMap(URL.init(string:))
    }

    public var state: PairedServer? {
        guard let serverURL, token != nil else { return nil }
        return PairedServer(
            serverURL: serverURL,
            deviceID: defaults.string(forKey: Self.deviceKey),
            deviceName: defaults.string(forKey: Self.nameKey),
            isAdmin: defaults.bool(forKey: Self.adminKey)
        )
    }

    public func save(serverURL: URL, token: String, deviceID: String?, deviceName: String?, isAdmin: Bool) throws {
        try secrets.write(token, account: Self.tokenAccount)
        let d = defaults
        d.set(serverURL.absoluteString, forKey: Self.urlKey)
        d.set(deviceID, forKey: Self.deviceKey)
        d.set(deviceName, forKey: Self.nameKey)
        d.set(isAdmin, forKey: Self.adminKey)
    }

    public func setAdmin(_ isAdmin: Bool) {
        defaults.set(isAdmin, forKey: Self.adminKey)
    }

    public func clear() {
        secrets.delete(Self.tokenAccount)
        let d = defaults
        for key in [Self.urlKey, Self.deviceKey, Self.nameKey, Self.adminKey] { d.removeObject(forKey: key) }
    }

    /// An API client for the saved pairing, or nil when not paired.
    public func client(transport: any HTTPTransport = URLSessionTransport(), userAgent: String = "Springbud") -> APIClient? {
        guard let serverURL, let token else { return nil }
        return APIClient(baseURL: serverURL, token: token, transport: transport, userAgent: userAgent)
    }
}
