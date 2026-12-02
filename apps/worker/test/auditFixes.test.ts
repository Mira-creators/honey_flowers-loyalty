/**
 * Regressions of the 27.11 code audit (docs/qa/Ошибки.md, CODE-*): each test failed before the fix.
 */
import type { AssembleResultDTO, StockSaleResultDTO, WriteoffResultDTO } from '@honey/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockTelegram, register } from './helpers.js';
import { bouquet, call, catalog, CLIENT, FLORIST, FLORIST2, item, json, k, ledgerInvariants, OWNER, receive, stockSetup, testEnv } from './stockHelpers.js';

let tg: ReturnType<typeof mockTelegram>;
beforeEach(async () => { tg = mockTelegram(); await stockSetup(); });
afterEach(() => tg.restore());

const sell = (id: string, extra: Record<string, unknown> = {}, user = FLORIST) =>
  call('/api/stock/sales', { user, body: { idempotencyKey: k('sale'), bouquets: [{ id }], paymentMethod: 'cash', ...extra } });

describe('audit 27.11', () => {
  it('CODE-1: a sold bouquet never goes back to the showcase (no second sale, no stems back)', async () => {
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 25 }]))).bouquet;
    expect((await sell(b.id)).status).toBe(201);
    const sc = await call(`/api/stock/bouquets/${b.id}/showcase`, { user: FLORIST2, body: {} });
    expect(sc.status).toBe(409);
    expect((await sc.json() as { error: { code: string } }).error.code).toBe('bouquet_state');
    expect((await sell(b.id)).status).toBe(409);
    expect((await call(`/api/stock/bouquets/${b.id}/disassemble`, { user: FLORIST, body: { idempotencyKey: k('dis'), good: [] } })).status).toBe(409);
    expect((await item('TLR')).qty).toBe(5);
    const paid = await testEnv.DB.prepare(`SELECT COUNT(*) AS n FROM stock_sales WHERE status = 'paid'`).first<{ n: number }>();
    expect(paid!.n).toBe(1);
    // even a direct UPDATE is refused by the transition trigger (migration 0015)
    await expect(testEnv.DB.prepare(`UPDATE stock_bouquets SET status = 'on_showcase' WHERE id = ?`).bind(b.id).run()).rejects.toThrow(/букет уже продан/);
    expect(await ledgerInvariants()).toEqual([]);
  });

  it('CODE-1: an assembled bouquet still goes to the showcase, twice is a no-op', async () => {
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 5 }]))).bouquet;
    for (let i = 0; i < 2; i++) {
      const r = await call(`/api/stock/bouquets/${b.id}/showcase`, { user: FLORIST, body: {} });
      expect(r.status).toBe(200);
      expect((await r.json() as { status: string }).status).toBe('on_showcase');
    }
  });

  it('CODE-2: an owner-granted gift (long id) can be used in a stock sale', async () => {
    const me = await register(CLIENT);
    const g = await call(`/api/owner/clients/${me.client!.id}/grant`, { user: OWNER, body: { kind: 'gift', giftId: 'card', reason: 'проверка' }, headers: { 'idempotency-key': crypto.randomUUID() } });
    expect(g.status).toBeLessThan(300);
    const giftId = (await json<{ client: { gifts: Array<{ id: string; status: string }> } }>(call('/api/me', { user: CLIENT }))).client.gifts.find((x) => x.status === 'available')!.id;
    expect(giftId.length).toBeGreaterThan(64);
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 10 }]))).bouquet;
    const pv = await call('/api/stock/sales/preview', { user: FLORIST, body: { clientId: me.client!.id, giftId, bouquets: [{ id: b.id }] } });
    expect(pv.status).toBe(200);
    const r = await sell(b.id, { clientId: me.client!.id, giftId });
    expect(r.status).toBe(201);
    expect((await json<StockSaleResultDTO>(r)).loyaltyStatus).toBe('done');
  });

  it('CODE-3: a retry with a refreshed expectedCost replays the same assembly, not 409', async () => {
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const id = (await catalog()).items.find((i) => i.sku === 'TLR')!.id;
    const body = { idempotencyKey: k('bq'), kind: 'order', lines: [{ itemId: id, qty: 5 }], expectedCost: 35_000 };
    const r1 = await call('/api/stock/bouquets', { user: FLORIST, body });
    const r2 = await call('/api/stock/bouquets', { user: FLORIST, body: { ...body, expectedCost: 36_000 } });
    expect(r1.status).toBe(201);
    expect([200, 201]).toContain(r2.status);
    expect((await json<AssembleResultDTO>(r2)).bouquet.id).toBe((await json<AssembleResultDTO>(r1)).bouquet.id);
    expect((await item('TLR')).qty).toBe(25);
  });

  it('CODE-4: cancelling a settled «в минус» assembly explains to disassemble instead (no false «повторите»)', async () => {
    await receive([{ sku: 'LR40', qty: 2, price: 6_000 }]);
    const r = await bouquet([{ sku: 'LR40', qty: 5 }], { allowShort: true, shortComment: 'приход позже' });
    expect(r.status).toBe(201);
    const b = (await json<AssembleResultDTO>(r)).bouquet;
    await receive([{ sku: 'LR40', qty: 10, price: 6_000 }]);
    const c = await call(`/api/stock/bouquets/${b.id}/cancel`, { user: FLORIST, body: {} });
    expect(c.status).toBe(409);
    expect((await c.json() as { error: { message: string } }).error.message).toMatch(/Разберите букет/);
    const d = await call(`/api/stock/bouquets/${b.id}/disassemble`, { user: FLORIST, body: { idempotencyKey: k('dis'), good: [] } });
    expect(d.status).toBe(201);
    expect(await ledgerInvariants()).toEqual([]);
  });

  it('CODE-7: the honey amount shown in the preview is what the sale takes; less available → failed with a reason', async () => {
    const me = await register(CLIENT);
    const adj = await call(`/api/owner/clients/${me.client!.id}/adjust`, { user: OWNER, body: { points: 20_000, reason: 'Компенсация', idempotencyKey: k('adj') } });
    expect(adj.status).toBeLessThan(300);
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const b1 = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 5 }]))).bouquet;
    const s1 = await json<StockSaleResultDTO>(sell(b1.id, { clientId: me.client!.id, redeem: true, redeemPoints: 1_000, bouquets: [{ id: b1.id, price: 100_000 }] }));
    expect(s1.loyaltyError).toBeNull();
    expect(s1.loyaltyStatus).toBe('done');
    expect(s1.honeyRedeemed).toBe(1_000);
    const b2 = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 5 }]))).bouquet;
    const s2 = await json<StockSaleResultDTO>(sell(b2.id, { clientId: me.client!.id, redeem: true, redeemPoints: 10_000_000, bouquets: [{ id: b2.id, price: 100_000 }] }));
    expect(s2.loyaltyStatus).toBe('failed');
    expect(s2.loyaltyError).toMatch(/Мёда сейчас меньше/);
    // «без оплаты мёдом» finishes it
    const s3 = await json<StockSaleResultDTO>(call(`/api/stock/sales/${s2.saleId}/loyalty`, { user: FLORIST, body: { withoutRedeem: true } }));
    expect(s3.loyaltyStatus).toBe('done');
    expect(s3.honeyRedeemed).toBe(0);
  });

  it('CODE-10: splitting a big write-off into small documents still needs the owner (daily total per florist)', async () => {
    await receive([{ sku: 'TLR', qty: 100, price: 7_000 }]);
    const id = (await catalog()).items.find((i) => i.sku === 'TLR')!.id;
    const wo = async (qty: number, user = FLORIST) =>
      json<WriteoffResultDTO>(call('/api/stock/writeoffs', { user, body: { idempotencyKey: k('wo'), lines: [{ itemId: id, qty, reason: 'wilt' }] } }));
    const a = await wo(20); // 140 000
    const b = await wo(20); // 280 000 in total today → needs approval
    const c = await wo(1, FLORIST2); // another florist's day starts from zero
    const st = async (docId: string) => (await testEnv.DB.prepare('SELECT approval FROM stock_docs WHERE id = ?').bind(docId).first<{ approval: string }>())!.approval;
    expect(await st(a.docId)).toBe('none');
    expect(await st(b.docId)).toBe('pending');
    expect(await st(c.docId)).toBe('none');
  });

  it('CODE-11: the catalog reports what can be picked without going «в минус»', async () => {
    await receive([{ sku: 'LR40', qty: 2, price: 6_000 }]);
    expect((await bouquet([{ sku: 'LR40', qty: 5 }], { allowShort: true, shortComment: 'приход позже' })).status).toBe(201);
    const it1 = (await catalog()).items.find((i) => i.sku === 'LR40')!;
    expect(it1.qty).toBe(-3);
    expect(it1.available).toBe(0);
    await receive([{ sku: 'LR40', qty: 10, price: 6_000 }]);
    const it2 = (await catalog()).items.find((i) => i.sku === 'LR40')!;
    expect(it2.available).toBe(it2.qty);
  });
});

// ---------------------------------------------------------------- blind API audit (API-*)

const adjust = (clientId: string, points: number, idem = k('adj'), reason = 'Компенсация') =>
  call(`/api/owner/clients/${clientId}/adjust`, { user: OWNER, body: { points, reason, idempotencyKey: idem } });

describe('blind API audit 27.11', () => {
  it('API-1: «в минус» → disassembly → late receipt: no stems vanish', async () => {
    await receive([{ sku: 'TLR', qty: 10, price: 10_000 }]);
    const r = await bouquet([{ sku: 'TLR', qty: 15 }], { allowShort: true, shortComment: 'приход ещё не внесён' });
    expect(r.status).toBe(201);
    const b = (await json<AssembleResultDTO>(r)).bouquet;
    expect((await item('TLR')).qty).toBe(-5);
    expect((await call(`/api/stock/bouquets/${b.id}/disassemble`, { user: FLORIST, body: { idempotencyKey: k('dis'), good: [] } })).status).toBe(201);
    expect((await item('TLR')).qty).toBe(10); // 10 real + the open shortage closed by the 5 stems back
    await receive([{ sku: 'TLR', qty: 5, price: 10_000 }]);
    const it2 = await item('TLR');
    expect(it2.qty).toBe(15);
    expect(it2.available).toBe(15);
    expect(await ledgerInvariants()).toEqual([]);
  });

  it('API-1: settled «в минус» → disassembly returns the stems into the settling receipt lot', async () => {
    await receive([{ sku: 'TLR', qty: 10, price: 10_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 15 }], { allowShort: true, shortComment: 'приход позже' }))).bouquet;
    await receive([{ sku: 'TLR', qty: 5, price: 10_000 }]); // settles the shortage: 0 on hand
    expect((await item('TLR')).qty).toBe(0);
    expect((await call(`/api/stock/bouquets/${b.id}/disassemble`, { user: FLORIST, body: { idempotencyKey: k('dis'), good: [{ itemId: (await item('TLR')).id, qty: 12 }] } })).status).toBe(201);
    expect((await item('TLR')).qty).toBe(12); // 15 back, 3 wasted
    expect(await ledgerInvariants()).toEqual([]);
  });

  it('API-2: a florist cannot reverse a purchase on her own card', async () => {
    const own = await register(FLORIST);
    expect((await adjust(own.client!.id, 20_000)).status).toBe(200);
    const p = await call('/api/staff/purchase', { user: FLORIST2, body: { clientId: own.client!.id, amount: 100_000, redeem: true, idempotencyKey: k('p') } });
    expect(p.status).toBe(201);
    const pid = (await json<{ purchaseId: string }>(p)).purchaseId;
    const rev = await call(`/api/staff/purchase/${pid}/reverse`, { user: FLORIST, body: { reason: 'ошибка кассы' } });
    expect(rev.status).toBe(403);
    expect((await call(`/api/staff/purchase/${pid}/reverse`, { user: FLORIST2, body: { reason: 'ошибка кассы' } })).status).toBe(200);
  });

  it('API-3: a florist cannot claim a phone card she credited herself', async () => {
    const PHONE = '+998935550123';
    const made = await call('/api/staff/client/by-phone', { user: FLORIST, body: { phone: PHONE } });
    expect(made.status).toBe(201);
    const id = (await json<{ client: { id: string } }>(made)).client.id;
    const p = await call('/api/staff/purchase', { user: FLORIST, body: { clientId: id, amount: 1_000_000, redeem: false, idempotencyKey: k('p') } });
    expect(p.status).toBe(201);
    const claim = await call('/api/test/register', { user: FLORIST, body: { consent: true, phone: PHONE, name: 'Флорист' } });
    expect(claim.status).toBe(409);
    const row = await testEnv.DB.prepare('SELECT telegram_id FROM clients WHERE id = ?').bind(id).first<{ telegram_id: number }>();
    expect(row!.telegram_id).toBeLessThan(0);
    // the real client still claims it
    expect((await call('/api/test/register', { user: CLIENT, body: { consent: true, phone: PHONE, name: 'Анна' } })).status).toBe(201);
  });

  it('API-4: a purchase made by a bouquet sale is not reversed alone', async () => {
    const me = await register(CLIENT);
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 5 }]))).bouquet;
    const s = await json<StockSaleResultDTO>(sell(b.id, { clientId: me.client!.id }));
    expect(s.loyaltyStatus).toBe('done');
    const rev = await call(`/api/staff/purchase/${s.purchaseId}/reverse`, { user: OWNER, body: { reason: 'проверка' } });
    expect(rev.status).toBe(409);
  });

  it('API-7: a sale with an already used gift is refused before anything is posted', async () => {
    const me = await register(CLIENT);
    const g = await call(`/api/owner/clients/${me.client!.id}/grant`, { user: OWNER, body: { kind: 'gift', giftId: 'card', reason: 'проверка' }, headers: { 'idempotency-key': crypto.randomUUID() } });
    expect(g.status).toBeLessThan(300);
    const giftId = (await json<{ client: { gifts: Array<{ id: string; status: string }> } }>(call('/api/me', { user: CLIENT }))).client.gifts.find((x) => x.status === 'available')!.id;
    expect((await call(`/api/staff/gift/${encodeURIComponent(giftId)}/use`, { user: FLORIST, body: {} })).status).toBe(200);
    await receive([{ sku: 'TLR', qty: 30, price: 7_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 5 }]))).bouquet;
    expect((await sell(b.id, { clientId: me.client!.id, giftId })).status).toBe(409);
    const st = await testEnv.DB.prepare('SELECT status FROM stock_bouquets WHERE id = ?').bind(b.id).first<{ status: string }>();
    expect(st!.status).toBe('assembled');
  });

  it('API-8: an import row with an unreadable balance says so', async () => {
    const r = await call('/api/owner/import', {
      user: OWNER,
      body: { batchId: 'audit-api8', fileName: 'x.csv', dryRun: true, options: { creditBalance: true, levelFromTotal: false, cellsFromCount: false }, rows: [{ line: 2, phone: '+998935550201', name: 'А', balance: -5000 }, { line: 3, phone: '+998935550202', name: 'Б', balance: 1e12 }] },
    });
    expect(r.status).toBeLessThan(300);
    const rows = (await json<{ results: Array<{ line: number; message: string | null }> }>(r)).results;
    for (const x of rows) expect(x.message).toMatch(/мёд .* не распознан/);
  });

  it('API-9: a receipt whose lot was used and fully returned is not cancellable', async () => {
    const rec = await receive([{ sku: 'TLR', qty: 10, price: 7_000 }]);
    const receiptId = (rec as { receiptId: string }).receiptId;
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 4 }], { kind: 'showcase' }))).bouquet;
    expect((await call(`/api/stock/bouquets/${b.id}/disassemble`, { user: FLORIST, body: { idempotencyKey: k('dis'), good: [] } })).status).toBe(201);
    expect((await item('TLR')).qty).toBe(10);
    const c = await call(`/api/owner/stock/receipts/${receiptId}/cancel`, { user: OWNER, body: {} });
    expect(c.status).toBe(409);
  });

  it('API-14: the same adjustment key with another amount is a conflict, not a silent replay', async () => {
    const me = await register(CLIENT);
    const idem = k('adj');
    expect((await adjust(me.client!.id, 100, idem)).status).toBe(200);
    expect((await adjust(me.client!.id, 100, idem)).status).toBe(200);
    expect((await adjust(me.client!.id, 99_999, idem, 'Другая причина')).status).toBe(409);
  });
});

// ---------------------------------------------------------------- independent review of the fixes (REV-*)

describe('review 30.11', () => {
  it('REV-1: unusable «в минус» stems are written off and valued, not dropped', async () => {
    await receive([{ sku: 'LR40', qty: 2, price: 6_000 }]);
    const b = (await json<AssembleResultDTO>(await bouquet([{ sku: 'LR40', qty: 5 }], { allowShort: true, shortComment: 'приход позже' }))).bouquet;
    const id = (await item('LR40')).id;
    const d = await call(`/api/stock/bouquets/${b.id}/disassemble`, { user: FLORIST, body: { idempotencyKey: k('dis'), good: [{ itemId: id, qty: 0 }] } });
    expect(d.status).toBe(201);
    const r = await json<{ wasted: number }>(d);
    expect(r.wasted).toBe(5);
    const w = await testEnv.DB.prepare(`SELECT -SUM(qty) AS q FROM stock_moves WHERE reason = 'disassembly_waste'`).first<{ q: number }>();
    expect(w!.q).toBe(5);
    expect((await item('LR40')).qty).toBe(-3); // the shortage is still there: 3 stems were never received
    expect(await ledgerInvariants()).toEqual([]);
  });

  it('REV-2: a batch that read stale lot balances is refused (guard), nothing is written', async () => {
    const { lotGuardStmts, classifyDbError } = await import('../src/stock/core.js');
    await receive([{ sku: 'TLR', qty: 10, price: 7_000 }]);
    const lot = await testEnv.DB.prepare(`SELECT l.id FROM stock_lots l JOIN stock_items i ON i.id = l.item_id WHERE i.sku = 'TLR'`).first<{ id: string }>();
    const ok = lotGuardStmts(testEnv.DB, new Map([[lot!.id, 10]]));
    await testEnv.DB.batch(ok);
    const stale = lotGuardStmts(testEnv.DB, new Map([[lot!.id, 9]]));
    let err: unknown = null;
    try { await testEnv.DB.batch([...stale, testEnv.DB.prepare(`UPDATE stock_items SET name = 'X' WHERE sku = 'TLR'`)]); } catch (e) { err = e; }
    expect(classifyDbError(err)).toBe('stale');
    expect((await item('TLR')).name).not.toBe('X');
    expect((await testEnv.DB.prepare('SELECT COUNT(*) AS n FROM stock_guard').first<{ n: number }>())!.n).toBe(0);
  });

  it('REV-5: two write-offs sent at once do not both slip under the daily threshold', async () => {
    await receive([{ sku: 'TLR', qty: 100, price: 7_000 }]);
    const id = (await catalog()).items.find((i) => i.sku === 'TLR')!.id;
    const wo = () => json<WriteoffResultDTO>(call('/api/stock/writeoffs', { user: FLORIST, body: { idempotencyKey: k('wo'), lines: [{ itemId: id, qty: 20, reason: 'wilt' }] } }));
    const [a, b] = await Promise.all([wo(), wo()]); // 140 000 each, 280 000 together
    expect([a.approval, b.approval].sort()).toEqual(['none', 'pending']);
  });

  it('REV-13: GET item reports the same «available» as the catalog', async () => {
    await receive([{ sku: 'LR40', qty: 2, price: 6_000 }]);
    expect((await bouquet([{ sku: 'LR40', qty: 5 }], { allowShort: true, shortComment: 'приход позже' })).status).toBe(201);
    await receive([{ sku: 'LR40', qty: 10, price: 6_000 }]);
    const fromCatalog = (await catalog()).items.find((i) => i.sku === 'LR40')!;
    const one = await json<{ available: number }>(call(`/api/stock/items/${fromCatalog.id}`, { user: FLORIST }));
    expect(one.available).toBe(fromCatalog.available);
  });
});
