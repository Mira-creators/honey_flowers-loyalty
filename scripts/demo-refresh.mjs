#!/usr/bin/env node
// Fresh demo data for a show (C4) and a check that the shop looks like an ordinary shop (HF-006).
//
//   PowerShell:  $env:TEST_KEY = Read-Host "TEST_KEY"; node scripts/demo-refresh.mjs; Remove-Item Env:TEST_KEY
//   Local:       node scripts/demo-refresh.mjs --base=http://127.0.0.1:8787     (key defaults to local-test-key)
//   Only check, no reseed:  --check-only
//
// Default base is the polygon. It refuses the customer Worker. The key is read from TEST_KEY only, never
// from arguments or files, so it does not end up in shell history or in the repository.
// Polygon budget: one full refresh ≈ 20 requests and a few thousand D1 rows — at most once a day.

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const BASE = String(args.base || 'https://honey-loyalty.yuldashevbaburbob.workers.dev').replace(/\/$/, '');
const LOCAL = /127\.0\.0\.1|localhost/.test(BASE);
const KEY = process.env.TEST_KEY || (LOCAL ? 'local-test-key' : '');
if (/honeyflowers\b|honeyflowers\./.test(BASE) && !/honey-loyalty/.test(BASE)) {
  console.error('Это Worker заказчика. Демо-данные туда не заливаем.');
  process.exit(2);
}
if (!KEY) {
  console.error('Нет ключа. PowerShell: $env:TEST_KEY = Read-Host "TEST_KEY"');
  process.exit(2);
}
const ADMIN = 979_000_001; // test owner used only by this script

async function call(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'X-Test-User': String(ADMIN), 'X-Test-Key': KEY, 'X-Test-Name': encodeURIComponent('Демо'), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
const must = async (method, path, body) => {
  const r = await call(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status} ${r.text.slice(0, 200)}`);
  return r.body;
};
const fmt = (n) => Math.round(n).toLocaleString('ru-RU').replace(/ /g, ' ');

async function refresh() {
  await must('POST', '/api/test/role', { role: 'owner' });
  const cleared = await must('POST', '/api/test/demo-clear');
  console.log('очищено:', JSON.stringify(cleared).slice(0, 160));
  for (let chunk = 0; chunk < 50; chunk++) {
    const r = await call('POST', '/api/test/demo-seed', { chunk });
    if (r.status === 400) break; // past the last chunk
    if (r.status >= 300) throw new Error(`demo-seed ${chunk} → ${r.status} ${r.text.slice(0, 200)}`);
    if (r.body?.finished === true || r.body?.nextChunk === null) break;
  }
  console.log('клиенты: залиты');
  for (let chunk = 0; chunk < 50; chunk++) {
    const r = await call('POST', '/api/test/demo-stock', { chunk });
    if (r.status === 404) { console.log('склад выключен на этом Worker — пропускаю'); return; }
    if (r.status === 400) break;
    if (r.status >= 300) throw new Error(`demo-stock ${chunk} → ${r.status} ${r.text.slice(0, 200)}`);
    if (r.body?.finished === true || r.body?.nextChunk === null) break;
  }
  console.log('склад: залит');
}

/** Does the demo look like an ordinary shop? Thresholds from HF-006 (docs/qa/Ошибки.md). */
async function check() {
  await must('POST', '/api/test/role', { role: 'owner' });
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  const ov = await call('GET', '/api/owner/stock/overview');
  if (ov.status === 404) {
    add('склад включён', false, 'GET /api/owner/stock/overview → 404');
  } else {
    const o = ov.body;
    const fr = await must('GET', '/api/stock/freshness');
    const overdue = fr.groups?.overdue ?? { count: 0, valueUzs: 0 };
    const value = o.stockValueUzs || 1;
    add('позиций на складе 10+', o.items >= 10, `${o.items}`);
    add('просрочено 0–3 партии', overdue.count <= 3, `${overdue.count} партий на ${fmt(overdue.valueUzs)} сум`);
    add('просрочено ≤ 5 % стоимости склада', overdue.valueUzs <= value * 0.05, `${((overdue.valueUzs / value) * 100).toFixed(1)} % от ${fmt(value)} сум`);
    add('под риском ≤ 40 % склада (сегодня + скоро — цветы оборачиваются за дни)', fr.atRiskUzs <= value * 0.4, `${fmt(fr.atRiskUzs)} сум (${((fr.atRiskUzs / value) * 100).toFixed(1)} %)`);
    add('на витрине 3–5 букетов', o.showcase.count >= 3 && o.showcase.count <= 5, `${o.showcase.count}`);
    add('одно или два списания ждут владелицу', o.pendingApprovals.length >= 1 && o.pendingApprovals.length <= 2, `${o.pendingApprovals.length}`);
    const newest = (o.lastReceipts || []).map((r) => String(r.date || r.receivedAt || r.createdAt || '').slice(0, 10)).sort().pop();
    const ageDays = newest ? Math.round((Date.parse(o.today) - Date.parse(newest)) / 86_400_000) : null;
    add('последняя поставка не старше 3 дней', ageDays !== null && ageDays <= 3, newest ? `${newest} (${ageDays} дн.)` : 'поставок нет');
    add('недостач «в минус» нет', (o.deficits || []).length === 0, `${(o.deficits || []).length}`);
  }
  const st = await call('GET', '/api/owner/stats');
  const total = st.body?.clients ?? null;
  add('клиентов 50+', total !== null && total >= 50, total === null ? `GET /api/owner/stats → ${st.status}` : `${total}`);
  add('подарки выдавались', (st.body?.giftsUnlocked ?? 0) > 0, `${st.body?.giftsUnlocked ?? 0} открыто, ${st.body?.giftsUsed ?? 0} выдано`);

  const bad = checks.filter((c) => !c.ok);
  for (const c of checks) console.log(`${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`);
  console.log(bad.length ? `\nдемо НЕ готово: ${bad.length} из ${checks.length} — см. docs/запуск/Показ 04.12.md, раздел 2` : '\nдемо готово');
  return bad.length === 0;
}

try {
  console.log(`Полигон: ${BASE}`);
  if (!args['check-only']) await refresh();
  process.exit((await check()) ? 0 : 1);
} catch (e) {
  console.error(String(e.message || e));
  process.exit(2);
}
