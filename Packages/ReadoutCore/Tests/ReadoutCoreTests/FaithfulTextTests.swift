import Foundation
import Testing
@testable import ReadoutCore

/// What the page shows says what the source says: text that only looks like
/// Markdown, HTML or math is never dropped, struck out or set as a formula.
@Suite struct FaithfulTextTests {
    static func html(_ markdown: String) -> String { MarkdownParser.parse(markdown).blocks.map(\.html).joined() }

    @Test func tildeBetweenWordsIsText() {
        #expect(Self.html("需要 3~5 天，成本 10~20 万。") == "<p>需要 3~5 天，成本 10~20 万。</p>")
        #expect(Self.html("H~2~O") == "<p>H~2~O</p>")
        #expect(Self.html("a `3~5` b 1~2 c 3~4") == "<p>a <code>3~5</code> b 1~2 c 3~4</p>")
        #expect(Self.html("a `x\n3~5` b") == "<p>a <code>x 3~5</code> b</p>")
        #expect(Self.html("50%~60%，再到 70%~80%") == "<p>50%~60%，再到 70%~80%</p>")
        // Strikethrough stays strikethrough.
        #expect(Self.html("旧~~删除~~新 and ~this~ too") == "<p>旧<del>删除</del>新 and <del>this</del> too</p>")
        #expect(MarkdownParser.parse("# 需要 3~5 天，10~20 万").blocks[0].headingTitle == "需要 3~5 天，10~20 万")
        #expect(Self.html("[a](http://x.y/a~b/c~d) http://x.y/a~b/c~d").contains("href=\"http://x.y/a~b/c~d\">a<"))
    }

    @Test func unknownTagsAreText() {
        #expect(Self.html("先用 <your-token> 登录") == "<p>先用 &lt;your-token> 登录</p>")
        #expect(Self.html("返回 List<String> 和 Promise<Button>").contains("List&lt;String> 和 Promise&lt;Button>"))
        #expect(Self.html("convert <input> <output>").contains("&lt;input> &lt;output>"))
        #expect(Self.html("move <path> and </name>").contains("&lt;path> and &lt;/name>"))
        #expect(Self.html("<name>\nvalue\n</name>").hasPrefix("&lt;name>\nvalue\n&lt;/name>"))
        #expect(MarkdownParser.parse("## List<String> 的用法").blocks[0].headingTitle == "List<String> 的用法")
        #expect(MarkdownParser.parse("## <b>Bold</b> title").blocks[0].headingTitle == "Bold title")
        // An attribute of a tag shown as text is text: no handler, no image load.
        #expect(!Self.html("<foo><img src=\"https://a.b/c.png\">").contains("<img"))
    }

    @Test func htmlIsStillHTML() {
        for s in ["press <kbd>K</kbd>", "a<br>b", "a<br/>b", "<sub>2</sub>", "A<BR>B", "<mark>x</mark>",
                  "<svg viewBox=\"0 0 1 1\"><path d=\"M0 0\"/></svg>", "see <svg><path/></svg> here"] {
            #expect(!Self.html(s).contains("&lt;"), "\(s)")
        }
        #expect(Self.html("<details><summary>S</summary>\n\nx\n\n</details>").contains("<summary>S</summary>"))
        #expect(Self.html("<input type=\"checkbox\" checked>").contains("<input type"))
    }

    @Test func shellVariablesAreNotMath() {
        #expect(Self.html("设置 $HOME、$PATH 环境变量") == "<p>设置 $HOME、$PATH 环境变量</p>")
        #expect(Self.html("$HOME/bin:$PATH") == "<p>$HOME/bin:$PATH</p>")
        #expect(Self.html("the $n$th element，$x$的值").components(separatedBy: "math-inline").count == 3)
    }

    @Test func addressesEndAtChineseText() {
        #expect(Self.html("见 https://github.com/a/b/pull/12。合并后再部署")
            == "<p>见 <a href=\"https://github.com/a/b/pull/12\">https://github.com/a/b/pull/12</a>。合并后再部署</p>")
        #expect(Self.html("https://a.com/b这里").contains("<a href=\"https://a.com/b\">https://a.com/b</a>这里"))
        #expect(Self.html("（https://a.com/b）后").contains("<a href=\"https://a.com/b\">https://a.com/b</a>）后"))
        #expect(Self.html("https://zh.wikipedia.org/wiki/中文 与").contains("href=\"https://zh.wikipedia.org/wiki/中文\""))
        #expect(Self.html("https://a.com/?q=中文&x=1").contains("href=\"https://a.com/?q=中文&amp;x=1\""))
        #expect(Self.html("www.a.com/b，后").contains("<a href=\"http://www.a.com/b\">www.a.com/b</a>，后"))
        // What follows the address is Markdown again.
        #expect(Self.html("https://a.com/b。**重点**在这").contains("<strong>重点</strong>"))
    }

    @Test func bracketDisplayMathOverSeveralLines() {
        let tex = "E = mc^2 + \\frac{a}{b}"
        #expect(MarkdownParser.parse("\\[\n\(tex)\n\\]").blocks.map(\.kind) == [.math])
        #expect(Self.html("\\[\n\(tex)\n\\]").contains("data-tex=\"\(tex)\""))
        #expect(Self.html("- 公式\n  \\[\n  a_1 \\\\[2pt]\n  + b\n  \\]\n").contains("math-display"))
        #expect(Self.html("\\[WIP\nnot math\\]") == "<p>[WIP\nnot math]</p>")
    }

    @Test func taskBoxesAreCheckboxesToVoiceOver() {
        #expect(Self.html("- [x] a").contains("role=\"checkbox\" aria-checked=\"true\" aria-disabled=\"true\""))
        #expect(Self.html("- [ ] a").contains("aria-checked=\"false\""))
    }

    @Test func lineRangesOpenAtTheirFirstLine() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ro-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data("x".utf8).write(to: dir.appendingPathComponent("Differ.swift"))
        let r = FileResolver(baseDirectory: dir)
        for (code, line, column) in [("Differ.swift:104-106", 104, nil), ("Differ.swift:104", 104, nil), ("Differ.swift:4:7", 4, 7),
                                     ("Differ.swift#L12", 12, nil), ("Differ.swift#L12-L20", 12, nil), ("Differ.swift", nil, nil)] as [(String, Int?, Int?)] {
            let p = r.pathReference(code)
            #expect(p != nil, "\(code)"); #expect(p?.line == line, "\(code)"); #expect(p?.column == column, "\(code)")
        }
    }
}
