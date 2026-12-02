/**
 * A3 «Поставки без ошибок ввода»: stop-level checks need an explicit confirmStop, the rate vs the
 * previous USD receipt, correction of a posted receipt (storno + new one in ONE batch) while untouched,
 * who may correct, the deficit a corrected receipt had settled is settled again.
 */
import type { ReceiptDetailDTO, ReceiptListItemDTO, ReceiptPreviewDTO, ReceiptResultDTO, StockOverviewDTO } from '@honey/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockTelegram } from './helpers.js';
import { bouquet, call, catalog, FLORIST, FLORIST2, item, json, k, ledgerInvariants, OWNER, receive, stockSetup } from './stockHelpers.js';

let tg: ReturnType<typeof mockTelegram>;
beforeEach(async () => {
  tg = mockTelegram();
  await stockSetup();
});
afterEach(async () => {
  tg.restore();
  expect(await ledgerInvariants()).toEqual([]);
});

async function ids() {
  const c = await catalog();
  return (sku: string) => c.items.find((i) => i.sku === sku)!.id;
}

describe('A3: receipt input checks', () => {
  it('×10 price: preview says stop; confirm alone is not enough, confirmStop posts', async () => {
    await receive([{ sku: 'RN60', qty: 25, price: 12_000 }]);
    const id = await ids();
    const req = { idempotencyKey: k(), currency: 'UZS', priceMode: 'lines', lines: [{ itemId: id('RN60'), qty: 25, unit: 'base', price: 120_000, per: 'unit' }] };
    const pv = await json<ReceiptPreviewDTO>(call('/api/stock/receipts/preview', { user: FLORIST, body: req }));
    expect(pv.warnings).toEqual([expect.objectContaining({ code: 'price_x10', level: 'stop', lineNo: 1 })]);
    const r1 = await call('/api/stock/receipts', { user: FLORIST, body: { ...req, confirm: true } });
    expect(r1.status).toBe(409);
    const e1 = await r1.json() as { error: { code: string; message: string; details: { warnings: Array<{ level: string }> } } };
    expect(e1.error.code).toBe('confirm_required');
    expect(e1.error.message).toMatch(/ошибку ввода/);
    expect(e1.error.details.warnings[0]!.level).toBe('stop');
    const r2 = await call('/api/stock/receipts', { user: FLORIST, body: { ...req, confirm: true, confirmStop: true } });
    expect(r2.status).toBe(201);
  });

  it('price per pack typed as per stem → stop with the hint', async () => {
    await receive([{ sku: 'RN60', qty: 25, price: 12_000 }]);
    const id = await ids();
    const pv = await json<ReceiptPreviewDTO>(call('/api/stock/receipts/preview', {
      user: OWNER, body: { idempotencyKey: k(), currency: 'UZS', priceMode: 'lines', lines: [{ itemId: id('RN60'), qty: 2, unit: 'pack', price: 300_000, per: 'unit' }] },
    }));
    expect(pv.warnings.map((w) => [w.code, w.level])).toEqual([['price_per_pack', 'stop']]);
    expect(pv.warnings[0]!.message).toMatch(/выберите «за пачку»/);
  });

  it('USD rate: > 5 % from the previous USD receipt → warn (confirm is enough)', async () => {
    const id = await ids();
    const usd = (fxRate: number) => ({ idempotencyKey: k(), currency: 'USD', fxRate, priceMode: 'lines', confirm: true, lines: [{ itemId: id('EUC'), qty: 10, unit: 'base', price: 0.5, per: 'unit' }] });
    expect((await call('/api/stock/receipts', { user: OWNER, body: usd(12_850) })).status).toBe(201);
    const pv = await json<ReceiptPreviewDTO>(call('/api/stock/receipts/preview', { user: OWNER, body: usd(13_900) }));
    expect(pv.warnings.map((w) => [w.code, w.level])).toEqual([['fx_jump', 'warn']]);
    const same = await json<ReceiptPreviewDTO>(call('/api/stock/receipts/preview', { user: OWNER, body: usd(12_900) }));
    expect(same.warnings).toEqual([]);
    expect((await call('/api/stock/receipts', { user: OWNER, body: usd(13_900) })).status).toBe(201);
  });
});

describe('A3: correcting a receipt', () => {
  const fix = (docId: string, body: Record<string, unknown>, user = OWNER) => call(`/api/stock/receipts/${docId}/correct`, { user, body: { idempotencyKey: k('fix'), confirm: true, ...body } });

  it('untouched → old cancelled, new posted in one go; stock and last price follow the new one', async () => {
    const r = await receive([{ sku: 'RN60', qty: 40, price: 12_000 }, { sku: 'EUC', qty: 10, price: 6_000 }], {}, FLORIST) as ReceiptResultDTO;
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${r.receiptId}`, { user: FLORIST }));
    expect(det).toMatchObject({ number: r.number, correctable: true, reason: null, request: { currency: 'UZS', priceMode: 'lines' } });
    expect(det.request.lines).toEqual([
      expect.objectContaining({ qty: 40, unit: 'base', price: 12_000, per: 'unit' }),
      expect.objectContaining({ qty: 10, unit: 'base', price: 6_000, per: 'unit' }),
    ]);
    const body = { ...det.request, lines: [{ ...det.request.lines[0]!, qty: 50 }, det.request.lines[1]!] };
    const res = await fix(r.receiptId, body, FLORIST);
    expect(res.status).toBe(201);
    const nw = await json<ReceiptResultDTO>(res);
    expect(nw.number).toBe(r.number + 1);
    expect((await item('RN60')).qty).toBe(50);
    expect((await item('EUC')).qty).toBe(10);
    const list = (await json<{ items: ReceiptListItemDTO[] }>(call('/api/stock/receipts', { user: FLORIST }))).items;
    expect(list.find((x) => x.number === r.number)).toMatchObject({ status: 'cancelled', replacedByNumber: nw.number, correctable: false });
    expect(list.find((x) => x.number === nw.number)).toMatchObject({ status: 'posted', replacesNumber: r.number, correctable: true });
    // a second correction of the old one → 409 with the number of the new one
    const again = await fix(r.receiptId, body);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { message: string } }).error.message).toMatch(new RegExp(`№${nw.number}`));
  });

  it('fixing a ×10 typo: the typo is not the reference — the right price needs no «да, верно»', async () => {
    await receive([{ sku: 'RN60', qty: 10, price: 12_000 }]);
    const id = await ids();
    const typo = await json<ReceiptResultDTO>(call('/api/stock/receipts', { user: OWNER, body: { idempotencyKey: k(), currency: 'UZS', priceMode: 'lines', confirm: true, confirmStop: true,
      lines: [{ itemId: id('RN60'), qty: 25, unit: 'base', price: 120_000, per: 'unit' }] } }));
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${typo.receiptId}`, { user: OWNER }));
    const res = await call(`/api/stock/receipts/${typo.receiptId}/correct`, { user: OWNER, body: { ...det.request, idempotencyKey: k('fix'), confirm: true, lines: [{ ...det.request.lines[0]!, price: 12_000 }] } });
    expect(res.status).toBe(201);
    expect((await item('RN60')).lastCostMu).toBe(12_000_000);
  });

  it('replay of the same correction answers with the same receipt', async () => {
    const r = await receive([{ sku: 'RN60', qty: 10, price: 12_000 }]) as ReceiptResultDTO;
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${r.receiptId}`, { user: OWNER }));
    const body = { ...det.request, idempotencyKey: k('fix'), confirm: true, lines: [{ ...det.request.lines[0]!, qty: 12 }] };
    const a = await call(`/api/stock/receipts/${r.receiptId}/correct`, { user: OWNER, body });
    const b = await call(`/api/stock/receipts/${r.receiptId}/correct`, { user: OWNER, body });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect((await json<ReceiptResultDTO>(b)).receiptId).toBe((await json<ReceiptResultDTO>(a)).receiptId);
    expect((await item('RN60')).qty).toBe(12);
  });

  it('once stems were taken → 409 lot_used, nothing changes', async () => {
    const r = await receive([{ sku: 'RN60', qty: 30, price: 12_000 }]) as ReceiptResultDTO;
    expect((await bouquet([{ sku: 'RN60', qty: 3 }])).status).toBe(201);
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${r.receiptId}`, { user: OWNER }));
    expect(det.correctable).toBe(false);
    expect(det.reason).toMatch(/уже взяли 3 из 30/);
    const res = await fix(r.receiptId, { ...det.request, lines: [{ ...det.request.lines[0]!, qty: 40 }] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('lot_used');
    expect((await item('RN60')).qty).toBe(27);
  });

  it('who: another florist — no; the author — same day only; the owner — any time', async () => {
    const r = await receive([{ sku: 'EUC', qty: 10, price: 6_000 }], {}, FLORIST) as ReceiptResultDTO;
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${r.receiptId}`, { user: FLORIST2 }));
    expect(det.correctable).toBe(false);
    expect((await fix(r.receiptId, det.request, FLORIST2)).status).toBe(403);
    // next day: the author can't, the owner can
    expect((await call('/api/test/clock', { user: OWNER, body: { days: 1 } })).status).toBeLessThan(300);
    expect((await fix(r.receiptId, det.request, FLORIST)).status).toBe(403);
    const ok = await fix(r.receiptId, { ...det.request, docDate: null, lines: [{ ...det.request.lines[0]!, qty: 11 }] });
    expect(ok.status).toBe(201);
    expect((await item('EUC')).qty).toBe(11);
    await call('/api/test/clock', { user: OWNER, body: { reset: true } });
  });

  it('a receipt that closed a «минус»: the correction closes it again from the new lots', async () => {
    expect((await bouquet([{ sku: 'EUC', qty: 4 }], { allowShort: true, shortComment: 'приход позже' })).status).toBe(201);
    const r = await receive([{ sku: 'EUC', qty: 10, price: 6_000 }]) as ReceiptResultDTO;
    expect((await item('EUC')).qty).toBe(6);
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${r.receiptId}`, { user: OWNER }));
    expect(det.correctable).toBe(true);
    const res = await fix(r.receiptId, { ...det.request, lines: [{ ...det.request.lines[0]!, qty: 12 }] });
    expect(res.status).toBe(201);
    expect((await item('EUC')).qty).toBe(8);
    const ov = await json<StockOverviewDTO>(call('/api/owner/stock/overview', { user: OWNER }));
    expect(ov.deficits.filter((d) => d.qty < 0)).toEqual([]);
  });

  it('total mode in dollars round-trips through the form', async () => {
    const id = await ids();
    const req = { idempotencyKey: k(), currency: 'USD', fxRate: 12_850, priceMode: 'total', total: 62.5, confirm: true, confirmStop: true,
      lines: [{ itemId: id('RN60'), qty: 2, unit: 'pack' }, { itemId: id('EUC'), qty: 30, unit: 'base', price: 0.45, per: 'unit' }] };
    const r = await json<ReceiptResultDTO>(call('/api/stock/receipts', { user: OWNER, body: req }));
    const det = await json<ReceiptDetailDTO>(call(`/api/stock/receipts/${r.receiptId}`, { user: OWNER }));
    expect(det.request).toMatchObject({ currency: 'USD', fxRate: 12_850, priceMode: 'total', total: 62.5 });
    expect(det.request.lines).toEqual([
      expect.not.objectContaining({ price: expect.anything() }),
      expect.objectContaining({ qty: 30, price: 0.45, per: 'unit' }),
    ]);
  });
});
