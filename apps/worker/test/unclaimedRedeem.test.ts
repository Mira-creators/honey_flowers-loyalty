/**
 * API-5 (decision 01.12): мёд of a card whose owner has not opened the bot yet (opened for a phone at
 * delivery, or imported) only accumulates. The owner may allow spending it (rules «redeemBeforeClaim»).
 * Once the client claims the card in the bot, мёд can be spent as usual.
 */
import type { EditableRulesDTO, PurchasePreviewDTO, PurchaseResultDTO } from '@honey/contracts';
import { LoyaltyService, NullNotifier } from '@honey/service';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeStaff, mockTelegram, repo, resetDb } from './helpers.js';
import { call, CLIENT, FLORIST, json, k, OWNER } from './stockHelpers.js';

const PHONE = '+998935557788';
let tg: ReturnType<typeof mockTelegram>;
let cardId: string;

beforeEach(async () => {
  await resetDb();
  tg = mockTelegram();
  await makeStaff(OWNER, 'owner');
  await makeStaff(FLORIST, 'florist');
  const made = await call('/api/staff/client/by-phone', { user: FLORIST, body: { phone: PHONE } });
  expect(made.status).toBe(201);
  cardId = (await json<{ client: { id: string } }>(made)).client.id;
  // a delivery order credited to the number: 1 000 000 → 10 000 мёда on the card
  expect((await call('/api/staff/purchase', { user: FLORIST, body: { clientId: cardId, amount: 1_000_000, redeem: false, idempotencyKey: k('p') } })).status).toBe(201);
});
afterEach(() => tg.restore());

const preview = (redeem = true) => json<PurchasePreviewDTO>(call('/api/staff/purchase/preview', { user: FLORIST, body: { clientId: cardId, amount: 200_000, redeem, channel: 'delivery' } }));
const balance = async () => (await repo().loadClientState(cardId)).state.ledger.reduce((s, l) => s + l.amount, 0);

describe('API-5: мёд of an unclaimed card only accumulates', () => {
  it('till: preview offers 0 мёда, a purchase with «оплатить мёдом» spends nothing and still accrues', async () => {
    expect((await preview()).maxRedeem).toBe(0);
    const before = await balance();
    const r = await json<PurchaseResultDTO>(call('/api/staff/purchase', { user: FLORIST, body: { clientId: cardId, amount: 200_000, redeem: true, idempotencyKey: k('p'), channel: 'delivery' } }));
    expect(r.preview.redeemed).toBe(0);
    expect(r.preview.paid).toBe(200_000);
    expect(await balance()).toBe(before + r.preview.cashback);
  });

  it('service (stock sales use it): an explicit spend is refused with REDEEM_NOT_CLAIMED, nothing written', async () => {
    const svc = new LoyaltyService(repo(), new NullNotifier(), () => new Date(), { retryDelayMs: 0 });
    const staff = (await repo().findStaffByTelegramId(FLORIST))!;
    const before = await balance();
    await expect(svc.purchase(staff, { clientId: cardId, idempotencyKey: k('s'), lines: [{ category: 'flowers', amount: 200_000 }], channel: 'store', redeemPoints: 5_000 }))
      .rejects.toMatchObject({ code: 'REDEEM_NOT_CLAIMED' });
    await expect(svc.redeem(staff, { clientId: cardId, idempotencyKey: k('r'), points: 1_000 })).rejects.toMatchObject({ code: 'REDEEM_NOT_CLAIMED' });
    expect(await balance()).toBe(before);
  });

  it('the owner can allow it in the rules («Тратить мёд до входа клиента в бот»)', async () => {
    const rules = await json<EditableRulesDTO>(call('/api/owner/rules', { user: OWNER }));
    expect(rules.redeemBeforeClaim).toBe(false);
    expect((await call('/api/owner/rules', { user: OWNER, method: 'PUT', body: { ...rules, redeemBeforeClaim: true } })).status).toBe(200);
    expect((await preview()).maxRedeem).toBeGreaterThan(0);
  });

  it('after the client claims the card in the bot, мёд is spendable', async () => {
    expect((await call('/api/test/register', { user: CLIENT, body: { consent: true, phone: PHONE, name: 'Анна' } })).status).toBe(201);
    expect((await preview()).maxRedeem).toBeGreaterThan(0);
  });
});
