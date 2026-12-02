/** Client screens: onboarding, honeycomb home, QR card, gifts, profile. */
import type { ClientSummaryDTO, LevelInfo, HistoryItemDTO, GiftDTO } from '@honey/contracts';
import { S, actions, app } from '../state';
import { T, type Texts } from '../config/texts';
import { THEMES } from '../config/themes';
import { api, ApiErr } from '../api';
import { tg } from '../tg';
import { esc, fmt, toast, modal, confetti, sleep } from '../ui/dom';
import { IC } from '../ui/icons';
import { combSVG, fly, beeAt, dropToBalance, countUp, giftSvg } from '../ui/comb';
import { qrSvg } from '../ui/qr';
import { mascotG, mascotSvg } from '../ui/mascot';
import { consentBlock, giveConsent, logoImg, legalIn } from './legal';
import { fmtDay } from '../ui/dates';
import { pageHead, emptyState, card, note, sheetHead, btn } from '../ui/kit';
import { sheet } from '../ui/dom';

const th = () => THEMES[S.themeId];
/** Chat that takes orders (from the shop's channel description). Change here if the shop changes it. */
const ORDER_CHAT = 'honey_uz';
const L = () => T(S.lang);
// UI-23: one date format everywhere (ui/dates.ts); instants are shown in Tashkent time.
const dstr = (iso: string) => fmtDay(iso, S.lang);
const dayStr = (ymd: string) => fmtDay(ymd, S.lang);
// Owner-edited names win; the uz table only translates the default level ids.
const lvName = (l: LevelInfo) => (S.lang === 'uz' && L().levels[l.id]) ? L().levels[l.id] : l.name;
const giftText = (type: string) => L().giftTypes[type] ?? { t: type, p: '' };
const giftTitle = (g: GiftDTO) => g.source === 'birthday' ? L().bdayGift(Number(/^disc(\d+)$/.exec(g.type)?.[1] ?? 10)) : giftText(g.type).t;
const giftCells = (c: ClientSummaryDTO) => Object.keys(c.card.gifts).map(Number).sort((a, b) => a - b);

/* ---------------- views ---------------- */
export function clientView(): string {
  const me = S.me!;
  if (!me.registered || !me.client) return onboarding();
  const c = me.client;
  const body = S.screen === 'card' ? cardView(c) : S.screen === 'gifts' ? giftsView(c) : S.screen === 'profile' ? profileView(c) : homeView(c);
  return `<main class="scr" id="scr">${body}</main>${tabs(c)}`;
}

function tabs(c: ClientSummaryDTO) {
  const t = L().tabs, avail = c.gifts.filter(g => g.status === 'available').length;
  return `<nav class="tabs" aria-label="Разделы">${(['home', 'card', 'gifts', 'profile'] as const).map(k =>
    `<button data-act="tab" data-tab="${k}" ${S.screen === k ? 'aria-current="page"' : ''}>${IC[k]}${t[k]}${k === 'gifts' && avail ? `<span class="dot">${avail}</span>` : ''}</button>`).join('')}</nav>`;
}

/** Л3: always visible — until when the level is kept and when the мёд burns (separate timers). */
function timersBlock(c: ClientSummaryDTO): string {
  const t = L(), r = S.me!.rules;
  const level = c.levelKeptUntil ? t.levelKept(dayStr(c.levelKeptUntil)) : r.levelResetDays ? t.levelKeepRule(r.levelResetDays) : '';
  const honey = c.expiresOn && c.balance > 0 ? t.honeyBurns(dayStr(c.expiresOn)) /* one date on the card: the last valid day (audit UI-14) */ : t.honeyRule(r.expiryDays);
  return `<div class="timers">${level ? `<div>${level}</div>` : ''}<div>${honey}</div></div>`;
}

/** Л6: an optional «укажите день рождения» card after registration (once per session). */
function birthdayCard(c: ClientSummaryDTO): string {
  const r = S.me!.rules, t = L();
  if (c.birthday || !r.birthdayPct || S.bdayDismissed) return '';
  return `<div class="bday-card"><div class="t">🎂 ${t.bdayTitle}</div><p>${t.bdayAsk(r.birthdayPct, r.birthdayDaysBefore)}</p>
    <div class="bday-row"><input type="date" id="bdayInput" max="${new Date().toISOString().slice(0, 10)}" min="1920-01-01" aria-label="${t.bdayTitle}"><button class="b acc" data-act="saveBirthday">${t.bdaySave}</button></div>
    <button class="link" data-act="skipBirthday">${t.bdaySkip}</button></div>`;
}

export function homeView(c: ClientSummaryDTO, shown?: { filled?: number; justFilled?: number; balance?: number }) {
  const t = L(), lv = c.level, nx = c.next;
  const filled = shown?.filled ?? c.card.filled, bal = shown?.balance ?? c.balance;
  // count levels: the bar shows purchase days in the window out of the next threshold
  const pct = nx ? Math.max(3, Math.min(100, c.levelBy === 'count' ? c.spent / Math.max(1, nx.from) * 100 : (c.spent - lv.from) / Math.max(1, nx.from - lv.from) * 100)) : 100;
  const leftTxt = nx ? (c.levelBy === 'count' ? t.leftCount(nx.left) : t.left(fmt(nx.left))) : t.topNote;
  const avail = c.gifts.filter(g => g.status === 'available').length;
  const nextGift = giftCells(c).find(n => n > filled); // UI-39: purchases left to the next gift cell
  return `
    <div class="top-row">${logoImg('logo-sm')}<h2 class="disp">${esc(t.hello(c.name))}</h2><span class="lvl"><i><svg viewBox="-24 -24 48 40" width="16" aria-hidden="true">${mascotG('sitting', 0.55)}</svg></i>${esc(lvName(lv))} · ${lv.pct}%</span></div>
    <div class="comb-card"><div class="comb-meta"><span>${t.cardMeta(c.card.cycle, filled, c.card.cells)}</span><span>${t.toGift(nextGift ? nextGift - filled : 0)}</span></div>${combSVG(th(), c.card, filled, shown?.justFilled)}</div>
    <div class="bal" id="bal"><span class="l">${t.balLbl}</span><span class="n" id="balN">${fmt(bal)}<small>${t.unit}</small></span><span class="e">${c.expiresOn && c.balance > 0 ? t.until(dayStr(c.expiresOn)) : ''}</span></div>
    <div class="prog"><div class="r"><span>${nx ? esc(t.toLevel(lvName(nx), nx.pct)) : t.top}</span><b>${leftTxt}</b></div><div class="track"><i style="width:${pct}%"></i></div>${c.levelBy === 'count' && S.me!.rules.levelWindowDays ? `<div class="mut tiny">${t.countNote(S.me!.rules.levelWindowDays)}</div>` : ''}</div>
    ${timersBlock(c)}
    ${birthdayCard(c)}
    <div class="grid2">
      <button class="b" data-act="tab" data-tab="card">${IC.card}${t.myCard}</button>
      <button class="b" data-act="tab" data-tab="gifts">${IC.gifts}${t.gifts}${avail ? `<span class="cnt">${avail}</span>` : ''}</button>
      <button class="b pri full" data-act="order">${t.order}</button>
      ${btn(t.how, { act: 'howSheet', variant: 'ghost', full: true })}
    </div>`;
}

function cardView(c: ClientSummaryDTO) {
  const t = L();
  return `${pageHead(t.cardTitle, { sub: t.cardSub })}
    ${card(`<div class="qr">${qrSvg(c.code)}</div><div class="code">${esc(c.code)}</div>`, { tone: 'raised' })}
    <p class="mut center">${t.cardHint}</p>`;
}

function giftsView(c: ClientSummaryDTO) {
  const t = L();
  const rows = c.gifts.map((g: GiftDTO) => `<div class="it ${g.status !== 'available' ? 'dim' : ''}"><div class="ic">${g.source === 'birthday' ? '🎂' : giftSvg}</div><div><div class="t">${esc(giftTitle(g))}</div><div class="s">${g.status === 'available' ? (g.validUntil ? t.giftUntil(dayStr(g.validUntil)) + ' · ' : '') + t.giftAvail : g.status === 'used' ? t.giftUsed(g.usedAt ? dstr(g.usedAt) : '') : g.source === 'birthday' ? '—' : t.giftRevoked}${g.reason ? ' · ' + esc(g.reason) : ''}</div></div><span class="mut">${g.status === 'available' ? '🎁' : g.status === 'used' ? '✓' : '—'}</span></div>`).join('');
  const locked = giftCells(c).filter(n => n > c.card.filled).map(n => `<div class="it lock"><div class="ic">?</div><div><div class="t">${t.surprise}</div><div class="s">${t.surpriseHint} · ${t.cellN(n)}</div></div><span></span></div>`).join('');
  // B2: an empty state with the bee instead of a bare line; the locked surprises stay below it.
  return `${pageHead(t.gifts, { sub: t.giftsSub })}
    ${rows ? `<div class="list">${rows}</div>` : emptyState({ title: t.giftsEmptyT, text: t.noGifts, compact: true })}
    ${locked ? `<div class="list" style="margin-top:var(--sp-3)">${locked}</div>` : ''}`;
}

/** One history line. `t` = text table (the owner's client card passes Russian). */
export function histRow(h: HistoryItemDTO, t: Texts = L()) {
  const lang = t === T('uz') ? 'uz' : 'ru';
  const dstr = (iso: string) => fmtDay(iso, lang);
  let title: string, sub: string;
  if (h.kind === 'purchase') {
    title = t.hPurchase(fmt(h.purchaseAmount ?? 0));
    sub = t.hPurchaseSub(h.pct ?? 0, h.cell, h.redeemed ? fmt(h.redeemed) : '') + (h.status === 'reversed' ? ` · ${t.hReversed}` : '');
  } else { title = t.kinds[h.kind] ?? h.kind; sub = h.reason ? esc(h.reason) : ''; }
  const p = h.points;
  return `<div class="it ${h.status === 'reversed' ? 'dim' : ''}"><div class="ic sm">${fmtDay(h.at, 'ru').split(/[ -]/)[0]}</div><div><div class="t">${title}</div><div class="s">${dstr(h.at)}${sub ? ' · ' + sub : ''}</div></div><span class="amt ${p >= 0 ? 'p' : 'm'}">${p === 0 ? '0' : (p > 0 ? '+' : '−') + fmt(Math.abs(p))}</span></div>`;
}

function profileView(c: ClientSummaryDTO) {
  const t = L();
  return `<div class="prof"><div class="ava">${esc(c.name.slice(0, 1).toUpperCase())}</div><div><div class="disp" style="font-size:18px">${esc(c.name)}</div><div class="mut">${esc(c.phoneMasked)} · ${esc(lvName(c.level))}</div></div></div>
    <div class="sub">${t.bdayTitle}</div>${c.birthday ? `<p class="mut" style="margin:0">${t.bdayIs(dayStr(c.birthday))} · ${t.bdayOnce}</p>` : `<div class="bday-row"><input type="date" id="bdayInput" max="${new Date().toISOString().slice(0, 10)}" min="1920-01-01" aria-label="${t.bdayTitle}"><button class="b acc" data-act="saveBirthday">${t.bdaySave}</button></div><p class="mut tiny">${t.bdayOnce}</p>`}
    <div class="legal-links"><button class="link" data-act="openLegal" data-page="rules">📄 ${t.rulesLink}</button><button class="link" data-act="openLegal" data-page="consent">🔒 ${t.consentLink}</button></div>
    <div class="sub">${t.lang}</div><div class="langs"><button data-act="lang" data-l="ru" aria-pressed="${S.lang === 'ru'}">Русский</button><button data-act="lang" data-l="uz" aria-pressed="${S.lang === 'uz'}">O'zbekcha</button></div>
    <div class="sub">${t.history}</div>${c.history.length ? `<div class="list">${c.history.map(h => histRow(h)).join('')}</div>` : emptyState({ title: t.historyEmptyT, text: t.historyEmpty, compact: true })}
    ${btn(t.how, { act: 'howSheet', variant: 'soft', full: true })}`;
}

function onboarding() {
  const t = L(), me = S.me!;
  const browser = !tg.inTelegram;
  const ok = S.consentChecked;
  return `<main class="scr" id="scr"><div class="onb">
    ${logoImg()}
    <div class="onb-bee" aria-hidden="true">${mascotSvg('flying', 1.1, 'bee-idle')}</div>
    <h2 class="disp">${t.onbTitle}</h2><p>${t.onbText}</p>
    ${me.rules.welcomeBonus > 0 ? `<div class="gift-pill">${t.onbGift(fmt(me.rules.welcomeBonus))}</div>` : ''}
    ${consentBlock()}
    ${browser && me.testMode ? `
      <div class="form" style="width:100%">
        <label class="fl" for="regName">Имя</label><input id="regName" value="${esc(me.firstName || '')}" autocomplete="off">
        <label class="fl" for="regPhone">Телефон</label><input id="regPhone" inputmode="tel" value="+998 90 " autocomplete="off">
        <button class="b acc full" data-act="testRegister" style="margin-top:8px" ${ok ? '' : 'disabled'}>Зарегистрироваться (тест без Telegram)</button>
      </div>` : `
      <button class="b acc full" data-act="share" ${S.waitingContact || !ok ? 'disabled' : ''} style="margin-top:6px">${S.waitingContact ? t.waiting : t.share}</button>`}
    ${ok ? '' : `<p class="consent">${t.mustAccept}</p>`}</div></main>`;
}

/* ---------------- actions ---------------- */
actions.tab = el => { S.screen = el.dataset.tab as typeof S.screen; app.render(); { const scr = document.getElementById('scr'); if (scr) scr.scrollTop = 0; } tg.haptic('select'); };
actions.order = () => { tg.openTelegramLink(`https://t.me/${ORDER_CHAT}`); };
actions.lang = async el => {
  const l = el.dataset.l as 'ru' | 'uz'; if (l === S.lang) return;
  S.lang = l; app.render();
  try { await api.setLang({ lang: l }); } catch (e) { toast((e as ApiErr).message, 'error'); }
};
actions.share = async () => {
  if (!(await giveConsent())) return;
  S.waitingContact = true; app.render();
  const ok = await tg.requestContact();
  if (!ok) { S.waitingContact = false; app.render(); toast(L().shareFailed, 'error'); return; }
  // The contact goes to the bot; poll until the Worker has created the client (webhook may be slow: up to ~60 s).
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    await app.refresh();
    if (S.me?.registered) { S.waitingContact = false; app.render(); tg.haptic('success'); return; }
  }
  S.waitingContact = false; app.render(); toast(L().shareFailed, 'error');
};
actions.testRegister = async () => {
  const name = (document.getElementById('regName') as HTMLInputElement).value.trim();
  const phone = (document.getElementById('regPhone') as HTMLInputElement).value.trim();
  if (!name || phone.replace(/\D/g, '').length < 12) { toast('Введите имя и телефон в формате +998 XX XXX XX XX', 'error'); return; }
  if (!(await giveConsent())) return;
  try { await api.test.register(phone, name); await app.refresh(); } catch (e) { toast((e as ApiErr).message, 'error'); }
};
actions.saveBirthday = async () => {
  const v = (document.getElementById('bdayInput') as HTMLInputElement | null)?.value ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) { toast(L().bdayTitle + ': ДД.ММ.ГГГГ', 'error'); return; }
  try { S.me = await api.setBirthday(v); toast(L().bdaySaved, 'ok'); tg.haptic('success'); app.render(); }
  catch (e) { toast((e as ApiErr).message, 'error'); }
};
actions.skipBirthday = () => { S.bdayDismissed = true; app.render(); };
/** B2: «Как это работает» — the program's short rules from the shop's legal summary, in a sheet. */
actions.howSheet = async () => {
  if (!S.legal) { try { S.legal = await api.legal(); } catch { /* the sheet says «loading»; links still work */ } }
  const t = L(), l = S.legal;
  const body = l ? `<ul class="how">${legalIn(l, S.lang).summary.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : `<p class="mut">${t.loading}</p>`;
  const sh = sheet(`${sheetHead(t.how, { closeLabel: t.close })}${body}
    <div class="legal-links"><button class="link" data-act="openLegal" data-page="rules">📄 ${t.rulesLink}</button><button class="link" data-act="openLegal" data-page="consent">🔒 ${t.consentLink}</button></div>
    ${l?.draft ? note(t.draft, 'warn') : ''}`);
  sh.classList.add('tall');
};

/* ---------------- live updates: animate what changed since the last snapshot ---------------- */
export async function animateClientChange(prev: ClientSummaryDTO, next: ClientSummaryDTO) {
  const t = L(), root = document.getElementById('scr');
  const newGifts = next.gifts.filter(g => g.status === 'available' && !prev.gifts.some(p => p.id === g.id));
  const lvlUp = next.level.id !== prev.level.id && next.level.from > prev.level.from;
  const sameCycle = next.card.cycle === prev.card.cycle;
  const lastPurchase = next.history.find(h => h.kind === 'purchase' && !prev.history.some(p => p.id === h.id));
  // Bonus мёд granted by the owner (no purchase): honey drops into the balance + a toast.
  const grantHoney = lastPurchase ? undefined : next.history.find(h => h.kind === 'manual' && h.points > 0 && !prev.history.some(p => p.id === h.id));
  if (!root || S.screen !== 'home') {
    if (newGifts.length || lvlUp || lastPurchase) toast(lastPurchase ? t.plusPoints(fmt(lastPurchase.cashback ?? Math.max(0, lastPurchase.points))) : t.newGift, 'ok');
    else if (grantHoney) toast(t.grantHoney(fmt(grantHoney.points), grantHoney.reason ?? ''), 'ok');
    return;
  }
  S.animating = true;
  try {
    const startBal = prev.balance;
    if (sameCycle && next.card.filled > prev.card.filled) {
      root.innerHTML = homeView(next, { filled: prev.card.filled, balance: startBal });
      await fly(beeAt(prev.card.filled), beeAt(next.card.filled));
      root.innerHTML = homeView(next, { filled: next.card.filled, justFilled: next.card.filled, balance: startBal });
      tg.haptic('success');
      await sleep(650);
      await dropToBalance(next.card.filled);
      countUp(startBal, next.balance, t.unit, fmt);
    } else if (!sameCycle) {
      root.innerHTML = homeView(next, { balance: startBal });
      countUp(startBal, next.balance, t.unit, fmt);
      await modal(`<div class="k">${t.mCardK}</div><h3 class="disp">${t.mCardT}</h3><p>${t.mCardP}</p>`, t.mCardB);
    } else if (next.balance !== startBal) {
      root.innerHTML = homeView(next, { balance: startBal });
      if (next.balance > startBal) await dropToBalance(null);
      countUp(startBal, next.balance, t.unit, fmt);
    }
    if (lastPurchase && !newGifts.length) {
      const ng = giftCells(next).find(n => n > next.card.filled);
      toast(t.accruedToast(fmt(lastPurchase.cashback ?? Math.max(0, lastPurchase.points)), ng ? ng - next.card.filled : 0, lastPurchase.redeemed ? fmt(lastPurchase.redeemed) : ''), 'ok');
    }
    if (grantHoney) toast(t.grantHoney(fmt(grantHoney.points), grantHoney.reason ?? ''), 'ok');
    for (const g of newGifts) { await sleep(400); await giftModal(g); }
    if (lvlUp) {
      await sleep(400);
      await modal(`${mascotSvg('celebrating', 1.4)}<div class="k">${t.mLvlK}</div><h3 class="disp">${esc(lvName(next.level))} · ${next.level.pct}%</h3><p>${t.mLvlP(next.level.pct)}</p>`, t.mLvlB);
      confetti();
    }
  } finally { S.animating = false; }
}

function giftModal(g: GiftDTO) {
  const t = L(), gt = giftText(g.type); let opened = false;
  return modal(`<div class="k">${g.source === 'grant' ? t.mGrantK : g.source === 'birthday' ? t.mBdayK : t.mGiftK(g.cell)}</div><div class="flip" id="flip"><div class="flip-in"><div class="face front"><span class="q">?</span></div><div class="face back">${giftSvg}<b>${esc(giftTitle(g))}</b></div></div></div><p>${esc(g.source === 'birthday' ? t.bdayGiftHint : gt.p)}${g.reason ? `<br><b>${esc(g.reason)}</b>` : ''}</p>`, t.mOpen, () => {
    if (!opened) { opened = true; document.getElementById('flip')?.classList.add('on'); const b = document.getElementById('mBtn'); if (b) b.textContent = t.mTake; confetti(); tg.haptic('success'); return false; }
  });
}
