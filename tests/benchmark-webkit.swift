// Headless, nonpersistent, loopback-only runner for scripts/benchmark.mjs.
import AppKit
import WebKit

guard CommandLine.arguments.count == 2, let url = URL(string: CommandLine.arguments[1]),
      url.scheme == "http", url.host == "127.0.0.1", url.port != nil else { exit(2) }
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 900), configuration: config)
let window = NSWindow(contentRect: view.frame, styleMask: [], backing: .buffered, defer: false)
window.contentView = view
view.load(URLRequest(url: url))
app.run()
