// /admin/payments' PAGE SCRIPT (public/js/admin-payments.js) booted on a small fake DOM with a mocked fetch - the wiring the view
// functions' tests (test/payments-page.test.js) can't see: a deep link to page 2 asks for the totals and draws them; a load that
// fails replaces every "Loading…" and offers Retry; a chip puts its filter in the fetch, the address and the CSV link; Clear
// filters; the alert switch puts the saved choice back when a save fails and redraws "Last changed" when one works; the filters
// fold on a phone unless one is set; a hand-edited address that isn't valid percent-encoding still boots; the fetch options; By month
// remembered, and a browser whose storage throws still loads and toggles. Made-up data; no network.
//   node --test test/admin-payments-js.test.js     (no database, no network; NODE_PATH = the site's node_modules)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const V = require(path.join(__dirname, "..", "public", "js", "admin-payments.js"));
const tick = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

// ── a small DOM: enough for the script's selectors ──
function matches(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  if (sel[0] === ".") return el.className.split(/\s+/).includes(sel.slice(1));
  if (sel === "[data-f]") return el.attrs["data-f"] != null;
  if (sel === "[data-days]") return el.attrs["data-days"] != null;
  if (sel === "button[data-v]") return el.tag === "button" && el.attrs["data-v"] != null;
  if (sel === 'input[name="pmAlerts"]') return el.tag === "input" && el.attrs.name === "pmAlerts";
  throw new Error("selector not in the fake DOM: " + sel);
}
function El(tag, attrs = {}) {
  let own = "";
  const e = {
    nodeType: 1, tag, attrs: { ...attrs }, className: attrs.class || "", children: [], parent: null, _l: {}, hidden: false, disabled: false, open: false,
    value: "", checked: false, href: "", title: "", colSpan: 1, id: attrs.id || null,
    get firstChild() { return this.children[0] || null; },
    appendChild(c) { c.parent = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parent = null; return c; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; },
    addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); },
    fire(t, target) { let n = this; const ev = { target: target || this, preventDefault() {} }; while (n) { (n._l[t] || []).forEach((f) => f(ev)); n = n.parent; } },
    closest(sel) { let n = this; while (n) { if (matches(n, sel)) return n; n = n.parent; } return null; },
    querySelectorAll(sel) { const out = []; (function walk(n) { for (const c of n.children || []) { if (matches(c, sel)) out.push(c); walk(c); } })(this); return out; },
  };
  Object.defineProperty(e, "textContent", { get() { return own + e.children.map((c) => c.textContent).join(""); },
                                            set(v) { own = String(v); e.children.forEach((c) => { c.parent = null; }); e.children = []; } });
  return e;
}
function page(search, o = {}) {
  const ids = {};
  const body = El("body");
  const add = (parent, tag, id, attrs = {}) => { const e = parent.appendChild(El(tag, { ...attrs, id })); if (id) ids[id] = e; return e; };
  const list = add(body, "section", "list", { "data-today": "2026-12-09" });
  for (const id of ["pmTiles", "pmPending", "pmGap", "pmMonthsBox", "pmAttn", "pmMsg", "pmPage", "pmStripeOff", "pmAlertsMsg", "pmAlertsLast"]) add(body, id === "pmMonthsBox" ? "details" : "p", id);
  ids.pmTiles.appendChild(El("div")).textContent = "…";
  ids.pmPending.textContent = "Loading…";
  const months = add(ids.pmMonthsBox, "tbody", "pmMonths");
  months.appendChild(El("tr")).appendChild(El("td")).textContent = "Loading…";
  ids.pmAttn.appendChild(El("p")).textContent = "Loading…";
  ids.pmMsg.textContent = "Loading…";
  const fbox = add(list, "details", "pmFilters");
  fbox.open = true;                                          // the HTML has it open
  for (const [f, vals] of [["kind", ["", "donation", "subscription"]], ["method", ["", "card", "crypto"]], ["status", ["counted", "refunds", "pending", "not_counted", "all"]]]) {
    const g = fbox.appendChild(El("div", { "data-f": f }));
    for (const v of vals) g.appendChild(El("button", { "data-v": v })).textContent = v || "All";
  }
  for (const n of ["7", "30", "90", "all"]) fbox.appendChild(El("button", { "data-days": n }));
  const dates = add(fbox, "form", "pmDates"); add(dates, "input", "pmFrom"); add(dates, "input", "pmTo");
  const search2 = add(fbox, "form", "pmSearch"); add(search2, "input", "pmQ");
  add(fbox, "a", "pmCsv");
  const rows = add(list, "tbody", "pmRows");
  rows.appendChild(El("tr")).appendChild(El("td")).textContent = "Loading…";
  add(list, "button", "pmPrev"); add(list, "button", "pmNext");
  const form = add(body, "form", "pmAlertsForm");
  const radios = ["off", "inbox", "inbox_telegram"].map((v) => { const r = form.appendChild(El("input", { name: "pmAlerts" })); r.value = v; r.checked = v === (o.alerts || "off"); return r; });
  const document = { getElementById: (id) => ids[id] || null, createElement: (t) => El(t), createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
                     querySelectorAll: (sel) => body.querySelectorAll(sel) };
  const fetched = [], addresses = [];
  const win = {
    document, location: { search: search || "", pathname: "/admin/payments", hash: "" },
    history: { replaceState: (s, t, url) => addresses.push(url) },
    fetch: (url, opts) => {
      fetched.push({ url, opts });
      const r = (o.api || (() => ({ status: 200, body: data() })))(url, opts);
      if (r instanceof Error) return Promise.reject(r);
      return Promise.resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, json: () => Promise.resolve(r.body) });
    },
    localStorage: o.storage || { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => ({ matches: !!o.phone, addEventListener() {} }), navigator: {}, setTimeout,
  };
  V.boot(win);
  return { ids, win, fetched, addresses, radios, fbox };
}
// a made-up API answer: one of alice's card donations, and the totals when asked for
function data(o = {}) {
  const row = { ref: "don-evt_x1", at: Date.UTC(2026, 11, 9, 15), kind: "donation", method: "card", status: "paid", status_word: "paid", who: "account",
                account: "alice", listed: false, anon: false, what: "Support PATV", cents: 2500, currency: "usd", refunded_cents: 0, charged_back_cents: 0,
                kept_cents: 2500, dispute: "none", dispute_open_cents: 0, points: "perks", pts_donor: 0, pts_bonus: 0, ext_ref: "cs_test_x1" };
  const cell = (n, c) => ({ n, received: c, refunded: 0, charged_back: 0, kept: c, disputes: 0, disputed: 0 });
  const cur = { currency: "usd", total: cell(1, 2500), card: cell(1, 2500), crypto: cell(0, 0), donation: cell(1, 2500), subscription: cell(0, 0) };
  const out = { ok: true, stripe: true, attention: { crypto: [], flagged: [], stripe: [], days: 90 },
                list: o.list || { rows: [row], page: o.page || 1, pages: 3, total: 120, per: 50, sums: [{ currency: "usd", ...cell(120, 300000) }] } };
  if (o.totals !== false) {
    out.totals = { today: "2026-12-09", ranges: [["today", "Today"], ["d7", "7 days"], ["d30", "30 days"], ["all", "All time"]].map(([key, label]) => ({ key, label, currencies: [cur] })),
                   pending: o.pending || { n: 0, cents: 0 }, unmatched: 0, months: [{ month: "2026-12", currency: "usd", ...cell(1, 2500) }] };
  }
  return out;
}
const loadingLeft = (ids) => ["pmTiles", "pmPending", "pmMonths", "pmAttn", "pmRows", "pmMsg"].filter((id) => /Loading…|^…$/.test(ids[id].textContent));

test("a deep link to page 2 asks for the totals (totals=1) and draws them; once it has them, later pages don't ask again", async () => {
  const P = page("?pp=2", { api: (url) => {
    const pg = /[?&]page=(\d+)/.exec(url);
    return { status: 200, body: data({ page: pg ? +pg[1] : 1, totals: pg ? /totals=1/.test(url) : true }) };
  } });
  await tick();
  assert.equal(P.fetched[0].url, "/api/admin/payments?page=2&totals=1");
  assert.deepEqual(loadingLeft(P.ids), [], "nothing is stuck on Loading…");
  assert.equal(P.ids.pmTiles.children.length, 4, "the four tiles");
  assert.match(P.ids.pmTiles.textContent, /^Today\$25\.001 payment · \$25\.00 received · \$0\.00 refunded/);
  assert.equal(P.ids.pmPending.textContent, "Received, not counted yet (crypto): none.");
  assert.equal(P.ids.pmMonths.textContent, "2026-121$25.00$0.00$25.00");
  assert.equal(P.ids.pmPage.textContent, "51–100 of 120 · page 2 of 3", "no sums line without a filter");
  P.ids.pmNext.fire("click");
  await tick();
  assert.equal(P.fetched[1].url, "/api/admin/payments?page=3", "it has the totals now");
  P.ids.pmPrev.fire("click"); await tick();
  P.ids.pmPrev.fire("click"); await tick();
  assert.equal(P.fetched[3].url, "/api/admin/payments", "page 1 always gets them");
  assert.deepEqual(P.addresses, ["/admin/payments?pp=2", "/admin/payments?pp=3", "/admin/payments?pp=2", "/admin/payments"]);
});

test("a load that fails: every 'Loading…' becomes 'Couldn't load.', the table says why and offers Retry; Retry draws the page", async () => {
  let fail = true;
  const P = page("", { api: () => (fail ? { status: 500, body: { ok: false, error: "Couldn't load the payments - try again." } } : { status: 200, body: data() }) });
  await tick();
  assert.deepEqual(loadingLeft(P.ids), []);
  assert.equal(P.ids.pmMsg.textContent, "Couldn't load the payments - try again.");
  assert.equal(P.ids.pmMsg.className, "adm-msg err");
  assert.equal(P.ids.pmTiles.textContent, "Couldn't load.");
  assert.equal(P.ids.pmPending.textContent, "Couldn't load.");
  assert.equal(P.ids.pmMonths.textContent, "Couldn't load.");
  assert.equal(P.ids.pmAttn.textContent, "Couldn't load.");
  assert.equal(P.ids.pmRows.textContent, "Couldn't load the payments - try again. Retry");
  const retry = P.ids.pmRows.querySelectorAll(".pm-retry")[0];
  assert.ok(retry, "a Retry button");
  fail = false;
  P.ids.pmRows.fire("click", retry);
  await tick();
  assert.equal(P.fetched.length, 2);
  assert.equal(P.ids.pmMsg.textContent, "");
  assert.match(P.ids.pmRows.textContent, /@alice/);
  assert.equal(P.ids.pmTiles.children.length, 4);
  // the network itself failing says so too
  const N = page("", { api: () => new Error("offline") });
  await tick();
  assert.equal(N.ids.pmMsg.textContent, "Couldn't load the payments - check the connection and try again.");
  assert.deepEqual(loadingLeft(N.ids), []);
});

test("a chip: Crypto puts method=crypto in the fetch, ?pm=crypto in the address and in the CSV link; the sums show for a filtered list", async () => {
  const P = page("");
  await tick();
  const crypto = P.win.document.querySelectorAll("[data-f]").find((g) => g.attrs["data-f"] === "method").children.find((b) => b.attrs["data-v"] === "crypto");
  crypto.fire("click");
  await tick();
  assert.equal(P.fetched[1].url, "/api/admin/payments?method=crypto");
  assert.equal(P.addresses[1], "/admin/payments?pm=crypto");
  assert.equal(P.ids.pmCsv.href, "/api/admin/payments.csv?method=crypto");
  assert.equal(crypto.attrs["aria-pressed"], "true");
  assert.equal(P.ids.pmPage.textContent, "1–50 of 120 · page 1 of 3 · $3,000.00 received · $3,000.00 kept");
});

test("Clear filters: an empty filtered list offers it, and it puts every filter back", async () => {
  const empty = { rows: [], page: 1, pages: 1, total: 0, per: 50, sums: [] };
  const P = page("?pm=crypto&pq=nobody&ps=all", { api: () => ({ status: 200, body: data({ list: empty }) }) });
  await tick();
  assert.equal(P.ids.pmRows.textContent, "Nothing matches these filters. Clear filters");
  P.ids.pmRows.fire("click", P.ids.pmRows.querySelectorAll(".pm-clear")[0]);
  await tick();
  assert.equal(P.fetched[1].url, "/api/admin/payments");
  assert.equal(P.addresses[1], "/admin/payments");
  assert.equal(P.ids.pmQ.value, "");
  assert.equal(P.ids.pmRows.textContent, V.EMPTY_NONE, "unfiltered and empty: no payments yet");
});

test("an empty list with crypto waiting says so - never 'No payments yet'", async () => {
  const empty = { rows: [], page: 1, pages: 1, total: 0, per: 50, sums: [] };
  const P = page("", { api: () => ({ status: 200, body: data({ list: empty, pending: { n: 2, cents: 3000 } }) }) });
  await tick();
  assert.equal(P.ids.pmRows.textContent, "No counted payments yet. 2 crypto transfers arrived and aren't counted yet: see Pending.");
});

test("the alert switch: a failed save puts the saved choice back; a save that works redraws 'Last changed'", async () => {
  let answer = { status: 403, body: { ok: false, error: "Admins only." } };
  const P = page("", { api: (url, opts) => (opts && opts.method === "POST" ? answer : { status: 200, body: data() }) });
  await tick();
  const [off, inbox] = P.radios;
  const pick = (r) => { P.radios.forEach((x) => { x.checked = x === r; }); P.ids.pmAlertsForm.fire("change", r); };
  pick(inbox);
  await tick();
  assert.equal(JSON.parse(P.fetched[1].opts.body).alerts, "inbox");
  assert.deepEqual(P.radios.map((r) => r.checked), [true, false, false], "back on Off: nothing changed");
  assert.equal(P.ids.pmAlertsMsg.textContent, "Admins only. Nothing changed.");
  assert.equal(P.ids.pmAlertsMsg.className, "adm-msg err");
  answer = new Error("offline");
  pick(inbox);
  await tick();
  assert.deepEqual(P.radios.map((r) => r.checked), [true, false, false]);
  assert.equal(P.ids.pmAlertsMsg.textContent, "Not saved - check the connection. Nothing changed.");
  answer = { status: 200, body: { ok: true, settings: { alerts: "inbox", updated: 1, actor: "alice", when: "Dec 9, 2026, 10:00 AM ET" } } };
  pick(inbox);
  await tick();
  assert.deepEqual(P.radios.map((r) => r.checked), [false, true, false]);
  assert.equal(P.ids.pmAlertsMsg.textContent, "Saved.");
  assert.equal(P.ids.pmAlertsLast.textContent, "Last changed Dec 9, 2026, 10:00 AM ET by alice.");
  // and a later failure goes back to the NEW saved choice
  answer = { status: 500, body: { ok: false, error: "Something went wrong - nothing changed." } };
  pick(off);
  await tick();
  assert.deepEqual(P.radios.map((r) => r.checked), [false, true, false]);
});

test("the filters fold on a phone unless one is set; a wider screen always shows them", async () => {
  assert.equal(page("", { phone: true }).fbox.open, false);
  assert.equal(page("?pm=crypto", { phone: true }).fbox.open, true, "a filter is set: open, so it's visible");
  assert.equal(page("", { phone: false }).fbox.open, true);
  await tick();
});

test("the list is fetched with the session cookie, never from a cache, as JSON", async () => {
  const P = page("");
  await tick();
  assert.deepEqual(P.fetched[0].opts, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
  const radio = P.radios[1];
  P.radios.forEach((x) => { x.checked = x === radio; });
  P.ids.pmAlertsForm.fire("change", radio);
  await tick();
  const post = P.fetched.find((f) => f.opts && f.opts.method === "POST");
  assert.deepEqual([post.url, post.opts.credentials, post.opts.cache, post.opts.headers["Content-Type"]],
                   ["/api/admin/payments/settings", "same-origin", "no-store", "application/json"]);
});

test("By month: a remembered open table opens; toggling it is remembered on this browser", async () => {
  const saved = new Map([["pm.months", "1"]]);
  const storage = { getItem: (k) => (saved.has(k) ? saved.get(k) : null), setItem: (k, v) => saved.set(k, String(v)), removeItem: (k) => saved.delete(k) };
  const P = page("", { storage });
  await tick();
  assert.equal(P.ids.pmMonthsBox.open, true);
  P.ids.pmMonthsBox.open = false;
  P.ids.pmMonthsBox.fire("toggle");
  assert.equal(saved.has("pm.months"), false, "closed: forgotten");
  P.ids.pmMonthsBox.open = true;
  P.ids.pmMonthsBox.fire("toggle");
  assert.equal(saved.get("pm.months"), "1");
});

test("storage that throws (a private window, blocked site data): the page loads, and toggling By month never throws", async () => {
  const boom = () => { throw new Error("SecurityError: storage is blocked"); };
  const P = page("", { storage: { getItem: boom, setItem: boom, removeItem: boom } });
  await tick();
  assert.deepEqual(loadingLeft(P.ids), [], "it loaded");
  assert.match(P.ids.pmRows.textContent, /@alice/);
  assert.equal(P.ids.pmMonthsBox.open, false, "nothing remembered: closed");
  for (const open of [true, false]) {
    P.ids.pmMonthsBox.open = open;
    assert.doesNotThrow(() => P.ids.pmMonthsBox.fire("toggle"), "toggle " + (open ? "open" : "closed"));
  }
  // and a window with no localStorage at all
  const Q = page("", { storage: null });
  Q.win.localStorage = undefined;
  await tick();
  assert.doesNotThrow(() => Q.ids.pmMonthsBox.fire("toggle"));
});

test("a hand-edited address that isn't valid percent-encoding: that part is skipped and the page still loads", async () => {
  const P = page("?pq=100%&pk=donation");
  await tick();
  assert.equal(P.fetched[0].url, "/api/admin/payments?kind=donation");
  assert.match(P.ids.pmRows.textContent, /@alice/);
});
