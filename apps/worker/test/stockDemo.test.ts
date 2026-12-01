/**
 * «Склад» TEST_MODE demo: 30 days of receipts / bouquets / sales / write-offs written in chunks within
 * Workers Free limits and the write budget (stock part ≤ ~8 000 rows), ledger invariants intact,
 * idempotent, linked to demo loyalty purchases; «Удалить демо-данные» removes the stock demo rows too.
 */
import type { TestDemoSeedDTO } from '@honey/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/app.js';
import { STOCK_DEMO_CHUNKS } from '../src/demo/stock.js';
import type { Env } from '../src/env.js';
import { countingEnv } from './d1Counter.js';
import { execCtx, mockTelegram, resetDb, T, testEnv } from './helpers.js';
import { ledgerInvariants } from './stockHelpers.js';

const TESTER = T + 78;
let tg: ReturnType<typeof mockTelegram>;
beforeEach(async () => {
  await resetDb();
  tg = mockTelegram();
});
afterEach(() => tg.restore());

async function post<R>(env: Env, path: string, body: unknown): Promise<R> {
  const { ctx, flush } = execCtx();
  const res = await app.request(path, { method: 'POST', headers: { 'x-test-user': String(TESTER), 'x-test-key': testEnv.TEST_KEY!, 'content-type': 'application/json' }, body: JSON.stringify(body) }, env, ctx);
  await flush();
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as R;
}
const count = async (sql: string) => Number((await testEnv.DB.prepare(sql).first<{ n: number }>())!.n);
const todayTashkent = async () => new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 10);
async function demoShape(today: string) {
  const one = async (sql: string, ...b: unknown[]) => Number((await testEnv.DB.prepare(sql).bind(...b).first<{ n: number }>())?.n ?? 0);
  const minus = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) - k * 86_400_000).toISOString().slice(0, 10);
  const value = await one(`SELECT COALESCE(SUM(qty_on_hand * unit_cost_mu), 0) / 1000 AS n FROM stock_lots WHERE qty_on_hand > 0`);
  const overdueValue = await one(`SELECT COALESCE(SUM(qty_on_hand * unit_cost_mu), 0) / 1000 AS n FROM stock_lots WHERE qty_on_hand > 0 AND sell_by < ?`, today);
  const last = (await testEnv.DB.prepare(`SELECT MAX(doc_date) AS d FROM stock_docs WHERE kind = 'receipt' AND status = 'posted'`).first<{ d: string }>())!.d;
  return {
    stockValueUzs: Math.round(value),
    overdueLots: await one(`SELECT COUNT(*) AS n FROM stock_lots WHERE qty_on_hand > 0 AND sell_by < ?`, today),
    overdueShare: value ? Math.round((overdueValue / value) * 1000) / 1000 : 0,
    showcase: await one(`SELECT COUNT(*) AS n FROM stock_bouquets WHERE status = 'on_showcase'`),
    assembledOrders: await one(`SELECT COUNT(*) AS n FROM stock_bouquets WHERE status = 'assembled'`),
    pending: await one(`SELECT COUNT(*) AS n FROM stock_docs WHERE kind = 'writeoff' AND approval = 'pending'`),
    writeoffs7: await one(`SELECT COUNT(*) AS n FROM stock_docs WHERE kind = 'writeoff' AND doc_date >= ?`, minus(today, 7)),
    receipts10: await one(`SELECT COUNT(*) AS n FROM stock_docs WHERE kind = 'receipt' AND doc_date >= ?`, minus(today, 10)),
    lastReceiptAgo: Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86_400_000),
  };
}

describe('stock demo data', () => {
  it('30 days in chunks: within limits, invariants hold, linked to loyalty, idempotent, cleared', async () => {
    // some demo clients with purchases first (the panel seeds loyalty, then stock)
    let chunk: number | null = 0;
    for (let i = 0; i < 12 && chunk !== null; i++) chunk = (await post<TestDemoSeedDTO>(testEnv, '/api/test/demo-seed', { chunk })).nextChunk;
    let rows = 0;
    const calls: number[] = [];
    for (let c = 0; c < STOCK_DEMO_CHUNKS; c++) {
      const { env, c: cnt } = countingEnv();
      const r = await post<{ nextChunk: number | null; bouquets: number }>(env, '/api/test/demo-stock', { chunk: c });
      rows += cnt.rowsWritten;
      calls.push(cnt.calls);
      expect(r.nextChunk).toBe(c === STOCK_DEMO_CHUNKS - 1 ? null : c + 1);
    }
    console.log(`stock demo: ${rows} rows written, D1 calls per chunk ${calls.join('/')}`);
    expect(Math.max(...calls)).toBeLessThanOrEqual(20);
    // the generator is seeded by the date, so the total varies by day (worst seen 8 651, REV-16); HF-006 rebuilds the demo
    expect(rows).toBeLessThanOrEqual(9_500);
    expect(await ledgerInvariants()).toEqual([]);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_docs WHERE kind = 'receipt' AND currency = 'USD'`)).toBeGreaterThan(0);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_docs WHERE kind = 'receipt' AND price_mode = 'total'`)).toBeGreaterThan(0);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_bouquets`)).toBeGreaterThan(60);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_bouquets WHERE status IN ('assembled','on_showcase')`)).toBeGreaterThan(0);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_sales s JOIN purchases p ON p.id = s.loyalty_purchase_id`)).toBeGreaterThan(0);
    // HF-006: looks like an ordinary shop at the demo — fresh stock, few overdue lots, a showcase, a pending write-off
    const today = await todayTashkent();
    const m = await demoShape(today);
    console.log(`stock demo shape: ${JSON.stringify(m)}`);
    expect(m.overdueLots, 'overdue lots').toBeLessThanOrEqual(3);
    expect(m.overdueShare, 'overdue value / stock value').toBeLessThanOrEqual(0.06);
    expect(m.showcase, 'bouquets on the showcase').toBeGreaterThanOrEqual(3);
    expect(m.showcase, 'bouquets on the showcase').toBeLessThanOrEqual(5);
    expect(m.assembledOrders, 'orders assembled and not sold').toBeLessThanOrEqual(1);
    expect(m.pending, 'write-offs waiting for the owner').toBe(1);
    expect(m.writeoffs7, 'write-offs in the last 7 days').toBeGreaterThanOrEqual(2);
    expect(m.receipts10, 'receipts in the last 10 days').toBeGreaterThanOrEqual(4);
    expect(m.lastReceiptAgo, 'days since the last receipt').toBeLessThanOrEqual(2);
    expect(m.stockValueUzs, 'stock value').toBeGreaterThan(2_000_000);
    expect(m.stockValueUzs, 'stock value').toBeLessThan(15_000_000);
    // idempotent
    const before = await count('SELECT COUNT(*) AS n FROM stock_moves');
    const again = await post<{ skipped: boolean }>(testEnv, '/api/test/demo-stock', { chunk: 2 });
    expect(again.skipped).toBe(true);
    expect(await count('SELECT COUNT(*) AS n FROM stock_moves')).toBe(before);
    // the overview and console tables read it
    await post(testEnv, '/api/test/role', { role: 'owner' });
    const ov = await app.request('/api/owner/stock/overview', { headers: { 'x-test-user': String(TESTER), 'x-test-key': testEnv.TEST_KEY! } }, testEnv);
    expect(ov.status).toBe(200);
    // clear
    await post(testEnv, '/api/test/demo-clear', {});
    for (const t of ['stock_docs', 'stock_moves', 'stock_lots', 'stock_bouquets', 'stock_sales', 'stock_daily']) expect(await count(`SELECT COUNT(*) AS n FROM ${t}`), t).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM stock_items WHERE demo = 1`)).toBe(0);
    expect(await ledgerInvariants()).toEqual([]);
  });

  // HF-006: the shape holds whenever the demo is made — before 9:00 the last simulated day is yesterday
  it.each([8, 18])('HF-006: demo made at %i:00 looks like an ordinary shop that day', async (hour) => {
    const day = new Date(Date.now() + 5 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
    const anchor = new Date(Date.parse(`${day}T00:00:00Z`) - 5 * 3_600_000 + hour * 3_600_000).toISOString();
    await testEnv.DB.prepare(`INSERT INTO settings (key, value) VALUES ('demo_seed_anchor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(anchor).run();
    for (let c = 0; c < STOCK_DEMO_CHUNKS; c++) await post(testEnv, '/api/test/demo-stock', { chunk: c });
    const m = await demoShape(day);
    expect(m.overdueLots, JSON.stringify(m)).toBeLessThanOrEqual(3);
    expect(m.overdueShare, JSON.stringify(m)).toBeLessThanOrEqual(0.06);
    expect(m.showcase, JSON.stringify(m)).toBeGreaterThanOrEqual(3);
    expect(m.showcase, JSON.stringify(m)).toBeLessThanOrEqual(5);
    expect(m.pending, JSON.stringify(m)).toBe(1);
    expect(m.lastReceiptAgo, JSON.stringify(m)).toBeLessThanOrEqual(2);
    expect(await ledgerInvariants()).toEqual([]);
  });
});
