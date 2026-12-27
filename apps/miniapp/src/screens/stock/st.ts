/** «Склад» screens: state and shared helpers (catalog cache with ETag, phone-side FIFO cost). */
import type {
  BouquetDTO, FreshnessDTO, ReceiptFormDTO, ReceiptListItemDTO, ReceiptPreviewDTO, StockCatalogDTO, StockItemDTO, StockOverviewDTO, StockSalePreviewDTO,
  StockRecentSaleDTO, StockSaleResultDTO, StockStatusDTO, StockTemplateDTO, ClientSummaryDTO, StockShortDetails,
} from '@honey/contracts';
import { bouquetCost, pickLots, shareLevel, shares, shortageOf, suggestPrice, type CostLine, type UndoEntry } from '@honey/stock';
import { newIdempotencyKey } from '../../api';
import { app } from '../../state';
import { esc, fmt } from '../../ui/dom';
import { sapi } from './sapi';

export type StockScreen = 'home' | 'bouquet' | 'fresh' | 'showcase' | 'receipt' | 'sell' | 'catalog' | 'suppliers' | 'templates';
/** Florist tabs. 'desk' = the existing cash desk. */
export type FloristTab = 'desk' | 'bouquet' | 'fresh' | 'showcase';

export interface ReceiptLineDraft { itemId: string; qty: string; unit: 'base' | 'pack'; price: string; per: 'unit' | 'pack' | 'line' }

export const ST = {
  status: null as StockStatusDTO | null,
  probed: false,
  /** Florist / manager: current tab; owner: the «Склад» tab shows `screen`. */
  ftab: 'desk' as FloristTab,
  screen: 'home' as StockScreen,
  catalog: null as StockCatalogDTO | null,
  catalogEtag: null as string | null,
  templates: [] as StockTemplateDTO[],
  error: null as string | null,
  busy: false,
  builder: {
    qty: {} as Record<string, number>,
    planned: {} as Record<string, number> | null,
    templateId: null as string | null,
    kind: 'order' as 'order' | 'showcase',
    price: '' as string,
    priceEdited: false,
    group: '' as string,
    q: '' as string,
    idem: '',
    short: null as StockShortDetails | null,
    /** A1: undo history of this bouquet (state before each action). */
    undo: [] as UndoEntry[],
    /** UI-7: the bottom panel is compact; details (margin, shares, template) on demand. */
    more: false,
  },
  sell: {
    bouquets: [] as BouquetDTO[],
    price: '' as string,
    client: null as ClientSummaryDTO | null,
    query: '',
    matches: [] as Array<{ id: string; name: string; phoneMasked: string }>,
    redeem: false,
    giftId: null as string | null,
    channel: 'store' as 'store' | 'delivery',
    delivery: '30000',
    payment: 'cash' as 'cash' | 'card' | 'transfer' | 'mixed',
    preview: null as StockSalePreviewDTO | null,
    previewError: null as string | null,
    idem: '',
    result: null as StockSaleResultDTO | null,
  },
  showcase: null as BouquetDTO[] | null,
  recentSales: [] as StockRecentSaleDTO[],
  fresh: null as FreshnessDTO | null,
  overview: null as StockOverviewDTO | null,
  receipt: {
    form: null as ReceiptFormDTO | null,
    currency: 'UZS' as 'UZS' | 'USD',
    fx: '',
    mode: 'lines' as 'lines' | 'total',
    total: '',
    extra: '',
    supplierId: '',
    docDate: '',
    lines: [] as ReceiptLineDraft[],
    preview: null as ReceiptPreviewDTO | null,
    idem: '',
    /** A3: correcting a posted receipt (storno + new one on the server). */
    fixId: null as string | null,
    fixNumber: null as number | null,
    fixItems: [] as string[],
    /** A3: stop-level warnings the person confirmed («да, верно»), by `code:lineNo`. */
    ack: {} as Record<string, boolean>,
    /** A3: warnings the server added on posting (its last price may be newer than the cached catalog). */
    serverWarnings: [] as Array<{ code: string; level: 'warn' | 'stop'; lineNo?: number; message: string }>,
    /** A3: receipts this person may still correct (today's own, or any untouched for the owner). */
    mine: [] as ReceiptListItemDTO[],
  },
};

export const stockOn = () => !!ST.status;
export const money = (n: number) => `${fmt(n)} сум`;
export const itemById = (id: string): StockItemDTO | undefined => ST.catalog?.items.find((i) => i.id === id);
export const tile = (it: Pick<StockItemDTO, 'emoji' | 'color'>) => `<span class="st-emo" style="background:${esc(it.color ?? 'var(--c-surface2)')}">${esc(it.emoji ?? '🌼')}</span>`;
/** UI-28: the unit word agrees with the number («1 ветка», «3 ветки», «20 веток»); шт/м/см stay as they are. */
const UNIT_FORMS: Record<string, [string, string, string]> = { ветка: ['ветка', 'ветки', 'веток'], штука: ['штука', 'штуки', 'штук'] };
export function unitWord(display: string, q: number): string {
  const f = UNIT_FORMS[display];
  if (!f) return display;
  const n = Math.abs(Math.trunc(q)) % 100, d = n % 10;
  if (!Number.isInteger(q)) return f[1];
  return n > 10 && n < 20 ? f[2] : d === 1 ? f[0] : d >= 2 && d <= 4 ? f[1] : f[2];
}
export const qtyText = (it: StockItemDTO, q: number) => (it.unit.factor > 1
  ? `${(q / it.unit.factor).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ${it.unit.display}`
  : `${fmt(q)} ${unitWord(it.unit.display, q)}`);

/** Catalog with ETag: a 304 keeps the cached one (≈ 4 rows read on the server). */
export async function loadCatalog(force = false): Promise<void> {
  const r = await sapi.catalog(force ? null : ST.catalogEtag);
  if (r.status !== 304 && r.data) { ST.catalog = r.data; ST.catalogEtag = r.etag; }
}

export function resetBuilder() {
  Object.assign(ST.builder, { qty: {}, planned: null, templateId: null, kind: 'order', price: '', priceEdited: false, short: null, undo: [], idem: newIdempotencyKey() });
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* storage off */ }
}

/**
 * UI-25: the bouquet being assembled survives closing the app (this phone only, 24 h). The idempotency key
 * goes with it: if «Собран» was sent just before the app closed, the repeat answers with the same bouquet.
 */
const DRAFT_KEY = 'honey.stock.draft';
const DRAFT_TTL_MS = 24 * 3_600_000;
interface Draft { v: 1; at: number; qty: Record<string, number>; planned: Record<string, number> | null; templateId: string | null; kind: 'order' | 'showcase'; price: string; priceEdited: boolean; idem: string }
export function saveDraft() {
  const b = ST.builder;
  if (!b.idem) return; // not opened yet in this session: do not wipe a saved draft before it is restored
  try {
    if (!Object.values(b.qty).some((x) => x > 0)) { localStorage.removeItem(DRAFT_KEY); return; }
    const d: Draft = { v: 1, at: Date.now(), qty: b.qty, planned: b.planned, templateId: b.templateId, kind: b.kind, price: b.price, priceEdited: b.priceEdited, idem: b.idem };
    localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch { /* storage off or full */ }
}
export function loadDraft(): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null') as Draft | null;
    if (!d || d.v !== 1 || Date.now() - d.at > DRAFT_TTL_MS || typeof d.qty !== 'object') return null;
    return d;
  } catch { return null; }
}
export function resetSell(bouquets: BouquetDTO[]) {
  Object.assign(ST.sell, {
    bouquets, price: String(bouquets.reduce((a, b) => a + b.priceCurrent, 0)), client: null, query: '', matches: [], redeem: false, giftId: null, channel: 'store',
    delivery: '30000', payment: 'cash', preview: null, previewError: null, idem: newIdempotencyKey(), result: null,
  });
}

/** Live cost of the builder composition from the catalog ladder (the server recomputes on «Собран»). */
export function builderCost() {
  const c = ST.catalog;
  const lines: Array<CostLine & { itemId: string; qty: number; short: boolean }> = [];
  if (!c) return null;
  for (const [itemId, qty] of Object.entries(ST.builder.qty)) {
    if (!qty) continue;
    const it = c.items.find((i) => i.id === itemId);
    if (!it) continue;
    let value = 0n;
    let short = false;
    if (!it.trackStock) value = BigInt(qty) * BigInt(it.stdCostMu ?? 0);
    else {
      const lots = it.ladder.map((l) => ({ id: l.lotId, itemId, qty: l.qty, unitCostMu: l.unitCostMu, priority: 0, expiresOn: null, receivedAt: '' }));
      // ladder is already in picking order; keep that order (priority = position)
      lots.forEach((l, k) => (l.priority = lots.length - k));
      const { picks, short: s } = pickLots(lots, [{ itemId, qty }], { policy: 'allow', confirmedShort: true, deficitCostMu: () => it.lastCostMu ?? it.stdCostMu ?? 0 });
      value = picks.reduce((a, p) => a + p.valueMu, 0n);
      short = s.length > 0 || qty > it.qty;
    }
    lines.push({ itemId, qty, kind: it.kind, valueMu: value, markupX100: it.markupX100, short });
  }
  const cost = bouquetCost(lines);
  const suggested = suggestPrice(lines, c.config.pricing);
  const price = ST.builder.priceEdited && +ST.builder.price > 0 ? +ST.builder.price : suggested;
  const sh = shares(cost, price);
  const t = c.config.pricing.targets;
  return {
    lines, cost, suggested, price, ...sh,
    costLevel: shareLevel(sh.costShare, t.costShare, t.amberBandPp), flowersLevel: shareLevel(sh.flowersShare, t.flowersShare, t.amberBandPp),
    anyShort: lines.some((l) => l.short),
    shortage: shortageOf(ST.builder.qty, c.items, c.config.negativePolicy),
  };
}

export const render = () => app.render();

/** Florist's last stock tab on this phone: the app opens where she left off (one tap less). */
const TAB_KEY = 'honey.stock.ftab';
export function savedFloristTab(): FloristTab {
  try { const t = localStorage.getItem(TAB_KEY); if (t === 'desk' || t === 'bouquet' || t === 'fresh' || t === 'showcase') return t; } catch { /* storage off */ }
  return 'desk';
}
export function saveFloristTab(t: FloristTab) { try { localStorage.setItem(TAB_KEY, t); } catch { /* storage off */ } }
export const pctTxt = (x: number) => `${(x * 100).toFixed(1).replace('.', ',')}%`;
export const dayTxt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
