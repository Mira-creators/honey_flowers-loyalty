/**
 * «Склад» ↔ мёд, audit 26.12:
 *  - мёд of a card not claimed in the bot is not spent by a bouquet sale (API-5 held only at the till);
 *  - a bouquet sale can be cancelled: bouquet back on the showcase, мёд and the card step rolled back, all at once.
 */
import type { AssembleResultDTO, BouquetDTO, MeDTO, StockRecentSaleDTO, StockSalePreviewDTO, StockSaleResultDTO, StockSaleReverseDTO } from '@honey/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockTelegram, moveClock, register, repo } from './helpers.js';
import { bouquet, call, CLIENT, FLORIST, json, k, ledgerInvariants, OWNER, receive, stockSetup, testEnv } from './stockHelpers.js';

const PHONE = '+998935557788';
let tg: ReturnType<typeof mockTelegram>;
beforeEach(async () => { tg = mockTelegram(); await stockSetup(); await receive([{ sku: 'TLR', qty: 100, price: 7_000 }]); });
afterEach(() => tg.restore());

const make = async () => (await json<AssembleResultDTO>(await bouquet([{ sku: 'TLR', qty: 5 }], { price: 200_000 }))).bouquet;
const sell = (id: string, extra: Record<string, unknown> = {}, user = FLORIST) => call('/api/stock/sales', { user, body: { idempotencyKey: k('sale'), bouquets: [{ id }], paymentMethod: 'cash', ...extra } });
const reverse = (id: string, user = FLORIST, reason = 'не тот клиент') => call(`/api/stock/sales/${id}/reverse`, { user, body: { reason } });
const balance = async (clientId: string) => (await repo().loadClientState(clientId)).state.ledger.reduce((s, l) => s + l.amount, 0);
const bouquetStatus = async (id: string) => (await json<BouquetDTO>(call(`/api/stock/bouquets/${id}`, { user: FLORIST }))).status;
const saleRow = (id: string) => testEnv.DB.prepare('SELECT * FROM stock_sales WHERE id = ?').bind(id).first<Record<string, unknown>>();

describe('мёд of an unclaimed card is not spent by a bouquet sale', () => {
  let clientId: string;
  beforeEach(async () => {
    clientId = (await json<{ client: { id: string } }>(call('/api/staff/client/by-phone', { user: FLORIST, body: { phone: PHONE } }))).client.id;
    expect((await call('/api/staff/purchase', { user: FLORIST, body: { clientId, amount: 1_000_000, redeem: false, idempotencyKey: k('p') } })).status).toBe(201);
  });

  it('preview offers 0 мёда; the sale spends nothing and accrues', async () => {
    const b = await make();
    const body = { bouquets: [{ id: b.id }], clientId, redeem: true, paymentMethod: 'cash' };
    const pv = await json<StockSalePreviewDTO>(call('/api/stock/sales/preview', { user: FLORIST, body }));
    expect(pv.loyalty).toMatchObject({ maxRedeem: 0, redeemed: 0, paid: 200_000 });
    const before = await balance(clientId);
    const s = await json<StockSaleResultDTO>(sell(b.id, { clientId, redeem: true }));
    expect(s).toMatchObject({ loyaltyStatus: 'done', honeyRedeemed: 0, paid: 200_000 });
    expect(await balance(clientId)).toBe(before + s.cashback);
  });

  it('an explicit amount is refused before the bouquet is sold', async () => {
    const b = await make();
    const r = await sell(b.id, { clientId, redeem: true, redeemPoints: 5_000 });
    expect(r.status).toBe(409);
    expect((await json(r)).error.message).toContain('зайдёт в бот');
    expect(await bouquetStatus(b.id)).toBe('assembled');
  });

  it('after the client claims the card, мёд is spent', async () => {
    expect((await call('/api/test/register', { user: CLIENT, body: { consent: true, phone: PHONE, name: 'Анна' } })).status).toBe(201);
    const s = await json<StockSaleResultDTO>(sell((await make()).id, { clientId, redeem: true }));
    expect(s.honeyRedeemed).toBeGreaterThan(0);
  });
});

describe('cancelling a bouquet sale', () => {
  it('bouquet back on the showcase, мёд (spent and accrued) and the card step rolled back, can be sold again', async () => {
    const clientId = (await register(CLIENT)).client!.id;
    await call('/api/staff/purchase', { user: FLORIST, body: { clientId, amount: 1_000_000, redeem: false, idempotencyKey: k('p') } });
    await moveClock(1); // the card moves once a day
    const before = (await json<MeDTO>(call('/api/me', { user: CLIENT }))).client!;
    const b = await make();
    const s = await json<StockSaleResultDTO>(sell(b.id, { clientId, redeem: true }));
    expect(s.honeyRedeemed).toBeGreaterThan(0);
    const r = await reverse(s.saleId);
    expect(r.status).toBe(200);
    expect(await json<StockSaleReverseDTO>(r)).toMatchObject({ replayed: false, warnings: [] });
    const after = (await json<MeDTO>(call('/api/me', { user: CLIENT }))).client!;
    expect(after.balance).toBe(before.balance);
    expect(after.spent).toBe(before.spent);
    expect(after.card.filled).toBe(before.card.filled);
    expect(await bouquetStatus(b.id)).toBe('on_showcase');
    expect(await saleRow(s.saleId)).toMatchObject({ status: 'reversed', reversed_reason: 'не тот клиент' });
    expect(tg.sent().some((c) => String(c.payload.text).includes('отменена'))).toBe(true);
    expect((await json<StockRecentSaleDTO[]>(call('/api/stock/sales/recent', { user: FLORIST })))[0]).toMatchObject({ id: s.saleId, reversed: true, reversible: false });
    expect(await ledgerInvariants()).toEqual([]);
    // sold again; a repeated cancel of the first sale does not touch the second one
    const again = await json<StockSaleResultDTO>(sell(b.id));
    expect(await json<StockSaleReverseDTO>(reverse(s.saleId))).toMatchObject({ replayed: true });
    expect(await bouquetStatus(b.id)).toBe('sold');
    expect(await saleRow(again.saleId)).toMatchObject({ status: 'paid' });
  });

  it('without a client; revenue of the day no longer counts it', async () => {
    const b = await make();
    const s = await json<StockSaleResultDTO>(sell(b.id));
    expect((await reverse(s.saleId, OWNER)).status).toBe(200);
    expect(await bouquetStatus(b.id)).toBe('on_showcase');
    expect((await json(call('/api/owner/stock/overview', { user: OWNER }))).todayBouquets).toMatchObject({ sold: 0, revenueUzs: 0 });
  });

  it('refused, nothing changed: мёд already spent, window over, no reason, own card, client role', async () => {
    const clientId = (await register(CLIENT)).client!.id;
    const start = await balance(clientId);
    if (start > 0) await call(`/api/owner/clients/${clientId}/adjust`, { user: OWNER, body: { amount: -start, reason: 'обнуление' }, headers: { 'idempotency-key': k('adj') } });
    const b = await make();
    const s = await json<StockSaleResultDTO>(sell(b.id, { clientId }));
    expect((await reverse(s.saleId, FLORIST, '')).status).toBe(400);
    expect((await reverse(s.saleId, CLIENT)).status).toBe(403);
    await json(call('/api/staff/purchase', { user: FLORIST, body: { clientId, amount: 200_000, redeem: true, idempotencyKey: k('p') } }));
    expect(await balance(clientId)).toBeLessThan(s.cashback);
    const spent = await reverse(s.saleId);
    expect(spent.status).toBe(409);
    expect((await json(spent)).error.message).toContain('уже потрачен');
    const own = await json<StockSaleResultDTO>(sell((await make()).id));
    await moveClock(3);
    expect((await reverse(own.saleId, OWNER)).status).toBe(409);
    expect((await reverse(s.saleId)).status).toBe(409);
    expect(await saleRow(s.saleId)).toMatchObject({ status: 'paid' });
    expect(await bouquetStatus(b.id)).toBe('sold');
  });

  it('five parallel cancels → one reversal; a cancelled sale never gets its honey', async () => {
    const clientId = (await register(CLIENT)).client!.id;
    const before = await balance(clientId);
    const b = await make();
    const body = { idempotencyKey: k('sale'), bouquets: [{ id: b.id }], paymentMethod: 'cash', clientId };
    const s = await json<StockSaleResultDTO>(call('/api/stock/sales', { user: FLORIST, body }));
    const res = await Promise.all(Array.from({ length: 5 }, () => reverse(s.saleId)));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect((await Promise.all(res.map((r) => json<StockSaleReverseDTO>(r)))).filter((r) => !r.replayed)).toHaveLength(1);
    expect((await call('/api/stock/sales', { user: FLORIST, body })).status).toBe(409);
    expect((await call(`/api/stock/sales/${s.saleId}/loyalty`, { user: FLORIST, body: {} })).status).toBe(409);
    expect(await balance(clientId)).toBe(before);
  });

  it('honey retry ‖ cancel of a sale whose honey step failed: never honey on a cancelled sale', async () => {
    const clientId = (await register(CLIENT)).client!.id;
    const before = await balance(clientId);
    for (let i = 0; i < 6; i++) {
      const b = await make();
      const s = await json<StockSaleResultDTO>(sell(b.id));
      // the same row a sale to a client has when step 2 was lost
      await testEnv.DB.prepare(`UPDATE stock_sales SET client_id = ?, loyalty_status = 'pending' WHERE id = ?`).bind(clientId, s.saleId).run();
      const [rev] = await Promise.all([reverse(s.saleId), call(`/api/stock/sales/${s.saleId}/loyalty`, { user: FLORIST, body: {} })]);
      expect(rev.status).toBe(200);
      expect(await saleRow(s.saleId)).toMatchObject({ status: 'reversed' });
      const p = await testEnv.DB.prepare('SELECT status FROM purchases WHERE idempotency_key = ?').bind(`sale:${s.saleId}`).first<{ status: string }>();
      expect(p?.status ?? 'reversed').toBe('reversed');
    }
    expect(await balance(clientId)).toBe(before);
  });
});
