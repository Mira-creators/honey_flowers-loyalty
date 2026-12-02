/**
 * A4: owner screens for suppliers and templates (list with archived, edit, archive), ИКПУ on the item card,
 * archiving an item keeps its history (receipts, bouquets, balances) and hides it from new documents.
 */
import type { OwnerSupplierDTO, OwnerTemplateDTO, ReceiptListItemDTO, StockItemDTO, StockSupplierDTO, StockTemplateDTO } from '@honey/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockTelegram } from './helpers.js';
import { bouquet, call, catalog, FLORIST, item, json, k, ledgerInvariants, OWNER, receive, stockSetup } from './stockHelpers.js';

let tg: ReturnType<typeof mockTelegram>;
beforeEach(async () => {
  tg = mockTelegram();
  await stockSetup();
});
afterEach(async () => {
  tg.restore();
  expect(await ledgerInvariants()).toEqual([]);
});

describe('A4: suppliers', () => {
  it('owner lists, edits and archives; archived stays on old receipts, gone from the receipt form', async () => {
    const s = await json<StockSupplierDTO>(call('/api/owner/stock/suppliers', { user: OWNER, body: { name: 'Гулшан', phone: '+998901112233' } }));
    const c = await catalog();
    const rose = c.items.find((i) => i.sku === 'RN60')!;
    await json(call('/api/stock/receipts', { user: OWNER, body: { idempotencyKey: k(), currency: 'UZS', priceMode: 'lines', supplierId: s.id, confirm: true, lines: [{ itemId: rose.id, qty: 10, unit: 'base', price: 12_000, per: 'unit' }] } }));
    let list = await json<OwnerSupplierDTO[]>(call('/api/owner/stock/suppliers', { user: OWNER }));
    expect(list.find((x) => x.id === s.id)).toMatchObject({ name: 'Гулшан', active: true, receipts: 1 });
    const upd = await call(`/api/owner/stock/suppliers/${s.id}`, { user: OWNER, method: 'PUT', body: { name: 'Гулшан (опт)', phone: null, note: 'с 9 утра', active: false } });
    expect(upd.status).toBe(200);
    list = await json<OwnerSupplierDTO[]>(call('/api/owner/stock/suppliers', { user: OWNER }));
    expect(list.find((x) => x.id === s.id)).toMatchObject({ name: 'Гулшан (опт)', note: 'с 9 утра', active: false, receipts: 1 });
    const form = await json<{ suppliers: StockSupplierDTO[] }>(call('/api/stock/receipts/form', { user: FLORIST }));
    expect(form.suppliers.some((x) => x.id === s.id)).toBe(false);
    const rec = (await json<{ items: ReceiptListItemDTO[] }>(call('/api/stock/receipts', { user: OWNER }))).items;
    expect(rec[0]!.supplier).toBe('Гулшан (опт)');
  });
  it('florist cannot list or edit; unknown id → 404', async () => {
    expect((await call('/api/owner/stock/suppliers', { user: FLORIST })).status).toBe(403);
    expect((await call('/api/owner/stock/suppliers/nope', { user: OWNER, method: 'PUT', body: { name: 'X' } })).status).toBe(404);
  });
});

describe('A4: templates', () => {
  it('owner sees uses, edits composition and price, archives — archived gone from the florist list', async () => {
    const c = await catalog();
    const id = (sku: string) => c.items.find((i) => i.sku === sku)!.id;
    await receive([{ sku: 'RN60', qty: 50, price: 12_000 }, { sku: 'EUC', qty: 20, price: 6_000 }]);
    const t = await json<StockTemplateDTO>(call('/api/stock/templates', { user: FLORIST, body: { name: '15 роз', lines: [{ itemId: id('RN60'), qty: 15 }] } }));
    expect((await bouquet([{ sku: 'RN60', qty: 15 }], { templateId: t.id })).status).toBe(201);
    let list = await json<OwnerTemplateDTO[]>(call('/api/owner/stock/templates', { user: OWNER }));
    expect(list[0]).toMatchObject({ id: t.id, uses30d: 1, active: true });
    const upd = await call(`/api/owner/stock/templates/${t.id}`, { user: OWNER, method: 'PUT', body: { name: '15 роз с эвкалиптом', lines: [{ itemId: id('RN60'), qty: 15 }, { itemId: id('EUC'), qty: 3 }], price: 350_000, active: true } });
    expect(upd.status).toBe(200);
    expect(await json<OwnerTemplateDTO>(upd)).toMatchObject({ name: '15 роз с эвкалиптом', price: 350_000, lines: [{ qty: 15 }, { qty: 3 }] });
    // a repeated item or an unknown one → 400
    expect((await call(`/api/owner/stock/templates/${t.id}`, { user: OWNER, method: 'PUT', body: { name: 'x2', lines: [{ itemId: id('RN60'), qty: 1 }, { itemId: id('RN60'), qty: 2 }] } })).status).toBe(400);
    expect((await call(`/api/owner/stock/templates/${t.id}`, { user: OWNER, method: 'PUT', body: { name: 'x2', lines: [{ itemId: 'nope', qty: 1 }] } })).status).toBe(400);
    await call(`/api/owner/stock/templates/${t.id}`, { user: OWNER, method: 'PUT', body: { name: '15 роз с эвкалиптом', lines: [{ itemId: id('RN60'), qty: 15 }], active: false } });
    expect((await json<StockTemplateDTO[]>(call('/api/stock/templates', { user: FLORIST }))).some((x) => x.id === t.id)).toBe(false);
    list = await json<OwnerTemplateDTO[]>(call('/api/owner/stock/templates', { user: OWNER }));
    expect(list.find((x) => x.id === t.id)).toMatchObject({ active: false, uses30d: 1 });
    expect((await call(`/api/owner/stock/templates/${t.id}`, { user: FLORIST, method: 'PUT', body: { name: 'x', lines: [{ itemId: id('RN60'), qty: 1 }] } })).status).toBe(403);
  });
});

describe('A4: item card', () => {
  it('ИКПУ: 17 digits saved; anything else → 400', async () => {
    const it = await item('RN60');
    const base = { sku: it.sku, name: it.name, kind: it.kind, group: it.group, baseUnit: it.unit.base, displayUnit: it.unit.display, displayFactor: it.unit.factor, packName: it.unit.pack?.name ?? 'пачка', packSize: it.unit.pack?.size ?? null, stdCost: it.stdCostMu ? it.stdCostMu / 1000 : null, trackStock: it.trackStock, active: true };
    const bad = await call(`/api/owner/stock/items/${it.id}`, { user: OWNER, method: 'PUT', body: { ...base, ikpu: '12345', version: it.version } });
    expect(bad.status).toBe(400);
    const ok = await call(`/api/owner/stock/items/${it.id}`, { user: OWNER, method: 'PUT', body: { ...base, ikpu: '06031100001000000', version: it.version } });
    expect(ok.status).toBe(200);
    expect((await item('RN60')).ikpu).toBe('06031100001000000');
  });
  it('archived item keeps its history and stock, hidden from new bouquets and receipts', async () => {
    await receive([{ sku: 'EUC', qty: 10, price: 6_000 }]);
    expect((await bouquet([{ sku: 'EUC', qty: 3 }])).status).toBe(201);
    const it = await item('EUC');
    const body = { sku: it.sku, name: it.name, kind: it.kind, group: it.group, baseUnit: it.unit.base, displayUnit: it.unit.display, displayFactor: it.unit.factor, packName: it.unit.pack?.name ?? 'пачка', packSize: it.unit.pack?.size ?? null, stdCost: it.stdCostMu ? it.stdCostMu / 1000 : null, trackStock: it.trackStock, active: false, version: it.version };
    expect((await call(`/api/owner/stock/items/${it.id}`, { user: OWNER, method: 'PUT', body })).status).toBe(200);
    const after = await json<StockItemDTO>(call(`/api/stock/items/${it.id}`, { user: OWNER }));
    expect(after).toMatchObject({ active: false, qty: 7 });
    expect((await catalog()).items.find((i) => i.id === it.id)).toMatchObject({ active: false });
    expect((await bouquet([{ sku: 'EUC', qty: 1 }])).status).toBe(400);
    const r = await call('/api/stock/receipts', { user: OWNER, body: { idempotencyKey: k(), currency: 'UZS', priceMode: 'lines', confirm: true, lines: [{ itemId: it.id, qty: 5, unit: 'base', price: 6_000, per: 'unit' }] } });
    expect(r.status).toBe(400);
  });
});
