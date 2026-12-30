import SwiftUI

/// 端口转发面板:列出这条连接上开着的转发、拆掉一条,或新开一条(本机 / 远程 / SOCKS)。
/// 逻辑(校验、错误分类)在 `ForwardForm`,开 / 拆在 `TerminalModel`(Rust 调用在 `Backend` 的串行队列上)。
struct ForwardsSheet: View {
    let model: TerminalModel
    var elevated = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var sizeClass

    @State private var mode: ForwardMode = .local
    @State private var listenPort = ""
    @State private var targetHost = ""
    @State private var targetPort = ""
    @State private var inputError: ForwardForm.InputError?
    @FocusState private var focused: Field?

    private enum Field { case listen, host, port }

    private var card: Color { elevated ? .appSheetCard : .appCard }
    private var page: Color { elevated ? .appSheet : .appBackground }

    var body: some View {
        NavigationStack {
            List {
                activeSection
                newSection
            }
            .scrollContentBackground(.hidden)
            .background(page)
            // 和主机编辑页同一套终端风格:等宽字体,小节标题前面一个绿色的 `# `。
            .font(.system(.body, design: .monospaced))
            // 上下拖表单就收键盘;端口框用带回车键的数字键盘(见主机编辑页的说明),回车跳到下一格 / 收键盘。
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Port Forwarding")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                // 同主机编辑页:紧凑宽度(外屏竖条 / 直板机)按钮放底部工具栏,竖条最上面一格紧挨状态区,不放那儿。
                if sizeClass == .compact {
                    ToolbarSpacer(.flexible, placement: .bottomBar)
                    ToolbarItem(placement: .bottomBar) {
                        Button("Done", systemImage: "checkmark") { dismiss() }
                    }
                } else {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done", systemImage: "checkmark") { dismiss() }
                    }
                }
            }
        }
        .environment(\.colorScheme, .dark)
        // 一律开到大尺寸:表单有五六行加说明,半高时「添加」和说明都被裁在屏幕外;
        // 而且窄屏上弹层和终端都是黑底,半高时分不出哪里是弹层。
        .presentationDetents([.large])
        .onAppear {
            // 上一次的失败提示不该留在重新打开的面板上(迟到回调 / 关面板前没清掉)。
            model.clearForwardError()
            model.refreshForwards()
        }
        .onDisappear { model.clearForwardError() }
    }

    // MARK: 已开的转发

    private var activeSection: some View {
        Section {
            if model.forwards.isEmpty {
                Text("No forwards yet.").foregroundStyle(.secondary).listRowBackground(card)
            }
            ForEach(model.forwards, id: \.id) { f in
                HStack {
                    // 目标主机名可能很长:一行放不下就先缩小、再从中间省略,别把「停止」挤走或折成两行。
                    Text(verbatim: ForwardForm.summary(f)).font(.system(.body, design: .monospaced))
                        .lineLimit(1).minimumScaleFactor(0.75).truncationMode(.middle)
                    Spacer(minLength: 8)
                    Button("Stop", role: .destructive) { model.removeForward(id: f.id) }
                        .buttonStyle(.borderless)
                        .disabled(model.forwardBusy)
                }
                .listRowBackground(card)
                .swipeActions {
                    Button("Stop", role: .destructive) { model.removeForward(id: f.id) }
                        .disabled(model.forwardBusy)
                }
            }
        } header: {
            Text(verbatim: "# ").foregroundStyle(Color.green) + Text("Active")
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
            .onChange(of: mode) { _, _ in clearErrors() }
            // 改了任何一格,上一次的错误提示就过时了(「2222 端口已被占用」还挂着,而框里已经是别的端口)。
            .onChange(of: listenPort) { _, _ in clearErrors() }
            .onChange(of: targetHost) { _, _ in clearErrors() }
            .onChange(of: targetPort) { _, _ in clearErrors() }

            field(listenLabel, text: $listenPort, example: mode == .dynamic ? "1080" : "8080", id: .listen)
                .keyboardType(.numbersAndPunctuation)
                .submitLabel(mode == .dynamic ? .done : .next)
                .onSubmit { if mode == .dynamic { submit() } else { focused = .host } }
            if mode != .dynamic {
                field(mode == .local ? "Destination host (on the server)" : "Destination host (on this device)",
                      text: $targetHost, example: "127.0.0.1", id: .host)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.next)
                    .onSubmit { focused = .port }
                field("Destination port", text: $targetPort, example: "80", id: .port)
                    .keyboardType(.numbersAndPunctuation)
                    .submitLabel(.done)
                    .onSubmit(submit)
            }
            Button("Add", action: submit)
                .disabled(model.forwardBusy)
                .listRowBackground(card)
        } header: {
            Text(verbatim: "# ").foregroundStyle(Color.green) + Text("New forward")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text(modeHint)
                if let message = errorMessage {
                    Text(message).foregroundStyle(.red)
                }
            }
            // 表单整体设了正文大小的等宽字体,说明文字要自己收回到脚注大小。
            .font(.system(.footnote, design: .monospaced))
        }
    }

    /// 一格输入:标题常驻在上面一行小字,下面是输入框(占位文字只是个例子)。
    /// 标题不能只当占位文字:三格里两格是纯数字,填上以后就分不清哪格是哪个端口了。
    private func field(_ label: LocalizedStringKey, text: Binding<String>, example: String, id: Field) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            TextField(text: text, prompt: Text(verbatim: example)) { Text(label) }
                .focused($focused, equals: id)
        }
        .listRowBackground(card)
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

    private func clearErrors() {
        inputError = nil
        model.clearForwardError()
    }

    private func submit() {
        // 键盘上的「完成 / 下一步」不经过禁用状态的 Add 按钮:忙的时候直接忽略,
        // 否则清掉错误提示、看起来提交了,实际被 model 的忙守卫丢掉。
        guard !model.forwardBusy else { return }
        switch ForwardForm.makeSpec(mode: mode, localPort: listenPort, remoteHost: targetHost, remotePort: targetPort) {
        case .failure(let error):
            inputError = error
        case .success(let spec):
            inputError = nil
            focused = nil
            // 开成了才清空:失败(端口被占 / 服务器拒绝)时留着填的内容,改一个数就能再试。
            // 只清提交时那一组值:远程转发可能要等几秒,等待期间用户已经在填下一条了,
            // 迟到的成功回调不能把新输入抹掉。
            let sentListen = listenPort
            let sentTarget = targetPort
            model.addForward(spec) {
                if listenPort == sentListen { listenPort = "" }
                if targetPort == sentTarget { targetPort = "" }
            }
        }
    }
}
