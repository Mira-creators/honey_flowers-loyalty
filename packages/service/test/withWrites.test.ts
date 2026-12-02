/**
 * B4: hook for «Склад» — other modules' writes are committed in the same transaction as a purchase.
 * Rollback in every direction: their failure keeps the purchase out; a version conflict rebuilds them;
 * a replay does not write them again.
 */
import { describe, expect, it } from 'vitest';
import { RULES_V1_PLACEHOLDER, parseRules, type Outcome } from '@honey/core';
import { ConcurrencyError, InMemoryRepository, LoyaltyService, MemoryNotifier, type ExtraWrites, type SavedState, type StaffMember } from '../src/index.js';

const rules = parseRules({ ...RULES_V1_PLACEHOLDER, welcomeBonus: 10_000 });
const staff: StaffMember = { id: 's1', telegramId: 1, name: 'Флорист', role: 'florist', active: true };
const now = new Date('2026-11-27T08:00:00Z');

async function setup() {
  const repo = new InMemoryRepository({ rules });
  const svc = new LoyaltyService(repo, new MemoryNotifier(), () => now, { retryDelayMs: 0 });
  const { client } = await svc.registerWithPhone({ telegramId: 77, name: 'Анна', phone: '+998901234567', language: 'ru' });
  return { repo, svc, client };
}
const sale = (clientId: string, key: string) => ({ clientId, idempotencyKey: key, lines: [{ category: 'flowers' as const, amount: 400_000 }], channel: 'store' as const });

describe('B4: LoyaltyService.purchase withWrites', () => {
  it('commits the extra writes together with the purchase and hands them the saved purchase', async () => {
    const { repo, svc, client } = await setup();
    const stockRows: Array<{ purchaseId: string; paid: number }> = [];
    const r = await svc.purchase(staff, { ...sale(client.id, 'sale:1'), redeemPoints: 10_000 }, {
      withWrites: ({ purchase }) => [() => stockRows.push({ purchaseId: purchase.id, paid: purchase.amount - purchase.pointsRedeemed - purchase.discountApplied })],
    });
    expect(r.replayed).toBe(false);
    expect(stockRows).toEqual([{ purchaseId: r.purchase.id, paid: 390_000 }]);
    expect(repo.peekState(client.id)!.purchases).toHaveLength(1);
  });

  it('rollback: a failing extra write keeps the purchase, honey and cells out', async () => {
    const { repo, svc, client } = await setup();
    const before = structuredClone(repo.peekState(client.id)!);
    await expect(svc.purchase(staff, { ...sale(client.id, 'sale:2'), redeemPoints: 10_000 }, {
      withWrites: () => [() => { throw new Error('stock: bouquet already sold'); }],
    })).rejects.toThrow('bouquet already sold');
    expect(repo.peekState(client.id)).toEqual(before);
    expect(await repo.findPurchaseByIdempotencyKey('sale:2')).toBeNull();
  });

  it('rollback: building the writes may throw before anything is saved', async () => {
    const { repo, svc, client } = await setup();
    await expect(svc.purchase(staff, sale(client.id, 'sale:3'), { withWrites: () => { throw new Error('no stock'); } })).rejects.toThrow('no stock');
    expect(repo.peekState(client.id)!.purchases).toHaveLength(0);
  });

  it('a version conflict retries the command and rebuilds the writes from fresh state; only the last attempt lands', async () => {
    const { repo, svc, client } = await setup();
    const orig = repo.saveOutcome.bind(repo);
    let conflicts = 1;
    repo.saveOutcome = async (id: string, o: Outcome, v: number, after?: SavedState, extra?: ExtraWrites) => {
      if (conflicts-- > 0) throw new ConcurrencyError();
      return orig(id, o, v, after, extra);
    };
    const built: string[] = [];
    const written: string[] = [];
    await svc.purchase(staff, sale(client.id, 'sale:4'), {
      withWrites: ({ purchase }) => { built.push(purchase.id); return [() => written.push(purchase.id)]; },
    });
    expect(built).toHaveLength(2);
    expect(written).toEqual([built[1]]);
  });

  it('a replay of the same key does not write again', async () => {
    const { svc, client } = await setup();
    const written: string[] = [];
    const opts = { withWrites: () => [() => written.push('w')] };
    await svc.purchase(staff, sale(client.id, 'sale:5'), opts);
    const again = await svc.purchase(staff, sale(client.id, 'sale:5'), opts);
    expect(again.replayed).toBe(true);
    expect(written).toEqual(['w']);
  });

  it('without withWrites the purchase behaves exactly as before', async () => {
    const { repo, svc, client } = await setup();
    const r = await svc.purchase(staff, sale(client.id, 'sale:6'));
    expect(r.status).toBe('active');
    expect(repo.peekState(client.id)!.purchases).toHaveLength(1);
  });
});
