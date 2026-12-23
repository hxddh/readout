// Unread changes: block marks and deletion markers, read detection, jumping
// between changes.
import { doc, slots, strings, quicklook, post, inViewport, onKeptScroll, focused, isChunk, firstItem, nextItem, prevItem, precedes, smooth } from './core.js';
import { place, unplace, roughRect, itemsChanged, noteNext } from './chunks.js';
import { keepPlace, atBottom, fitsOnScreen, pinLanding, aimAt } from './anchor.js';
import { scheduleRail } from './rail.js';
import { markLines, clearLines, forgetLines, firstChange } from './lines.js';
import { leaving } from './back.js';

let marked = new Map();   // slot -> kind (unread)
const classed = new Map(); // slot -> the mark its block carries (unread, or read and still on screen)
const delMarks = new Map(); // deletion id -> its marker
let unreadOrder = null;    // the unread elements in document order (null: not worked out since the last patch)
const diffOf = new Map();   // slot -> word-level comparison HTML of an edited block ("" = no earlier text)
const openDiffs = new Set(); // slots whose comparison is shown
const previewOf = new Map(); // deletion id -> removed text (each patch sends it once)
const readTimers = new Map();
const lingering = new Map(); // read element whose mark is still on screen -> when it was read

/** `following`: the reader follows the end an agent writes. */
export function renderMarks(marks, deletions, reset = false, following = false) {
  const now = performance.now();
  // Comparisons and removed texts arrive once; later patches leave them out.
  if (reset) { diffOf.clear(); previewOf.clear(); arrivals.clear(); lingering.clear(); leaveObserver.disconnect(); }
  unreadOrder = null;
  if (quicklook) return;
  const next = new Map();
  for (const m of marks) if (slots.has(m.slot)) next.set(m.slot, m);
  // Only blocks whose mark changed are touched: a patch to a large document
  // restyles none of the others (and searches none of them out).
  for (const [slot, kind] of classed) {
    const el = slots.get(slot);
    if (el && next.get(slot)?.kind === kind) continue;
    // Read, and its mark still on screen: it goes once that has left (or
    // makes way for what changes now, if it was read a while ago).
    if (el && !next.has(slot) && lingering.has(el) && el.classList.contains(`m-${kind}`)) { lingerOn(el, now); continue; }
    classed.delete(slot);
    if (!el) continue;
    clearMark(el);
    if (!next.has(slot)) { disarmRead(el); unwatchRead(el); }
  }
  const before = marked;
  marked = new Map();
  for (const [slot, m] of next) {
    const el = slots.get(slot);
    const cls = `m-${m.kind}`;
    // Read a while ago, and marked again (Undo of Mark All as Read, a
    // comparison with the last commit): unread.
    const again = lingering.has(el) && now - lingering.get(el) > FADE_MS;
    // (A replaced block lost its classes: it gets them again.)
    if (!el.classList.contains(cls) || again) {
      // Edited anew: seeing it starts over, except at the end the reader
      // follows, where an agent writes on in the same block.
      if (!following || again) { disarmRead(el); unwatchRead(el); }
      clearMark(el);
      el.classList.add(cls);
    }
    classed.set(slot, m.kind);
    if (m.kind !== 'modified') { forgetLines(slot); clearLines(el); }
    else if (!el.classList.contains('m-lines') || typeof m.diff === 'string') markLines(el, typeof m.diff === 'string' ? m.at ?? null : undefined);
    if (m.kind === 'modified' && typeof m.diff === 'string') diffOf.set(slot, m.diff);
    else if (m.kind === 'inserted') diffOf.delete(slot);
    // Read here, and the app has not heard yet (or this patch was on its
    // way when it did): it stays read.
    if (el.classList.contains('m-read')) continue;
    marked.set(slot, m.kind);
    if (!reset && !before.has(slot)) arrivals.set(el, now);
    watchRead(el);
  }
  // Once read, the mark fades, but the comparison stays one click away in
  // the same place (the gutter of the block) until the block changes again.
  for (const [slot] of diffOf) slots.get(slot)?.classList.add('wd-has');
  // An open comparison stays open across patches (reading it marks the
  // block read, which must not take it away); it follows the latest one.
  for (const slot of [...openDiffs]) {
    const el = slots.get(slot);
    if (!el || !diffOf.has(slot)) { closeDiff(slot); continue; }
    showDiff(el, diffOf.get(slot));
  }
  for (const slot of [...diffOf.keys()]) if (!slots.has(slot)) diffOf.delete(slot);
  for (const d of deletions) if (typeof d.preview === 'string') previewOf.set(d.id, d.preview);
  const live = new Set(deletions.map(d => d.id));
  // Markers stay from patch to patch (a removed-text popup open in one
  // stays open; one read stays read); those no longer sent go, a read one
  // still on screen once that has left.
  for (const [id, mark] of delMarks) if (!live.has(id)) { if (lingering.has(mark)) lingerOn(mark, now); else dropDelMark(id, mark); }
  for (const id of [...previewOf.keys()]) if (!live.has(id) && !delMarks.has(id)) previewOf.delete(id);
  let firstBlock, lastLone = null;
  for (const d of deletions) {
    let mark = delMarks.get(d.id);
    if (!mark) {
      mark = makeDelMark(d.id);
      delMarks.set(d.id, mark);
      if (!reset) arrivals.set(mark, now);
      watchRead(mark);
    }
    const title = d.count === 1 ? (strings.deletedOne || '1 block removed') : (strings.deletedMany || '%d blocks removed').replace('%d', d.count);
    const btn = mark.firstChild;
    if (btn.title !== title) { btn.title = title; btn.setAttribute('aria-label', title); }
    const after = d.after ? slots.get(d.after) : null;
    // Placed and moved as any item is (chunks.js: place, unplace), so its
    // chunk counts it, is split at its limit (markers of many removals after
    // the same block), and an emptied one goes. A marker is 0 px tall.
    // (A heading right after where it leaves or goes may start flush, or no
    // longer: noted, chunks.js: noteNext.)
    const move = () => { if (mark.isConnected) noteNext(nextItem(mark)); if (isChunk(mark.parentElement)) unplace(mark); else mark.remove(); };
    if (after) { if (!mark.isConnected || !follows(mark, after)) { move(); noteNext(nextItem(after)); place(mark, after, 0); } }
    else {
      if (firstBlock === undefined) firstBlock = doc.querySelector(':scope > .chunk > .blk');
      // No block: the markers one after the other, in the order sent.
      if (!firstBlock) { if (!mark.isConnected) place(mark, lastLone, 0); lastLone = mark; }
      else if (!mark.isConnected || nextItem(mark) !== firstBlock) {
        move();
        noteNext(firstBlock);
        // Just before the first block: after the item before it, if any.
        place(mark, prevItem(firstBlock), 0);
      }
    }
  }
  scheduleShow();
}

/** Whether only removal markers stand between `item` and `mark` before it (several removals after the same block stay as they are). */
function follows(mark, item) {
  for (let e = prevItem(mark); e; e = prevItem(e)) {
    if (e === item) return true;
    if (!e.classList.contains('del-mark')) return false;
  }
  return false;
}

function makeDelMark(id) {
  const mark = document.createElement('div');
  mark.className = 'del-mark';
  mark.dataset.del = id;
  const btn = document.createElement('button');
  btn.addEventListener('click', ev => {
    ev.stopPropagation();
    const open = mark.querySelector('.del-pop');
    document.querySelectorAll('.del-pop').forEach(p => p.remove());
    if (open) return;
    showPop(mark, id);
  });
  mark.appendChild(btn);
  return mark;
}

function dropDelMark(id, mark) {
  unwatchRead(mark);
  disarmRead(mark);
  noLinger(mark);
  if (mark.isConnected) noteNext(nextItem(mark));
  if (isChunk(mark.parentElement)) unplace(mark); else mark.remove();
  if (delMarks.get(id) === mark) delMarks.delete(id);
}

function showPop(mark, id) {
  const pop = document.createElement('pre');
  pop.className = 'del-pop';
  pop.textContent = previewOf.get(id) ?? '';
  mark.appendChild(pop);
}

// A click elsewhere closes it; one inside it is the reader selecting the text to copy.
document.addEventListener('click', ev => {
  if (ev.target.closest && ev.target.closest('.del-pop')) return;
  document.querySelectorAll('.del-pop').forEach(p => p.remove());
});

/** Escape: closes the removed-text popups and the comparisons open. Returns whether there were any. */
export function closePopups() {
  const pops = document.querySelectorAll('.del-pop');
  pops.forEach(p => p.remove());
  if (!openDiffs.size) return pops.length > 0;
  // The panels are part of their blocks, not new content (keepPlace re-baselines).
  keepPlace(() => { for (const slot of [...openDiffs]) closeDiff(slot); });
  walk = [];
  scheduleRail();
  return true;
}

// ---------------------------------------------------------------- What changed in an edited block

/** The comparison panel at the end of an edited block (shown, or refreshed). */
function showDiff(el, html) {
  let panel = el.querySelector(':scope > .wd-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.className = 'wd-panel';
    panel.setAttribute('role', 'region');
    const label = document.createElement('div');
    label.className = 'wd-label';
    panel.appendChild(label);
    const body = document.createElement('pre');
    body.className = 'wd-body';
    panel.appendChild(body);
    el.appendChild(panel);
  }
  const label = strings.changesSince || 'Changes since you last read';
  panel.setAttribute('aria-label', label);
  panel.firstChild.textContent = label;
  const body = panel.lastChild;
  if (html) { body.innerHTML = html; body.classList.remove('wd-none'); }
  else { body.textContent = strings.noEarlierText || 'The earlier text was not kept, so there is nothing to compare with.'; body.classList.add('wd-none'); }
  el.classList.add('wd-open');
  openDiffs.add(+el.dataset.slot);
}

function closeDiff(slot) {
  openDiffs.delete(slot);
  const el = slots.get(slot);
  if (!el) return;
  el.querySelector(':scope > .wd-panel')?.remove();
  el.classList.remove('wd-open');
}

/** A block's content was replaced: its old comparison no longer applies (the patch's marks bring a new one). */
export function forgetDiff(slot) { diffOf.delete(slot); }

/**
 * D: opens the comparison of the topmost edited block in view that is still
 * closed, so repeated presses walk down the screen; once every one in view
 * is open, closes them all. The blocks in view when the walk started stay in
 * it while one of them is still in view, so a tall comparison that pushes
 * the next block off screen does not skip it.
 */
let walk = [];
export function toggleDiffInView() {
  const live = slot => { const el = slots.get(slot); return el && diffOf.has(slot) ? el : null; };
  const inView = [...diffOf.keys()].map(live).filter(el => el && inViewport(el));
  // Nothing in view to compare: the app says so (a beep), as for N.
  if (!inView.length) { walk = []; post({ type: 'nothing' }); return false; }
  const viewed = new Set(inView.map(el => +el.dataset.slot));
  if (!walk.some(slot => viewed.has(slot))) walk = [];
  const all = [...new Set([...walk, ...viewed])].map(live).filter(Boolean)
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  walk = all.map(el => +el.dataset.slot);
  const closed = all.find(el => !openDiffs.has(+el.dataset.slot));
  if (closed) return toggleDiff(+closed.dataset.slot);
  walk = [];
  keepPlace(() => { for (const el of all) closeDiff(+el.dataset.slot); });
  scheduleRail();
  return false;
}

/** Shows or hides what changed in an edited block (a click, D, the app), keeping the reader's place. */
export function toggleDiff(slot) {
  const el = slots.get(slot);
  if (!el || !diffOf.has(slot)) return false;
  // The panel is part of the block, not new content: keepPlace re-baselines.
  keepPlace(() => { if (openDiffs.has(slot)) closeDiff(slot); else showDiff(el, diffOf.get(slot)); });
  scheduleRail();
  return openDiffs.has(slot);
}

// The edit mark in the gutter opens the comparison: a click on an edited
// block left of its text.
doc.addEventListener('click', ev => {
  const el = ev.target.closest('#ro-doc > .chunk > .blk.wd-has');
  if (!el || ev.target.closest('a, button, .wd-panel')) return;
  const text = el.firstElementChild;
  if (!text || ev.clientX >= text.getBoundingClientRect().left) return;
  ev.stopPropagation();
  toggleDiff(+el.dataset.slot);
});

// A change counts as read once at least half of it (or, for a block taller
// than two screens, half a screen of it) has been visible for 800 ms while
// the window is focused. The fine thresholds report a tall block's visible
// part as it grows.
//
// A window on screen but not focused is the reader watching an agent from
// the terminal beside it: what arrives at the end they follow is read too,
// once it has been in view for 1.5 s while they still follow the end. Read
// anywhere else, or in a window hidden or minimised, a change waits for the
// window to come back.
const DWELL_MS = 800;
const DWELL_UNFOCUSED_MS = 1500;
const readSince = new Map();   // element -> when its dwell started
const readDue = new Map();     // element -> when its dwell ends
function armRead(el, ms = DWELL_MS) {
  waiting.delete(el);
  readSince.set(el, performance.now());
  readAt(el, ms);
}
function readAt(el, ms) {
  readDue.set(el, performance.now() + ms);
  readTimers.set(el, setTimeout(() => tryRead(el), ms));
}
function disarmRead(el) {
  clearTimeout(readTimers.get(el));
  readTimers.delete(el);
  readSince.delete(el);
  readDue.delete(el);
  waiting.delete(el);
}
const readThresholds = [0];
for (let i = 1; i <= 10; i++) readThresholds.push(i / 100);
for (let i = 3; i <= 20; i++) readThresholds.push(i / 20);
const readObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    const el = e.target;
    const screen = e.rootBounds ? e.rootBounds.height : window.innerHeight;
    if (e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= screen / 2)) {
      if (!readTimers.has(el)) armRead(el);
    } else {
      disarmRead(el);
    }
  }
}, { threshold: readThresholds });
// A block taller than about 100 screens never shows the 1% its first
// threshold needs: the observer calls back only as it comes and goes, a
// sliver of it on screen. A second one watches a line across the middle of
// the window: a block more than two screens tall that covers it shows more
// than half a screen.
const middleObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    const el = e.target;
    if (e.boundingClientRect.height <= 2 * window.innerHeight) continue;
    // The band's margins are a share of the window; whatever an engine takes
    // that share of, the block counts only with half a screen of it in view.
    if (e.isIntersecting && seen(el)) { if (!readTimers.has(el)) armRead(el); }
    else disarmRead(el);
  }
}, { rootMargin: '-49% 0px -49% 0px' });
function watchRead(el) { readObserver.observe(el); middleObserver.observe(el); }
function unwatchRead(el) { readObserver.unobserve(el); middleObserver.unobserve(el); }

/** On screen, but another window has the focus: read only at the end the reader follows. */
export const watching = () => !document.hidden && !focused();
/**
 * At the end the reader follows, or with the whole document on screen: a
 * page that fits the window has no end to scroll to, and a reader watching
 * it sees all of it.
 */
const atEnd = () => atBottom() || fitsOnScreen();

// Seen long enough while the window was in the background (or away from
// the end): they wait, in view, for the reader to come back, and are read
// once seen for the full time after that (not right away: coming back is
// not reading them). Back at the end of an unfocused window counts as
// coming back, for the longer time.
const waiting = new Set();
export function restartDwell() {
  if (document.hidden) return;
  if (!focused()) {
    if (!waiting.size || !atEnd()) return;
    for (const el of waiting) if (el.isConnected) armRead(el, DWELL_UNFOCUSED_MS);
    waiting.clear();
    return;
  }
  for (const el of new Set([...waiting, ...readTimers.keys()])) {
    disarmRead(el);
    if (el.isConnected) armRead(el);
  }
  waiting.clear();
}
window.addEventListener('focus', restartDwell);
document.addEventListener('visibilitychange', restartDwell);
window.addEventListener('scroll', () => { if (waiting.size && watching()) restartDwell(); }, { passive: true });

/** A block leaving the page (removed, or the page reset): its dwell and arrival go with it. */
export function forgetMarks(el) {
  unwatchRead(el);
  disarmRead(el);
  arrivals.delete(el);
  noLinger(el);
  clearLines(el);
}

function tryRead(el) {
  if (!el.isConnected) { disarmRead(el); return; }
  readTimers.delete(el);
  readDue.delete(el);
  if (document.hidden) { waiting.add(el); return; }
  if (!focused()) {
    if (!atEnd()) { waiting.add(el); return; }
    const left = DWELL_UNFOCUSED_MS - (performance.now() - (readSince.get(el) ?? 0));
    if (left > 1) { readAt(el, left); return; }
  }
  markRead(el);
}

let pendingRead = { slots: [], deletions: [] };
function markRead(el) {
  if (el.classList.contains('m-read')) return;
  disarmRead(el);
  unwatchRead(el);
  el.classList.add('m-read');
  if (el.classList.contains('del-mark')) pendingRead.deletions.push(+el.dataset.del);
  else { pendingRead.slots.push(+el.dataset.slot); marked.delete(+el.dataset.slot); }
  clearTimeout(markRead.flush);
  markRead.flush = setTimeout(flushRead, 150);
  // Its mark stays while it is on screen: what the reader is looking at
  // does not vanish under their eyes.
  lingering.set(el, performance.now());
  leaveObserver.observe(el);
}

const leaveObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    if (e.isIntersecting || !lingering.has(e.target)) continue;
    if (popOpen(e.target)) continue;   // its removed text, open: goes with the next time it leaves
    unmark(e.target);
  }
});
const popOpen = el => !!el.querySelector(':scope > .del-pop');

/** A mark read this long ago makes way when something else changes (a page that fits its window never scrolls it away). */
const LINGER_MS = 8000;
function lingerOn(el, now) {
  if (now - lingering.get(el) > LINGER_MS && !popOpen(el)) fade([el]);
}

/** A read mark's fade (reader.css: .m-fade, 600 ms), and a little more. */
const FADE_MS = 700;
function fade(els, then = () => {}) {
  for (const el of els) el.classList.add('m-fade');
  setTimeout(() => {
    for (const el of els) if (el.classList.contains('m-fade')) unmark(el);
    then();
  }, FADE_MS);
}

function noLinger(el) { lingering.delete(el); leaveObserver.unobserve(el); }
function clearMark(el) {
  el.classList.remove('m-inserted', 'm-modified', 'm-state', 'm-read', 'm-fade');
  noLinger(el);
}

/** A read mark goes: the block carries no mark, a removal marker is taken out. */
function unmark(el) {
  // (Not in a patch: a heading the marker stood before may start flush again.)
  if (el.classList.contains('del-mark')) { dropDelMark(+el.dataset.del, el); itemsChanged(); return; }
  clearMark(el);
  clearLines(el);
  const slot = +el.dataset.slot;
  if (slots.get(slot) === el) classed.delete(slot);
}

function flushRead() {
  clearTimeout(markRead.flush);
  if (!pendingRead.slots.length && !pendingRead.deletions.length) return;
  post({ type: 'read', ...pendingRead });
  pendingRead = { slots: [], deletions: [] };
  scheduleRail();
}

// The app shows how many changes are unread (the toolbar badge, the
// outline's dots, the tab's dot). A change that arrives where the reader is
// reading (the end they follow while an agent writes) is read within its
// dwell: shown as unread meanwhile, the badge and dots blink with every
// paragraph. So the page tells the app when what a patch added is to be
// shown ({type:'showUnread'}): at once for changes nobody is reading (off
// screen, a hidden window), after SHOW_HOLD_MS for changes whose dwell is
// running (a dwell running then holds it until the dwell ends, up to
// SHOW_HOLD_MAX_MS), and after their read once they are all read. The read
// is posted first, so the app never counts them. Fewer unread changes (a
// read, a removal) show at once; that is the app's own.
const SHOW_SETTLE_MS = 100;   // the read observer has had its look at what arrived
const SHOW_HOLD_MS = 1200;
const SHOW_HOLD_MAX_MS = 2000;
const arrivals = new Map();   // newly unread element -> when it arrived
let showTimer = 0;
function scheduleShow() {
  if (!showTimer && arrivals.size) showTimer = setTimeout(checkShow, SHOW_SETTLE_MS);
}
function checkShow() {
  showTimer = 0;
  const now = performance.now();
  let show = false;
  for (const [el, at] of arrivals) {
    if (!isUnread(el)) { arrivals.delete(el); continue; }
    const age = now - at;
    const due = readDue.get(el);
    const reading = due !== undefined && age < SHOW_HOLD_MAX_MS && (age < SHOW_HOLD_MS || now < due + 50);
    if (age >= SHOW_SETTLE_MS && !reading) show = true;
  }
  if (show || !arrivals.size) {
    arrivals.clear();
    flushRead();
    post({ type: 'showUnread' });
    return;
  }
  showTimer = setTimeout(checkShow, VISIT_POLL_MS * 2);
}

// A change N, Shift-N or a rail tick went to is read once it has been on
// screen for 300 ms, or when N leaves it after 250 ms: pressing through the
// changes is reading them, faster than the dwell above. N goes to a run of
// unread blocks (blocks one after the other) as one change: what of the
// run is on screen is read the same way.
const VISIT_READ_MS = 300;
const VISIT_LEAVE_MS = 250;
const VISIT_POLL_MS = 50;
const VISIT_GIVE_UP_MS = 3000;   // a scroll that never brings it on screen
let visited = null;   // {el, run, at, shown, timer}

/** Most of it on screen (all of a short block, half of a tall one, half a screen of a very tall one). */
function seen(el) {
  const r = el.getBoundingClientRect();
  if (r.bottom < 0 || r.top > window.innerHeight) return false;
  const visible = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
  return visible >= Math.min(r.height / 2, window.innerHeight / 2);
}

/** The reader went to change `el` (N or a rail tick); `run`: the unread blocks it begins. */
export function visit(el, run = [el]) {
  leaveVisit();
  const v = visited = { el, run, at: performance.now(), shown: new Map(), timer: 0 };
  const check = () => {
    if (visited !== v) return;
    const now = performance.now();
    if (now - v.at > VISIT_GIVE_UP_MS) { visited = null; return; }
    let left = 0;
    for (const m of v.run) {
      if (!m.isConnected || m.classList.contains('m-read')) continue;
      if (!(m === el ? inViewport(m) : seen(m))) { v.shown.delete(m); left++; continue; }
      if (!v.shown.has(m)) v.shown.set(m, now);
      if (now - v.shown.get(m) >= VISIT_READ_MS) markRead(m); else left++;
    }
    if (!left) { visited = null; return; }
    v.timer = setTimeout(check, VISIT_POLL_MS);
  };
  v.timer = setTimeout(check, VISIT_POLL_MS);
}

function leaveVisit() {
  const v = visited;
  if (!v) return;
  visited = null;
  clearTimeout(v.timer);
  if (performance.now() - v.at < VISIT_LEAVE_MS) return;
  const underway = going();
  for (const m of v.run) if (m.isConnected && (m === v.el || seenFrom(v.el, m, underway))) markRead(m);
}
/** Whether `m` is on screen with `el`, which N went to: as it is, or (`underway`: the page still scrolling there) as it will be. */
function seenFrom(el, m, underway) {
  if (!underway) return seen(m);
  const r = m.getBoundingClientRect();
  return r.top + Math.min(r.height, window.innerHeight) / 2 - el.getBoundingClientRect().top <= window.innerHeight * 2 / 3;
}

/** Whether `el` is an unread change (a block with an unread mark, or a removal marker not read). */
function isUnread(el) {
  if (!el.isConnected || el.classList.contains('m-read')) return false;
  if (el.classList.contains('del-mark')) return delMarks.get(+el.dataset.del) === el;
  const slot = +el.dataset.slot;
  return marked.has(slot) && slots.get(slot) === el;
}

export function unreadElements() {
  if (!unreadOrder) {
    const els = [];
    for (const slot of marked.keys()) { const el = slots.get(slot); if (el) els.push(el); }
    for (const m of delMarks.values()) els.push(m);
    unreadOrder = inDocumentOrder(els);
  }
  return unreadOrder.filter(isUnread);
}

function inDocumentOrder(els) {
  if (els.length < 2) return els;
  // Many of them: one walk over the page costs less than sorting them.
  if (els.length * 16 > slots.size) {
    const want = new Set(els);
    const out = [];
    for (let e = firstItem(); e; e = nextItem(e)) if (want.has(e)) out.push(e);
    return out;
  }
  return els.sort((a, b) => precedes(a, b) ? -1 : 1);
}

// Where an outline click, G, Home / End or a #section landed: N goes on
// from the top of what landed there (not from a third down the screen, past
// the changes right under the heading clicked), until the reader scrolls.
let landing = null;   // {el, y}: el null for the top of the screen
onKeptScroll(dy => { if (landing) landing.y += dy; });
export function noteLanding(el = null) {
  landing = { el, y: document.scrollingElement.scrollTop };
}

// N's smooth scroll on its way: from the press, for as long as the page keeps
// scrolling (a scroll event every frame), until it is where it was going.
// Still when some frames, and some time, pass without one: a busy page that
// draws no frame has not stopped.
let going = () => false;
let still = 0, scrolledAt = 0;
window.addEventListener('scroll', () => { scrolledAt = performance.now(); still = 0; }, { passive: true });
function onItsWay(target, off) {
  const began = scrolledAt = performance.now();
  still = 0;
  const mine = going = () => target.isConnected && Math.abs(off()) > 4 && performance.now() - began < 2000
    && (still < 8 || performance.now() - scrolledAt < 120);
  const frame = () => { if (going === mine && still < 8 && performance.now() - began < 2000) { still++; requestAnimationFrame(frame); } };
  requestAnimationFrame(frame);
}

/** `first`: to the first unread change of the document (N arriving from another document). */
export function jump(dir, first = false) {
  const left = visited, underway = going();
  leaveVisit();
  const land = landing && Math.abs(document.scrollingElement.scrollTop - landing.y) <= 2
    && (!landing.el || landing.el.isConnected) ? landing : null;
  landing = null;
  const list = unreadElements();
  // Nothing to go to: the app goes on to the next document with unread
  // changes, and beeps when there is none (`jump`: N's, not D's).
  if (!list.length) { post({ type: 'nothing', jump: true }); return; }
  // Runs: unread blocks one right after the other (items are blocks and removal markers).
  const run = [0];
  for (let i = 1; i < list.length; i++) run.push(nextItem(list[i - 1]) === list[i] ? run[i - 1] : run[i - 1] + 1);
  // What the change left behind showed of its run is read (or about to be).
  const skip = new Set(left ? left.run.filter(m => m !== left.el && m.isConnected && seenFrom(left.el, m, underway)) : []);
  const line = window.innerHeight / 3;
  // Pressed again before the page has scrolled there: on from the change it
  // is going to.
  const quick = !land && !first && left && left.el.isConnected && underway ? left.el : null;
  if (quick) skip.add(quick);
  const from = land ? (land.el ? land.el.getBoundingClientRect().top : 0) : null;
  // (Roughly where those in chunks not laid out are: asked exactly, WebKit
  // would lay each such chunk out. Only the target's chunk is, by the jump.)
  const tops = list.map(e => roughRect(e).top);
  let i = -1;
  if (first) i = 0;
  else if (quick) i = dir > 0 ? list.findIndex(e => !skip.has(e) && precedes(quick, e)) : list.findLastIndex(e => !skip.has(e) && precedes(e, quick));
  else if (dir > 0) i = list.findIndex((e, k) => !skip.has(e) && (from !== null ? tops[k] >= from - 4 : tops[k] > line + 4));
  else for (let k = list.length - 1; k >= 0; k--) if (!skip.has(list[k]) && tops[k] < (from !== null ? from : line) - 4) { i = k; break; }
  // Past the last change, back to the first (or the other way): the app says so too.
  if (i < 0) {
    i = dir > 0 ? 0 : list.length - 1;
    post({ type: 'wrapped' });
  }
  // Back to a run: to its first block.
  if (dir < 0) while (i > 0 && run[i - 1] === run[i] && !skip.has(list[i - 1])) i--;
  const target = list[i];
  const members = list.filter((e, k) => k >= i && run[k] === run[i]);
  leaving({ step: true });
  // A long block (a table, a list of code) is gone to where it changed.
  const down = firstChange(target);
  const off = () => { const d = down && firstChange(target); return target.getBoundingClientRect().top + (d > line ? d : 0) - line; };
  // In a large document the blocks a smooth scroll passes are laid out on
  // the way and change height, and the compensation for them fights the
  // animation: jump at once, then aim again once the blocks around the
  // target have their real heights.
  // The change it lands on stays where it landed while the chunk around it
  // is laid out (not the first block on screen, the resize compensation's
  // usual choice), aimed at again as it is (aimAt).
  // The visit begins once the jump lands (a jump onto code not coloured yet
  // waits for it, enhance.js): one cancelled before it lands (another N
  // meanwhile) marks nothing read.
  const go = once(() => visit(target, members));
  going = () => false;
  if (smooth()) {
    onItsWay(target, off);
    window.scrollBy({ top: off(), behavior: 'smooth' });
    go();
  }
  else aimAt(target, off, () => { pinLanding(target); go(); }, line);
  focusBlock(target);
  pulse(target);
}

/** `f`, the first time the function it returns is called (a landing is called again as it is aimed again). */
export function once(f) {
  let done = false;
  return () => { if (!done) { done = true; f(); } };
}

/**
 * Where a jump went shows for a moment (reader.css: .landed, none with
 * reduced motion), most of all when the page could not scroll there: the
 * change was on screen already, or the document is too short.
 */
export function pulse(el) {
  el.classList.remove('landed');
  void el.offsetWidth;
  el.classList.add('landed');
}

/**
 * Keyboard focus goes where a jump went, so Tab continues from there and
 * VoiceOver reads it; the jump has scrolled already.
 */
export function focusBlock(el) {
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}

/** Tests: blocks the read dwell holds that are no longer in the page. */
export function marksHeld() {
  return { readDetached: [...readTimers.keys(), ...readSince.keys(), ...readDue.keys(), ...waiting, ...arrivals.keys()].filter(e => !e.isConnected).length };
}

export function markAllRead() {
  const read = unreadElements();
  for (const el of read) {
    el.classList.add('m-read');
    unwatchRead(el);
    disarmRead(el);
  }
  marked.clear();
  // Those read before and still on screen go with them.
  fade([...new Set([...read, ...lingering.keys()])], scheduleRail);
}

