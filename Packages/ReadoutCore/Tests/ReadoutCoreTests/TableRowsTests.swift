import Testing
@testable import ReadoutCore

@Suite struct TableRowsTests {
    private func cells(_ row: String, before: String = "") -> [String] {
        let source = ["| A | B |", "|---|---|", "| 1 | 2 |", row].map { before + $0 }.joined(separator: "\n")
        let html = MarkdownParser.parse(source).blocks[0].html
        let rows = html.components(separatedBy: "<tr>")
        return rows.last!.components(separatedBy: "<td").dropFirst().map {
            String($0.drop { $0 != ">" }.dropFirst().components(separatedBy: "</td>")[0])
        }
    }

    @Test func aBarInACodeSpanIsText() {
        #expect(cells("| `a|b` | second |") == ["<code>a|b</code>", "second"])
        #expect(cells("| first | `a|b|c` |") == ["first", "<code>a|b|c</code>"])
        #expect(cells("`a|b` | second") == ["<code>a|b</code>", "second"])
    }

    @Test func whatIsPastTheLastColumnEndsTheLastCell() {
        #expect(cells("| x | y | z |") == ["x", "y | z"])
        #expect(cells("| x | y | | |") == ["x", "y"])
    }

    @Test func otherRowsAreAsWritten() {
        #expect(cells("| `a\\|b` | c |") == ["<code>a|b</code>", "c"])
        #expect(cells("| x |") == ["x", ""])
        // Two cells, each with a lone backtick: no span joins them.
        #expect(cells("| a` | `b |") == ["a`", "`b"])
    }

    @Test func insideAQuoteAndAList() {
        #expect(cells("| `a|b` | second |", before: "> ") == ["<code>a|b</code>", "second"])
        let html = MarkdownParser.parse("- item\n\n  | A | B |\n  |---|---|\n  | `a|b` | two |").blocks[0].html
        #expect(html.contains("<code>a|b</code>") && html.contains("two"))
    }

    @Test func linksAndOtherRowsKeepTheirReferences() {
        let html = MarkdownParser.parse("| A | B |\n|---|---|\n| [t][r] | 2 |\n| `a|b` | c |\n\n[r]: https://example.com").blocks[0].html
        #expect(html.contains("href=\"https://example.com\"") && html.contains("<code>a|b</code>"))
    }
}
