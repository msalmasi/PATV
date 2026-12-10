// admin-payments.js — /admin/payments, "Donations & purchases" (views/admin/payments.ejs, payments.js). One GET /api/admin/payments
// per view of the list ("Needs a look" every time; the totals with page 1, and with any page while the page has none yet: totals=1):
//   totals     Today / 7 days / 30 days / All time (New York days): kept $ and count, received and refunded below, what open
//              disputes hold; crypto that arrived but isn't counted yet; card refunds / disputes that matched no payment; a by-month
//              table (its open / closed state kept in localStorage, try/catch)
//   list       the table, 50 a page, newest first, Prev / Next, what the filtered rows add up to; under 640 px each row is a
//              two-line card (amount + status, who + when) and the filters fold into "Filters" (open while any is set)
//   filters    kind / paid by / status chips, From / To with 7 / 30 / 90 / All presets, "Search" (a name, a wallet, a reference);
//              kept in the address (?pk &pm &ps &pf &pt &pq &pp, replaceState); "Download CSV" carries the same filters
//   attention  crypto held / unclaimed / suspect, donations over a limit, Stripe events that weren't the normal path
//   alerts     the off / inbox / inbox + Telegram switch (POST /api/admin/payments/settings); a failed save puts the old one back
//   errors     a load that fails replaces every "Loading…" with "Couldn't load." and puts a Retry button in the table
// Every text goes in through textContent; no markup is ever built from strings. The view functions are pure (data in, plain
// objects out) and exported for test/payments-page.test.js; boot() builds the DOM from them (test/admin-payments-js.test.js).
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else if (root && root.document) api.boot(root);
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // payments.js STATUS_WORDS (test/payments-page.test.js checks they match)
  var STATUS_WORDS = {
    paid: 'paid', trial: 'trial', refunded: 'refunded', part_refunded: 'part refunded', disputed: 'disputed', charged_back: 'charged back',
    confirming: 'confirming', held: 'held for review', unclaimed: 'received, no account', suspect: 'needs a look',
    refunded_offsite: 'refunded (off-site)', not_counted: 'not counted'
  };
  var STATUS_CLASS = {
    paid: 'ok', trial: '', refunded: 'bad', part_refunded: 'bad', disputed: 'admin', charged_back: 'bad', confirming: 'admin', held: 'admin',
    unclaimed: 'admin', suspect: 'bad', refunded_offsite: 'bad', not_counted: ''
  };
  var HOLD_WORDS = { max: 'over the per-transfer maximum', daily_limit: "over the member's daily limit", global_daily_limit: "over today's global donation cap" };
  // the table's columns, in order: [class, header / the cell's label]
  var COLS = [['pm-when', 'When'], ['pm-who', 'Who'], ['pm-what', 'What'], ['pm-amt num', 'Amount'], ['pm-meth', 'Method'], ['pm-st', 'Status'],
              ['pm-pts', 'Points'], ['pm-link', 'Reference']];
  // the address keys <-> the API's
  var KEYS = { pk: 'kind', pm: 'method', ps: 'status', pf: 'from', pt: 'to', pq: 'q', pp: 'page' };
  var DEF = { kind: '', method: '', status: 'counted', from: '', to: '', q: '', page: 1 };
  var CHOICES = { kind: ['', 'donation', 'subscription'], method: ['', 'card', 'crypto'], status: ['counted', 'refunds', 'pending', 'not_counted', 'all'] };
  var DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  var EMPTY_NONE = 'No payments yet. Card and crypto donations and card subscriptions show here as they arrive.';
  var EMPTY_FILTERED = 'Nothing matches these filters.';
  var STRIPE_OFF = 'Card payments are switched off (STRIPE_ENABLED).';
  var LOAD_FAILED = "Couldn't load the payments - try again.";
  var NET_FAILED = "Couldn't load the payments - check the connection and try again.";
  var NOT_LOADED = "Couldn't load.";

  // ── formatting ──
  function num(x) { var v = Number(x); return isFinite(v) ? v : 0; }
  function int(x) { return Math.round(num(x)).toLocaleString('en-US'); }
  function plural(n, one, many) { return int(n) + ' ' + (num(n) === 1 ? one : many || one + 's'); }
  function cents2(c) { return (num(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  /** $25.00 for dollars, "EUR 25.00" for any other currency */
  function money(c, cur) { cur = String(cur || 'usd').toLowerCase(); return (cur === 'usd' ? '$' : cur.toUpperCase() + ' ') + cents2(c); }
  /** "1234.5" -> "1,234.5" (a coin amount's whole part gets separators; the fraction is kept as given) */
  function coinFmt(s) {
    var p = String(s == null ? '' : s).split('.');
    if (!/^\d+$/.test(p[0])) return String(s == null ? '' : s);
    return Number(p[0]).toLocaleString('en-US') + (p.length > 1 ? '.' + p[1] : '');
  }
  function shortAddr(a) { a = String(a || ''); return a.length > 12 ? a.slice(0, 4) + '…' + a.slice(-3) : a; }
  function addDays(day, n) {
    var p = String(day).split('-');
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]) + n * 86400000).toISOString().slice(0, 10);
  }
  var ET = null;
  function etFmt() {
    if (!ET) {
      try { ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
      catch (e) { ET = null; }
    }
    return ET;
  }
  /** a time in ms -> {text: New York time + " ET", title: UTC} */
  function when(at) {
    var d = new Date(num(at));
    if (!num(at) || isNaN(d.getTime())) return { text: '—', title: '' };
    var f = etFmt();
    // newer ICU puts a narrow no-break space before AM / PM: a plain space, the same everywhere
    return { text: (f ? f.format(d).replace(/[  ]/g, ' ') : d.toISOString().slice(0, 16).replace('T', ' ')) + ' ET',
             title: d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' };
  }

  // ── one row ──
  /** who paid: {text, href?, prof?, title?, chip?} */
  function who(r) {
    if (r.who === 'account' && r.account) {
      var n = encodeURIComponent(r.account);
      return { text: '@' + r.account, href: '/admin/accounts?u=' + n + '#lookup', title: 'Account security: sessions, deletion', prof: '/u/' + n,
               chip: [r.anon ? 'gave anonymously' : '', r.listed ? 'listed on /support' : ''].filter(Boolean).join(' · ') };
    }
    if (r.who === 'deleted') return { text: 'deleted account' };
    if (r.who === 'wallet') return { text: 'unlinked wallet ' + shortAddr(r.wallet), title: String(r.wallet || '') };
    return { text: 'unknown account' };
  }
  function amount(r) {
    if (r.method === 'crypto' && r.coin_amount) {
      return coinFmt(r.coin_amount) + ' ' + (r.coin || '') + (r.chain_name ? ' · ' + r.chain_name : '') + ' (~' + money(r.cents, r.currency) + ')';
    }
    return money(r.cents, r.currency);
  }
  function method(r) { return r.method === 'crypto' ? '🪙 crypto' : '💳 card'; }
  /** the status chip(s): [{text, cls, title?}] */
  function status(r) {
    var out = [];
    var word = STATUS_WORDS[r.status] || String(r.status || '');
    var s = { text: word, cls: STATUS_CLASS[r.status] || '' };
    if (r.status === 'held' && r.hold_reason) s.title = HOLD_WORDS[r.hold_reason] || String(r.hold_reason);
    if (r.status === 'not_counted' && r.raw_status) s.text = word + ' · ' + r.raw_status;
    if (r.status === 'part_refunded') s.title = money(r.refunded_cents, r.currency) + ' refunded';
    if (r.status === 'disputed' && r.dispute === 'inquiry') s.title = 'an inquiry: no funds moved yet';
    if (r.status === 'disputed' && r.dispute === 'open' && num(r.dispute_open_cents) > 0) s.title = money(r.dispute_open_cents, r.currency) + ' on hold until the dispute is decided';
    out.push(s);
    if (r.kind === 'subscription' && r.sub_state) out.push({ text: r.sub_state, cls: r.sub_state === 'active' ? 'ok' : '' });
    return out;
  }
  function points(r) {
    if (r.points === 'perks') return 'perks only';
    if (r.points !== 'points') return '';
    return int(r.pts_donor) + ' points' + (num(r.pts_bonus) > 0 ? ' (+' + int(r.pts_bonus) + ' incentive)' : '');
  }
  /** the crypto explorer, or the Stripe reference as copyable text (Stripe's dashboard links differ in test mode) */
  function link(r) {
    if (r.method === 'crypto') return r.explorer ? { href: r.explorer, text: 'explorer ↗' } : { text: '' };
    var ref = String(r.ext_ref || r.ref || '');
    return { copy: ref, text: ref.length > 18 ? ref.slice(0, 12) + '…' + ref.slice(-4) : ref };
  }
  /** the whole row as cells: [{cls, label, ...}] in COLS order. On a phone: a donation's "What" (always "Support PATV") and a Stripe
   *  reference are hidden, and a card amount says "· card" (meth) */
  function rowView(r) {
    var w = when(r.at), l = link(r);
    return [
      { cls: COLS[0][0], label: COLS[0][1], text: w.text, title: w.title },
      { cls: COLS[1][0], label: COLS[1][1], who: who(r) },
      { cls: COLS[2][0] + (r.kind === 'subscription' ? '' : ' pm-don'), label: COLS[2][1], text: r.what || '' },
      { cls: COLS[3][0], label: COLS[3][1], text: amount(r), meth: r.method === 'card' ? 'card' : '' },
      { cls: COLS[4][0], label: COLS[4][1], text: method(r) },
      { cls: COLS[5][0], label: COLS[5][1], chips: status(r) },
      { cls: COLS[6][0], label: COLS[6][1], text: points(r) },
      { cls: COLS[7][0] + (l.copy ? ' pm-copyref' : ''), label: COLS[7][1], link: l }
    ];
  }

  // ── totals ──
  /** one range's tile: {label, main, sub, extra: [other currencies]} */
  function tile(range) {
    var cs = (range && range.currencies) || [];
    var usd = null, extra = [];
    for (var i = 0; i < cs.length; i++) { if (cs[i].currency === 'usd' && !usd) usd = cs[i]; else extra.push(cs[i]); }
    var t = usd ? usd.total : { n: 0, received: 0, refunded: 0, charged_back: 0, kept: 0, disputes: 0, disputed: 0 };
    var back = num(t.refunded) + num(t.charged_back);
    var sub = money(t.received, 'usd') + ' received · ' + money(back, 'usd') + ' refunded' + (num(t.charged_back) > 0 ? ' or charged back' : '') +
              (num(t.disputes) > 0 ? ' · ' + plural(t.disputes, 'open dispute') + (num(t.disputed) > 0 ? ': ' + money(t.disputed, 'usd') + ' on hold' : '') : '');
    return {
      key: range ? range.key : '', label: range ? range.label : '', main: money(t.kept, 'usd'),
      count: plural(t.n, 'payment'), sub: sub,
      by: usd ? 'Card ' + money(usd.card.kept, 'usd') + ' · crypto ' + money(usd.crypto.kept, 'usd') + ' · donations ' + money(usd.donation.kept, 'usd') +
                ' · subscriptions ' + money(usd.subscription.kept, 'usd') : '',
      extra: extra.map(function (c) { return money(c.total.kept, c.currency) + ' kept (' + int(c.total.n) + ')'; })
    };
  }
  function pendingLine(t) {
    var p = (t && t.pending) || { n: 0, cents: 0 };
    if (!num(p.n)) return 'Received, not counted yet (crypto): none.';
    return 'Received, not counted yet (crypto): ' + plural(p.n, 'transfer') + ', ' + money(p.cents, 'usd') +
           ' - confirming, held for review or from a wallet nobody linked.';
  }
  /** Stripe's refund / dispute events that matched no payment the site recorded (all time; a dispute's opening and its close are
   *  two): '' when none */
  function gapLine(t) {
    var n = num(t && t.unmatched);
    if (!n) return '';
    return plural(n, 'card refund or dispute event', 'card refund or dispute events') + ' from Stripe matched no payment the site recorded, so Kept ' +
           'doesn\'t subtract ' + (n === 1 ? 'it' : 'them') + ': see "Needs a look" (last 90 days) and Stripe.';
  }
  function monthRows(t) {
    return ((t && t.months) || []).map(function (m) {
      return [m.month + (m.currency !== 'usd' ? ' (' + String(m.currency).toUpperCase() + ')' : ''), int(m.n), money(m.received, m.currency),
              money(num(m.refunded) + num(m.charged_back), m.currency), money(m.kept, m.currency)];
    });
  }

  // ── needs a look ──
  /** -> [{title, items: [{text, href?, linkText?, sub?}]}]; [] when nothing needs a look */
  function attention(a) {
    a = a || {};
    var groups = [];
    var cr = (a.crypto || []).map(function (r) {
      var w = who(r);
      return { text: amount(r) + ' from ' + w.text + ' · ' + (STATUS_WORDS[r.status] || r.status) +
                     (r.status === 'held' && r.hold_reason ? ' (' + (HOLD_WORDS[r.hold_reason] || r.hold_reason) + ')' : ''),
               sub: when(r.at).text, href: r.link, linkText: 'Open on /admin/crypto ›' };
    });
    if (cr.length) groups.push({ title: 'Crypto waiting for a decision', items: cr });
    var fl = (a.flagged || []).map(function (r) {
      var why = [r.over_limit ? "over the member's daily limit" : '', r.over_global ? "over the day's global donation cap" : ''].filter(Boolean).join(' and ');
      return { text: amount(r) + ' by ' + (r.method === 'crypto' ? 'crypto' : 'card') + ' from ' + who(r).text + ': counted, but ' + why, sub: when(r.at).text };
    });
    if (fl.length) groups.push({ title: 'Donations over a limit (last ' + int(a.days || 90) + ' days)', items: fl });
    var st = (a.stripe || []).map(function (e) {
      return { text: e.line, sub: when(e.at).text + ' · ' + e.type + ' · ' + (e.outcome || 'no outcome') + ' · ' + e.id };
    });
    if (st.length) groups.push({ title: 'Stripe events that need a look (last ' + int(a.days || 90) + ' days)', items: st });
    return groups;
  }

  // ── state <-> the address / the API ──
  /** a real calendar day from 2000 to 9998 - the days the server takes (payments.js validDay); anything else is no date */
  function validDay(v) {
    v = String(v == null ? '' : v);
    if (!DAY_RE.test(v)) return false;
    var y = +v.slice(0, 4);
    if (y < 2000 || y > 9998) return false;
    var d = new Date(v + 'T12:00:00Z');
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }
  function clean(st) {
    var o = {};
    for (var k in DEF) if (Object.prototype.hasOwnProperty.call(DEF, k)) o[k] = st && st[k] != null ? st[k] : DEF[k];
    if (CHOICES.kind.indexOf(o.kind) < 0) o.kind = '';
    if (CHOICES.method.indexOf(o.method) < 0) o.method = '';
    if (CHOICES.status.indexOf(o.status) < 0) o.status = 'counted';
    if (!validDay(o.from)) o.from = '';
    if (!validDay(o.to)) o.to = '';
    o.q = String(o.q || '').slice(0, 80);
    o.page = Math.max(1, Math.floor(num(o.page)) || 1);
    return o;
  }
  /** a query-string part -> its text, or null when it isn't valid percent-encoding (a hand-edited "?pq=100%") */
  function dec(s) { try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return null; } }
  /** "?pk=donation&pp=2" -> the state (a part that can't be read is skipped) */
  function fromSearch(search) {
    var st = {};
    String(search || '').replace(/^\?/, '').split('&').forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf('='), k = dec(i < 0 ? kv : kv.slice(0, i));
      var v = i < 0 ? '' : dec(kv.slice(i + 1));
      if (k != null && v != null && Object.prototype.hasOwnProperty.call(KEYS, k)) st[KEYS[k]] = v;
    });
    return clean(st);
  }
  function qs(pairs) {
    var out = [];
    for (var i = 0; i < pairs.length; i++) out.push(encodeURIComponent(pairs[i][0]) + '=' + encodeURIComponent(pairs[i][1]));
    return out.length ? '?' + out.join('&') : '';
  }
  /** the state -> the page's own query string (defaults left out) */
  function toSearch(st) {
    st = clean(st);
    var p = [];
    for (var k in KEYS) {
      if (!Object.prototype.hasOwnProperty.call(KEYS, k)) continue;
      var v = st[KEYS[k]];
      if (String(v) !== String(DEF[KEYS[k]]) && v !== '') p.push([k, v]);
    }
    return qs(p);
  }
  function apiParams(st, withPage) {
    st = clean(st);
    var p = [];
    ['kind', 'method', 'status', 'from', 'to', 'q'].forEach(function (k) { if (st[k] !== '' && !(k === 'status' && st[k] === 'counted')) p.push([k, st[k]]); });
    if (withPage && st.page > 1) p.push(['page', st.page]);
    return p;
  }
  /** the API's address; o.totals: ask for the totals on a later page too (the page has none yet) */
  function apiUrl(st, o) {
    var p = apiParams(st, true);
    if (o && o.totals && clean(st).page > 1) p.push(['totals', 1]);
    return '/api/admin/payments' + qs(p);
  }
  function csvUrl(st) { return '/api/admin/payments.csv' + qs(apiParams(st, false)); }
  function filtered(st) { st = clean(st); return !!(st.kind || st.method || st.status !== 'counted' || st.from || st.to || st.q); }
  /** what an empty list says: nothing for these filters (-> clear filters), only crypto not counted yet, or nothing at all */
  function emptyText(list, st, pending) {
    if (filtered(st) && list && list.total === 0) return EMPTY_FILTERED;
    if (pending && num(pending.n) > 0) {
      return 'No counted payments yet. ' + plural(pending.n, 'crypto transfer') + ' arrived and ' + (num(pending.n) === 1 ? "isn't" : "aren't") +
             ' counted yet: see Pending.';
    }
    return EMPTY_NONE;
  }
  function pageLine(list) {
    if (!list || !list.total) return '';
    var a = (list.page - 1) * list.per + 1, b = Math.min(list.total, list.page * list.per);
    return int(a) + '–' + int(b) + ' of ' + int(list.total) + ' · page ' + int(list.page) + ' of ' + int(list.pages);
  }
  /** what the filtered rows that count add up to: "$135.00 received · $120.00 kept" (+ other currencies); '' when nothing counts */
  function sumsLine(list) {
    var s = (list && list.sums) || [];
    return s.map(function (c) { return money(c.received, c.currency) + ' received · ' + money(c.kept, c.currency) + ' kept'; }).join(' · ');
  }
  /** the alert switch's "Last changed" sentence from the server's settings */
  function lastChanged(s) { return s && s.when ? 'Last changed ' + s.when + ' by ' + (s.actor || '?') + '.' : 'Never changed: this is the default.'; }

  // ── the page ──
  function boot(win) {
    var doc = win.document;
    var $ = function (id) { return doc.getElementById(id); };
    var main = $('list');
    if (!main) return;
    var today = (main.getAttribute('data-today') || new Date().toISOString().slice(0, 10));
    var st = fromSearch(win.location.search);
    var seq = 0;
    var lastTotals = null, haveAttn = false;
    function el(tag, cls, text) { var e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
    function msg(t, cls) { var m = $('pmMsg'); m.textContent = t || ''; m.className = 'adm-msg' + (cls ? ' ' + cls : ''); }
    function store(k, v) { try { if (v == null) win.localStorage.removeItem(k); else win.localStorage.setItem(k, v); } catch (e) { /* no storage */ } }
    function read(k) { try { return win.localStorage.getItem(k); } catch (e) { return null; } }
    function phone() { try { return !!(win.matchMedia && win.matchMedia('(max-width: 640px)').matches); } catch (e) { return false; } }

    function cellNode(c) {
      var td = el('td', c.cls);
      td.setAttribute('data-label', c.label);
      if (c.meth) td.setAttribute('data-meth', c.meth);
      if (c.title) td.title = c.title;
      if (c.who) {
        var w = c.who;
        if (w.href) {
          var a = el('a', null, w.text); a.href = w.href; if (w.title) a.title = w.title; td.appendChild(a);
          var pr = el('a', 'pm-prof', '↗'); pr.href = w.prof; pr.title = 'Profile'; pr.setAttribute('aria-label', 'Profile of ' + w.text); td.appendChild(pr);
          if (w.chip) td.appendChild(el('span', 'adm-pill pm-chip', w.chip));
        } else {
          var s = el('span', w.title ? 'pm-wallet' : 'pm-muted', w.text); if (w.title) s.title = w.title; td.appendChild(s);
        }
      } else if (c.chips) {
        c.chips.forEach(function (ch) { var p = el('span', 'adm-pill' + (ch.cls ? ' ' + ch.cls : ''), ch.text); if (ch.title) p.title = ch.title; td.appendChild(p); });
      } else if (c.link) {
        if (c.link.href) { var l = el('a', null, c.link.text); l.href = c.link.href; l.target = '_blank'; l.rel = 'noopener noreferrer'; td.appendChild(l); }
        else if (c.link.copy) {
          var code = el('code', 'pm-ref', c.link.text || c.link.copy); code.title = c.link.copy; td.appendChild(code);
          var b = el('button', 'pm-copy', 'Copy'); b.type = 'button'; b.setAttribute('data-copy', c.link.copy); b.setAttribute('aria-label', 'Copy ' + c.link.copy);
          td.appendChild(b);
        }
      } else td.textContent = c.text || '';
      return td;
    }
    function oneRow(body, text, cls, retry) {
      var tr = el('tr'), td = el('td', cls || 'empty'); td.colSpan = COLS.length;
      td.appendChild(el('span', null, text));
      if (retry) { var b = el('button', 'adm-btn ghost sm pm-retry', 'Retry'); b.type = 'button'; td.appendChild(doc.createTextNode(' ')); td.appendChild(b); }
      tr.appendChild(td); body.appendChild(tr);
      return td;
    }
    function drawRows(d) {
      var body = $('pmRows'); clear(body);
      var list = d.list || { rows: [], total: 0 };
      if (!list.rows.length) {
        var td = oneRow(body, emptyText(list, st, (d.totals || lastTotals || {}).pending));
        if (filtered(st)) { var b = el('button', 'adm-btn ghost sm pm-clear', 'Clear filters'); b.type = 'button'; td.appendChild(doc.createTextNode(' ')); td.appendChild(b); }
      } else {
        list.rows.forEach(function (r) {
          var tr = el('tr', 'pm-row pm-' + r.status);
          rowView(r).forEach(function (c) { tr.appendChild(cellNode(c)); });
          body.appendChild(tr);
        });
      }
      var sums = filtered(st) ? sumsLine(list) : '';
      $('pmPage').textContent = pageLine(list) + (pageLine(list) && sums ? ' · ' + sums : '');
      $('pmPrev').disabled = !(list.page > 1);
      $('pmNext').disabled = !(list.page < list.pages);
      var off = $('pmStripeOff'); if (off) off.hidden = d.stripe !== false;
    }
    function drawTotals(t) {
      if (!t) return;
      lastTotals = t;
      var host = $('pmTiles'); clear(host);
      (t.ranges || []).forEach(function (R) {
        var v = tile(R), box = el('div', 'pm-tile');
        box.appendChild(el('b', null, v.label));
        var big = el('span', null, v.main); box.appendChild(big);
        box.appendChild(el('span', 'ef-sub', v.count + ' · ' + v.sub));
        if (v.by) box.appendChild(el('span', 'ef-sub pm-by', v.by));
        v.extra.forEach(function (x) { box.appendChild(el('span', 'ef-sub', 'Also ' + x)); });
        host.appendChild(box);
      });
      $('pmPending').textContent = pendingLine(t);
      var gap = $('pmGap');
      if (gap) { gap.textContent = gapLine(t); gap.hidden = !gapLine(t); }
      var mb = $('pmMonths'); clear(mb);
      var rows = monthRows(t);
      if (!rows.length) { var tr = el('tr'), td = el('td', 'empty', 'No payments yet.'); td.colSpan = 5; tr.appendChild(td); mb.appendChild(tr); }
      rows.forEach(function (m) {
        var tr2 = el('tr');
        m.forEach(function (v, i) { tr2.appendChild(el(i ? 'td' : 'th', i ? 'num' : null, v)); });
        mb.appendChild(tr2);
      });
    }
    function drawAttention(a) {
      var host = $('pmAttn'); clear(host);
      haveAttn = true;
      var g = attention(a);
      if (!g.length) { host.appendChild(el('p', 'adm-help', 'Nothing needs a look.')); return; }
      g.forEach(function (grp) {
        host.appendChild(el('h3', null, grp.title));
        var ul = el('ul', 'adm-list pm-attn');
        grp.items.forEach(function (it) {
          var li = el('li', null, it.text);
          if (it.sub) li.appendChild(el('span', 'pm-attn-sub', it.sub));
          if (it.href) { li.appendChild(doc.createTextNode(' ')); var a = el('a', null, it.linkText || 'Open ›'); a.href = it.href; li.appendChild(a); }
          ul.appendChild(li);
        });
        host.appendChild(ul);
      });
    }
    /** a load failed: say so, and no "Loading…" is left anywhere (what was drawn before stays) */
    function drawFailed(text) {
      msg(text, 'err');
      oneRow((function () { var b = $('pmRows'); clear(b); return b; })(), text, 'empty', true);
      $('pmPage').textContent = '';
      if (!lastTotals) {
        var host = $('pmTiles'); clear(host); host.appendChild(el('p', 'adm-help', NOT_LOADED));
        $('pmPending').textContent = NOT_LOADED;
        var mb = $('pmMonths'); clear(mb);
        var tr = el('tr'), td = el('td', 'empty', NOT_LOADED); td.colSpan = 5; tr.appendChild(td); mb.appendChild(tr);
      }
      if (!haveAttn) { var at = $('pmAttn'); clear(at); at.appendChild(el('p', 'adm-help', NOT_LOADED)); }
    }
    function syncControls() {
      Array.prototype.forEach.call(doc.querySelectorAll('[data-f]'), function (grp) {
        var k = grp.getAttribute('data-f');
        Array.prototype.forEach.call(grp.querySelectorAll('button[data-v]'), function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-v') === String(st[k]))); });
      });
      $('pmFrom').value = st.from; $('pmTo').value = st.to; $('pmQ').value = st.q;
      Array.prototype.forEach.call(doc.querySelectorAll('[data-days]'), function (b) {
        var n = b.getAttribute('data-days');
        var on = n === 'all' ? !st.from && !st.to : st.to === today && st.from === addDays(today, -(+n - 1));
        b.setAttribute('aria-pressed', String(on));
      });
      $('pmCsv').href = csvUrl(st);
    }
    function load() {
      var my = ++seq;
      syncControls();
      try { win.history.replaceState(null, '', win.location.pathname + toSearch(st) + win.location.hash); } catch (e) { /* no history */ }
      msg('Loading…');
      win.fetch(apiUrl(st, { totals: !lastTotals }), { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
        .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b }; }, function () { return { ok: false, b: null }; }); })
        .then(function (x) {
          if (my !== seq) return;
          if (!x.ok || !x.b || !x.b.ok) { drawFailed((x.b && x.b.error) || LOAD_FAILED); return; }
          if (x.b.list && x.b.list.page !== st.page) st.page = x.b.list.page;
          drawTotals(x.b.totals); drawRows(x.b); drawAttention(x.b.attention);
          msg('');
        })
        .catch(function () { if (my === seq) drawFailed(NET_FAILED); });
    }
    function set(patch) { for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) st[k] = patch[k]; st = clean(st); load(); }

    Array.prototype.forEach.call(doc.querySelectorAll('[data-f]'), function (grp) {
      grp.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-v]'); if (!b) return;
        var p = { page: 1 }; p[grp.getAttribute('data-f')] = b.getAttribute('data-v'); set(p);
      });
    });
    Array.prototype.forEach.call(doc.querySelectorAll('[data-days]'), function (b) {
      b.addEventListener('click', function () {
        var n = b.getAttribute('data-days');
        set(n === 'all' ? { from: '', to: '', page: 1 } : { from: addDays(today, -(+n - 1)), to: today, page: 1 });
      });
    });
    $('pmDates').addEventListener('submit', function (e) { e.preventDefault(); set({ from: $('pmFrom').value, to: $('pmTo').value, page: 1 }); });
    $('pmSearch').addEventListener('submit', function (e) { e.preventDefault(); set({ q: $('pmQ').value.trim().replace(/^@+/, ''), page: 1 }); });
    $('pmPrev').addEventListener('click', function () { set({ page: st.page - 1 }); });
    $('pmNext').addEventListener('click', function () { set({ page: st.page + 1 }); });
    $('pmRows').addEventListener('click', function (e) {
      if (e.target.closest('.pm-clear')) { st = clean({}); load(); return; }
      if (e.target.closest('.pm-retry')) { load(); return; }
      var c = e.target.closest('.pm-copy'); if (!c) return;
      var v = c.getAttribute('data-copy');
      var done = function () { c.textContent = 'Copied'; win.setTimeout(function () { c.textContent = 'Copy'; }, 1500); };
      try { if (win.navigator.clipboard) win.navigator.clipboard.writeText(v).then(done, function () {}); } catch (err) { /* no clipboard */ }
    });
    // the filters: always open on a wider screen; on a phone folded into "Filters", open while any filter is set
    var fbox = $('pmFilters');
    if (fbox) {
      fbox.open = phone() ? filtered(st) : true;
      try {
        var mq = win.matchMedia('(max-width: 640px)');
        var wide = function () { if (!mq.matches) fbox.open = true; };
        if (mq.addEventListener) mq.addEventListener('change', wide); else if (mq.addListener) mq.addListener(wide);
      } catch (e) { /* no matchMedia */ }
    }
    // the by-month table: open / closed is remembered on this browser
    var months = $('pmMonthsBox');
    if (months) {
      if (read('pm.months') === '1') months.open = true;
      months.addEventListener('toggle', function () { store('pm.months', months.open ? '1' : null); });
    }
    // the alert switch: a save that fails puts the saved choice back; one that works redraws "Last changed"
    var form = $('pmAlertsForm');
    if (form) {
      var radios = function () { return Array.prototype.slice.call(doc.querySelectorAll('input[name="pmAlerts"]')); };
      var saved = (radios().filter(function (r) { return r.checked; })[0] || { value: 'off' }).value;
      var put = function (v) { radios().forEach(function (r) { r.checked = r.value === v; }); };
      form.addEventListener('change', function (e) {
        var r = e.target.closest('input[name="pmAlerts"]'); if (!r) return;
        var m = $('pmAlertsMsg'); m.textContent = 'Saving…'; m.className = 'adm-msg';
        var fail = function (t) { put(saved); m.textContent = t; m.className = 'adm-msg err'; };
        win.fetch('/api/admin/payments/settings', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
                                                   headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ alerts: r.value }) })
          .then(function (x) { return x.json().then(null, function () { return null; }); })
          .then(function (b) {
            if (!b || !b.ok) { fail(((b && b.error) || 'Not saved.') + ' Nothing changed.'); return; }
            saved = (b.settings && b.settings.alerts) || r.value;
            put(saved);
            var last = $('pmAlertsLast'); if (last) last.textContent = lastChanged(b.settings);
            m.textContent = 'Saved.'; m.className = 'adm-msg ok';
          })
          .catch(function () { fail('Not saved - check the connection. Nothing changed.'); });
      });
    }
    load();
  }

  return { boot: boot, STATUS_WORDS: STATUS_WORDS, COLS: COLS, money: money, coinFmt: coinFmt, shortAddr: shortAddr, when: when, who: who, amount: amount,
           method: method, status: status, points: points, link: link, rowView: rowView, tile: tile, pendingLine: pendingLine, gapLine: gapLine,
           monthRows: monthRows, attention: attention, fromSearch: fromSearch, toSearch: toSearch, apiUrl: apiUrl, csvUrl: csvUrl, filtered: filtered,
           emptyText: emptyText, pageLine: pageLine, sumsLine: sumsLine, lastChanged: lastChanged, addDays: addDays, EMPTY_NONE: EMPTY_NONE,
           EMPTY_FILTERED: EMPTY_FILTERED, STRIPE_OFF: STRIPE_OFF, LOAD_FAILED: LOAD_FAILED, NOT_LOADED: NOT_LOADED };
});
