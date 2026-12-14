// history-typescan.js — 1.99apu: a static scan of the site's own source for the transaction types it writes (the helper of
// test/history-types.test.js; not a test file itself).
//
// WRITERS lists every way the site puts a row in transactions (or names one: bonus_winners.type, which history.js shows in
// place of "bonus win"): ledger.post / postOrThrow, the wrappers around it (casino money, the escrow holds / settles, the
// capital / funding / autoescrow / pools / feed / shop / lotto helpers) and every direct INSERT. For each call it reads the
// type argument and works out what strings it can be: a literal, a template (a ${...} it can't follow is HOLE), either side of
// ?: / || / ??, a + concatenation, a local variable or helper function's return in the same file, an object list's `reason`s (a list
// filled by push, walked by a for-of, or a property of what a local function returns, like casino/tourney.js's plan.payouts).
// What it can't follow is a HOLE (an expression text) - the test's allow-list must give each one a reason; a writer call it reads
// nothing at all for is a hole too (only a literal `payouts: []` at the call reads as no payouts).
// It is a scanner, not a JS parser: enough for the shapes this codebase uses; a new shape it misreads shows up as a hole.
"use strict";
const fs = require("fs");
const path = require("path");

const HOLE = "\u0001";

// ── lexing ──
const ID_START = /[A-Za-z_$À-￿]/;
const ID_PART = /[A-Za-z0-9_$À-￿]/;
const PUNCS = ["...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**"];
const REGEX_AFTER = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "=>", "&&", "||", "??",
  "==", "===", "!=", "!==", "return", "typeof", "case", "in", "of", "void", "delete", "throw", "new", "else", "do", "yield", "await"]);

function escLen(src, j) {
  const c = src[j + 1];
  if (c === "u") return src[j + 2] === "{" ? src.indexOf("}", j) - j + 1 : 6;
  if (c === "x") return 4;
  if (c === "\r" && src[j + 2] === "\n") return 3;
  return 2;
}
function unescape1(src, j) {
  const c = src[j + 1];
  const map = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "", "\r": "" };
  if (c in map) return map[c];
  if (c === "u") {
    const hex = src[j + 2] === "{" ? src.slice(j + 3, src.indexOf("}", j)) : src.slice(j + 2, j + 6);
    return String.fromCodePoint(parseInt(hex, 16));
  }
  if (c === "x") return String.fromCharCode(parseInt(src.slice(j + 2, j + 4), 16));
  return c;
}
/** src[i] is the quote -> [cooked, end] */
function readString(src, i) {
  const q = src[i];
  let out = "", j = i + 1;
  while (j < src.length && src[j] !== q) {
    if (src[j] === "\\") { out += unescape1(src, j); j += escLen(src, j); continue; }
    if (src[j] === "\n") break;
    out += src[j++];
  }
  return [out, j + 1];
}
/** src[i] is "`" -> {parts: [str, exprText, str, ...], end} */
function readTemplate(src, i) {
  const parts = [];
  let cur = "", j = i + 1;
  while (j < src.length && src[j] !== "`") {
    if (src[j] === "\\") { cur += unescape1(src, j); j += escLen(src, j); continue; }
    if (src[j] === "$" && src[j + 1] === "{") {
      const e = skipBalanced(src, j + 1);
      parts.push(cur, src.slice(j + 2, e - 1));
      cur = ""; j = e; continue;
    }
    cur += src[j++];
  }
  parts.push(cur);
  return { parts, end: j + 1 };
}
function readRegex(src, i) {
  let j = i + 1, cls = false;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") { j += 2; continue; }
    if (c === "\n") return i + 1;                  // not a regex after all
    if (cls) { if (c === "]") cls = false; j++; continue; }
    if (c === "[") { cls = true; j++; continue; }
    if (c === "/") { j++; break; }
    j++;
  }
  while (j < src.length && /[a-z]/i.test(src[j])) j++;
  return j;
}
/** The tokens of src[from, to); comments dropped. */
function lex(src, from = 0, to = src.length) {
  const toks = [];
  let i = from;
  const prevSig = () => { const p = toks[toks.length - 1]; return p ? (p.k === "id" || p.k === "punc" ? p.v : p.k) : "("; };
  while (i < to) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); i = e < 0 ? to : e; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? to : e + 2; continue; }
    if (c === '"' || c === "'") { const [v, e] = readString(src, i); toks.push({ k: "str", v, s: i, e }); i = e; continue; }
    if (c === "`") { const t = readTemplate(src, i); toks.push({ k: "tpl", parts: t.parts, s: i, e: t.end }); i = t.end; continue; }
    if (c === "/" && REGEX_AFTER.has(prevSig())) { const e = readRegex(src, i); toks.push({ k: "re", v: src.slice(i, e), s: i, e }); i = e; continue; }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] || ""))) {
      let j = i + 1; while (j < to && /[0-9A-Za-z_.]/.test(src[j])) j++;
      toks.push({ k: "num", v: src.slice(i, j), s: i, e: j }); i = j; continue;
    }
    if (ID_START.test(c)) {
      let j = i + 1; while (j < to && ID_PART.test(src[j])) j++;
      toks.push({ k: "id", v: src.slice(i, j), s: i, e: j }); i = j; continue;
    }
    const p = PUNCS.find((x) => src.startsWith(x, i)) || c;
    toks.push({ k: "punc", v: p, s: i, e: i + p.length }); i += p.length;
  }
  return toks;
}
/** src[i] is an opening bracket -> the index just past its partner (strings, templates, comments and regexes skipped). */
function skipBalanced(src, i) {
  let depth = 0, j = i, prev = "(";
  while (j < src.length) {
    const c = src[j];
    if (/\s/.test(c)) { j++; continue; }
    if (c === "/" && src[j + 1] === "/") { const e = src.indexOf("\n", j); j = e < 0 ? src.length : e; continue; }
    if (c === "/" && src[j + 1] === "*") { const e = src.indexOf("*/", j + 2); j = e < 0 ? src.length : e + 2; continue; }
    if (c === '"' || c === "'") { j = readString(src, j)[1]; prev = "str"; continue; }
    if (c === "`") { j = readTemplate(src, j).end; prev = "str"; continue; }
    if (c === "/" && REGEX_AFTER.has(prev)) { j = readRegex(src, j); prev = "re"; continue; }
    if (ID_START.test(c)) { let k = j + 1; while (k < src.length && ID_PART.test(src[k])) k++; prev = src.slice(j, k); prev = REGEX_AFTER.has(prev) ? prev : "id"; j = k; continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    if (c === ")" || c === "]" || c === "}") { depth--; if (depth === 0) return j + 1; prev = ")"; j++; continue; }
    prev = c; j++;
  }
  return src.length;
}
/** `src` with only its code left: string, template, regex and comment contents blanked (same length, newlines kept). */
function codeMask(src) {
  const out = src.replace(/[^\n]/g, " ").split("");
  for (const t of lex(src)) {
    if (t.k === "id" || t.k === "punc" || t.k === "num") for (let i = t.s; i < t.e; i++) out[i] = src[i];
    else { out[t.s] = src[t.s]; out[t.e - 1] = src[t.e - 1]; }
  }
  return out.join("");
}

// ── a small expression parser (enough for the type arguments) ──
const BIN = { "??": 1, "||": 2, "&&": 3, "|": 4, "^": 5, "&": 6, "==": 7, "!=": 7, "===": 7, "!==": 7,
  "<": 8, ">": 8, "<=": 8, ">=": 8, instanceof: 8, in: 8, "<<": 9, ">>": 9, ">>>": 9, "+": 10, "-": 10, "*": 11, "/": 11, "%": 11, "**": 12 };
function parseExpr(toks) {
  let p = 0;
  const peek = () => toks[p];
  const isP = (v) => toks[p] && toks[p].k === "punc" && toks[p].v === v;
  const skipToClose = (o, c) => { let d = 0; while (p < toks.length) { if (isP(o)) d++; if (isP(c)) { d--; if (d === 0) { p++; return; } } p++; } };
  function list(close) {
    const items = [];
    while (p < toks.length && !isP(close)) {
      if (isP(",")) { p++; continue; }
      if (isP("...")) { p++; items.push({ t: "spread", x: assign() }); continue; }
      const before = p;
      items.push(assign());
      if (p === before) p++;
    }
    p++;
    return items;
  }
  function objectLit() {
    const props = [];
    while (p < toks.length && !isP("}")) {
      if (isP(",")) { p++; continue; }
      if (isP("...")) { p++; props.push({ spread: assign() }); continue; }
      let key;
      const t = toks[p];
      if (t.k === "id" || t.k === "str" || t.k === "num") { key = t.v; p++; }
      else if (isP("[")) { p++; key = "[computed]"; assign(); p++; }
      else { p++; continue; }
      if (isP(":")) { p++; props.push({ key, value: assign() }); }
      else if (isP("(")) { skipToClose("(", ")"); if (isP("{")) skipToClose("{", "}"); props.push({ key, value: { t: "fn" } }); }
      else props.push({ key, value: { t: "id", v: key } });
    }
    p++;
    return { t: "obj", props };
  }
  function arrowBody() {
    if (isP("{")) { const s = p; skipToClose("{", "}"); return { t: "fnblock", toks: toks.slice(s, p) }; }
    return assign();
  }
  function primary() {
    const t = peek();
    if (!t) return { t: "none" };
    if (t.k === "str") { p++; return { t: "str", v: t.v }; }
    if (t.k === "tpl") { p++; return { t: "tpl", parts: t.parts }; }
    if (t.k === "num") { p++; return { t: "num", v: t.v }; }
    if (t.k === "re") { p++; return { t: "re" }; }
    if (t.k === "id") {
      if (["await", "typeof", "void", "delete", "new"].includes(t.v)) { p++; const x = unary(); return t.v === "await" || t.v === "new" ? x : { t: "unary", x }; }
      if (t.v === "async") { p++; return primary(); }
      if (t.v === "function") { p++; if (peek() && peek().k === "id") p++; skipToClose("(", ")"); const s = p; skipToClose("{", "}"); return { t: "fnblock", toks: toks.slice(s, p) }; }
      p++;
      if (isP("=>")) { p++; return { t: "arrow", body: arrowBody() }; }
      return { t: "id", v: t.v };
    }
    if (isP("(")) {
      const s = p; skipToClose("(", ")");
      if (isP("=>")) { p++; return { t: "arrow", body: arrowBody() }; }
      return { t: "paren", x: parseExpr(toks.slice(s + 1, p - 1)) };
    }
    if (isP("[")) { p++; return { t: "arr", items: list("]") }; }
    if (isP("{")) { p++; return objectLit(); }
    p++;
    return { t: "other" };
  }
  function postfix() {
    let x = primary();
    for (;;) {
      if (isP(".") || isP("?.")) {
        p++;
        if (isP("(")) { p++; x = { t: "call", callee: x, args: list(")") }; continue; }
        if (isP("[")) { p++; list("]"); x = { t: "member", obj: x, name: "[computed]" }; continue; }
        const n = peek(); p++; x = { t: "member", obj: x, name: n ? n.v : "" }; continue;
      }
      if (isP("(")) { p++; x = { t: "call", callee: x, args: list(")") }; continue; }
      if (isP("[")) { p++; list("]"); x = { t: "index", obj: x }; continue; }
      if (isP("++") || isP("--")) { p++; continue; }
      if (peek() && peek().k === "tpl") { p++; continue; }     // a tagged template
      return x;
    }
  }
  function unary() {
    if (isP("!") || isP("-") || isP("+") || isP("~")) { p++; return { t: "unary", x: unary() }; }
    return postfix();
  }
  function binary(min) {
    let left = unary();
    for (;;) {
      const t = peek();
      if (!t) return left;
      const op = t.k === "punc" || t.k === "id" ? t.v : null;
      const prec = op && BIN[op];
      if (!prec || prec < min) return left;
      p++;
      left = { t: "bin", op, l: left, r: binary(prec + 1) };
    }
  }
  function cond() {
    const c = binary(1);
    if (isP("?")) { p++; const a = assign(); if (isP(":")) p++; const b = assign(); return { t: "cond", c, a, b }; }
    return c;
  }
  function assign() {
    const x = cond();
    if (peek() && peek().k === "punc" && /^(=|\+=|\|\|=|\?\?=)$/.test(peek().v)) { p++; return { t: "assign", target: x, value: assign() }; }
    return x;
  }
  const out = assign();
  return Object.assign(out, { _end: p });
}

/** A node back to (roughly) its source - the hole's name in the allow-list. */
function unparse(n) {
  if (!n) return "";
  switch (n.t) {
    case "str": return JSON.stringify(n.v);
    case "tpl": return "`" + n.parts.map((x, i) => (i % 2 ? "${" + x + "}" : x)).join("") + "`";
    case "num": case "id": return n.v;
    case "member": return unparse(n.obj) + "." + n.name;
    case "index": return unparse(n.obj) + "[...]";
    case "call": return unparse(n.callee) + "(" + n.args.map(unparse).join(", ") + ")";
    case "paren": return "(" + unparse(n.x) + ")";
    case "cond": return unparse(n.c) + " ? " + unparse(n.a) + " : " + unparse(n.b);
    case "bin": return unparse(n.l) + " " + n.op + " " + unparse(n.r);
    case "unary": return "!" + unparse(n.x);
    case "arr": return "[...]";
    case "obj": return "{...}";
    default: return n.t;
  }
}

// ── where a name gets its value ──
/** The start of the top-level statement around `at` (the last line before it that starts in column 0 with code). */
function topStart(code, at) {
  let i = code.lastIndexOf("\n", at - 1);
  while (i > 0) {
    const c = code[i + 1];
    if (c && !/[\s})\]/*]/.test(c)) return i + 1;
    i = code.lastIndexOf("\n", i - 1);
  }
  return 0;
}
function returnsOf(body, at) {
  if (!body) return [];
  if (body.t !== "fnblock") return [{ node: body, at }];
  const out = [];
  for (let i = 0; i < body.toks.length; i++) {
    if (body.toks[i].k === "id" && body.toks[i].v === "return") out.push({ node: parseExpr(body.toks.slice(i + 1)), at: body.toks[i].s });
  }
  return out;
}
/**
 * Where `name` gets its value, seen from `at`: its assignments in the enclosing top-level statement before `at` (a local), else its
 * column-0 declarations (a module constant); a function: `function name(` or `name = (...) =>` (its return expressions).
 * -> [{value, at} | {fn: true, returns: [{node, at}]}]
 */
function defsOf(ctx, name, at) {
  const src = ctx.src;
  const code = ctx.mask || (ctx.mask = codeMask(src));
  const esc = name.replace(/[$]/g, "\\$");
  const found = [];
  const take = (from, mAt) => {
    const x = parseExpr(lex(src, from, Math.min(src.length, from + 4000)));
    if (x.t === "arrow") found.push({ fn: true, returns: returnsOf(x.body, from) });
    else if (x.t === "fnblock") found.push({ fn: true, returns: returnsOf(x, from) });
    else found.push({ value: x, at: mAt });
  };
  const re = new RegExp(`(?<![\\w$.])${esc}\\s*(=|\\|\\|=|\\?\\?=)(?![=>])`, "g");
  re.lastIndex = topStart(code, at);
  let m;
  while ((m = re.exec(code)) && m.index < at) take(m.index + m[0].length, m.index);
  if (!found.length) {
    const top = new RegExp(`^(?:const|let|var)\\s+${esc}\\s*=(?![=>])`, "gm");
    while ((m = top.exec(code))) take(m.index + m[0].length, m.index);
  }
  const fre = new RegExp(`\\bfunction\\s+${esc}\\s*\\(`, "g");
  while ((m = fre.exec(code))) {
    const close = skipBalanced(src, m.index + m[0].length - 1);
    const bopen = code.indexOf("{", close);
    found.push({ fn: true, returns: returnsOf({ t: "fnblock", toks: lex(src, bopen, skipBalanced(src, bopen)) }) });
  }
  return found;
}

/**
 * The strings an expression can evaluate to -> {strs: [a template: HOLE for a part it can't follow], holes: [expression texts]}.
 * ctx: {src, mask, at (where the expression is), seen}
 */
function alts(n, ctx, depth = 0, at = ctx.at) {
  const R = (strs, holes = []) => ({ strs, holes });
  const hole = (x) => R([], [unparse(x)]);
  const both = (a, b) => R([...a.strs, ...b.strs], [...a.holes, ...b.holes]);
  if (!n || depth > 12) return R([]);
  switch (n.t) {
    case "str": return R([n.v]);
    case "tpl": {
      let acc = [""];
      for (let i = 0; i < n.parts.length; i++) {
        if (i % 2 === 0) { acc = acc.map((a) => a + n.parts[i]); continue; }
        const sub = alts(parseExpr(lex(n.parts[i])), ctx, depth + 1, at);
        const opts = sub.strs.length && !sub.holes.length && sub.strs.length <= 6 ? sub.strs : [HOLE];
        const next = [];
        for (const a of acc) for (const o of opts) next.push(a + o);
        acc = next.slice(0, 64);
      }
      return R(acc);
    }
    case "paren": return alts(n.x, ctx, depth + 1, at);
    case "cond": return both(alts(n.a, ctx, depth + 1, at), alts(n.b, ctx, depth + 1, at));
    case "bin": {
      if (n.op === "||" || n.op === "??") return both(alts(n.l, ctx, depth + 1, at), alts(n.r, ctx, depth + 1, at));
      if (n.op === "&&") return alts(n.r, ctx, depth + 1, at);
      if (n.op === "+") {
        const a = alts(n.l, ctx, depth + 1, at), b = alts(n.r, ctx, depth + 1, at);
        if (!a.strs.length && !b.strs.length) return hole(n);
        const la = a.strs.length && !a.holes.length ? a.strs : [HOLE];
        const lb = b.strs.length && !b.holes.length ? b.strs : [HOLE];
        const out = [];
        for (const x of la) for (const y of lb) out.push(x + y);
        return R(out.slice(0, 64));
      }
      return hole(n);
    }
    case "call": {
      const c = n.callee;
      if (c.t === "id" && c.v === "String" && n.args.length) return alts(n.args[0], ctx, depth + 1, at);
      if (c.t === "member" && ["slice", "substring", "trim", "trimEnd", "trimStart", "toString"].includes(c.name)) {
        const r = alts(c.obj, ctx, depth + 1, at);
        const nums = n.args.map((x) => (x.t === "num" ? Number(x.v) : NaN));
        if (["slice", "substring"].includes(c.name) && nums.length && nums.every(Number.isFinite)) {
          r.strs = r.strs.map((s) => (s.includes(HOLE) ? s : s.slice(...nums)));
        }
        return r;
      }
      if (c.t === "id") {
        const r = R([]);
        for (const f of defsOf(ctx, c.v, at).filter((d) => d.fn)) {
          for (const e of f.returns) { const s = alts(e.node, ctx, depth + 1, e.at); r.strs.push(...s.strs); r.holes.push(...s.holes); }
        }
        if (r.strs.length || r.holes.length) return r;
      }
      return hole(n);
    }
    case "id": {
      if (n.v === "undefined" || n.v === "null") return R([]);
      if (ctx.seen.has(n.v)) return R([]);
      const ds = defsOf(ctx, n.v, at).filter((d) => !d.fn);
      if (!ds.length) return hole(n);
      ctx.seen.add(n.v);
      const r = R([]);
      for (const d of ds) { const s = alts(d.value, ctx, depth + 1, d.at); r.strs.push(...s.strs); r.holes.push(...s.holes); }
      ctx.seen.delete(n.v);
      return r.strs.length || r.holes.length ? r : hole(n);
    }
    default: return hole(n);
  }
}
/** `for (const <name> of <list>)` before `at` in the enclosing top-level statement -> the last one {value: list node, at} | null */
function forOfDef(ctx, name, at) {
  const src = ctx.src, code = ctx.mask || (ctx.mask = codeMask(src));
  const re = new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+${name.replace(/[$]/g, "\\$")}\\s+of\\b`, "g");
  re.lastIndex = topStart(code, at);
  let m, last = null;
  while ((m = re.exec(code)) && m.index < at) {
    const close = skipBalanced(src, code.indexOf("(", m.index));
    last = { value: parseExpr(lex(src, m.index + m[0].length, close - 1)), at: m.index };
  }
  return last;
}
/** What is pushed into the list `name` before `at`: `name.push(x)` / `(c ? other : name).push(x)` -> [{value, at}] */
function pushesInto(ctx, name, at) {
  const src = ctx.src, code = ctx.mask || (ctx.mask = codeMask(src));
  const re = new RegExp(`(?<![\\w$.])${name.replace(/[$]/g, "\\$")}\\s*\\)?\\s*\\.\\s*push\\s*\\(`, "g");
  re.lastIndex = topStart(code, at);
  const out = [];
  let m;
  while ((m = re.exec(code)) && m.index < at) for (const a of argsAt(src, m.index + m[0].length - 1)) out.push({ value: a.node, at: m.index });
  return out;
}
/**
 * The object literals an expression can be (a payouts / legs list: an array, a .map's arrow, a local variable - its pushes and the
 * list a for-of variable walks too -, a property of an object it can follow, a local function's return, either branch).
 * -> {objs: [{o: the object node, at: where it is}], holes}. Never silently empty for a list it can't see: a list defined [] that
 * nothing visible fills is a hole.
 */
function objsOf(n, ctx, at, depth = 0) {
  const R = (objs, holes = []) => ({ objs, holes });
  const join = (xs) => xs.reduce((a, b) => R([...a.objs, ...b.objs], [...a.holes, ...b.holes]), R([]));
  if (!n) return R([]);
  if (depth > 8) return R([], [unparse(n)]);
  switch (n.t) {
    case "obj": return R([{ o: n, at }]);
    case "arr": return join(n.items.map((x) => objsOf(x, ctx, at, depth + 1)));
    case "cond": return join([objsOf(n.a, ctx, at, depth + 1), objsOf(n.b, ctx, at, depth + 1)]);
    case "paren": return objsOf(n.x, ctx, at, depth + 1);
    case "member": {                                  // plan.payouts: the `payouts` of each object `plan` can be
      const base = objsOf(n.obj, ctx, at, depth + 1);
      if (!base.objs.length) return R([], [unparse(n)]);
      return join([R([], base.holes.length ? [unparse(n)] : []), ...base.objs.map(({ o, at: oat }) => {
        const v = propOf(o, n.name);
        return v ? objsOf(v, ctx, oat, depth + 1) : R([], [unparse(n)]);
      })]);
    }
    case "call": {
      if (n.callee.t === "member" && ["map", "flatMap"].includes(n.callee.name) && n.args[0] && n.args[0].t === "arrow") {
        return join(returnsOf(n.args[0].body, at).map((r) => objsOf(r.node, ctx, r.at, depth + 1)));
      }
      if (n.callee.t === "member" && ["filter", "slice", "concat"].includes(n.callee.name)) return objsOf(n.callee.obj, ctx, at, depth + 1);
      const fns = n.callee.t === "id" ? defsOf(ctx, n.callee.v, at).filter((d) => d.fn) : [];   // a local function: what it returns
      if (fns.length) return join(fns.flatMap((f) => f.returns.map((r) => objsOf(r.node, ctx, r.at, depth + 1))));
      return R([], [unparse(n)]);
    }
    case "id": {
      let ds = defsOf(ctx, n.v, at).filter((d) => !d.fn);
      const fo = forOfDef(ctx, n.v, at);             // `for (const p of list)`: the nearest binding wins
      if (fo && ds.every((d) => d.at < fo.at)) ds = [fo];
      if (!ds.length) return R([], [unparse(n)]);
      const pushed = pushesInto(ctx, n.v, at);
      const r = join([...ds.map((d) => objsOf(d.value, ctx, d.at, depth + 1)), ...pushed.map((p) => objsOf(p.value, ctx, p.at, depth + 1))]);
      // a list defined [] and filled some way the scan doesn't see: a hole, never "no payouts"
      if (!r.objs.length && !r.holes.length && ds.some((d) => d.value.t === "arr")) return R([], [unparse(n)]);
      return r;
    }
    default: return R([], [unparse(n)]);
  }
}

/** The arguments of the call whose "(" is at src[open]: [{node, text}] */
function argsAt(src, open) {
  const toks = lex(src, open + 1, skipBalanced(src, open) - 1);
  const args = [];
  let p = 0;
  while (p < toks.length) {
    const x = parseExpr(toks.slice(p));
    const used = Math.max(1, x._end || 0);
    args.push({ node: x, text: src.slice(toks[p].s, toks[p + used - 1] ? toks[p + used - 1].e : toks[p].e).replace(/\s+/g, " ") });
    p += used;
    if (toks[p] && toks[p].k === "punc" && toks[p].v === ",") p++;
  }
  return args;
}
const propOf = (node, key) => {
  if (!node || node.t !== "obj") return undefined;
  const hit = node.props.find((x) => x.key === key);
  return hit ? hit.value : undefined;
};
const each = (prop, field) => ({ each: prop, field });

// ── the writers ──
// id: a name for messages; re: the call up to its "(" ; file: only in these files; own: skip the function's own definition;
// pick(args) -> what to read: a node, or each(listNode, field) for the `field` of every object in a list.
const NOT_NULL = (a) => a && !(a.node.t === "id" && ["null", "undefined"].includes(a.node.v));
const WRITERS = [
  { id: "ledger.post", re: /(?:(?<![\w$.])(?:ledger|L)|require\(\s*["'](?:\.{1,2}\/)+ledger["']\s*\))\s*\.\s*(?:post|postOrThrow)\s*\(/g,
    skip: /^escrow\/(?!ledger\.js)/, pick: (a) => [a[2]] },
  { id: "autoescrow.credit", re: /(?:require\(\s*["'](?:\.{1,2}\/)+autoescrow["']\s*\)|(?<![\w$.])autoescrow)\s*\.\s*credit\s*\(/g, pick: (a) => [a[2]] },
  { id: "funding payout", re: /(?:(?<![\w$.])(?:funding|F)|require\(\s*["'](?:\.{1,2}\/)+funding["']\s*\)|\(await fundingReady\(\)\))\s*\.\s*(?:fundPayout|fundPayoutEx|queueClaim)\s*\(/g,
    pick: (a) => [NOT_NULL(a[3]) ? a[3] : a[2]] },
  { id: "casino money", re: /(?<![\w$.])money\s*\.\s*(?:charge|credit)\s*\(/g, file: /^casino\//, pick: (a) => [a[3]] },
  { id: "casino stake", re: /(?<![\w$.])stake\s*\(/g, file: /^casino\/service\.js$/, own: true, pick: (a) => [a[4]] },
  { id: "capital wallet", re: /(?<![\w$.])C\s*\.\s*wallet\s*\(/g, file: /^capital\//, pick: (a) => [a[2]] },
  { id: "shop move", re: /(?<![\w$.])move\s*\(/g, file: /^shop\.js$/, own: true, pick: (a) => [a[2]] },
  { id: "feed charge", re: /(?<![\w$.])(?:chargeFor|refund)\s*\(/g, file: /^feedstore\.js$/, own: true, pick: (a) => [a[2]] },
  { id: "likeness payOut", re: /(?<![\w$.])payOut\s*\(/g, file: /^likeness\.js$/, own: true, pick: (a) => [a[2]] },
  { id: "lotto refundPurchase", re: /(?<![\w$.])refundPurchase\s*\(/g, file: /^lotto\/service\.js$/, own: true, pick: (a) => [a[1]] },
  { id: "wager refundHold", re: /(?<![\w$.])refundHold\s*\(/g, file: /^escrow\/wagers\.js$/, own: true, pick: (a) => [a[1]] },
  { id: "escrow hold / refund", re: /(?:(?<![\w$.])(?:L|esc)|ESC\(\))\s*\.\s*(?:holdInTx|refundInTx)\s*\(/g, pick: (a) => [propOf(a[0] && a[0].node, "reason") || a[0]] },
  { id: "escrow hold / refund (own)", re: /(?<![\w$.])(?:holdInTx|refundInTx)\s*\(/g, file: /^escrow\/ledger\.js$/, own: true,
    pick: (a) => [propOf(a[0] && a[0].node, "reason") || a[0]] },
  { id: "escrow settle / grant", re: /(?:(?<![\w$.])(?:L|esc)|ESC\(\))\s*\.\s*(?:settleInTx|grantInTx)\s*\(/g, pick: (a) => [each(propOf(a[0] && a[0].node, "payouts"), "reason")] },
  { id: "escrow settle / grant (own)", re: /(?<![\w$.])(?:settleInTx|grantInTx)\s*\(/g, file: /^escrow\/ledger\.js$/, own: true,
    pick: (a) => [each(propOf(a[0] && a[0].node, "payouts"), "reason")] },
  { id: "budget spend", re: /(?:(?<![\w$.])(?:B|budget)|require\(\s*["'](?:\.{1,2}\/)+(?:policy\/)?budget["']\s*\))\s*\.\s*spendInTx\s*\(/g,
    pick: (a) => { const o = a[0] && a[0].node; const legs = propOf(o, "legs"); return legs ? [each(legs, "reason")] : propOf(o, "reason") ? [propOf(o, "reason")] : []; } },
  { id: "pools charge", re: /(?:(?<![\w$.])(?:P|pools|patroutes)|require\(\s*["'](?:\.{1,2}\/)+(?:pools|patroutes)["']\s*\))\s*\.\s*charge\s*\(/g,
    pick: (a) => [propOf(a[0] && a[0].node, "reason")] },
  { id: "pools fund", re: /(?:(?<![\w$.])(?:P|pools)|require\(\s*["'](?:\.{1,2}\/)+pools["']\s*\))\s*\.\s*fund\s*\(/g,
    pick: (a) => [propOf(a[0] && a[0].node, "type") || propOf(a[0] && a[0].node, "flow")] },
  { id: "INSERT INTO transactions / bonus_winners", re: /(?<![\w$.])(?:runQuery|run|db\.run)\s*\(/g, sql: true },
  { id: "chatwinner body", re: /(?<![\w$])(?:axios|http|deps\.http)\s*\.\s*post\s*\(/g, when: (a) => a[0] && /chatwinner/.test(a[0].text),
    pick: (a) => [propOf(a[1] && a[1].node, "type")] },
];
const SQL_RE = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(transactions|bonus_winners)\s*\(([^)]*)\)\s*(?:VALUES\s*\(([^)]*)\)|SELECT\s+([\s\S]*?)\s+FROM\b)/i;

/** The site's own server code: every .js outside node_modules, the tests and the browser / template folders. */
const SKIP_DIRS = /^(?:node_modules|test|public|views|uploads|docs|locales|data|deploy|ci|\.git|\.github)(?:\/|$)/;
function sourceFiles(repo, rel = "") {
  const out = [];
  for (const e of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
    const r = rel ? rel + "/" + e.name : e.name;
    if (SKIP_DIRS.test(r) || e.name === "node_modules") continue;
    if (e.isDirectory()) out.push(...sourceFiles(repo, r));
    else if (e.name.endsWith(".js")) out.push(r);
  }
  return out;
}

/** The SQL writer: the type column of an INSERT INTO transactions / bonus_winners -> its value node. */
function sqlPick(f, a) {
  const first = a[0] && a[0].node;
  const sql = first && (first.t === "str" ? first.v : first.t === "tpl" ? first.parts.filter((_, i) => i % 2 === 0).join("?") : "");
  const m = SQL_RE.exec(sql || "");
  if (!m || f === "ledger.js") return null;                 // ledger.js is post() itself: its callers are the ledger.post writer
  const cols = m[2].split(",").map((s) => s.trim()), vals = (m[3] || m[4]).split(",").map((s) => s.trim());
  const v = vals[cols.indexOf("type")];
  if (/^'.*'$/.test(v)) return [{ t: "str", v: v.slice(1, -1) }];
  if (v !== "?") return [{ t: "id", v: `${m[1]}.type ${v}` }];
  const qi = vals.slice(0, cols.indexOf("type")).filter((x) => x === "?").length;
  const params = a[1] && a[1].node;
  return [params && params.t === "arr" && params.items[qi] ? params.items[qi] : { t: "id", v: `${m[1]}.type param ${qi}` }];
}

/** -> [{file, line, writer, strs, holes}] for every writer call in the site's source. */
function scan(repo) {
  const out = [];
  for (const f of sourceFiles(repo)) {
    const src = fs.readFileSync(path.join(repo, f), "utf8");
    const ctx = { src, mask: null, seen: new Set(), at: 0 };
    for (const W of WRITERS) {
      if ((W.file && !W.file.test(f)) || (W.skip && W.skip.test(f))) continue;
      W.re.lastIndex = 0;
      let m;
      while ((m = W.re.exec(src))) {
        const open = m.index + m[0].length - 1;
        ctx.mask = ctx.mask || codeMask(src);
        if (ctx.mask[open] !== "(") continue;                                            // in a string or a comment
        if (W.own && /\bfunction\s*$/.test(ctx.mask.slice(Math.max(0, m.index - 20), m.index))) continue;   // the definition itself
        const a = argsAt(src, open);
        if (W.when && !W.when(a)) continue;
        const picked = W.sql ? sqlPick(f, a) : W.pick(a).map((x) => (x && x.node ? x.node : x));
        if (!picked) continue;
        ctx.at = m.index;
        const line = src.slice(0, m.index).split("\n").length;
        for (const x of picked) {
          const r = { strs: [], holes: [] };
          if (x && x.each !== undefined) {
            if (!x.each) r.holes.push(`${x.field} of (no list)`);
            const os = x.each ? objsOf(x.each, ctx, m.index) : { objs: [], holes: [] };
            for (const { o, at } of os.objs) {
              const v = propOf(o, x.field);
              if (!v) { r.holes.push(`${x.field} of {...}`); continue; }
              ctx.seen = new Set();
              const s = alts(v, ctx, 0, at);
              r.strs.push(...s.strs); r.holes.push(...s.holes);
            }
            r.holes.push(...os.holes.map((h) => `${x.field} of ${h}`));
            // nothing read and nothing it couldn't follow: only right for a literal [] at the call ("payouts: []")
            if (!r.strs.length && !r.holes.length && !(x.each && x.each.t === "arr" && !x.each.items.length)) r.holes.push(`${x.field} of ${unparse(x.each)} (nothing found)`);
          } else if (x) {
            ctx.seen = new Set();
            const s = alts(x, ctx, 0, m.index);
            r.strs.push(...s.strs); r.holes.push(...s.holes);
            if (!r.strs.length && !r.holes.length) r.holes.push(`${unparse(x)} (nothing found)`);
          } else r.holes.push("(no type argument)");
          out.push({ file: f, line, writer: W.id, strs: [...new Set(r.strs)], holes: [...new Set(r.holes)] });
        }
      }
    }
  }
  return out;
}

module.exports = { scan, sourceFiles, codeMask, lex, parseExpr, alts, WRITERS, HOLE };
