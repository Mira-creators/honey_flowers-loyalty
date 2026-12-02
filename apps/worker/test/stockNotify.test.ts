/**
 * A8 + UI-10: a write-off above the threshold → every owner gets a Telegram message with
 * «Подтвердить» / «Отклонить»; the buttons decide through the same path as the Mini App (a second press
 * → «уже решено»); a rejection reaches the florist; the «Склад» status carries the pending count (badge).
 */
import type { StockStatusDTO, WriteoffResultDTO } from '@honey/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContext } from '../src/context.js';
import { handleStockCallback } from '../src/stock/notify.js';
import { callbackUpdate, mockTelegram, testEnv, webhook } from './helpers.js';
import { call, FLORIST, item, json, k, ledgerInvariants, OWNER, receive, stockSetup } from './stockHelpers.js';

let tg: ReturnType<typeof mockTelegram>;
beforeEach(async () => {
  tg = mockTelegram();
  await stockSetup();
  // stockSetup makes the owner a staff row with a linked Telegram; a second owner without Telegram gets nothing
  await testEnv.DB.prepare(`INSERT INTO staff (id, telegram_id, phone, name, role, active, created_at) VALUES ('st-owner2', NULL, '+998900000000', 'Партнёр', 'owner', 1, ?)`).bind(new Date().toISOString()).run();
});
afterEach(async () => {
  tg.restore();
  expect(await ledgerInvariants()).toEqual([]);
});

const sent = (chat: number) => tg.calls.filter((c) => c.method === 'sendMessage' && Number(c.payload.chat_id) === chat);
const flush = () => new Promise((r) => setTimeout(r, 50));

async function bigWriteoff(): Promise<WriteoffResultDTO> {
  await receive([{ sku: 'RN60', qty: 50, price: 12_000 }]);
  const it = await item('RN60');
  const r = await json<WriteoffResultDTO>(call('/api/stock/writeoffs', { user: FLORIST, body: { idempotencyKey: k('wo'), note: 'помяли при доставке', lines: [{ itemId: it.id, qty: 20, reason: 'damage' }] } }));
  await flush();
  return r;
}

describe('A8: write-off waiting for approval', () => {
  it('owner gets the message with what, how much, who and the buttons; small write-off — nothing', async () => {
    await receive([{ sku: 'EUC', qty: 10, price: 6_000 }]);
    const euc = await item('EUC');
    await json(call('/api/stock/writeoffs', { user: FLORIST, body: { idempotencyKey: k('wo'), lines: [{ itemId: euc.id, qty: 1, reason: 'wilt' }] } }));
    await flush();
    expect(sent(OWNER)).toHaveLength(0);
    const w = await bigWriteoff();
    expect(w.approval).toBe('pending');
    const msgs = sent(OWNER);
    expect(msgs).toHaveLength(1);
    const text = String(msgs[0]!.payload.text);
    expect(text).toMatch(new RegExp(`Списание №${w.number} ждёт`));
    expect(text).toMatch(/Роза Red Naomi.* — 20 \(повреждены\)/);
    expect(text).toMatch(/240 000 сум/);
    expect(text).toMatch(/помяли при доставке/);
    const kb = (msgs[0]!.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> }).inline_keyboard;
    expect(kb[0]!.map((b) => b.callback_data)).toEqual([`swo:a:${w.docId}`, `swo:r:${w.docId}`]);
    const st = await json<StockStatusDTO>(call('/api/stock/status', { user: OWNER }));
    expect(st.pendingApprovals).toBe(1);
    expect((await json<StockStatusDTO>(call('/api/stock/status', { user: FLORIST }))).pendingApprovals).toBeUndefined();
  });

  it('«Подтвердить» in Telegram approves once; the second press and a florist press do nothing', async () => {
    const w = await bigWriteoff();
    const app = await createContext(testEnv);
    expect(await handleStockCallback(app, { fromId: FLORIST, data: `swo:a:${w.docId}` })).toBe('Решать может только владелица');
    expect(await handleStockCallback(app, { fromId: OWNER, data: `swo:a:${w.docId}`, chatId: OWNER, messageId: 7 })).toBe('Списание подтверждено');
    const edit = tg.calls.find((c) => c.method === 'editMessageText');
    expect(String(edit?.payload.text)).toMatch(/✓ Подтверждено \(Велимира\)/);
    expect(await handleStockCallback(app, { fromId: OWNER, data: `swo:r:${w.docId}` })).toBe('Уже решено — смотрите в приложении');
    expect((await item('RN60')).qty).toBe(30);
    expect((await json<StockStatusDTO>(call('/api/stock/status', { user: OWNER }))).pendingApprovals).toBe(0);
    expect(await handleStockCallback(app, { fromId: OWNER, data: 'stats' })).toBeNull();
  });

  it('the bot routes the buttons to the stock handler (bot.ts wiring, A8)', async () => {
    const w = await bigWriteoff();
    expect((await webhook(callbackUpdate(OWNER, `swo:a:${w.docId}`))).status).toBe(200);
    const ans = tg.calls.find((c) => c.method === 'answerCallbackQuery');
    expect(String(ans?.payload.text)).toBe('Списание подтверждено');
    expect((await json<StockStatusDTO>(call('/api/stock/status', { user: OWNER }))).pendingApprovals).toBe(0);
  });

  it('«Отклонить» in Telegram: stems back, the florist is told (UI-10)', async () => {
    const w = await bigWriteoff();
    const app = await createContext(testEnv);
    expect(await handleStockCallback(app, { fromId: OWNER, data: `swo:r:${w.docId}` })).toBe('Отклонено, цветы вернулись на склад');
    await flush();
    expect((await item('RN60')).qty).toBe(50);
    const toFlorist = sent(FLORIST);
    expect(toFlorist).toHaveLength(1);
    expect(String(toFlorist[0]!.payload.text)).toMatch(new RegExp(`отклонила списание №${w.number}.*\\n?Причина: Отклонено в Telegram`, 's'));
  });

  it('rejected in the Mini App: the florist gets the owner\'s reason', async () => {
    const w = await bigWriteoff();
    const r = await call(`/api/owner/stock/approvals/${w.docId}`, { user: OWNER, body: { decision: 'reject', reason: 'пересчитайте, роз было 10' } });
    expect(r.status).toBe(200);
    await flush();
    expect(String(sent(FLORIST)[0]?.payload.text)).toMatch(/Причина: пересчитайте, роз было 10/);
  });
});
