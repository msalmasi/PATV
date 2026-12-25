// admin-econflows.js — 1.99app econ flows: the /admin/economy/flows page (views/admin/economy-flows.ejs, econflows.js).
// One GET /api/admin/econ/flows?from&to&members=1 (New York days, at most 92) draws every card:
//   range      presets 7 / 14 / 30 / 90 days, From / To (max = today in New York), state in ?from=&to= (a malformed value:
//              the default range), the last preset kept in localStorage (try/catch: a private window or blocked storage just
//              starts at 14 days); a range over 92 days is clipped and the message line says so
//   totals     net to players, paid, taken, minted, burned, staking, the Treasury payout, the residual (amber when Unexplained -
//              R + the website's queues in flight - is over 10,000 PAT a full day: a day over 10,000, a range over 10,000 x its full
//              days; a residual the queues explain is plain and names them; "n/a" while any day is before a family's cutover)
//   per day    inline SVG, no library: each source's net per day stacked above / below zero (the range's top six sources get
//              --ef-c1..6, the rest are "Others", --ef-c7) with the day's net line; "Gross" = paid above, taken below. Every day is
//              a focusable group with a tooltip (tap on a phone); the players table is its data equivalent
//   players    Day | Paid | Taken | Net | Staking | Treasury | Within players | Residual, a day opens to its sources x categories,
//              the within bands and its reconciliation; range totals in the footer
//   by source  the range per source; pads / gangs / markets open to their members (profile vaults never itemised)
//   diagram    sources that paid -> players -> sources that took (stacked vertically under 640 px), Net / Gross, plus the ranked
//              "between vaults" list (no color-mix: older WebKit)
//   vaults     open / in / out / close / change per holder (the players' side as its own group); a row opens to its
//              counterparties with the flow names, its members and a per-day table
//   recon      the one-line reconciliation, the per-category differences, unclassified / unmapped counts, the supply line and
//              the coverage note
// Colours are the page's tokens only (admin.css .ef-*, ds.css): no hex here. Expandable tables carry data-nofilter (admin-shell.js).
// The view functions are pure (data in, HTML out) and exported for test/econflows-page.test.js; boot() wires them to the page.
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root && root.document) api.boot(root);
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  var PLAYER_SIDE = { wallets: 1, stashes: 1, escrow: 1, auto_escrow: 1 };
  // the vaults table's order (anything else after these, by name)
  var ORDER = ['wallets', 'stashes', 'escrow', 'auto_escrow', 'reserve', 'house', 'incentives', 'fortknox', 'heist', 'northpole', 'rooms', 'profiles', 'gangs',
               'markets', 'bank', 'mm', 'vaultfloat', 'stakers', 'lotto', 'bingo', 'likeness', 'chalhold', 'burn'];
  // the chart's colour order: the six sources chosen for a range take their slots in this order, so a source keeps its colour
  // from one range to the next while the same six lead
  var CANON = ['house', 'mint', 'incentives', 'rooms', 'fortknox', 'pepe', 'reserve', 'lotto', 'heist', 'northpole', 'gangs', 'markets', 'bank', 'likeness',
               'bingo', 'profiles', 'mm', 'chalhold', 'burn_out', 'unknown'];
  var CP_ORDER = ['players', 'stashes', 'escrow', 'vault', 'mint', 'burn', 'pepe', 'unknown', 'book'];
  var GROUPS = { rooms: 'Pad', gangs: 'Gang', markets: 'Market' };
  var WARN = 10000;          // the amber line: 10,000 PAT a full day (amber() below)
  var TOP = 6;               // coloured sources in the chart
  var PAIRS = 20;            // "between vaults" rows before "Others"
  var MINUS = '−';

  // ── formatting ──
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function num(x) { var v = Number(x); return isFinite(v) ? v : 0; }
  function fmt(x) { var v = Math.round(num(x)); return (v < 0 ? MINUS : '') + Math.abs(v).toLocaleString('en-US'); }
  function sgn(x) { var v = Math.round(num(x)); return (v > 0 ? '+' : '') + fmt(v); }
  function short(x) {
    var v = num(x), a = Math.abs(v), s = v < 0 ? MINUS : '';
    if (a >= 1e9) return s + (a / 1e9).toFixed(a >= 1e10 ? 0 : 1).replace(/\.0$/, '') + 'B';
    if (a >= 1e6) return s + (a / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
    if (a >= 1e3) return s + (a / 1e3).toFixed(a >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
    return s + String(Math.round(a));
  }
  function sshort(x) { return (num(x) > 0 ? '+' : '') + short(x); }
  /** The amber rule, one everywhere: a day is amber when |x| > 10,000; a range / total when |x| > 10,000 x its full days (a day
   *  before a family's cutover - n/a - or still computing is not a full day). */
  function amber(x, fullDays) { return Math.abs(num(x)) > WARN * Math.max(1, num(fullDays)); }
  /** a signed amount, amber by the rule */
  function ambered(x, fullDays) { return amber(x, fullDays) ? '<span class="ef-amber">' + sgn(x) + '</span>' : sgn(x); }
  // the website's queues in flight (recon.inflight_site.parts, econflows.js F_PARTS) as the page names them, in this order; a key
  // not listed reads as its words, as on Pepe's card
  var PART_ORDER = ['claims', 'unrouted', 'inbox', 'casino_tables'];
  var PART_LABEL = { claims: 'claims', unrouted: 'route intents', inbox: 'turf inbox', casino_tables: 'casino tables' };
  function partKeys(fp) { return PART_ORDER.concat(Object.keys(fp || {}).filter(function (k) { return PART_ORDER.indexOf(k) < 0; }).sort()); }
  function partLabel(k) { return esc(Object.prototype.hasOwnProperty.call(PART_LABEL, k) ? PART_LABEL[k] : String(k).replace(/_/g, ' ')); }
  /** Unexplained = R + the website's queues in flight (recon.unexplained_site; a day or a range's sum) - what the Residual is amber on */
  function unexplainedOf(rc) { return rc.unexplained_site === null || rc.unexplained_site === undefined ? rc.residual : rc.unexplained_site; }
  /** A residual the queues in flight explain (Unexplained under the line and smaller than R): "in flight: casino tables +100" - the
   *  nonzero parts; '' otherwise */
  function inflightNote(rc, fullDays) {
    var R = Math.round(num(rc.residual)), U = Math.round(num(unexplainedOf(rc))), fp = (rc.inflight_site || {}).parts || {};
    if (!R || amber(U, fullDays) || Math.abs(U) >= Math.abs(R)) return '';
    var bits = partKeys(fp).filter(function (k) { return Math.round(num(fp[k])); }).map(function (k) { return partLabel(k) + ' ' + sgn(fp[k]); });
    return bits.length ? 'in flight: ' + bits.join(', ') : '';
  }
  function signClass(x) { var v = Math.round(num(x)); return v > 0 ? 'ef-pos' : v < 0 ? 'ef-neg' : ''; }
  function mmdd(day) { return String(day).slice(5); }
  function addDays(day, n) {
    var p = String(day).split('-');
    var t = Date.UTC(+p[0], +p[1] - 1, +p[2]) + n * 86400000;
    return new Date(t).toISOString().slice(0, 10);
  }
  function spanDays(from, to) {
    var a = String(from).split('-'), b = String(to).split('-');
    return Math.round((Date.UTC(+b[0], +b[1] - 1, +b[2]) - Date.UTC(+a[0], +a[1] - 1, +a[2])) / 86400000) + 1;
  }

  // ── labels ──
  function L(d) { return (d && d.labels) || {}; }
  function srcLabel(d, k) { var s = L(d).src || {}; return s[k] || (k === 'staking' ? '📈 Staking' : k === 'treasury' ? '🏦 Treasury payout' : String(k)); }
  function catLabel(d, c) { var s = L(d).cat || {}; return s[c] || String(c); }
  function cpLabel(d, c) { var s = L(d).cp || {}; return s[c] || String(c); }
  function bandLabel(d, b) { var s = L(d).band || {}; return s[b] || String(b); }
  function memberLabel(d, h, id) {
    var s = L(d).members || {};
    if (s[id]) return s[id];
    var tail = String(id).split(':').pop();
    return h === 'rooms' ? 'Unlisted pad #' + tail : h === 'gangs' ? 'Gang ' + tail : h === 'markets' ? 'Market #' + tail : String(id);
  }
  function iconOf(label) { var m = /^(\S+)\s/.exec(String(label)); return m && !/[A-Za-z0-9]/.test(m[1]) ? m[1] : ''; }
  function plainOf(label) { return iconOf(label) ? String(label).replace(/^\S+\s/, '') : String(label); }

  // ── data ──
  /** players.src rows -> [{key, paid, taken, net, n, cats: {cat: {paid, taken, n}}}] */
  function bySource(players) {
    var m = {};
    ((players && players.src) || []).forEach(function (r) {
      var k = r[0], o = m[k] || (m[k] = { key: k, paid: 0, taken: 0, net: 0, n: 0, cats: {} });
      var c = o.cats[r[1]] || (o.cats[r[1]] = { paid: 0, taken: 0, n: 0 });
      o.paid += num(r[2]); o.taken += num(r[3]); o.n += num(r[4]);
      c.paid += num(r[2]); c.taken += num(r[3]); c.n += num(r[4]);
    });
    return Object.keys(m).map(function (k) { m[k].net = m[k].paid - m[k].taken; return m[k]; });
  }
  function byAbsNet(a, b) { return Math.abs(b.net) - Math.abs(a.net) || (b.paid + b.taken) - (a.paid + a.taken) || (a.key < b.key ? -1 : 1); }
  function catsOf(o) {
    return Object.keys(o.cats).map(function (c) { var x = o.cats[c]; return { key: c, paid: x.paid, taken: x.taken, net: x.paid - x.taken, n: x.n }; }).sort(byAbsNet);
  }
  function canonIdx(k) { var i = CANON.indexOf(k); return i < 0 ? CANON.length : i; }
  function holderIdx(k) { var i = ORDER.indexOf(k); return i < 0 ? ORDER.length : i; }
  function rowsInOut(rows) {
    var s = { in: 0, out: 0 };
    (rows || []).forEach(function (r) { s.in += num(r[4]); s.out += num(r[5]); });
    return s;
  }
  function tot(players) { return (players && players.tot) || { paid: 0, taken: 0, net: 0, staking: 0, treasury: 0, within_moved: 0, minted_to_wallets: 0 }; }
  function missingText(cov) { var m = (cov && cov.missing) || []; return m.length ? m.join(', ') : 'a family'; }

  // ── the retry while older days compute ──
  // the note under the tiles: staking and the Treasury payout are holders too, shown apart (their own tiles)
  var TILES_NOTE = 'Paid, Taken and Net count what moved between players (wallets, stashes, escrow) and every source; staking and the ' +
    'Treasury payout are shown apart, and moves between players are left out.';
  function daysOf(d) { return d && d.days ? d.days.map(function (x) { return x.day; }).join(',') : null; }
  /** What a fetch does to the page: 'render' (the first answer / a range the owner picked), 'message' (a retry with the same days:
   *  only the message line - whatever the owner opened, scrolled or toggled stays as it is), 'keep' (a retry that brought other
   *  days: redraw, then reopen the open rows and restore the scroll). `prev` = what the page shows, null unless this is a retry. */
  function retryAction(prev, next) {
    if (!prev) return 'render';
    return daysOf(prev) === daysOf(next) ? 'message' : 'keep';
  }
  /** The view state a redraw would lose: the open detail rows (their ids) and where each table / detail box is scrolled. */
  function viewState(doc) {
    var each = function (sel, f) { return Array.prototype.map.call(doc.querySelectorAll(sel), f); };
    return {
      open: each('.ef-x[aria-expanded="true"]', function (b) { return b.getAttribute('aria-controls'); }).filter(Boolean),
      tables: each('.ef-tbl', function (t) { return [t.scrollLeft || 0, t.scrollTop || 0]; }),
      details: each('.ef-subrow:not([hidden]) .ef-detail', function (x) {
        var row = x.closest ? x.closest('.ef-subrow') : null;
        return [row ? row.id : '', x.scrollLeft || 0];
      }).filter(function (p) { return p[0] && p[1]; })
    };
  }
  /** After a redraw: reopen the rows that are still there (through `toggle`, as a click would) and put the scroll back. */
  function restoreView(doc, v, toggle) {
    if (!v) return;
    (v.open || []).forEach(function (id) {
      var b = doc.querySelector('.ef-x[aria-controls="' + String(id).replace(/["\\]/g, '') + '"]');
      if (b && b.getAttribute('aria-expanded') !== 'true') toggle(b);
    });
    Array.prototype.forEach.call(doc.querySelectorAll('.ef-tbl'), function (t, i) {
      var s = (v.tables || [])[i];
      if (s) { t.scrollLeft = s[0]; t.scrollTop = s[1]; }
    });
    (v.details || []).forEach(function (p) {
      var row = doc.getElementById(p[0]), x = row && row.querySelector('.ef-detail');
      if (x) x.scrollLeft = p[1];
    });
  }

  // ── shared bits ──
  function xbtn(id, text, extra) {
    return '<button type="button" class="ef-x" aria-expanded="false" aria-controls="' + id + '"' + (extra || '') + '><span class="ef-chev" aria-hidden="true"></span>' + esc(text) + '</button>';
  }
  function subRow(id, cols, html) {
    return '<tr class="ef-subrow" id="' + id + '" hidden><td colspan="' + cols + '"><div class="ef-detail">' + html + '</div></td></tr>';
  }
  function td(v, cls) { return '<td class="num' + (cls ? ' ' + cls : '') + '">' + v + '</td>'; }
  function mini(label, head, body) {
    return '<table class="ef-mini" data-nofilter aria-label="' + esc(label) + '"><thead><tr>' + head.map(function (h, i) {
      return '<th scope="col"' + (i ? ' class="num"' : '') + '>' + esc(h) + '</th>';
    }).join('') + '</tr></thead><tbody>' + body + '</tbody></table>';
  }
  /** The Residual cell (rc: a day's or the range's recon): R, amber only when Unexplained is over the line - a residual the
   *  website's queues in flight explain (chips at a casino table across midnight, a claim) is plain, with the queues named under it */
  function residualCell(rc, full, cov, fullDays) {
    var R = (rc || {}).residual;
    if (!full || R === null || R === undefined) return '<td class="num ef-na" title="before the cutover of ' + esc(missingText(cov)) + '">n/a (before cutover)</td>';
    var note = inflightNote(rc, fullDays);
    return '<td class="num' + (amber(unexplainedOf(rc), fullDays) ? ' ef-amber' : '') + '">' + sgn(R) + (note ? '<small class="ef-why">' + note + '</small>' : '') + '</td>';
  }

  // ── 1. the message line ──
  /** `clipped` (optional): the most days a range may have, when the page cut the asked range down to it */
  function message(d, clipped) {
    if (!d || !d.days) return '';
    if (!d.days.length) return 'New York days · nothing to show: the range starts after today.';
    var last = d.days[d.days.length - 1];
    var s = 'New York days · ' + d.days[0].day + ' to ' + last.day + (last.partial ? ' · today so far' : '');
    if (clipped) s += ' · clipped to ' + clipped + ' days';
    if (d.pending && d.pending.length) s += ' · computing ' + d.pending.length + ' older day' + (d.pending.length === 1 ? '' : 's') + ', refresh in a minute';
    return s;
  }

  // ── 2. totals ──
  function tiles(d) {
    var r = d.range || {}, t = tot(r.players), rc = r.recon || {};
    var out = [];
    function tile(k, v, sub, cls) { out.push('<div' + (cls ? ' class="' + cls + '"' : '') + '><b>' + esc(k) + '</b><span>' + v + '</span>' + (sub ? '<small class="ef-sub">' + sub + '</small>' : '') + '</div>'); }
    tile('Net to players', sgn(t.net), 'Paid − Taken');
    tile('Paid', fmt(t.paid), 'from sources to players');
    tile('Taken', fmt(t.taken), 'from players to sources');
    tile('Minted (Fed + card donations)', fmt(rc.mints), 'card donations (minted) ' + fmt(t.minted_to_wallets));
    tile('Burned', fmt(rc.burns));
    tile('Staking net', sgn(t.staking), 'stashes ⇄ the capital vaults');
    tile('Treasury payout', sgn(t.treasury), 'the stakers\' share');
    var full = r.full_days || 0, days = r.days || 0;
    if (rc.residual === null || rc.residual === undefined) {
      var notFull = days - full;
      tile('Residual', 'n/a', days ? notFull + ' of ' + days + ' day' + (days === 1 ? '' : 's') + ' before the cutover of ' + esc(missingText(r.coverage)) : 'no days', 'ef-na');
    } else {
      var note = inflightNote(rc, full);
      tile('Residual', sgn(rc.residual), 'unexplained after the website\'s queues ' + sgn(rc.unexplained_site) + (note ? ' · ' + note : ''), amber(unexplainedOf(rc), full) ? 'ef-amber' : '');
    }
    return out.join('');
  }

  // ── 3. per day: the chart ──
  /** -> {svg, legend, tips: [html per day]} for a host `width` px wide; mode "net" | "gross" */
  function chart(d, mode, width) {
    var days = d.days || [];
    var W = Math.max(280, Math.round(num(width) || 640));
    var phone = W < 640;
    var H = phone ? 220 : 280, PL = phone ? 36 : 56, PR = phone ? 4 : 8, PT = 10, PB = 24;
    var n = days.length;
    if (!n) return { svg: '<p class="adm-help">No days in this range.</p>', legend: '', tips: [] };
    var series = [], perDay = [], tips = [];
    if (mode === 'gross') {
      series = [{ key: 'paid', cls: 'paid', label: 'Paid to players' }, { key: 'taken', cls: 'taken', label: 'Taken from players' }];
      days.forEach(function (x) {
        var t = tot(x.players);
        perDay.push({ pos: [{ s: series[0], v: t.paid }], neg: [{ s: series[1], v: -t.taken }], net: t.net });
      });
    } else {
      // the range's sources by the size of their daily nets; the top six get a colour, in CANON order
      var weight = {}, nets = days.map(function (x) {
        var m = {};
        bySource(x.players).forEach(function (o) { m[o.key] = o.net; weight[o.key] = (weight[o.key] || 0) + Math.abs(o.net); });
        return m;
      });
      var keys = Object.keys(weight).filter(function (k) { return weight[k] > 0; })
        .sort(function (a, b) { return weight[b] - weight[a] || (a < b ? -1 : 1); });
      var top = keys.slice(0, TOP).sort(function (a, b) { return canonIdx(a) - canonIdx(b) || (a < b ? -1 : 1); });
      var rest = keys.slice(TOP);
      series = top.map(function (k, i) { return { key: k, cls: String(i + 1), label: srcLabel(d, k) }; });
      var others = { key: '_others', cls: '7', label: 'Others' + (rest.length ? ' (' + rest.length + ')' : '') };
      if (rest.length) series.push(others);
      nets.forEach(function (m, i) {
        var pos = [], neg = [], op = 0, on = 0;
        series.forEach(function (s) { if (s === others) return; var v = num(m[s.key]); if (v > 0) pos.push({ s: s, v: v }); else if (v < 0) neg.push({ s: s, v: v }); });
        rest.forEach(function (k) { var v = num(m[k]); if (v > 0) op += v; else on += v; });
        if (op) pos.push({ s: others, v: op });
        if (on) neg.push({ s: others, v: on });
        perDay.push({ pos: pos, neg: neg, net: tot(days[i].players).net, all: m });
      });
    }
    // the scale: clean ticks around every stack and the net line
    var hi = 0, lo = 0;
    perDay.forEach(function (p) {
      var a = 0, b = 0;
      p.pos.forEach(function (x) { a += x.v; }); p.neg.forEach(function (x) { b += x.v; });
      hi = Math.max(hi, a, p.net); lo = Math.min(lo, b, p.net);
    });
    if (hi === lo) hi = lo + 1;
    var step = niceStep((hi - lo) / (phone ? 4 : 5));
    hi = Math.ceil(hi / step) * step; lo = Math.floor(lo / step) * step;
    var plotH = H - PT - PB, plotW = W - PL - PR;
    var y = function (v) { return PT + plotH * (hi - v) / (hi - lo); };
    var slot = plotW / n;
    var bw = Math.max(3, Math.min(24, slot - 2));      // at most 24 px, never under 3 px (90 days on a phone)
    var cx = function (i) { return PL + slot * (i + 0.5); };
    var o = [];
    var title = mode === 'gross' ? 'Paid to players and taken from them, per day' : 'Net to players by source, per day';
    o.push('<svg class="ef-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="group" aria-labelledby="efChartTitle efChartDesc">');
    o.push('<title id="efChartTitle">' + esc(title) + '</title>');
    var rt = tot((d.range || {}).players);
    o.push('<desc id="efChartDesc">' + esc(n + ' New York day' + (n === 1 ? '' : 's') + ' from ' + days[0].day + ' to ' + days[n - 1].day +
      '. Net to players over the range ' + sgn(rt.net) + ' PAT. The players table below has every number.') + '</desc>');
    // grid + the zero line + the y labels
    for (var v = lo; v <= hi + step / 2; v += step) {
      var yy = r1(y(v));
      o.push('<line class="' + (Math.abs(v) < step / 2 ? 'ef-zero' : 'ef-grid') + '" x1="' + PL + '" x2="' + (W - PR) + '" y1="' + yy + '" y2="' + yy + '"/>');
      o.push('<text class="ef-axis" x="' + (PL - 6) + '" y="' + r1(yy + 4) + '" text-anchor="end">' + esc(Math.abs(v) < step / 2 ? '0' : short(v)) + '</text>');
    }
    // the days
    days.forEach(function (x, i) {
      var p = perDay[i], left = r1(cx(i) - bw / 2), lines = [];
      var label = mmdd(x.day) + (x.partial ? ' (so far)' : '');
      o.push('<g class="ef-day" tabindex="0" data-i="' + i + '" role="img" aria-label="' + esc(dayAria(d, x, p, mode)) + '">');
      o.push('<rect class="ef-hit" x="' + r1(PL + slot * i) + '" y="' + PT + '" width="' + r1(slot) + '" height="' + plotH + '"/>');
      o.push('<g' + (x.partial ? ' opacity=".5"' : '') + '>');
      [p.pos, p.neg].forEach(function (stack) {
        var acc = 0;
        stack.forEach(function (seg, k) {
          var a = y(acc), b = y(acc + seg.v);
          acc += seg.v;
          var top = Math.min(a, b), bot = Math.max(a, b), up = seg.v > 0;
          // 2 px of surface between touching segments; the outermost one gets the rounded data end
          if (k > 0) { if (up) bot -= 1; else top += 1; }
          if (k < stack.length - 1) { if (up) top += 1; else bot -= 1; }
          if (bot - top < 0.5) return;
          o.push('<path class="ef-f' + seg.s.cls + '" d="' + bar(left, bw, top, bot, k === stack.length - 1 ? (up ? 'top' : 'bottom') : '') + '"/>');
        });
      });
      o.push('</g></g>');
      lines.push('<b>' + esc(label) + '</b>');
      lines.push('<span>Net to players <b>' + sgn(p.net) + '</b></span>');
      if (mode === 'gross') {
        lines.push('<span><i class="ef-sw ef-bpaid"></i>Paid ' + fmt(tot(x.players).paid) + '</span>');
        lines.push('<span><i class="ef-sw ef-btaken"></i>Taken ' + fmt(tot(x.players).taken) + '</span>');
      } else {
        var ks = Object.keys(p.all).filter(function (k) { return Math.round(p.all[k]); }).sort(function (a, b) { return p.all[b] - p.all[a]; });
        ks.forEach(function (k) {
          var s = series.filter(function (q) { return q.key === k; })[0] || series.filter(function (q) { return q.key === '_others'; })[0];
          lines.push('<span>' + (s ? '<i class="ef-sw ef-b' + s.cls + '"></i>' : '') + esc(srcLabel(d, k)) + ' ' + sgn(p.all[k]) + '</span>');
        });
      }
      if (x.coverage && !x.coverage.full) lines.push('<span class="ef-na">before the cutover of ' + esc(missingText(x.coverage)) + '</span>');
      tips.push(lines.join(''));
    });
    // the net line (2 px) with its dots, over the bars
    var dpath = perDay.map(function (p, i) { return (i ? 'L' : 'M') + r1(cx(i)) + ' ' + r1(y(p.net)); }).join(' ');
    o.push('<path class="ef-netline" d="' + dpath + '"/>');
    var rad = slot >= 12 ? 4 : 2;
    if (slot >= 6) perDay.forEach(function (p, i) {
      o.push('<circle class="ef-netdot' + (rad > 2 ? ' ring' : '') + '"' + (days[i].partial ? ' opacity=".5"' : '') + ' cx="' + r1(cx(i)) + '" cy="' + r1(y(p.net)) + '" r="' + rad + '"/>');
    });
    // x labels: every day up to a week, else every 7th day counted back from the last (every 14th / 21st... when 7 days
    // are narrower than a label, e.g. 90 days on a phone)
    var every = n > 7 ? 7 * Math.max(1, Math.ceil(44 / (7 * slot))) : 1;
    days.forEach(function (x, i) {
      if ((n - 1 - i) % every !== 0) return;
      o.push('<text class="ef-axis" x="' + r1(cx(i)) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(mmdd(x.day)) + '</text>');
    });
    o.push('</svg>');
    var legend = series.map(function (s) { return '<li><i class="ef-sw ef-b' + s.cls + '"></i>' + esc(s.label) + '</li>'; }).join('') +
      '<li><i class="ef-sw ef-line"></i>Net to players</li>';
    return { svg: o.join(''), legend: legend, tips: tips };
  }
  function dayAria(d, x, p, mode) {
    var s = x.day + (x.partial ? ' (so far)' : '') + ': net to players ' + sgn(p.net);
    if (mode === 'gross') return s + ', paid ' + fmt(tot(x.players).paid) + ', taken ' + fmt(tot(x.players).taken);
    var ks = Object.keys(p.all || {}).filter(function (k) { return Math.round(p.all[k]); }).sort(function (a, b) { return Math.abs(p.all[b]) - Math.abs(p.all[a]); }).slice(0, 4);
    return s + (ks.length ? '; ' + ks.map(function (k) { return plainOf(srcLabel(d, k)) + ' ' + sgn(p.all[k]); }).join(', ') : '');
  }
  function niceStep(raw) {
    if (!(raw > 0)) return 1;
    var p = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10)), f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }
  function r1(v) { return Math.round(v * 10) / 10; }
  /** a bar from top to bottom, x..x+w, rounded (4 px) at its data end ("top" / "bottom") */
  function bar(x, w, top, bot, end) {
    var h = bot - top, r = end ? Math.min(4, w / 2, h) : 0;
    var X = r1(x), X2 = r1(x + w), T = r1(top), B = r1(bot), R = r1(r);
    if (!R) return 'M' + X + ' ' + T + 'H' + X2 + 'V' + B + 'H' + X + 'Z';
    if (end === 'top') return 'M' + X + ' ' + B + 'V' + r1(top + r) + 'Q' + X + ' ' + T + ' ' + r1(x + r) + ' ' + T + 'H' + r1(x + w - r) + 'Q' + X2 + ' ' + T + ' ' + X2 + ' ' + r1(top + r) + 'V' + B + 'Z';
    return 'M' + X + ' ' + T + 'H' + X2 + 'V' + r1(bot - r) + 'Q' + X2 + ' ' + B + ' ' + r1(x + w - r) + ' ' + B + 'H' + r1(x + r) + 'Q' + X + ' ' + B + ' ' + X + ' ' + r1(bot - r) + 'Z';
  }

  // ── 4. players table ──
  function dayDetail(d, x) {
    var h = [], srcs = bySource(x.players).sort(byAbsNet), p = x.players || {};
    var body = srcs.map(function (o) {
      return '<tr class="ef-grp"><th scope="row">' + esc(srcLabel(d, o.key)) + '</th>' + td(fmt(o.paid)) + td(fmt(o.taken)) + td(sgn(o.net), signClass(o.net)) + '</tr>' +
        catsOf(o).map(function (c) { return '<tr><td class="ef-ind">' + esc(catLabel(d, c.key)) + '</td>' + td(fmt(c.paid)) + td(fmt(c.taken)) + td(sgn(c.net), signClass(c.net)) + '</tr>'; }).join('');
    }).join('');
    var st = p.staking || { in: 0, out: 0, by: {} }, tr = p.treasury || { in: 0, by: {} };
    if (num(st.in) || num(st.out)) {
      body += '<tr class="ef-grp"><th scope="row">📈 Staking</th>' + td(fmt(st.in)) + td(fmt(st.out)) + td(sgn(num(st.in) - num(st.out)), signClass(num(st.in) - num(st.out))) + '</tr>' + byNames(st.by);
    }
    if (num(tr.in)) body += '<tr class="ef-grp"><th scope="row">🏦 Treasury payout</th>' + td(fmt(Math.max(0, tr.in))) + td('—') + td(sgn(tr.in), signClass(tr.in)) + '</tr>' + byNames(tr.by);
    h.push(body ? mini('Sources and categories', ['Source · category', 'Paid', 'Taken', 'Net'], body) : '<p class="adm-help">No source paid players or took from them this day.</p>');
    var within = (p.within || []).slice().sort(function (a, b) { return (num(b[2]) + num(b[3])) - (num(a[2]) + num(a[3])); });   // [cat, band, cr, dr, n]
    if (within.length) {
      var bands = {};
      within.forEach(function (r) { (bands[r[1]] = bands[r[1]] || []).push(r); });
      var wb = ['p2p', 'escrow', 'stash'].concat(Object.keys(bands).filter(function (b) { return ['p2p', 'escrow', 'stash'].indexOf(b) < 0; }))
        .filter(function (b) { return bands[b]; }).map(function (b) {
          return '<tr class="ef-grp"><th scope="row" colspan="3">' + esc(bandLabel(d, b)) + '</th></tr>' + bands[b].map(function (r) {
            return '<tr><td class="ef-ind">' + esc(catLabel(d, r[0])) + '</td>' + td(fmt(r[2])) + td(fmt(r[3])) + '</tr>';
          }).join('');
        }).join('');
      h.push(mini('Within players', ['Within players', 'To wallets', 'From wallets'], wb));
    }
    h.push(reconBits(d, x));
    return h.join('');
  }
  function byNames(by) {
    return Object.keys(by || {}).sort(function (a, b) { return Math.abs(by[b]) - Math.abs(by[a]); }).map(function (k) {
      return '<tr><td class="ef-ind">' + esc(k) + '</td>' + td(by[k] > 0 ? fmt(by[k]) : '—') + td(by[k] < 0 ? fmt(-by[k]) : '—') + td(sgn(by[k]), signClass(by[k])) + '</tr>';
    }).join('');
  }
  function reconBits(d, x) {
    var rc = x.recon;
    if (!rc) return '';
    var parts = [];
    if (x.coverage && !x.coverage.full) parts.push('Residual n/a: before the cutover of ' + esc(missingText(x.coverage)) + ' (the wallet side is shown).');
    else {
      var f = rc.inflight_site || {}, fp = f.parts || {};
      // the one amber rule, on Unexplained = R + the website's queues (the day's Residual cell is amber on it too; Pepe's card ambers
      // it, with Pepe's own queues, under "Unexplained")
      parts.push('Residual ' + sgn(rc.residual) + '. Website queues in flight ' + sgn(f.delta) + ' (' +
        partKeys(fp).map(function (k) { return partLabel(k) + ' ' + sgn(fp[k]); }).join(', ') + '). Unexplained ' + ambered(rc.unexplained_site, 1) + '.');
    }
    (rc.by_cat || []).forEach(function (r) {
      parts.push(esc(catLabel(d, r[0])) + ': wallet ' + sgn(r[1]) + ', holders ' + sgn(r[2]) + ', vaults ' + sgn(r[3]) + ', difference ' + sgn(r[4]) +
        ((L(d).meaning || {})[r[0]] ? ' (usually ' + esc(L(d).meaning[r[0]]) + ')' : '') + '.');
    });
    if (rc.unclassified && rc.unclassified.n) parts.push('Unclassified wallet rows: ' + fmt(rc.unclassified.n) + '.');
    if (rc.unmapped_flows && rc.unmapped_flows.n) parts.push('Unmapped flow names: ' + fmt(rc.unmapped_flows.n) + ' (' + fmt(rc.unmapped_flows.amount) + ' PAT).');
    return '<p class="ef-dl">' + parts.join(' ') + '</p>';
  }
  /** -> {body, foot} */
  function playersTable(d) {
    var days = (d.days || []).slice().reverse();
    if (!days.length) return { body: '<tr><td colspan="8" class="empty">No days in this range.</td></tr>', foot: '' };
    var body = days.map(function (x) {
      var t = tot(x.players), id = 'efPd-' + x.day, rc = x.recon || {};
      var full = !x.coverage || x.coverage.full;
      return '<tr class="ef-row">' + '<th scope="row">' + xbtn(id, x.day + (x.partial ? ' (so far)' : '')) + '</th>' +
        td(fmt(t.paid)) + td(fmt(t.taken)) + td(sgn(t.net), signClass(t.net)) + td(sgn(t.staking)) + td(sgn(t.treasury)) + td(fmt(t.within_moved)) +
        residualCell(rc, full, x.coverage, 1) + '</tr>' + subRow(id, 8, dayDetail(d, x));
    }).join('');
    var r = d.range || {}, t = tot(r.players), rc = r.recon || {};
    var foot = '<tr><th scope="row">' + esc((r.days || days.length) + ' day' + ((r.days || days.length) === 1 ? '' : 's')) + '</th>' + td(fmt(t.paid)) + td(fmt(t.taken)) +
      td(sgn(t.net), signClass(t.net)) + td(sgn(t.staking)) + td(sgn(t.treasury)) + td(fmt(t.within_moved)) +
      residualCell(rc, rc.residual !== null && rc.residual !== undefined, r.coverage, r.full_days) + '</tr>';
    return { body: body, foot: foot };
  }

  // ── 5. by source ──
  function sourcesTable(d) {
    var r = d.range || {}, srcs = bySource(r.players).sort(byAbsNet), V = r.vaults || {}, p = r.players || {};
    if (!srcs.length && !p.staking) return '<tr><td colspan="5" class="empty">No source paid players or took from them in this range.</td></tr>';
    var out = srcs.map(function (o) {
      var id = 'efSrc-' + o.key, cats = catsOf(o);
      var topc = cats.slice(0, 3).map(function (c) { return esc(plainOf(catLabel(d, c.key))) + ' ' + sshort(c.net); }).join(' · ');
      var det = mini('Categories', ['Category', 'Paid', 'Taken', 'Net'], cats.map(function (c) {
        return '<tr><td>' + esc(catLabel(d, c.key)) + '</td>' + td(fmt(c.paid)) + td(fmt(c.taken)) + td(sgn(c.net), signClass(c.net)) + '</tr>';
      }).join(''));
      var mem = V[o.key] && V[o.key].members;
      if (GROUPS[o.key] && mem && Object.keys(mem).length) det += membersTable(d, o.key, mem);
      return '<tr class="ef-row"><th scope="row">' + xbtn(id, srcLabel(d, o.key)) + '</th>' + td(fmt(o.paid)) + td(fmt(o.taken)) + td(sgn(o.net), signClass(o.net)) +
        '<td class="ef-topc">' + topc + '</td></tr>' + subRow(id, 5, det);
    });
    var st = p.staking || { in: 0, out: 0, by: {} }, tr = p.treasury || { in: 0, by: {} };
    var stNet = num(st.in) - num(st.out);
    out.push('<tr class="ef-row ef-aside"><th scope="row">' + xbtn('efSrc-_staking', '📈 Staking') + '</th>' + td(fmt(st.in)) + td(fmt(st.out)) + td(sgn(stNet), signClass(stNet)) +
      '<td class="ef-topc">stashes ⇄ the capital vaults</td></tr>' + subRow('efSrc-_staking', 5, mini('Staking', ['Move', 'To players', 'From players', 'Net'], byNames(st.by) || '<tr><td colspan="4" class="empty">None.</td></tr>')));
    out.push('<tr class="ef-row ef-aside"><th scope="row">' + xbtn('efSrc-_treasury', '🏦 Treasury payout') + '</th>' + td(fmt(Math.max(0, num(tr.in)))) + td('—') + td(sgn(tr.in), signClass(tr.in)) +
      '<td class="ef-topc">the stakers\' share</td></tr>' + subRow('efSrc-_treasury', 5, mini('Treasury payout', ['Move', 'To players', 'From players', 'Net'], byNames(tr.by) || '<tr><td colspan="4" class="empty">None.</td></tr>')));
    var t = tot(p);
    out.push('<tr class="ef-total"><th scope="row">All sources</th>' + td(fmt(t.paid)) + td(fmt(t.taken)) + td(sgn(t.net), signClass(t.net)) +
      '<td class="ef-topc">with staking and the Treasury payout ' + sgn(num(t.net) + num(t.staking) + num(t.treasury)) + '</td></tr>');
    return out.join('');
  }
  function membersTable(d, h, mem) {
    var ids = Object.keys(mem).sort(function (a, b) { return (num(mem[b].in) + num(mem[b].out)) - (num(mem[a].in) + num(mem[a].out)) || (a < b ? -1 : 1); });
    return mini(GROUPS[h] + 's', [GROUPS[h], 'Open', 'In', 'Out', 'Close'], ids.map(function (id) {
      var m = mem[id];
      return '<tr><td>' + esc(memberLabel(d, h, id)) + '</td>' + td(fmt(m.open)) + td(fmt(m.in)) + td(fmt(m.out)) + td(fmt(m.close)) + '</tr>';
    }).join(''));
  }

  // ── 6. the flow diagram + between vaults ──
  /** -> {svg, key} for a host `width` px wide; mode "net" | "gross". Vertical under 640 px. */
  function diagram(d, mode, width) {
    var W = Math.max(280, Math.round(num(width) || 640)), vert = W < 640;
    var srcs = bySource((d.range || {}).players);
    var left = [], right = [];
    srcs.forEach(function (o) {
      if (mode === 'gross') { if (o.paid > 0) left.push({ key: o.key, v: o.paid }); if (o.taken > 0) right.push({ key: o.key, v: o.taken }); }
      else if (o.net > 0) left.push({ key: o.key, v: o.net });
      else if (o.net < 0) right.push({ key: o.key, v: -o.net });
    });
    var cut = vert ? 0.03 : 0.01;
    left = mergeSmall(d, left, cut); right = mergeSmall(d, right, cut);
    var TL = sumV(left), TR = sumV(right);
    if (!TL && !TR) return { svg: '<p class="adm-help">Nothing moved between players and the sources in this range.</p>', key: '' };
    var t = tot((d.range || {}).players);
    var mid = mode === 'gross' ? 'paid ' + short(t.paid) + ' · taken ' + short(t.taken) : 'net ' + sshort(t.net);
    return vert ? vDiagram(d, left, right, TL, TR, W, mid, mode) : hDiagram(d, left, right, TL, TR, W, mid, mode);
  }
  function nodeTitle(x) { return x.title ? x.title + ' - ' + fmt(x.v) + ' in all' : plainOf(x.label) + ': ' + fmt(x.v); }
  function sumV(a) { return a.reduce(function (s, x) { return s + x.v; }, 0); }
  function mergeSmall(d, side, cut) {
    var total = sumV(side), keep = [], small = [];
    side.sort(function (a, b) { return b.v - a.v || (a.key < b.key ? -1 : 1); }).forEach(function (x) { (total && x.v / total < cut ? small : keep).push(x); });
    keep.forEach(function (x) { x.label = srcLabel(d, x.key); });
    if (small.length === 1) { small[0].label = srcLabel(d, small[0].key); keep.push(small[0]); }
    else if (small.length) keep.push({ key: '_others', v: sumV(small), label: '… Others (' + small.length + ')', title: 'Others (' + small.length + '): ' + small.map(function (x) { return plainOf(srcLabel(d, x.key)) + ' ' + fmt(x.v); }).join(', ') });
    return keep;
  }
  function ribbonH(x1, a0, a1, x2, b0, b1) {
    var m = r1((x1 + x2) / 2);
    return 'M' + r1(x1) + ' ' + r1(a0) + 'C' + m + ' ' + r1(a0) + ' ' + m + ' ' + r1(b0) + ' ' + r1(x2) + ' ' + r1(b0) + 'L' + r1(x2) + ' ' + r1(b1) +
      'C' + m + ' ' + r1(b1) + ' ' + m + ' ' + r1(a1) + ' ' + r1(x1) + ' ' + r1(a1) + 'Z';
  }
  function ribbonV(y1, a0, a1, y2, b0, b1) {
    var m = r1((y1 + y2) / 2);
    return 'M' + r1(a0) + ' ' + r1(y1) + 'C' + r1(a0) + ' ' + m + ' ' + r1(b0) + ' ' + m + ' ' + r1(b0) + ' ' + r1(y2) + 'L' + r1(b1) + ' ' + r1(y2) +
      'C' + r1(b1) + ' ' + m + ' ' + r1(a1) + ' ' + m + ' ' + r1(a1) + ' ' + r1(y1) + 'Z';
  }
  function clip(s, px, fs) { var max = Math.max(4, Math.floor(px / (fs * 0.6))); s = String(s); return s.length > max ? s.slice(0, max - 1) + '…' : s; }
  function svgOpen(W, H, mode) {
    var title = mode === 'gross' ? 'Paid to players and taken from them, by source' : 'Net to players by source';
    return '<svg class="ef-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="img" aria-labelledby="efDiaTitle efDiaDesc">' +
      '<title id="efDiaTitle">' + esc(title) + '</title>';
  }
  function diaDesc(left, right, mode) {
    var f = function (x) { return plainOf(x.label) + ' ' + fmt(x.v); };
    return '<desc id="efDiaDesc">' + esc((mode === 'gross' ? 'Paid to players: ' : 'Paid players more than they took: ') + (left.map(f).join(', ') || 'none') + '. ' +
      (mode === 'gross' ? 'Taken from players: ' : 'Took more than they paid: ') + (right.map(f).join(', ') || 'none') + '.') + '</desc>';
  }
  function hDiagram(d, left, right, TL, TR, W, mid, mode) {
    var NW = 12, GAP = 6, SLOT = 18, FS = 12, LW = Math.min(280, Math.round(W * 0.3));
    var xL = LW, xR = W - LW - NW, xP = Math.round(W / 2 - NW / 2), PT = 34;
    var k = 300 / Math.max(TL, TR);
    function stack(side) {
      var yc = PT;
      return side.map(function (x) {
        var h = Math.max(2, x.v * k), top = yc + Math.max(0, (SLOT - h) / 2);
        yc += Math.max(h, SLOT) + GAP;
        return { x: x, top: top, h: h, end: yc };
      });
    }
    var A = stack(left), B = stack(right);
    var hA = A.reduce(function (s, n) { return s + n.h; }, 0), hB = B.reduce(function (s, n) { return s + n.h; }, 0);
    var colH = Math.max(A.length ? A[A.length - 1].end : PT, B.length ? B[B.length - 1].end : PT) - PT;
    var pH = Math.max(hA, hB), pTop = PT + Math.max(0, (colH - pH) / 2);
    var H = Math.round(Math.max(PT + colH, pTop + pH) + 14);
    var o = [svgOpen(W, H, mode), diaDesc(left, right, mode)];
    var pa = pTop, pb = pTop;
    A.forEach(function (n) { o.push('<path class="ef-rib in" d="' + ribbonH(xL + NW, n.top, n.top + n.h, xP, pa, pa + n.h) + '"/>'); pa += n.h; });
    B.forEach(function (n) { o.push('<path class="ef-rib out" d="' + ribbonH(xP + NW, pb, pb + n.h, xR, n.top, n.top + n.h) + '"/>'); pb += n.h; });
    A.forEach(function (n) {
      o.push('<rect class="ef-node in" x="' + xL + '" y="' + r1(n.top) + '" width="' + NW + '" height="' + r1(n.h) + '"><title>' + esc(nodeTitle(n.x)) + '</title></rect>');
      o.push('<text class="ef-lbl" x="' + (xL - 8) + '" y="' + r1(n.top + n.h / 2 + 4) + '" text-anchor="end">' + esc(clip(n.x.label, LW - 48, FS)) + ' <tspan class="ef-lblv">' + esc(short(n.x.v)) + '</tspan></text>');
    });
    B.forEach(function (n) {
      o.push('<rect class="ef-node out" x="' + xR + '" y="' + r1(n.top) + '" width="' + NW + '" height="' + r1(n.h) + '"><title>' + esc(nodeTitle(n.x)) + '</title></rect>');
      o.push('<text class="ef-lbl" x="' + (xR + NW + 8) + '" y="' + r1(n.top + n.h / 2 + 4) + '">' + esc(clip(n.x.label, LW - 48, FS)) + ' <tspan class="ef-lblv">' + esc(short(n.x.v)) + '</tspan></text>');
    });
    o.push('<rect class="ef-node players" x="' + xP + '" y="' + r1(pTop) + '" width="' + NW + '" height="' + r1(Math.max(2, pH)) + '"/>');
    o.push('<text class="ef-lbl strong" x="' + (xP + NW / 2) + '" y="14" text-anchor="middle">👛 Players · ' + esc(mid) + '</text>');
    o.push('<text class="ef-axis" x="' + (xP + NW / 2) + '" y="28" text-anchor="middle">wallets · stashes · escrow</text>');
    o.push('<text class="ef-axis" x="0" y="14">' + (mode === 'gross' ? 'Paid to players' : 'Paid more than they took') + '</text>');
    o.push('<text class="ef-axis" x="' + W + '" y="14" text-anchor="end">' + (mode === 'gross' ? 'Taken from players' : 'Took more than they paid') + '</text>');
    o.push('</svg>');
    return { svg: o.join(''), key: '' };
  }
  function vDiagram(d, left, right, TL, TR, W, mid, mode) {
    var PAD = 8, GAP = 3, NH = 10, RIB = 70, FS = 11;
    var avail = W - 2 * PAD;
    var k = (avail - GAP * Math.max(0, Math.max(left.length, right.length) - 1)) / Math.max(TL, TR);
    function row(side) {
      var widths = side.map(function (x) { return Math.max(2, x.v * k); });
      var total = widths.reduce(function (s, w) { return s + w; }, 0) + GAP * Math.max(0, side.length - 1);
      var xc = PAD + (avail - total) / 2;
      return side.map(function (x, i) { var n = { x: x, left: xc, w: widths[i] }; xc += widths[i] + GAP; return n; });
    }
    var A = row(left), B = row(right);
    var wA = A.reduce(function (s, n) { return s + n.w; }, 0), wB = B.reduce(function (s, n) { return s + n.w; }, 0);
    var pW = Math.max(wA, wB, 2), pLeft = PAD + (avail - pW) / 2;
    var yA = 22, yP = yA + NH + RIB, PH = 22, yB = yP + PH + RIB, H = yB + NH + 22;
    var o = [svgOpen(W, H, mode), diaDesc(left, right, mode)];
    var pa = pLeft, pb = pLeft;
    A.forEach(function (n) { o.push('<path class="ef-rib in" d="' + ribbonV(yA + NH, n.left, n.left + n.w, yP, pa, pa + n.w) + '"/>'); pa += n.w; });
    B.forEach(function (n) { o.push('<path class="ef-rib out" d="' + ribbonV(yP + PH, pb, pb + n.w, yB, n.left, n.left + n.w) + '"/>'); pb += n.w; });
    function nodes(list, yy, cls, labelY) {
      list.forEach(function (n, i) {
        o.push('<rect class="ef-node ' + cls + '" x="' + r1(n.left) + '" y="' + yy + '" width="' + r1(n.w) + '" height="' + NH + '"><title>' + esc(nodeTitle(n.x)) + '</title></rect>');
        if (n.w >= 16) o.push('<text class="ef-lbl" x="' + r1(n.left + n.w / 2) + '" y="' + labelY + '" text-anchor="middle" font-size="' + FS + '">' + esc(iconOf(n.x.label) || String(i + 1)) + '</text>');
      });
    }
    nodes(A, yA, 'in', yA - 6);
    nodes(B, yB, 'out', yB + NH + 15);
    o.push('<rect class="ef-node players" x="' + r1(pLeft) + '" y="' + yP + '" width="' + r1(pW) + '" height="' + PH + '"/>');
    o.push('<text class="ef-lbl onnode" x="' + r1(W / 2) + '" y="' + (yP + 15) + '" text-anchor="middle" font-size="' + FS + '">' + esc(clip('👛 Players · ' + mid, pW - 8, FS)) + '</text>');
    o.push('</svg>');
    var li = function (n) { return '<li><span>' + esc(n.x.label) + '</span><span class="num">' + fmt(n.x.v) + '</span></li>'; };
    var key = '<div class="ef-key"><div><h4>' + (mode === 'gross' ? 'Paid to players (top)' : 'Paid more than they took (top)') + '</h4><ol>' + (A.map(li).join('') || '<li>None</li>') + '</ol></div>' +
      '<div><h4>' + (mode === 'gross' ? 'Taken from players (bottom)' : 'Took more than they paid (bottom)') + '</h4><ol>' + (B.map(li).join('') || '<li>None</li>') + '</ol></div></div>';
    return { svg: o.join(''), key: key };
  }
  function pairsList(d) {
    var m = ((d.range || {}).matrix || []).filter(function (r) { return !PLAYER_SIDE[r[0]] && !PLAYER_SIDE[r[1]] && num(r[2]) > 0; })
      .sort(function (a, b) { return num(b[2]) - num(a[2]) || (a[0] + a[1] < b[0] + b[1] ? -1 : 1); });
    if (!m.length) return '<li class="adm-help">No PAT moved between vaults in this range.</li>';
    var max = num(m[0][2]);
    var li = function (from, to, v, title) {
      var w = Math.max(0.5, Math.round(1000 * num(v) / max) / 10);
      return '<li' + (title ? ' title="' + esc(title) + '"' : '') + '><span class="ef-pair">' + from + ' <span aria-hidden="true">→</span><span class="ef-vh"> to </span> ' + to + '</span>' +
        '<span class="num">' + fmt(v) + '</span><span class="ef-bar" aria-hidden="true"><i style="width:' + w + '%"></i></span></li>';
    };
    var out = m.slice(0, PAIRS).map(function (r) { return li(esc(srcLabel(d, r[0])), esc(srcLabel(d, r[1])), r[2]); });
    var rest = m.slice(PAIRS);
    if (rest.length) out.push(li('Others', '(' + rest.length + ' pair' + (rest.length === 1 ? '' : 's') + ')', rest.reduce(function (s, r) { return s + num(r[2]); }, 0)));
    return out.join('');
  }

  // ── 7. vaults ──
  function vaultsTable(d) {
    var r = d.range || {}, V = r.vaults || {};
    var keys = Object.keys(V).sort(function (a, b) { return holderIdx(a) - holderIdx(b) || (a < b ? -1 : 1); });
    if (!keys.length) return '<tr><td colspan="6" class="empty">No holders in this range.</td></tr>';
    var players = keys.filter(function (k) { return V[k].side === 'players' || PLAYER_SIDE[k]; });
    var vaults = keys.filter(function (k) { return players.indexOf(k) < 0; });
    var row = function (k) {
      var v = V[k], s = rowsInOut(v.rows), ch = num(v.close) - num(v.open), id = 'efV-' + k;
      return '<tr class="ef-row"><th scope="row">' + xbtn(id, srcLabel(d, k)) + '</th>' + td(fmt(v.open)) + td(fmt(s.in)) + td(fmt(s.out)) + td(fmt(v.close)) + td(sgn(ch), signClass(ch)) + '</tr>' +
        subRow(id, 6, vaultDetail(d, k));
    };
    return '<tr class="ef-band"><th scope="rowgroup" colspan="6">Players\' side</th></tr>' + players.map(row).join('') +
      '<tr class="ef-band"><th scope="rowgroup" colspan="6">Vaults</th></tr>' + vaults.map(row).join('');
  }
  function vaultDetail(d, k) {
    var v = (d.range.vaults || {})[k], h = [];
    var groups = {};
    (v.rows || []).forEach(function (r) {
      var g = r[0] + '|' + (r[0] === 'vault' || r[0] === 'escrow' ? r[1] : '');
      (groups[g] = groups[g] || { cp: r[0], key: r[0] === 'vault' || r[0] === 'escrow' ? r[1] : '', rows: [] }).rows.push(r);
    });
    var gs = Object.keys(groups).map(function (g) { return groups[g]; }).sort(function (a, b) {
      var i = CP_ORDER.indexOf(a.cp), j = CP_ORDER.indexOf(b.cp);
      if (i !== j) return (i < 0 ? 99 : i) - (j < 0 ? 99 : j);
      var sa = rowsInOut(a.rows), sb = rowsInOut(b.rows);
      return (sb.in + sb.out) - (sa.in + sa.out);
    });
    var body = gs.map(function (g) {
      var s = rowsInOut(g.rows);
      var name = cpLabel(d, g.cp) + (g.cp === 'vault' && g.key ? ': ' + srcLabel(d, g.key) : g.cp === 'escrow' && g.key === 'auto_escrow' ? ': ' + srcLabel(d, 'auto_escrow') : '');
      return '<tr class="ef-grp"><th scope="row">' + esc(name) + '</th>' + td(fmt(s.in)) + td(fmt(s.out)) + '</tr>' +
        g.rows.slice().sort(function (a, b) { return (num(b[4]) + num(b[5])) - (num(a[4]) + num(a[5])); }).map(function (r) {
          var nm = r[3] || catLabel(d, r[2]), cat = plainOf(catLabel(d, r[2]));
          var tag = r[3] && cat.toLowerCase() !== String(r[3]).toLowerCase() ? ' <span class="ef-cat">' + esc(cat) + '</span>' : '';
          return '<tr><td class="ef-ind">' + esc(nm) + tag + '</td>' + td(fmt(r[4])) + td(fmt(r[5])) + '</tr>';
        }).join('');
    }).join('');
    h.push(body ? mini('By counterparty', ['Counterparty · flow', 'In', 'Out'], body) : '<p class="adm-help">Nothing went in or out.</p>');
    if (v.members && Object.keys(v.members).length && GROUPS[k]) h.push(membersTable(d, k, v.members));
    var days = (d.days || []).filter(function (x) { return x.vaults && x.vaults[k]; });
    if (days.length > 1) {
      h.push(mini('Per day', ['Day', 'Open', 'In', 'Out', 'Close'], days.map(function (x) {
        var dv = x.vaults[k], s = rowsInOut(dv.rows);
        return '<tr><td>' + esc(x.day + (x.partial ? ' (so far)' : '')) + '</td>' + td(fmt(dv.open)) + td(fmt(s.in)) + td(fmt(s.out)) + td(fmt(dv.close)) + '</tr>';
      }).join('')));
    }
    if (k === 'house') h.push('<p class="ef-dl">Casino rows are per-round net: a round\'s stake and payout are one row, so In and Out are smaller than the chips that crossed the table.</p>');
    return h.join('');
  }

  // ── 8. reconciliation ──
  function reconLine(d) {
    var r = d.range || {}, rc = r.recon;
    if (!rc) return 'No reconciliation for this range.';
    var ps = rc.player_side || {};
    var s = 'Wallets ' + sgn(ps.wallets) + ', stashes ' + sgn(ps.stashes) + ', escrow ' + sgn(ps.escrow) + (num(ps.auto_escrow) ? ', auto-account escrow ' + sgn(ps.auto_escrow) : '') +
      ', cutover ' + sgn(-num(ps.book)) + ' → players\' side <b>' + sgn(ps.total) + '</b>. Sources <b>' + sgn(rc.sources) + '</b>. ';
    if (rc.residual === null || rc.residual === undefined) {
      s += 'Residual <b>n/a</b> (before the cutover of ' + esc(missingText(r.coverage)) + ' on ' + ((r.days || 0) - (r.full_days || 0)) + ' day(s)). ';
    } else {
      // amber on Unexplained, as the Residual cell; a residual the queues in flight explain names them
      var note = inflightNote(rc, r.full_days);
      s += 'Residual R = ΔP − S = <b' + (amber(unexplainedOf(rc), r.full_days) ? ' class="ef-amber"' : '') + '>' + sgn(rc.residual) + '</b>' + (note ? ' (' + note + ')' : '') + '. ';
    }
    var f = rc.inflight_site || {};
    s += 'Website queues in flight ' + sgn(f.delta) + '. Unexplained R + ΔF ' + (rc.unexplained_site === null || rc.unexplained_site === undefined ? 'n/a' :
      '<b' + (amber(rc.unexplained_site, r.full_days) ? ' class="ef-amber"' : '') + '>' + sgn(rc.unexplained_site) + '</b>') + '.';
    return s;
  }
  function reconMore(d) {
    var r = d.range || {}, rc = r.recon;
    if (!rc) return '';
    var h = [], M = L(d).meaning || {};
    var bc = rc.by_cat || [];
    h.push('<h3>By category</h3>');
    if (bc.length) h.push('<p class="adm-help">Wallet = the wallet side, Holders = stashes and escrow, Vaults = the vault side; Difference = Wallet + Holders − Vaults.</p>');
    h.push(bc.length ? '<div class="adm-tbl"><table data-nofilter aria-label="Differences by category"><thead><tr><th scope="col">Category</th><th scope="col" class="num">Wallet</th><th scope="col" class="num">Holders</th><th scope="col" class="num">Vaults</th><th scope="col" class="num">Difference</th><th scope="col">Usual meaning</th></tr></thead><tbody>' +
      bc.map(function (x) {
        return '<tr><td>' + esc(catLabel(d, x[0])) + '</td>' + td(sgn(x[1])) + td(sgn(x[2])) + td(sgn(x[3])) + td(sgn(x[4]), amber(x[4], r.full_days) ? 'ef-amber' : '') + '<td>' + esc(M[x[0]] || '—') + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '<p class="adm-help">Every category matches: what the wallets saw is what the vaults and holders saw.</p>');
    var legend = Object.keys(M).map(function (c) { return '<li><b>' + esc(plainOf(catLabel(d, c))) + '</b>: ' + esc(M[c]) + '</li>'; }).join('');
    if (legend) h.push('<details class="adm-adv"><summary>What a difference usually means</summary><div class="adm-adv-body"><ul class="adm-list">' + legend + '</ul></div></details>');
    var uc = rc.unclassified || {}, um = rc.unmapped_flows || {};
    h.push('<p class="ef-dl">Unclassified wallet rows: <b>' + fmt(uc.n) + '</b>' + (num(uc.n) ? ' (credits ' + fmt(uc.cr) + ', debits ' + fmt(uc.dr) + ')' : '') +
      '. Unmapped flow names: <b>' + fmt(um.n) + '</b>' + (num(um.n) ? ' (' + fmt(um.amount) + ' PAT)' : '') + '.</p>');
    var sp = rc.supply || {}, gap = num(sp.gap);
    h.push('<p class="ef-dl">Supply: the site\'s holders changed <b>' + sgn(sp.site_delta) + '</b>; expected <b>' + sgn(sp.expected) +
      '</b> (mints ' + fmt(rc.mints) + ' − burns ' + fmt(rc.burns) + ', from Pepe-local ' + fmt(rc.pepe_out) + ' · to Pepe-local ' + fmt(rc.pepe_in) +
      ', plus the unknown, the residual and cutover corrections); gap ' +
      '<span class="adm-pill ' + (gap ? 'bad' : 'ok') + '">' + sgn(gap) + '</span>.</p>');
    var cov = r.coverage || { full: true, missing: [] };
    h.push('<p class="ef-dl">' + (cov.full ? 'Coverage: every day is after every family\'s cutover (pools, escrow, stashes, lotto, gangs, capital are on the site), so each day has a residual.'
      : 'Coverage: ' + ((r.days || 0) - (r.full_days || 0)) + ' of ' + (r.days || 0) + ' days are before the cutover of ' + esc(missingText(cov)) +
        ': their PAT still lived in Pepe, so those days show the wallet side only and their residual is n/a (before cutover).') + '</p>');
    return h.join('');
  }

  // ── the page ──
  /** location.search -> {name: value}; a value that isn't valid percent-encoding (?from=%E0%A4%A) is '' (the default range) */
  function query(search) {
    var q = {};
    String(search || '').replace(/^\?/, '').split('&').forEach(function (p) {
      var i = p.indexOf('='), k = i < 0 ? p : p.slice(0, i), v = i < 0 ? '' : p.slice(i + 1);
      if (!k) return;
      try { q[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { try { q[decodeURIComponent(k)] = ''; } catch (e2) { /* a bad name: skipped */ } }
    });
    return q;
  }
  function boot(win) {
    var doc = win.document, $ = function (id) { return doc.getElementById(id); };
    var card = $('flows-range');
    if (!card || !$('efTiles')) return;
    var today = card.getAttribute('data-today'), MAXD = +card.getAttribute('data-max') || 92;
    var st = { from: null, to: null, preset: null, chart: 'net', dia: 'net', data: null, retries: 0, timer: null, seq: 0, clipped: false };
    var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
    function store(k, v) { try { if (v === undefined) return win.localStorage.getItem(k); win.localStorage.setItem(k, v); } catch (e) { return null; } return null; }
    function setPreset(n) {
      st.preset = n || null;
      Array.prototype.forEach.call(doc.querySelectorAll('[data-days]'), function (b) { b.setAttribute('aria-pressed', String(+b.getAttribute('data-days') === n)); });
    }
    function setRange(from, to) {
      st.from = from; st.to = to;
      $('efFrom').value = from; $('efTo').value = to;
      $('efFrom').max = today; $('efTo').max = today;
      try { win.history.replaceState(null, '', win.location.pathname + '?from=' + from + '&to=' + to + win.location.hash); } catch (e) { /* ignore */ }
    }
    function msg(t, cls) { var m = $('efMsg'); m.className = 'adm-msg' + (cls ? ' ' + cls : ''); m.textContent = t; }

    // the first range: ?from=&to=, else the last preset, else 14 days
    var q = query(win.location.search);
    if (DAY_RE.test(q.from || '') && DAY_RE.test(q.to || '') && q.from <= q.to) {
      var to0 = q.to > today ? today : q.to, from0 = q.from;
      if (spanDays(from0, to0) > MAXD) { from0 = addDays(to0, -(MAXD - 1)); st.clipped = true; }
      setRange(from0, to0);
      var pn = to0 === today ? [7, 14, 30, 90].filter(function (n) { return addDays(today, -(n - 1)) === from0; })[0] : null;
      setPreset(pn || null);
    } else {
      var saved = +store('ef.preset') || 14;
      if ([7, 14, 30, 90].indexOf(saved) < 0) saved = 14;
      setPreset(saved);
      setRange(addDays(today, -(saved - 1)), today);
    }

    function hostWidth(el) { return el && el.clientWidth ? el.clientWidth : 640; }
    function drawChart() {
      var d = st.data; if (!d) return;
      var host = $('efChart'), c = chart(d, st.chart, hostWidth(host));
      host.innerHTML = c.svg + '<div class="ef-tip" role="tooltip" hidden></div>';
      host._tips = c.tips;
      $('efLegend').innerHTML = c.legend;
      $('efChartHelp').textContent = st.chart === 'gross'
        ? 'Each day: what the sources paid players (above the line) and took from them (below). The line is the day\'s net to players. Staking and the Treasury payout aren\'t in it.'
        : 'Each day stacks every source\'s net to players: a source that paid players more than it took sits above the line, one that took more sits below. The line is the day\'s net to players. Staking and the Treasury payout aren\'t in it.';
    }
    function drawDiagram() {
      var d = st.data; if (!d) return;
      var host = $('efDiagram'), w = hostWidth(host), g = diagram(d, st.dia, w);
      var a = w < 640 ? 'top' : 'left', b = w < 640 ? 'bottom' : 'right';
      host.innerHTML = g.svg + g.key;
      $('efDiaHelp').textContent = st.dia === 'gross'
        ? 'Every source\'s paid (' + a + ') and taken (' + b + ') over the range, through players in the middle. Widths follow the amounts; small sources are merged into Others.'
        : 'Sources that paid players more than they took (' + a + ') → players → sources that took more than they paid (' + b + '), over the range. Widths follow the amounts; small sources are merged into Others.';
    }
    function line(d) { return message(d, st.clipped ? MAXD : 0); }
    function render(d) {
      st.data = d;
      msg(line(d));
      $('efTiles').innerHTML = tiles(d);
      $('efTilesNote').textContent = d.days.length ? TILES_NOTE : '';
      drawChart();
      var p = playersTable(d);
      $('efPlayers').innerHTML = p.body; $('efPlayersFoot').innerHTML = p.foot;
      $('efSources').innerHTML = sourcesTable(d);
      drawDiagram();
      $('efPairs').innerHTML = pairsList(d);
      $('efVaults').innerHTML = vaultsTable(d);
      $('efRecon').innerHTML = reconLine(d);
      $('efReconMore').innerHTML = reconMore(d);
    }
    function load(retry) {
      retry = retry === true;
      var my = ++st.seq;
      if (st.timer) { win.clearTimeout(st.timer); st.timer = null; }
      if (!retry) msg('Loading ' + st.from + ' to ' + st.to + '…');
      win.fetch('/api/admin/econ/flows?from=' + encodeURIComponent(st.from) + '&to=' + encodeURIComponent(st.to) + '&members=1', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; }).then(function (b) { b._status = r.status; return b; }); })
        .then(function (b) {
          if (my !== st.seq) return;
          if (b._status === 401) return msg('Sign in again to see the flows.', 'err');
          if (b._status === 403) return msg('Admins only.', 'err');
          if (!b.ok) return msg('Couldn\'t load the flows: ' + (b.error || 'error') + '.', 'err');
          // a retry (older days still computing) redraws only when it brought other days - and then keeps the rows the owner opened
          // and where each table was scrolled; with the same days only the message changes
          var act = retryAction(retry ? st.data : null, b);
          if (act === 'message') msg(line(b));
          else if (act === 'keep') { var v = viewState(doc); render(b); restoreView(doc, v, toggle); }
          else render(b);
          if (b.pending && b.pending.length && st.retries < 5) { st.retries++; st.timer = win.setTimeout(function () { load(true); }, 60000); }
        })
        .catch(function () { if (my === st.seq) msg('Couldn\'t reach the site. Try again in a moment.', 'err'); });
    }

    // range controls
    Array.prototype.forEach.call(doc.querySelectorAll('[data-days]'), function (b) {
      b.addEventListener('click', function () {
        var n = +b.getAttribute('data-days');
        setPreset(n); store('ef.preset', String(n));
        setRange(addDays(today, -(n - 1)), today);
        st.retries = 0; st.clipped = false; load();
      });
    });
    $('efForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var f = $('efFrom').value, t = $('efTo').value;
      if (!DAY_RE.test(f) || !DAY_RE.test(t)) return msg('Pick both days.', 'err');
      if (t > today) t = today;
      if (f > t) return msg('From must be on or before To.', 'err');
      var clipped = false;
      if (spanDays(f, t) > MAXD) { f = addDays(t, -(MAXD - 1)); clipped = true; }
      setPreset(t === today ? [7, 14, 30, 90].filter(function (n) { return addDays(today, -(n - 1)) === f; })[0] || null : null);
      setRange(f, t);
      st.retries = 0; st.clipped = clipped; load();
      if (clipped) msg('At most ' + MAXD + ' days: showing ' + f + ' to ' + t + '…');
    });
    // chart / diagram toggles
    Array.prototype.forEach.call(doc.querySelectorAll('[data-chart]'), function (b) {
      b.addEventListener('click', function () {
        st.chart = b.getAttribute('data-chart');
        Array.prototype.forEach.call(doc.querySelectorAll('[data-chart]'), function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        drawChart();
      });
    });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-dia]'), function (b) {
      b.addEventListener('click', function () {
        st.dia = b.getAttribute('data-dia');
        Array.prototype.forEach.call(doc.querySelectorAll('[data-dia]'), function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        drawDiagram();
      });
    });
    // expandable rows: the day / source / vault button (Enter, Space or a click), or a click anywhere on its row
    function toggle(btn) {
      var sub = $(btn.getAttribute('aria-controls')); if (!sub) return;
      var open = btn.getAttribute('aria-expanded') !== 'true';
      btn.setAttribute('aria-expanded', String(open));
      sub.hidden = !open;
      var tr = btn.closest('tr'); if (tr) tr.classList.toggle('ef-open', open);
    }
    ['efPlayers', 'efSources', 'efVaults'].forEach(function (id) {
      $(id).addEventListener('click', function (e) {
        var btn = e.target.closest('.ef-x');
        if (!btn) { var tr = e.target.closest('tr.ef-row'); if (!tr || e.target.closest('a, button')) return; btn = tr.querySelector('.ef-x'); }
        if (btn) toggle(btn);
      });
    });
    // the chart's tooltips: hover, keyboard focus, or a tap
    var chartHost = $('efChart');
    function showTip(g) {
      var tip = chartHost.querySelector('.ef-tip'), i = +g.getAttribute('data-i');
      if (!tip || !chartHost._tips || chartHost._tips[i] == null) return;
      tip.innerHTML = chartHost._tips[i];
      tip.hidden = false;
      var hit = g.querySelector('.ef-hit'), svg = chartHost.querySelector('svg');
      var hb = hit.getBoundingClientRect(), wb = chartHost.getBoundingClientRect();
      var x = hb.left - wb.left + hb.width / 2, tw = tip.offsetWidth, ww = chartHost.clientWidth;
      var left = x + 12 + tw > ww ? x - 12 - tw : x + 12;
      tip.style.left = Math.max(0, Math.min(ww - tw, left)) + 'px';
      tip.style.top = (svg ? 8 : 0) + 'px';
      Array.prototype.forEach.call(chartHost.querySelectorAll('.ef-day.on'), function (x) { x.classList.remove('on'); });
      g.classList.add('on');
    }
    function hideTip() {
      var tip = chartHost.querySelector('.ef-tip'); if (tip) tip.hidden = true;
      Array.prototype.forEach.call(chartHost.querySelectorAll('.ef-day.on'), function (x) { x.classList.remove('on'); });
    }
    chartHost.addEventListener('pointerover', function (e) { var g = e.target.closest && e.target.closest('.ef-day'); if (g && e.pointerType !== 'touch') showTip(g); });
    chartHost.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch') hideTip(); });
    chartHost.addEventListener('click', function (e) { var g = e.target.closest && e.target.closest('.ef-day'); if (g) showTip(g); else hideTip(); });
    chartHost.addEventListener('focusin', function (e) { var g = e.target.closest && e.target.closest('.ef-day'); if (g) showTip(g); });
    chartHost.addEventListener('focusout', function () { hideTip(); });
    chartHost.addEventListener('keydown', function (e) { if (e.key === 'Escape') hideTip(); });
    // redraw the SVGs when the width changes (the phone layout and its 3 px bars)
    var lastW = [hostWidth(chartHost), hostWidth($('efDiagram'))], rt = null;
    win.addEventListener('resize', function () {
      if (rt) win.clearTimeout(rt);
      rt = win.setTimeout(function () {
        var w = [hostWidth(chartHost), hostWidth($('efDiagram'))];
        if (w[0] !== lastW[0]) drawChart();
        if (w[1] !== lastW[1]) drawDiagram();
        lastW = w;
      }, 150);
    });
    load();
  }

  return { boot: boot, fmt: fmt, sgn: sgn, short: short, addDays: addDays, spanDays: spanDays, bySource: bySource, message: message, tiles: tiles, chart: chart,
           playersTable: playersTable, sourcesTable: sourcesTable, diagram: diagram, pairsList: pairsList, vaultsTable: vaultsTable, reconLine: reconLine,
           reconMore: reconMore, dayDetail: dayDetail, TILES_NOTE: TILES_NOTE, retryAction: retryAction, viewState: viewState, restoreView: restoreView,
           query: query, amber: amber };
});
