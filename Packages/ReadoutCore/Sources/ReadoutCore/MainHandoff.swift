import Foundation

/// What an open's background reads bring back to the main thread, in order.
/// Each runs in the main queue's turn, or sooner: while the main thread makes
/// the window (a tenth of a second and more), nothing queued runs, so
/// between two steps of that it asks for what has come in (`runReady`) and
/// the page gets the document before the window shows, not after.
public enum MainHandoff {
    private final class Box: @unchecked Sendable {
        let lock = NSLock()
        var waiting: [@MainActor @Sendable () -> Void] = []
        var next = 0
    }
    private static let box = Box()

    public static func post(_ work: @escaping @MainActor @Sendable () -> Void) {
        box.lock.withLock { box.waiting.append(work) }
        DispatchQueue.main.async { MainActor.assumeIsolated { runReady() } }
    }

    /// Runs what has come in, and what that brings in meanwhile.
    @MainActor public static func runReady() {
        while let work = take() { work() }
    }

    private static func take() -> (@MainActor @Sendable () -> Void)? {
        box.lock.withLock {
            guard box.next < box.waiting.count else { return nil }
            defer {
                box.next += 1
                if box.next == box.waiting.count { box.waiting = []; box.next = 0 }
            }
            return box.waiting[box.next]
        }
    }
}
