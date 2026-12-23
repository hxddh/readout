// What the reader did in a block stays when an edit fills it again: the
// disclosures they opened or closed, how far they scrolled wide code and
// tables, and the text they selected.
import { doc, slots } from './core.js';
import { textOf, pointAt, offsetOf, follow } from './textmap.js';

// The boxes scrolled sideways, as they are scrolled (asking each one in a
// block about to be replaced would lay the page out).
const scrolled = new Set();
const SCROLLERS = 'pre, .table-wrap, .math-block, .mermaid-block';
doc.addEventListener('scroll', ev => {
  const box = ev.target;
  if (box.nodeType !== Node.ELEMENT_NODE || !box.matches(SCROLLERS)) return;
  if (box.scrollLeft) scrolled.add(box); else scrolled.delete(box);
}, { capture: true, passive: true });

/** `next` takes `box`'s place, the same content: scrolled as it was. */
export function scrolledAs(box, next) {
  if (!scrolled.delete(box)) return () => {};
  const left = box.scrollLeft;
  return () => { next.scrollLeft = left; if (next.scrollLeft) scrolled.add(next); };
}

const nth = (el, selector, x) => [...el.querySelectorAll(selector)].indexOf(x);
const blockOf = n => (n?.nodeType === Node.ELEMENT_NODE ? n : n?.parentElement)?.closest('#ro-doc > .chunk > .blk') ?? null;

/** Taken before a patch's `ops`; the function returned puts it back once they are applied. */
export function keepReading(ops) {
  const filled = new Set();
  for (const op of ops) if (op.op === 'replace' && op.html != null) { const el = slots.get(op.slot); if (el) filled.add(el); }
  if (!filled.size) return () => {};
  const places = [];
  for (const box of scrolled) {
    const el = box.isConnected ? blockOf(box) : null;
    if (!el) scrolled.delete(box);
    else if (filled.has(el)) { places.push({ el, i: nth(el, SCROLLERS, box), left: box.scrollLeft }); scrolled.delete(box); }
  }
  const sel = getSelection();
  let ends = null;
  if (sel && sel.rangeCount && !sel.isCollapsed) {
    const end = (node, offset) => {
      const el = blockOf(node);
      if (!filled.has(el)) return { node, offset };
      const text = textOf(el), at = offsetOf(text, node, offset);
      return at == null ? { node, offset } : { el, s: text.s, at };
    };
    const a = end(sel.anchorNode, sel.anchorOffset), f = end(sel.focusNode, sel.focusOffset);
    if (a.el || f.el) ends = [a, f];
  }
  return () => {
    for (const p of places) {
      const box = p.el.isConnected && p.el.querySelectorAll(SCROLLERS)[p.i];
      if (box) { box.scrollLeft = p.left; if (box.scrollLeft) scrolled.add(box); }
    }
    if (!ends) return;
    const points = ends.map(e => {
      if (!e.el) return e.node.isConnected ? [e.node, e.offset] : null;
      if (!e.el.isConnected) return null;
      const text = textOf(e.el);
      return pointAt(text, follow(e.s, text.s, e.at));
    });
    if (points.every(Boolean)) getSelection().setBaseAndExtent(...points[0], ...points[1]);
  };
}

/** The disclosures in `el`, before it is filled again; the function returned sets those still in it as they were. */
export function keepDisclosures(el) {
  const title = d => d.querySelector(':scope > summary')?.textContent ?? '';
  const was = [...el.querySelectorAll('details')].map(d => ({ title: title(d), open: d.open }));
  if (!was.length) return () => {};
  return () => {
    const now = [...el.querySelectorAll('details')];
    now.forEach((d, i) => {
      const k = was.findIndex(x => x && x.title === title(d));
      const old = k >= 0 ? was[k] : now.length === was.length ? was[i] : null;
      if (k >= 0) was[k] = null;
      if (old) d.open = old.open;
    });
  };
}
