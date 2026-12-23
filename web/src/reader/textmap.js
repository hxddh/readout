// A block's text and where it is on the page: what keeps the line being read
// in place, a selection, and the changed lines' bars across an edit.

/** Not the document's text: the reader's own controls, and what is drawn from a source (math, diagrams). */
const NOT_TEXT = '.wd-panel, .cb-tools, .cb-unfold, .math, .math-block, .mermaid-block, .img-missing';

/** `el`'s text nodes with where each starts, and their text `s`. */
export function textOf(el) {
  const nodes = [];
  let s = '';
  const w = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, n =>
    n.nodeType === Node.ELEMENT_NODE ? (n.matches(NOT_TEXT) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT);
  for (let n = w.nextNode(); n; n = w.nextNode()) { nodes.push({ n, at: s.length }); s += n.data; }
  return { s, nodes };
}

/** The text node offset `at` of `text` is in, and where in it (null: no text). */
export function pointAt(text, at) {
  const { nodes } = text;
  if (!nodes.length) return null;
  let lo = 0, hi = nodes.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (nodes[mid].at <= at) lo = mid; else hi = mid - 1; }
  return [nodes[lo].n, Math.min(at - nodes[lo].at, nodes[lo].n.length)];
}

/** The offset in `text` of a selection's end (null: not in it). */
export function offsetOf(text, node, offset) {
  const own = text.nodes.find(x => x.n === node);
  if (own) return own.at + offset;
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const r = document.createRange();
  r.setStart(node, offset);
  const after = text.nodes.find(x => r.comparePoint(x.n, 0) >= 0);
  return after ? after.at : text.s.length;
}

/** The box of the character at offset `at` (null: none drawn there). */
export function boxAt(text, at) {
  const p = pointAt(text, at);
  if (!p || !p[0].length) return null;
  const r = document.createRange();
  const i = Math.min(p[1], p[0].length - 1);
  r.setStart(p[0], i);
  r.setEnd(p[0], i + 1);
  return r.getClientRects()[0] ?? null;
}

/** Where offset `at` of the text `was` is in the text `now`: as far from the end it shares, or in the part rewritten, about there. */
export function follow(was, now, at) {
  const limit = Math.min(was.length, now.length);
  let head = 0;
  while (head < limit && was.charCodeAt(head) === now.charCodeAt(head)) head++;
  if (at < head || was.length === head) return Math.min(at, now.length);
  let tail = 0;
  while (tail < limit - head && was.charCodeAt(was.length - 1 - tail) === now.charCodeAt(now.length - 1 - tail)) tail++;
  if (at >= was.length - tail) return at + now.length - was.length;
  // Several edits: the words there, if they are still between the first and the last.
  const words = was.slice(at, Math.min(at + 32, was.length - tail));
  const found = words.length >= 8 ? now.indexOf(words, head) : -1;
  if (found >= 0 && found < now.length - tail) return found;
  return head + Math.round((at - head) * (now.length - tail - head) / (was.length - tail - head));
}

/**
 * The line of `el` at the top of the window: its text, the offset of a
 * character of that line, and where the line is (null: `el` has no text
 * there). Taken before an edit of `el`, `lineMoved` finds it after.
 */
export function lineAtTop(el, edge = 8) {
  const text = textOf(el);
  const box = node => { const r = document.createRange(); r.selectNodeContents(node); return r.getBoundingClientRect(); };
  const drawn = text.nodes.filter(x => /\S/.test(x.n.data));
  let lo = 0, hi = drawn.length - 1, node = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = box(drawn[mid].n);
    if (r.height && r.bottom > edge) { node = drawn[mid]; hi = mid - 1; } else lo = mid + 1;
  }
  if (!node) return null;
  let a = node.at, b = node.at + node.n.length - 1;
  while (a < b) { const mid = (a + b) >> 1; const r = boxAt(text, mid); if (r && r.bottom > edge) b = mid; else a = mid + 1; }
  // (Not a space or a line's end, which may have no box of its own.)
  while (a < text.s.length - 1 && /\s/.test(text.s[a])) a++;
  const r = boxAt(text, a);
  return r && { s: text.s, at: a, top: r.top };
}

/** How far below its place the line `lineAtTop` took is now, in `el` as edited (null: not there). */
export function lineMoved(el, line) {
  const text = textOf(el);
  if (!text.s) return null;
  const r = boxAt(text, Math.min(follow(line.s, text.s, line.at), text.s.length - 1));
  return r && r.top - line.top;
}
