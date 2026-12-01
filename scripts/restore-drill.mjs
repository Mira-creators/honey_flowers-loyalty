#!/usr/bin/env node
// Restore drill (C7): take the newest copy from R2, load it into a SCRATCH database and compare
// row counts with the live database. Never touches the live database.
//
//   PowerShell, in the repo root, logged in with `npx wrangler login` to the SHOP account:
//   $env:CLOUDFLARE_ACCOUNT_ID = "<shop Account ID>"
//   node scripts/restore-drill.mjs [--live=honey-loyalty-client] [--scratch=honey-restore-drill] [--bucket=honey-backups] [--key=backups/2026-12-20.sql]
//
// The copy holds clients' personal data: it is downloaded to the OS temp folder and deleted at the end,
// and the scratch database is deleted too (pass --keep to keep it for inspection).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const LIVE = String(args.live || 'honey-loyalty-client');
const SCRATCH = String(args.scratch || 'honey-restore-drill');
const BUCKET = String(args.bucket || 'honey-backups');
if (SCRATCH === LIVE) { console.error('scratch и live совпадают — отказ'); process.exit(2); }

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const wr = (...a) => execFileSync(npx, ['wrangler', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
const json = (out) => JSON.parse(out.slice(out.indexOf('[')));
const t0 = Date.now();
const tmp = path.join(os.tmpdir(), `honey-drill-${Date.now()}.sql`);

function counts(db) {
  const tables = json(wr('d1', 'execute', db, '--remote', '--json', '--command',
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name"))[0].results.map((r) => r.name);
  const out = {};
  // one query for all tables keeps reads low
  const sql = tables.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM "${t}"`).join(' UNION ALL ');
  for (const r of json(wr('d1', 'execute', db, '--remote', '--json', '--command', sql))[0].results) out[r.t] = r.n;
  return out;
}

let ok = false;
try {
  // 1. newest copy
  let key = args.key ? String(args.key) : null;
  if (!key) {
    const day = (d) => new Date(Date.now() + 5 * 3_600_000 - d * 86_400_000).toISOString().slice(0, 10);
    for (let d = 0; d < 3 && !key; d++) {
      try { wr('r2', 'object', 'get', `${BUCKET}/backups/${day(d)}.sql`, '--remote', '--file', tmp); key = `backups/${day(d)}.sql`; } catch { /* try the day before */ }
    }
    if (!key) throw new Error('за последние 3 дня копий в R2 нет — см. тревоги «Сторожа»');
  } else {
    wr('r2', 'object', 'get', `${BUCKET}/${key}`, '--remote', '--file', tmp);
  }
  console.log(`копия: ${key}, ${(fs.statSync(tmp).size / 1024).toFixed(0)} КБ`);

  // 2. fresh scratch database
  try { wr('d1', 'delete', SCRATCH, '-y'); } catch { /* did not exist */ }
  wr('d1', 'create', SCRATCH);
  wr('d1', 'execute', SCRATCH, '--remote', '--file', tmp, '-y');
  console.log(`восстановлено в ${SCRATCH}`);

  // 3. compare with live (live keeps changing: the copy may be up to a day behind)
  const restored = counts(SCRATCH);
  const live = counts(LIVE);
  let worst = 0;
  console.log('\nтаблица                     копия      сейчас');
  for (const t of Object.keys(live)) {
    const a = restored[t] ?? 0, b = live[t];
    const diff = b ? Math.abs(b - a) / b : a ? 1 : 0;
    if (['clients', 'purchases', 'points_ledger', 'stock_moves', 'stock_lots'].includes(t)) worst = Math.max(worst, diff);
    console.log(`${t.padEnd(26)} ${String(a).padStart(7)} ${String(b).padStart(10)}${diff > 0.05 ? '   ← расхождение > 5 %' : ''}`);
  }
  for (const t of Object.keys(restored)) if (!(t in live)) console.log(`${t.padEnd(26)} есть в копии, нет в живой базе`);
  ok = worst <= 0.05 && Object.keys(restored).length >= Object.keys(live).length - 1;
  console.log(`\n${ok ? '✅ учения прошли' : '❌ копия неполная'} за ${Math.round((Date.now() - t0) / 1000)} с`);
} catch (e) {
  console.error(`❌ ${String(e.stderr || e.message || e).slice(0, 500)}`);
} finally {
  fs.rmSync(tmp, { force: true });
  if (!args.keep) { try { wr('d1', 'delete', SCRATCH, '-y'); } catch { /* ignore */ } }
}
process.exit(ok ? 0 : 1);
