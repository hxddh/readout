// Readout renderer: applies block patches from the native side, keeps the reading position
// stable, shows unread changes, and renders code, math and diagrams lazily
// (web/src/reader/, a module each). This module: links, keys, copy, the native API.
import * as hl from './highlight.js';
import { doc, root, slots, post, smooth, mergeStrings, enableQuicklook, pageTheme, trace, traceEntries, onKeptScroll, setWindowKey, firstTimings, heartbeat } from './reader/core.js';
import { captureAnchor, restoreAnchor, anchorMiss, resolveFragment, scrollToElement, keepPlace, holdPlace, rebaselineHeights, atBottom, atEnd, pinLanding, aimAt, AIM_MS } from './reader/anchor.js';
import { apply as applyPatch, showNotice, hideNotice, noticeMaybeSeen, restedAtEnd } from './reader/patch.js';
import { jump, markAllRead, toggleDiff, toggleDiffInView, closePopups, noteLanding, restartDwell, marksHeld, pulse } from './reader/marks.js';
import { chunksHeld } from './reader/chunks.js';
import { scheduleRail } from './reader/rail.js';
import { relabelButtons, setCodeWrap, measureTables, lazyHeld } from './reader/enhance.js';
import { highlightAll, printingOver, unfold } from './reader/code.js';
import { rerenderMermaid, renderAllMermaid, setPrintDiagrams, diagramWork } from './reader/mermaid.js';
import { remoteReady, remoteFailed, remoteKnown, staticRemoteImages } from './reader/remote.js';
import { reportActiveHeading, pinActiveHeading } from './reader/heading.js';
import { markdownOf, htmlOf, inDocument, blocksIn, sources, definitionsUsed, partIn } from './reader/copy.js';
// When this script ran, since the page started (SmokeTest: cold_page_script_at_ms).
firstTimings.script_at = Math.round(performance.now());
// The longest the page's main thread went without a turn until its first
// paint was reported (SmokeTest: cold_page_gap_ms, cold_page_gap_at_ms).
heartbeat();
import { find, findEnd } from './reader/find.js';
import { leaving, travel } from './reader/back.js';

// ---------------------------------------------------------------- Links & keys

function openPath(path) {
  post({ type: 'openPath', path: path.dataset.path, line: +path.dataset.line || 0, column: +path.dataset.col || 0 });
}

doc.addEventListener('click', ev => {
  const path = ev.target.closest('code.path-link');
  if (path) {
    ev.preventDefault();
    openPath(path);
    return;
  }
  // A diagram's own links too (Mermaid's `click A href "…"` draws an SVG
  // <a xlink:href>): the page itself never follows a link.
  const a = ev.target.closest('a');
  const href = a && (a.getAttribute('href') ?? a.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
  if (href == null) return;
  ev.preventDefault();
  if (href.startsWith('#')) {
    const target = resolveFragment(href);
    if (!target) return;
    // Footnotes and their back-references land mid-screen and show where.
    const note = a.matches('[data-footnote-ref], [data-footnote-backref]');
    leaving();
    scrollToElement(target, { center: note });
    noteLanding(target);
    if (note) pulse(target.closest('li, sup') || target);
    return;
  }
  post({ type: 'open', href });
});

// ---------------------------------------------------------------- Copy

// ⌘C, Edit ▸ Copy and the context menu's Copy: the selection as Markdown in
// plain text (an agent's prompt, a terminal, an editor) and as clean HTML in
// rich text (copy.js). A selection inside an open comparison or removed-text
// panel copies as the browser copies it.
const RICH_LIMIT = 100_000;
function fillClipboard(data) {
  const sel = getSelection();
  if (!data || !sel || sel.isCollapsed || !sel.rangeCount) return false;
  // Edit ▸ Select All selects the whole page: only the document is copied.
  const range = inDocument(sel.getRangeAt(0));
  const text = range && markdownOf(range);
  if (text == null) return false;
  data.setData('text/plain', text);
  // Rich text costs WebKit about 1.5 s a megabyte to take (it sanitizes it; Linux CI box):
  // past RICH_LIMIT the selection goes as Markdown only, which rich apps paste as text.
  if (text.length <= RICH_LIMIT) data.setData('text/html', htmlOf(range));
  return true;
}
document.addEventListener('copy', ev => { if (fillClipboard(ev.clipboardData)) ev.preventDefault(); });
// Dragging the selection into a terminal or an editor drops the same Markdown.
document.addEventListener('dragstart', ev => {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || ev.target.nodeType !== Node.TEXT_NODE && !sel.containsNode(ev.target, true)) return;
  fillClipboard(ev.dataTransfer);
});

// ---------------------------------------------------------------- Copy as Quote

// Edit ▸ Copy as Quote quotes the blocks the selection touches, whole (the
// app has their Markdown source): the page says which, and whether there is
// anything to quote (the menu item is enabled while there is). With no text
// selected, the block the keyboard is on (where N, a rail tick or Tab went),
// so "N, then Copy as Quote" needs no mouse.
let hadSelection = 'false/false';
const textSelected = () => {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !doc.contains(sel.anchorNode)) return false;
  // Asked on every selectionchange: a drag across a large document would
  // copy all of it to a string each time. Text at either end decides at once.
  const r = sel.getRangeAt(0), a = r.startContainer, b = r.endContainer;
  if (a.nodeType === Node.TEXT_NODE && /\S/.test(a.data.slice(r.startOffset, a === b ? r.endOffset : undefined))) return true;
  if (a === b && a.nodeType === Node.TEXT_NODE) return false;
  if (b.nodeType === Node.TEXT_NODE && /\S/.test(b.data.slice(0, r.endOffset))) return true;
  return sel.toString().trim() !== '';
};
const focusedBlock = () => {
  const a = document.activeElement;
  return a && doc.contains(a) ? a.closest('#ro-doc > .chunk > .blk[data-slot]') : null;
};
// `has`: text is selected (the context menu's Copy as Quote); `focused`: a
// block has the keyboard's focus (Edit ▸ Copy as Quote quotes it when no text
// is selected; a right click elsewhere does not move the focus).
function reportSelection() {
  const has = textSelected(), focused = !!focusedBlock();
  const state = `${has}/${focused}`;
  if (state !== hadSelection) { hadSelection = state; post({ type: 'selection', has, focused }); }
}
document.addEventListener('selectionchange', reportSelection);
doc.addEventListener('focusin', reportSelection);
// Focus leaving goes through the body first: decide once it has landed.
doc.addEventListener('focusout', () => setTimeout(reportSelection, 0));

/**
 * The slots of the blocks the selection touches, in document order (no
 * text selected: the block with the keyboard's focus, if any). A
 * selection that ends right at the start of the next block (a triple
 * click) or begins at the very end of one does not take that block in;
 * blocks without text (a rule, an image) between selected ones do count.
 */
function selectedSlots() {
  const sel = getSelection();
  if (!textSelected()) { const b = focusedBlock(); return b ? [+b.dataset.slot] : []; }
  const out = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = inDocument(sel.getRangeAt(i));
    if (!r) continue;
    const touched = blocksIn(r);
    const hasText = e => partIn(r, e).toString().trim() !== '';
    while (touched.length && !hasText(touched[0])) touched.shift();
    while (touched.length && !hasText(touched[touched.length - 1])) touched.pop();
    for (const e of touched) out.push(+e.dataset.slot);
  }
  return [...new Set(out)];
}

/**
 * Copy as Quote (the app quotes the blocks' source): the slots of the
 * blocks the selection touches, and the link definitions those blocks use,
 * as ⌘C appends them.
 */
function quoteSelection() {
  const s = selectedSlots();
  return { slots: s, links: definitionsUsed(s.map(k => sources.get(slots.get(k)) ?? '').join('\n\n')) };
}

// j and k scroll as far as the arrow keys do; smoothly, as change jumps do (smooth).
const LINE_STEP = 40;   // WebKit's arrow-key step (macOS)

/**
 * To the very top or end. In a large document the blocks around the place it
 * lands are laid out over the next frames and move the end: it aims again as
 * they get their real heights, unless the reader scrolled away meanwhile.
 */
let edge = null;   // {end, y}: where the last aim left the page
onKeptScroll(dy => { if (edge) edge.y += dy; });
function scrollToEdge(end) {
  const se = document.scrollingElement;
  const mine = edge = { end, y: 0 };
  const aim = () => { window.scrollTo(0, end ? se.scrollHeight : 0); mine.y = se.scrollTop; noteLanding(); };
  leaving();
  aim();
  const until = performance.now() + AIM_MS;
  const reaim = () => {
    // Moved from where it was left, other than by the end coming closer (a
    // page growing shorter holds the reader at its end): the reader scrolled.
    if (edge !== mine || (Math.abs(se.scrollTop - mine.y) > 2 && !(end && atEnd()))) return;
    aim();
    if (performance.now() < until) requestAnimationFrame(reaim);
  };
  requestAnimationFrame(reaim);
}

document.addEventListener('keydown', ev => {
  if (ev.target.closest && ev.target.closest('input, textarea')) return;
  // A path in a code span is a link: Return or Space opens it.
  const path = ev.target.closest && ev.target.closest('code.path-link');
  if (path && (ev.key === 'Enter' || ev.key === ' ') && !ev.metaKey && !ev.ctrlKey && !ev.altKey) { ev.preventDefault(); openPath(path); return; }
  if (ev.key === 'Escape') { if (closePopups()) ev.preventDefault(); return; }
  if (ev.ctrlKey || ev.altKey) return;
  // End / Home, and Command-Down / Command-Up.
  const toEnd = ev.metaKey ? { ArrowDown: true, ArrowUp: false }[ev.key] : { End: true, Home: false }[ev.key];
  if (toEnd !== undefined && !ev.shiftKey) { scrollToEdge(toEnd); ev.preventDefault(); return; }
  if (ev.metaKey) return;
  // Letters by their key whatever the case (Caps Lock), Shift by the modifier.
  const key = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  if (key === 'n') { jump(ev.shiftKey ? -1 : 1); ev.preventDefault(); }
  else if (key === 'j' || key === 'k') { window.scrollBy({ top: key === 'j' ? LINE_STEP : -LINE_STEP, behavior: smooth() ? 'smooth' : 'auto' }); ev.preventDefault(); }
  else if (key === 'g') { scrollToEdge(ev.shiftKey); ev.preventDefault(); }
  else if (key === 'd' && !ev.shiftKey) { toggleDiffInView(); }
});

// ---------------------------------------------------------------- Scroll reporting (TOC sync, saved position)

let followAnchor = null;
let scrollQueued = false;
window.addEventListener('scroll', () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    reportActiveHeading();
    clearTimeout(followAnchor);
    followAnchor = setTimeout(() => post({ type: 'anchor', anchor: captureAnchor() }), 400);
    // Not the scroll that put the place back at the end of a resize: the page is where it settled.
    if (!resizeAnchor && !(settledAnchor && Math.abs(document.scrollingElement.scrollTop - settledY) <= 1)) settle();
  });
}, { passive: true });

// ---------------------------------------------------------------- Window resize

// By the time a resize event arrives the page already has its new width, so
// the place to keep is the one captured while the reader last sat still
// (and whether they sat at the end, following the live tail: they stay there).
// It is only that place while the page is still where it was: a scroll the
// scroll handler has not seen yet (resize events run before scroll events in
// a frame, so a scroll made just before the window resized, by the app or a
// script) makes it stale, and the place is taken now instead.
let settledAnchor = null;
let settledBottom = false;
let settledY = 0;
let settleTimer = null;
function settle() {
  settledAnchor = null;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    settledAnchor = captureAnchor(); settledBottom = atBottom(); settledY = document.scrollingElement.scrollTop;
    if (settledBottom) restedAtEnd();   // following the end from here on
  }, 100);
}

let resizeAnchor = null;
let resizeBottom = false;
let resizeEnd = null;
window.addEventListener('resize', () => {
  if (!resizeAnchor) {
    // Moved since it settled, other than by a shorter page being clamped to its new end.
    const se = document.scrollingElement;
    const clamped = se.scrollTop < settledY && atEnd();
    const settled = settledAnchor && (Math.abs(se.scrollTop - settledY) <= 1 || clamped) ? settledAnchor : null;
    resizeBottom = settled ? settledBottom : atBottom();
    resizeAnchor = settled || captureAnchor();
  }
  if (!resizeAnchor) return;
  const hold = () => {
    trace('resize', { slot: resizeAnchor.slot, bottom: resizeBottom, w: innerWidth, h: innerHeight });
    holdPlace(resizeAnchor, resizeBottom, true);
    rebaselineHeights();
  };
  hold();
  clearTimeout(resizeEnd);
  // The place stays the one the reader left, not one taken again after each
  // resize: the text grows with the window, so every resize reflows the page,
  // and a place taken again each time would carry its rounding (a scroll lands
  // on whole pixels) from one resize to the next.
  resizeEnd = setTimeout(() => {
    hold();
    const se = document.scrollingElement;
    settledAnchor = resizeAnchor; settledBottom = resizeBottom; settledY = se.scrollTop;
    clearTimeout(settleTimer);
    resizeAnchor = null;
  }, 200);
});

function apply(p) {
  applyPatch(p);
  if (!resizeAnchor) settle();
  // A patch can remove the focused block (a reset removes them all) without
  // a focusout: what there is to quote is said again (posted only if it changed).
  reportSelection();
}

// ---------------------------------------------------------------- Native API

function setAppearance(o) {
  const t0 = performance.now();
  // The highlighter starts with the first appearance (or the app's warm-up),
  // which tells Quick Look apart: a preview loads only the grammars it shows.
  hl.startSoon(o.mode === 'quicklook');
  if (o.dark !== undefined) {
    const t = o.dark ? 'dark' : 'light';
    if (root.dataset.theme !== t) {
      keepPlace(() => {
        root.dataset.theme = t;
        rerenderMermaid();
      });
    }
  }
  if (o.accent) {
    root.style.setProperty('--accent', o.accent);
    root.style.setProperty('--accent-soft', `color-mix(in srgb, ${o.accent} ${pageTheme() === 'dark' ? 18 : 12}%, transparent)`);
  }
  // Type size reflows every block, the one being read included. (The
  // column's width follows the type size by itself: reader.css.)
  if (o.fontSize && root.style.getPropertyValue('--fs') !== String(o.fontSize)) {
    const anchor = captureAnchor(), bottom = atBottom();
    keepPlace(() => {
      root.style.setProperty('--fs', String(o.fontSize));
      measureTables();   // the column decides which tables scroll
    }, { ratio: true, anchor, bottom });
    // Diagram text follows the reading size. A diagram in view is drawn
    // again a moment later at its new size: the reader keeps the same place
    // through that too, unless they have scrolled since.
    const y = document.scrollingElement.scrollTop;
    rerenderMermaid().then(() => {
      if (document.scrollingElement.scrollTop !== y) return;
      holdPlace(anchor, bottom, true);
      rebaselineHeights();
    });
  }
  // The column's width (View ▸ Text Width) reflows every block too.
  const width = o.textWidth === 'wide' ? 'wide' : o.textWidth ? 'standard' : null;
  if (width && (root.dataset.width || 'standard') !== width) {
    keepPlace(() => {
      if (width === 'wide') root.dataset.width = 'wide'; else delete root.dataset.width;
      measureTables();
    }, { ratio: true });
  }
  if (o.strings) {
    mergeStrings(o.strings);
    relabelButtons();
  }
  if (o.codeWrap !== undefined) setCodeWrap(!!o.codeWrap);
  if (o.mode === 'quicklook') { enableQuicklook(); staticRemoteImages(); }
  scheduleRail();
  if (!resizeAnchor) settle();
  firstTimings.setAppearance ??= Math.round(performance.now() - t0);
}

/**
 * The TOC's jump to a section: its heading 16 px from the top. The TOC
 * shows that section as the current one until the reader scrolls (the line
 * the current heading is read at lies lower, and a document ending soon
 * after cannot bring the heading up there).
 */
function scrollToSlot(slot) {
  const el = slots.get(slot);
  if (!el) return;
  leaving();
  // (What shows above it: room for the chunk before to be laid out if it shows.)
  aimAt(el, () => el.getBoundingClientRect().top - 16, () => { pinActiveHeading(slot); noteLanding(el); pinLanding(el); }, 16);
}

function scrollToAnchor(a) {
  if (!a) return;
  trace('scrollToAnchor', { slot: a.slot, offset: Math.round(a.offset) });
  // A jump to the block's place (aimAt: in a chunk not laid out yet, it is
  // aimed at again once the chunk is); a block gone, its neighbours'.
  const el = slots.get(a.slot);
  // Left past what a folded code block shows (the reader had unfolded it): shown whole again.
  const fold = el?.querySelector(':scope > .code-block[data-folded]');
  if (fold && a.offset > el.getBoundingClientRect().height) unfold(fold);
  if (el) aimAt(el, () => anchorMiss(a, new Set()), () => pinLanding(el));
  else restoreAnchor(a, new Set());
  // The place is right now, with every block at its height now: a change
  // the resize observer has yet to report (a table measured, and wrapped
  // again, in this frame, before this restore) is not made up for again.
  // (The app restores a refill's place in the frame after it: made up for
  // twice, the place moved by the table's change, 42 px in the smoke.)
  rebaselineHeights();
}

function scrollToFragment(o) {
  const target = resolveFragment(o && o.fragment);
  if (target) { leaving(); scrollToElement(target, { gap: 16 }); noteLanding(target); reportActiveHeading(); }
}

window.readout = {
  apply,
  setAppearance,
  scrollToSlot,
  scrollToAnchor,
  scrollToFragment,
  captureAnchor,
  trace: traceEntries,
  lazyHeld: () => ({ ...lazyHeld(), ...chunksHeld(), ...marksHeld() }),
  diagramWork,
  firstTimings: () => ({ ...firstTimings, worker_ready: hl.readyTime(), highlighter: hl.engineName(),
    work: firstTimings.work && Object.fromEntries(Object.entries(firstTimings.work).map(([k, v]) => [k, Math.round(v)])) }),
  // Where code is highlighted: 'worker', 'page' where a worker cannot run, 'starting' (Quick Look's log).
  highlighter: () => hl.engineName(),
  // Tests: the grammars the highlighter has registered (a 'readout-hl-langs' mark).
  loadedLangs: () => hl.loadedLangs(),
  // The find field (⌘F, ⌘G, Return): the next or previous match, and the find bar closed.
  find,
  findEnd,
  preparePrint,
  nextChange: () => jump(1),
  previousChange: () => jump(-1),
  // Go ▸ Back and Forward: to where a jump left from.
  back: () => travel(-1, scrollToAnchor),
  forward: () => travel(1, scrollToAnchor),
  // N went on from another document with nothing unread left: to this one's first change.
  firstChange: () => jump(1, true),
  selectedSlots,
  quoteSelection,
  // A passing note above the document ("Marked against the last commit").
  notice: text => { if (text) showNotice(String(text)); },
  // The app's notice no longer holds (Compare with Last Commit undone): gone now, if it is the one showing.
  hideNotice: text => hideNotice(String(text ?? '')),
  // The window is key (or no longer): focus in its outline or find field is still the reader reading.
  setWindowKey: on => { setWindowKey(on); if (on) { restartDwell(); noticeMaybeSeen(); } },
  markAllRead,
  toggleDiff,
  // View ▸ Show What Changed: what D does.
  toggleDiffInView,
  remoteReady,
  remoteFailed,
  remoteKnown,
  warm: () => { warmText(); return hl.warm(); },
  // The fence languages of the document being parsed (before its apply).
  prepare: langs => hl.prepareLangs(langs),
};

/**
 * The spare page lays out, once and out of sight, text in each of the
 * page's fonts and scripts (body and code, bold and italic, Han and kana
 * and Hangul, the Chinese punctuation face), so a warm open's first layout
 * finds the fonts and their fallbacks already made: a fresh WebContent
 * process makes each the first time it lays one out (CTFontCreateWith...
 * under the first apply's layout, 5.0 profiling).
 */
function warmText() {
  if (warmText.done) return;
  warmText.done = true;
  const t0 = performance.now();
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = 'position:absolute;left:-10000px;top:0;width:40rem;visibility:hidden;pointer-events:none';
  const latin = 'Readout 0123456789 — “quotes” … ‘a’ (x) [y] {z} & % # @ ✓ → ←';
  const cjk = '中文排版，“引号”——省略…《书名》 日本語のかなカナ 한국어 문장';
  el.innerHTML = [1, 1.25, 1.6, 2].map(em =>
    `<p style="font-family:var(--font);font-size:${em}rem">${latin} <b>${latin}</b> <i>${latin}</i> <b><i>bold italic</i></b> ${cjk} <b>${cjk}</b></p>`).join('') +
    `<p lang="zh" style="font-family:ro-zh-punct,var(--font)">${cjk} <b>${cjk}</b></p>` +
    `<pre style="font-family:var(--mono);font-size:var(--fs-code)">const x = 1; // ${latin} <b>bold</b> <i>italic</i> ${cjk}</pre>` +
    `<p style="font-family:var(--mono);font-size:0.89em">code span ${latin}</p>`;
  document.body.appendChild(el);
  void el.offsetHeight;
  el.remove();
  // How long it took, page time (SmokeTest: in warm_page_ms).
  firstTimings.warm_text = Math.round(performance.now() - t0);
}

post({ type: 'ready' });

// ---------------------------------------------------------------- Printing

/**
 * Called by the app before it prints: draws every diagram and highlights
 * every code block, wherever they are (they are otherwise done lazily, near
 * the viewport), diagrams in the light theme paper prints in. Resolves when
 * done, or after a few seconds regardless. afterprint draws them back.
 */
async function preparePrint() {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const deadline = performance.now() + 8000;
  setPrintDiagrams(true);
  highlightAll();
  await Promise.race([renderAllMermaid(), wait(8000)]);
  // Code whose grammar is still loading is highlighted when it arrives.
  while (doc.querySelector('.code-block[data-hl="pending"]') && performance.now() < deadline) await wait(50);
  // The app prints right away; should printing not begin, the diagrams go
  // back to the page's theme.
  clearTimeout(printFallback);
  printFallback = setTimeout(() => { setPrintDiagrams(false); keepPlace(printingOver); }, 5000);
  return true;
}
let printFallback = null;

// Printing shows the whole document: folded <details> open, all code
// highlighted; afterwards the screen is as it was.
let printOpened = [];
let printAnchor = null;
// Unfolding and refolding are not content changes: heights are re-baselined
// before the place is restored, so the resize compensator does not move the
// reader a second time.
window.addEventListener('beforeprint', () => {
  printAnchor = captureAnchor();
  printOpened = [...document.querySelectorAll('#ro-doc details:not([open])')];
  printOpened.forEach(d => { d.open = true; });
  clearTimeout(printFallback);
  setPrintDiagrams(true);
  highlightAll();
  if (printAnchor) keepPlace(() => {}, { anchor: printAnchor, bottom: false });
  else rebaselineHeights();
});
window.addEventListener('afterprint', () => {
  printOpened.forEach(d => { d.open = false; });
  printOpened = [];
  setPrintDiagrams(false);   // redrawn in the page's theme, in place (from the cache)
  printingOver();
  if (printAnchor) keepPlace(() => {}, { anchor: printAnchor, bottom: false });
  else rebaselineHeights();
  printAnchor = null;
});
