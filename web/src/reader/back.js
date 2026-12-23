// Back (⌘[) and Forward (⌘]): to where a jump left from (a link, the
// outline, a footnote, the document's ends, a search, the changes).
import { post, trace } from './core.js';
import { captureAnchor } from './anchor.js';

const LIMIT = 50;
let behind = [], ahead = [];

// Going through the changes or the matches is one jump: Back leads to where
// it began, not through each of them, unless the reader moved on their own.
let moved = true;
const KEYS = new Set([' ', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'j', 'k', 'J', 'K']);
for (const type of ['wheel', 'touchstart']) window.addEventListener(type, () => { moved = true; }, { capture: true, passive: true });
window.addEventListener('keydown', ev => { if (KEYS.has(ev.key) && !ev.target.closest?.('input, textarea')) moved = true; }, { capture: true, passive: true });

/** A jump is about to leave this place. `step`: one of a series (N, the next match). */
export function leaving({ step = false } = {}) {
  if (step && !moved) return;
  const here = captureAnchor();
  if (!here) return;
  moved = !step;
  behind.push(here);
  if (behind.length > LIMIT) behind.shift();
  ahead = [];
}

/** Back (`dir` -1) or forward (1), by `go(place)`. Nowhere to go: the app beeps. */
export function travel(dir, go) {
  const place = (dir < 0 ? behind : ahead).pop();
  if (!place) { post({ type: 'nothing' }); return false; }
  const here = captureAnchor();
  if (here) (dir < 0 ? ahead : behind).push(here);
  moved = true;
  trace(dir < 0 ? 'back' : 'forward', { slot: place.slot });
  go(place);
  return true;
}

/** Another document, or this one written anew: its places are gone. */
export function forgetPlaces() { behind = []; ahead = []; moved = true; }
