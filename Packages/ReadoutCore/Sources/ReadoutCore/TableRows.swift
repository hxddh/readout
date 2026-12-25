import Foundation
import Markdown

/// Table rows with more cells than the table has columns. GFM ends a cell at
/// every `|`, one inside a code span too (`` `a|b` ``), and leaves out what
/// is past the last column: the reader would never see it. Here nothing is
/// lost: such a row is read again with the bars inside its code spans as
/// text, and, where it still has too many, what is past the last column as
/// the end of the last cell. Any other row is GFM's own.
enum TableRows {
    /// The rows of `t`'s body that lost text, read whole, by their index.
    static func whole(of t: Table, sourceLines: [Substring]) -> [Int: Table.Row] {
        let columns = t.head.childCount
        let count = t.body.childCount
        guard columns > 0, count > 0, let last = t.range?.upperBound.line, let first = t.range?.lowerBound.line,
              first >= 1, last <= sourceLines.count, last - first == count + 1 else { return [:] }
        var fixed: [(index: Int, line: String)] = []
        for i in 0..<count {
            if let line = joined(sourceLines[first + 1 + i], columns: columns) { fixed.append((i, line)) }
        }
        guard !fixed.isEmpty else { return [:] }
        let head = "|" + String(repeating: "x|", count: columns), rule = "|" + String(repeating: "-|", count: columns)
        let source = ([head, rule] + fixed.map(\.line)).joined(separator: "\n")
        guard let again = Document(parsing: source, options: [.disableSmartOpts]).child(at: 0) as? Table,
              again.body.childCount == fixed.count else { return [:] }
        return Dictionary(uniqueKeysWithValues: zip(fixed.map(\.index), again.body.rows))
    }

    /// `line` with bars escaped so that it has `columns` cells; nil when it
    /// has no more than that, or only empty ones past the last.
    static func joined(_ line: Substring, columns: Int) -> String? {
        // (Most rows: too few bars to have a cell too many.)
        guard line.utf8.reduce(0, { $1 == 0x7C ? $0 + 1 : $0 }) >= columns else { return nil }
        var s = Array(line.utf8)
        while let c = s.last, c == 0x20 || c == 0x09 || c == 0x0D { s.removeLast() }
        // The containers the table is in (a quote's `>`), and its indentation.
        if let start = s.firstIndex(where: { $0 != 0x20 && $0 != 0x09 && $0 != 0x3E }) { s.removeFirst(start) } else { return nil }
        // The bars that end cells: not an escaped one, nor the one at either edge.
        var bars: [Int] = []
        var i = s.first == 0x7C ? 1 : 0
        while i < s.count {
            if s[i] == 0x5C, i + 1 < s.count, isPunctuation(s[i + 1]) { i += 2; continue }
            if s[i] == 0x7C { bars.append(i) }
            i += 1
        }
        if let last = bars.last, last == s.count - 1 { bars.removeLast() }
        guard bars.count >= columns else { return nil }
        if s[(bars[columns - 1] + 1)...].allSatisfy({ $0 == 0x20 || $0 == 0x09 || $0 == 0x7C }) { return nil }

        var text: Set<Int> = []
        for span in codeSpans(s) {
            let inside = bars.filter { span.contains($0) }
            if !inside.isEmpty, bars.count - text.count - inside.count >= columns - 1 { text.formUnion(inside) }
        }
        let left = bars.filter { !text.contains($0) }
        text.formUnion(left.dropFirst(columns - 1))
        var out: [UInt8] = []
        for (k, c) in s.enumerated() {
            if text.contains(k) { out.append(0x5C) }
            out.append(c)
        }
        return String(decoding: out, as: UTF8.self)
    }

    /// The code spans of `s`: from a run of backticks to the next of the same length.
    private static func codeSpans(_ s: [UInt8]) -> [Range<Int>] {
        var runs: [Range<Int>] = []
        var i = 0
        while i < s.count {
            guard s[i] == 0x60 else { i += 1; continue }
            let start = i
            while i < s.count, s[i] == 0x60 { i += 1 }
            runs.append(start..<i)
        }
        var out: [Range<Int>] = []
        var k = 0
        while k < runs.count {
            // (An escaped backtick opens nothing.)
            let escaped = runs[k].lowerBound > 0 && s[runs[k].lowerBound - 1] == 0x5C
            if !escaped, let end = runs[(k + 1)...].firstIndex(where: { $0.count == runs[k].count }) {
                out.append(runs[k].upperBound..<runs[end].lowerBound)
                k = end + 1
            } else { k += 1 }
        }
        return out
    }

    private static func isPunctuation(_ c: UInt8) -> Bool {
        (0x21...0x2F).contains(c) || (0x3A...0x40).contains(c) || (0x5B...0x60).contains(c) || (0x7B...0x7E).contains(c)
    }
}
