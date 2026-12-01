/**
 * «Приход» — one currency per receipt (сум / доллар + rate prefilled from the last receipt); prices per
 * line (per unit / pack / line) or «одной суммой за поставку» (split by reference price, any line can
 * be fixed by hand ✎); extra costs.
 * A3: the preview is computed on the phone while typing (the same computeReceipt as the server):
 * «→ 50 шт по 12 000 сум» under each line, likely typos (×10, per pack vs per stem, 0, odd rate) in red
 * with «Да, верно» — «Провести» waits for them; the server checks again. A receipt nobody took stems
 * from can be corrected: owner — any time, the author — the same day.
 */
import type { ReceiptListItemDTO, ReceiptRequest } from '@honey/contracts';
import { computeReceipt, ReceiptError, warningLevel, type ReceiptItemInfo, type ReceiptResult, type ReceiptWarning, type ReceiptWarningCode } from '@honey/stock';
import { newIdempotencyKey } from '../../api';
import { actions, changes, inputs, S } from '../../state';
import { tg } from '../../tg';
import { esc, fmt, toast } from '../../ui/dom';
import { openFresh } from './fresh';
import { openStockHome } from './owner';
import { sapi, StockErr } from './sapi';
import { dayTxt, loadCatalog, money, render, ST, type ReceiptLineDraft } from './st';

type W = { code: string; level: 'warn' | 'stop'; lineNo?: number; message: string };

const blank = (): ReceiptLineDraft => ({ itemId: '', qty: '', unit: 'base', price: '', per: 'unit' });

function resetReceipt() {
  Object.assign(ST.receipt, {
    preview: null, idem: newIdempotencyKey(), lines: [blank()], total: '', extra: '', supplierId: '', mode: 'lines', currency: 'UZS',
    fixId: null, fixNumber: null, fixItems: [], ack: {}, serverWarnings: [],
  });
}

async function loadFormAndMine() {
  const r = ST.receipt;
  await loadCatalog();
  const [form, mine] = await Promise.all([sapi.receiptForm(), sapi.receipts().catch(() => ({ items: [] as ReceiptListItemDTO[], cursor: null }))]);
  r.form = form;
  r.mine = mine.items.filter((x) => x.correctable).slice(0, 5);
}

export async function openReceipt() {
  const r = ST.receipt;
  ST.screen = 'receipt';
  resetReceipt();
  render();
  try {
    await loadFormAndMine();
    r.fx = r.form!.lastFxRate ? String(r.form!.lastFxRate) : '';
    r.docDate = r.form!.today;
    ST.error = null;
  } catch (e) { ST.error = (e as Error).message; }
  render();
}

/** A3: open a posted receipt in the form to correct it. */
export async function openReceiptFix(docId: string) {
  const r = ST.receipt;
  ST.screen = 'receipt';
  resetReceipt();
  render();
  try {
    const [d] = await Promise.all([sapi.receiptDetail(docId), loadFormAndMine()]);
    if (!d.correctable) { toast(d.reason ?? 'Этот приход уже нельзя исправить', 'error'); ST.error = null; render(); return; }
    const q = d.request;
    const str = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v).replace('.', ','));
    Object.assign(r, {
      fixId: d.id, fixNumber: d.number, fixItems: q.lines.map((l) => l.itemId), currency: q.currency, fx: str(q.fxRate), mode: q.priceMode, total: str(q.total), extra: q.extraCost ? String(q.extraCost) : '',
      supplierId: q.supplierId ?? '', docDate: q.docDate ?? r.form!.today,
      lines: q.lines.map((l) => ({ itemId: l.itemId, qty: String(l.qty), unit: l.unit ?? 'base', price: str(l.price ?? null), per: l.per ?? (l.unit === 'pack' ? 'pack' : 'unit') })),
    });
    ST.error = null;
  } catch (e) { ST.error = (e as Error).message; }
  render();
}

const num = (s: string) => Number(String(s).replace(/\s/g, '').replace(',', '.'));

export function receiptBody(): ReceiptRequest {
  const r = ST.receipt;
  return {
    idempotencyKey: r.idem,
    docDate: r.docDate || null,
    supplierId: r.supplierId || null,
    currency: r.currency,
    fxRate: r.currency === 'USD' ? num(r.fx) : null,
    priceMode: r.mode,
    total: r.mode === 'total' ? num(r.total) : null,
    extraCost: Math.floor(num(r.extra) || 0),
    lines: r.lines.filter((l) => l.itemId && num(l.qty) > 0).map((l) => ({
      itemId: l.itemId, qty: Math.floor(num(l.qty)), unit: l.unit,
      ...(l.price.trim() !== '' ? { price: num(l.price), per: l.per } : {}),
    })),
  };
}

const wKey = (w: { code: string; lineNo?: number }) => `${w.code}:${w.lineNo ?? ''}`;

/** The same computation as the server, on the phone: preview + checks without a round trip. */
export function localReceipt(): { result: ReceiptResult | null; error: string | null; warnings: W[] } {
  const r = ST.receipt;
  const c = ST.catalog;
  const body = receiptBody();
  if (!c || !body.lines.length) return { result: null, error: null, warnings: [] };
  const items = new Map<string, ReceiptItemInfo>(c.items.map((i) => [i.id, {
    // correcting: the last price of the corrected receipt's items is that receipt's (maybe mistyped) price — the server ignores it too
    id: i.id, name: i.name, kind: i.kind, packSize: i.unit.pack?.size ?? null, trackStock: i.trackStock, lastCostMu: r.fixItems.includes(i.id) ? null : i.lastCostMu, stdCostMu: i.stdCostMu,
  }]));
  const usd = body.currency === 'USD';
  const minor = (v: number) => (usd ? Math.round(v * 100) : Math.round(v));
  const fxX100 = usd && body.fxRate && body.fxRate > 0 ? Math.round(body.fxRate * 100) : null;
  if (usd && !fxX100) return { result: null, error: 'Укажите курс доллара', warnings: [] };
  if (body.priceMode === 'total' && !(num(r.total) > 0)) return { result: null, error: 'Укажите сумму поставки', warnings: [] };
  const bad = body.lines.find((l) => typeof l.price === 'number' && (!Number.isFinite(l.price) || l.price < 0));
  if (bad) return { result: null, error: 'Цена — число', warnings: [] };
  try {
    const result = computeReceipt({
      currency: body.currency, fxRateX100: fxX100, priceMode: body.priceMode, total: body.priceMode === 'total' ? minor(body.total!) : null,
      extraCostUzs: body.extraCost ?? 0, lastFxRateX100: r.form?.lastFxRate ? Math.round(r.form.lastFxRate * 100) : null,
      lines: body.lines.map((l) => ({ itemId: l.itemId, qty: l.qty, unit: l.unit ?? 'base', price: l.price === undefined || l.price === null ? null : minor(l.price), per: l.per })),
    }, items);
    const warnings: W[] = [...result.warnings];
    if (r.form && r.docDate && r.docDate < r.form.today) warnings.push({ code: 'backdate', level: 'warn', message: `Приход задним числом: ${r.docDate}` });
    for (const w of r.serverWarnings) if (!warnings.some((x) => wKey(x) === wKey(w))) warnings.push(w);
    return { result, error: null, warnings };
  } catch (e) {
    return { result: null, error: e instanceof ReceiptError ? e.message : (e as Error).message, warnings: [] };
  }
}

const muSum = (mu: number) => Math.round(mu / 1000);

const wBox = (w: W) => w.level === 'stop'
  ? `<div class="st-rw stop" data-w="${esc(wKey(w))}"><span>⛔ ${esc(w.message)}</span><label class="tog-line"><input type="checkbox" data-change="stRecAck" data-key="${esc(wKey(w))}" ${ST.receipt.ack[wKey(w)] ? 'checked' : ''}> Да, верно</label></div>`
  : `<div class="st-rw warn" data-w="${esc(wKey(w))}">⚠ ${esc(w.message)}</div>`;

/** Line N of the request = the k-th draft only counting filled drafts (empty ones are not sent). */
const lineNoOf = (k: number) => ST.receipt.lines.slice(0, k + 1).filter((x) => x.itemId && num(x.qty) > 0).length;

/** «→ 50 шт по 12 000 сум · было 9 800 ▲22%» + this line's warnings. */
function lineLive(k: number, lc: ReturnType<typeof localReceipt>): string {
  const r = ST.receipt;
  const l = r.lines[k];
  if (!l || !l.itemId || !(num(l.qty) > 0)) return '';
  const it = ST.catalog?.items.find((i) => i.id === l.itemId);
  const n = lineNoOf(k);
  const p = lc.result?.lines.find((x) => x.lineNo === n);
  const ws = lc.warnings.filter((w) => w.lineNo === n);
  const fxNow = r.currency === 'USD' ? num(r.fx) : 0;
  const lastMu = it && !r.fixItems.includes(it.id) ? it.lastCostMu : null;
  let prev = '';
  if (p) {
    const diff = lastMu ? (p.unitCostMu - lastMu) / lastMu : null;
    const perCur = r.currency === 'USD' && fxNow > 0 ? ` (${(p.unitCostMu / 1000 / fxNow).toFixed(2).replace('.', ',')} $)` : '';
    prev = `→ <b>${fmt(p.qtyBase)} ${esc(it?.unit.base === 'cm' ? 'см' : 'шт')}</b> по <b>${fmt(muSum(p.unitCostMu))} сум</b>${perCur}${p.manual ? ' ✎' : ''}${lastMu ? ` · было ${fmt(muSum(lastMu))}${diff !== null && Math.abs(diff) >= 0.005 ? ` ${diff > 0 ? '▲' : '▼'}${Math.round(Math.abs(diff) * 100)}%` : ''}` : ''}`;
  }
  return `<div class="s st-rprev">${prev}</div>${ws.map(wBox).join('')}`;
}

/** Totals, document warnings, the hint and «Провести». */
function footLive(lc: ReturnType<typeof localReceipt>): string {
  const r = ST.receipt;
  const res = lc.result;
  const fxNow = r.currency === 'USD' ? num(r.fx) : 0;
  const goodsUzs = res ? muSum(Number(res.goodsMu)) : 0;
  const extraUzs = res ? muSum(Number(res.extraMu)) : 0;
  const unacked = lc.warnings.filter((w) => w.level === 'stop' && !r.ack[wKey(w)]).length;
  const ready = !!res && !lc.error && unacked === 0 && !ST.busy;
  return `<div class="calc st-rcalc">${res
      ? `<span>Товар: <b>${r.currency === 'USD' && fxNow > 0 ? `${(goodsUzs / fxNow).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} $ ≈ ` : ''}${money(goodsUzs)}</b></span>${extraUzs ? `<span>Накладные: ${money(extraUzs)}</span>` : ''}<span>Итого: <b>${money(goodsUzs + extraUzs)}</b> · ${fmt(res.lines.reduce((a, l) => a + l.qtyBase, 0))} ед.</span>`
      : `<span>${esc(lc.error ?? 'Добавьте строку: позиция, количество, цена')}</span>`}</div>
    ${lc.warnings.filter((w) => w.lineNo === undefined).map(wBox).join('')}
    ${unacked ? `<p class="bad st-rhint">Проверьте отмеченное красным и подтвердите «Да, верно» (${unacked})</p>` : ''}
    <button class="b acc full big" data-act="stRecPost" ${ready ? '' : 'disabled'}>${ST.busy ? 'Проводим…' : r.fixId ? 'Провести исправление' : 'Провести'}</button>`;
}

/** While typing: refresh only the previews and the footer — re-rendering would close the phone keyboard. */
function refreshLive() {
  const lc = localReceipt();
  ST.receipt.lines.forEach((_, k) => { const el = document.querySelector(`[data-live="${k}"]`); if (el) el.innerHTML = lineLive(k, lc); });
  const foot = document.getElementById('stRecLive');
  if (foot) foot.innerHTML = footLive(lc);
}

export function receiptView(): string {
  const r = ST.receipt;
  const c = ST.catalog;
  const title = r.fixId ? `Исправление прихода №${r.fixNumber}` : `Приход №${r.form?.nextNumber ?? ''}`;
  if (!c || !r.form) return `<button class="back" data-act="stRecBack">‹ Назад</button><h2 class="h disp">Приход</h2>${ST.error ? `<div class="note-box warn">${esc(ST.error)}</div>` : '<p class="mut">Загрузка…</p>'}`;
  const items = c.items.filter((i) => i.active && i.trackStock);
  const cur = r.currency === 'USD' ? '$' : 'сум';
  const lc = localReceipt();
  const line = (l: ReceiptLineDraft, k: number) => {
    const it = items.find((i) => i.id === l.itemId);
    const live = lineLive(k, lc);
    return `<div class="st-rline" data-line="${k}">
      <select data-change="stRecItem" data-k="${k}" aria-label="Позиция строки ${k + 1}"><option value="">— позиция —</option>${items.map((i) => `<option value="${esc(i.id)}" ${i.id === l.itemId ? 'selected' : ''}>${esc(i.emoji ?? '')} ${esc(i.name)}</option>`).join('')}</select>
      <div class="st-rgrid">
        <input data-input="stRecQty" data-k="${k}" inputmode="numeric" placeholder="кол-во" value="${esc(l.qty)}" aria-label="Количество">
        <select data-change="stRecUnit" data-k="${k}" aria-label="Единица">${it?.unit.pack ? `<option value="pack" ${l.unit === 'pack' ? 'selected' : ''}>${esc(it.unit.pack.name)} (${it.unit.pack.size})</option>` : ''}<option value="base" ${l.unit === 'base' ? 'selected' : ''}>${esc(it?.unit.base === 'cm' ? 'см' : it?.unit.display ?? 'шт')}</option></select>
        <input data-input="stRecPrice" data-k="${k}" inputmode="decimal" placeholder="${r.mode === 'total' ? '✎ авто' : 'цена, ' + cur}" value="${esc(l.price)}" aria-label="Цена">
        <select data-change="stRecPer" data-k="${k}" aria-label="Цена за">${(['unit', 'pack', 'line'] as const).filter((x) => x !== 'pack' || it?.unit.pack).map((x) => `<option value="${x}" ${l.per === x ? 'selected' : ''}>${{ unit: 'за ед.', pack: 'за пачку', line: 'за строку' }[x]}</option>`).join('')}</select>
      </div>
      <div data-live="${k}">${live}</div>
      ${r.lines.length > 1 ? `<button class="link bad" data-act="stRecDel" data-k="${k}">Убрать строку</button>` : ''}
    </div>`;
  };
  const mine = !r.fixId && r.mine.length ? `<div class="sub">Можно исправить</div><div class="ops">${r.mine.map((x) => `<div class="op"><div><b>№${x.number}</b> · ${dayTxt(x.docDate)} · ${x.lines} строк<div class="s">${esc(x.actor)}${x.supplier ? ` · ${esc(x.supplier)}` : ''}</div></div><div class="op-r"><span class="amt">${fmt(x.totalUzs)}</span><button class="link" data-act="stRecFix" data-id="${esc(x.id)}">Исправить</button></div></div>`).join('')}</div>
    <p class="mut" style="margin:4px 0 0">Исправить можно, пока из прихода ничего не взяли.</p>` : '';
  return `<button class="back" data-act="stRecBack">‹ Назад</button><h2 class="h disp">${esc(title)}</h2>
    ${mine}
    ${r.fixId ? `<div class="note-box">Приход №${r.fixNumber} отменится, а этот проведётся вместо него — одним действием.</div>` : ''}
    ${r.form.canBackdate ? `<label class="fl" for="stRecDate">Дата (задним числом до ${r.form.backdateDays} дн.)</label><input id="stRecDate" type="date" data-input="stRecDate" value="${esc(r.docDate)}" max="${esc(r.form.today)}">` : ''}
    ${r.form.suppliers.length ? `<label class="fl" for="stRecSup">Поставщик</label><select id="stRecSup" data-change="stRecSup"><option value="">— не указан —</option>${r.form.suppliers.map((s) => `<option value="${esc(s.id)}" ${s.id === r.supplierId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>` : ''}
    <div class="fl">Валюта прихода</div>
    <div class="seg2" role="group" aria-label="Валюта"><button data-act="stRecCur" data-v="UZS" aria-pressed="${r.currency === 'UZS'}">сум</button><button data-act="stRecCur" data-v="USD" aria-pressed="${r.currency === 'USD'}">доллар</button></div>
    ${r.currency === 'USD' ? `<label class="fl" for="stRecFx">Курс, сум за 1 $${r.form.lastFxRate ? ` (в прошлый раз ${fmt(r.form.lastFxRate)})` : ''}</label><input id="stRecFx" data-input="stRecFx" inputmode="decimal" value="${esc(r.fx)}">` : ''}
    <div class="fl">Цены</div>
    <div class="seg2" role="group" aria-label="Цены"><button data-act="stRecMode" data-v="lines" aria-pressed="${r.mode === 'lines'}">по строкам</button><button data-act="stRecMode" data-v="total" aria-pressed="${r.mode === 'total'}">одной суммой</button></div>
    ${r.mode === 'total' ? '<p class="mut" style="margin:0 0 8px">Сумма разложится по строкам по прошлым ценам сортов. ✎ — задать цену строки вручную, остаток перераспределится.</p>' : ''}
    <div class="st-rlines">${r.lines.map(line).join('')}</div>
    <button class="b full" data-act="stRecAdd" style="margin:6px 0 10px">+ строка</button>
    ${r.mode === 'total' ? `<label class="fl" for="stRecTotal">Сумма поставки, ${cur}</label><input id="stRecTotal" data-input="stRecTotal" inputmode="decimal" value="${esc(r.total)}">` : ''}
    <label class="fl" for="stRecExtra">Доставка / таможня, сум</label><input id="stRecExtra" data-input="stRecExtra" inputmode="numeric" placeholder="0" value="${esc(r.extra)}">
    <div id="stRecLive" class="st-rfoot">${footLive(lc)}</div>`;
}

const k = (el: HTMLElement) => Number(el.dataset.k);
/** Any edit: new idempotency key; the server's extra warnings no longer apply. Live preview re-renders. */
function edited(full = true) {
  const r = ST.receipt;
  r.preview = null; r.idem = newIdempotencyKey(); r.serverWarnings = [];
  if (full) render(); else refreshLive();
}
changes.stRecItem = (el) => {
  const l = ST.receipt.lines[k(el)];
  if (!l) return;
  l.itemId = el.value;
  const it = ST.catalog?.items.find((i) => i.id === el.value);
  // packs by default only for an empty line: a quantity typed before choosing the sort is pieces,
  // it must not silently become packs (100 → 2 500 roses, audit UI-6)
  // and a unit already chosen is kept when the new sort also comes in packs (audit REV-9: 4 packs → 4 stems)
  if (it?.unit.pack) { if (!l.qty.trim()) { l.unit = 'pack'; l.per = 'pack'; } }
  else { l.unit = 'base'; if (l.per === 'pack') l.per = 'unit'; }
  edited();
};
changes.stRecUnit = (el) => { const l = ST.receipt.lines[k(el)]; if (l) { l.unit = el.value as 'base' | 'pack'; edited(); } };
changes.stRecPer = (el) => { const l = ST.receipt.lines[k(el)]; if (l) { l.per = el.value as 'unit' | 'pack' | 'line'; edited(); } };
changes.stRecSup = (el) => { ST.receipt.supplierId = el.value; edited(); };
changes.stRecAck = (el) => { ST.receipt.ack[el.dataset.key!] = (el as HTMLInputElement).checked; refreshLive(); };
inputs.stRecQty = (el) => { const l = ST.receipt.lines[k(el)]; if (l) { l.qty = el.value; edited(false); } };
inputs.stRecPrice = (el) => { const l = ST.receipt.lines[k(el)]; if (l) { l.price = el.value; edited(false); } };
inputs.stRecFx = (el) => { ST.receipt.fx = el.value; edited(false); };
inputs.stRecTotal = (el) => { ST.receipt.total = el.value; edited(false); };
inputs.stRecExtra = (el) => { ST.receipt.extra = el.value; edited(false); };
inputs.stRecDate = (el) => { ST.receipt.docDate = el.value; edited(); };
actions.stRecCur = (el) => { ST.receipt.currency = el.dataset.v as 'UZS' | 'USD'; edited(); };
actions.stRecMode = (el) => { ST.receipt.mode = el.dataset.v as 'lines' | 'total'; edited(); };
actions.stRecAdd = () => { ST.receipt.lines.push(blank()); edited(); };
actions.stRecDel = (el) => { ST.receipt.lines.splice(k(el), 1); edited(); };
actions.stRecFix = (el) => { void openReceiptFix(el.dataset.id!); };
actions.stRecBack = () => {
  ST.receipt.fixId = null;
  ST.screen = S.me?.role === 'owner' ? 'home' : 'fresh';
  if (S.me?.role === 'owner') void openStockHome();
  else void openFresh();
};
/** Kept for old links: the preview is live now, «Проверить» only re-renders. */
actions.stRecCheck = () => render();
actions.stRecPost = async () => {
  const r = ST.receipt;
  const lc = localReceipt();
  if (ST.busy || !lc.result) return;
  const stops = lc.warnings.filter((w) => w.level === 'stop');
  if (stops.some((w) => !r.ack[wKey(w)])) return;
  ST.busy = true; render();
  try {
    const body = { ...receiptBody(), confirm: true, confirmStop: stops.length > 0 };
    const res = r.fixId ? await sapi.correctReceipt(r.fixId, body) : await sapi.receipt(body);
    tg.haptic('success');
    toast(`${r.fixId ? `Приход №${r.fixNumber} исправлен → №${res.number}` : `Приход №${res.number} проведён`}: ${money(res.preview.totalUzs)}${res.settledDeficit ? ` · закрыт минус ${fmt(res.settledDeficit)} шт` : ''}`, 'ok');
    await loadCatalog(true);
    ST.busy = false;
    actions.stRecBack!(document.body, new Event('click'));
  } catch (e) {
    const err = e as StockErr;
    tg.haptic('error');
    // the server saw something the phone did not (a newer last price): show it next to the line
    const ws = (err.details as { warnings?: Array<{ code: ReceiptWarningCode; level?: 'warn' | 'stop'; lineNo?: number; message: string }> } | undefined)?.warnings;
    if (err.code === 'confirm_required' && ws) {
      r.serverWarnings = ws.map((w) => ({ ...w, level: w.level ?? warningLevel(w.code) })) as ReceiptWarning[];
      toast('Проверьте отмеченное и подтвердите', 'error');
    } else toast(err.message, 'error');
  } finally { ST.busy = false; render(); }
};
