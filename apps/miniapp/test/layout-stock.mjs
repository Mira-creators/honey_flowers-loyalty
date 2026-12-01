// «Склад» layout on real phone sizes (UI-7, UI-18): a real browser renders the built Mini App served by the QA worker.
//   UI-7  — the builder's bottom panel must leave the tiles the main area: ≤ 35 % of the screen on iPhone SE,
//           also with three sorts and a «не хватает» line.
//   UI-18 — «Провести» in the receipt ($, одной суммой) is fully above the bottom navigation without scrolling.
// Needs `playwright-core` and a Chrome (CHROME_PATH, default /usr/bin/google-chrome); without them it prints SKIP.
// Run: a QA worker on E2E_BASE (`QA_PORT=8851 node qa/run.mjs --only=stock` starts one), then
//      E2E_BASE=http://127.0.0.1:8851 E2E_TEST_KEY=qa-test-key node test/layout-stock.mjs
const BASE = process.env.E2E_BASE || "http://127.0.0.1:8851";
const KEY = process.env.E2E_TEST_KEY || "local-test-key";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";

let chromium;
try { ({ chromium } = await import("playwright-core")); } catch { console.log("SKIP layout-stock: playwright-core is not installed"); process.exit(0); }

const results = [];
const check = (name, ok, extra = "") => results.push([ok ? "PASS" : "FAIL", name, ok ? "" : String(extra).slice(0, 300)]);
const curl = (user, method, p, body) => fetch(BASE + p, { method, headers: { "X-Test-User": String(user), "X-Test-Key": KEY, "X-Test-Name": "Curl", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const PHONES = [
  { name: "iPhone SE", width: 375, height: 667 },
  { name: "Android 360×640", width: 360, height: 640 },
  { name: "iPhone 14", width: 390, height: 844 },
];

const O = 910000000 + Math.floor(Math.random() * 80000000), F = O + 1;
const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
try {
  await curl(O, "POST", "/api/test/role", { role: "owner" });
  await curl(F, "POST", "/api/test/role", { role: "florist" });
  await curl(O, "POST", "/api/owner/stock/catalog/seed", {});
  const cat = (await curl(F, "GET", "/api/stock/catalog")).body;
  const id = (sku) => cat.items.find((i) => i.sku === sku).id;
  await curl(O, "POST", "/api/stock/receipts", { idempotencyKey: "lay-" + O, currency: "UZS", priceMode: "lines", confirm: true, confirmStop: true,
    lines: [{ itemId: id("RN60"), qty: 50, unit: "base", price: 12000, per: "unit" }, { itemId: id("EUC"), qty: 10, unit: "base", price: 6000, per: "unit" }] });

  for (const ph of PHONES) {
    const ctx = await browser.newContext({ viewport: { width: ph.width, height: ph.height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    // ---- UI-7: florist builder with 3 sorts, one of them short ----
    const p = await ctx.newPage();
    await p.goto(`${BASE}/?testUser=${F}&testName=${encodeURIComponent("Дилноза")}&testKey=${encodeURIComponent(KEY)}`);
    await p.click('[data-act="stTab"][data-tab="bouquet"]', { timeout: 15000 });
    await p.waitForSelector(`[data-item="${id("RN60")}"]`, { timeout: 15000 });
    // HF-005: an empty bouquet — the panel is one line, at least two rows of tiles are visible above it
    const e = await p.evaluate(() => {
      const sum = document.getElementById("stSum").getBoundingClientRect();
      const tops = [...document.querySelectorAll(".st-tile")].map((t) => t.getBoundingClientRect()).filter((r) => r.top >= 0 && r.bottom <= sum.top + 1).map((r) => Math.round(r.top));
      return { sum: Math.round(sum.height), rows: new Set(tops).size };
    });
    await p.screenshot({ path: `/tmp/layout-${ph.width}-empty.png` });
    check(`HF-005 ${ph.name}: empty bouquet — panel ${e.sum}px (one line ≤ 56), tile rows visible ${e.rows} (≥ 2)`, e.sum <= 56 && e.rows >= 2, JSON.stringify(e));
    for (const sku of ["RN60", "EUC", "KRF"]) await p.click(`[data-item="${id(sku)}"] .st-tile-main`);
    await p.click(`[data-act="stQty"][data-id="${id("EUC")}"]`);
    await p.fill("#stQtyIn", "40");
    await p.click("#stQtyOk");
    await p.waitForSelector('[data-short]');
    const m = await p.evaluate(() => {
      const sum = document.getElementById("stSum").getBoundingClientRect();
      const tabs = document.querySelector(".tabs")?.getBoundingClientRect();
      return { sum: sum.height, vh: innerHeight, tabsTop: tabs ? tabs.top : innerHeight };
    });
    const share = m.sum / m.vh;
    check(`UI-7 ${ph.name}: bottom panel ${Math.round(share * 100)} % of the screen (≤ 35 %)`, share <= 0.35, JSON.stringify(m));
    await p.screenshot({ path: `/tmp/layout-${ph.width}-bouquet.png` });
    // ---- UI-18: owner receipt in $ «одной суммой», two lines ----
    const o = await ctx.newPage();
    await o.goto(`${BASE}/?testUser=${O}&testName=${encodeURIComponent("Велимира")}&testKey=${encodeURIComponent(KEY)}`);
    await o.click('[data-act="stOwnerStock"]', { timeout: 15000 });
    await o.click('[data-act="stGo"][data-s="receipt"]', { timeout: 15000 });
    await o.waitForSelector('[data-change="stRecItem"][data-k="0"]');
    await o.click('[data-act="stRecCur"][data-v="USD"]');
    await o.click('[data-act="stRecMode"][data-v="total"]');
    await o.selectOption('[data-change="stRecItem"][data-k="0"]', id("RN60"));
    await o.fill('[data-input="stRecQty"][data-k="0"]', "2");
    await o.click('[data-act="stRecAdd"]');
    await o.selectOption('[data-change="stRecItem"][data-k="1"]', id("EUC"));
    await o.fill('[data-input="stRecQty"][data-k="1"]', "30");
    if (await o.$("#stRecFx")) await o.fill("#stRecFx", "12850");
    await o.fill("#stRecTotal", "62.5");
    await o.evaluate(() => document.getElementById("scr")?.scrollTo(0, 0));
    const r = await o.evaluate(() => {
      const b = document.querySelector('[data-act="stRecPost"]').getBoundingClientRect();
      const tabs = document.querySelector(".tabs")?.getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, tabsTop: tabs ? tabs.top : innerHeight, vh: innerHeight };
    });
    check(`UI-18 ${ph.name}: «Провести» above the navigation without scrolling (${Math.round(r.bottom)} ≤ ${Math.round(r.tabsTop)})`, r.top >= 0 && r.bottom <= r.tabsTop, JSON.stringify(r));
    await o.screenshot({ path: `/tmp/layout-${ph.width}-receipt.png` });
    await ctx.close();
  }
} catch (e) {
  check("layout run", false, e.stack || e.message);
} finally {
  await browser.close();
}
for (const [s, n, x] of results) console.log(`${s} ${n}${x ? " — " + x : ""}`);
const failed = results.filter((r) => r[0] === "FAIL").length;
console.log(`\nlayout-stock: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
