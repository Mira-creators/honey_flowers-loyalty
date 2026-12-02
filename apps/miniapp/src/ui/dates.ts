/**
 * UI-23: one date format for the whole app (client, till, owner, console). Shop time is Tashkent (UTC+5, no DST).
 *   day      «27 ноя» / «27-noyabr»; the year is added when it is not the current one: «27 ноя 2025»
 *   dateTime «27 ноя, 17:10»
 * Accepts 'YYYY-MM-DD' (calendar day, taken as is) or an ISO instant (converted to Tashkent).
 */
const TZ_MS = 5 * 3_600_000;
const MONTHS = {
  ru: ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'],
  uz: ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'],
} as const;
export type DateLang = keyof typeof MONTHS;

/** 'YYYY-MM-DD HH:MM' in Tashkent for an ISO instant; a plain day stays as is. */
function parts(v: string): { y: number; m: number; d: number; hm: string | null } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { const [y, m, d] = v.split('-').map(Number) as [number, number, number]; return { y, m, d, hm: null }; }
  const s = new Date(Date.parse(v) + TZ_MS).toISOString();
  return { y: +s.slice(0, 4), m: +s.slice(5, 7), d: +s.slice(8, 10), hm: s.slice(11, 16) };
}
const thisYear = (now: number) => new Date(now + TZ_MS).getUTCFullYear();

export function fmtDay(v: string | null | undefined, lang: DateLang = 'ru', o: { year?: boolean; now?: number } = {}): string {
  if (!v) return '—';
  const p = parts(v), mon = MONTHS[lang][p.m - 1];
  const y = o.year || p.y !== thisYear(o.now ?? Date.now()) ? ` ${p.y}` : '';
  return lang === 'uz' ? `${p.d}-${mon}${y}` : `${p.d} ${mon}${y}`;
}
export function fmtDateTime(iso: string | null | undefined, lang: DateLang = 'ru', o: { now?: number } = {}): string {
  if (!iso) return '—';
  return `${fmtDay(iso, lang, o)}, ${parts(iso).hm ?? ''}`.replace(/, $/, '');
}
