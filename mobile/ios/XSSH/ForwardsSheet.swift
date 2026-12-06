import SwiftUI

/// 端口转发面板:列出这条连接上开着的转发、拆掉一条,或新开一条(本机 / 远程 / SOCKS)。
/// 逻辑(校验、错误分类)在 `ForwardForm`,开 / 拆在 `TerminalModel`(Rust 调用在 `Backend` 的串行队列上)。
struct ForwardsSheet: View {
    let model: TerminalModel
    var elevated = false
    @Environment(\.dismiss) private var dismiss

    @State private var mode: ForwardMode = .local
    @State private var listenPort = ""
    @State private var targetHost = ""
    @State private var targetPort = ""
    @State private var inputError: ForwardForm.InputError?
    @FocusState private var focused: Field?

    private enum Field { case listen, host, port }

    private var card: Color { elevated ? .appSheetCard : .appCard }

    var body: some View {
        NavigationStack {
            List {
                activeSection
                newSection
            }
            .scrollContentBackground(.hidden)
            // 数字键盘没有「完成 / 回车」键,还会盖住下面的「添加」:往下划表单收键盘,键盘上方也放一颗「完成」。
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Port Forwarding")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { focused = nil }
                }
            }
        }
        .environment(\.colorScheme, .dark)
        // 内屏(宽)直接开到大尺寸:表单有五六行,半高放不下;窄屏保留半高,可上拉。
        .presentationDetents(elevated ? [.large] : [.medium, .large])
        .onAppear { model.refreshForwards() }
        .onDisappear { model.clearForwardError() }
    }

    // MARK: 已开的转发

    private var activeSection: some View {
        Section("Active") {
            if model.forwards.isEmpty {
                Text("No forwards yet.").foregroundStyle(.secondary).listRowBackground(card)
            }
            ForEach(model.forwards, id: \.id) { f in
                HStack {
                    Text(verbatim: ForwardForm.summary(f)).font(.system(.body, design: .monospaced))
                    Spacer(minLength: 8)
                    Button("Stop", role: .destructive) { model.removeForward(id: f.id) }
                        .buttonStyle(.borderless)
                        .disabled(model.forwardBusy)
                }
                .listRowBackground(card)
                .swipeActions {
                    Button("Stop", role: .destructive) { model.removeForward(id: f.id) }
                }
            }
        }
    }

    // MARK: 新建

    private var newSection: some View {
        Section {
            Picker("Type", selection: $mode) {
                Text("Local").tag(ForwardMode.local)
                Text("Remote").tag(ForwardMode.remote)
                Text("SOCKS").tag(ForwardMode.dynamic)
            }
            .pickerStyle(.segmented)
            .listRowBackground(card)
            .onChange(of: mode) { _, _ in inputError = nil }

            TextField(listenLabel, text: $listenPort)
                .keyboardType(.numberPad).focused($focused, equals: .listen)
                .listRowBackground(card)
            if mode != .dynamic {
                TextField(mode == .local ? "Destination host (on the server)" : "Destination host (on this device)",
                          text: $targetHost, prompt: Text(verbatim: "127.0.0.1"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .focused($focused, equals: .host)
                    .listRowBackground(card)
                TextField("Destination port", text: $targetPort)
                    .keyboardType(.numberPad).focused($focused, equals: .port)
                    .listRowBackground(card)
            }
            Button("Add", action: submit)
                .disabled(model.forwardBusy)
                .listRowBackground(card)
        } header: {
            Text("New forward")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text(modeHint)
                if let message = errorMessage {
                    Text(message).foregroundStyle(.red)
                }
            }
        }
    }

    private var listenLabel: LocalizedStringKey {
        switch mode {
        case .local: "Port on this device"
        case .remote: "Port on the server"
        case .dynamic: "SOCKS port on this device"
        }
    }

    private var modeHint: LocalizedStringKey {
        switch mode {
        case .local: "Connections to the port on this device are carried through the server to the destination."
        case .remote: "Connections to the port on the server are carried back to the destination on this device."
        case .dynamic: "Apps on this device can use the port as a SOCKS5 proxy that goes out through the server."
        }
    }

    /// 输入校验失败的文案优先,其次是核心返回的错误。
    private var errorMessage: String? {
        switch inputError {
        case .localPort?, .remotePort?: String(localized: "Ports must be between 1 and 65535.")
        case .remoteHost?: String(localized: "The destination host can't contain spaces.")
        case nil: model.forwardError
        }
    }

    private func submit() {
        switch ForwardForm.makeSpec(mode: mode, localPort: listenPort, remoteHost: targetHost, remotePort: targetPort) {
        case .failure(let error):
            inputError = error
        case .success(let spec):
            inputError = nil
            focused = nil
            model.addForward(spec)
            listenPort = ""
            targetPort = ""
        }
    }
}
