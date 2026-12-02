#!/usr/bin/env node
// Is the customer's Worker safe to give to real clients? (C6, HF-019)
// Reads only /health — no keys, no writes. Run before every push to main, before the pilot and weekly.
//
//   node scripts/check-prod.mjs [--base=https://honeyflowers.yuldashevbaburbob.workers.dev]
//
// Red when the test features are open to everybody (old code with TEST_MODE=1, or TEST_USERS=everyone):
// then any Telegram user who opens the shop's bot can switch himself to «owner» and move the global clock.

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const BASE = String(args.base || 'https://honeyflowers.yuldashevbaburbob.workers.dev').replace(/\/$/, '');

const checks = [];
const add = (name, ok, detail) => checks.push({ name, ok, detail });

let h = null;
try {
  const r = await fetch(`${BASE}/health`, { headers: { 'cache-control': 'no-cache' } });
  h = await r.json();
  add('Worker отвечает', r.ok && h.ok === true, `HTTP ${r.status}`);
} catch (e) {
  add('Worker отвечает', false, String(e.message || e));
}

if (h) {
  const oldFormat = h.testUsers === undefined && h.env === undefined;
  if (h.testMode === false) add('тестовый режим выключен', true, 'testMode=false');
  else if (oldFormat) add('тестовые функции закрыты', false, 'testMode=true и старая версия без TEST_USERS: стать владельцем может любой, кто открыл бот');
  else if (h.testUsers === 'everyone') add('тестовые функции закрыты', false, 'TEST_USERS = все: стать владельцем может любой, кто открыл бот');
  else add('тестовые функции только у списка TEST_USERS', true, `testUsers=${h.testUsers}`);
  if (h.db !== undefined) add('база доступна', h.db === 'ok', `db=${h.db}`);
  if (h.lastCron) add('ежечасная задача идёт', (h.lastCron.ageHours ?? 99) < 1.5 && h.lastCron.status === 'ok', `ageHours=${h.lastCron.ageHours}, status=${h.lastCron.status}`);
  if (h.alerts !== undefined) add('тревоги включены', h.alerts === true, `alerts=${h.alerts}`);
}

for (const c of checks) console.log(`${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`);
const bad = checks.filter((c) => !c.ok);
console.log(`\n${BASE}: ${bad.length ? `НЕ готов (${bad.length})` : 'готов'}`);
process.exit(bad.length ? 1 : 0);
