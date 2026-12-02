/**
 * A4: the owner's reference screens — suppliers and bouquet templates.
 * Archive instead of delete: an archived supplier stays on its old receipts, an archived template on its
 * bouquets; both disappear from the florist's lists. Templates: most used in 30 days first.
 */
import type { OwnerSupplierDTO, OwnerTemplateDTO } from '@honey/contracts';
import { actions, S } from '../../state';
import { closeLayer, esc, fmt, sheet, toast } from '../../ui/dom';
import { sapi } from './sapi';
import { dayTxt, itemById, loadCatalog, money, qtyText, render, ST } from './st';

export const REFS = { suppliers: [] as OwnerSupplierDTO[], templates: [] as OwnerTemplateDTO[] };

export async function openSuppliers() {
  ST.screen = 'suppliers';
  render();
  try { REFS.suppliers = await sapi.ownerSuppliers(); ST.error = null; } catch (e) { ST.error = (e as Error).message; }
  render();
}

export async function openTemplates() {
  ST.screen = 'templates';
  render();
  try { await loadCatalog(); REFS.templates = await sapi.ownerTemplates(); ST.error = null; } catch (e) { ST.error = (e as Error).message; }
  render();
}

const head = (title: string, add: string) => `<button class="back" data-act="stHome">‹ Склад</button><div class="hdr-row"><h2 class="h disp">${title}</h2>${add}</div>`;
const err = () => (ST.error ? `<div class="note-box warn">${esc(ST.error)}</div>` : '');

export function suppliersView(): string {
  const xs = REFS.suppliers;
  const row = (s: OwnerSupplierDTO) => `<button class="it btn-it ${s.active ? '' : 'dim'}" data-act="stSupEdit" data-id="${esc(s.id)}"><div class="ic">🚚</div><div><div class="t">${esc(s.name)}</div><div class="s">${s.receipts ? `${s.receipts} ${s.receipts === 1 ? 'приход' : s.receipts < 5 ? 'прихода' : 'приходов'} · последний ${dayTxt(s.lastReceiptOn!)}` : 'приходов нет'}${s.phone ? ` · ${esc(s.phone)}` : ''}</div></div></button>`;
  const on = xs.filter((s) => s.active), off = xs.filter((s) => !s.active);
  return head('Поставщики', '<button class="b sm" data-act="stSupNew">+ Поставщик</button>') + err()
    + (xs.length ? `<div class="list">${on.map(row).join('')}</div>${off.length ? `<div class="sub">Архив</div><div class="list">${off.map(row).join('')}</div>` : ''}` : '<p class="mut">Поставщиков ещё нет. Добавьте — и выбирайте его в приходе.</p>');
}

export function templatesView(): string {
  const xs = REFS.templates;
  const comp = (t: OwnerTemplateDTO) => t.lines.map((l) => { const it = itemById(l.itemId); return `${esc(it?.name ?? '?')} · ${esc(it ? qtyText(it, l.qty) : fmt(l.qty))}`; }).join(', ');
  const row = (t: OwnerTemplateDTO) => `<button class="it btn-it ${t.active ? '' : 'dim'}" data-act="stTplEdit" data-id="${esc(t.id)}"><div class="ic">💐</div><div><div class="t">${esc(t.name)}</div><div class="s">${comp(t)}</div></div><span class="mut">${t.price ? esc(money(t.price)) : ''}${t.uses30d ? `<br><small>${t.uses30d} за 30 дн.</small>` : ''}</span></button>`;
  const on = xs.filter((t) => t.active), off = xs.filter((t) => !t.active);
  return head('Шаблоны букетов', '') + err()
    + '<p class="mut" style="margin:0 0 8px">Новый шаблон сохраняют в «Новом букете» или после продажи. Часто используемые — первыми.</p>'
    + (xs.length ? `<div class="list">${on.map(row).join('')}</div>${off.length ? `<div class="sub">Архив</div><div class="list">${off.map(row).join('')}</div>` : ''}` : '<p class="mut">Шаблонов ещё нет.</p>');
}

function supplierSheet(s: OwnerSupplierDTO | null) {
  const sh = sheet(`<h4>${s ? 'Поставщик' : 'Новый поставщик'}</h4>
    <div class="fields">
      <div class="f"><label for="spName">Название</label><input id="spName" value="${esc(s?.name ?? '')}" maxlength="80"></div>
      <div class="f"><label for="spPhone">Телефон</label><input id="spPhone" inputmode="tel" value="${esc(s?.phone ?? '')}" maxlength="20"></div>
      <div class="f"><label for="spNote">Заметка</label><input id="spNote" value="${esc(s?.note ?? '')}" maxlength="500" placeholder="когда привозит, условия"></div>
    </div>
    ${s ? `<button class="tog" id="spActive" aria-pressed="${s.active}"><span>Показывать в приходе<small>выключить — в архив, старые приходы его сохранят</small></span><span class="sw"></span></button>` : ''}
    <button class="b acc full" id="spSave">Сохранить</button>`);
  const act = sh.querySelector('#spActive') as HTMLButtonElement | null;
  if (act) act.onclick = () => act.setAttribute('aria-pressed', String(act.getAttribute('aria-pressed') !== 'true'));
  (sh.querySelector('#spSave') as HTMLButtonElement).onclick = async () => {
    const v = (id: string) => (sh.querySelector('#' + id) as HTMLInputElement).value.trim();
    if (v('spName').length < 2) { toast('Введите название', 'error'); return; }
    const body = { name: v('spName'), phone: v('spPhone') || null, note: v('spNote') || null, active: act ? act.getAttribute('aria-pressed') === 'true' : true };
    try {
      if (s) await sapi.updateSupplier(s.id, body); else await sapi.createSupplier(body);
      closeLayer(); toast('Сохранено', 'ok'); await openSuppliers();
    } catch (e) { toast((e as Error).message, 'error'); }
  };
}

function templateSheet(t: OwnerTemplateDTO) {
  const lines = t.lines.map((l) => ({ ...l }));
  const sh = sheet('');
  const draw = () => {
    sh.innerHTML = `<h4>Шаблон</h4>
      <div class="fields">
        <div class="f"><label for="tpName">Название</label><input id="tpName" value="${esc(t.name)}" maxlength="60"></div>
        <div class="f"><label for="tpPrice">Цена, сум<small>пусто — по подсказке</small></label><input id="tpPrice" inputmode="numeric" value="${t.price ?? ''}"></div>
      </div>
      <div class="sub">Состав</div>
      <div class="list">${lines.map((l, k) => `<div class="it"><div><div class="t">${esc(itemById(l.itemId)?.name ?? '?')}</div></div><input class="st-tpq" data-k="${k}" inputmode="numeric" value="${l.qty}" aria-label="Количество"><button class="link bad" data-del="${k}" aria-label="Убрать">✕</button></div>`).join('')}</div>
      <button class="tog" id="tpActive" aria-pressed="${t.active}"><span>Показывать флористам<small>выключить — в архив, собранные букеты его сохранят</small></span><span class="sw"></span></button>
      <button class="b acc full" id="tpSave">Сохранить</button>`;
    sh.querySelectorAll<HTMLInputElement>('.st-tpq').forEach((inp) => { inp.oninput = () => { lines[Number(inp.dataset.k)]!.qty = Number(inp.value.replace(/\D/g, '')) || 0; }; });
    sh.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) => { b.onclick = () => { lines.splice(Number(b.dataset.del), 1); t = { ...t, name: (sh.querySelector('#tpName') as HTMLInputElement).value }; draw(); }; });
    const act = sh.querySelector('#tpActive') as HTMLButtonElement;
    act.onclick = () => act.setAttribute('aria-pressed', String(act.getAttribute('aria-pressed') !== 'true'));
    (sh.querySelector('#tpSave') as HTMLButtonElement).onclick = async () => {
      const name = (sh.querySelector('#tpName') as HTMLInputElement).value.trim();
      const price = Number((sh.querySelector('#tpPrice') as HTMLInputElement).value.replace(/\D/g, '')) || null;
      const ls = lines.filter((l) => l.qty > 0);
      if (name.length < 2 || !ls.length) { toast('Нужны название и хотя бы одна позиция', 'error'); return; }
      try {
        await sapi.updateTemplate(t.id, { name, lines: ls, price, active: act.getAttribute('aria-pressed') === 'true' });
        ST.templates = []; // the builder reloads its chips
        closeLayer(); toast('Сохранено', 'ok'); await openTemplates();
      } catch (e) { toast((e as Error).message, 'error'); }
    };
  };
  draw();
}

actions.stSupNew = () => supplierSheet(null);
actions.stSupEdit = (el) => supplierSheet(REFS.suppliers.find((s) => s.id === el.dataset.id) ?? null);
actions.stTplEdit = (el) => { const t = REFS.templates.find((x) => x.id === el.dataset.id); if (t && S.me?.role === 'owner') templateSheet(t); };
