/**
 * A8 + UI-10: Telegram messages of «Склад».
 *  - a write-off waiting for approval → every owner gets the list of what and how much, with buttons
 *    «✓ Подтвердить» / «✗ Отклонить» (callback `swo:a:<docId>` / `swo:r:<docId>`) and «Открыть склад» (Mini App);
 *  - rejected → the florist who wrote it off gets «отклонено» with the reason (stems are back on stock);
 *  - the buttons: the bot calls `handleStockCallback` (one line in bot.ts, see «Склад — архитектура», A8);
 *    the decision goes through the same `decideWriteoff` as the Mini App, so a second press or a decision
 *    already made in the app answers «уже решено», nothing is applied twice.
 * Messages never break the action they follow: failures are logged, the document is already posted.
 */
import { muToUzs, type StockConfig } from '@honey/stock';
import type { Caller } from '../auth.js';
import { tgCall, webAppKeyboard } from '../bot/telegramApi.js';
import type { AppContext } from '../context.js';
import { HttpError } from '../lib/errors.js';
import { loadConfig, num, strOrNull, type Row } from './core.js';
import { decideWriteoff } from './writeoffs.js';

export const WRITEOFF_CALLBACK = /^swo:(a|r):([0-9a-f-]{36})$/;
export const REJECTED_IN_TELEGRAM = 'Отклонено в Telegram';

const REASON: Record<string, string> = {
  writeoff_wilt: 'увяли', writeoff_damage: 'повреждены', writeoff_supplier: 'брак поставщика', writeoff_other: 'другое',
  writeoff_showcase: 'с витрины', writeoff_gift: 'подарок', writeoff_rework: 'переделка',
};
const fmt = (n: number) => Math.round(n).toLocaleString('ru-RU').replace(/ /g, ' ');

interface WriteoffInfo { id: string; number: number; valueUzs: number; actorId: string; actorName: string; note: string | null; approval: string; lines: Array<{ name: string; qty: number; reason: string }> }

async function writeoffInfo(app: AppContext, docId: string): Promise<WriteoffInfo | null> {
  const db = app.repo.db;
  const [doc, lines] = await db.batch<Row>([
    db.prepare(`SELECT id, number, total_value_mu, actor_id, note, approval FROM stock_docs WHERE id = ? AND kind = 'writeoff'`).bind(docId),
    db.prepare(`SELECT i.name, -SUM(m.qty) AS q, m.reason FROM stock_moves m JOIN stock_items i ON i.id = m.item_id WHERE m.doc_id = ? AND m.qty < 0 GROUP BY m.item_id, m.reason ORDER BY i.name`).bind(docId),
  ]);
  const d = doc!.results[0];
  if (!d) return null;
  const actorId = String(d.actor_id);
  const names = await app.repo.actorNames([actorId]);
  return {
    id: String(d.id), number: num(d.number), valueUzs: muToUzs(num(d.total_value_mu)), actorId, actorName: names.get(actorId) ?? 'сотрудник',
    note: strOrNull(d.note), approval: String(d.approval),
    lines: lines!.results.map((l) => ({ name: String(l.name), qty: num(l.q), reason: REASON[String(l.reason)] ?? '' })),
  };
}

/** Telegram ids of the active owners (staff rows with a linked Telegram). */
async function ownerChats(app: AppContext): Promise<number[]> {
  const staff = await app.repo.listStaff();
  return [...new Set(staff.filter((s) => s.active && s.role === 'owner' && s.telegramId).map((s) => s.telegramId!))];
}

/** Telegram id of a document's author: staff row or a `tg:<id>` tester. */
async function actorChat(app: AppContext, actorId: string): Promise<number | null> {
  const m = /^tg:(\d+)$/.exec(actorId);
  if (m) return Number(m[1]);
  return (await app.repo.findStaffById(actorId))?.telegramId ?? null;
}

export function pendingText(w: WriteoffInfo, threshold: number): string {
  const what = w.lines.map((l) => `• ${l.name} — ${fmt(l.qty)}${l.reason ? ` (${l.reason})` : ''}`).join('\n');
  return `🗑 Списание №${w.number} ждёт вашего подтверждения\n${what}\nНа сумму ${fmt(w.valueUzs)} сум (порог ${fmt(threshold)}). Списал(а): ${w.actorName}${w.note ? `\nКомментарий: ${w.note}` : ''}`;
}

export function pendingKeyboard(docId: string, origin: string | null) {
  const rows: Array<Array<Record<string, unknown>>> = [[{ text: '✓ Подтвердить', callback_data: `swo:a:${docId}` }, { text: '✗ Отклонить', callback_data: `swo:r:${docId}` }]];
  const open = webAppKeyboard('Открыть склад', origin);
  if (open) rows.push(open.inline_keyboard[0]!);
  return { inline_keyboard: rows };
}

async function send(app: AppContext, chatId: number, text: string, replyMarkup?: unknown) {
  try {
    await tgCall(app.env, 'sendMessage', { chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
  } catch (e) {
    console.warn('stock notify failed', chatId, (e as Error).message);
  }
}

/** After a write-off above the threshold is posted: every owner gets it with the decision buttons. */
export async function notifyWriteoffPending(app: AppContext, docId: string, cfg?: StockConfig): Promise<number> {
  if (!app.env.BOT_TOKEN) return 0;
  const w = await writeoffInfo(app, docId);
  if (!w || w.approval !== 'pending') return 0;
  const threshold = (cfg ?? (await loadConfig(app.repo.db))).writeoffApprovalUzs;
  const chats = await ownerChats(app);
  const kb = pendingKeyboard(w.id, await app.origin());
  await Promise.all(chats.map((id) => send(app, id, pendingText(w, threshold), kb)));
  return chats.length;
}

/** After the owner's decision: the florist learns about a rejection (UI-10). An approval needs no message. */
export async function notifyWriteoffDecided(app: AppContext, docId: string, decision: 'approved' | 'rejected', reason: string | null): Promise<boolean> {
  if (!app.env.BOT_TOKEN || decision !== 'rejected') return false;
  const w = await writeoffInfo(app, docId);
  if (!w) return false;
  const chat = await actorChat(app, w.actorId);
  if (!chat) return false;
  const what = w.lines.map((l) => `${l.name} — ${fmt(l.qty)}`).join(', ');
  await send(app, chat, `↩️ Владелица отклонила списание №${w.number}: ${what}.${reason ? `\nПричина: ${reason}` : ''}\nЦветы снова числятся на складе — проверьте остаток или спишите по-другому.`);
  return true;
}

/**
 * The bot's callback `swo:a|r:<docId>`: decide as that Telegram user (must be an active owner), then edit
 * the message so the buttons disappear. Returns the short text for answerCallbackQuery.
 */
export async function handleStockCallback(app: AppContext, q: { fromId: number; firstName?: string; username?: string | null; data: string; chatId?: number; messageId?: number }): Promise<string | null> {
  const m = WRITEOFF_CALLBACK.exec(q.data);
  if (!m) return null;
  const staff = await app.repo.findStaffByTelegramId(q.fromId);
  if (!staff?.active || staff.role !== 'owner') return 'Решать может только владелица';
  const caller = { telegramId: q.fromId, firstName: q.firstName ?? staff.name, username: q.username ?? null, languageCode: null, via: 'initData', role: 'owner', staff, tester: false } as unknown as Caller;
  const decision = m[1] === 'a' ? 'approve' : 'reject';
  let answer: string;
  let status: string;
  try {
    const cfg = await loadConfig(app.repo.db);
    const r = await decideWriteoff(app, caller, m[2]!, { decision, reason: decision === 'reject' ? REJECTED_IN_TELEGRAM : null }, cfg);
    answer = r.approval === 'approved' ? 'Списание подтверждено' : 'Отклонено, цветы вернулись на склад';
    status = r.approval === 'approved' ? `✓ Подтверждено (${staff.name})` : `✗ Отклонено (${staff.name}) — цветы вернулись на склад`;
  } catch (e) {
    if (e instanceof HttpError && (e.code === 'already_decided' || e.code === 'not_found')) {
      answer = e.code === 'not_found' ? 'Списание не найдено' : 'Уже решено — смотрите в приложении';
      status = answer;
    } else throw e;
  }
  if (q.chatId && q.messageId) {
    const w = await writeoffInfo(app, m[2]!);
    const text = w ? `${pendingText(w, (await loadConfig(app.repo.db)).writeoffApprovalUzs).replace(' ждёт вашего подтверждения', '')}\n\n${status}` : status;
    try { await tgCall(app.env, 'editMessageText', { chat_id: q.chatId, message_id: q.messageId, text }); } catch { /* the message may be too old to edit */ }
  }
  return answer;
}
