// «Сторож» (C7): a small separate Worker in the SHOP's Cloudflare account. It does two things the main
// Worker cannot do for itself:
//
//   1. Daily copy of the database to R2 (02:17 Tashkent): D1 REST export → R2 backups/YYYY-MM-DD.sql.
//      Old copies are removed by the bucket's lifecycle rule (35 days), see docs/запуск/Резервные копии.md.
//   2. Hourly watchdog (:07): if the main Worker is down, its hourly job has not run for 2+ hours, its
//      database is not ok, or the last copy is older than 26 hours — a Telegram message to ALERT_CHAT_ID.
//      A Worker whose cron is dead cannot report that itself; the guard can.
//
// Bindings and settings (wrangler.toml next to this file; secrets via `npx wrangler secret put`):
//   BACKUP_BUCKET  R2 bucket (honey-backups)
//   PROD_URL       https://honeyflowers.<subdomain>.workers.dev
//   ACCOUNT_ID, DATABASE_ID  of honey-loyalty-client (not secret)
//   ALERT_CHAT_ID  comma-separated Telegram chat ids (each person pressed /start in the shop's bot)
//   secrets: D1_EXPORT_TOKEN (API token: Account → D1 → Edit), BOT_TOKEN (the shop's bot, to send alerts)
//
// Manual run (to test): GET /run?key=<GUARD_KEY>&job=watch|backup  (secret GUARD_KEY; 404 without it)

const DAY = 86_400_000;
const enc = new TextEncoder();

async function tg(env, text) {
  const ids = String(env.ALERT_CHAT_ID || '').split(/[\s,;]+/).filter((s) => /^-?\d{3,20}$/.test(s));
  if (!env.BOT_TOKEN || !ids.length) return 0;
  let sent = 0;
  for (const chat_id of ids) {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id, text, disable_web_page_preview: true }),
    }).catch(() => null);
    if (r?.ok) sent++;
  }
  return sent;
}

/** At most one message per signature every 3 hours (state in R2, no extra bindings). */
async function alertOnce(env, signature, text, nowMs) {
  const key = `guard/alerts/${signature}`;
  const prev = await env.BACKUP_BUCKET.get(key);
  if (prev && nowMs - Number(await prev.text()) < 3 * 3_600_000) return false;
  await env.BACKUP_BUCKET.put(key, String(nowMs));
  await tg(env, `🚨 Медовая карта (магазин): ${text}`);
  return true;
}
async function clearAlert(env, signature) {
  const key = `guard/alerts/${signature}`;
  if (await env.BACKUP_BUCKET.head(key)) {
    await env.BACKUP_BUCKET.delete(key);
    await tg(env, `✅ Медовая карта (магазин): снова в порядке — ${signature}`);
  }
}

async function latestBackup(env) {
  let newest = null;
  let cursor;
  do {
    const page = await env.BACKUP_BUCKET.list({ prefix: 'backups/', cursor });
    for (const o of page.objects) if (!newest || o.uploaded > newest.uploaded) newest = o;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return newest;
}

async function watch(env, nowMs) {
  const problems = [];
  let h = null;
  try {
    const r = await fetch(`${env.PROD_URL.replace(/\/$/, '')}/health`, { headers: { 'cache-control': 'no-cache' } });
    h = await r.json();
    if (!r.ok || h.ok !== true) problems.push(['down', `сервер отвечает ${r.status}`]);
  } catch (e) {
    problems.push(['down', `сервер не отвечает (${String(e.message || e).slice(0, 80)})`]);
  }
  if (h) {
    if (h.db !== undefined && h.db !== 'ok') problems.push(['db', `база: ${h.db}`]);
    const lc = h.lastCron;
    if (lc && (lc.ageHours ?? 99) > 2) problems.push(['cron', `ежечасная задача не запускалась ${lc.ageHours} ч`]);
    if (lc && lc.status && lc.status !== 'ok') problems.push(['cron-status', `ежечасная задача: ${lc.status} ${lc.error ?? ''}`]);
    if (h.testMode === true && (h.testUsers === undefined || h.testUsers === 'everyone')) problems.push(['testmode', 'тестовые функции открыты всем (см. HF-019)']);
  }
  const last = await latestBackup(env);
  const age = last ? (nowMs - last.uploaded.getTime()) / 3_600_000 : null;
  if (age === null || age > 26) problems.push(['backup', age === null ? 'резервных копий нет' : `последняя копия ${Math.round(age)} ч назад`]);

  const seen = new Set(problems.map((p) => p[0]));
  for (const [sig, text] of problems) await alertOnce(env, sig, text, nowMs);
  for (const sig of ['down', 'db', 'cron', 'cron-status', 'testmode', 'backup']) if (!seen.has(sig)) await clearAlert(env, sig);
  return { problems, lastBackup: last?.key ?? null, lastBackupAgeHours: age === null ? null : Math.round(age * 10) / 10 };
}

async function backup(env, nowMs) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/d1/database/${env.DATABASE_ID}/export`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${env.D1_EXPORT_TOKEN}` };
  const call = async (body) => {
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Error(`export API ${r.status}: ${JSON.stringify(j.errors ?? j).slice(0, 200)}`);
    return j.result ?? {};
  };
  try {
    const start = await call({ output_format: 'polling' });
    const bookmark = start.at_bookmark;
    if (!bookmark) throw new Error('экспорт не вернул at_bookmark');
    let res = start;
    // The export must be polled continually or it is cancelled; a small DB is ready in seconds.
    for (let i = 0; i < 60 && !res.signed_url; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      res = await call({ output_format: 'polling', current_bookmark: bookmark });
    }
    if (!res.signed_url) throw new Error('копия не готова за 3 минуты');
    const dump = await fetch(res.signed_url);
    if (!dump.ok || !dump.body) throw new Error(`скачивание копии: ${dump.status}`);
    const day = new Date(nowMs + 5 * 3_600_000).toISOString().slice(0, 10); // Tashkent date
    const key = `backups/${day}.sql`;
    await env.BACKUP_BUCKET.put(key, dump.body, { customMetadata: { bookmark: String(bookmark), at: new Date(nowMs).toISOString() } });
    const head = await env.BACKUP_BUCKET.head(key);
    if (!head || head.size < 1000) throw new Error(`копия подозрительно мала: ${head?.size ?? 0} байт`);
    await clearAlert(env, 'backup-failed');
    return { ok: true, key, bytes: head.size, bookmark };
  } catch (e) {
    await alertOnce(env, 'backup-failed', `ежедневная копия базы не сделана: ${String(e.message || e).slice(0, 200)}`, nowMs);
    return { ok: false, error: String(e.message || e) };
  }
}

export default {
  async scheduled(controller, env, ctx) {
    const now = Date.now();
    if (controller.cron === env.BACKUP_CRON) ctx.waitUntil(backup(env, now));
    else ctx.waitUntil(watch(env, now));
  },
  async fetch(req, env) {
    const u = new URL(req.url);
    const key = u.searchParams.get('key') || '';
    const ok = env.GUARD_KEY && key.length === env.GUARD_KEY.length &&
      crypto.subtle.timingSafeEqual(enc.encode(key), enc.encode(env.GUARD_KEY));
    if (u.pathname !== '/run' || !ok) return new Response('Not found', { status: 404 });
    const job = u.searchParams.get('job');
    const out = job === 'backup' ? await backup(env, Date.now()) : await watch(env, Date.now());
    return new Response(JSON.stringify(out, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8' } });
  },
};
