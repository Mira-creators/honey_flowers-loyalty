/**
 * B4 on D1: statements of another module (stock sale) are appended to the purchase batch.
 * One transaction: a failing statement or a version conflict rolls back the purchase, honey,
 * cells, client_stats AND those statements; a replay does not run them again.
 */
import { ConcurrencyError, LoyaltyService, NullNotifier, type StaffMember } from '@honey/service';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { D1Repository } from '../src/db/d1Repository.js';
import { makeStaff, mockTelegram, register, repo, resetDb, T, testEnv } from './helpers.js';

const FLORIST = T + 4401;
const CLIENT = T + 4402;
let tg: ReturnType<typeof mockTelegram>;
let staff: StaffMember;
let clientId: string;

beforeEach(async () => {
  await resetDb();
  tg = mockTelegram();
  await makeStaff(FLORIST, 'florist');
  staff = (await repo().findStaffByTelegramId(FLORIST))!;
  clientId = (await register(CLIENT)).client!.id;
  await testEnv.DB.prepare('CREATE TABLE IF NOT EXISTS b4_probe (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL, paid INTEGER NOT NULL)').run();
  await testEnv.DB.prepare('DELETE FROM b4_probe').run();
});
afterEach(() => tg.restore());

const svc = (r = repo()) => new LoyaltyService(r, new NullNotifier(), () => new Date(), { retryDelayMs: 0 });
const input = (k: string, redeemPoints = 0) => ({ clientId, idempotencyKey: k, lines: [{ category: 'flowers' as const, amount: 300_000 }], channel: 'store' as const, redeemPoints });
const probe = (id: string) => ({ purchase }: { purchase: { id: string; amount: number; pointsRedeemed: number; discountApplied: number } }) => [
  testEnv.DB.prepare('INSERT INTO b4_probe (id, purchase_id, paid) VALUES (?, ?, ?)').bind(id, purchase.id, purchase.amount - purchase.pointsRedeemed - purchase.discountApplied),
];
async function snapshot() {
  const db = testEnv.DB;
  const one = async (sql: string) => (await db.prepare(sql).bind(clientId).first<{ n: number }>())!.n;
  return {
    purchases: await one('SELECT COUNT(*) AS n FROM purchases WHERE client_id = ?'),
    honey: await one('SELECT COALESCE(SUM(amount), 0) AS n FROM points_ledger WHERE client_id = ?'),
    moves: await one('SELECT COUNT(*) AS n FROM card_moves WHERE client_id = ?'),
    version: await one('SELECT COALESCE(MAX(version), 0) AS n FROM client_versions WHERE client_id = ?'),
    stats: await db.prepare('SELECT * FROM client_stats WHERE client_id = ?').bind(clientId).first(),
    probe: (await db.prepare('SELECT COUNT(*) AS n FROM b4_probe').first<{ n: number }>())!.n,
  };
}

describe('B4: purchase + other module writes in one D1 batch', () => {
  it('both land: the probe row carries the saved purchase id and the paid sum', async () => {
    const r = await svc().purchase(staff, input('sale:b4-ok'), { withWrites: probe('p1') });
    const row = await testEnv.DB.prepare('SELECT purchase_id, paid FROM b4_probe WHERE id = ?').bind('p1').first<{ purchase_id: string; paid: number }>();
    expect(row).toEqual({ purchase_id: r.purchase.id, paid: 300_000 });
    expect((await snapshot()).purchases).toBe(1);
  });

  it('rollback: a failing statement (duplicate key) leaves purchase, honey, cells, version and stats untouched', async () => {
    await testEnv.DB.prepare("INSERT INTO b4_probe (id, purchase_id, paid) VALUES ('taken', 'x', 0)").run();
    const before = await snapshot();
    await expect(svc().purchase(staff, input('sale:b4-fail'), { withWrites: probe('taken') })).rejects.toThrow(/UNIQUE/);
    expect(await snapshot()).toEqual(before);
    expect(await repo().findPurchaseByIdempotencyKey('sale:b4-fail')).toBeNull();
  });

  it('rollback: a version conflict drops the statements too, the service retries and writes them once', async () => {
    const r = repo();
    const orig = r.saveOutcome.bind(r);
    let first = true;
    r.saveOutcome = async (...args: Parameters<D1Repository['saveOutcome']>) => {
      if (first) {
        first = false;
        // Another writer bumps the version between load and save: our whole batch must fail.
        await testEnv.DB.prepare('INSERT INTO client_versions (client_id, version) VALUES (?, ?)').bind(args[0], args[2] + 1).run();
      }
      return orig(...args);
    };
    let built = 0;
    await svc(r).purchase(staff, input('sale:b4-race'), { withWrites: (x) => { built++; return probe(`race-${built}`)(x); } });
    expect(built).toBe(2);
    const rows = await testEnv.DB.prepare('SELECT id FROM b4_probe ORDER BY id').all<{ id: string }>();
    expect(rows.results.map((x) => x.id)).toEqual(['race-2']);
    expect((await snapshot()).purchases).toBe(1);
  });

  it('a stale version without retries throws ConcurrencyError and writes nothing', async () => {
    const r = repo();
    const loaded = await r.loadClientState(clientId);
    await testEnv.DB.prepare('INSERT INTO client_versions (client_id, version) VALUES (?, ?)').bind(clientId, loaded.version + 1).run();
    const before = await snapshot();
    const s = new LoyaltyService(r, new NullNotifier(), () => new Date(), { retryDelayMs: 0, maxRetries: 0 });
    // maxRetries 0 still loads fresh state once; force staleness by bumping again inside saveOutcome.
    const orig = r.saveOutcome.bind(r);
    r.saveOutcome = async (...args: Parameters<D1Repository['saveOutcome']>) => {
      await testEnv.DB.prepare('INSERT INTO client_versions (client_id, version) VALUES (?, ?)').bind(args[0], args[2] + 1).run();
      return orig(...args);
    };
    await expect(s.purchase(staff, input('sale:b4-stale'), { withWrites: probe('stale') })).rejects.toBeInstanceOf(ConcurrencyError);
    const after = await snapshot();
    expect({ ...after, version: before.version }).toEqual(before);
  });

  it('a replay of the same key does not run the statements again', async () => {
    await svc().purchase(staff, input('sale:b4-replay'), { withWrites: probe('once') });
    const again = await svc().purchase(staff, input('sale:b4-replay'), { withWrites: probe('once') });
    expect(again.replayed).toBe(true);
    expect((await snapshot()).probe).toBe(1);
  });
});
