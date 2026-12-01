#!/usr/bin/env node
// Local CI (stands in for GitHub Actions while the minutes are out, and before every show).
// Runs the same gates as the server checks, one after another, and writes a short report.
//
//   node scripts/ci.mjs            all steps
//   node scripts/ci.mjs --fast     test + typecheck + build only
//   node scripts/ci.mjs --keep-going   do not stop at the first red step
//   node scripts/ci.mjs --only=e2e     only steps whose name starts with one of these words (comma list)
//
// Report: qa/.out/ci/<commit>.md  (+ full logs next to it). Exit code 1 if any step is red.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const onlyList = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const STEPS = [
  { name: 'unit tests', cmd: [npm, 'test'] },
  { name: 'typecheck', cmd: [npm, 'run', 'typecheck'] },
  { name: 'build', cmd: [npm, 'run', 'build'] },
  { name: 'qa', cmd: [npm, 'run', 'qa'], slow: true },
  // e2e run straight from node: `npm run e2e*` rebuilds the mini app, and wrangler dev reloads mid-test
  // when its assets change (the build step above already produced them).
  { name: 'e2e', cmd: ['node', 'apps/miniapp/test/e2e.js'], slow: true, e2e: true },
  { name: 'e2e demo', cmd: ['node', 'apps/miniapp/test/e2e-demo.js'], slow: true, e2e: true },
  { name: 'e2e stock', cmd: ['node', 'apps/miniapp/test/e2e-stock.js'], slow: true, e2e: true },
];
const E2E_PORT = 8788; // not 8787: a developer's own `npm run dev` may be running there with old data
const E2E_ENV = { E2E_BASE: `http://127.0.0.1:${E2E_PORT}`, E2E_TEST_KEY: 'local-test-key' };
// each e2e moves the test clock; the next one must start from real time (e2e-demo reads the journal page)
const resetClock = () => fetch(`http://127.0.0.1:${E2E_PORT}/api/test/clock`, { method: 'POST', headers: { 'X-Test-User': '900000001', 'X-Test-Key': 'local-test-key', 'Content-Type': 'application/json' }, body: '{"reset":true}' }).catch(() => {});

const git = (c) => { try { return execSync(`git ${c}`, { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { return '?'; } };
const sha = git('rev-parse --short HEAD');
const subject = git('log -1 --format=%s');
const dirty = git('status --porcelain --untracked-files=no') !== '';
const outDir = path.join(ROOT, 'qa', '.out', 'ci', sha);
fs.mkdirSync(outDir, { recursive: true });

function run(step) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const log = fs.createWriteStream(path.join(outDir, `${step.name.replace(/\W+/g, '-')}.log`));
    const p = spawn(step.cmd[0], step.cmd.slice(1), { cwd: ROOT, shell: process.platform === 'win32', env: { ...process.env, FORCE_COLOR: '0', ...(step.e2e ? E2E_ENV : {}) } });
    let tail = '';
    const onData = (d) => { log.write(d); tail = (tail + d.toString()).slice(-6000); };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('close', (code) => { log.end(); resolve({ ...step, code, sec: Math.round((Date.now() - t0) / 1000), tail }); });
  });
}

// short, useful lines out of each tool's output
function summary(r) {
  const lines = r.tail.split(/\r?\n/);
  const pick = (re) => lines.filter((l) => re.test(l)).slice(-8);
  if (r.name === 'unit tests') {
    // tail holds only the last workspaces: count from the full log instead
    const full = fs.readFileSync(path.join(outDir, 'unit-tests.log'), 'utf8');
    const n = [...full.matchAll(/Tests\s+(\d+) passed/g)].reduce((s, m) => s + Number(m[1]), 0);
    const failed = [...full.matchAll(/Tests\s+.*?(\d+) failed/g)].reduce((s, m) => s + Number(m[1]), 0);
    return [`passed ${n}, failed ${failed}`, ...pick(/FAIL|✗|×/)];
  }
  if (r.name === 'qa') return pick(/^(FAIL|ok)\s|TOTAL|fail\s+[1-9]|✗/);
  if (r.name.startsWith('e2e')) return pick(/^FAIL|\d+\/\d+ passed|CRASH/);
  return r.code ? pick(/error|Error/).slice(0, 8) : [];
}

// e2e talks to a local Worker started here with a FRESH local database (the suites expect clean data):
// its own D1 folder qa/.out/ci/<commit>/d1, migrations applied, port 8788, stopped at the end.
const WORKER = `http://127.0.0.1:${E2E_PORT}/health`;
let devProc = null;
const up = () => fetch(WORKER).then((r) => r.ok, () => false);
async function ensureWorker() {
  const wdir = path.join(ROOT, 'apps', 'worker');
  const vars = path.join(wdir, '.dev.vars');
  if (!fs.existsSync(vars)) fs.copyFileSync(vars + '.example', vars);
  const persist = path.join(outDir, 'd1');
  fs.rmSync(persist, { recursive: true, force: true });
  const log = fs.createWriteStream(path.join(outDir, 'worker-dev.log'));
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };
  const sh = (cmd) => execSync(cmd, { cwd: wdir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    sh('node scripts/ensure-assets.mjs');
    sh(`npx wrangler d1 migrations apply DB --local --persist-to "${persist}"`);
  } catch (e) {
    log.write(String(e.stdout || '') + String(e.stderr || e));
    return false;
  }
  devProc = spawn('npx', ['wrangler', 'dev', '--local', '--port', String(E2E_PORT), '--persist-to', persist], { cwd: wdir, shell: process.platform === 'win32', detached: process.platform !== 'win32', env });
  devProc.stdout.pipe(log);
  devProc.stderr.pipe(log);
  for (let i = 0; i < 90; i++) {
    if (await up()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}
function stopWorker() {
  if (!devProc) return;
  try {
    if (process.platform === 'win32') execSync(`taskkill /pid ${devProc.pid} /T /F`, { stdio: 'ignore' });
    else process.kill(-devProc.pid, 'SIGTERM');
  } catch { /* already gone */ }
}

const results = [];
console.log(`CI ${sha} — ${subject}${dirty ? ' (uncommitted changes!)' : ''}`);
for (const step of STEPS) {
  if (args.has('--fast') && step.slow) continue;
  if (onlyList && !onlyList.some((w) => step.name.startsWith(w))) continue;
  if (step.e2e && !devProc) {
    process.stdout.write('▶ local worker for e2e … ');
    const ok = await ensureWorker();
    console.log(ok ? 'up' : 'FAILED (see worker-dev.log)');
  }
  if (step.e2e) await resetClock();
  process.stdout.write(`▶ ${step.name} … `);
  const r = await run(step);
  results.push(r);
  console.log(`${r.code === 0 ? 'ok' : 'RED'} (${r.sec} s)`);
  if (r.code !== 0 && !args.has('--keep-going')) break;
}
stopWorker();

const red = results.filter((r) => r.code !== 0);
const md = [
  `# CI ${sha}`,
  '',
  `- Коммит: \`${sha}\` — ${subject}${dirty ? ' — **есть незакоммиченные изменения**' : ''}`,
  `- Когда: ${new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' })} (Ташкент)`,
  `- Итог: ${red.length ? `**красный** (${red.map((r) => r.name).join(', ')})` : '**зелёный**'}`,
  '',
  '| Шаг | Итог | Время |',
  '| --- | --- | --- |',
  ...results.map((r) => `| ${r.name} | ${r.code === 0 ? '✅' : '❌'} | ${r.sec} с |`),
  '',
  ...results.flatMap((r) => { const s = summary(r); return s.length ? [`**${r.name}**`, '```', ...s, '```', ''] : []; }),
  `Логи: \`qa/.out/ci/${sha}/\``,
].join('\n');
fs.writeFileSync(path.join(outDir, 'report.md'), md);
console.log(`\n${red.length ? 'RED' : 'GREEN'} — report qa/.out/ci/${sha}/report.md`);
process.exit(red.length ? 1 : 0);
