// Regression checks for audit 27.11 fixes that had no tagged test (chat C, registry reconciliation).
// Server-observable parts only; the UI parts of these fixes are covered by the phone pass (qa/screens.mjs
// and docs/qa/Сценарии приёмки.md). Each check names the audit id it would have caught.
import { as, newKey, register, setRole, useRules, wipe } from '../lib/api.mjs';
import { area } from '../lib/report.mjs';

const OWNER = 900_007_100, FLORIST = 900_007_101, FLORIST2 = 900_007_102, CLIENT = 900_007_201;
const ENGLISH = /Number must|String must|Expected |Required|Invalid enum|received/;

export async function run() {
  const s = area('audit 27.11 regressions');
  await useRules('owner');
  await wipe();
  await setRole(OWNER, 'owner');
  await setRole(FLORIST, 'florist');

  // ---------------------------------------------------------------- UI-9: −5 % is refused, never stored as 0 %
  const before = (await as(OWNER).get('/api/owner/rules')).body;
  const bad = structuredClone(before);
  bad.levels[0].pct = -5;
  const r1 = await as(OWNER).put('/api/owner/rules', bad);
  const after = (await as(OWNER).get('/api/owner/rules')).body;
  s.eq('UI-9: level −5 % → 400, rules unchanged', [r1.status, after.levels[0].pct], [400, before.levels[0].pct]);
  s.check('UI-9: the refusal is in Russian', !ENGLISH.test(r1.body?.error?.message ?? ''), r1.body?.error?.message);
  const bad2 = structuredClone(before);
  bad2.maxRedeemPct = -5;
  const r2 = await as(OWNER).put('/api/owner/rules', bad2);
  const after2 = (await as(OWNER).get('/api/owner/rules')).body;
  s.eq('UI-9: «оплата мёдом» −5 % → 400, paying with мёд stays on', [r2.status, after2.maxRedeemPct], [400, before.maxRedeemPct]);

  // ---------------------------------------------------------------- UI-5 / UI-9: validation messages in Russian
  const c = await register(CLIENT, 'Регресс');
  const r3 = await as(FLORIST).post('/api/staff/purchase', { clientId: c.client?.id ?? c.id, amount: -100, redeem: false, idempotencyKey: newKey('au') });
  s.check('validation: negative amount → 400 in Russian', r3.status === 400 && !ENGLISH.test(r3.body?.error?.message ?? ''), `${r3.status} ${r3.body?.error?.message}`);
  const r4 = await as(FLORIST).post('/api/staff/purchase', { clientId: c.client?.id ?? c.id, amount: 1e12, redeem: false, idempotencyKey: newKey('au') });
  s.check('validation: huge amount → 4xx in Russian', r4.status >= 400 && r4.status < 500 && !ENGLISH.test(r4.body?.error?.message ?? ''), `${r4.status} ${r4.body?.error?.message}`);

  // ---------------------------------------------------------------- UI-4: a removed florist is inactive and loses the till
  const add = await as(OWNER).post('/api/owner/staff', { phoneOrTelegramId: `id:${FLORIST2}`, role: 'florist', name: 'Убранная' });
  const staffId = add.body?.id ?? add.body?.staff?.id;
  s.check('UI-4: florist added', add.status === 200 || add.status === 201, `${add.status} ${add.text?.slice(0, 200)}`);
  const del = await as(OWNER).del(`/api/owner/staff/${staffId}`);
  const list = (await as(OWNER).get('/api/owner/staff')).body ?? [];
  const row = list.find((x) => x.id === staffId);
  s.check('UI-4: removed florist is listed as inactive, not as active', (del.status === 200 || del.status === 204) && (!row || row.active === false), JSON.stringify(row));
  const me = (await as(FLORIST2).get('/api/me')).body;
  const tryBuy = await as(FLORIST2).post('/api/staff/purchase', { clientId: c.client?.id ?? c.id, amount: 10_000, redeem: false, idempotencyKey: newKey('au') });
  s.check('UI-4: removed florist cannot use the till', tryBuy.status === 403 || tryBuy.status === 401, `${tryBuy.status} role=${me?.role ?? me?.staff?.role}`);

  await useRules('placeholder').catch(() => {});
}
