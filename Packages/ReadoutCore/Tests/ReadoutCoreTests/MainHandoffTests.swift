import Foundation
import Testing
@testable import ReadoutCore

@Suite(.serialized) @MainActor struct MainHandoffTests {
    @Test func whatCameInRunsWhenAskedInOrderAndOnce() async {
        var ran: [Int] = []
        MainHandoff.post { ran.append(1); MainHandoff.post { ran.append(2) } }
        MainHandoff.post { ran.append(3) }
        MainHandoff.runReady()
        #expect(ran.filter { $0 < 10 } == [1, 3, 2])
        // Left alone, it runs in the main queue's turn.
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            Thread.detachNewThread { MainHandoff.post { ran.append(4); c.resume() } }
        }
        #expect(ran == [1, 3, 2, 4])
    }
}
