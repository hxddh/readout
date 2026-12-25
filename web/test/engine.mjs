// The browser every suite runs in: WebKit, the engine of WKWebView, unless
// BROWSER names another (chromium, firefox: for comparison only). CHROME_PATH
// launches that browser's binary instead of Playwright's (local runs only).
import { chromium, webkit, firefox } from 'playwright';

const engines = { webkit, chromium, firefox };
const engineName = (process.env.BROWSER || 'webkit').toLowerCase();

/**
 * `folds: false`: no page folds long code (code.js: FOLD_LINES), only past
 * 3,000 lines, for the suites that test how long code is laid out and coloured.
 */
export async function launchBrowser({ folds = true } = {}) {
  if (!engines[engineName]) {
    console.error(`Unknown BROWSER=${process.env.BROWSER}; want webkit | chromium | firefox`);
    process.exit(2);
  }
  console.log(`engine: ${engineName}`);
  const opts = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] } : {};
  const browser = await engines[engineName].launch(opts);
  if (!folds) for (const make of ['newPage', 'newContext']) {
    const own = browser[make].bind(browser);
    browser[make] = async o => { const p = await own(o); await p.addInitScript(() => { globalThis.READOUT_FOLD_LINES = Infinity; }); return p; };
  }
  return browser;
}
