/**
 * M2/M3 Receipts → lots → ledger (architecture §2.3, §4.6, §4.7).
 * Preview (no writes) and posting share one computation (packages/stock computeReceipt).
 * Posting batch: header → lots → moves (receipt + deficit settle, ONE statement) → lines →
 * last purchase price → posted → stock_rev. Cancel = storno, only while the lots are untouched.
 * A3: input checks with two levels (`stop` needs `confirmStop`), the rate vs the previous USD receipt,
 * correction = storno of the old receipt + the new one in ONE batch (both or neither), while untouched.
 */
import type { ReceiptDetailDTO, ReceiptFormDTO, ReceiptListItemDTO, ReceiptPreviewDTO, ReceiptRequest, ReceiptResultDTO } from '@honey/contracts';
import { addDays, computeReceipt, divRound, muToUzs, ReceiptError, tashkentDay, type ReceiptInput, type ReceiptItemInfo, type ReceiptWarning, type StockConfig } from '@honey/stock';
import { z } from 'zod';
import type { Caller } from '../auth.js';
import type { AppContext } from '../context.js';
import { HttpError } from '../lib/errors.js';
import {
  actorOf, backoff, classifyDbError, docByKeyStmt, headerStmt, idemKey, mapPostingError, movesStmt, num, numOrNull, payloadHash, postedStmt, replayOf,
  requireStock, revStmt, strOrNull, stornoStatements, todayOf, totalValue, type Actor, type DocRow, type MoveIn, type Row,
} from './core.js';

const money2 = z.number().nonnegative().max(1e13).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'не больше 2 знаков после запятой');

export const receiptSchema = z
  .object({
    idempotencyKey: idemKey,
    docDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
    supplierId: z.string().min(1).max(64).nullish(),
    currency: z.enum(['UZS', 'USD']),
    fxRate: z.number().positive().max(1_000_000).nullish(),
    priceMode: z.enum(['lines', 'total']),
    total: money2.nullish(),
    extraCost: z.number().int().min(0).max(10_000_000_000).default(0),
    lines: z
      .array(
        z.object({
          itemId: z.string().min(1).max(64),
          qty: z.number().int().min(1).max(1_000_000),
          unit: z.enum(['base', 'pack']).default('base'),
          price: money2.nullish(),
          per: z.enum(['unit', 'pack', 'line']).optional(),
        }),
      )
      .min(1)
      .max(60),
    note: z.string().trim().max(500).nullish(),
    confirm: z.boolean().optional(),
    confirmStop: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.currency === 'USD' && !v.fxRate) ctx.addIssue({ code: 'custom', path: ['fxRate'], message: 'укажите курс доллара' });
    if (v.currency === 'USD' && v.fxRate && Math.abs(v.fxRate * 100 - Math.round(v.fxRate * 100)) > 1e-6) ctx.addIssue({ code: 'custom', path: ['fxRate'], message: 'курс — не больше 2 знаков после запятой' });
    if (v.priceMode === 'total' && (v.total === null || v.total === undefined)) ctx.addIssue({ code: 'custom', path: ['total'], message: 'укажите сумму поставки' });
    if (v.currency === 'UZS') {
      if (v.total !== null && v.total !== undefined && !Number.isInteger(v.total)) ctx.addIssue({ code: 'custom', path: ['total'], message: 'сумма в сумах — целое число' });
      v.lines.forEach((l, i) => {
        if (l.price !== null && l.price !== undefined && !Number.isInteger(l.price)) ctx.addIssue({ code: 'custom', path: ['lines', i, 'price'], message: 'цена в сумах — целое число' });
      });
    }
  });

export type ReceiptReq = z.infer<typeof receiptSchema>;

const toMinor = (v: number, cur: 'UZS' | 'USD') => (cur === 'USD' ? Math.round(v * 100) : Math.round(v));

interface Loaded {
  items: Map<string, ReceiptItemInfo & { sellDays: number | null; vaseLifeDays: number | null }>;
  deficits: Array<{ id: string; itemId: string; qty: number; costMu: number }>;
}

/** A3: the rate of the last USD receipt in 90 days (bounded: reads only recent docs by the date index). */
const lastFxStmt = (app: AppContext, exceptId: string | null = null) =>
  app.repo.db
    .prepare(`SELECT fx_rate_x100 FROM stock_docs WHERE doc_date >= ? AND kind = 'receipt' AND currency = 'USD' AND status = 'posted' AND id IS NOT ? ORDER BY doc_date DESC, created_at DESC LIMIT 1`)
    .bind(addDays(todayOf(app), -90), exceptId);

async function loadForReceipt(app: AppContext, req: ReceiptReq, replacesId: string | null = null): Promise<Loaded & { doc: DocRow | null; supplierOk: boolean; lastFxX100: number | null }> {
  const db = app.repo.db;
  const ids = [...new Set(req.lines.map((l) => l.itemId))];
  const ph = ids.map(() => '?').join(',');
  const [items, deficits, doc, sup, fx, fixed] = await db.batch<Row>([
    db
      .prepare(
        `SELECT i.id, i.name, i.kind, i.pack_size, i.track_stock, i.std_cost_mu, i.sell_days, i.vase_life_days, i.active, b.last_cost_mu
           FROM stock_items i LEFT JOIN stock_item_balances b ON b.item_id = i.id WHERE i.id IN (${ph})`,
      )
      .bind(...ids),
    db.prepare(`SELECT id, item_id, qty_on_hand, unit_cost_mu FROM stock_lots WHERE kind = 'deficit' AND qty_on_hand < 0 AND item_id IN (${ph}) ORDER BY created_at, id`).bind(...ids),
    docByKeyStmt(db, req.idempotencyKey),
    db.prepare('SELECT COUNT(*) AS n FROM stock_suppliers WHERE id = ?').bind(req.supplierId ?? ''),
    req.currency === 'USD' ? lastFxStmt(app, replacesId) : db.prepare('SELECT NULL AS fx_rate_x100'),
    db.prepare('SELECT DISTINCT item_id FROM stock_doc_lines WHERE doc_id = ?').bind(replacesId ?? ''),
  ]);
  // A3 correction: the «last price» of an item of the corrected receipt is that (possibly mistyped) price —
  // do not compare the correction with it; the catalog's usual price (std) stays the reference.
  const fixedItems = new Set(fixed!.results.map((r) => String(r.item_id)));
  const map: Loaded['items'] = new Map();
  for (const r of items!.results) {
    if (num(r.active) !== 1) continue;
    map.set(String(r.id), {
      id: String(r.id), name: String(r.name), kind: r.kind as ReceiptItemInfo['kind'], packSize: numOrNull(r.pack_size), trackStock: num(r.track_stock) === 1,
      lastCostMu: fixedItems.has(String(r.id)) ? null : numOrNull(r.last_cost_mu), stdCostMu: numOrNull(r.std_cost_mu), sellDays: numOrNull(r.sell_days), vaseLifeDays: numOrNull(r.vase_life_days),
    });
  }
  return {
    items: map,
    deficits: deficits!.results.map((d) => ({ id: String(d.id), itemId: String(d.item_id), qty: num(d.qty_on_hand), costMu: num(d.unit_cost_mu) })),
    doc: (doc!.results[0] as unknown as DocRow) ?? null,
    supplierOk: !req.supplierId || num(sup!.results[0]?.n) > 0,
    lastFxX100: numOrNull(fx!.results[0]?.fx_rate_x100),
  };
}

function checkDate(app: AppContext, caller: Caller, req: ReceiptReq, cfg: StockConfig): { docDate: string; backdated: boolean } {
  const today = todayOf(app);
  const docDate = req.docDate ?? today;
  if (Number.isNaN(Date.parse(`${docDate}T00:00:00Z`)) || new Date(`${docDate}T00:00:00Z`).toISOString().slice(0, 10) !== docDate) {
    throw new HttpError(400, 'validation', 'Неверные данные: docDate: такой даты нет');
  }
  if (docDate > today) throw new HttpError(400, 'validation', 'Дата прихода не может быть в будущем');
  if (docDate < today) {
    requireStock(caller, 'receipt.backdate', cfg);
    if (docDate < addDays(today, -cfg.backdateDays)) throw new HttpError(400, 'validation', `Задним числом можно провести не больше ${cfg.backdateDays} дн.`);
  }
  return { docDate, backdated: docDate < today };
}

function computeOrThrow(req: ReceiptReq, items: Loaded['items'], lastFxX100: number | null = null) {
  const input: ReceiptInput = {
    lastFxRateX100: lastFxX100,
    currency: req.currency,
    fxRateX100: req.currency === 'USD' ? Math.round((req.fxRate ?? 0) * 100) : null,
    priceMode: req.priceMode,
    total: req.priceMode === 'total' && req.total !== null && req.total !== undefined ? toMinor(req.total, req.currency) : null,
    extraCostUzs: req.extraCost,
    lines: req.lines.map((l) => ({ itemId: l.itemId, qty: l.qty, unit: l.unit, price: l.price === null || l.price === undefined ? null : toMinor(l.price, req.currency), per: l.per })),
  };
  try {
    return { input, result: computeReceipt(input, items) };
  } catch (e) {
    if (e instanceof ReceiptError) throw new HttpError(e.code === 'receipt_total_short' ? 422 : 400, e.code === 'receipt_total_short' ? 'receipt_total_short' : 'validation', e.message);
    throw e;
  }
}

function previewDTO(req: ReceiptReq, comp: ReturnType<typeof computeOrThrow>, items: Loaded['items'], extraWarnings: ReceiptPreviewDTO['warnings']): ReceiptPreviewDTO {
  const usd = req.currency === 'USD';
  const fx = comp.input.fxRateX100;
  const curOfMu = (mu: bigint) => (usd && fx ? Number(divRound(mu * 10n, BigInt(fx))) / 100 : muToUzs(mu)); // dollars (2 decimals) or сум
  return {
    currency: req.currency,
    fxRate: usd ? (fx ?? 0) / 100 : null,
    lines: comp.result.lines.map((l) => ({
      lineNo: l.lineNo,
      itemId: l.itemId,
      name: items.get(l.itemId)?.name ?? '',
      qtyBase: l.qtyBase,
      manual: l.manual,
      lineValue: curOfMu(l.valueMu),
      unitCostUzs: Math.round(l.unitCostMu / 10) / 100,
      unitCostCur: usd && fx ? Math.round(l.unitCostMu * 10 / fx) / 100 : Math.round(l.unitCostMu / 10) / 100,
      unitCostMu: l.unitCostMu,
      landedUzs: muToUzs(l.landedMu),
      lastCostUzs: items.get(l.itemId)?.lastCostMu ? Math.round(items.get(l.itemId)!.lastCostMu! / 10) / 100 : null,
    })),
    goodsUzs: muToUzs(comp.result.goodsMu),
    goodsCur: curOfMu(comp.result.goodsMu),
    extraUzs: muToUzs(comp.result.extraMu),
    totalUzs: muToUzs(comp.result.goodsMu + comp.result.extraMu),
    warnings: [...comp.result.warnings, ...extraWarnings],
  };
}

export async function previewReceipt(app: AppContext, caller: Caller, body: unknown, cfg: StockConfig): Promise<ReceiptPreviewDTO> {
  requireStock(caller, 'receipt.post', cfg);
  const req = receiptSchema.parse(body);
  const d = checkDate(app, caller, req, cfg);
  const loaded = await loadForReceipt(app, req);
  const comp = computeOrThrow(req, loaded.items, loaded.lastFxX100);
  return previewDTO(req, comp, loaded.items, d.backdated ? [backdateWarning(d.docDate)] : []);
}

const backdateWarning = (docDate: string): ReceiptWarning => ({ code: 'backdate', level: 'warn', message: `Приход задним числом: ${docDate}` });

/** A3: `stop` warnings need `confirmStop` (an explicit «да, верно»), the rest — the usual `confirm`. */
function requireConfirmation(req: ReceiptReq, warnings: ReceiptWarning[]) {
  const stop = warnings.filter((w) => w.level === 'stop');
  if (stop.length && !req.confirmStop) {
    throw new HttpError(409, 'confirm_required', `Похоже на ошибку ввода — проверьте: ${stop.map((w) => w.message).join('; ')}`, { warnings });
  }
  if (warnings.length && !req.confirm) {
    throw new HttpError(409, 'confirm_required', `Проверьте предупреждения и подтвердите: ${warnings.map((w) => w.message).join('; ')}`, { warnings });
  }
}

/** Moves settling deficit lots of the received items (§4.6), right after each receipt move. */
function settleMoves(lineNo: number, itemId: string, lotId: string, qty: number, unitCostMu: number, deficits: Loaded['deficits']): MoveIn[] {
  const out: MoveIn[] = [];
  let left = qty;
  for (const d of deficits) {
    if (d.itemId !== itemId || d.qty >= 0 || left <= 0) continue;
    const k = Math.min(-d.qty, left);
    out.push({ l: lineNo, i: itemId, o: lotId, q: -k, v: -k * unitCostMu, r: 'deficit_settle' });
    out.push({ l: lineNo, i: itemId, o: d.id, q: k, v: k * d.costMu, r: 'deficit_settle' });
    d.qty += k;
    left -= k;
  }
  return out;
}

export async function postReceipt(
  app: AppContext, caller: Caller, body: unknown, cfg: StockConfig,
  opts: { demo?: boolean; nowIso?: string; replaces?: { id: string; number: number } } = {},
): Promise<ReceiptResultDTO> {
  requireStock(caller, 'receipt.post', cfg);
  const req = receiptSchema.parse(body);
  const hash = await payloadHash({ ...req, confirm: undefined, confirmStop: undefined, replaces: opts.replaces?.id });
  const actor = actorOf(caller);
  const d = checkDate(app, caller, req, cfg);
  const db = app.repo.db;
  for (let attempt = 0; attempt < 4; attempt++) {
    const loaded = await loadForReceipt(app, req, opts.replaces?.id ?? null);
    const prior = replayOf(loaded.doc, hash, 'receipt');
    if (prior) return receiptResult(app, prior.id, true);
    if (!loaded.supplierOk) throw new HttpError(400, 'validation', 'Поставщик не найден');
    const comp = computeOrThrow(req, loaded.items, loaded.lastFxX100);
    const warnings = [...comp.result.warnings, ...(d.backdated ? [backdateWarning(d.docDate)] : [])];
    requireConfirmation(req, warnings);
    const now = opts.nowIso ?? app.now().toISOString();
    // A3 correction: the storno of the old receipt goes FIRST in the same batch; deficits it re-opens are
    // settled again by the new lots (planned on the numbers the storno leaves behind).
    let before: D1PreparedStatement[] = [];
    if (opts.replaces) {
      const old = await correctionPrelude(app, opts.replaces.id, actor, now);
      before = old.stmts;
      for (const r of old.reopened) {
        const x = loaded.deficits.find((y) => y.id === r.id);
        if (x) x.qty -= r.qty; else loaded.deficits.unshift({ id: r.id, itemId: r.itemId, qty: -r.qty, costMu: r.costMu });
      }
    }
    const docId = crypto.randomUUID();
    const receivedAt = `${d.docDate}T${now.slice(11)}`;
    const lots = comp.result.lines.map((l) => {
      const it = loaded.items.get(l.itemId)!;
      return {
        id: crypto.randomUUID(), item: l.itemId, sup: req.supplierId ?? null, recv: receivedAt,
        sell: it.sellDays ? addDays(d.docDate, it.sellDays) : null, exp: it.vaseLifeDays ? addDays(d.docDate, it.vaseLifeDays) : null,
        qty: l.qtyBase, cost: l.unitCostMu, cur: l.priceCurX100, line: l.lineNo,
      };
    });
    const deficits = loaded.deficits.map((x) => ({ ...x }));
    const moves: MoveIn[] = [];
    let settled = 0;
    for (const lot of lots) {
      moves.push({ l: lot.line, i: lot.item, o: lot.id, q: lot.qty, v: lot.qty * lot.cost, r: 'receipt' });
      const s = settleMoves(lot.line, lot.item, lot.id, lot.qty, lot.cost, deficits);
      settled += s.filter((m) => m.q > 0).reduce((a, m) => a + m.q, 0);
      moves.push(...s);
    }
    const stmts: D1PreparedStatement[] = [
      ...before,
      headerStmt(db, {
        id: docId, kind: 'receipt', docDate: d.docDate, key: req.idempotencyKey, hash, actor, now, supplierId: req.supplierId ?? null, extraCostUzs: req.extraCost,
        currency: req.currency, fxRateX100: comp.input.fxRateX100, priceMode: req.priceMode, inputTotal: comp.input.total ?? null,
        note: req.note ?? (opts.replaces ? `Исправление прихода №${opts.replaces.number}` : null), demo: opts.demo, replacesDocId: opts.replaces?.id ?? null,
      }),
      db
        .prepare(
          `INSERT INTO stock_lots (id, item_id, kind, receipt_doc_id, supplier_id, received_at, sell_by, expires_on, qty_received, unit_cost_mu, price_cur_x100, currency, created_at)
           SELECT json_extract(value,'$.id'), json_extract(value,'$.item'), 'normal', ?1, json_extract(value,'$.sup'), json_extract(value,'$.recv'), json_extract(value,'$.sell'),
                  json_extract(value,'$.exp'), json_extract(value,'$.qty'), json_extract(value,'$.cost'), json_extract(value,'$.cur'), ?2, ?3
             FROM json_each(?4)`,
        )
        .bind(docId, req.currency, now, JSON.stringify(lots)),
      movesStmt(db, docId, d.docDate, actor.id, now, moves),
      db
        .prepare(
          `INSERT INTO stock_doc_lines (doc_id, line_no, item_id, qty, input_qty, input_unit, input_price, input_price_per, ref_cost_mu, manual_price, value_mu, unit_cost_mu, landed_mu, rounding_mu, lot_id)
           SELECT ?1, json_extract(value,'$.n'), json_extract(value,'$.i'), json_extract(value,'$.q'), json_extract(value,'$.iq'), json_extract(value,'$.iu'), json_extract(value,'$.ip'),
                  json_extract(value,'$.per'), json_extract(value,'$.ref'), json_extract(value,'$.man'), json_extract(value,'$.val'), json_extract(value,'$.uc'), json_extract(value,'$.lm'),
                  json_extract(value,'$.rm'), json_extract(value,'$.lot')
             FROM json_each(?2)`,
        )
        .bind(docId, JSON.stringify(comp.result.lines.map((l, k) => ({
          n: l.lineNo, i: l.itemId, q: l.qtyBase, iq: l.inputQty, iu: l.inputUnit, ip: l.inputPrice, per: l.per, ref: l.refCostMu, man: l.manual ? 1 : 0,
          val: Number(l.valueMu), uc: l.unitCostMu, lm: Number(l.landedMu), rm: l.roundingMu, lot: lots[k]!.id,
        })))),
      // Reference price for the next receipt / deficit cost: the last purchase price of the item.
      db
        .prepare(
          `INSERT INTO stock_item_balances (item_id, qty, value_mu, last_cost_mu, last_receipt_on, updated_at)
           SELECT json_extract(value,'$.i'), 0, 0, json_extract(value,'$.c'), ?1, ?2 FROM json_each(?3) WHERE true
           ON CONFLICT(item_id) DO UPDATE SET last_cost_mu = excluded.last_cost_mu, last_receipt_on = excluded.last_receipt_on
            WHERE stock_item_balances.last_receipt_on IS NULL OR stock_item_balances.last_receipt_on <= excluded.last_receipt_on`,
        )
        .bind(d.docDate, now, JSON.stringify(lots.map((l) => ({ i: l.item, c: l.cost })))),
      postedStmt(db, docId, totalValue(moves.filter((m) => m.r === 'receipt')), now),
      revStmt(db),
    ];
    try {
      await db.batch(stmts);
      const out = await receiptResult(app, docId, false);
      return { ...out, settledDeficit: settled };
    } catch (e) {
      const k = classifyDbError(e);
      if (opts.replaces && (k === 'idempotency' || k === 'lot_bounds' || k === 'already_cancelled' || k === 'doc_guard')) {
        // the old receipt was cancelled / corrected / used meanwhile — say exactly what happened
        const st = await correctable(app, opts.replaces.id);
        if (st.reason) throw new HttpError(409, st.code ?? 'conflict', st.reason);
      }
      if (k === 'idempotency') continue; // re-read: replay or conflict
      if (k === 'lot_bounds' && attempt < 3) {
        await backoff(attempt); // the deficit changed meanwhile (§4.6): plan again on fresh numbers
        continue;
      }
      if (k === 'lot_bounds') throw new HttpError(409, 'conflict', 'Остаток одновременно изменился — проверьте и повторите');
      mapPostingError(e);
    }
  }
  throw new HttpError(409, 'conflict', 'Остаток одновременно изменился — проверьте и повторите');
}

async function receiptResult(app: AppContext, docId: string, replayed: boolean): Promise<ReceiptResultDTO> {
  const db = app.repo.db;
  const [doc, lines] = await db.batch<Row>([
    db.prepare('SELECT id, number, currency, fx_rate_x100, extra_cost_uzs, total_value_mu FROM stock_docs WHERE id = ?').bind(docId),
    db.prepare(`SELECT l.line_no, l.item_id, i.name, l.qty, l.manual_price, l.value_mu, l.unit_cost_mu, l.landed_mu FROM stock_doc_lines l JOIN stock_items i ON i.id = l.item_id WHERE l.doc_id = ? ORDER BY l.line_no`).bind(docId),
  ]);
  const d = doc!.results[0]!;
  const usd = d.currency === 'USD';
  const fx = numOrNull(d.fx_rate_x100);
  const curOfMu = (mu: number) => (usd && fx ? Math.round((mu * 10) / fx) / 100 : Math.round(mu / 1000));
  const goodsMu = lines!.results.reduce((a, l) => a + num(l.value_mu), 0);
  const preview: ReceiptPreviewDTO = {
    currency: usd ? 'USD' : 'UZS',
    fxRate: fx ? fx / 100 : null,
    lines: lines!.results.map((l) => ({
      lineNo: num(l.line_no), itemId: String(l.item_id), name: String(l.name), qtyBase: num(l.qty), manual: num(l.manual_price) === 1,
      lineValue: curOfMu(num(l.value_mu)), unitCostUzs: Math.round(num(l.unit_cost_mu) / 10) / 100,
      unitCostCur: usd && fx ? Math.round((num(l.unit_cost_mu) * 10) / fx) / 100 : Math.round(num(l.unit_cost_mu) / 10) / 100,
      unitCostMu: num(l.unit_cost_mu), landedUzs: muToUzs(num(l.landed_mu)), lastCostUzs: null,
    })),
    goodsUzs: muToUzs(goodsMu),
    goodsCur: curOfMu(goodsMu),
    extraUzs: num(d.extra_cost_uzs),
    totalUzs: muToUzs(num(d.total_value_mu)),
    warnings: [],
  };
  return { receiptId: docId, number: num(d.number), replayed, preview, settledDeficit: 0 };
}

export async function receiptForm(app: AppContext, caller: Caller, cfg: StockConfig): Promise<ReceiptFormDTO> {
  requireStock(caller, 'receipt.post', cfg);
  const db = app.repo.db;
  const [fx, sup, n] = await db.batch<Row>([
    lastFxStmt(app),
    db.prepare('SELECT id, name, phone FROM stock_suppliers WHERE active = 1 ORDER BY name LIMIT 200'),
    db.prepare(`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM stock_docs WHERE kind = 'receipt'`),
  ]);
  const f = numOrNull(fx!.results[0]?.fx_rate_x100);
  return {
    lastFxRate: f ? f / 100 : null,
    suppliers: sup!.results.map((r) => ({ id: String(r.id), name: String(r.name), phone: strOrNull(r.phone) })),
    today: todayOf(app),
    backdateDays: cfg.backdateDays,
    canBackdate: caller.role === 'owner',
    nextNumber: num(n!.results[0]?.n),
  };
}

/** A3: numbers of the corrected / correcting receipt, for the lists (d = the receipt row). */
export const REPLACES_COLS = `(SELECT p.number FROM stock_docs p WHERE p.id = d.replaces_doc_id) AS replaces_number,
              (SELECT n.number FROM stock_docs n WHERE n.replaces_doc_id = d.id) AS replaced_by_number`;

export interface Viewer { role: string; actorId: string; today: string }
export const viewerOf = (app: AppContext, caller: Caller): Viewer => ({ role: caller.role, actorId: actorOf(caller).id, today: todayOf(app) });

export async function listReceipts(app: AppContext, opts: { from?: string | null; to?: string | null; limit?: number; cursor?: string | null; viewer?: Viewer | null }): Promise<{ items: ReceiptListItemDTO[]; cursor: string | null }> {
  const db = app.repo.db;
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 500);
  const from = opts.from ?? '0000-00-00';
  const to = opts.to ?? '9999-12-31';
  const [cAt, cId] = (opts.cursor ?? '').split('|');
  const { results } = await db
    .prepare(
      `SELECT d.id, d.number, d.doc_date, d.status, d.currency, d.fx_rate_x100, d.price_mode, d.total_value_mu, d.extra_cost_uzs, d.actor_id, d.created_at, s.name AS supplier,
              (SELECT COUNT(*) FROM stock_doc_lines l WHERE l.doc_id = d.id) AS lines,
              (SELECT COUNT(*) FROM stock_lots t WHERE t.receipt_doc_id = d.id AND t.qty_on_hand <> t.qty_received) AS touched,
              ${REPLACES_COLS}
         FROM (SELECT * FROM stock_docs WHERE kind = 'receipt' AND status IN ('posted','cancelled') AND doc_date BETWEEN ? AND ?
                  AND (? = '' OR created_at < ? OR (created_at = ? AND id < ?))
                ORDER BY created_at DESC, id DESC LIMIT ?) d
         LEFT JOIN stock_suppliers s ON s.id = d.supplier_id ORDER BY d.created_at DESC, d.id DESC`,
    )
    .bind(from, to, cAt ?? '', cAt ?? '', cAt ?? '', cId ?? '', limit + 1)
    .all<Row>();
  const page = results.slice(0, limit);
  const names = await app.repo.actorNames(page.map((r) => String(r.actor_id)));
  return {
    items: page.map((r) => receiptRow(r, names, opts.viewer ?? null)),
    cursor: results.length > limit ? `${page.at(-1)!.created_at}|${page.at(-1)!.id}` : null,
  };
}

/** A3: who may correct a receipt — the owner any time; the author on the day it was entered. */
export function mayCorrect(v: Viewer | null, r: Row): boolean {
  if (!v) return false;
  if (v.role === 'owner') return true;
  return String(r.actor_id) === v.actorId && tashkentDay(new Date(String(r.created_at))) === v.today;
}

export function receiptRow(r: Row, names: Map<string, string>, viewer: Viewer | null = null): ReceiptListItemDTO {
  const untouched = r.status === 'posted' && num(r.touched) === 0;
  return {
    id: String(r.id), number: num(r.number), docDate: String(r.doc_date), status: r.status as 'posted' | 'cancelled', currency: r.currency as 'UZS' | 'USD',
    fxRate: numOrNull(r.fx_rate_x100) ? num(r.fx_rate_x100) / 100 : null, priceMode: (r.price_mode ?? 'lines') as 'lines' | 'total',
    totalUzs: muToUzs(num(r.total_value_mu)), extraUzs: num(r.extra_cost_uzs), lines: num(r.lines), supplier: strOrNull(r.supplier),
    actor: names.get(String(r.actor_id)) ?? String(r.actor_id), createdAt: String(r.created_at), cancellable: untouched,
    correctable: untouched && numOrNull(r.replaced_by_number) === null && mayCorrect(viewer, r),
    replacesNumber: numOrNull(r.replaces_number), replacedByNumber: numOrNull(r.replaced_by_number),
  };
}

/** Owner: cancel a receipt (storno) while its lots are untouched; otherwise 409 lot_used. */
export async function cancelReceipt(app: AppContext, caller: Caller, docId: string, cfg: StockConfig): Promise<{ cancelled: true; stornoId: string }> {
  requireStock(caller, 'receipt.cancel', cfg);
  const db = app.repo.db;
  const [doc, lots] = await db.batch<Row>([
    db.prepare(`SELECT id, kind, status FROM stock_docs WHERE id = ?`).bind(docId),
    db.prepare(`SELECT l.id, l.qty_received, l.qty_on_hand, i.name FROM stock_lots l JOIN stock_items i ON i.id = l.item_id WHERE l.receipt_doc_id = ?`).bind(docId),
  ]);
  const d = doc!.results[0];
  if (!d || d.kind !== 'receipt') throw new HttpError(404, 'not_found', 'Приход не найден');
  if (d.status === 'cancelled') throw new HttpError(409, 'already_cancelled', 'Приход уже отменён');
  const lotUsed = (lot: Row) =>
    new HttpError(409, 'lot_used', `Из партии «${String(lot.name)}» уже взяли ${num(lot.qty_received) - num(lot.qty_on_hand)} из ${num(lot.qty_received)} — отменить приход нельзя. Оформите списание остатка или исправьте инвентаризацией`);
  // Settled deficit stems are not "used": the storno mirrors the settle moves too. Exact check = CHECK in the batch.
  const settled = await db.prepare(`SELECT lot_id, -SUM(qty) AS q FROM stock_moves WHERE doc_id = ? AND reason = 'deficit_settle' AND qty < 0 GROUP BY lot_id`).bind(docId).all<Row>();
  const settledBy = new Map(settled.results.map((s) => [String(s.lot_id), num(s.q)]));
  for (const lot of lots!.results) if (num(lot.qty_on_hand) + (settledBy.get(String(lot.id)) ?? 0) !== num(lot.qty_received)) throw lotUsed(lot);
  // a lot that was taken from and got everything back (bouquet disassembled / assembly cancelled) is still «used»:
  // bouquets' cost history points to it (audit API-9)
  const touched = await db
    .prepare(`SELECT l.id, i.name FROM stock_lots l JOIN stock_items i ON i.id = l.item_id WHERE l.receipt_doc_id = ?1
               AND EXISTS (SELECT 1 FROM stock_moves m WHERE m.lot_id = l.id AND m.doc_id <> ?1 AND m.reason <> 'deficit_settle'
                           -- a move cancelled by its storno (rejected write-off, cancelled assembly) does not count (REV-4)
                           AND m.reverses_move_id IS NULL AND NOT EXISTS (SELECT 1 FROM stock_moves s WHERE s.reverses_move_id = m.id)) LIMIT 1`)
    .bind(docId).all<Row>();
  if (touched.results.length) {
    throw new HttpError(409, 'lot_used', `Из партии «${String(touched.results[0]!.name)}» уже брали стебли (букеты или списания) — отменить приход нельзя. Оформите списание остатка или исправьте инвентаризацией`);
  }
  const actor = actorOf(caller);
  const now = app.now().toISOString();
  const { stmts, stornoId } = await stornoStatements(app, { id: docId }, actor, `storno:${docId}`, now);
  try {
    await db.batch(stmts);
  } catch (e) {
    if (classifyDbError(e) === 'lot_bounds') {
      const fresh = await db.prepare(`SELECT l.id, l.qty_received, l.qty_on_hand, i.name FROM stock_lots l JOIN stock_items i ON i.id = l.item_id WHERE l.receipt_doc_id = ? AND l.qty_on_hand <> l.qty_received`).bind(docId).all<Row>();
      throw lotUsed(fresh.results[0] ?? { name: '?', qty_received: 0, qty_on_hand: 0 });
    }
    if (classifyDbError(e) === 'idempotency') throw new HttpError(409, 'already_cancelled', 'Приход уже отменён');
    mapPostingError(e);
  }
  return { cancelled: true, stornoId };
}

// ------------------------------------------------------------------ A3: correction

interface CorrectState { reason: string | null; code: 'lot_used' | 'already_cancelled' | 'not_found' | null; doc: Row | null }

/** Can this receipt still be corrected (posted, not corrected yet, no stems taken from its lots)? */
async function correctable(app: AppContext, docId: string): Promise<CorrectState> {
  const db = app.repo.db;
  const [doc, lots, settled] = await db.batch<Row>([
    db.prepare(`SELECT id, kind, number, status, doc_date, actor_id, created_at, currency, fx_rate_x100, price_mode, input_total, extra_cost_uzs, supplier_id, note,
                       (SELECT n.number FROM stock_docs n WHERE n.replaces_doc_id = stock_docs.id) AS replaced_by_number
                  FROM stock_docs WHERE id = ?`).bind(docId),
    db.prepare(`SELECT l.id, l.qty_received, l.qty_on_hand, i.name FROM stock_lots l JOIN stock_items i ON i.id = l.item_id WHERE l.receipt_doc_id = ?`).bind(docId),
    db.prepare(`SELECT lot_id, -SUM(qty) AS q FROM stock_moves WHERE doc_id = ? AND reason = 'deficit_settle' AND qty < 0 GROUP BY lot_id`).bind(docId),
  ]);
  const d = doc!.results[0];
  if (!d || d.kind !== 'receipt') return { reason: 'Приход не найден', code: 'not_found', doc: null };
  if (numOrNull(d.replaced_by_number) !== null) return { reason: `Приход уже исправлен — смотрите №${num(d.replaced_by_number)}`, code: 'already_cancelled', doc: d };
  if (d.status === 'cancelled') return { reason: 'Приход уже отменён', code: 'already_cancelled', doc: d };
  const settledBy = new Map(settled!.results.map((x) => [String(x.lot_id), num(x.q)]));
  for (const lot of lots!.results) {
    if (num(lot.qty_on_hand) + (settledBy.get(String(lot.id)) ?? 0) !== num(lot.qty_received)) {
      return { reason: `Из партии «${String(lot.name)}» уже взяли ${num(lot.qty_received) - num(lot.qty_on_hand)} из ${num(lot.qty_received)} — исправить приход нельзя. Оформите списание или исправьте инвентаризацией`, code: 'lot_used', doc: d };
    }
  }
  return { reason: null, code: null, doc: d };
}

/** Storno statements of the receipt being corrected + the deficit lots its settle moves re-open. */
async function correctionPrelude(app: AppContext, docId: string, actor: Actor, now: string) {
  const db = app.repo.db;
  const { stmts } = await stornoStatements(app, { id: docId }, actor, `storno:${docId}`, now);
  const { results } = await db
    .prepare(`SELECT m.lot_id, m.item_id, SUM(m.qty) AS q, l.unit_cost_mu FROM stock_moves m JOIN stock_lots l ON l.id = m.lot_id
               WHERE m.doc_id = ? AND m.reason = 'deficit_settle' AND m.qty > 0 AND l.kind = 'deficit' GROUP BY m.lot_id`)
    .bind(docId)
    .all<Row>();
  return { stmts, reopened: results.map((r) => ({ id: String(r.lot_id), itemId: String(r.item_id), qty: num(r.q), costMu: num(r.unit_cost_mu) })) };
}

/** POST /api/stock/receipts/:id/correct — the old receipt is cancelled and the corrected one posted in ONE batch. */
export async function correctReceipt(app: AppContext, caller: Caller, docId: string, body: unknown, cfg: StockConfig): Promise<ReceiptResultDTO> {
  requireStock(caller, 'receipt.post', cfg);
  const st = await correctable(app, docId);
  if (!st.doc) throw new HttpError(404, 'not_found', 'Приход не найден');
  // a replay of the same correction answers with the posted one, even though the old is cancelled now
  const key = (body as { idempotencyKey?: unknown } | null)?.idempotencyKey;
  if (st.reason && typeof key === 'string') {
    const prior = await app.repo.db.prepare(`SELECT id FROM stock_docs WHERE idempotency_key = ? AND replaces_doc_id = ?`).bind(key, docId).first<Row>();
    if (prior) return receiptResult(app, String(prior.id), true);
  }
  if (!mayCorrect(viewerOf(app, caller), st.doc)) throw new HttpError(403, 'forbidden', 'Исправить приход может владелица или тот, кто его внёс, — в тот же день');
  if (st.reason) throw new HttpError(409, st.code ?? 'conflict', st.reason);
  return postReceipt(app, caller, body, cfg, { replaces: { id: docId, number: num(st.doc.number) } });
}

/** GET /api/stock/receipts/:id — the receipt as the form fills it (to correct it). */
export async function receiptDetail(app: AppContext, caller: Caller, docId: string, cfg: StockConfig): Promise<ReceiptDetailDTO> {
  requireStock(caller, 'receipt.post', cfg);
  const st = await correctable(app, docId);
  const d = st.doc;
  if (!d) throw new HttpError(404, 'not_found', 'Приход не найден');
  const { results } = await app.repo.db
    .prepare(`SELECT item_id, input_qty, input_unit, input_price, input_price_per, manual_price FROM stock_doc_lines WHERE doc_id = ? ORDER BY line_no`)
    .bind(docId)
    .all<Row>();
  const usd = d.currency === 'USD';
  const fromMinor = (v: unknown) => (v === null || v === undefined ? null : usd ? num(v) / 100 : num(v));
  const total = d.price_mode === 'total';
  const may = mayCorrect(viewerOf(app, caller), d);
  return {
    id: String(d.id), number: num(d.number), status: d.status as 'posted' | 'cancelled',
    correctable: !st.reason && may,
    reason: st.reason ?? (may ? null : 'Исправить приход может владелица или тот, кто его внёс, — в тот же день'),
    request: {
      docDate: String(d.doc_date), supplierId: strOrNull(d.supplier_id), currency: usd ? 'USD' : 'UZS', fxRate: numOrNull(d.fx_rate_x100) ? num(d.fx_rate_x100) / 100 : null,
      priceMode: total ? 'total' : 'lines', total: total ? fromMinor(d.input_total) : null, extraCost: num(d.extra_cost_uzs), note: null,
      lines: results.map((l) => {
        const hasPrice = !total || num(l.manual_price) === 1;
        return {
          itemId: String(l.item_id), qty: num(l.input_qty), unit: (l.input_unit ?? 'base') as 'base' | 'pack',
          ...(hasPrice && l.input_price !== null ? { price: fromMinor(l.input_price)!, per: (l.input_price_per ?? 'unit') as 'unit' | 'pack' | 'line' } : {}),
        };
      }),
    },
  };
}

export type { Actor };
