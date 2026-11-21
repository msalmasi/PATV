// admin-budget.js (1.99aop) - /admin/economy's incentive week card (views/partials/econ-budget.ejs). Read-only: GET /api/admin/policy/budget.
// 1.99apm: the hand-over panel - its state, Pepe's report, the drain and the flip's checks, the per-group difference at the export; an
// owner's Flip (only when every check passes, or with force naming exactly the differing groups): POST /api/admin/policy/budget/flip
// {key, note, nonce, password, force?} with the password step-up (the nonce from /api/admin/econ/edit/nonce).
(function () {
  'use strict';
  var box = document.getElementById('budgetAdm');
  if (!box) return;
  var _t = function (k, d, v) { return window.__t ? window.__t(k, d, v) : String(d).replace(/\{!?(\w+)\}/g, function (m, n) { return v && v[n] != null ? v[n] : m; }); };
  var $ = function (id) { return document.getElementById(id); };
  var fmt = function (n) { return Math.round(Number(n) || 0).toLocaleString('en-US'); };
  var when = function (s) {
    if (!s) return '—';
    var ms = Number(s) < 1e12 ? Number(s) * 1000 : Number(s);
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  };
  function kv(host, label, value) {
    var d = document.createElement('div'), b = document.createElement('b'), s = document.createElement('span');
    b.textContent = label; s.textContent = value; d.appendChild(b); d.appendChild(s); host.appendChild(d);
  }
  function row(tbody, cells) {
    var tr = document.createElement('tr');
    cells.forEach(function (t) { var td = document.createElement('td'); td.textContent = t == null ? '' : String(t); tr.appendChild(td); });
    tbody.appendChild(tr);
  }
  function empty(tbody, cols, text) {
    tbody.textContent = '';
    var tr = document.createElement('tr'), td = document.createElement('td');
    td.colSpan = cols; td.className = 'empty'; td.textContent = text; tr.appendChild(td); tbody.appendChild(tr);
  }
  var verdict = function (ok) { return ok === true ? _t('adm.budget.clean', 'clean') : ok === false ? _t('adm.budget.not_clean', 'NOT clean') : _t('adm.budget.open', 'open'); };
  function render(v) {
    var k = $('budgetKv');
    k.textContent = '';
    var who = v.owner === 'site' ? _t('adm.budget.owner_site', 'The site owns the week') : v.owner === 'cutting' ? _t('adm.budget.owner_cutting', 'Being handed over')
      : _t('adm.budget.owner_pepe', 'Pepe owns the week; the site is checking it');
    kv(k, _t('adm.budget.owner', 'Owner'), who + (v.paused ? ' · ' + _t('adm.budget.paused', 'paused') : ''));
    kv(k, _t('adm.budget.week', 'Week'), (v.week && v.week.id) || '—');
    kv(k, _t('adm.budget.streak', 'Clean days in a row'), String(v.streak || 0));
    if (v.latest) kv(k, _t('adm.budget.last_read', 'Last comparison'), v.latest.day + ' · ' + verdict(v.latest.ok) + ' · ' + when(v.latest.at));
    var g = $('budgetGroups');
    g.textContent = '';
    (v.groups || []).forEach(function (x) {
      row(g, [x.group, x.budget < 0 ? _t('adm.budget.uncapped', 'no cap') : fmt(x.budget), fmt(x.pepe_spent), fmt(x.site_spent), fmt(x.drift), fmt(x.left)]);
    });
    if (!(v.groups || []).length) empty(g, 6, _t('adm.budget.none', 'No comparison yet.'));
    var d = $('budgetDays');
    d.textContent = '';
    (v.days || []).concat(v.weeks || []).forEach(function (x) {
      row(d, [x.period, verdict(x.ok), x.attempts || '', (x.final ? x.final + ' ' : '') + (x.blocking || []).slice(0, 3).join(' | ') + ((x.notes || []).length ? ' ' + x.notes.join(' | ') : '')]);
    });
    if (!(v.days || []).length && !(v.weeks || []).length) empty(d, 4, _t('adm.budget.none', 'No comparison yet.'));
    renderHo(v.handover);
    var site = v.owner === 'site';
    $('budgetSite').hidden = !site;
    if (site) {
      var r = $('budgetRecent');
      r.textContent = '';
      (v.recent || []).forEach(function (x) { row(r, [when(x.ts), x.flow, fmt(x.amount), x.status + (x.code ? ' ' + x.code : '')]); });
    }
  }
  // ── 1.99apm: the hand-over ──
  var csrf = box.getAttribute('data-csrf') || '';
  var ho = null;
  var short = function (k) { return k ? String(k).slice(0, 12) : '—'; };
  function renderHo(h) {
    ho = h || null;
    var on = !!(h && (h.owner !== 'pepe' || h.import || h.pepe));
    $('budgetHo').hidden = !on;
    if (!on) return;
    var k = $('budgetHoKv');
    k.textContent = '';
    kv(k, _t('adm.budget.ho_state', 'State'), h.owner + (h.handover_key ? ' · ' + short(h.handover_key) : '') + (h.return_sha ? ' · ' + short(h.return_sha) : '') + (h.since ? ' · ' + when(h.since) : '') + (h.by ? ' · ' + h.by : ''));
    var p = h.pepe;
    kv(k, _t('adm.budget.ho_report', "Pepe's report"), p ? (p.age_s + ' s · ' + (p.hold ? (p.hold.state || '?') : '—') + ' · export ' + short(p.export && p.export.sha) + ' · ' + (p.version || '')) : _t('adm.budget.ho_none', 'none'));
    kv(k, _t('adm.budget.ho_import', 'Import'), h.import ? (short(h.import.key) + ' · ' + when(h.import.at) + ' · ' + (h.import.by || '') + (h.import.week ? ' · ' + h.import.week : '')) : _t('adm.budget.ho_none', 'none'));
    var c = $('budgetHoChecks');
    c.textContent = '';
    (h.drain || []).concat(h.checks || []).forEach(function (x) { row(c, [x.check, x.level, x.detail]); });
    var d = $('budgetHoDiff');
    d.textContent = '';
    Object.keys(h.verify_diff || {}).forEach(function (g) { var x = h.verify_diff[g]; row(d, [g, fmt(x.budget), fmt(x.spent), fmt(x.remaining)]); });
    var can = !!(h.can_flip && h.owner === 'cutting' && h.import && (h.flip_ready || h.can_force));
    $('budgetHoFlip').hidden = !can;
    $('budgetHoForceL').hidden = !h.can_force;
    $('budgetHoBtn').disabled = !(h.flip_ready || h.can_force);
    $('budgetHoBtn').title = h.flip_ready ? _t('adm.budget.ho_flip_ready', 'Every check passes') : _t('adm.budget.ho_flip_wait', 'The flip waits for every check');
  }
  function post(url, body) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
                        headers: { 'content-type': 'application/json', 'X-Requested-With': 'fetch', 'x-csrf-token': csrf }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok || j.ok === false) { var e = new Error(j.error || 'failed'); e.body = j; throw e; } return j; }); });
  }
  $('budgetHoBtn').addEventListener('click', function () {
    if (!ho || !ho.import) return;
    var note = $('budgetHoNote').value.trim();
    if (note.length < 3) { $('budgetMsg').textContent = _t('adm.budget.ho_need_note', 'Say why in the note first.'); return; }
    if (!window.confirm(_t('adm.budget.ho_confirm', 'Hand the incentive week to the site now? Every incentive spend becomes a site transaction and Pepe follows within 30 s.'))) return;
    var pw = $('budgetHoPw').value;
    $('budgetHoPw').value = '';
    var force = $('budgetHoForce').value.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    post('/api/admin/econ/edit/nonce', {}).then(function (j) {
      return post('/api/admin/policy/budget/flip', { key: ho.import.key, note: note, nonce: j.nonce, password: pw, force: force });
    }).then(function () {
      $('budgetMsg').textContent = _t('adm.budget.ho_done', 'The site owns the incentive week now.');
      $('budgetHoNote').value = '';
      load();
    }).catch(function (e) { $('budgetMsg').textContent = (e.body && e.body.code ? e.body.code + ': ' : '') + e.message; });
  });
  function load() {
    return fetch('/api/admin/policy/budget', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.ok) render(j); else $('budgetMsg').textContent = (j && j.error) || _t('adm.budget.failed', "Couldn't read it."); })
      .catch(function () { $('budgetMsg').textContent = _t('adm.budget.failed', "Couldn't read it."); });
  }
  load();
})();
