# Design notes

Readout has one job: make long, frequently rewritten Markdown from AI agents comfortable to read.

## Pipeline

1. **Watch.** An FSEvents stream on the file's parent directory, with file-level events.
   - Agents usually write a temporary file and rename it over the target, which breaks watchers that hold a file descriptor; watching the directory survives that.
   - Changes are debounced (80 ms trailing, at most 400 ms during continuous writes).
   - Half-written files (empty, sharply shrunk within a second of the last write, or ending mid UTF-8 sequence) are retried before rendering.
2. **Parse.** cmark-gfm via swift-markdown, off the main thread.
   - Inline math is protected from Markdown parsing first.
   - Emphasis follows the CJK-friendly amendment (markdown-cjk-friendly): `**注意：**这里` is bold. Where it decides differently from CommonMark (next to CJK characters, CJK punctuation and variation selectors only), the same pass puts an invisible marker beside the `*` or `_` run so cmark decides as the amendment does, and the renderer removes the markers.
   - A line break between two wide CJK characters (not Hangul) renders as nothing, not a space.
   - The document becomes a flat list of blocks: top-level nodes, with every top-level list item as its own block.
   - Rendered HTML per block is cached by exact source and context, so a re-parse only renders blocks that changed.
3. **Fingerprint.** Each block has a fingerprint of its normalized source: trailing whitespace and blank-line runs removed, list markers unified, ordered-list numbers and checkbox state excluded (agents renumber lists and tick boxes; neither is a content change).
4. **Diff.** Myers diff on fingerprints finds unchanged blocks.
   - Between unchanged blocks, deletions and insertions are paired into edits by token-bigram Jaccard similarity (characters for CJK, words otherwise), keeping order.
   - A one-for-one replacement of the same block kind is always treated as an edit. So is a block being streamed in that grew, split into several or became a table or code once complete:
     - a block whose text is the start of (or almost all contained in) a new block of the same kind;
     - a paragraph whose text starts a new block of another kind.
   - What is left between two unchanged blocks is paired by place, nearest first, when a quarter of the text is shared: an edited sentence is an edit, not a removal and an insertion.
   - A short last block (`1.`, `- [ ]`, `|`) whose text is in the new block starting on its line was half written and is not reported removed.
   - If less than 20% of the document survives, counting blocks edited but alike, it is treated as rewritten: every block not kept is marked new, against what was read. When a count of shared fingerprints shows that, the alignment is not computed at all.
   - Myers' work is bounded: when the differing middle of two long versions is far apart, it is anchored on blocks that occur once in each (patience diff) and the gaps are diffed the same way. A gap of repeated blocks only is aligned by occurrence, greedily or run by run, whichever keeps most.
5. **Identity.** Blocks carry a session-stable slot. Unchanged and edited blocks keep their slot; inserted blocks get a new one. The web view only ever receives insert / replace / remove operations keyed by slot.
6. **Anchor.** Before a patch, the renderer records the first visible block and the offset into it; after applying, it restores that in the same frame. An edited anchor block restores by its line: the text at the top of the window is found again in the new text. The selection, open disclosures and sideways scrolling in a refilled block are put back the same way (`keep.js`). A ResizeObserver compensates for blocks above the viewport that change height later (diagrams, math, images).

## Change marks

Marks are relative to what you have read, not to the previous write. A block counts as read once at least half of it has been visible for 800 ms while the window is focused. An edit starts that again. Its mark stays while it is on screen and goes once it has left (or, 8 s later, when something else changes: a page that fits its window never scrolls).

The bar stands beside the lines that changed. The app sends where each edited block's source changed (`Mark.at`); the page finds those words in the block as rendered and measures their lines (`lines.js`), a table by row. A block with more than 60% changed, a formula, a diagram, or a change that shows in no words keeps a bar down its whole side.

N goes to the next change and shows nothing more; D, or a click on the bar, shows the words.

### The baseline

The baseline is what you have read:

- the current version of every read block;
- the version last read of a block with an unread edit;
- no unread insertions;
- the blocks of unread deletions as last read, where they were.

When nothing is unread, that is the current version. Opening the file against it marks exactly what was still unread (the blocks of unread deletions stay removed and take no part in the alignment), so changes read before quitting stay read.

### Storage

The baseline is stored per file and survives restarts. The record holds:

- fingerprints;
- a similarity excerpt capped at 500 characters per block;
- the whole text of longer blocks;
- the block's source where it differs from the normalized text;
- a flag on blocks of unread deletions.

Some older records are not read:

- a record saved before 3.6 (no block sources);
- one saved by 3.6–3.9 that still carries a block last read before 3.6 (a change left unread since then).

Since 4.0 such a file opens as if it were new, once, and its next save replaces the record. Scroll-only position saves never rewrite an unchanged baseline.

### Word-level comparison

An edited block carries a word-level comparison with its text as last read (`WordDiff`):

- **Input:** the Markdown source of both versions (list markers, numbers and checkboxes as written, trailing white space left out).
- **Tokens:** CJK characters, letter and digit runs, white space and single punctuation.
- **Comparison:** Myers after cutting the shared start and end; long middles are compared line by line first, then word by word inside changed lines.
- **Folding:** a short unchanged run between two changes is folded into them so a rewritten phrase reads as one deletion and one insertion.

Clicking the block's edit mark shows it under the block. Removed blocks show their whole source.

## Rendering

The page is a single WKWebView served from a custom `readout://` scheme. KaTeX and Mermaid load only when a document needs them. The next window is made ahead (`WebViewPool`): a page loaded and warmed up once the last one has painted, then, when the reader's hands have been still a moment, the window around it (toolbar, outline, title bar). An open gives it its document (`ReaderWindowController.open`); asked for sooner, it takes the page alone, or makes both. The file is read and parsed while the window is made, and the page is given the document before the window shows (`MainHandoff`).

### Diagrams

Once a page with diagrams has painted, they are drawn ahead into the cache, the nearest to the reader first, one at a time while the page does not scroll (`drawAhead`, 24 at most); each is put in the page when it comes near. They are flat, as the page is: a fill and a hairline. A group's title stands at its top left over the lines that enter the group, which ran through it where Mermaid centres it.

### Long code

A listing of more than 40 lines shows its first 20 and a button for the rest (`foldLong`). Never a fence that may hold text (no language, `text`, `markdown`, `prompt`) or a drawing: those are read, not looked up. Never a block with an unread change, whose folded lines would count as read unseen; opened for one, it stays open. Any block past 3,000 lines shows 3,000 at most, for the page's sake. Copy, a selection that goes on past the fold, find and print use every line.

### Highlighting in the worker

Shiki (JavaScript regex engine) highlights code in a Web Worker (`web/src/hl-worker.js`), never on the page's main thread, and loads and compiles the grammars there too.

A code block asks the worker for its HTML once it is within four screens of the viewport (so that a reader scrolling fast finds it coloured):

- on screen first, then by how many screens away;
- raised as the reader comes nearer;
- no longer asked for when it falls out of reach before it arrives.

The worker highlights a block a part at a time: parts of about 20 ms, several to a turn of 40 ms, so a more urgent block waits 40 ms at most. It sends the lines a block shows on screen first and, for blocks up to 1,000 lines, each part after as it is done.

The page puts the HTML in place of the plain `<pre>` once the block is within a screen (sooner would only add elements for WebKit to restyle). The swap is:

- all that arrived since the last frame at once in the next one (one layout; what a hold waits for at once);
- byte for byte what highlighting it on the page gave;
- keeping the reader's selection in it.

A grammar registered while a block is half done (Shiki reloads those that embed it) starts that block again, so the HTML never depends on the order blocks were asked in.

A page whose worker cannot start runs the same highlighter itself, a part a task. The worker cannot start when one could not be made, it failed, or it has not said it is running within 2 s. Quick Look's log says which one served a preview.

### First paint and holds

What would paint code on screen before it is coloured waits for it instead, for 3 s at most. The waiting block goes first, ahead of the rest. A hold applies to:

- **A document's first paint.** The document is hidden meanwhile: nothing else of it is on screen yet. The code its first screen may show, by estimated heights, is asked for as its block is made, so the worker highlights it while the page lays the document out. A window that takes the spare page finds the worker started, Shiki loaded and the spare's grammars compiled.
- **A jump.** It scrolls once the lines where it lands are coloured.
- **Find landing in code.** Highlighting replaces the text it selects.

### The column

- **One tuned look.** No typography settings beyond the text size and the column's width (View ▸ Text Width).
- **The column follows the window** (4.2): the window less a margin each side of 5% of it (28 px at least), up to 80 em of the body text with Standard (about 1430 px at Actual Size, reached at about 1600 px) and with no limit with Wide. 4.0's 42.5 em column and 4.1's 50 em one each stopped at a fixed width and left a wide window mostly margin; the documents agents write are full of tables, code and paths, which want the room.
- **The text grows a little with the window:** the reader's size up to a 900 px window, 1.12 times it from 1332 px, smoothly between.
- **The lines open up with it too:** 1.65 in a 900 px window to 1.76 from 1440 px (Latin text; CJK keeps 1.8). The column is wide by the owner's choice, and a longer line needs more air for the eye to find the next one.
- **Wide code and tables use the room beside the column** once the column has stopped growing (Standard, in a window past about 1650 px): up to 96 em and never closer than 4 rem to the window's edge, and only when there are 2 rem at least to gain; code centred on the column, a table to the right only.
- **It is CSS alone** (the root font size, `clamp()` on the window width), so it is decided before the first paint, in Quick Look too, and costs a resize nothing beyond the reflow itself. The place the reader left (the same block, the same share of it at the top) is kept across any number of resizes.
- **Text size.** ⌘+ and ⌘− multiply the automatic size and ⌘0 returns to it. Code and tables scale with it, and diagrams' text follows ⌘+ and ⌘− (the reader's size, not the window's growth).
- **Narrow windows.** Below 560 px the margins are the 28 px gutters.

### The outline

A window wide enough for the outline beside a page that still has a 50 em column (`ReaderLayout.columnBesideOutline`; about 1130 px with a 220 px outline at Actual Size) shows the outline (the sidebar) by itself, and hides it once it no longer is (16 px of hysteresis, so a window resized across the point does not flicker). It is decided before the window shows, without animating, so the page lays out once and keeps the reader's place.

Show/Hide Sidebar against what the width calls for holds in that window (hidden in a wide window, it stays hidden however wide it gets) until the reader toggles it again; one that agrees gives the window back to its width. The choice is the window's own and is not kept (no setting, and 3.9's remembered Show Sidebar is gone): a new window starts from its width. Quick Look has no outline.

### Tables and inline code

In a table's cell an identifier is kept on one line only while the cells kept so leave a column of sentences room (about 40 characters together): otherwise the longest of them wrap as any text. An identifier of more than 32 characters may break after its slashes there (a `<wbr>` the page adds in table cells only, as 3.9 did: a path kept whole squeezed the column of sentences beside it).

Inline code sits in the sentence: 0.89 em, which puts SF Mono's x-height at about 0.9 of SF Pro's, on a faint tint of the text colour (a colour per theme), with padding that never changes the line height. Against punctuation (a comma after it, a bracket around it) that side keeps only a sliver of the padding: a quarter of the inline code in agents' documents stands before a comma or a full stop, and showed a loose gap there.

A table row with more cells than the table has columns loses nothing (`TableRows`): GFM ends a cell at a `|` inside a code span too and leaves out what is past the last column. Such a row is read again with those bars as text, and what is still past the last column ends its last cell.

A long path or identifier wraps as any text does and breaks anywhere only when it is wider than the column (`overflow-wrap`). ReadoutCore adds no break opportunities of its own in code or bare paths (only a long bare URL keeps 3.6's `<wbr>`).

These were each tried and each made scrolling, jumps, find or a theme change measurably slower in WebKit than 3.9 (same-runner A/B, #99):

- `<wbr>` after separators;
- a zero-width space;
- a soft hyphen;
- `font-size-adjust`;
- a `color-mix()` fill.

### Lead paragraphs and lists

A paragraph ending with a colon (`p.lead`) and the list under it read as one unit, the list close under it. At the top level the reader marks the paragraph when the next block is a list item (`lead-list`, decided again as the blocks next to it change), so the gap is the same where a chunk ends between them.

### Ids and the ro- namespace

Reader chrome element ids always use the `ro-` prefix (`ro-doc`, `ro-rail`, `ro-notice`, `ro-empty`); document content must never create ids in that namespace.

- `Slugger` escapes any slug starting with `ro-` or `mmd-` to `h-ro-…` / `h-mmd-…` (after de-duplication too: two "ro" headings give `ro` and `h-ro-1`).
- `HTML.sanitize` renames such ids and names in the document's own HTML the same way.
- A link written to the plain name still lands (`resolveFragment`).
- Mermaid removes any element with the id it draws with: diagrams are drawn as `ro-Mmd-N`, whose capital letter no slug has.
- Fragment/link resolution is scoped to the document container so it can never land on chrome.

## Privacy

### Content-Security-Policy

The page's Content-Security-Policy is the security boundary: it allows no `http:`/`https:` sources at all, so rendering a document can never send a network request no matter what markup it contains.

- `img-src` and `media-src` cover only `readout:`, `self`, `data:`, `blob:`.
- `connect-src` is `'none'`.
- `worker-src 'self'` allows the one worker, the highlighter, from the app's own files (`readout://app/hl-worker.js`) and nothing else: no `blob:` or `data:` worker, no other `readout:` host.

A worker does not take the page's policy but the one its script is served with (WebKit lets a worker with none fetch what the page's `connect-src` forbids). So the scheme handler serves `hl-worker.js` with `default-src 'none'; script-src 'self'`: it loads its modules from the app's files and can make no request. It receives code as text and returns HTML; rendering still sends no network request.

`HTML.sanitize`/`gateRemoteMedia` is UX only — it turns common remote `<img>`/Markdown images into click-to-load placeholders.

### Remote images

Clicking an image placeholder posts `loadRemote`; the App downloads it with `RemoteFetcher` (ReadoutCore):

- an ephemeral, cookie-free `URLSession`;
- a 15 s timeout;
- public hosts only, checked before the request and on every redirect;
- status, `image/*` and `Content-Length` checked on the headers before any body is accepted;
- the 20 MB cap counted while streaming, so an oversized body is cancelled as soon as it passes the cap.

These hosts are refused:

- loopback, link-local, private and unique-local literals;
- local and single-label names;
- non-canonical numeric hosts.

Every address a name resolves to must be public. A name that changes its answer between that check and the connection is the accepted residual risk.

Bytes are kept in a 100 MB least-recently-used cache and served back over `readout://remote/<token>`. The cache remembers which address each image came from: while its bytes are kept, every page is told (`remoteKnown`) and draws that address from them whenever its block is drawn again, with no click and no request. One click on a placeholder makes the host's other placeholders offer to load them all.

Video/audio placeholders open externally instead of proxying. Quick Look never enables remote loading and shows placeholders only.

### Links and local files

Links never run anything.

- A link to a local file the system would run, install or follow elsewhere is shown in Finder instead of opened (`LinkTarget.runsWhenOpened`): an application or other bundle, a script, an installer or disk image, a location file, an executable with no document extension.
- A link out of the document opens only for `http`, `https` and `mailto` (`LinkTarget.isSafeExternalScheme`). Any other scheme (an app's own, which may act on what it is given) is refused with a notice.

Local images are served only when they are regular files, read off the main thread (a FIFO or a slow volume never stalls the page or the parse: `ImageSize.read` opens without blocking and checks the file's type first).

### The git subprocess

This is the one subprocess besides the editor (`xed`), and it runs only when the reader chooses **View ▸ Compare with Last Commit**: opening a file never runs git (3.7–5.2 ran it on the first open of a file in a repository, which held up that open's first paint and let a folder made for it run a command). For a Markdown file that lies in a git repository (a `.git` folder or file at or above it) it runs `git show HEAD:./<name>` in the file's folder, and the document is marked against that commit ("Changes since the last commit"); ⌘Z brings back what was read (`GitBaseline`, `CommitBaseline`).

- It runs only when `xcode-select -p` names an existing developer folder and `/usr/bin/git` exists (the `/usr/bin/git` shim would otherwise offer to install the command line tools).
- It runs off the main thread, with a 1.5 s hard timeout and a 5 MB cap on its output.
- Untracked files (git fails), Git LFS pointers and binary content are not compared (the notice says so), and files outside a repository never start it.
- Nothing is written to the repository, nothing leaves the Mac and nothing the repository names is run: `GIT_NO_LAZY_FETCH=1` and `GIT_ALLOW_PROTOCOL=none` keep git to the local object store (a partial clone would otherwise fetch a missing blob from its remote, and a remote can be a command: `ext::`), with `GIT_TERMINAL_PROMPT=0` and `GIT_OPTIONAL_LOCKS=0`.

## Focus and resume

### Window subtitle

The window subtitle shows:

- the file's status when there is one (deleted, could not be read, decoded as another encoding);
- else task progress when the document has task lists;
- otherwise nothing in a window that shows a tab bar: there the tab's tooltip shows the file's path (`~` for the home folder).

A window without a tab bar (System Settings' default "Prefer tabs: In Full Screen" opens documents in windows of their own) has no tab tooltip, so its subtitle shows the file's folder, and two `plan.md` windows differ in the title bar and the Window menu. The subtitle follows when the window joins or leaves tabs.

### Toolbar and commands

The toolbar holds the sidebar button, a next-change button shown only while something is unread, and the find field. The column's width is View ▸ Text Width, Standard or Wide (Rendering).

- **Mark All as Read (⌘K)** is undoable (⌘Z, five levels): the document is shown again against the baseline from before, as reopening the window would show it. While the file is momentarily empty (an agent truncating before it writes) Undo waits.
- **Copy Link to Section**, in a heading's context menu, copies a `path#anchor` link to the section.

### Back and Forward

⌘[ goes back to where a jump left from (a link in the document, the outline, a footnote, the ends, Find, N), ⌘] forward again (`back.js`). Going through several changes or matches is one jump, unless the reader scrolled in between.

### Resume

The saved reading position is excerpt-anchored: the first 120 characters of the top block are stored alongside the baseline, so resume survives block-index shifts from agent edits. A position saved without an excerpt, before 3.0, is not used.
