// The bar beside an edited block marks the lines that changed, not the whole
// block. The app says where the block's Markdown source changed (a mark's
// `at`); here those places are found in the block as rendered, and measured.
import { slots } from './core.js';
import { sources } from './copy.js';
import { textOf } from './textmap.js';

const placesOf = new Map();       // slot -> [start, end, …] in the block's source
const found = new WeakMap();      // block -> the elements and ranges its changes show in
const WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{L}\p{N}_]+/gu;
const LOOKAHEAD = 80;   // source words a link's address or a tag can put between two words of text

const words = s => [...s.matchAll(WORD)].map(m => ({ w: m[0], at: m.index, end: m.index + m[0].length }));

/** The block's words as shown: each in a text node, or in a formula. */
function shownWords(el) {
  // (Text node by text node: a table's cells run into each other otherwise.)
  const out = textOf(el).nodes.flatMap(({ n }) => words(n.data).map(x => ({ w: x.w, node: n, from: x.at, to: x.end })));
  const math = [...el.querySelectorAll('.math, .math-block')];
  if (!math.length) return out;
  // Formulas stand among them where they are, by the words of their TeX.
  const all = [];
  let i = 0;
  for (const m of math) {
    while (i < out.length && m.compareDocumentPosition(out[i].node) & Node.DOCUMENT_POSITION_PRECEDING) all.push(out[i++]);
    for (const x of words(m.dataset.tex || '')) all.push({ w: x.w, el: m });
  }
  return all.concat(out.slice(i));
}

/** Each source word with the shown word it became (undefined: markup, an address). */
function align(source, shown) {
  let j = 0;
  for (let i = 0; i < shown.length && j < source.length; i++) {
    let k = j;
    const end = Math.min(source.length, j + LOOKAHEAD);
    for (; k < end; k++) {
      if (source[k].w !== shown[i].w) continue;
      // Further on: only when what follows agrees (an address holds words of the text too).
      if (k === j || !shown[i + 1] || source.slice(k + 1, k + 6).some(x => x.w === shown[i + 1].w)) break;
    }
    if (k === end) continue;
    source[k].shown = shown[i];
    j = k + 1;
  }
}

/** Where the block shows its changes: ranges, and formulas. */
function find(el, places) {
  const src = sources.get(el);
  if (src == null) return [];
  const source = words(src), shown = shownWords(el);
  align(source, shown);
  const out = [];
  const add = a => out.push(a);
  let i = 0;
  for (let p = 0; p < places.length; p += 2) {
    const from = places[p], to = places[p + 1];
    while (i < source.length && source[i].end <= from) i++;
    let k = i, any = false;
    for (; k < source.length && source[k].at < to; k++) if (source[k].shown) { add(source[k].shown); any = true; }
    if (any) continue;
    // Only taken out, or only markup changed: the line it was in (what
    // comes before on that line, else what follows).
    let before = i - 1, after = i;
    while (before >= 0 && !source[before].shown) before--;
    while (after < source.length && !source[after].shown) after++;
    const same = before >= 0 && !src.slice(source[before].end, from).includes('\n');
    const at = same || after >= source.length ? source[before] : source[after];
    if (at) add(at.shown);
  }
  return out;
}

/** The boxes a change shows as: a table's row, a formula, else the text's lines. */
function boxes(x) {
  if (x.el) return [x.el.getBoundingClientRect()];
  const closed = x.node.parentElement.closest('details:not([open])');
  if (closed && !x.node.parentElement.closest('summary')) return [(closed.querySelector('summary') || closed).getBoundingClientRect()];
  const row = x.node.parentElement.closest('tr');
  if (row) return [row.getBoundingClientRect()];
  const r = document.createRange();
  r.setStart(x.node, x.from);
  r.setEnd(x.node, x.to);
  return [...r.getClientRects()];
}

const connected = x => (x.el || x.node).isConnected;
/** The changed lines of `el`, from its top: [[top, bottom], …] (none: nothing to point at). */
function spans(el) {
  const places = placesOf.get(+el.dataset.slot);
  if (!places) return [];
  let at = found.get(el);
  if (!at || !at.every(connected)) found.set(el, at = find(el, places));
  const top = el.getBoundingClientRect().top;
  const seen = new Set(), all = [];
  for (const x of at) for (const r of boxes(x)) {
    if (!r.height) continue;
    const a = Math.round(r.top - top), b = Math.round(r.bottom - top), key = `${a} ${b}`;
    if (!seen.has(key)) { seen.add(key); all.push([a, b]); }
  }
  all.sort((x, y) => x[0] - y[0]);
  const out = [];
  // Lines one under the other are one bar.
  for (const [a, b] of all) {
    const last = out[out.length - 1];
    if (last && a - last[1] < 14) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}

function draw(el, list) {
  if (!list.length) { el.classList.remove('m-lines'); el.style.removeProperty('--bars'); return; }
  const stops = ['transparent 0'];
  for (const [a, b] of list) stops.push(`transparent ${a}px`, `var(--accent) ${a}px`, `var(--accent) ${b}px`, `transparent ${b}px`);
  const bars = `linear-gradient(${stops.join(',')})`;
  if (el.style.getPropertyValue('--bars') !== bars) el.style.setProperty('--bars', bars);
}

/** Draws the bars of `els`: all of them measured, then all written. */
export function measureLines(els) {
  const list = els.filter(el => el.isConnected && el.classList.contains('m-lines'));
  const lines = list.map(spans);
  list.forEach((el, i) => draw(el, lines[i]));
}

// Measured as a block comes near the screen, and again when it changes size
// (the window's width, code or a diagram drawn, a disclosure opened).
const near = new IntersectionObserver(entries => {
  const els = [];
  for (const e of entries) if (e.isIntersecting) { sized.observe(e.target); els.push(e.target); } else sized.unobserve(e.target);
  measureLines(els);
}, { rootMargin: '100% 0px 100% 0px' });
const sized = new ResizeObserver(entries => measureLines(entries.map(e => e.target)));

/** Block `el` is marked edited, at `places` (undefined: as sent before; null: all of it). */
export function markLines(el, places) {
  const slot = +el.dataset.slot;
  if (places) { placesOf.set(slot, places); found.delete(el); el.style.removeProperty('--bars'); }
  else if (places === null) placesOf.delete(slot);
  if (!placesOf.has(slot)) { clearLines(el); return; }
  // (No bar until it is measured: with the patch when it is on screen, else before it comes near.)
  el.classList.add('m-lines');
  near.unobserve(el);
  near.observe(el);
}
/** The mark is gone, or the block. */
export function clearLines(el) {
  near.unobserve(el);
  sized.unobserve(el);
  found.delete(el);
  if (!el.classList.contains('m-lines')) return;
  el.classList.remove('m-lines');
  el.style.removeProperty('--bars');
}
export function forgetLines(slot) { if (slot === undefined) placesOf.clear(); else placesOf.delete(slot); }

/** How far below its top `el`'s first changed line is (0: the block as a whole). */
export function firstChange(el) {
  if (!el.classList.contains('m-lines') || !slots.has(+el.dataset.slot)) return 0;
  return spans(el)[0]?.[0] ?? 0;
}
