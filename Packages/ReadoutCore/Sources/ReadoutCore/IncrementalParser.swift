import Foundation

/// Re-parses only what changed between versions of one document.
///
/// The source is cut into fragments at blank lines where the Markdown parser
/// is in a neutral state: not inside fenced code, raw HTML, a `<details>`
/// the parser joins, a list or a block quote. Each fragment
/// is parsed on its own (`MarkdownParser.parseFragment`) and kept by content
/// hash; on the next version, fragments whose text is unchanged are reused
/// wherever they now sit, and only new text is parsed (concurrently when
/// there are many fragments, as on first open). `assemble` then adds
/// the document-wide parts (line offsets, heading paths, anchors, title).
///
/// The result is identical to `MarkdownParser.parse` (property-tested on the
/// real-agent corpus). Footnotes are numbered when the document is assembled;
/// fragments that may reference one are keyed by the set of defined ids.
/// Documents with link reference definitions are parsed in full.
///
/// A version that differs from the previous one in one run of lines (an
/// agent writing on, an edit in one place) is spliced into it (`splice`):
/// only the fragments around the change are cut, parsed and assembled
/// again, and the rest of the previous result is kept as it was, so an
/// append to a large document costs what the append does.
///
/// Not thread-safe: use one instance per document, from one queue.
public final class IncrementalParser: @unchecked Sendable {
    private var resolver: ResourceResolver?
    private var resolverID = "none"
    /// Fragment blocks from the previous version, by fragment key.
    private var previous: [FragmentKey: MarkdownParser.Fragment] = [:]
    /// Fragments reused in the last parse (for tests).
    private(set) var lastReused = 0
    /// Fragments parsed in the last parse (for tests). Nil after a full parse.
    private(set) var lastParsed: Int? = nil
    /// The last parse was a splice (for tests).
    private(set) var lastSpliced = false
    /// Base heading slugs by text, across versions.
    private let memo = Slugger.Memo()
    /// What the previous version left to splice the next one into (nil: a full parse next).
    private var state: SpliceState? = nil
    /// The identity the next result gets (`ParsedDocument.generation`).
    private var nextGeneration = UInt64.random(in: 1...(UInt64.max >> 1))

    struct SpliceState {
        var source: String
        var lines: [String]
        /// UTF-8 offset of each line's first byte in `source`.
        var lineStarts: [Int]
        var frontMatterEnd: Int?
        /// The last line with `]:` or `[^` (link or footnote definitions and references), -1 for none.
        /// Only splicing a document that defines footnotes stops at it.
        var lastSpecial: Int
        var ids: Set<String>
        // Per fragment, in order:
        var starts: [Int]
        var keys: [FragmentKey]
        var trackers: [FenceTracker]
        var checkpoints: [MarkdownParser.Assembler.Checkpoint]
        /// Prefix sums of prose counts (cjk, other): index k sums fragments 0..<k.
        var counts: [(cjk: Int, other: Int)]
        var mixedIsCJK: Bool
        /// The anchors given, at the end of the document, and how (to take back the last ones).
        var slugger: Slugger
        var slugLog: [Slugger.Undo]
        /// The footnotes section the result ends with.
        var section: Block?
        /// How many fragments have each key.
        var keyCount: [FragmentKey: Int]
        var result: ParsedDocument

        /// Old lines `old` replaced by `newLines`, which start at byte `from`:
        /// their line starts, and those after them moved by `byteShift`.
        /// (`lines` itself is replaced before, to fragment the new version.)
        mutating func replaceLineStarts(_ old: Range<Int>, with newLines: [String], from: Int, byteShift: Int) {
            lineStarts.replaceSubrange(old, with: IncrementalParser.starts(newLines, from: from))
            if byteShift != 0 { for i in (old.lowerBound + newLines.count)..<lineStarts.count { lineStarts[i] += byteShift } }
        }

        /// Old fragments `old` replaced by new ones (their line `ranges`,
        /// `keys` and the fence states at their starts, `trackers`), those
        /// after them moved by `lineShift` lines. `checkpoints` and `counts`
        /// are for every fragment from the first new one on.
        mutating func replaceFragments(_ old: Range<Int>, ranges: [Range<Int>], keys newKeys: [FragmentKey], trackers newTrackers: [FenceTracker],
                                       lineShift: Int, checkpoints newCheckpoints: [MarkdownParser.Assembler.Checkpoint],
                                       counts newCounts: [(cjk: Int, other: Int)]) {
            let r = old.lowerBound, w = ranges.count
            starts.replaceSubrange(old, with: ranges.map(\.lowerBound))
            if lineShift != 0 { for i in (r + w)..<starts.count { starts[i] += lineShift } }
            keys.replaceSubrange(old, with: newKeys)
            trackers.replaceSubrange(old, with: newTrackers.prefix(w))
            checkpoints.replaceSubrange(r..., with: newCheckpoints)
            counts.replaceSubrange((r + 1)..., with: newCounts)
        }
    }

    /// `doc` with the next identity, and what it kept of `base` (nil: nothing known).
    private func identified(_ doc: ParsedDocument, base: UInt64? = nil, prefix: Int = 0, suffix: Int = 0) -> ParsedDocument {
        var doc = doc
        doc.generation = nextGeneration
        nextGeneration &+= 1
        doc.splice = base.map { ParsedDocument.Splice(base: $0, prefix: prefix, suffix: suffix) }
        return doc
    }

    struct FragmentKey: Hashable {
        let hash: UInt64
        let lineCount: Int
        let atStart: Bool
        /// The defined footnote ids, for fragments that may reference one.
        let footnotes: UInt64
    }

    public init(resolver: ResourceResolver? = nil) {
        self.resolver = resolver
        self.resolverID = resolver.map { "resolver:" + $0.identity } ?? "none"
    }

    /// Parses with a (possibly changed) resolver: nothing resolved against
    /// a different one (other search folders) is reused, neither fragments
    /// nor the rendered HTML in `cache`.
    public func parse(_ rawSource: String, resolver: ResourceResolver?, cache: MarkdownParser.RenderCache? = nil) -> ParsedDocument {
        self.resolver = resolver
        return parse(rawSource, cache: cache)
    }

    /// Parses with the current resolver, whose identity is checked on every
    /// call (a resolver may change its configuration).
    public func parse(_ rawSource: String, cache: MarkdownParser.RenderCache? = nil) -> ParsedDocument {
        let id = resolver.map { "resolver:" + $0.identity } ?? "none"
        if id != resolverID {
            previous = [:]
            state = nil
            cache?.clear()
            resolverID = id
        }
        lastSpliced = false
        if state != nil, let doc = splice(rawSource, cache: cache) {
            lastSpliced = true
            return doc
        }
        let lines = MarkdownParser.sourceLines(rawSource)
        // Footnote definitions leave the flow (as in `parseFragment`); the
        // fragmenter reads the lines the Markdown parser will see.
        var flow = lines
        // Front matter is not Markdown: no definitions come from it (as in parseFragment).
        let frontMatter = MarkdownParser.frontMatterEnd(lines)
        if let end = frontMatter { for i in 0...end { flow[i] = "" } }
        let definitions = flow.contains(where: { Footnotes.mentions($0) }) ? Footnotes.extract(&flow) : []
        if let end = frontMatter { for i in 0...end { flow[i] = lines[i] } }
        guard !Self.needsFullParse(flow) else {
            previous = [:]
            state = nil
            lastReused = 0
            lastParsed = nil
            return identified(MarkdownParser.assemble([(offset: 0, fragment: MarkdownParser.parseFragment(
                lines, atDocumentStart: true, resolver: resolver, cache: cache))]))
        }
        let ids = Set(definitions.map(\.id))
        let idsHash = ids.isEmpty ? 0 : XXHash64.hash(ids.sorted().joined(separator: "\u{1F}"))
        var entries: [(offset: Int, slice: [String], key: FragmentKey)] = []
        var trackers: [FenceTracker] = []
        let ranges = Self.walk(flow, start: 0, i: frontMatter.map { $0 + 1 } ?? 0, fences: FenceTracker(),
                               snapshots: &trackers, record: true, stop: nil).ranges
        for range in ranges {
            let slice = Array(lines[range])
            let text = slice.joined(separator: "\n")
            let key = FragmentKey(hash: XXHash64.hash(text), lineCount: slice.count, atStart: range.lowerBound == 0,
                                  footnotes: idsHash != 0 && Footnotes.mentions(text) ? idsHash : 0)
            entries.append((range.lowerBound, slice, key))
        }
        // Fragments not in the previous version, each parsed once (the same
        // text may occur twice), concurrently: they depend on nothing outside them.
        var next: [FragmentKey: MarkdownParser.Fragment] = [:]
        var jobs: [(slice: [String], key: FragmentKey)] = []
        var queued = Set<FragmentKey>()
        for e in entries where previous[e.key] == nil && queued.insert(e.key).inserted { jobs.append((e.slice, e.key)) }
        let parsedFragments = Self.parseFragments(jobs.map { ($0.slice, $0.key.atStart) }, footnoteIDs: ids,
                                                  resolver: resolver, cache: cache)
        for (job, fragment) in zip(jobs, parsedFragments) { next[job.key] = fragment }
        // Reused fragments keep their blocks' HTML in the render cache.
        var keep: [String] = []
        var parts: [(offset: Int, fragment: MarkdownParser.Fragment)] = []
        parts.reserveCapacity(entries.count)
        for e in entries {
            if let fragment = next[e.key] {
                parts.append((e.offset, fragment))
            } else if let fragment = previous[e.key] {
                next[e.key] = fragment
                keep += fragment.cacheKeys
                parts.append((e.offset, fragment))
            }
        }
        cache?.keep(keep)
        previous = next
        lastReused = entries.count - jobs.count
        lastParsed = jobs.count
        // Assembled with a checkpoint per fragment, so the next version can resume after its unchanged prefix.
        var asm = MarkdownParser.Assembler()
        asm.memo = memo
        asm.slugLog = []
        var counts: [(cjk: Int, other: Int)] = [(0, 0)]
        counts.reserveCapacity(parts.count + 1)
        for p in parts { let c = MarkdownParser.Assembler.counts(p.fragment); counts.append((counts.last!.cjk + c.cjk, counts.last!.other + c.other)) }
        asm.mixedIsCJK = counts.last!.cjk > counts.last!.other
        var checkpoints: [MarkdownParser.Assembler.Checkpoint] = []
        checkpoints.reserveCapacity(parts.count)
        for p in parts { checkpoints.append(asm.checkpoint); asm.add(offset: p.offset, fragment: p.fragment) }
        let bodyCount = asm.out.count
        let doc = identified(asm.finish())
        // Splicing reads the source as bytes: only sources whose lines are its bytes split at LF.
        if !rawSource.utf8.starts(with: [0xEF, 0xBB, 0xBF]), !FastBytes.contains(rawSource, 0x0D) {
            var starts: [Int] = []
            starts.reserveCapacity(lines.count)
            var o = 0
            for l in lines { starts.append(o); o += l.utf8.count + 1 }
            var keyCount: [FragmentKey: Int] = [:]
            for e in entries { keyCount[e.key, default: 0] += 1 }
            var source = rawSource
            source.makeContiguousUTF8()
            state = SpliceState(source: source, lines: lines, lineStarts: starts, frontMatterEnd: frontMatter,
                                lastSpecial: Self.lastSpecial(lines, from: 0) ?? -1, ids: ids,
                                starts: entries.map(\.offset), keys: entries.map(\.key), trackers: trackers,
                                checkpoints: checkpoints, counts: counts, mixedIsCJK: asm.mixedIsCJK,
                                slugger: asm.slugger, slugLog: asm.slugLog ?? [],
                                section: doc.blocks.count > bodyCount ? doc.blocks.last : nil,
                                keyCount: keyCount, result: doc)
        } else {
            state = nil
        }
        return doc
    }

    /// The last line at or after `from` holding `]:` or `[^`.
    static func lastSpecial(_ lines: [String], from: Int, to: Int? = nil) -> Int? {
        var k = (to ?? lines.count) - 1
        while k >= from {
            if FastBytes.contains(lines[k], 0x5D, 0x3A) || FastBytes.contains(lines[k], 0x5B, 0x5E) { return k }
            k -= 1
        }
        return nil
    }

    // MARK: Splicing

    /// The new version as the previous one with the changed run of lines
    /// replaced: the source is compared as bytes (common prefix and suffix),
    /// fragmenting resumes at the fragment before the change with the fence
    /// state it had there and stops once it is back on a boundary of the
    /// previous version in the unchanged suffix with the same state, and
    /// assembly resumes from the checkpoint at the first changed fragment.
    /// The blocks before it are kept as they are, and those after it too
    /// (moved by the lines added or removed) when no heading changed.
    ///
    /// Nil when the change is one splicing does not cover: in the first
    /// fragment or the front matter, a link or footnote definition made in
    /// it, footnote definitions or references at or after it in a document
    /// that defines footnotes, a CJK emphasis marker character in it
    /// (`CJKEmphasis`: such a block keeps what is in it, decided per block),
    /// or the document's CJK reading flipping (it touches every block). The
    /// caller then parses as before, from nothing kept here.
    private func splice(_ rawSource: String, cache: MarkdownParser.RenderCache?) -> ParsedDocument? {
        // Taken out, so the arrays below are changed in place (nil until it is put back).
        guard var st = state else { return nil }
        state = nil
        if rawSource.utf8.starts(with: [0xEF, 0xBB, 0xBF]) || FastBytes.contains(rawSource, 0x0D) { return nil }
        var new = rawSource
        new.makeContiguousUTF8()
        let oldLen = st.source.utf8.count, newLen = new.utf8.count
        // Common prefix and suffix, in bytes.
        let (p, q): (Int, Int) = st.source.utf8.withContiguousStorageIfAvailable { a in
            new.utf8.withContiguousStorageIfAvailable { b in Self.commonEnds(a, b) }
        }.flatMap { $0 } ?? (-1, -1)
        guard p >= 0 else { return nil }
        if p == oldLen && p == newLen {
            cache?.resume()
            lastReused = st.keys.count; lastParsed = 0
            let doc = identified(st.result, base: st.result.generation, prefix: st.result.blocks.count)
            st.result.generation = doc.generation
            state = st
            return doc
        }
        guard let run = Self.changedRun(st, oldLength: oldLen, newLength: newLen, commonPrefix: p, commonSuffix: q) else { return nil }
        let changed = run.changed, oldSuffixFrom = run.oldSuffixFrom
        let r = run.fragment, S = run.fragmentStart
        let oldCount = st.lines.count
        let byteShift = newLen - oldLen
        // With footnotes defined, their numbers follow the order of the
        // references: a change before one may renumber it. Without any, `[^`
        // and `]:` after the change are text (a document defining links is
        // parsed in full, never spliced): only a definition the change itself
        // makes (looked for below) matters.
        let footnotesDefined = !st.ids.isEmpty
        if footnotesDefined { guard st.lastSpecial < S else { return nil } }
        // The old lines replaced, before they go.
        let removedMarker = CJKEmphasis.containsMarker(st.lines[changed..<oldSuffixFrom])
        // The new lines: the old ones before the change, the window split, the old suffix.
        let windowLines: [String] = new.utf8.withContiguousStorageIfAvailable { b in
            FastBytes.lines(MarkdownParser.replacingReserved(String(decoding: UnsafeBufferPointer(rebasing: b[run.windowStart..<run.windowEnd]), as: UTF8.self)))
        } ?? []
        st.lines.replaceSubrange(changed..<oldSuffixFrom, with: windowLines)
        let lineCount = st.lines.count
        let delta = lineCount - oldCount
        let suffixStart = lineCount - run.suffixCount
        guard MarkdownParser.frontMatterEnd(st.lines) == st.frontMatterEnd else { return nil }
        if footnotesDefined { guard Self.lastSpecial(st.lines, from: S, to: suffixStart) == nil else { return nil } }
        // Fragment from S until back on an old boundary in the suffix with the same fence state.
        var trackers: [FenceTracker] = []
        var resync: Int? = nil
        let walked = Self.walk(st.lines, start: S, i: S, fences: st.trackers[r], snapshots: &trackers, record: true) { j, fences in
            guard j >= suffixStart else { return false }
            let o = j - delta
            let idx = Self.lastIndex(st.starts, atMost: o)
            guard st.starts[idx] == o, idx > r, st.trackers[idx] == fences else { return false }
            resync = idx
            return true
        }
        let windowRanges = walked.ranges
        let oldEnd = resync ?? st.starts.count   // old fragments r..<oldEnd are replaced
        let windowEndLine = resync.map { st.starts[$0] + delta } ?? lineCount
        // No definition from the change to where fragmenting is back in step,
        // with the fences as they are now (a fence opened or closed by the
        // change can turn a `[x]:` line that was code into one).
        if !footnotesDefined && Self.defines(st.lines[S..<windowEndLine], fences: st.trackers[r]) { return nil }
        // A marker character where the emphasis policy decides per block: as before.
        if removedMarker || CJKEmphasis.containsMarker(st.lines[S..<windowEndLine]) { return nil }
        let window = parseWindow(st.lines, ranges: windowRanges, footnoteIDs: st.ids, cache: cache)
        // The document's CJK reading must not flip (it touches every block).
        guard Self.readsAsCJK(st, replacing: r..<oldEnd, with: window.fragments) == st.mixedIsCJK else {
            // Keep what was parsed: the full parse reuses it.
            for (k, f) in window.fresh { previous[k] = f }
            return nil
        }

        let assembled = assembleSplice(&st, from: r, resync: resync, lineShift: delta,
                                       windowRanges: windowRanges, windowFragments: window.fragments)
        retireReplaced(r..<oldEnd, of: &st, window: window, cache: cache)
        lastReused = st.keys.count - (oldEnd - r) + window.keys.count - window.parsedCount
        lastParsed = window.parsedCount

        // The state for the next version, changed in place.
        st.source = new
        st.replaceLineStarts(changed..<oldSuffixFrom, with: windowLines, from: run.windowStart, byteShift: byteShift)
        st.replaceFragments(r..<oldEnd, ranges: windowRanges, keys: window.keys, trackers: trackers, lineShift: delta,
                            checkpoints: assembled.checkpoints, counts: assembled.counts)
        st.result = assembled.doc
        state = st
        return assembled.doc
    }

    /// Where a new version differs from the previous one (`splice`).
    private struct ChangedRun {
        /// The first changed line.
        let changed: Int
        /// The first old line wholly in the common suffix (the old line count: none).
        let oldSuffixFrom: Int
        /// How many old lines are wholly in the common suffix.
        let suffixCount: Int
        /// The new source's bytes of the changed lines (from `changed` to the suffix).
        let windowStart: Int
        let windowEnd: Int
        /// The fragment fragmenting resumes at, and its first line.
        let fragment: Int
        let fragmentStart: Int
    }

    /// The changed run of lines of the new version (`newLength` bytes), which
    /// shares its first `p` and last `q` bytes with `st.source` (`oldLength`
    /// bytes). Nil when the change is in the first fragment or the front matter.
    private static func changedRun(_ st: SpliceState, oldLength oldLen: Int, newLength newLen: Int,
                                   commonPrefix p: Int, commonSuffix q: Int) -> ChangedRun? {
        let oldCount = st.lines.count
        // The first changed line: the one holding byte p.
        let changed = Self.lastIndex(st.lineStarts, atMost: p)
        // Old lines wholly in the common suffix (the LF before them too), after the changed line.
        var oldSuffixFrom = oldCount
        if q > 0 {
            let first = Self.firstIndex(st.lineStarts, atLeast: oldLen - q + 1)
            oldSuffixFrom = max(first, changed + 1)
        }
        let suffixCount = oldCount - oldSuffixFrom
        let byteShift = newLen - oldLen
        let windowStart = st.lineStarts[changed]
        let windowEnd = suffixCount > 0 ? st.lineStarts[oldSuffixFrom] + byteShift - 1 : newLen
        guard windowEnd >= windowStart, windowStart <= newLen else { return nil }
        // Resume at the fragment holding the changed line, or the one before
        // when the change is on its first line (the boundary looked at it).
        let k = Self.lastIndex(st.starts, atMost: changed)
        let r = st.starts[k] < changed ? k : k - 1
        guard r >= 1 else { return nil }
        let S = st.starts[r]
        guard st.frontMatterEnd.map({ $0 < S }) ?? true else { return nil }
        return ChangedRun(changed: changed, oldSuffixFrom: oldSuffixFrom, suffixCount: suffixCount,
                          windowStart: windowStart, windowEnd: windowEnd, fragment: r, fragmentStart: S)
    }

    /// The window's fragments, in order (`splice`).
    private struct WindowParse {
        let keys: [FragmentKey]
        /// How many were parsed now (the rest were in `previous`).
        let parsedCount: Int
        /// Those parsed now, by key.
        let fresh: [FragmentKey: MarkdownParser.Fragment]
        let fragments: [MarkdownParser.Fragment]
    }

    /// Keys and parses of the window's fragments (`ranges` of `lines`): those
    /// not in `previous` are parsed, each once.
    private func parseWindow(_ lines: [String], ranges: [Range<Int>], footnoteIDs: Set<String>,
                             cache: MarkdownParser.RenderCache?) -> WindowParse {
        var keys: [FragmentKey] = []
        var jobs: [(slice: [String], key: FragmentKey)] = []
        var queued = Set<FragmentKey>()
        for range in ranges {
            let slice = Array(lines[range])
            let key = FragmentKey(hash: XXHash64.hash(slice.joined(separator: "\n")), lineCount: slice.count, atStart: false, footnotes: 0)
            keys.append(key)
            if previous[key] == nil && queued.insert(key).inserted { jobs.append((slice, key)) }
        }
        cache?.resume()
        let parsed = Self.parseFragments(jobs.map { ($0.slice, false) }, footnoteIDs: footnoteIDs, resolver: resolver, cache: cache)
        var fresh: [FragmentKey: MarkdownParser.Fragment] = [:]
        for (job, f) in zip(jobs, parsed) { fresh[job.key] = f }
        let fragments = keys.map { fresh[$0] ?? previous[$0]! }
        return WindowParse(keys: keys, parsedCount: jobs.count, fresh: fresh, fragments: fragments)
    }

    /// Whether the document reads as CJK (`Assembler.mixedIsCJK`) once
    /// `st`'s fragments `old` are replaced by `window`.
    private static func readsAsCJK(_ st: SpliceState, replacing old: Range<Int>, with window: [MarkdownParser.Fragment]) -> Bool {
        var c = 0, o = 0
        for f in window { let n = MarkdownParser.Assembler.counts(f); c += n.cjk; o += n.other }
        let total = st.counts[st.starts.count]
        let cjk = total.cjk - (st.counts[old.upperBound].cjk - st.counts[old.lowerBound].cjk) + c
        let other = total.other - (st.counts[old.upperBound].other - st.counts[old.lowerBound].other) + o
        return cjk > other
    }

    /// A spliced version, and what `SpliceState` keeps of its assembly for
    /// the fragments from the window on.
    private struct SplicedAssembly {
        let doc: ParsedDocument
        let checkpoints: [MarkdownParser.Assembler.Checkpoint]
        /// Prefix sums of prose counts after each of those fragments.
        let counts: [(cjk: Int, other: Int)]
    }

    /// Assembles the spliced version: the old blocks before the change, the
    /// window's fragments from the checkpoint at fragment `r`, the rest (the
    /// old fragments from `resync` on, moved by `delta` lines). `st` lends
    /// its blocks, anchors and anchor log, and gets the anchors and log back.
    private func assembleSplice(_ st: inout SpliceState, from r: Int, resync: Int?, lineShift delta: Int,
                                windowRanges: [Range<Int>], windowFragments: [MarkdownParser.Fragment]) -> SplicedAssembly {
        let fragmentCount = st.starts.count
        let cp = st.checkpoints[r]
        let oldBodyEnd = st.result.blocks.count - (st.section == nil ? 0 : 1)
        // Nothing the rest's assembly reads changed (headings above it, anchors given): its blocks are kept.
        let headingFree = resync.map { rs in
            !windowFragments.contains { $0.blocks.contains { $0.kind == .heading } }
                && !st.result.blocks[cp.blocks..<st.checkpoints[rs].blocks].contains { $0.kind == .heading }
        } ?? false
        var asm = MarkdownParser.Assembler()
        asm.memo = memo
        asm.mixedIsCJK = st.mixedIsCJK
        swap(&asm.out, &st.result.blocks)
        // (Copied out before they are cut off; the rest is changed in place.)
        var kept: [Block] = []
        if headingFree, let rs = resync { kept = Array(asm.out[st.checkpoints[rs].blocks..<oldBodyEnd]) }
        asm.out.removeSubrange(cp.blocks...)
        asm.headingStack = cp.headingStack
        asm.currentPath = cp.currentPath
        asm.title = cp.title
        swap(&asm.slugger, &st.slugger)
        asm.slugLog = []
        swap(&asm.slugLog!, &st.slugLog)
        // Heading-free: no anchor is given from the checkpoint on, and those after stay given.
        if !headingFree { asm.rewindSlugs(to: cp.slugs) }
        var windowCheckpoints: [MarkdownParser.Assembler.Checkpoint] = []
        var windowCounts: [(cjk: Int, other: Int)] = []
        var sums = st.counts[r]
        for (range, f) in zip(windowRanges, windowFragments) {
            windowCheckpoints.append(asm.checkpoint)
            asm.add(offset: range.lowerBound, fragment: f)
            let n = MarkdownParser.Assembler.counts(f)
            sums = (sums.cjk + n.cjk, sums.other + n.other)
            windowCounts.append(sums)
        }
        // Heading-free, the log still holds the anchors after the window: before
        // each window fragment, as many were given as at the checkpoint.
        if headingFree { for i in windowCheckpoints.indices { windowCheckpoints[i].slugs = cp.slugs } }
        let prefixBlocks = cp.blocks
        var suffixBlocks = st.section == nil ? 0 : 1
        var restCheckpoints: [MarkdownParser.Assembler.Checkpoint] = []
        if let rs = resync {
            if headingFree {
                let blockShift = asm.out.count - st.checkpoints[rs].blocks
                if delta == 0 {
                    asm.out += kept
                } else {
                    asm.out.reserveCapacity(asm.out.count + kept.count + 1)
                    for b in kept {
                        var nb = Block(kind: b.kind, headingPath: b.headingPath, lines: (b.lines.lowerBound + delta)...(b.lines.upperBound + delta),
                                       fingerprint: b.fingerprint, taskState: b.taskState, html: b.html, text: b.text, source: b.source,
                                       headingLevel: b.headingLevel, headingTitle: b.headingTitle, anchor: b.anchor)
                        nb.cjk = b.cjk
                        nb.cjkMixed = b.cjkMixed
                        nb.rawSource = b.rawSource
                        asm.out.append(nb)
                    }
                }
                suffixBlocks += kept.count
                restCheckpoints = st.checkpoints[rs...].map { var x = $0; x.blocks += blockShift; return x }
            } else {
                for idx in rs..<fragmentCount {
                    restCheckpoints.append(asm.checkpoint)
                    asm.add(offset: st.starts[idx] + delta, fragment: previous[st.keys[idx]]!)
                }
            }
            for idx in rs..<fragmentCount {
                sums = (sums.cjk + st.counts[idx + 1].cjk - st.counts[idx].cjk, sums.other + st.counts[idx + 1].other - st.counts[idx].other)
                windowCounts.append(sums)
            }
        }
        kept = []
        if let section = st.section { asm.out.append(section) }
        // Heading-free, the kept blocks never went through `add`, so `asm.title`
        // stops at the window. No heading changed, so the first H1 (before, in
        // or after the window) is the previous result's: its title still holds.
        let title = headingFree ? st.result.title : asm.title
        var spliced = ParsedDocument(blocks: asm.out, title: title)
        // A spliced document defines no link: one that does parses in full
        // and keeps no splice state (`needsFullParse`), and a change that
        // makes one is not spliced (`defines`).
        assert(st.result.links.isEmpty)
        spliced.links = []
        let doc = identified(spliced, base: st.result.generation,
                             prefix: prefixBlocks, suffix: suffixBlocks)
        asm.out = []
        swap(&st.slugger, &asm.slugger)
        swap(&st.slugLog, &asm.slugLog!)
        return SplicedAssembly(doc: doc, checkpoints: windowCheckpoints + restCheckpoints, counts: windowCounts)
    }

    /// Fragments and cached HTML that `st`'s fragments `old`, replaced by
    /// `window`'s, alone held go; the window's fragments parsed now are kept.
    private func retireReplaced(_ old: Range<Int>, of st: inout SpliceState, window: WindowParse,
                                cache: MarkdownParser.RenderCache?) {
        let replacedKeys = Array(st.keys[old])
        for k in window.keys { st.keyCount[k, default: 0] += 1 }
        for (k, f) in window.fresh { previous[k] = f }
        let live = Set(window.fragments.flatMap(\.cacheKeys))
        for k in replacedKeys {
            let n = (st.keyCount[k] ?? 1) - 1
            if n <= 0 {
                st.keyCount[k] = nil
                if let f = previous.removeValue(forKey: k) { cache?.drop(f.cacheKeys.filter { !live.contains($0) }) }
            } else { st.keyCount[k] = n }
        }
    }

    static func starts(_ lines: [String], from: Int) -> [Int] {
        var out: [Int] = []
        out.reserveCapacity(lines.count)
        var o = from
        for l in lines { out.append(o); o += l.utf8.count + 1 }
        return out
    }

    /// The last index whose value is at most `x` (values ascending, the first at most x).
    static func lastIndex(_ a: [Int], atMost x: Int) -> Int {
        var lo = 0, hi = a.count - 1
        while lo < hi { let mid = (lo + hi + 1) >> 1; if a[mid] <= x { lo = mid } else { hi = mid - 1 } }
        return lo
    }

    /// The first index whose value is at least `x` (a.count if none).
    static func firstIndex(_ a: [Int], atLeast x: Int) -> Int {
        var lo = 0, hi = a.count
        while lo < hi { let mid = (lo + hi) >> 1; if a[mid] < x { lo = mid + 1 } else { hi = mid } }
        return lo
    }

    /// Lengths of the common prefix and (not overlapping it) common suffix of two byte buffers.
    static func commonEnds(_ a: UnsafeBufferPointer<UInt8>, _ b: UnsafeBufferPointer<UInt8>) -> (Int, Int) {
        let n = min(a.count, b.count)
        guard n > 0, let pa = a.baseAddress, let pb = b.baseAddress else { return (0, 0) }
        var p = 0
        let chunk = 4096
        while p + chunk <= n && memcmp(pa + p, pb + p, chunk) == 0 { p += chunk }
        while p < n && pa[p] == pb[p] { p += 1 }
        let room = n - p
        var q = 0
        while q + chunk <= room && memcmp(pa + a.count - q - chunk, pb + b.count - q - chunk, chunk) == 0 { q += chunk }
        while q < room && pa[a.count - 1 - q] == pb[b.count - 1 - q] { q += 1 }
        return (p, q)
    }

    /// Parses fragments, concurrently from 8 on (GCD's threads: nesting is
    /// bounded, `NestingCap`); the results are in the jobs' order. Fewer
    /// run on the caller's thread.
    static func parseFragments(_ jobs: [(slice: [String], atStart: Bool)], footnoteIDs: Set<String>,
                               resolver: ResourceResolver?, cache: MarkdownParser.RenderCache?) -> [MarkdownParser.Fragment] {
        @Sendable func parse(_ k: Int) -> MarkdownParser.Fragment {
            MarkdownParser.parseFragment(jobs[k].slice, atDocumentStart: jobs[k].atStart, footnoteIDs: footnoteIDs,
                                         resolver: resolver, cache: cache)
        }
        guard jobs.count >= 8 else { return jobs.indices.map(parse) }
        let results = UnsafeMutableBufferPointer<MarkdownParser.Fragment?>.allocate(capacity: jobs.count)
        results.initialize(repeating: nil)
        defer { results.deinitialize(); results.deallocate() }
        // Each iteration writes only its own element.
        nonisolated(unsafe) let slots = results
        DispatchQueue.concurrentPerform(iterations: jobs.count) { k in slots[k] = parse(k) }
        return results.map { $0! }
    }

    // MARK: Fragmenting

    /// Link reference definitions reach across the whole document, also
    /// from inside a list item or block quote.
    private static let documentWide = try! NSRegularExpression(
        pattern: #"^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*\[(?:\\.|[^\]\\])+\]:"#)

    /// Finds link reference definitions line by line, outside code and raw
    /// HTML (the caller's `FenceTracker`): one on its line (`documentWide`),
    /// or one whose label began on lines before it in the paragraph
    /// (`[foo` / `bar]: url`). Errs toward finding one: a `]:` after an
    /// unclosed `[` counts.
    struct DefinitionScan {
        /// `[` not yet closed in the paragraph, and the line of the first.
        private var open = 0
        private(set) var labelStart: Int? = nil

        /// A line of code or raw HTML: no paragraph goes on through it.
        mutating func skip() { open = 0; labelStart = nil }

        mutating func defines(_ line: String, at i: Int) -> Bool {
            if line.utf8.allSatisfy({ $0 == 0x20 || $0 == 0x09 }) { skip(); return false }
            var found = false
            if FastBytes.contains(line, 0x5D, 0x3A) {   // "]:"
                let ns = line as NSString
                if documentWide.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) != nil {
                    found = true
                } else if open > 0, let r = line.range(of: "]:"), !line[..<r.lowerBound].contains("[") {
                    found = true
                }
            }
            if open > 0 || FastBytes.contains(line, 0x5B) {
                var escaped = false
                for b in line.utf8 {
                    if escaped { escaped = false; continue }
                    switch b {
                    case 0x5C: escaped = true
                    case 0x5B: if open == 0 { labelStart = i }; open += 1
                    case 0x5D: if open > 0 { open -= 1; if open == 0 { labelStart = nil } }
                    default: break
                    }
                }
            }
            return found
        }
    }

    /// True when `lines` (footnote definitions taken out) define link
    /// references outside code and raw HTML.
    static func needsFullParse(_ lines: [String]) -> Bool {
        var fences = FenceTracker()
        var scan = DefinitionScan()
        let start = MarkdownParser.frontMatterEnd(lines).map { $0 + 1 } ?? 0
        for i in start..<max(start, lines.count) {
            if fences.consume(lines[i]) { scan.skip(); continue }
            if scan.defines(lines[i], at: i) { return true }
        }
        return false
    }

    /// Whether `lines`, read from `fences` on, define a link reference or a
    /// footnote outside code and raw HTML.
    static func defines(_ lines: ArraySlice<String>, fences start: FenceTracker) -> Bool {
        var fences = start
        var scan = DefinitionScan()
        for i in lines.indices {
            if fences.consume(lines[i]) { scan.skip(); continue }
            if scan.defines(lines[i], at: i) { return true }
        }
        return false
    }

    /// A hash of the link reference definitions in `lines` (each definition
    /// line, the lines its label began on, and the line after it, where a
    /// title may continue), nil without any.
    static func linkDefinitionsHash(_ lines: [String]) -> UInt64? {
        guard lines.contains(where: { FastBytes.contains($0, 0x5D, 0x3A) }) else { return nil }   // "]:"
        var fences = FenceTracker()
        var scan = DefinitionScan()
        var text = ""
        var found = false
        for (i, line) in lines.enumerated() {
            if fences.consume(line) { scan.skip(); continue }
            let from = scan.labelStart ?? i
            guard scan.defines(line, at: i) else { continue }
            found = true
            text += lines[from...i].joined(separator: "\n") + "\n" + (i + 1 < lines.count ? lines[i + 1] : "") + "\n"
        }
        return found ? XXHash64.hash(text) : nil
    }

    /// The link reference definitions in a fragment's `lines` (as parsed:
    /// footnote definitions blanked), in order. A definition is lines the
    /// parse made into no block (`blocks`: the lines each covers, 1-based),
    /// a run of them from one starting with `[`, as written. Inside a block
    /// quote or list item, and before a paragraph's text (whose block covers
    /// them too), they are read line by line instead (`definitionLine`).
    static func linkDefinitions(_ lines: [String], blocks: [(lines: ClosedRange<Int>, kind: BlockKind)]) -> [LinkDefinition] {
        var found: [(line: Int, definition: LinkDefinition)] = []
        var covered = [Bool](repeating: false, count: lines.count)
        for b in blocks {
            let lo = max(b.lines.lowerBound - 1, 0), hi = min(b.lines.upperBound, lines.count)
            guard lo < hi else { continue }
            for i in lo..<hi { covered[i] = true }
            let container = b.kind == .quote || b.kind == .alert || b.kind == .listItem
            if container || startsDefinition(lines[lo]) { found += matchedDefinitions(lines[lo..<hi], leading: !container) }
        }
        var i = 0
        while i < lines.count {
            guard !covered[i], startsDefinition(lines[i]) else { i += 1; continue }
            var j = i + 1
            while j < lines.count, !covered[j], !startsDefinition(lines[j]), lines[j].contains(where: { $0 != " " && $0 != "\t" }) { j += 1 }
            let md = ([String(lines[i].drop { $0 == " " })] + lines[(i + 1)..<j]).joined(separator: "\n")
            // The label: to the first `]` not escaped, which `:` follows.
            let u = Array(md.utf8)
            var label: String? = nil, k = 1, escaped = false
            while k < u.count {
                if escaped { escaped = false } else if u[k] == 0x5C { escaped = true } else if u[k] == 0x5D {
                    if k + 1 < u.count && u[k + 1] == 0x3A { label = String(decoding: u[1..<k], as: UTF8.self) }
                    break
                }
                k += 1
            }
            if let label, !label.hasPrefix("^") { found.append((i, LinkDefinition(label: label, md: md))) }
            i = j
        }
        return found.sorted { $0.line < $1.line }.map(\.definition)
    }

    /// Up to three spaces, then `[`.
    private static func startsDefinition(_ line: String) -> Bool {
        line.utf8.prefix(4).drop { $0 == 0x20 }.first == 0x5B
    }

    /// A definition line: the quote and list markers before it, its label, the rest.
    private static let definitionLine = try! NSRegularExpression(
        pattern: #"^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*)\[((?:\\.|[^\]\\])+)\]:(.*)$"#)
    /// A title on the line after a definition: `"…"`, `'…'` or `(…)`.
    private static let titleLine = try! NSRegularExpression(pattern: #"^[ \t>]*(["'(].*["')])[ \t]*$"#)

    /// The definitions in a block's `lines`, one a line (`definitionLine`,
    /// outside code), as written without their container markers; a
    /// destination or title on the next line comes along. `leading`: only
    /// those its first lines are (before a paragraph's text).
    static func matchedDefinitions(_ lines: ArraySlice<String>, leading: Bool) -> [(line: Int, definition: LinkDefinition)] {
        var fences = FenceTracker()
        var out: [(line: Int, definition: LinkDefinition)] = []
        var i = lines.startIndex
        while i < lines.endIndex {
            let line = lines[i]
            let ns = line as NSString
            guard !fences.consume(line), FastBytes.contains(line, 0x5D, 0x3A),   // "]:"
                  let m = definitionLine.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else {
                if leading { break }
                i += 1
                continue
            }
            let label = ns.substring(with: m.range(at: 2))
            var rest = ns.substring(with: m.range(at: 3)).trimmingCharacters(in: .whitespaces)
            let next = i + 1 < lines.endIndex ? lines[i + 1] : ""
            let nn = next as NSString
            var taken = 1
            if rest.isEmpty {
                // The destination on the next line.
                let dest = next.drop(while: { $0 == " " || $0 == "\t" || $0 == ">" }).trimmingCharacters(in: .whitespaces)
                guard !dest.isEmpty else { if leading { break }; i += 1; continue }
                rest = dest
                taken = 2
            } else if !rest.contains(where: { $0 == " " || $0 == "\t" }),
                      let t = titleLine.firstMatch(in: next, range: NSRange(location: 0, length: nn.length)) {
                rest += " " + nn.substring(with: t.range(at: 1))
                taken = 2
            }
            if !label.hasPrefix("^") { out.append((i, LinkDefinition(label: label, md: "[\(label)]: \(rest)"))) }
            i += taken
        }
        return out
    }

    private static let listMarker = try! NSRegularExpression(pattern: #"^\d{1,9}[.)](?:[ \t]|$)"#)

    /// True when a line can begin a fresh top-level block that nothing before
    /// a blank line can continue: it starts at column 0 and is not a list
    /// item, quote, table row, HTML, fence, link definition, thematic break
    /// or setext underline.
    static func startsFresh(_ line: String) -> Bool {
        guard let c = line.unicodeScalars.first else { return false }
        switch c {
        case " ", "\t", "-", "*", "+", ">", "|", "<", "`", "~", "[", "=", "_", "$", "\\", ":": return false
        default: break
        }
        if ("0"..."9").contains(c) {
            let ns = line as NSString
            if listMarker.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) != nil { return false }
        }
        return true
    }

    /// Line ranges of the fragments, covering every line exactly once.
    static func fragments(_ lines: [String]) -> [Range<Int>] {
        var unused: [FenceTracker] = []
        return walk(lines, start: 0, i: MarkdownParser.frontMatterEnd(lines).map { $0 + 1 } ?? 0, fences: FenceTracker(),
                    snapshots: &unused, record: false, stop: nil).ranges
    }

    /// Fragments from the one starting at `start` (the loop at line `i`
    /// with `fences` as they were there). With `record`, the fence state at
    /// each fragment's start (`snapshots`, one per range). `stop` is asked
    /// at each new fragment start and ends the walk there when true.
    static func walk(_ lines: [String], start s0: Int, i i0: Int, fences f0: FenceTracker,
                     snapshots: inout [FenceTracker], record: Bool,
                     stop: ((Int, FenceTracker) -> Bool)?) -> (ranges: [Range<Int>], stopped: Int?) {
        var out: [Range<Int>] = []
        var start = s0
        var fences = f0
        if record { snapshots.append(fences) }
        // Front matter is never cut (and never read as Markdown).
        var i = i0
        while i < lines.count {
            let line = lines[i]
            if fences.consume(line) {
                i += 1
                continue
            }
            // Multi-line display math (`$$` or `\[`): its lines are paragraph text to the
            // Markdown parser (`MathProtector.protect`), whatever they hold.
            if !fences.indentedCode, MathProtector.mayOpenDisplay(line), let block = MathProtector.displayBlock(lines, at: i) {
                for _ in (i + 1)...block.end { fences.continueParagraph() }
                i = block.end + 1
                continue
            }
            // A neutral boundary: this line is blank, the next non-blank line
            // starts fresh, and nothing is open (code, raw HTML, <details>).
            if line.allSatisfy({ $0 == " " || $0 == "\t" }) && !fences.isOpen {
                var j = i + 1
                while j < lines.count && lines[j].allSatisfy({ $0 == " " || $0 == "\t" }) { j += 1 }
                if j < lines.count && startsFresh(lines[j]) && j > start {
                    out.append(start..<j)
                    start = j
                    i = j
                    if let stop, stop(j, fences) { return (out, j) }
                    if record { snapshots.append(fences) }
                    continue
                }
            }
            i += 1
        }
        if start < lines.count || out.isEmpty { out.append(start..<max(lines.count, start)) }
        return (out, nil)
    }
}
