// Layout checks of chat B screens in a real browser at small phone sizes (iPhone SE 375×667, Android 360×640).
// Catches what jsdom e2e cannot: overlaps, tap target sizes, what is visible without scrolling.
//   HF-002  the 🧪 test button is not over the header (level badge, «+ Приход», role label) and not over the tabs
//   HF-007  every tap target on B screens is at least 44×44 (UI-17)
//   HF-003  till: after typing the amount, the total and «Начислить» are visible without scrolling, above the tabs
//   B3      a usual sale (300 000) takes ≤ 5 taps: scan, 3 · 00 · 000, «Начислить»
//   HF-004  rules: dropdown values fit their box; the save bar covers no field when one is focused
//
// Needs a local worker (npm run dev) and playwright-core (npm i --no-save playwright-core).
// Run: node apps/miniapp/test/layout.mjs [--base=http://127.0.0.1:8787] [--key=local-test-key]
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const BASE = String(args.base || 'http://127.0.0.1:8787');
const KEY = String(args.key || 'local-test-key');
if (/workers\.dev|honeyflowers/.test(BASE) && !args.force) { console.error('Local only (use --force for a test stand).'); process.exit(2); }

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { console.error('playwright-core is missing: npm i --no-save playwright-core'); process.exit(2); }
const browser = await (async () => {
  for (const t of [{ channel: 'chrome' }, { channel: 'msedge' }, { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' }]) {
    try { return await chromium.launch({ headless: true, ...t }); } catch { /* next */ }
  }
  throw new Error('No Chrome/Edge found');
})();

const SIZES = { se: { width: 375, height: 667 }, android: { width: 360, height: 640 } };
const api = (user, method, p, body) => fetch(BASE + p, { method, headers: { 'X-Test-User': String(user), 'X-Test-Key': KEY, 'X-Test-Name': 'Layout', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) pass++; else fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  — ' + detail}`); };

async function open(size, user, name) {
  const ctx = await browser.newContext({ viewport: SIZES[size], deviceScaleFactor: 1, isMobile: true, hasTouch: true, locale: 'ru-RU' });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/?testUser=${user}&testName=${encodeURIComponent(name)}&testKey=${encodeURIComponent(KEY)}`);
  await page.waitForTimeout(1200);
  return { ctx, page };
}
const act = async (page, a, extra = '') => { await page.click(`[data-act="${a}"]${extra}`); await page.waitForTimeout(700); };

/** HF-002: the fab sits below the header band and above the tab bar, and covers no header control. */
async function fabClear(page, label) {
  const r = await page.evaluate(() => {
    const fab = document.querySelector('.test-fab');
    if (!fab) return { missing: true };
    const f = fab.getBoundingClientRect();
    const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const tabs = document.querySelector('nav.tabs')?.getBoundingClientRect();
    // header controls = anything clickable or a badge in the top 140 px of the page
    const covered = [...document.querySelectorAll('button, a, [data-act], .lvl, .badge, .role, h1, h2')]
      .filter((e) => e !== fab && !fab.contains(e))
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.top < 140 && hit(r, f))
      .map(({ e }) => (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 30));
    return { top: f.top, overTabs: tabs ? hit(f, tabs) : false, covered, size: [f.width, f.height] };
  });
  check(`HF-002 ${label}: test button present`, !r.missing);
  if (r.missing) return;
  check(`HF-002 ${label}: test button not over the header`, r.top >= 140 && r.covered.length === 0, `top ${Math.round(r.top)}, covers ${r.covered.join(' | ')}`);
  check(`HF-002 ${label}: test button not over the tabs`, !r.overTabs);
  check(`HF-002 ${label}: test button ≥ 44 px`, r.size[0] >= 44 && r.size[1] >= 44, r.size.join('×'));
}

/** HF-007 / UI-17: every visible tap target is at least 44×44 (checkboxes: their label row). */
async function tapTargets(page, label, skip = '') {
  const small = await page.evaluate((skipSel) => {
    const out = [];
    for (const el of document.querySelectorAll('button, a[href], [data-act], select, input:not([type=checkbox]):not([type=radio]):not([type=hidden])')) {
      if (skipSel && el.closest(skipSel)) continue;
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      if (!r.width || !r.height || s.visibility === 'hidden' || s.display === 'none') continue;
      if (el.closest('.hc, .comb, svg')) continue; // honeycomb cells are drawn shapes, tapped as a group
      if (r.height < 43.5 || r.width < 43.5) out.push(`${(el.getAttribute('aria-label') || el.textContent || el.getAttribute('data-act') || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 30)} ${Math.round(r.width)}×${Math.round(r.height)}`);
    }
    for (const cb of document.querySelectorAll('input[type=checkbox]')) {
      const row = cb.closest('label'); const r = (row || cb).getBoundingClientRect();
      if (r.height && r.height < 43.5) out.push(`checkbox row ${Math.round(r.height)}`);
    }
    return out;
  }, skip);
  check(`HF-007 ${label}: tap targets ≥ 44 px`, small.length === 0, small.slice(0, 6).join(' | '));
}

const stamp = Date.now() % 1e6;
for (const size of Object.keys(SIZES)) {
  // client: first entry, rules/consent, then the card
  let code = null;
  const cUser = 960000000 + stamp * 10 + (size === 'se' ? 1 : 2);
  {
    const { ctx, page } = await open(size, cUser, 'Layout');
    await tapTargets(page, `${size} client onboarding`);
    const legal = await page.$('[data-act="openLegal"]');
    if (legal) { await legal.click(); await page.waitForTimeout(600); await tapTargets(page, `${size} client legal`); }
    const reg = await api(cUser, 'POST', '/api/test/register', { phone: `+99890${String(cUser).slice(-7)}`, name: 'Layout', consent: true });
    check(`${size} client registered`, reg.status === 201, String(reg.status));
    await page.reload(); await page.waitForTimeout(1200);
    code = (await (await api(cUser, 'GET', '/api/me')).json())?.client?.code ?? null;
    await fabClear(page, `${size} client home`);
    await tapTargets(page, `${size} client home`);
    await ctx.close();
  }
  // florist: till
  const fUser = 961000000 + stamp * 10 + (size === 'se' ? 1 : 2);
  await api(fUser, 'POST', '/api/test/role', { role: 'florist' });
  {
    const { ctx, page } = await open(size, fUser, 'Флорист');
    await fabClear(page, `${size} florist till`);
    await tapTargets(page, `${size} florist till`);
    // HF-003: client found → amount typed → the total and the button are on screen, above the tabs
    if (code) {
      await page.fill('#q', code); await page.click('[data-act="search"]'); await page.waitForTimeout(900);
      // B3 tap count for a usual sale of 300 000: [scan QR — 1] + «3» «00» «000» + «Начислить» = 5
      const hidden = await page.evaluate(() => {
        const foot = document.querySelector('.till-foot')?.getBoundingClientRect();
        const limit = foot ? foot.top : innerHeight;
        return [...document.querySelectorAll('.pad button, .amount-row .erase')].filter((k) => { const r = k.getBoundingClientRect(); return r.top < 0 || r.bottom > limit + 0.5; }).map((k) => k.textContent);
      });
      check(`B3 ${size} till: the whole keypad is visible above the total, no scrolling`, hidden.length === 0, `hidden: ${hidden.join(' ')}`);
      let taps = 1; // the QR scan (in a browser we search by the card code instead)
      for (const k of ['3', '00', '000']) { await page.click(`[data-act="key"][data-k="${k}"]`); taps++; }
      await page.waitForTimeout(900);
      const r = await page.evaluate(() => {
        const b = document.querySelector('[data-act="charge"]')?.getBoundingClientRect();
        const calc = document.querySelector('.calc');
        const tabs = document.querySelector('nav.tabs')?.getBoundingClientRect();
        return b ? { top: b.top, bottom: b.bottom, limit: tabs ? tabs.top : innerHeight, calcTop: calc?.getBoundingClientRect().top ?? -1, calcText: calc?.textContent ?? '', enabled: !document.querySelector('[data-act="charge"]').disabled } : null;
      });
      check(`HF-003 ${size} till: «Начислить» visible above the tabs without scrolling`, !!r && r.top >= 0 && r.bottom <= r.limit + 0.5, JSON.stringify(r));
      check(`HF-003 ${size} till: the total is visible too`, !!r && r.calcTop >= 0 && /К оплате/.test(r.calcText), r?.calcText?.slice(0, 60));
      check(`HF-003 ${size} till: the button is ready`, !!r && r.enabled);
      await tapTargets(page, `${size} florist till with client`);
      const shown = await page.textContent('.amount-disp');
      check(`B3 ${size} till: «3 · 00 · 000» = 300 000`, /300\s000/.test(shown ?? ''), shown);
      await page.click('[data-act="charge"]'); taps++;
      const done = await page.waitForSelector('[data-act="nextBuy"]', { timeout: 6000 }).then(() => true).catch(() => false);
      check(`B3 ${size} till: a usual sale in ≤ 5 taps (measured ${taps})`, taps <= 5 && done, `taps ${taps}, result screen ${done}`);
    }
    for (const tab of ['stock', 'fresh']) {
      const t = await page.$(`nav.tabs [data-tab="${tab}"]`);
      if (t) { await t.click(); await page.waitForTimeout(700); await fabClear(page, `${size} florist ${tab}`); break; }
    }
    await ctx.close();
  }
  // owner: start screen and rules
  const oUser = 962000000 + stamp * 10 + (size === 'se' ? 1 : 2);
  await api(oUser, 'POST', '/api/test/role', { role: 'owner' });
  {
    const { ctx, page } = await open(size, oUser, 'Владелица');
    await fabClear(page, `${size} owner start`);
    await tapTargets(page, `${size} owner start`, '.stock, .st');
    // HF-004: open «Правила» (own tab, or «Ещё» when the stock navigation is on)
    let rulesOpen = false;
    for (const sel of ['nav.tabs [data-tab="rules"]', '[data-act="stMore"]']) {
      const el = await page.$(sel); if (!el) continue;
      await el.click(); await page.waitForTimeout(600);
      const go = await page.$('[data-act="stMoreGo"][data-tab="rules"]'); if (go) { await go.click(); await page.waitForTimeout(800); }
      if (await page.$('[data-act="saveRules"]')) { rulesOpen = true; break; }
    }
    check(`HF-004 ${size} rules opened`, rulesOpen);
    if (rulesOpen) {
      const clipped = await page.evaluate(() => [...document.querySelectorAll('select')].filter((s) => {
        const o = s.options[s.selectedIndex]; if (!o || !s.getBoundingClientRect().width) return false;
        const c = document.createElement('canvas').getContext('2d'); c.font = getComputedStyle(s).font;
        return c.measureText(o.text).width > s.clientWidth - 28; // minus the arrow and padding
      }).map((s) => s.options[s.selectedIndex].text));
      check(`HF-004 ${size} rules: dropdown values not cut`, clipped.length === 0, clipped.join(' | '));
      // focus each field: it must end up above the save bar
      const covered = [];
      for (const el of await page.$$('.scr input:not([type=checkbox]):not([disabled]), .scr select')) {
        await el.focus(); await el.scrollIntoViewIfNeeded(); await page.waitForTimeout(60);
        const hit = await el.evaluate((e) => { const r = e.getBoundingClientRect(), bar = document.querySelector('.sticky-save')?.getBoundingClientRect(); return bar && r.bottom > bar.top + 1 && r.top < bar.bottom ? (e.id || e.getAttribute('aria-label') || e.dataset.key) : null; });
        if (hit) covered.push(hit);
      }
      check(`HF-004 ${size} rules: the save bar covers no focused field`, covered.length === 0, covered.join(' | '));
      await tapTargets(page, `${size} owner rules`);
    }
    await ctx.close();
  }
}

await browser.close();
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
