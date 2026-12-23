import Foundation

/// Reads and parses one Markdown file off the main thread, the way agents
/// write it: rapid successive writes share one in-flight parse, a change that
/// lands mid-parse triggers one fresh re-read, identical bytes are ignored,
/// and a write that looks half-finished is retried briefly before it is shown.
///
/// Main-actor confined; completions run on the main actor.
@MainActor
public final class DocumentLoader {
    public struct ReadResult: Sendable {
        public let doc: ParsedDocument
        public let hash: UInt64
        public let size: Int
        public let decoded: FileContent.Decoded
        /// The real path the bytes were read from (a symlink resolved when read).
        public let sourcePath: String
    }

    public enum Change: Sendable {
        /// Same bytes as the last accepted read.
        case unchanged
        /// New content, accepted.
        case content(ReadResult)
    }

    public let url: URL
    private let resolver: @MainActor () -> FileResolver
    private let cache = MarkdownParser.RenderCache()
    /// Re-parses only the parts of the file that changed. Used by one read
    /// at a time (`readInFlight`), on `parseQueue`.
    private let parser = IncrementalParser()
    private let parseQueue = DispatchQueue(label: "readout.parse", qos: .userInitiated)
    /// Delay before re-reading a write that looks half-finished.
    private let retryDelay: TimeInterval

    // Last accepted content.
    private var lastHash: UInt64?
    private var lastSize: Int?
    private var lastChangeAt: Date?
    private var halfWriteRetries = 0
    /// The real path of the last read accepted or found unchanged: the file
    /// whose content the caller now holds, bound to that read (a symlink may
    /// point elsewhere again by the time its completion runs).
    public private(set) var lastSourcePath: String?

    // Parse coalescing: rapid successive writes share one in-flight parse
    // (no read starts while one is in flight, so none finishes stale).
    private var readInFlight = false
    private var readAgain = false
    private var pendingCompletions: [(ReadResult?) -> Void] = []
    /// Parses started (for tests: proves bursts coalesce).
    private(set) var parseCount = 0

    /// `resolver` is evaluated per read so workspace settings changes apply.
    public init(url: URL, retryDelay: TimeInterval = 0.12, resolver: @escaping @MainActor () -> FileResolver) {
        self.url = url
        self.retryDelay = retryDelay
        self.resolver = resolver
    }

    /// First read: accepted as-is (nil when the file cannot be read).
    /// `fenceLanguages`: the languages the file's code fences name, called on
    /// the main actor as soon as the file is read, before it is parsed (the
    /// page loads their grammars meanwhile).
    public func loadInitial(fenceLanguages: (@MainActor @Sendable ([String]) -> Void)? = nil,
                            _ completion: @escaping (ReadResult?) -> Void) {
        read(first: true, fenceLanguages: fenceLanguages) { [weak self] result in
            if let self, let result {
                self.lastHash = result.hash
                self.lastSize = result.size
                self.lastSourcePath = result.sourcePath
            }
            completion(result)
        }
    }

    /// Re-read after a change on disk. Unreadable files produce no callback;
    /// half-written files are retried and reported once complete.
    public func readChange(_ completion: @escaping (Change) -> Void) {
        read { [weak self] result in
            guard let self, let result else { return }
            if result.hash == self.lastHash {
                self.lastSourcePath = result.sourcePath
                completion(.unchanged)
                return
            }
            let verdict = FileContent.verdict(newSize: result.size, previousSize: self.lastSize,
                                              secondsSincePreviousWrite: self.lastChangeAt.map { Date().timeIntervalSince($0) },
                                              truncatedTail: result.decoded.truncatedTail, retriesSoFar: self.halfWriteRetries)
            if verdict == .waitForMore {
                self.halfWriteRetries += 1
                DispatchQueue.main.asyncAfter(deadline: .now() + self.retryDelay) { [weak self] in
                    MainActor.assumeIsolated { self?.readChange(completion) }
                }
                return
            }
            self.halfWriteRetries = 0
            self.lastHash = result.hash
            self.lastSize = result.size
            self.lastChangeAt = Date()
            self.lastSourcePath = result.sourcePath
            completion(.content(result))
        }
    }

    /// The next `readChange` reports the file's content even when its bytes
    /// are the same: what the resolver finds changed (a project folder given
    /// for the document), so the same text renders differently.
    public func forgetContent() { lastHash = nil }

    private func read(first: Bool = false, fenceLanguages: (@MainActor @Sendable ([String]) -> Void)? = nil,
                      _ completion: @escaping (ReadResult?) -> Void) {
        // Coalesce: if a parse is already running, queue the completion for
        // the follow-up read instead of queueing another full parse behind it.
        if readInFlight {
            readAgain = true
            pendingCompletions.append(completion)
            return
        }
        readInFlight = true
        parseCount += 1
        let url = self.url
        let resolver = self.resolver()
        let cache = self.cache
        let parser = self.parser
        parseQueue.async {
            var result: ReadResult?
            // Resolve first, then read that file: the path and the bytes always belong together.
            let source = RealPath.of(url.path)
            if let data = try? Data(contentsOf: URL(fileURLWithPath: source)) {
                let decoded = FileContent.decode(data)
                if let fenceLanguages {
                    let langs = FenceLanguages.scan(decoded.text)
                    if !langs.isEmpty { DispatchQueue.main.async { MainActor.assumeIsolated { fenceLanguages(langs) } } }
                }
                cache.beginGeneration()
                let doc = parser.parse(decoded.text, resolver: resolver, cache: cache)
                result = ReadResult(doc: doc, hash: XXHash64.hash(data), size: data.count, decoded: decoded, sourcePath: source)
            }
            let finished = result
            let done: @MainActor @Sendable () -> Void = { [weak self] in self?.finishRead(result: finished) }
            // The first read: as soon as the main thread, making the window, can take it.
            if first { MainHandoff.post(done) } else { DispatchQueue.main.async { MainActor.assumeIsolated { done() } } }
        }
        // The initiating completion waits for this read like any other.
        pendingCompletions.append(completion)
    }

    private func finishRead(result: ReadResult?) {
        readInFlight = false
        if readAgain {
            // The file changed while we were parsing: re-read from disk, and
            // queued completions wait for that fresher result.
            readAgain = false
            read { [weak self] result in self?.drainCompletions(with: result) }
            return
        }
        drainCompletions(with: result)
    }

    private func drainCompletions(with result: ReadResult?) {
        let completions = pendingCompletions
        pendingCompletions = []
        for c in completions { c(result) }
    }
}
