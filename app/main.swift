// Quest Completer — native shell for the dqc-mac engine.
// Owns a window + status item, runs the Node engine out of Contents/Resources,
// and shows its local page in a WKWebView.

import Cocoa
import WebKit

private let appHome = URL(fileURLWithPath: NSHomeDirectory())
    .appendingPathComponent("Library/Application Support/Quest Completer", isDirectory: true)

enum Shell {
    @discardableResult
    static func run(_ path: String, _ args: [String]) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return -1 }
        p.waitUntilExit()
        return p.terminationStatus
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var server: Process?
    private var statusItem: NSStatusItem!
    private var portTimer: Timer?
    private var port: Int?
    private var gameDir: String { appHome.appendingPathComponent("games").path }

    private var resources: URL { Bundle.main.resourceURL!.appendingPathComponent("dqc") }
    private var portFile: URL { appHome.appendingPathComponent("build/ui.port") }

    // ---------------------------------------------------------------- lifecycle

    func applicationDidFinishLaunching(_ note: Notification) {
        try? FileManager.default.createDirectory(at: appHome, withIntermediateDirectories: true)
        buildMenu()
        buildStatusItem()
        buildWindow()
        startServer()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ note: Notification) {
        portTimer?.invalidate()
        server?.terminate()
        Shell.run("/usr/bin/pkill", ["-f", gameDir])
        try? FileManager.default.removeItem(at: portFile)
    }

    // ---------------------------------------------------------------- menus

    private func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Quest Completer", action: #selector(about), keyEquivalent: "")
        appMenu.addItem(withTitle: "Setup & Diagnostics…", action: #selector(openSetup), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Quest Completer", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Quest Completer", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        // Without an Edit menu, ⌘C/⌘V/⌘A do nothing in the web view.
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        NSApp.mainMenu = main
    }

    private func buildStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let icon = NSImage(contentsOf: resources.appendingPathComponent("status.png")) {
            icon.size = NSSize(width: 18, height: 18)
            icon.isTemplate = true
            statusItem.button?.image = icon
        } else {
            statusItem.button?.image = NSImage(systemSymbolName: "gamecontroller.fill", accessibilityDescription: "Quest Completer")
        }
        statusItem.button?.target = self
        statusItem.button?.action = #selector(toggleWindow)

        let menu = NSMenu()
        menu.addItem(withTitle: "Show Quest Completer", action: #selector(showWindow), keyEquivalent: "")
        menu.addItem(withTitle: "Setup & Diagnostics…", action: #selector(openSetup), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Stop all games", action: #selector(stopGame), keyEquivalent: "")
        menu.addItem(withTitle: "Restart engine", action: #selector(restartEngine), keyEquivalent: "")
        menu.addItem(withTitle: "Open Data Folder", action: #selector(openDataFolder), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.items.forEach { $0.target = $0.action == #selector(NSApplication.terminate(_:)) ? NSApp : self }
        statusItem.menu = menu
        statusItem.button?.action = nil
        statusItem.button?.target = nil
    }

    @objc private func about() {
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: "Quest Completer",
            .credits: NSAttributedString(string: "Play-a-game quests, without the game."),
        ])
    }

    @objc private func toggleWindow() {
        if window.isVisible { window.orderOut(nil) } else { showWindow() }
    }

    @objc private func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showWindow() }
        return true
    }

    @objc private func openSetup() {
        showWindow()
        webView?.evaluateJavaScript("window.openSetup && openSetup()", completionHandler: nil)
    }

    @objc private func openDataFolder() {
        try? FileManager.default.createDirectory(at: appHome, withIntermediateDirectories: true)
        NSWorkspace.shared.open(appHome)
    }

    @objc private func stopGame() {
        Shell.run("/usr/bin/pkill", ["-f", gameDir])
        webView.evaluateJavaScript("tick && tick()", completionHandler: nil)
    }

    @objc private func restartEngine() {
        portTimer?.invalidate()
        server?.terminate()
        server = nil
        port = nil
        startServer()
    }

    // ---------------------------------------------------------------- window

    private func buildWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 820, height: 660),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Quest Completer"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.isRestorable = false
        window.backgroundColor = NSColor(srgbRed: 0.055, green: 0.059, blue: 0.075, alpha: 1)
        window.minSize = NSSize(width: 560, height: 460)
        window.delegate = self
        window.center()

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: window.contentView!.bounds, configuration: config)
        webView.setValue(false, forKey: "drawsBackground")
        webView.autoresizingMask = [.width, .height]
        window.contentView?.addSubview(webView)
        window.makeKeyAndOrderFront(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    // ---------------------------------------------------------------- engine

    private var bundledNode: String? {
        let p = resources.appendingPathComponent("node").path
        return FileManager.default.isExecutableFile(atPath: p) ? p : nil
    }

    private func nodePath() -> String? {
        if let bundled = bundledNode { return bundled }
        if let override = ProcessInfo.processInfo.environment["DQC_NODE"],
           FileManager.default.isExecutableFile(atPath: override) { return override }
        let candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
            "/opt/homebrew/opt/node/bin/node",
            "/usr/local/opt/node/bin/node",
        ]
        return candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    private func startServer() {
        guard let node = nodePath() else {
            showError("Runtime not found",
                      "The bundled runtime is missing from the app and no Node.js install was found. Reinstall the app, or install Node.js from <code>nodejs.org</code> and choose Restart engine from the menu bar.")
            return
        }
        try? FileManager.default.removeItem(at: portFile)

        // One engine only: clear any engine left behind by a crashed instance.
        Shell.run("/usr/bin/pkill", ["-f", resources.appendingPathComponent("ui.mjs").path])

        let log = appHome.appendingPathComponent("engine.log")
        if !FileManager.default.fileExists(atPath: log.path) {
            FileManager.default.createFile(atPath: log.path, contents: nil)
        }
        let handle = try? FileHandle(forWritingTo: log)
        handle?.seekToEndOfFile()

        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [resources.appendingPathComponent("ui.mjs").path]
        var env = ProcessInfo.processInfo.environment
        env["DQC_HOME"] = appHome.path
        if node == bundledNode { env["DQC_BUNDLED_NODE"] = "1" }
        env["PATH"] = (node as NSString).deletingLastPathComponent + ":/usr/bin:/bin:/usr/sbin:/sbin"
        p.environment = env
        p.standardOutput = handle ?? FileHandle.nullDevice
        p.standardError = handle ?? FileHandle.nullDevice
        p.terminationHandler = { [weak self] proc in
            guard proc.terminationStatus != 0 else { return }
            DispatchQueue.main.async {
                self?.showError("Engine stopped",
                                "The local engine exited with code \(proc.terminationStatus).<br>Log: <code>~/Library/Application Support/Quest Completer/engine.log</code>")
            }
        }

        do { try p.run() } catch {
            showError("Could not start engine", error.localizedDescription)
            return
        }
        server = p
        waitForPort()
    }

    private func waitForPort(attempt: Int = 0) {
        if let text = try? String(contentsOf: portFile, encoding: .utf8),
           let value = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)), value > 0 {
            port = value
            loadEnginePage(value)
            return
        }
        if attempt > 150 {
            showError("Engine did not start", "No local port appeared within 15 seconds.<br>Log: <code>~/Library/Application Support/Quest Completer/engine.log</code>")
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
            self?.waitForPort(attempt: attempt + 1)
        }
    }

    private func loadEnginePage(_ port: Int) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
        webView.load(URLRequest(url: url))
    }

    // ---------------------------------------------------------------- errors

    private func showError(_ title: String, _ html: String) {
        let page = """
        <html><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;
        background:#0e0f13;color:#e9ebf1;font:13px/1.6 -apple-system,BlinkMacSystemFont,system-ui;
        -webkit-font-smoothing:antialiased"><div style="max-width:460px;padding:28px">
        <h1 style="font-size:15px;margin:0 0 10px">\(title)</h1>
        <p style="color:#8b93a7;margin:0 0 16px">\(html)</p>
        <p style="color:#6b7385;font-size:12px;margin:0">Fix the problem, then choose <b style="color:#8b93a7">Restart engine</b> from the menu bar.</p>
        </div></body></html>
        """
        webView.loadHTMLString(page, baseURL: nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
