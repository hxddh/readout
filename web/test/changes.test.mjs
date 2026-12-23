// 7.0, page side: bars beside the lines that changed, the reader's place,
// selection and scrolled code through an edit, marks that stay while they are
// on screen, Back and Forward, and find in wide code.
// Usage: BROWSER=webkit node test/changes.test.mjs  (requires web/build.mjs to have run)
import { launchBrowser } from './engine.mjs';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { collectPageErrors } from './pageerrors.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const p = join('build/Web', decodeURIComponent(req.url.split('?')[0]));
  if (!existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' });
  res.end(readFileSync(p));
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await launchBrowser();

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`ok: ${name}`);
  else { console.log(`FAIL: ${name} ${extra}`); failures++; }
}
const errors = [];
let pages = 0;

async function newPage({ width = 900, height = 700 } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  collectPageErrors(page, errors, `page ${++pages}: `);
  await page.addInitScript(() => {
    window.__msgs = [];
    window.webkit = { messageHandlers: { readout: { postMessage: m => window.__msgs.push(m) } } };
  });
  await page.goto(`${base}/reader.html`);
  await page.waitForFunction(() => window.readout && window.__msgs.some(m => m.type === 'ready'));
  await page.evaluate(() => window.readout.setAppearance({ dark: false, accent: '#0a84ff', fontSize: 16 }));
  return page;
}

const patch = (version, ops, extra = {}) => ({ version, reset: false, rewrite: false, ops, marks: [], deletions: [], toc: [], tasks: { done: 0, total: 0 }, ...extra });
function doc(n, extra = {}, html = i => `<p>para ${i} ${'lorem ipsum dolor sit amet '.repeat(6)}</p>`) {
  const ops = [];
  for (let i = 1; i <= n; i++) ops.push({ op: 'insert', slot: i, after: i - 1, html: html(i), kind: 'paragraph' });
  return patch(1, ops, { reset: true, ...extra });
}
const key = (page, k, o = {}) => page.evaluate(([k, o]) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o })), [k, o]);

const wait = (page, ms) => page.waitForTimeout(ms);
/** Until nothing has scrolled for 20 frames and 300 ms (a busy machine draws a smooth scroll slowly). */
const settled = page => page.evaluate(() => new Promise(done => {
  const began = performance.now();
  let last = '', since = began, frames = 0;
  const frame = () => {
    const now = [scrollY, ...[...document.querySelectorAll('pre, .table-wrap')].map(e => e.scrollLeft)].join(), t = performance.now();
    if (now !== last) { last = now; since = t; frames = 0; } else frames++;
    if ((frames >= 20 && t - since > 300) || t - began > 10000) done(); else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}));
const apply = (page, p) => page.evaluate(p => window.readout.apply(p), p);
/** Blocks of any kind: [kind, html, src] each. */
const blocks = list => patch(1, list.map(([kind, html, src], i) => ({ op: 'insert', slot: i + 1, after: i, html, kind, src })), { reset: true });
const filler = (n, from = 0) => Array.from({ length: n }, (_, i) => ['paragraph', `<p>filler ${from + i} ${'lorem ipsum dolor sit amet '.repeat(6)}</p>`, `filler ${from + i}`]);
/** The bar's spans beside block `slot`, in px from the top of the window. */
const bars = (page, slot) => page.evaluate(slot => {
  const el = document.querySelector(`.blk[data-slot="${slot}"]`), top = el.getBoundingClientRect().top;
  const px = [...el.style.getPropertyValue('--bars').matchAll(/var\(--accent\) (-?\d+)px/g)].map(m => +m[1] + top);
  return { lines: el.classList.contains('m-lines'), spans: Array.from({ length: px.length / 2 }, (_, i) => [px[2 * i], px[2 * i + 1]]) };
}, slot);
const at = (src, ...parts) => parts.flatMap(p => { const i = src.indexOf(p); return [i, i + p.length]; });
const covers = (span, r) => span[0] <= r.top + 6 && span[1] >= r.bottom - 6;
const rect = (page, js) => page.evaluate(js => { const r = new Function(`return ${js}`)().getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; }, js);
const code = lines => `<div class="code-block" data-lang="text"><pre><code>${lines.join('\n')}</code></pre></div>`;
const fence = lines => '```text\n' + lines.join('\n') + '\n```';

// 1. Bars by line.
{
  const page = await newPage();
  const rows = Array.from({ length: 8 }, (_, i) => [`Row ${i}`, `${i * 10} ms`]);
  const table = rows => `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Time</th></tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  const src = rows => `| Name | Time |\n| --- | --- |\n${rows.map(r => `| ${r.join(' | ')} |`).join('\n')}`;
  const text = 'The cache keeps every entry for one hour and then drops it. '.repeat(3) + 'After that the store is asked again, see [the notes](https://example.com/one/hour/cache) for why. ' + 'Nothing else reads from it while that happens, which is what keeps it simple. '.repeat(3);
  const html = t => `<p>${t.replace(/\[(.*?)\]\((.*?)\)/, '<a href="$2">$1</a>')}</p>`;
  await apply(page, blocks([['table', table(rows), src(rows)], ['paragraph', html(text), text], ...filler(3)]));
  const rows2 = rows.map((r, i) => i === 5 ? [r[0], '99 ms'] : r), t2 = text.replace('asked again', 'asked twice'), s2 = src(rows2);
  await apply(page, patch(2, [
    { op: 'replace', slot: 1, change: 'content', kind: 'table', html: table(rows2), src: s2 },
    { op: 'replace', slot: 2, change: 'content', kind: 'paragraph', html: html(t2), src: t2 },
  ], { marks: [{ slot: 1, kind: 'modified', diff: 'x', at: at(s2, '99') }, { slot: 2, kind: 'modified', diff: 'x', at: at(t2, 'twice') }] }));
  const first = await bars(page, 1);   // (drawn with the patch: no frame shows another bar)
  const row = await rect(page, 'document.querySelectorAll("tbody tr")[5]');
  check('a table\'s bar is beside the row that changed', first.spans.length === 1 && Math.abs(first.spans[0][0] - row.top) <= 2 && Math.abs(first.spans[0][1] - row.bottom) <= 2, JSON.stringify({ first, row }));
  const word = async w => page.evaluate(w => { const p = document.querySelector('.blk[data-slot="2"] p'); for (const n of p.childNodes) { const i = (n.data ?? '').indexOf(w); if (i < 0) continue; const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + w.length); const b = r.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; } }, w);
  const para = await bars(page, 2), line = await word('twice'), whole = await rect(page, 'document.querySelector(".blk[data-slot=\\"2\\"] p")');
  check('a paragraph\'s bar is beside the line that changed', para.spans.length === 1 && covers(para.spans[0], line) && para.spans[0][1] - para.spans[0][0] < 32 && whole.bottom - whole.top > 120, JSON.stringify({ para, line, whole }));
  await page.setViewportSize({ width: 520, height: 700 });
  await wait(page, 400);
  const narrow = await bars(page, 2), line2 = await word('twice');
  check('the bar follows its line as the window narrows', narrow.spans.length === 1 && covers(narrow.spans[0], line2), JSON.stringify({ narrow, line2 }));
  await page.setViewportSize({ width: 900, height: 700 });
  // Words only taken out, and an address changed: the line they are on.
  const t3 = t2.replace(' and then drops it', ''), gone = t3.indexOf('one hour') + 8, t4 = t2.replace('/one/hour/', '/two/hours/');
  await apply(page, patch(3, [{ op: 'replace', slot: 2, change: 'content', kind: 'paragraph', html: html(t3), src: t3 }], { marks: [{ slot: 1, kind: 'modified' }, { slot: 2, kind: 'modified', diff: 'x', at: [gone, gone] }] }));
  const out = await bars(page, 2), hour = await word('one hour');
  check('words taken out: the bar is beside the line they were on', out.spans.length === 1 && covers(out.spans[0], hour), JSON.stringify({ out, hour }));
  await apply(page, patch(4, [{ op: 'replace', slot: 2, change: 'content', kind: 'paragraph', html: html(t4), src: t4 }], { marks: [{ slot: 1, kind: 'modified' }, { slot: 2, kind: 'modified', diff: 'x', at: at(t4, 'two/hours') }] }));
  const link = await bars(page, 2), a = await rect(page, 'document.querySelector(".blk[data-slot=\\"2\\"] a")');
  check('a link\'s address changed: the bar is beside the link', link.spans.length === 1 && covers(link.spans[0], a), JSON.stringify({ link, a }));
  // No places: the whole block, as before.
  await apply(page, patch(5, [{ op: 'replace', slot: 2, change: 'content', kind: 'paragraph', html: html(t3), src: t3 }], { marks: [{ slot: 1, kind: 'modified' }, { slot: 2, kind: 'modified', diff: 'x' }] }));
  const all = await page.evaluate(() => { const b = document.querySelector('.blk[data-slot="2"]'), c = getComputedStyle(b, '::before'); return { lines: b.classList.contains('m-lines'), h: parseFloat(c.height), of: b.getBoundingClientRect().height }; });
  check('a block changed throughout has its bar all along', !all.lines && all.h > all.of * 0.7, JSON.stringify(all));
  const kept = await bars(page, 1);
  check('the other block\'s bar stays as it was', kept.spans.length === 1 && Math.abs(kept.spans[0][1] - kept.spans[0][0] - (row.bottom - row.top)) <= 2, JSON.stringify(kept));
  await page.close();
}

// 2. The line being read stays where it is while its own block is edited:
//    below it, above it, in long code and in a long table.
{
  const page = await newPage();
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i} of the code`);
  await apply(page, blocks([...filler(6), ['code', code(lines), fence(lines)], ...filler(12, 6)]));
  await wait(page, 300);
  await page.evaluate(() => { const r = document.querySelector('.blk[data-slot="7"]').getBoundingClientRect(); window.scrollTo(0, scrollY + r.top + 1500); });
  await wait(page, 500);
  const where = text => page.evaluate(text => {
    const w = document.createTreeWalker(document.querySelector('.blk[data-slot="7"] pre'), NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) { const i = n.data.indexOf(text); if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + text.length); return r.getBoundingClientRect().top; } }
  }, text);
  const top = await page.evaluate(() => { const r = document.querySelector('.blk[data-slot="7"] pre').getBoundingClientRect(); return document.caretRangeFromPoint(r.left + 60, 20)?.startContainer.data?.slice(0, 40) ?? ''; });
  const moves = [];
  let v = 2, now = lines;
  for (const [what, edit] of [
    ['appended', l => [...l, ...Array.from({ length: 40 }, (_, i) => `more ${i}`)]],
    ['inserted above', l => ['a new first line', 'and a second', ...l]],
    ['taken out above', l => l.filter(x => !/^line [3-7] /.test(x))],
    ['above and below', l => ['another', ...l, 'the end']],
  ]) {
    const before = await where('line 80 of');
    now = edit(now);
    await apply(page, patch(v++, [{ op: 'replace', slot: 7, change: 'content', kind: 'code', html: code(now), src: fence(now) }], { marks: [{ slot: 7, kind: 'modified', diff: 'x' }] }));
    const at0 = await where('line 80 of');
    await wait(page, 300);
    moves.push([what, Math.round((at0 - before) * 10) / 10, Math.round((await where('line 80 of') - before) * 10) / 10]);
  }
  check('the line read in long code stays in place as the code is edited around it', moves.every(m => Math.abs(m[1]) <= 1 && Math.abs(m[2]) <= 1), JSON.stringify({ top, moves }));
  await page.close();
}

// 3. The notice floats over the page: showing it moves nothing.
{
  const page = await newPage();
  await apply(page, blocks(filler(8)));
  const top = () => page.evaluate(() => document.querySelector('.blk').getBoundingClientRect().top);
  const a = await top();
  await page.evaluate(() => window.readout.notice('Marked against the last commit'));
  const b = await top();
  await page.evaluate(() => window.readout.hideNotice('Marked against the last commit'));
  check('the notice comes and goes without moving the text', a === b && b === await top(), JSON.stringify([a, b, await top()]));
  await page.close();
}

// 4. The reader's selection, open disclosures and how far they scrolled wide
//    code stay when their block is filled again.
{
  const page = await newPage();
  const lines = Array.from({ length: 12 }, (_, i) => `const value${i} = ${'someLongIdentifier + '.repeat(12)}${i};`);
  const more = n => `<details><summary>More</summary><p>${'hidden text '.repeat(n)}</p></details><details open><summary>Second</summary><p>shown</p></details>`;
  const p = 'Alpha beta gamma delta epsilon zeta.';
  await apply(page, blocks([['paragraph', `<p>${p}</p>`, p], ['code', code(lines), fence(lines)], ['html', more(10), 'm'], ...filler(4)]));
  await wait(page, 200);
  await page.evaluate(() => {
    const t = document.querySelector('.blk[data-slot="1"] p').firstChild;
    getSelection().setBaseAndExtent(t, 6, t, 16);   // beta gamma
    document.querySelector('.blk[data-slot="2"] pre').scrollLeft = 300;
    const [a, b] = document.querySelectorAll('.blk[data-slot="3"] details'); a.open = true; b.open = false;
  });
  await wait(page, 200);
  const p2 = 'Now alpha: Alpha beta gamma delta epsilon and zeta.', l2 = [...lines, 'last'];
  await apply(page, patch(2, [
    { op: 'replace', slot: 1, change: 'content', kind: 'paragraph', html: `<p>${p2}</p>`, src: p2 },
    { op: 'replace', slot: 2, change: 'content', kind: 'code', html: code(l2), src: fence(l2) },
    { op: 'replace', slot: 3, change: 'content', kind: 'html', html: more(12), src: 'm2' },
  ], { marks: [1, 2, 3].map(slot => ({ slot, kind: 'modified', diff: 'x' })) }));
  await wait(page, 300);
  const r = await page.evaluate(() => ({ sel: getSelection().toString(), left: document.querySelector('.blk[data-slot="2"] pre').scrollLeft, open: [...document.querySelectorAll('.blk[data-slot="3"] details')].map(d => d.open) }));
  check('a selection stays on its words through an edit', r.sel === 'beta gamma', JSON.stringify(r));
  check('wide code stays scrolled through an edit', r.left === 300, JSON.stringify(r));
  check('disclosures stay as the reader left them through an edit', JSON.stringify(r.open) === '[true,false]', JSON.stringify(r));
  await page.close();
}

// 5. What the reader is looking at does not vanish: a removed text they
//    opened, read meanwhile and no longer sent; a second edit to a block is
//    read anew.
{
  const page = await newPage();
  await apply(page, blocks(filler(30)));
  await apply(page, patch(2, [{ op: 'replace', slot: 2, change: 'content', kind: 'paragraph', html: '<p>edited once</p>', src: 'edited once' }], { marks: [{ slot: 2, kind: 'modified', diff: 'x' }], deletions: [{ id: 5, after: 3, count: 1, preview: 'the removed words' }] }));
  await page.evaluate(() => document.querySelector('.del-mark > button').click());
  await wait(page, 1300);
  const read = await page.evaluate(() => window.__msgs.filter(m => m.type === 'read').flatMap(m => m.slots));
  await apply(page, patch(3, []));
  const pop = await page.evaluate(() => ({ text: document.querySelector('.del-pop')?.textContent, bar: document.querySelector('.blk[data-slot="2"]').className }));
  check('removed text the reader opened stays open, a bar read stays while on screen', read.includes(2) && pop.text === 'the removed words' && /m-modified/.test(pop.bar), JSON.stringify({ read, pop }));
  await page.evaluate(() => { window.__msgs.length = 0; });
  const edit = (v, t) => apply(page, patch(v, [{ op: 'replace', slot: 2, change: 'content', kind: 'paragraph', html: `<p>${t}</p>`, src: t }], { marks: [{ slot: 2, kind: 'modified', diff: 'y' }] }));
  await edit(4, 'edited twice');
  await wait(page, 500);
  await edit(5, 'edited three times');
  await wait(page, 500);
  const early = await page.evaluate(() => window.__msgs.filter(m => m.type === 'read').length);
  await wait(page, 700);
  const late = await page.evaluate(() => window.__msgs.filter(m => m.type === 'read').length);
  check('an edit to a block being read starts its reading over', early === 0 && late === 1, JSON.stringify({ early, late }));
  await page.close();
}

// 6. N pressed again before the scroll has landed goes on, a change each
//    time; to where a long block changed.
{
  const page = await newPage();
  const rows = Array.from({ length: 90 }, (_, i) => `<tr><td>Row ${i}</td><td>v${i}</td></tr>`).join('');
  const src = `| a | b |\n| --- | --- |\n${Array.from({ length: 90 }, (_, i) => `| Row ${i} | v${i} |`).join('\n')}`;
  await apply(page, blocks([...filler(100), ['table', `<div class="table-wrap"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody>${rows}</tbody></table></div>`, src], ...filler(10, 100)]));
  const marks = [10, 30, 50, 70].map(slot => ({ slot, kind: 'inserted' }));
  await apply(page, patch(2, [], { marks: [...marks, { slot: 101, kind: 'modified', diff: 'x', at: at(src, 'v70') }] }));
  const went = [];
  for (let i = 0; i < 3; i++) { await key(page, 'n'); went.push(await page.evaluate(() => +document.activeElement.dataset.slot)); await wait(page, 80); }
  await key(page, 'n', { shiftKey: true }); went.push(await page.evaluate(() => +document.activeElement.dataset.slot));
  check('N pressed quickly goes on to the next change each time, Shift-N back', JSON.stringify(went) === '[10,30,50,30]', JSON.stringify(went));
  await settled(page);
  await page.evaluate(() => { const r = document.querySelector('.blk[data-slot="90"]').getBoundingClientRect(); window.scrollTo({ top: scrollY + r.top, behavior: 'instant' }); });
  await wait(page, 200);
  await key(page, 'n'); await settled(page);
  const row = await rect(page, 'document.querySelectorAll("tbody tr")[70]');
  check('N on a long table lands on the row that changed', row.top > 100 && row.bottom < 500, JSON.stringify(row));
  await page.close();
}

// 7. Back and Forward: to where a jump left from; one step for a series of N.
{
  const page = await newPage();
  const list = filler(80); list[59] = ['heading', '<h2 id="far">Far</h2>', '## Far']; list[2] = ['paragraph', '<p><a href="#far">go</a></p>', '[go](#far)'];
  await apply(page, blocks(list));
  await apply(page, patch(2, [], { marks: [20, 40, 70].map(slot => ({ slot, kind: 'inserted' })) }));
  const y = () => page.evaluate(() => Math.round(scrollY));
  const go = async js => { await page.evaluate(js); await settled(page); return y(); };
  await page.evaluate(() => window.scrollTo(0, 60)); await wait(page, 100);
  const start = await y();
  const far = await go("document.querySelector('a').click()");
  const back = await go('window.readout.back()'), again = await go('window.readout.forward()'), back2 = await go('window.readout.back()');
  check('Back returns to where a link was followed, Forward goes again', far > 1000 && Math.abs(back - start) <= 1 && Math.abs(again - far) <= 1 && Math.abs(back2 - start) <= 1, JSON.stringify({ start, far, back, again, back2 }));
  await go('window.readout.nextChange()'); await go('window.readout.nextChange()');
  const last = await go('window.readout.nextChange()'), home = await go('window.readout.back()');
  check('Back after several N returns to where the reader was before them', last > 1000 && Math.abs(home - start) <= 1, JSON.stringify({ start, last, home }));
  const none = await page.evaluate(() => { window.__msgs.length = 0; window.readout.back(); return window.__msgs.map(m => m.type); });
  check('nowhere to go back to: the app is told (it beeps)', JSON.stringify(none) === '["nothing"]', JSON.stringify(none));
  await page.close();
}

// 8. Find in code and tables wider than the column brings the match into view.
{
  const page = await newPage();
  const lines = ['short', `${'x '.repeat(200)}needle ${'y '.repeat(50)}`, 'needle at the start'];
  const cols = Array.from({ length: 24 }, (_, i) => i);
  const wide = `<div class="table-wrap"><table><thead><tr>${cols.map(i => `<th>Column ${i}</th>`).join('')}</tr></thead><tbody><tr>${cols.map(i => `<td>${i === 20 ? 'haystack' : `cell_number_${i}`}</td>`).join('')}</tr></tbody></table></div>`;
  await apply(page, blocks([...filler(3), ['code', code(lines).replace('data-lang="text"', 'data-lang="js"'), fence(lines)], ['table', wide, 't'], ...filler(12)]));
  await wait(page, 400);
  const seen = box => page.evaluate(box => { const r = [...CSS.highlights.get('ro-find-cur')][0], x = document.createRange(); x.setStart(r.startContainer, r.startOffset); x.setEnd(r.endContainer, r.endOffset); const a = x.getBoundingClientRect(), b = document.querySelector(box).getBoundingClientRect(); return { in: a.left >= b.left && a.right <= b.right, left: document.querySelector(box).scrollLeft }; }, box);
  await page.evaluate(() => window.readout.find('needle')); await settled(page);
  const one = await seen('.code-block pre');
  await page.evaluate(() => window.readout.find('haystack')); await settled(page);
  const two = await seen('.table-wrap');
  check('a match far along a line of code scrolls into view', one.in && one.left > 100, JSON.stringify(one));
  check('a match in a far column of a wide table scrolls into view', two.in && two.left > 100, JSON.stringify(two));
  await page.close();
}

// 9. An image whose file is not there says which.
{
  const page = await newPage();
  await apply(page, blocks([['paragraph', '<p>Before <img src="readout://file/tmp/docs/flow%20chart.png" alt="x"> after</p>', 'x'], ...filler(2)]));
  await page.evaluate(() => { const i = document.querySelector('img'); if (!document.querySelector('.img-missing')) i.dispatchEvent(new Event('error')); });
  const r = await page.evaluate(() => { const n = document.querySelectorAll('.img-missing'); return { n: n.length, text: n[0]?.textContent, title: n[0]?.title, img: getComputedStyle(document.querySelector('img')).display }; });
  check('a missing image says which file is not found', r.n === 1 && r.text === 'Image not found: flow chart.png' && r.title === '/tmp/docs/flow chart.png' && r.img === 'none', JSON.stringify(r));
  await page.close();
}

await browser.close();
server.close();
if (errors.length) { failures++; console.log('page errors:', errors.slice(0, 5)); }
console.log(failures ? `${failures} change checks failed` : 'all change checks passed');
process.exit(failures ? 1 : 0);
