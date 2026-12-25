// Long code folded (code.js: foldLong), and diagrams drawn before they are
// reached (mermaid.js: drawAhead). Run: node test/fold.test.mjs
import { launchBrowser } from './engine.mjs';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { collectPageErrors } from './pageerrors.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const p = join('build/Web', decodeURIComponent(req.url.split('?')[0]));
  if (!existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' });
  res.end(readFileSync(p));
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await launchBrowser();
const errors = [];
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`ok: ${name}`);
  else { console.log(`FAIL: ${name} ${extra}`); failures++; }
}

async function open() {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  collectPageErrors(page, errors);
  await page.addInitScript(() => {
    window.__msgs = [];
    window.webkit = { messageHandlers: { readout: { postMessage: m => window.__msgs.push(m) } } };
  });
  await page.goto(`${base}/reader.html`);
  await page.evaluate(() => new Promise(r => { const t = () => window.readout && window.__msgs.some(m => m.type === 'ready') ? r() : setTimeout(t, 10); t(); }));
  await page.evaluate(() => window.readout.setAppearance({ dark: false, accent: '#0a84ff', fontSize: 16 }));
  return page;
}
const patch = (ops, version = 1, reset = true) => ({ version, reset, rewrite: false, ops, marks: [], deletions: [], toc: [], tasks: { done: 0, total: 0 } });

const listing = (n, change) => Array.from({ length: n }, (_, i) => i + 1 === change ? `const line${i + 1} = CHANGED;` : `const line${i + 1} = ${i + 1};`).join('\n');
const code = (text, lang = 'js') => `<div class="code-block"${lang ? ` data-lang="${lang}"` : ''}><pre><code>${text}</code></pre></div>`;
const fence = (text, lang = 'js') => '```' + lang + '\n' + text + '\n```';
const doc = (text, lang) => [
  { op: 'insert', slot: 1, after: 0, kind: 'paragraph', html: '<p>Before it</p>', src: 'Before it' },
  { op: 'insert', slot: 2, after: 1, kind: 'code', html: code(text, lang), src: fence(text, lang) },
  { op: 'insert', slot: 3, after: 2, kind: 'paragraph', html: '<p>After it</p>', src: 'After it' },
];
const apply = (page, p) => page.evaluate(p => window.readout.apply(p), p);
const state = page => page.evaluate(() => {
  const cb = document.querySelector('.code-block'), pre = cb.querySelector('pre');
  return { folded: cb.dataset.folded ?? null, lines: pre.textContent.split('\n').filter(Boolean).length, button: cb.querySelector('.cb-unfold')?.textContent ?? null };
});
// (Not waitForFunction: the page's policy allows no eval.)
const until = async (page, f) => { for (let i = 0; i < 400 && !await page.evaluate(f); i++) await page.waitForTimeout(50); };
const coloured = page => until(page, () => document.querySelector('.code-block').dataset.hl === 'done');

// ---------------------------------------------------------------- What folds
{
  const page = await open();
  const fold = async (text, lang) => { await apply(page, patch(doc(text, lang))); return state(page); };
  const long = await fold(listing(41));
  check('a listing of 41 lines shows its first 20 and a button for the other 21', long.folded === '21' && long.lines === 20 && /21/.test(long.button), JSON.stringify(long));
  const short = await fold(listing(40));
  check('one of 40 lines shows all of them', short.folded === null && short.lines === 40 && !short.button, JSON.stringify(short));
  const all = {};
  for (const [name, text, lang] of [['no language', listing(100), ''], ['markdown', listing(100), 'markdown'], ['text', listing(100), 'text'], ['a tree', '├── a\n' + listing(99), 'sh']]) all[name] = (await fold(text, lang)).lines;
  check('a fence that may hold text, and a drawing, are never folded', Object.values(all).every(n => n === 100), JSON.stringify(all));
  await page.close();
}

// ---------------------------------------------------------------- The button
{
  const page = await open();
  await apply(page, patch(doc(listing(100))));
  await coloured(page);
  const r = await page.evaluate(() => {
    const cb = document.querySelector('.code-block'), top = cb.getBoundingClientRect().top;
    cb.querySelector('.cb-unfold').click();
    return { lines: cb.querySelector('pre').textContent.split('\n').filter(Boolean).length, kept: cb.querySelectorAll('.line').length, moved: cb.getBoundingClientRect().top - top, button: !!cb.querySelector('.cb-unfold') };
  });
  check('the button shows every line at once, those shown still coloured, nothing above moved', r.lines === 100 && r.kept === 20 && r.moved === 0 && !r.button, JSON.stringify(r));
  await coloured(page);
  check('the rest is coloured after', await page.evaluate(() => document.querySelectorAll('.code-block .line').length) === 100);
  await page.close();
}

// ---------------------------------------------------------------- Unread changes
{
  const page = await open();
  await apply(page, patch(doc(listing(100))));
  await coloured(page);
  const at = fence(listing(100, 80)).indexOf('CHANGED');
  await apply(page, { ...patch([{ op: 'replace', slot: 2, change: 'content', kind: 'code', html: code(listing(100, 80)), src: fence(listing(100, 80)) }], 2, false), marks: [{ slot: 2, kind: 'modified', diff: '<ins>CHANGED</ins>', at: [at, at + 7] }] });
  const edited = await state(page);
  check('a block with an unread change is shown whole', edited.lines === 100 && edited.folded === null, JSON.stringify(edited));
  await apply(page, { ...patch([{ op: 'replace', slot: 2, change: 'silent', kind: 'code', html: code(listing(100, 80)), src: fence(listing(100, 80)) }], 3, false) });
  check('and stays so once it is read', (await state(page)).lines === 100);
  await apply(page, { ...patch(doc(listing(100))), marks: [{ slot: 2, kind: 'inserted' }] });
  check('one new since the last reading opens whole', (await state(page)).lines === 100);
  await apply(page, patch(doc(listing(100))));
  await coloured(page);
  const folded = await state(page);
  await apply(page, { ...patch([], 5, false), marks: [{ slot: 2, kind: 'modified', diff: '', at: [at, at + 7] }] });
  const compared = await state(page);
  check('a comparison marking a folded block opens it, with nothing of it sent again', folded.lines === 20 && compared.lines === 100, JSON.stringify({ folded, compared }));
  await page.close();
}

// ---------------------------------------------------------------- Copies
{
  const page = await open();
  await apply(page, patch(doc(listing(100))));
  const copy = (from, to) => page.evaluate(([from, to]) => {
    const point = ([sel, at]) => { const w = document.createTreeWalker(document.querySelector(sel), NodeFilter.SHOW_TEXT); let n = w.nextNode(); while (n.data.length < at) { at -= n.data.length; n = w.nextNode(); } return [n, at]; };
    getSelection().setBaseAndExtent(...point(from), ...point(to));
    const ev = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
    document.querySelector('[data-slot="1"] p').dispatchEvent(ev);
    return { text: ev.clipboardData.getData('text/plain'), html: ev.clipboardData.getData('text/html') };
  }, [from, to]);
  const through = await copy(['[data-slot="1"] p', 0], ['[data-slot="3"] p', 5]);
  check('a selection across a folded block copies all of its lines, as text and as HTML', through.text.includes('line100 = 100') && through.html.includes('line100'), through.text.slice(-80));
  const part = await copy(['[data-slot="2"] pre', 25], ['[data-slot="3"] p', 5]);
  check('one from inside it on past its fold too', !part.text.includes('line1 = 1;') && part.text.includes('line20 = 20;\nconst line21 = 21;') && part.text.includes('line100 = 100') && part.html.includes('line100'), part.text.slice(0, 80));
  const inside = await copy(['[data-slot="2"] pre', 0], ['[data-slot="2"] pre', 17]);
  check('one inside the lines shown copies just those', inside.text === 'const line1 = 1;\n', JSON.stringify(inside.text));
  await page.evaluate(() => document.querySelector('.cb-copy').click());
  const button = await page.evaluate(() => window.__msgs.filter(m => m.type === 'copy').pop().text);
  check('and Copy all of it', button.split('\n').length === 100, String(button.split('\n').length));
  await page.close();
}

// ---------------------------------------------------------------- Find, a place kept, printing
{
  const page = await open();
  await apply(page, patch(doc(listing(100))));
  await coloured(page);
  const n = await page.evaluate(() => window.readout.find('line77'));
  check('find counts a match in the folded lines and shows them', n === 1 && (await state(page)).lines === 100, String(n));
  await page.evaluate(() => window.readout.findEnd());

  await apply(page, patch(doc(listing(100))));
  await coloured(page);
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  const printed = await state(page);
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  const after = await state(page);
  check('printing shows every line, and folds it again after', printed.lines === 100 && after.lines === 20 && after.folded === '80', JSON.stringify({ printed, after }));

  const tail = Array.from({ length: 40 }, (_, i) => ({ op: 'insert', slot: 4 + i, after: 3 + i, kind: 'paragraph', html: `<p>para ${i}</p>`, src: `para ${i}` }));
  await apply(page, patch([...doc(listing(100)), ...tail]));
  await page.evaluate(() => window.readout.scrollToAnchor({ slot: 2, offset: 900, ratio: 0 }));
  await page.waitForTimeout(300);
  const top = await page.evaluate(() => ({ top: Math.round(document.querySelector('[data-slot="2"]').getBoundingClientRect().top), lines: document.querySelector('.code-block pre').textContent.split('\n').filter(Boolean).length }));
  check('a place kept in lines the reader had unfolded comes back to them', Math.abs(top.top + 900) <= 2 && top.lines === 100, JSON.stringify(top));
  await page.close();
}

// ---------------------------------------------------------------- Diagrams drawn ahead
{
  const page = await open();
  const mm = src => `<div class="mermaid-block"><pre class="mermaid-src">${src}</pre></div>`;
  const ops = Array.from({ length: 60 }, (_, i) => ({ op: 'insert', slot: i + 1, after: i, kind: 'paragraph', html: `<p>para ${i} ${'words to read '.repeat(30)}</p>` }));
  ops[45] = { ...ops[45], kind: 'mermaid', html: mm('flowchart TB\n  subgraph g [The group]\n    A[One] --&gt; B[Two]\n  end\n  Z[Out] --&gt; A') };
  ops[50] = { ...ops[50], kind: 'mermaid', html: mm('sequenceDiagram\n  Alice-&gt;&gt;Bob: Hi') };
  await apply(page, patch(ops));
  await until(page, () => window.readout.diagramWork().cached === 2);
  const before = await page.evaluate(() => ({ cached: window.readout.diagramWork().cached, placed: document.querySelectorAll('.mermaid-svg').length }));
  check('diagrams far below, of any kind, are drawn while the reader reads the top, and not placed yet', before.cached === 2 && before.placed === 0, JSON.stringify(before));
  const shown = await page.evaluate(async () => {
    const m = document.querySelector('.mermaid-block');
    m.scrollIntoView({ block: 'center' });
    for (let i = 0; i < 6 && !m.classList.contains('done'); i++) await new Promise(r => requestAnimationFrame(r));
    const title = m.querySelector('.group-title'), t = title?.getBoundingClientRect(), g = m.querySelector('.cluster rect')?.getBoundingClientRect();
    return { done: m.classList.contains('done'), draws: window.readout.diagramWork().draws, last: title?.parentElement.lastElementChild === title, left: t && g ? Math.round(t.left - g.left) : null,
      shadow: [...m.querySelectorAll('.node rect, .cluster rect')].map(e => getComputedStyle(e).filter).filter(f => f !== 'none') };
  });
  check('one reached is there within a few frames, not drawn again', shown.done && shown.draws === 2, JSON.stringify(shown));
  check('a group\'s title stands over the lines, at its top left; nothing has a shadow', shown.last && shown.left >= 0 && shown.left <= 20 && !shown.shadow.length, JSON.stringify(shown));
  await page.close();
}

check('no page errors', errors.length === 0, JSON.stringify(errors));
await browser.close();
server.close();
console.log(failures ? `${failures} failure(s)` : 'all passed');
process.exit(failures ? 1 : 0);
