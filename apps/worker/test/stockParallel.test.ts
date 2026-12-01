/**
 * HF-001: «не хватает» при параллельной сборке. 8 одновременных сборок по 3 стебля на последних 10:
 * ровно 3 проходят, 5 получают stock_short — на каждом из 10 кругов (проигравший гонку перечитывает
 * партии и повторяет, а не превращает конфликт версии в «не хватает»).
 * Корень мигания в QA: позиция уходила в минус в модельном прогоне, приход 10 сначала гасил долг,
 * и в продаже оставалось 7 → «2 и 6». Сервер прав и пишет настоящий остаток; второй тест это фиксирует.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { bouquet, call, FLORIST, FLORIST2, item, k, ledgerInvariants, OWNER, receive, stockSetup } from './stockHelpers.js';

beforeEach(async () => { await stockSetup(); });

type Err = { error?: { code: string; message: string } };
async function race(n = 8, qty = 3) {
  const res = await Promise.all(Array.from({ length: n }, (_, i) => bouquet([{ sku: 'RN60', qty }], { kind: 'showcase' }, i % 2 ? FLORIST : FLORIST2)));
  const bodies = (await Promise.all(res.map((r) => r.json()))) as Err[];
  return { ok: res.filter((r) => r.status === 201).length, short: bodies.filter((b) => b.error?.code === 'stock_short'), other: bodies.filter((b) => b.error && b.error.code !== 'stock_short') };
}
async function zero() {
  const it = await item('RN60');
  if (it.qty > 0) {
    const r = await call('/api/stock/writeoffs', { user: OWNER, body: { idempotencyKey: k('wo'), lines: [{ itemId: it.id, qty: it.qty, reason: 'other' }], note: 'обнуление' } });
    expect(r.status).toBe(201);
  }
}

describe('HF-001 parallel assembly', () => {
  it('10 rounds: 8 × 3 stems on 10 → exactly 3 built, 5 stock_short, 1 stem left', async () => {
    for (let round = 0; round < 10; round++) {
      await zero();
      await receive([{ sku: 'RN60', qty: 10, price: 15_000 }]);
      const r = await race();
      expect([round, r.ok, r.short.length, r.other.length]).toEqual([round, 3, 5, 0]);
      expect((await item('RN60')).qty).toBe(1);
      for (const s of r.short) expect(s.error!.message).toContain('на складе 1');
    }
    expect(await ledgerInvariants()).toEqual([]);
  }, 120_000);

  it('a debt («в минус») is settled by the receipt first: 10 received after −3 → 7 on sale, «на складе» is the truth', async () => {
    await zero();
    expect((await bouquet([{ sku: 'RN60', qty: 3 }], { allowShort: true, shortComment: 'тест минус' })).status).toBe(201);
    expect((await item('RN60')).qty).toBe(-3);
    await receive([{ sku: 'RN60', qty: 10, price: 15_000 }]);
    expect((await item('RN60')).qty).toBe(7);
    const r = await race();
    expect([r.ok, r.short.length, r.other.length]).toEqual([2, 6, 0]);
    for (const s of r.short) expect(s.error!.message).toContain('на складе 1');
    expect(await ledgerInvariants()).toEqual([]);
  }, 60_000);
});
