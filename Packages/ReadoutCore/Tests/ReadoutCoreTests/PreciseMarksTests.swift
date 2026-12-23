import Foundation
import Testing
@testable import ReadoutCore

/// Marks say what changed: where in the block, as an edit when it is one,
/// and never nothing at all because every block changed a little.
@Suite struct PreciseMarksTests {
    static func session(_ old: String, _ new: String) -> (DocumentSession, RenderPatch) {
        let s = DocumentSession()
        _ = s.load(MarkdownParser.parse(old))
        return (s, s.update(MarkdownParser.parse(new))!)
    }
    /// The changed parts of the block's source, as the page cuts them out of `src`.
    static func changed(_ p: RenderPatch) -> [String]? {
        guard let m = p.marks.first(where: { $0.kind == .modified }), let at = m.at,
              let src = p.ops.first(where: { $0.slot == m.slot })?.src else { return nil }
        let u = Array(src.utf16)
        return stride(from: 0, to: at.count, by: 2).map { String(decoding: u[at[$0]..<at[$0 + 1]], as: UTF16.self) }
    }

    @Test func aMarkSaysWhereTheBlockChanged() {
        let table = "| 方案 | 延迟 |\n| --- | --- |\n| Redis | 12 ms |\n| 内存 | 1 ms |"
        #expect(Self.changed(Self.session(table, table.replacingOccurrences(of: "12", with: "15")).1) == ["15"])
        let text = "The cache keeps every entry for one hour, then it is dropped and read again from the store."
        #expect(Self.changed(Self.session(text, text.replacingOccurrences(of: "one hour", with: "two days 🎉")).1) == ["two days 🎉"])
        // Only taken out: an empty place.
        #expect(Self.changed(Self.session(text, text.replacingOccurrences(of: " and read again", with: "")).1) == [""])
        // Trailing white space (a hard break) is in the page's source, not in the comparison's.
        let hard = "First line of it  \nsecond line with some words  \nthird line and a number 7 in it"
        #expect(Self.changed(Self.session(hard, hard.replacingOccurrences(of: "7", with: "8")).1) == ["8"])
        // Front matter's fences too.
        let matter = "---\ntitle: The plan for the cache\nstatus: draft\n---\n\nText."
        #expect(Self.changed(Self.session(matter, matter.replacingOccurrences(of: "draft", with: "final")).1) == ["final"])
    }

    @Test func aBlockChangedThroughoutIsMarkedWhole() {
        let (_, p) = Self.session("Intro.\n\nOne two three four.\n\nEnd.", "Intro.\n\nQuite another sentence stands here now.\n\nEnd.")
        #expect(p.marks.map(\.kind) == [.modified] && p.marks[0].at == nil && p.marks[0].diff != nil)
    }

    @Test func placesAreSentOnceWithTheComparison() {
        let (s, p) = Self.session("Alpha beta gamma delta.\n\nEnd.", "Alpha beta gamma omega.\n\nEnd.")
        #expect(p.marks[0].at != nil)
        let q = s.update(MarkdownParser.parse("Alpha beta gamma omega.\n\nEnd.\n\nMore."))!
        #expect(q.marks[0].at == nil && q.marks[0].diff == nil)
    }

    /// One word renamed in every block was called a rewrite: no marks at all.
    @Test func aWordChangedInEveryBlockIsAnEdit() {
        for n in [6, 40, 300] {
            let old = (0..<n).map { "Step \($0): the worker number \($0) reads its queue and writes the result to Redis." }.joined(separator: "\n\n")
            let (s, p) = Self.session(old, old.replacingOccurrences(of: "Redis", with: "Valkey"))
            #expect(!p.rewrite && s.unreadCount == n, "\(n)")
            #expect(p.marks.allSatisfy { $0.kind == .modified } && p.deletions.isEmpty)
        }
    }

    @Test func neighboursChangedTogetherAreEdits() {
        let old = "# Plan\n\n- 超时 30 秒\n- 重试 3 次\n- 其它不变的一项\n\n## Command line and agent hooks\n\nEnd."
        let new = "# Plan\n\n- 超时 60 秒\n- 重试 5 次\n- 其它不变的一项\n\n## Command line (optional)\n\nEnd."
        let (_, p) = Self.session(old, new)
        #expect(p.marks.map(\.kind) == [.modified, .modified, .modified] && p.deletions.isEmpty)
    }

    @Test func aDocumentCutShortAndWrittenAgainIsQuick() {
        let doc = (0..<2500).map { "Paragraph \($0) of a long document with some text in it." }
        let s = DocumentSession()
        _ = s.load(MarkdownParser.parse(doc.joined(separator: "\n\n")))
        _ = s.update(MarkdownParser.parse(doc[..<100].joined(separator: "\n\n")))
        #expect(s.unreadCount == 1)
        let back = MarkdownParser.parse(doc.joined(separator: "\n\n"))
        let t = Date()
        _ = s.update(back)
        #expect(s.unreadCount == 0)
        #expect(Date().timeIntervalSince(t) < 2)
    }
}
