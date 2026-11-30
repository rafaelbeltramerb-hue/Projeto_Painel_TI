/* ============================================================
   CONTROLE DE EMPRÉSTIMOS
   - Supabase (tabelas loans + loan_items) quando configurado e logado
   - Modo local (localStorage) quando o Supabase não está configurado
   Regras:
   - vários itens por pessoa; cada item é devolvido individualmente
   - a data do primeiro empréstimo (loaned_at) nunca é alterada
   ============================================================ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const LOCAL_KEY = 'pti_loans';
let LOANS = [];
let EDITING_ID = null;
let ROWS_UID = 0;

const ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 7h14M10 11v6M14 11v6M7 7l1 12h8l1-12M9 7V5h6v2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function esc(x) {
  return String(x ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  }[c]));
}

function useDb() {
  return !!(window.supabaseReady && window.portalSupabase);
}

/* ---------------- datas ---------------- */

function startOfDay(d) {
  const x = new Date(d);
  return new Date(x.getFullYear(), x.getMonth(), x.getDate());
}

function daysBetween(from, to) {
  const a = startOfDay(from).getTime();
  const b = startOfDay(to).getTime();
  return Math.max(0, Math.round((b - a) / 86400000));
}

function daysLabel(n) {
  if (n === 0) return 'Hoje';
  return n === 1 ? '1 dia' : n + ' dias';
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleDateString('pt-BR');
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function toast(msg) {
  const el = $('#loanToast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3200);
}

/* ---------------- acesso a dados ---------------- */

function readLocal() {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]'); }
  catch { return []; }
}

function writeLocal(list) {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(list));
}

function localId() {
  return 'l-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

async function requireSession() {
  if (!useDb()) return true;
  const { data } = await portalSupabase.auth.getSession();
  return !!data?.session;
}

async function loadLoans() {
  if (!useDb()) {
    LOANS = readLocal();
    return;
  }

  const { data, error } = await portalSupabase
    .from('loans')
    .select('*, loan_items(*)')
    .order('loaned_at', { ascending: false });

  if (error) throw error;

  LOANS = (data || []).map(l => ({
    ...l,
    items: (l.loan_items || []).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  }));
}

async function createLoan(form) {
  if (!useDb()) {
    const list = readLocal();
    list.unshift({
      id: localId(),
      borrower_name: form.name,
      location: form.location,
      notes: form.notes,
      loaned_at: new Date().toISOString(),
      items: form.items.map(i => ({ id: localId(), description: i.description, quantity: i.quantity, returned_at: null }))
    });
    writeLocal(list);
    return;
  }

  const { data: loan, error } = await portalSupabase
    .from('loans')
    .insert({ borrower_name: form.name, location: form.location, notes: form.notes })
    .select()
    .single();
  if (error) throw error;

  const { error: itemsErr } = await portalSupabase
    .from('loan_items')
    .insert(form.items.map(i => ({ loan_id: loan.id, description: i.description, quantity: i.quantity })));
  if (itemsErr) throw itemsErr;
}

async function updateLoan(id, form) {
  const current = LOANS.find(l => String(l.id) === String(id));
  if (!current) throw new Error('Empréstimo não encontrado.');

  if (!useDb()) {
    const list = readLocal();
    const loan = list.find(l => l.id === id);
    if (!loan) throw new Error('Empréstimo não encontrado.');
    loan.borrower_name = form.name;
    loan.location = form.location;
    loan.notes = form.notes;
    // loaned_at NÃO é alterado
    const kept = new Map(loan.items.map(i => [i.id, i]));
    loan.items = form.items.map(i => {
      const old = i.id ? kept.get(i.id) : null;
      return { id: old?.id || localId(), description: i.description, quantity: i.quantity, returned_at: old?.returned_at || null };
    });
    writeLocal(list);
    return;
  }

  // Só nome/local/observação são enviados: a data original é preservada
  // (e o trigger loans_keep_first_date garante isso no banco).
  const { data: upd, error } = await portalSupabase
    .from('loans')
    .update({ borrower_name: form.name, location: form.location, notes: form.notes })
    .eq('id', id)
    .select();
  if (error) throw error;
  if (!upd || !upd.length) throw new Error('Nada foi salvo (0 linhas afetadas) — verifique as permissões (RLS) das tabelas de empréstimos.');

  const keepIds = form.items.filter(i => i.id).map(i => i.id);
  const removed = current.items.filter(i => !keepIds.includes(i.id)).map(i => i.id);

  if (removed.length) {
    const { error: delErr } = await portalSupabase.from('loan_items').delete().in('id', removed);
    if (delErr) throw delErr;
  }

  for (const it of form.items.filter(i => i.id)) {
    const { error: e } = await portalSupabase
      .from('loan_items')
      .update({ description: it.description, quantity: it.quantity })
      .eq('id', it.id);
    if (e) throw e;
  }

  const added = form.items.filter(i => !i.id);
  if (added.length) {
    const { error: insErr } = await portalSupabase
      .from('loan_items')
      .insert(added.map(i => ({ loan_id: id, description: i.description, quantity: i.quantity })));
    if (insErr) throw insErr;
  }
}

async function deleteLoan(id) {
  if (!useDb()) {
    writeLocal(readLocal().filter(l => l.id !== id));
    return;
  }
  const { error } = await portalSupabase.from('loans').delete().eq('id', id);
  if (error) throw error;
}

async function setItemsReturned(loanId, itemIds, returned) {
  const when = returned ? new Date().toISOString() : null;

  if (!useDb()) {
    const list = readLocal();
    const loan = list.find(l => l.id === loanId);
    loan?.items.forEach(i => { if (itemIds.includes(i.id)) i.returned_at = when; });
    writeLocal(list);
    return;
  }

  const { data, error } = await portalSupabase
    .from('loan_items')
    .update({ returned_at: when })
    .in('id', itemIds)
    .select();
  if (error) throw error;
  if (!data || !data.length) throw new Error('Nada foi salvo (0 linhas afetadas) — verifique as permissões (RLS).');
}

/* ---------------- derivados ---------------- */

function loanPending(loan) { return loan.items.filter(i => !i.returned_at); }
function loanIsOpen(loan) { return loanPending(loan).length > 0; }

function loanDays(loan) {
  // aberto: até hoje; totalmente devolvido: até a última devolução
  if (loanIsOpen(loan)) return daysBetween(loan.loaned_at, new Date());
  const last = loan.items.map(i => i.returned_at).filter(Boolean).sort().pop();
  return daysBetween(loan.loaned_at, last || new Date());
}

function itemDays(loan, item) {
  return daysBetween(loan.loaned_at, item.returned_at || new Date());
}

function daysClass(n, open) {
  if (!open) return 'done';
  if (n >= 15) return 'late';
  if (n >= 7) return 'mid';
  return '';
}

/* ---------------- abas ---------------- */

function showTab(name) {
  $$('.loan-tab').forEach(b => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  ['novo', 'emprestados', 'historico'].forEach(t => {
    $('#panel-' + t).hidden = t !== name;
  });
  if (name === 'emprestados') renderOpen();
  if (name === 'historico') renderReport();
}

$$('.loan-tab').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));

/* ---------------- formulário ---------------- */

function addItemRow(item = {}) {
  const uid = ++ROWS_UID;
  const row = document.createElement('div');
  row.className = 'loan-item-row' + (item.returned_at ? ' is-returned' : '');
  row.dataset.itemId = item.id || '';
  row.innerHTML = `
    <input type="text" class="it-desc" placeholder="Item (ex.: Notebook Dell, Projetor, Cabo HDMI)" value="${esc(item.description || '')}" aria-label="Item ${uid}">
    <input type="number" class="it-qty" min="1" step="1" value="${esc(item.quantity || 1)}" aria-label="Quantidade">
    <button type="button" class="loan-icon-btn it-remove" title="Remover item" aria-label="Remover item">${ICON_TRASH}</button>
    ${item.returned_at ? `<span class="returned-tag">Já devolvido em ${esc(fmtDate(item.returned_at))}</span>` : ''}
  `;
  row.querySelector('.it-remove').addEventListener('click', () => {
    if ($$('.loan-item-row').length > 1) row.remove();
    else {
      row.querySelector('.it-desc').value = '';
      row.querySelector('.it-qty').value = 1;
    }
  });
  $('#itemRows').appendChild(row);
  return row;
}

$('#addItem').addEventListener('click', () => {
  addItemRow().querySelector('.it-desc').focus();
});

function setFormMsg(text, kind = '') {
  const el = $('#formMsg');
  el.textContent = text;
  el.className = 'loan-msg' + (kind ? ' ' + kind : '');
}

function resetForm() {
  EDITING_ID = null;
  $('#loanForm').reset();
  $('#loanId').value = '';
  $('#itemRows').innerHTML = '';
  addItemRow();
  $('#formEyebrow').textContent = 'NOVO EMPRÉSTIMO';
  $('#formTitle').textContent = 'Cadastrar empréstimo';
  $('#tabNovoLabel').textContent = 'Novo empréstimo';
  $('#formOriginalDate').hidden = true;
  $('#cancelEdit').hidden = true;
  $('#deleteLoan').hidden = true;
  $('#saveLoan').textContent = 'Salvar empréstimo';
  setFormMsg('');
}

function startEdit(id) {
  const loan = LOANS.find(l => String(l.id) === String(id));
  if (!loan) return;

  EDITING_ID = loan.id;
  $('#loanId').value = loan.id;
  $('#loanName').value = loan.borrower_name || '';
  $('#loanLocation').value = loan.location || '';
  $('#loanNotes').value = loan.notes || '';

  $('#itemRows').innerHTML = '';
  loan.items.forEach(i => addItemRow(i));
  if (!loan.items.length) addItemRow();

  $('#formEyebrow').textContent = 'EDITAR EMPRÉSTIMO';
  $('#formTitle').textContent = 'Editar empréstimo';
  $('#tabNovoLabel').textContent = 'Editando empréstimo';
  const info = $('#formOriginalDate');
  info.textContent = 'Data do empréstimo (mantida): ' + fmtDateTime(loan.loaned_at);
  info.hidden = false;
  $('#cancelEdit').hidden = false;
  $('#deleteLoan').hidden = false;
  $('#saveLoan').textContent = 'Salvar alterações';
  setFormMsg('');

  showTab('novo');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

$('#cancelEdit').addEventListener('click', () => {
  resetForm();
  showTab('emprestados');
});

$('#deleteLoan').addEventListener('click', async () => {
  if (!EDITING_ID) return;
  if (!confirm('Excluir este empréstimo e todos os itens dele? Isso não pode ser desfeito.')) return;
  try {
    await deleteLoan(EDITING_ID);
    toast('Empréstimo excluído.');
    resetForm();
    await refresh();
    showTab('emprestados');
  } catch (err) {
    console.error(err);
    setFormMsg('Não foi possível excluir: ' + (err.message || err), 'error');
  }
});

function readForm() {
  const items = $$('.loan-item-row').map(r => ({
    id: r.dataset.itemId || null,
    description: r.querySelector('.it-desc').value.trim(),
    quantity: Math.max(1, parseInt(r.querySelector('.it-qty').value, 10) || 1)
  })).filter(i => i.description);

  return {
    name: $('#loanName').value.trim(),
    location: $('#loanLocation').value.trim(),
    notes: $('#loanNotes').value.trim(),
    items
  };
}

$('#loanForm').addEventListener('submit', async (event) => {
  event.preventDefault();

  const form = readForm();

  if (!form.name || !form.location) {
    setFormMsg('Preencha o nome e o bloco/sala.', 'error');
    return;
  }
  if (!form.items.length) {
    setFormMsg('Adicione pelo menos um item emprestado.', 'error');
    return;
  }

  const btn = $('#saveLoan');
  btn.disabled = true;
  setFormMsg('Salvando...');

  try {
    if (!(await requireSession())) throw new Error('Sessão expirada — entre novamente no portal.');

    const wasEditing = !!EDITING_ID;
    if (wasEditing) await updateLoan(EDITING_ID, form);
    else await createLoan(form);

    toast(wasEditing ? 'Empréstimo atualizado.' : 'Empréstimo cadastrado.');
    resetForm();
    await refresh();
    showTab('emprestados');
  } catch (err) {
    console.error(err);
    setFormMsg('Não foi possível salvar: ' + (err.message || err), 'error');
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- lista: emprestados ---------------- */

function matchesSearch(loan, q) {
  if (!q) return true;
  const hay = [loan.borrower_name, loan.location, loan.notes, ...loan.items.map(i => i.description)]
    .join(' ').toLocaleLowerCase('pt-BR');
  return hay.includes(q.toLocaleLowerCase('pt-BR'));
}

function initials(name) {
  const p = String(name || '?').trim().split(/\s+/);
  return ((p[0]?.[0] || '?') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
}

function renderOpen() {
  const q = $('#searchOpen').value.trim();
  const list = LOANS
    .filter(loanIsOpen)
    .filter(l => matchesSearch(l, q))
    .sort((a, b) => new Date(a.loaned_at) - new Date(b.loaned_at)); // mais antigos primeiro

  const wrap = $('#openList');

  if (!list.length) {
    wrap.innerHTML = `<div class="loan-empty">${q ? 'Nenhum empréstimo encontrado para essa busca.' : 'Nenhum item emprestado no momento. 🎉'}</div>`;
    return;
  }

  wrap.innerHTML = list.map(loan => {
    const days = loanDays(loan);
    const pending = loanPending(loan).length;
    const total = loan.items.length;

    return `
      <article class="loan-person" data-loan="${esc(loan.id)}">
        <div class="loan-person-head">
          <div class="loan-avatar" aria-hidden="true">${esc(initials(loan.borrower_name))}</div>
          <div class="loan-person-info">
            <h3 title="${esc(loan.borrower_name)}">${esc(loan.borrower_name)}</h3>
            <p>${esc(loan.location)} · desde ${esc(fmtDate(loan.loaned_at))}</p>
          </div>
          <span class="loan-days ${daysClass(days, true)}" title="Dias desde o empréstimo">${esc(daysLabel(days))}</span>
        </div>

        ${loan.notes ? `<div class="loan-note">${esc(loan.notes)}</div>` : ''}

        <div class="loan-items">
          ${loan.items.map(i => `
            <label class="loan-item ${i.returned_at ? 'returned' : ''}">
              <input type="checkbox" class="loan-check" data-item="${esc(i.id)}" ${i.returned_at ? 'checked' : ''} aria-label="Marcar ${esc(i.description)} como devolvido">
              <span class="loan-item-name">
                ${esc(i.description)}${i.quantity > 1 ? ` <b>× ${esc(i.quantity)}</b>` : ''}
                <small>${i.returned_at ? 'Devolvido em ' + esc(fmtDate(i.returned_at)) + ' (' + esc(daysLabel(itemDays(loan, i))) + ')' : 'Pendente'}</small>
              </span>
            </label>
          `).join('')}
        </div>

        <div class="loan-person-foot">
          <small style="margin-right:auto;color:var(--muted);align-self:center">${pending} de ${total} pendente${pending === 1 ? '' : 's'}</small>
          <button type="button" class="loan-btn secondary small" data-act="edit">Editar</button>
          <button type="button" class="loan-btn success small" data-act="return-all">Devolver tudo</button>
        </div>
      </article>
    `;
  }).join('');
}

$('#searchOpen').addEventListener('input', renderOpen);

$('#openList').addEventListener('change', async (e) => {
  const cb = e.target.closest('.loan-check');
  if (!cb) return;
  const card = cb.closest('[data-loan]');
  const loanId = card.dataset.loan;

  try {
    await setItemsReturned(loanId, [cb.dataset.item], cb.checked);
    toast(cb.checked ? 'Item marcado como devolvido.' : 'Devolução desfeita.');
    await refresh();
  } catch (err) {
    console.error(err);
    cb.checked = !cb.checked;
    toast('Não foi possível atualizar: ' + (err.message || err));
  }
});

$('#openList').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const card = btn.closest('[data-loan]');
  const loan = LOANS.find(l => String(l.id) === String(card.dataset.loan));
  if (!loan) return;

  if (btn.dataset.act === 'edit') {
    startEdit(loan.id);
    return;
  }

  if (btn.dataset.act === 'return-all') {
    const ids = loanPending(loan).map(i => i.id);
    if (!ids.length) return;
    if (!confirm(`Marcar todos os itens de ${loan.borrower_name} como devolvidos?`)) return;
    try {
      await setItemsReturned(loan.id, ids, true);
      toast('Empréstimo marcado como devolvido.');
      await refresh();
    } catch (err) {
      console.error(err);
      toast('Não foi possível atualizar: ' + (err.message || err));
    }
  }
});

/* ---------------- histórico / relatório ---------------- */

function reportRows() {
  const status = $('#fStatus').value;
  const from = $('#fFrom').value ? new Date($('#fFrom').value + 'T00:00:00') : null;
  const to = $('#fTo').value ? new Date($('#fTo').value + 'T23:59:59') : null;
  const q = $('#fSearch').value.trim();

  const rows = [];
  LOANS.forEach(loan => {
    const d = new Date(loan.loaned_at);
    if (from && d < from) return;
    if (to && d > to) return;
    if (!matchesSearch(loan, q)) return;

    loan.items.forEach(item => {
      const isReturned = !!item.returned_at;
      if (status === 'open' && isReturned) return;
      if (status === 'returned' && !isReturned) return;
      rows.push({ loan, item, isReturned });
    });
  });

  rows.sort((a, b) => new Date(b.loan.loaned_at) - new Date(a.loan.loaned_at)
    || a.loan.borrower_name.localeCompare(b.loan.borrower_name, 'pt-BR'));
  return rows;
}

function renderReport() {
  const rows = reportRows();
  const open = rows.filter(r => !r.isReturned).length;
  const done = rows.length - open;

  $('#reportMeta').textContent =
    `${rows.length} item(ns) · ${open} emprestado(s) · ${done} devolvido(s) · gerado em ${fmtDateTime(new Date().toISOString())}`;

  $('#reportBody').innerHTML = rows.length
    ? rows.map(({ loan, item, isReturned }) => `
      <tr>
        <td>${esc(fmtDate(loan.loaned_at))}</td>
        <td>${esc(loan.borrower_name)}</td>
        <td>${esc(loan.location)}</td>
        <td>${esc(item.description)}${loan.notes ? `<br><small style="color:var(--muted)">${esc(loan.notes)}</small>` : ''}</td>
        <td>${esc(item.quantity)}</td>
        <td><span class="loan-badge ${isReturned ? 'returned' : 'open'}">${isReturned ? 'Devolvido' : 'Emprestado'}</span></td>
        <td>${esc(fmtDate(item.returned_at))}</td>
        <td>${esc(daysLabel(itemDays(loan, item)))}</td>
      </tr>`).join('')
    : `<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:2rem">Nenhum registro para esses filtros.</td></tr>`;
}

['fStatus', 'fFrom', 'fTo', 'fSearch'].forEach(id => {
  $('#' + id).addEventListener('input', renderReport);
  $('#' + id).addEventListener('change', renderReport);
});

$('#printReport').addEventListener('click', () => {
  showTab('historico');
  renderReport();
  window.print();
});

$('#exportCsv').addEventListener('click', () => {
  const rows = reportRows();
  const cell = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const head = ['Data do empréstimo', 'Nome', 'Bloco/Sala', 'Item', 'Quantidade', 'Situação', 'Data da devolução', 'Dias', 'Observação'];
  const lines = rows.map(({ loan, item, isReturned }) => [
    fmtDate(loan.loaned_at), loan.borrower_name, loan.location, item.description, item.quantity,
    isReturned ? 'Devolvido' : 'Emprestado', fmtDate(item.returned_at), itemDays(loan, item), loan.notes
  ].map(cell).join(';'));

  const csv = '﻿' + [head.map(cell).join(';'), ...lines].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'emprestimos-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

/* ---------------- resumo no topo ---------------- */

function renderStats() {
  const openLoans = LOANS.filter(loanIsOpen);
  const pendingItems = openLoans.reduce((n, l) => n + loanPending(l).length, 0);
  const late = openLoans.filter(l => loanDays(l) >= 7).length;

  $('#countOpen').textContent = openLoans.length;
  $('#loanStats').innerHTML = `
    <div class="loan-stat"><b>${openLoans.length}</b>pessoa(s) com itens</div>
    <div class="loan-stat"><b>${pendingItems}</b>item(ns) pendente(s)</div>
    <div class="loan-stat ${late ? 'warn' : ''}"><b>${late}</b>há 7+ dias</div>
  `;
}

async function refresh() {
  await loadLoans();
  renderStats();
  if (!$('#panel-emprestados').hidden) renderOpen();
  if (!$('#panel-historico').hidden) renderReport();
}

/* ---------------- início ---------------- */

(async function init() {
  resetForm();

  try {
    if (!(await requireSession())) {
      setFormMsg('Você precisa estar logado no portal para usar os empréstimos.', 'error');
      return;
    }
    await refresh();
  } catch (err) {
    console.error(err);
    setFormMsg('Não foi possível carregar os empréstimos (as tabelas já foram criadas no Supabase? rode o supabase-emprestimos.sql). ' + (err.message || ''), 'error');
  }
})();
