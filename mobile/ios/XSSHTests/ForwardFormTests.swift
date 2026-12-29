import XCTest
@testable import XSSH

final class ForwardFormTests: XCTestCase {
    func testPortAcceptsOnlyPlainDigitsInRange() {
        XCTAssertEqual(ForwardForm.parsePort("8080"), 8080)
        XCTAssertEqual(ForwardForm.parsePort(" 22 "), 22)
        XCTAssertEqual(ForwardForm.parsePort("65535"), 65535)
        for bad in ["", " ", "0", "65536", "-1", "+80", "80a", "8 0", "٨٠", "1.5", "99999999999"] {
            XCTAssertNil(ForwardForm.parsePort(bad), "应拒绝 \(bad)")
        }
    }

    func testBlankHostMeansLoopbackAndWhitespaceInsideIsRejected() {
        XCTAssertEqual(ForwardForm.normalizedHost(""), "127.0.0.1")
        XCTAssertEqual(ForwardForm.normalizedHost(" db.internal "), "db.internal")
        XCTAssertNil(ForwardForm.normalizedHost("a b"))
        XCTAssertNil(ForwardForm.normalizedHost("a\u{0}b"))
    }

    func testLocalForwardNeedsAllThreeFields() throws {
        let ok = try ForwardForm.makeSpec(mode: .local, localPort: "8080", remoteHost: "10.0.0.5", remotePort: "80").get()
        XCTAssertEqual(ok.localPort, 8080)
        XCTAssertEqual(ok.remoteHost, "10.0.0.5")
        XCTAssertEqual(ok.remotePort, 80)
        XCTAssertEqual(ForwardForm.makeSpec(mode: .local, localPort: "x", remoteHost: "h", remotePort: "80"), .failure(.localPort))
        XCTAssertEqual(ForwardForm.makeSpec(mode: .local, localPort: "80", remoteHost: "a b", remotePort: "80"), .failure(.remoteHost))
        XCTAssertEqual(ForwardForm.makeSpec(mode: .remote, localPort: "80", remoteHost: "h", remotePort: ""), .failure(.remotePort))
    }

    func testDynamicForwardIgnoresTheRemoteFields() throws {
        let spec = try ForwardForm.makeSpec(mode: .dynamic, localPort: "1080", remoteHost: "junk here", remotePort: "zzz").get()
        XCTAssertEqual(spec.localPort, 1080)
        XCTAssertEqual(spec.remoteHost, "")
        XCTAssertEqual(spec.remotePort, 0)
        XCTAssertEqual(ForwardForm.makeSpec(mode: .dynamic, localPort: "0", remoteHost: "", remotePort: ""), .failure(.localPort))
    }

    func testSummaryMatchesTheDesktopNotation() {
        func info(_ m: ForwardMode) -> ForwardInfo { ForwardInfo(id: 1, mode: m, localPort: 8080, remoteHost: "h", remotePort: 80) }
        XCTAssertEqual(ForwardForm.summary(info(.local)), "-L 8080 → h:80")
        XCTAssertEqual(ForwardForm.summary(info(.remote)), "-R 8080 → h:80")
        XCTAssertEqual(ForwardForm.summary(info(.dynamic)), "-D 8080")
    }

    func testCoreErrorTextsAreClassified() {
        XCTAssertEqual(ForwardForm.classify(message: "forward: bad port"), .badPort)
        XCTAssertEqual(ForwardForm.classify(message: "forward: port in use: 8080"), .portInUse(8080))
        XCTAssertEqual(ForwardForm.classify(message: "forward: already forwarding: 22"), .already(22))
        XCTAssertEqual(ForwardForm.classify(message: "forward: denied: tcpip-forward failed"), .denied)
        XCTAssertEqual(ForwardForm.classify(message: "forward: timed out"), .timeout)
        XCTAssertEqual(ForwardForm.classify(message: "forward: not found: 7"), .notFound)
        XCTAssertEqual(ForwardForm.classify(message: "connection reset"), .other)
        // 带上层前缀也认(错误文本可能被包一层)。
        XCTAssertEqual(ForwardForm.classify(message: "ssh: forward: port in use: 1080"), .portInUse(1080))
        XCTAssertEqual(ForwardForm.classify(ForwardUnavailable()), .unavailable)
    }
}
