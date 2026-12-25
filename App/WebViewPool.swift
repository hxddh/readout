import AppKit
import WebKit
import ReadoutCore
import os

/// Keeps the next window ready: its page loaded and initialised in the
/// background, then, in a quiet moment, the window itself around it (toolbar,
/// outline, title bar: a tenth of a second and more of the main thread, which
/// an open would otherwise spend before its document shows).
@MainActor
final class WebViewPool: NSObject, WKNavigationDelegate {
    static let shared = WebViewPool()
    private var spare: ReaderWebView?
    /// The window made around the spare page, which is then its own (`spare` is nil).
    private var window: ReaderWindowController?
    /// The smoke test: whether the spare page runs in a process of its own.
    var spareForSmokeTest: ReaderWebView? { spare ?? window?.webView }
    /// The smoke test: an open with nothing ready.
    func emptyForSmokeTest() {
        spare = nil
        window = nil
    }

    func prewarm() {
        guard spare == nil, window == nil else { return }
        let w = ReaderWebView(bundle: .main)
        w.navigationDelegate = self
        // Only a page still waiting as the spare warms up: one taken before
        // its ready (the first window at launch) shows a document and loads
        // what that document needs, not every preloaded grammar.
        w.whenReady { [weak self, weak w] in
            guard let self, let w, self.spare === w else { return }
            w.call("warm")
            self.buildWindow(around: w, after: 0.5)
        }
        spare = w
        SmokeTest.noteLaunchPhase("spare_created")
    }

    /// The window is made once the reader's hands are still: made while they
    /// scroll the document just opened, it would hold their events up.
    private static let stillFor: TimeInterval = 0.7
    private func buildWindow(around page: ReaderWebView, after delay: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self, weak page] in
            guard let self, let page, self.spare === page else { return }
            // (Any input event: kCGAnyInputEventType.)
            let still = CGEventType(rawValue: ~0).map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) } ?? .infinity
            guard !NSApp.isActive || still > Self.stillFor else { return self.buildWindow(around: page, after: Self.stillFor) }
            self.spare = nil
            let made = ReaderWindowController(sparePage: page)
            page.navigationDelegate = self   // until it has a document
            self.window = made
            // Painted once, unseen: what a page's first paint sets up (its link to
            // WebKit's GPU process, its fonts there) is not left to the open.
            page.takeSnapshot(with: nil) { _, _ in }
        }
    }

    /// The window made ahead, if there is one: its caller gives it a document.
    func takeWindow() -> ReaderWindowController? {
        guard let made = window else { return nil }
        window = nil
        planNext(after: made.webView)
        return made
    }

    /// The idle spare's web content process died (memory pressure, a crash):
    /// drop it, or the next window would open on a blank page. A new one is
    /// made shortly.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === spare || webView === window?.webView else { return }
        spare = nil
        window = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in self?.prewarm() }
    }

    /// When the next spare page is made: not while the page just taken is
    /// still loading (at launch, WebKit's first process start), but once a
    /// page has painted its first document, or a few seconds after the page
    /// taken is ready when none paints.
    private var plan = SparePagePlan()

    func take() -> ReaderWebView {
        let w = spare ?? ReaderWebView(bundle: .main)
        w.navigationDelegate = nil   // the window controller sets its own
        spare = nil
        planNext(after: w)
        return w
    }

    private func planNext(after w: ReaderWebView) {
        let token = plan.taken()
        // The fallback counts from the page's ready, so the next spare never
        // competes with its load.
        w.whenReady { [weak self] in
            DispatchQueue.main.asyncAfter(deadline: .now() + SparePagePlan.fallback) { [weak self] in
                guard let self, self.plan.fallbackFired(token) else { return }
                self.prewarm()
            }
        }
    }

    /// A window's page painted its first document: the spare page owed is made now.
    func pagePainted() {
        guard plan.painted() else { return }
        // After the frame that showed it, not inside the message reporting it.
        DispatchQueue.main.async { [weak self] in self?.prewarm() }
    }
}

/// Performance signposts (visible in Instruments): "open" spans a window
/// request to its first patch on screen; "applied" marks every patch.
enum ReaderPerf {
    static let signposter = OSSignposter(subsystem: "io.github.hxddh.readout", category: "perf")
    /// The last opens and live updates, for Help ▸ Performance.
    @MainActor static var log = PerfLog()
}
