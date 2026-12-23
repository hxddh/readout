import Foundation
import Testing
@testable import ReadoutCore

@MainActor private final class Log { var ran: [Int] = [] }

@Suite(.serialized) @MainActor struct MainHandoffTests {
    @Test func whatCameInRunsWhenAskedInOrderAndOnce() async {
        let log = Log()
        MainHandoff.post { log.ran.append(1); MainHandoff.post { log.ran.append(2) } }
        MainHandoff.post { log.ran.append(3) }
        MainHandoff.runReady()
        #expect(log.ran == [1, 3, 2])
        // Left alone, it runs in the main queue's turn.
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            Thread.detachNewThread { MainHandoff.post { log.ran.append(4); c.resume() } }
        }
        #expect(log.ran == [1, 3, 2, 4])
    }
}
