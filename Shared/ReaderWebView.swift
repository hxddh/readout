import AppKit
@preconcurrency import WebKit
import ReadoutCore

/// Serves `readout://app/...` from the bundled web renderer and `readout://file/...` images from disk.
/// WebKit calls it on the main thread, and takes a task's answers there.
@MainActor
final class ReadoutSchemeHandler: NSObject, WKURLSchemeHandler {
    let webRoot: URL
    /// Serves `readout://remote/<token>` from natively proxied downloads.
    /// Nil in Quick Look (no remote loading there): those requests 404.
    var remoteProvider: ((String) -> (data: Data, contentType: String)?)?

    init(bundle: Bundle) {
        webRoot = bundle.resourceURL!.appendingPathComponent("Web", isDirectory: true)
    }

    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tif", "tiff", "heic", "avif", "ico"]

    /// Tasks started and not stopped yet: a file read off the main thread is
    /// delivered only to a task still here (WebKit throws on a stopped one).
    private var running: Set<ObjectIdentifier> = []

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return fail(task, 400) }
        let fileURL: URL
        switch url.host {
        case "app":
            let rel = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
            let candidate = webRoot.appendingPathComponent(rel).standardizedFileURL
            // With the slash: not a sibling folder whose name starts with "Web".
            guard candidate.path.hasPrefix(webRoot.standardizedFileURL.path + "/") else { return fail(task, 403) }
            fileURL = candidate
        case "file":
            // Already decoded: a second decoding would read "%41" in a file name as "A".
            let path = url.path
            guard Self.imageExtensions.contains((path as NSString).pathExtension.lowercased()) else { return fail(task, 403) }
            fileURL = URL(fileURLWithPath: path)
        case "remote":
            let token = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
            guard let entry = remoteProvider?(token) else { return fail(task, 404) }
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
                "Content-Type": entry.contentType,
                "Content-Length": String(entry.data.count),
                "Cache-Control": "no-cache",
                "Access-Control-Allow-Origin": "*",
            ])!
            task.didReceive(response)
            task.didReceive(entry.data)
            task.didFinish()
            return
        default:
            return fail(task, 404)
        }
        // The app's own files are small and on the app's disk: served at once.
        // A document's image is read off the main thread (a large image, a
        // slow or network volume), and delivered on it.
        if url.host == "app" { return deliver(Self.regularFileContents(fileURL), from: fileURL, to: task) }
        let id = ObjectIdentifier(task)
        running.insert(id)
        nonisolated(unsafe) let task = task   // answered on the main thread only (below)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let data = Self.regularFileContents(fileURL)
            let handler = self
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let handler, handler.running.remove(id) != nil else { return }
                    handler.deliver(data, from: fileURL, to: task)
                }
            }
        }
    }

    private func deliver(_ data: Data?, from fileURL: URL, to task: WKURLSchemeTask) {
        guard let data, let url = task.request.url else { return fail(task, 404) }
        var headers = [
            "Content-Type": Self.mimeType(fileURL.pathExtension),
            "Content-Length": String(data.count),
            "Cache-Control": "no-cache",
            "Access-Control-Allow-Origin": "*",
        ]
        // The highlighting worker's own policy (a worker takes the one its
        // script is served with, not the page's): its modules from the app's
        // files, nothing else, no network.
        if url.host == "app" && url.path == "/hl-worker.js" { headers["Content-Security-Policy"] = Self.workerPolicy }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { running.remove(ObjectIdentifier(task)) }

    /// The bytes of a regular file, through symlinks; nil for anything else
    /// (a folder, a device, a FIFO a read would wait on forever).
    nonisolated private static func regularFileContents(_ url: URL) -> Data? {
        let real = url.resolvingSymlinksInPath()
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: real.path),
              attributes[.type] as? FileAttributeType == .typeRegular else { return nil }
        return try? Data(contentsOf: real)
    }

    /// The highlighting worker's Content-Security-Policy (web/test/privacy.test.mjs serves the same).
    static let workerPolicy = "default-src 'none'; script-src 'self'"


    private func fail(_ task: WKURLSchemeTask, _ code: Int) {
        NSLog("Readout scheme handler: %d for %@", code, task.request.url?.absoluteString ?? "?")
        if let url = task.request.url, let r = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: nil) {
            task.didReceive(r)
            task.didFinish()
        } else {
            task.didFailWithError(URLError(.fileDoesNotExist))
        }
    }

    static func mimeType(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "ttf": return "font/ttf"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "svg": return "image/svg+xml"
        case "bmp": return "image/bmp"
        case "tif", "tiff": return "image/tiff"
        case "heic": return "image/heic"
        case "avif": return "image/avif"
        case "ico": return "image/x-icon"
        default: return "application/octet-stream"
        }
    }
}

/// Forwards script messages without retaining the receiver (WKUserContentController retains handlers strongly).
@MainActor
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler?) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(c, didReceive: message)
    }
}

/// A WKWebView preloaded with the reader page. `ready` flips once the page reports in.
@MainActor
final class ReaderWebView: WKWebView, WKScriptMessageHandler {
    private(set) var isReady = false
    private var readyCallbacks: [() -> Void] = []
    /// Receives every message other than `ready`.
    var onMessage: (([String: Any]) -> Void)?
    private let forwarder = WeakScriptMessageHandler(nil)
    private let remoteHandler: ReadoutSchemeHandler

    /// Source for `readout://remote/<token>` bytes (the App's proxied-download
    /// cache). Leave nil — as Quick Look does — to disable remote loading.
    var remoteProvider: ((String) -> (data: Data, contentType: String)?)? {
        get { remoteHandler.remoteProvider }
        set { remoteHandler.remoteProvider = newValue }
    }

    static let readerURL = URL(string: "readout://app/reader.html")!

    /// The reader page itself (a fragment aside): the only readout: page a
    /// navigation may load. Anything else would replace the document.
    static func isReaderPage(_ url: URL) -> Bool {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        parts.fragment = nil
        return parts.url == readerURL
    }

    init(bundle: Bundle) {
        let config = WKWebViewConfiguration()
        let schemeHandler = ReadoutSchemeHandler(bundle: bundle)
        remoteHandler = schemeHandler
        config.setURLSchemeHandler(schemeHandler, forURLScheme: ReadoutURL.scheme)
        config.suppressesIncrementalRendering = false
        let prefs = WKWebpagePreferences()
        prefs.allowsContentJavaScript = true
        config.defaultWebpagePreferences = prefs
        config.preferences.isTextInteractionEnabled = true
        // Tab reaches links (to other documents, the web, source files) as it
        // reaches the paths in code spans; WebKit leaves them to ⌥Tab by default.
        config.preferences.tabFocusesLinks = true
        let ucc = WKUserContentController()
        config.userContentController = ucc
        super.init(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: config)
        forwarder.target = self
        ucc.add(forwarder, name: "readout")
        ucc.addUserScript(WKUserScript(source: Self.contextLinkScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ucc.addUserScript(WKUserScript(source: Self.landedScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        allowsMagnification = false
        allowsBackForwardNavigationGestures = false
        underPageBackgroundColor = .textBackgroundColor
        setValue(false, forKey: "drawsBackground")
        load(URLRequest(url: Self.readerURL))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func reloadReader() {
        isReady = false
        pendingCalls = []   // for the page that is gone
        load(URLRequest(url: Self.readerURL))
    }

    /// The link under the pointer when the context menu opened (its resolved
    /// URL), reported by `contextLinkScript` just before WebKit asks for the
    /// menu; nil when none or not known.
    private(set) var contextLink: String?

    /// Reports the link a context menu opens on (an app script, not the
    /// reader page's: WebKit gives the menu no way to ask). The message is
    /// posted while the event is handled, before the menu is built.
    private static let contextLinkScript = """
        document.addEventListener('contextmenu', e => {
          const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
          window.webkit.messageHandlers.readout.postMessage({ type: 'contextLink', href: a ? a.href : '' });
        }, true);
        """

    /// Reports where keyboard focus landed when it moves to an unread change
    /// (N, ⌘], a rail tick: the page focuses the change it went to), with its
    /// place among the unread changes and its kind, so the app can tell
    /// VoiceOver "Unread change 2 of 5: edited". The same changes, in the same
    /// order, as the page's rail (rail.js: unreadElements, kindKey).
    private static let landedScript = """
        document.addEventListener('focusin', e => {
          const el = e.target;
          const marked = '.blk.m-inserted, .blk.m-modified, .blk.m-state, .del-mark';
          if (!(el instanceof Element) || !el.matches(marked) || el.classList.contains('m-read')) return;
          // (Nothing hides a block: no layout question per change, which would
          // lay out every chunk content-visibility skips.)
          const list = [...document.querySelectorAll('.blk.m-inserted:not(.m-read), .blk.m-modified:not(.m-read), .blk.m-state:not(.m-read), .del-mark:not(.m-read)')];
          const i = list.indexOf(el);
          if (i < 0) return;
          const c = el.classList;
          const kind = c.contains('m-modified') ? 'railEdited' : c.contains('m-state') ? 'railTask' : c.contains('del-mark') ? 'railRemoved' : 'railAdded';
          window.webkit.messageHandlers.readout.postMessage({ type: 'landed', index: i + 1, total: list.length, kind });
        }, true);
        """

    /// Removes the items `ReaderChrome.blockedContextMenuItems` names for the
    /// link (navigation, and readout: URLs a copy would hand out), and
    /// separators left leading, trailing or doubled.
    static func filterContextMenu(_ menu: NSMenu, linkURL: String?) {
        let blocked = ReaderChrome.blockedContextMenuItems(linkURL: linkURL)
        for item in menu.items where blocked.contains(item.identifier?.rawValue ?? "") { menu.removeItem(item) }
        var previousSeparator = true
        for item in menu.items {
            if item.isSeparatorItem && previousSeparator { menu.removeItem(item) } else { previousSeparator = item.isSeparatorItem }
        }
        while let last = menu.items.last, last.isSeparatorItem { menu.removeItem(last) }
    }

    /// Adds the app's own items to the page's context menu (Copy as Quote).
    var onContextMenu: ((NSMenu) -> Void)?

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        Self.filterContextMenu(menu, linkURL: contextLink)
        onContextMenu?(menu)
        contextLink = nil
        super.willOpenMenu(menu, with: event)
    }

    func whenReady(_ block: @escaping () -> Void) {
        if isReady { block() } else { readyCallbacks.append(block) }
    }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        if type == "error" {
            NSLog("Readout page error: %@", (body["message"] as? String) ?? "?")
            return
        }
        if type == "contextLink" {
            let href = body["href"] as? String ?? ""
            contextLink = href.isEmpty ? nil : href
            return
        }
        if type == "ready" {
            isReady = true
            let callbacks = readyCallbacks
            readyCallbacks = []
            callbacks.forEach { $0() }
            return
        }
        onMessage?(body)
    }

    /// Calls `window.readout.<function>(<json>)`.
    func call(_ function: String, json: String = "") {
        run("window.readout.\(function)(\(json))")
    }

    func call<T: Encodable>(_ function: String, _ value: T) {
        guard let data = try? JSONEncoder.reader.encode(value), let json = String(data: data, encoding: .utf8) else { return }
        call(function, json: json)
    }

    /// A script, run after every call made before it (including one whose
    /// argument is still being encoded off the main thread).
    func run(_ script: String, completion: (@MainActor @Sendable (Any?, Error?) -> Void)? = nil) {
        if pendingCalls.isEmpty {
            evaluateJavaScript(script, completionHandler: completion)
        } else {
            let call = PendingCall()
            call.script = script
            call.completion = completion
            pendingCalls.append(call)
        }
    }

    /// An async function body (`return await …`), run in the page's world
    /// after every call made before it, as `run` does: never ahead of a
    /// document still being encoded.
    func runAsync(_ body: String, completion: @escaping @MainActor @Sendable (Result<Any, Error>) -> Void) {
        if pendingCalls.isEmpty {
            callAsyncJavaScript(body, in: nil, in: .page, completionHandler: completion)
        } else {
            let call = PendingCall()
            call.script = body
            call.asyncCompletion = completion
            pendingCalls.append(call)
        }
    }

    /// For a large argument (a whole document): encoded on a background
    /// queue, the main thread free meanwhile; calls made after it wait for it.
    func callEncodingOffMain<T: Encodable & Sendable>(_ function: String, _ value: T) {
        let call = PendingCall()
        pendingCalls.append(call)
        Self.encodeQueue.async { [weak self] in
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.withoutEscapingSlashes]
            let json = (try? encoder.encode(value)).flatMap { String(data: $0, encoding: .utf8) }
            let view = self
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    call.script = json.map { "window.readout.\(function)(\($0))" } ?? ""
                    view?.drainCalls()
                }
            }
        }
    }

    @MainActor
    private final class PendingCall {
        /// nil while encoding; "" when there is nothing to run.
        var script: String?
        var completion: (@MainActor @Sendable (Any?, Error?) -> Void)?
        /// Set for `runAsync`: the script is an async function body.
        var asyncCompletion: (@MainActor @Sendable (Result<Any, Error>) -> Void)?
    }
    private var pendingCalls: [PendingCall] = []
    private static let encodeQueue = DispatchQueue(label: "Readout.encode", qos: .userInitiated)

    private func drainCalls() {
        while let first = pendingCalls.first, let script = first.script {
            pendingCalls.removeFirst()
            if let done = first.asyncCompletion {
                callAsyncJavaScript(script, in: nil, in: .page, completionHandler: done)
            } else if !script.isEmpty {
                evaluateJavaScript(script, completionHandler: first.completion)
            }
        }
    }

    func setAppearance(dark: Bool? = nil, accent: NSColor? = nil, fontSize: Double? = nil,
                       strings: [String: String]? = nil, codeWrap: Bool? = nil,
                       mode: String? = nil, textWidth: String? = nil) {
        var o: [String: Any] = [:]
        if let dark { o["dark"] = dark }
        if let accent { o["accent"] = accent.hexString }
        if let fontSize { o["fontSize"] = fontSize }
        if let strings { o["strings"] = strings }
        if let codeWrap { o["codeWrap"] = codeWrap }
        if let mode { o["mode"] = mode }
        if let textWidth { o["textWidth"] = textWidth }
        guard let data = try? JSONSerialization.data(withJSONObject: o), let json = String(data: data, encoding: .utf8) else { return }
        call("setAppearance", json: json)
    }
}

extension JSONEncoder {
    static let reader: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.withoutEscapingSlashes]
        return e
    }()
}

extension NSColor {
    var hexString: String {
        guard let c = usingColorSpace(.sRGB) else { return "#0a84ff" }
        return String(format: "#%02x%02x%02x", Int(round(c.redComponent * 255)), Int(round(c.greenComponent * 255)), Int(round(c.blueComponent * 255)))
    }
}

enum ReaderStrings {
    static var all: [String: String] {
        [
            "copy": NSLocalizedString("Copy", comment: "Code block copy button"),
            "copied": NSLocalizedString("Copied", comment: "Code block copy confirmation"),
            "loadImage": NSLocalizedString("Load image from %@", comment: "Remote image placeholder; %@ is the host"),
            "loadAllImages": NSLocalizedString("Load all images from %@", comment: "Remote image placeholder once one image of the host was loaded; %@ is the host"),
            "rewritten": NSLocalizedString("Rewritten since you last read", comment: "Notice when most of the document changed"),
            "diagramError": NSLocalizedString("Diagram could not be drawn", comment: "Mermaid error prefix"),
            "empty": NSLocalizedString("This file is empty.", comment: "Empty document"),
            "deletedOne": NSLocalizedString("1 block removed", comment: "Deletion marker tooltip"),
            "deletedMany": NSLocalizedString("%d blocks removed", comment: "Deletion marker tooltip; %d is a number"),
            "remoteError": NSLocalizedString("Could not load image: %@", comment: "Remote image download failure; %@ is the reason"),
            "imageMissing": NSLocalizedString("Image not found: %@", comment: "In place of an image whose file does not exist; %@ is the file's name"),
            "railChange": NSLocalizedString("Unread change %d of %d: %@", comment: "Change-rail tick label; %d is position, %d is total, %@ is the kind"),
            "railAdded": NSLocalizedString("added", comment: "Change kind in rail label"),
            "railEdited": NSLocalizedString("edited", comment: "Change kind in rail label"),
            "railRemoved": NSLocalizedString("removed", comment: "Change kind in rail label"),
            "railTask": NSLocalizedString("task", comment: "Change kind in rail label: a task was checked or unchecked"),
            "railLabel": NSLocalizedString("Unread changes", comment: "Accessibility label of the change rail beside the page"),
            "wrap": NSLocalizedString("Wrap", comment: "Code block button: wrap long lines"),
            "wrapTitle": NSLocalizedString("Wrap long lines in code blocks", comment: "Code block wrap button tooltip"),
            "unfold": NSLocalizedString("Show %d more lines", comment: "Button under a long code block's first 3,000 lines; %d is how many lines it has after them"),
            "changesSince": NSLocalizedString("Changes since you last read", comment: "Label of the word-level comparison under an edited block"),
            "noEarlierText": NSLocalizedString("The earlier text was not kept, so there is nothing to compare with.", comment: "Comparison under an edited block when the old text is unknown"),
        ]
    }
}
