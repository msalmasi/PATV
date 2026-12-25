// 1.99anx: the process-wide crash guard (processguard.js) - FIRST, before anything starts a timer, opens the DB or loads a module
// with async setup. An unhandled rejection used to end the whole site (Node 22), and inside the prod updater's post-deploy check
// that rolls the deploy back. Now: while the site starts (until it listens + 10 s) a rejection is still fatal - logged, exit 1, so a
// deploy that can't start is still rolled back instead of serving half-started; after that it is logged (status + answer + stack
// frames, never the error object / its headers) and the site keeps running. An uncaught exception logs and exits 1, as before.
require("./processguard").guardProcess(process, { label: "site", bootFatal: true });
// 1.99jk: the VPS runs Node 16, which has no global fetch; mediarequests / mediainvites / mediaweb / stripebilling use it
// (their tests ran on Node 20, so they passed). node-fetch 2 has the same API for what they use.
if (typeof globalThis.fetch !== "function") {
  const nf = require("node-fetch");
  globalThis.fetch = nf; globalThis.Headers = globalThis.Headers || nf.Headers;
  globalThis.Request = globalThis.Request || nf.Request; globalThis.Response = globalThis.Response || nf.Response;
}
// 1.99fb: the SQLite connections wait up to 5 s for a lock (busy_timeout) on libuv pool threads; give the pool room so
// a waiting statement can't starve the one holding the lock (default 4). Must be set before anything uses the pool.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = "16";
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const app = express();
const fs = require("fs");
const path = require("path");
const port = Number(process.env.PORT) || 3000;
const sqlite3 = require("sqlite3").verbose();
const { v4: uuidv4 } = require("uuid");
const { fileURLToPath } = require("url");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const morgan = require("morgan");
const {
  registerUser,
  loginUser,
  updateUsername,
  updateEmail,
  updatePassword,
  updateDisplayname,
  updateAvatar,
  avatarUpload,
  updateDiscordId,
  updateTwitchId,
  updateCamfrogUsername,
  verifyCamfrogLink,
  awardBadge,
  xpForNextLevel,
  updateLevel,
  awardBonus,
  generateUniqueUsername
} = require("./user.controller");
const { createTables, runQuery, getQuery } = require("./dbUtils");
const SP = require("./siteperms");   // 1.99ack: the website's capabilities (siteperms.js)
const { goldDailyLimit, GOLD_BASE, GOLD_PER_LEVEL } = require("./goldwheel");   // 1.99fj: gold wheel limit = 100 + 25 x level + boosts
const authenticateToken = require("./middleware/authenticateToken");
const { issueLogin, refreshLogin, clearLogin } = require("./middleware/loginCookie");
const guard = require("./middleware/authGuard");
const { moveUserRows } = require("./accountMerge");
const providerMerge = require("./providermerge");      // 1.99fy: Twitch / Discord account merges (security)
const plexSso = require("./plexsso");                // 1.99jr: Sign in with Plex
const ssoLinks = require("./ssolinks");              // 1.99lb: the shared SSO flow (Telegram, Google) + last-method guard
const ssoConf = require("./ssoconf");                // 1.99lb: Sign-in methods switches (/admin/users#signin)
const telegramSso = require("./telegramsso");        // 1.99lb: Sign in with Telegram (Login Widget)
const googleSso = require("./googlesso");            // 1.99lb: Sign in with Google (OIDC + PKCE)
const appleSso = require("./applesso");              // Sign in with Apple (OIDC code, form_post, ES256 client secret)
const invites = require("./invites");                // 1.99anv: sign-ups open / invite-only + member invites (/settings/invites, /admin/users#invites)
const oauthLink = require("./oauthlink");              // 1.99gb: link rewards, provider email capture, Twitch headers
const displaynames = require("./displaynames");
const stale = require("./staleaccounts");          // 1.99bm: archived (stale) accounts
const siteBan = require("./siteban");              // 1.99aoi: site bans lock the account out (sign-in, sessions, bot paths)
stale.ensure();
stale.ensureNotice();                                // 1.99bs: the archive warning window
const twitchLogin = require("./twitchlogin");       // 1.99bu: users.twitchLogin, saved at Twitch sign-in
twitchLogin.ensure();
stale.startNoticeTimers();
setTimeout(() => require("./accountMerge").ensureCamfrogUnique(), 3000);   // 1.99bs: one account per Camfrog login
// 1.99tc: username history (renames + merges) and its one-time backfill - the resolver for stale names from Pepe (usernames.js)
setTimeout(() => require("./usernames").backfillOnce(), 8000);
setTimeout(() => require("./userlookup").ensureProviderUnique().catch(() => {}), 3500);   // 1.99fy: one account per Twitch / Discord id
setTimeout(() => displaynames.ready().catch((e) => console.error("[displaynames] schema:", e.message)), 2000);
const cookieParser = require("cookie-parser");
const session = require("express-session");
const flash = require("connect-flash");
const crypto = require("crypto");
const sgMail = require("@sendgrid/mail");
const multer = require("multer");
const sharp = require("sharp");
// 1.99anw review: no libvips operation cache, for the whole process. Each cached load kept its decoder's memory, and the cache's
// own 50 MB limit doesn't count that memory: 8 profile photos uploaded one after another (40 Mpx progressive JPEGs, 230 KB each)
// left the process 917 MB bigger with the cache, 4 MB without it. The site decodes pictures people upload, each one once, so
// the cache rarely saved a decode (imagebudget.js).
sharp.cache(false);
const AWS = require("aws-sdk");
// 1.99anw: multer 2 behind uploadguard.js - the admin badge form's (text fields only; the profile photo's is user.controller's
// avatarUpload). A parser error is a 400 / 413 answer, never an exception that ends the process (review 1.99anw).
const UG = require("./uploadguard");
const upload = UG.badgeFormUpload(multer);
const axios = require("axios");
const querystring = require("querystring");

const { Resend } = require("resend");
const instanceResend = new Resend(process.env.RESEND_API_KEY);

// AWS S3 configuration
const s3 = new AWS.S3({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION,
});

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

let MemoryStore = session.MemoryStore;

// 1.99aax: no search engines / AI crawlers - /robots.txt (link-preview bots allowed) + X-Robots-Tag on every response
require("./crawlers").register(app);

// 1.99gk: nginx's auth_request for RTMP-slot HLS on Approved pads (hlsauth.js) - before the session / body middleware,
// so the per-segment check stays cheap and never makes a session
require("./hlsauth").register(app);

// 1.99acd: the Web Push service worker (webpush.js serveWorker) - before cookie-parser and the session / activity
// middleware: browsers re-fetch it on their own (soft updates after navigations and pushes), and that must not extend a
// sign-in (the one its notifications are bound to), count as a visit, or run the nav counts. It needs no user.
app.get("/sw.js", require("./webpush").serveWorker);

// 1.99anw plexhook: Plex's webhook (POST /api/plex/webhook/<secret>, plexhook.js) - a machine-to-machine call like Apple's
// server-to-server notifications: before the cookie / session / body middleware (Plex sends no cookie and no Origin, so no CSRF
// check applies and no session is made for it). It parses its own multipart body; a wrong secret falls through to the 404.
require("./plexhook").registerEarly(app);

// Cookie Parser Middleware
app.use(cookieParser(process.env.APP_SESSION_SECRET));
// 1.99wj: server-side sign-in sessions (sessions.js) - a revoked / expired session is a signed-out request for everything
// below (req.cookies.jwt is removed), and a cookie from before sessions is converted into one here. Must stay right after
// cookie-parser, before anything reads the login cookie.
const loginSessions = require("./sessions");
app.use(loginSessions.gate);
// S1 F13 (chatsweep.js): after a sign-out (the patv_chat_sweep marker), the next signed-out page deletes the chat widget's
// per-account IndexedDB databases (layout.ejs, views/partials/chat-sweep.ejs); after the gate, so a request with a live
// login never gets it
app.use(require("./chatsweep").locals);
// Sign in with Apple (applesso.js): the two routes Apple calls CROSS-SITE - the form_post callback and the server-to-server
// notifications - go here, before the session middleware: that POST carries no SameSite=Lax cookie, so a session made for it
// would overwrite the member's real one. They parse their own bodies.
appleSso.registerEarly(app);

app.use(
  session({
    secret: process.env.APP_SESSION_SECRET,
    resave: true,
    saveUninitialized: true,
    cookie: { secure: "auto" }, // This should be set based on your environment.
  })
);

app.use(flash());

// // Sessuib
// app.use(session({
//     secret: process.env.APP_SESSION_SECRET,
//     resave: true,  // Forces the session to be saved back to the session store, even if the session was never modified
//     saveUninitialized: false,  // Don't create session until something stored
//     cookie: { secure: 'auto' }  // Use 'auto' to secure cookies only if the connection is secure
// }));

// Set the view engine to ejs
app.set("view engine", "ejs");
// 1.99xi: the level tier name ("🐸 Froglet") for any view - levelTier(level, t) (leveltiers.js, data/level-tiers.json)
app.locals.shareLinkBase = () => require("./sharelinks").activeBase();
app.locals.levelTier = (level, t) => require("./leveltiers").labelOf(level, t);

// Set the views directory
app.set("views", "./views");
// 1.99dt: <%- ul(name) %> / <%- padLink(room) %> in any view: names link to PATV profiles, rooms to pads (userlinks.js)
require("./userlinks").install(app);
// 1.99ek: <%- boostMark(activePat, cls) %> - the shared 🚀 boost badge (boostmark.js)
require("./boostmark").install(app);

// Set morgan logging
// app.use(morgan("combined"));

// Custom middleware test
// app.use((req, res, next) => {
//   console.log("Request method: ", req.params);
//   next();
// });

// Reject an API request that has no valid session, rather than letting the route dereference
// req.user and throw a 500. addUser deliberately proceeds regardless of token validity (pages need
// to render logged-out), so any route that actually REQUIRES a user has to say so.
// These are fetch/XHR endpoints, so answer with JSON — a redirect would be useless to the caller.
function requireUser(req, res, next) {
  if (!req.user || !req.user.userId) {
    return res
      .status(401)
      .json({ success: false, message: req.t ? req.t("err.session_expired") : "Your session has expired — please log in again." });
  }
  next();
}

// Helper Middleware for Auth
async function addUser(req, res, next) {
  // Always define req.user (null when not logged in) so callers can test it consistently — it used
  // to be left *undefined* when there was no cookie at all, which reads differently from null.
  // Verified synchronously: the old callback form called next() outside the callback, which only
  // happens to work because jwt.verify is synchronous for a string secret.
  req.user = null;
  const token = req.cookies.jwt;
  if (token) {
    let decoded = null;
    try {
      decoded = jwt.verify(token, process.env.SECRET_KEY);
    } catch (err) {
      decoded = null; // expired or tampered — treat as logged out
    }
    if (decoded) {
      // Current name/class from the DB, sliding renewal, sign-out if the account is gone
      // (middleware/loginCookie.js). A DB hiccup keeps the token's view rather than logging out.
      try {
        req.user = await refreshLogin(res, decoded, getQuery);
      } catch (err) {
        console.error("login refresh failed:", err.message);
        req.user = decoded;
      }
    }
  }
  next(); // Proceed regardless of token validity; use requireUser to demand a session
}

// Connect to SQLite database
const db = new sqlite3.Database("./myapp.db", (err) => {
  if (err) {
    console.error("Error opening database " + err.message);
  } else {
    console.log("Database connected.");
    createTables();
  }
});
require("./sqlitecfg").tune(db, { label: "index" });   // 1.99fb: busy_timeout + WAL (sqlitecfg.js)
require("./dbUtils").startCheckpoints();               // hourly wal_checkpoint(TRUNCATE) so myapp.db-wal stays small

module.exports = db;

app.use(cors());
// Parse JSON bodies — except /api/media, which carries clips (several MB of base64) and parses
// with its own larger limit in media.js.
app.use((req, res, next) => (req.path === "/api/media" || req.path === "/api/medialib/bot" || req.path === "/api/staking/sync" || req.path === "/api/userstats/sync" || req.path === "/api/econ/charges" || req.path === "/api/econ/participation" || req.path === "/api/roomstats/sync" || req.path === "/api/bridge/sync" || req.path === "/api/bridge/cfstickers" || req.path === "/api/gifs/search" || req.path === "/api/bridge/sync/v2" || req.path === "/api/bridge/audio" || req.path === "/api/bridge/snap" || req.path === "/api/bridge/micclip" || req.path === "/api/bridge/evidence" || req.path === "/api/bridge/evidence/upload" || req.path === "/api/bridge/camclip" || req.path === "/api/feed/aigen/chunk" || req.path === "/api/pepe/help/sync" || req.path === "/api/automkt/sync" || req.path === "/api/gtf/bot/import" || req.path === "/api/pools/admin/import" || req.path === "/api/escrow/admin/import" || req.path === "/api/gangs/admin/import" || req.path === "/api/capital/admin/import" || req.path === "/api/econ/docs/put" || req.path === "/api/policy/bot/config" || req.path === "/api/policy/bot/report" || req.path === "/api/policy/admin/cutover" || req.path === "/api/policy/bot/handover/chunk" || req.path === "/api/fed/admin/import" || req.path === "/api/achievements/admin/import" || req.path === "/api/achievements/bot/events" || req.path === "/api/gtf/bot/put" || req.path === "/api/gtf/bot/sheet-mirror" || req.path === "/api/gtf/bot/overlay" || req.path === "/api/premium/stripe/webhook" || req.path === "/api/soundboards/bot/audio" || req.path === "/api/soundboards/bot/room-clip" || req.path === "/api/voices/bot/import" || req.path === "/api/likeness/sync" || req.path === "/api/voiceclone/bot/recorded" || req.path === "/api/bot/upload/chunk" || req.path === "/api/privacy/export/bot/chunk" || req.path.startsWith("/internal/") ? next() : express.json()(req, res, next)));   // 1.99rh: the soundboard WAV uploads / imports parse their own (bigger) bodies; wave 2 WP-5: Pepe's evidence clips (evidence.js - its parser never logs a body); 1.99acm: /internal/ (hubinbound.js) verifies the raw signed body; 1.99ajc dockfu (D4): /api/gifs/search parses its own body with a 4 kB limit (gifs.js) - parsed here first, that limit never applied
app.use(express.urlencoded({ extended: true }));   // (form bodies only: the hub's signed calls are JSON or empty, so it never reads them)
// 1.99acf: per-caller bot keys (botkeys.js, R-11): an X-PATV-Key header is resolved here (after the body parsers - the request
// context lives in AsyncLocalStorage, which multer would lose; no bot route uses it) and isBotToken() / isPlatformBot() below
// answer for the key's caller. Observe by default: the shared tokens still work and every use of them is counted.
const botkeys = require("./botkeys");
app.use(botkeys.middleware);
botkeys.start();
// 1.99ajn padppl: 🌐⛔ network bans (netban.js - DARK until an admin switches them on): ONE gate in front of the write routes they cover -
// feed posts / comments / edits / crossposts / uploads / AI generations, stories (and their replies / tips), DMs (send, uploads, groups,
// adding people, renaming), and a pad's chat / commands / clips / snapshots / 🐸 Pepe actions / gifts / stage cam and booking from the
// website, plus /api/stage/book and its queue. Pad-scope bans apply to the pad the request is FOR: the /api/rooms/:slug in the path, the
// post's own pads (a comment, an edit, a crosspost) or the body's community / rooms / pads / room / pad. Staff and a ban's exempt accounts
// pass; bot-token routes are never matched; the answer never names an address. Review fixes: sign-in is NOT gated here - sessions.signIn
// knows the account (staff / exempt pass a password form too) - and sign-up is refused inside each account creator, before it exists.
// A request that passes notes the network for its account (net_seen: a keyed code, never the address).
const NB_ROUTES_ = [
  [/^\/api\/feed\/(posts|uploads|aigen)(\/|$)/, "post"], [/^\/api\/feed\/comments\/[^/]+\/edit$/, "post"],
  [/^\/api\/stories\/(mine|upload|[^/]+\/(reply|post|tip))(\/|$)/, "post"],
  [/^\/api\/messages\/(send|uploads|groups)(\/|$)/, "post"], [/^\/api\/messages\/c\/[^/]+\/(rename|members)$/, "post"],
  [/^\/api\/rooms\/[^/]+\/(say|cmd|clip|snap|snapframe|camclip|micclip|pepe|gift|book|stage\/book|stage\/cam|feed\/aigen-room)(\/|$)/, "say"],
  [/^\/api\/stage\/(book|queue)$/, "say"],
];
app.use(async (req, res, next) => {
  if (req.method !== "POST") return next();
  const NB = require("./netban");
  if (!NB.isOn()) return next();
  const p = req.path, hit = NB_ROUTES_.find((r) => r[0].test(p));
  if (!hit) return next();
  const kind = hit[1];
  try {
    await new Promise((r) => addUser(req, res, r));
    // the pads this request is for (only looked up when some ban is pad-scope)
    const roomIds = [];
    if (NB.hasPadBans()) {
      const RW = require("./roomsweb"), b = req.body && typeof req.body === "object" ? req.body : {};
      const slugs = [];
      let m;
      if ((m = /^\/api\/rooms\/([^/]+)\//.exec(p))) { try { slugs.push(decodeURIComponent(m[1])); } catch (e) { /* bad slug */ } }
      for (const k of ["community", "room", "pad"]) if (typeof b[k] === "string" && b[k]) slugs.push(b[k]);
      for (const k of ["rooms", "pads", "communities"]) if (Array.isArray(b[k])) for (const x of b[k].slice(0, 10)) if (typeof x === "string" && x) slugs.push(x);
      for (const s of slugs.slice(0, 12)) { const R = await RW.resolveRoom(String(s).slice(0, 128)).catch(() => null); if (R && R.id) roomIds.push(String(R.id)); }
      let postId = null;
      if ((m = /^\/api\/feed\/posts\/([^/]+)\//.exec(p))) postId = m[1];
      else if ((m = /^\/api\/feed\/comments\/([^/]+)\/edit$/.exec(p))) postId = ((await getQuery("SELECT post_id FROM feed_comments WHERE id = ?", [m[1]]).catch(() => []))[0] || {}).post_id || null;
      if (postId) for (const r of await getQuery("SELECT room_id FROM feed_post_rooms WHERE post_id = ? LIMIT 20", [String(postId)]).catch(() => [])) roomIds.push(String(r.room_id));
    }
    const why = await NB.refusal(req, { roomIds, user: req.user || null });
    if (why) return res.status(403).json({ ok: false, code: "network", error: why });
    if (req.user && req.user.userId) NB.note(req.user.userId, req, kind).catch(() => {});
  } catch (e) { /* fail open: every other check still runs */ }
  next();
});
// link previews (og.js): every page knows its absolute URL for the Open Graph tags
const og = require("./og");
const userstats = require("./userstats");
const profileLayout = require("./profilelayout");
// 1.99ade: ogPage(title) = layout.ejs's default card for this render (og.defaultCard): the title signed into /og/page.png only
// when it can only be site text (2xx, no query string, a route without parameters, signed out) - else the generic card
app.use((req, res, next) => {
  res.locals.ogBase = og.origin(req); res.locals.ogPath = req.originalUrl.split("?")[0];
  res.locals.ogPage = (title) => og.defaultCard(req, res, title);
  next();
});
// the nav's inbox bell: unread count for signed-in page views (inbox.js, one indexed COUNT)
const inbox = require("./inbox");
app.use(inbox.navCount);
const messages = require("./messages");             // 1.99cp: direct messages (/messages)
app.use(messages.navCount);
app.use(require("./follows").navPads);       // 1.99za: the pads you follow, for the nav's "My pads"
// welcome bonus (welcome.js, 1.99bg): a device id for every browser + signed-in activity days
const welcome = require("./welcome");
const cookieUserId = (req) => {
  const token = req.cookies && req.cookies.jwt;
  if (!token || !process.env.SECRET_KEY) return null;
  try { return (require("jsonwebtoken").verify(token, process.env.SECRET_KEY) || {}).userId || null; } catch (e) { return null; }
};
app.use(welcome.middleware(cookieUserId));
welcome.start();
// 1.99bs: an account warned it'll be archived - a signed-in page view keeps it, with a one-time banner
app.use(stale.noticeMiddleware(cookieUserId));
// 1.99jo: the site's language (i18n.js) - res.locals.t / lang / dir for every page; saved preference > cookie >
// Accept-Language > English. /language, /lang/:code, /api/settings/language, /i18n/:code.json
const i18n = require("./i18n");
app.use(i18n.middleware(cookieUserId));
// 1.99aoi: a site-banned login the session gate just refused (req.siteLock) - the page it opens says why (the sign-in form shows it)
app.use(siteBan.flashMiddleware);
i18n.register(app, { addUser, cookieUserId });
i18n.ensure();                                       // the user_language table + the saved preferences, into memory
// 1.99kf: "Suggest a better translation" (/translate) + the admins' review (/admin/translations); accepted suggestions
// are a runtime overlay on the catalogs (translation_overrides) until tools/i18n-overrides.js folds them into locales/
const i18nfeedback = require("./i18nfeedback");
i18nfeedback.register(app, { addUser });
i18nfeedback.init().catch((e) => console.error("[i18nfeedback] init:", e.message));
// 1.99jx: the viewer's time zone (tz.js) - res.locals.tz / tzTime(ts, style) / tzFmt; saved choice (Edit profile ->
// Time zone) > the browser's zone (patv_tz cookie, set by public/js/localtime.js) > UTC. /api/settings/timezone
const tz = require("./tz");
app.use(tz.middleware(cookieUserId));
tz.register(app, { addUser });
tz.ensure();                                         // the user_timezone table + the saved choices, into memory
// 1.99anv: 🚪 guest access (guestaccess.js) - a section an admin turned off for signed-out visitors (/admin/users#guests) answers its
// pages with "Sign in to see <Section>" and its JSON GETs with 401 {error: "sign_in"}; res.locals.guestHides(href) / guestOff(key)
// hide it from the navbar, the footer and the homepage. After the language middleware (the page is translated), before every route.
// Never: the homepage, sign-in / sign-up, legal pages, bots, webhooks, OBS overlays and embeds (guestaccess.NEVER). All on by default.
const guestAccess = require("./guestaccess");
app.use(guestAccess.middleware);

let clients = []; // Keep track of connected clients for SSE

// S1 V2 (release L4): the chat hub's vendored widget (public/js/patv-chat/, chatwidget.js) - its content-hashed files
// `immutable`, manifest.json / releases.json revalidated, nosniff; mounted before the general /public so its headers win
app.use("/public/js/patv-chat", require("./chatwidget").staticFiles());
// 1.99aek: the widget's badge icons - /public/img/ach/<id>.png is the achievement art under public/img/badges/ach/ (badgeicons.js)
require("./badgeicons").register(app);
// Serve static files from the public directory
app.use("/public", express.static("public"));
// 1.99hl: the site icon - the pixel Pepe (public/favicon.ico 16/32/48 + PNGs). Browsers ask for /favicon.ico and
// /apple-touch-icon.png at the root whether or not a page links them, so serve both there (they were 404s).
const ICON_CACHE = { maxAge: "7d" };
app.get("/favicon.ico", (req, res) => res.sendFile(path.join(__dirname, "public", "favicon.ico"), ICON_CACHE));
app.get(["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"], (req, res) =>
  res.sendFile(path.join(__dirname, "public", "img", "apple-touch-icon.png"), ICON_CACHE));
// Cosmetics: res.locals.cosmeticName(username) for name colors on any page, + the profile's equipped items
const cosmetics = require("./cosmetics");
cosmetics.locals(app);

// Health check for the deploy pipeline: up, and the database answers.
app.get("/healthz", (req, res) => {
  db.get("SELECT 1 AS ok", (err) => {
    if (err) return res.status(503).json({ ok: false, error: "database" });
    res.json({ ok: true, uptime: Math.round(process.uptime()) });
  });
});

// Homepage (home.js): live stats, the live Camfrog room, games, top 5, personal strip
require("./home").register(app, { addUser, xpForNextLevel });
require("./terms").register(app, { addUser });   // 1.99cc: /terms, /privacy, POST /api/terms/accept
require("./guidelines").register(app, { addUser });   // 1.99dc: /guidelines - Padiquette, the site-wide community guidelines
require("./styleguide").register(app, { addUser });   // 1.99pj: /styleguide - the design system's living styleguide (public/css/ds.css, docs/design-system.md)

// The admin area (adminweb.js, 1.99cu): /admin Overview + section pages in one shell; /admin/panel -> /admin.
// Same gate as the old /admin/panel: Admin or Staff, else a flash + /login.
require("./adminweb").register(app, { addUser });
// 1.99cy: the XP card's POST /api/admin/update-level (preview, then confirm; admins only; no level-up rewards; audited)
require("./adminxp").register(app, { addUser });
// 1.99acf: bot keys & the chat seam (R-11 + S0): GET /api/botkeys/whoami, /admin/keys (owners change keys / switches), v1 chat
// tickets + the JWKS (chatticket.js; off until a key is configured and hubseam.tickets is on), the hub outbox + heartbeat
// (huboutbox.js; nothing is sent while HUB_V1_URL is unset), bridge spans (bridgespans.js)
botkeys.register(app);
require("./adminkeys").register(app, { addUser });
SP.register(app);   // 1.99ack: the website's capabilities (siteperms.js) - overrides loaded + kept fresh; res.locals.can in views
require("./adminroles").register(app, { addUser });   // 1.99acj: /admin/roles - Pepe's roles & per-command permissions, edited with his !role / !perm rules (pepeperms.js)
// owner answers 2026-10-20 (2): 🔌 /admin/backends - the hand-overs Pepe's panel used to flip (lotto, stashes, GTF, polls, the
// cosmetic drop table, the AI judge), switched from the site (a Pepe owner's for the lotto / stashes; audited) + Pepe's read of
// the wishes, POST /api/pepe/backends (backends.js)
require("./backends").register(app, { addUser, isBotToken });
require("./chatticket").register(app, { addUser });
// S1 V2 (release L4): the chat widget's <patv-modtools> admin hosts, /admin/chat/<reports|held|modlog|bans|audit|switches>
// (chatwidget.js; /admin/chat itself, the break-glass form, is release L1's)
require("./chatwidget").register(app, { addUser });
require("./huboutbox").start();
// S1 V1 (release L1, ADR 0007 D15): 💬 /admin/chat - the chat hub's break-glass form: CHAT_HUB and each pad's chat backend
// (chatswitches.js; on = a Pepe owner's with a confirm step, off = any admin's, one click; audited; never calls the hub)
require("./adminchat").register(app, { addUser });
// 1.99acm: the hub's signed calls into v1 (R-14 S0): GET /internal/v1/snapshot/<topic>, POST /internal/v1/outbox/rewind
// (hubinbound.js; 404 until HUB_V1_IN_KEY_ID / HUB_V1_IN_KEY are set; nginx denies /internal/ publicly)
require("./hubinbound").register(app);
require("./bridgespans").start();
const eventsAuth = require("./eventsauth");
eventsAuth.init().catch((e) => console.error("[eventsauth] init:", e.message));

// Welcome bonus admin (welcome.js, 1.99bg): settings, the last decisions, "pay anyway". Admins only.
async function welcomeAdmin(req) {
  if (!req.user || !req.user.userId) return null;
  const u = (await getQuery("SELECT username, class FROM users WHERE userId = ?", [req.user.userId]))[0];
  return SP.can(u, "users.welcome_stale") ? u : null;
}
app.get("/api/admin/welcome", addUser, async (req, res) => {
  try {
    if (!(await welcomeAdmin(req))) return res.status(403).json({ error: "admins only" });
    res.json(await welcome.adminView());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/admin/welcome/config", addUser, async (req, res) => {
  try {
    if (!guard.sameSite(req)) return res.status(403).json({ error: "cross-site request refused" });
    const a = await welcomeAdmin(req);
    if (!a) return res.status(403).json({ error: "admins only" });
    const c = await welcome.setConfig(req.body || {});
    console.log(`[welcome] config set by ${a.username}: ${JSON.stringify(c)}`);
    res.json({ ok: true, config: c });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Stale-account cleanup (1.99bs): the warning window's dates and counts for the admin panel card.
app.get("/api/admin/stale", addUser, async (req, res) => {
  try {
    if (!(await welcomeAdmin(req))) return res.status(403).json({ error: "admins only" });
    res.json(await stale.noticeSummary());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// 1.99ga: transaction rows whose account no longer exists (orphantx.js) - who, how many, how much, and the
// account they were merged into when that is known (the one-shot fix-orphan-transactions.js re-homes those).
app.get("/api/admin/ledger/orphans", addUser, async (req, res) => {
  try {
    if (!(await welcomeAdmin(req))) return res.status(403).json({ error: "admins only" });
    const ot = require("./orphantx");
    const rows = await ot.report(getQuery);          // unresolved only (1.99gg)
    const done = await ot.resolved(getQuery);        // made good by staff: listed separately, counted nowhere else
    res.json({ ids: rows.length, rows: rows.reduce((t, r) => t + r.rows, 0), net: rows.reduce((t, r) => t + r.net, 0), orphans: rows,
               resolved: { rows: done.length, ids: new Set(done.map((r) => r.userId)).size, net: done.reduce((t, r) => t + r.points, 0), list: done } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Pepe: the Camfrog logins still warned (he PMs them when he sees them), and "I saw this login"
// (they're active again: the warning is cleared).
app.get("/api/stale/notice-logins", async (req, res) => {
  if (!isBotToken(req.get("x-bot-token") || req.query.password)) return res.status(403).json({ error: "unauthorized" });
  try { res.json(await stale.pendingLogins()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/stale/seen", async (req, res) => {
  const b = req.body || {};
  if (!isBotToken(b.password)) return res.status(403).json({ error: "unauthorized" });
  try { res.json({ ok: true, cleared: await stale.seenLogin(b.login, "seen in Camfrog") }); } catch (e) { res.status(500).json({ error: e.message }); }
});
// owner answers 2026-10-20 (1): "pay anyway" moves PAT to a member - a Pepe OWNER's; the handler lives in welcome.js
// (payRoute) so the test mounts the same code
app.post("/api/admin/welcome/pay", addUser, (req, res) => welcome.payRoute(req, res));

// Just for fun
app.get("/friendo", (req, res) => {
  res.render("friendo", { title: "friendo" });
});

// Example route with authentication middleware
app.get("/protected", authenticateToken, (req, res) => {
  res.json({ message: "Protected route accessed successfully." });
});

// ── Sign in / register / password reset pages (views/login.ejs, register.ejs, forgotPassword.ejs,
// resetPassword.ejs; handlers in user.controller.js; helpers in middleware/authGuard.js) ──
// Everything an auth page renders with: flash messages, what the visitor typed last time (never a
// password), and a safe "return to" path - ?next= when given, else the page they came from.
// 1.99zl: the auth forms carry a per-form token (hidden "_ft", guard.formTokenMw) so a browser that hides the
// origin ("Origin: null" - privacy modes, in-app webviews) can still sign in / reset; see guard.authFormOk.
app.get(["/login", "/register", "/forgot-password", "/reset-password/:token"], guard.formTokenMw);
// 1.99anv: the sign-up pages know whether sign-ups are invite-only and which invite this browser carries (res.locals.signupInvite,
// invites.viewMw - it also parks ?invite=<code>); the Twitch / Discord / Google / Apple / Plex start routes park ?invite= too, so the
// code survives the provider's round trip (invites.js)
app.get(["/register", "/login", "/auth/sso/new", "/auth/plex/new", "/claim/:token"], invites.viewMw);
app.get(["/auth/twitch", "/auth/discord", "/auth/google", "/auth/apple", "/auth/plex"], invites.captureMw);

function authView(req, extra) {
  let form = {};
  // the newest one wins (two posts without a page view in between leave two)
  try { form = JSON.parse(req.flash("authForm").slice(-1)[0] || "{}") || {}; } catch (e) { form = {}; }
  return Object.assign({
    user: req.user ? req.user.username : null,
    errors: [...new Set(req.flash("error"))],   // repeated posts shouldn't stack the same message
    success: [...new Set(req.flash("success"))],
    form,
    next: guard.safeNext(req.query.next) || guard.refererNext(req) || "",
    plexSso: plexSso.enabled(),          // 1.99jr: the "Plex" button (auth-oauth partial)
    tgSso: telegramSso.button(),         // 1.99lb: the "Telegram" button ({botId} or null)
    googleSso: googleSso.enabled(),      // 1.99lb: the "Google" button
    appleSso: appleSso.enabled(),        // the "Apple" button (Sign in with Apple)
  }, extra || {});
}

app.get("/register", addUser, (req, res) => {
  if (req.user && req.user.username) return res.redirect(guard.safeNext(req.query.next) || `/u/${encodeURIComponent(req.user.username)}`);
  res.render("register", authView(req));
});

app.get("/login", addUser, (req, res) => {
  if (req.user && req.user.username) return res.redirect(guard.safeNext(req.query.next) || `/u/${encodeURIComponent(req.user.username)}`);
  // 1.99jr: back from Sign in with Plex with an unlinked Plex account ("I already have an account") - signing in links it
  const pp = plexSso.pendingFor(req);
  // 1.99lb: the same after Sign in with Telegram / Google (ssolinks.js)
  const sp = pp ? null : ssoLinks.pendingFor(req);
  const spView = sp ? { ssoPending: { provider: sp.provider, label: (ssoLinks.PROVIDERS[sp.provider] || {}).label || sp.provider,
                                      who: sp.handle ? "@" + sp.handle : (sp.name || sp.email || "") }, next: guard.safeNext(req.query.next) || sp.next || "" } : null;
  res.render("login", authView(req, pp ? { plexPending: { username: pp.username }, next: guard.safeNext(req.query.next) || pp.next || "" } : spView));
});
// 1.99jr: 📼 Sign in with Plex (plexsso.js) - /auth/plex, /auth/plex/callback, /auth/plex/new, /auth/plex/create
plexSso.register(app, { addUser, authView });
// 1.99lb: ✈️ Sign in with Telegram + G Sign in with Google, through the shared flow (ssolinks.js: /auth/sso/new|create|cancel)
ssoLinks.register(app, { addUser, authView });
telegramSso.register(app, { addUser });
googleSso.register(app, { addUser });
appleSso.register(app, { addUser });   // /auth/apple, /auth/apple/link, /auth/apple/continue, /api/sso/apple/unlink (+ registerEarly above)
ssoConf.register(app, { addUser });
invites.register(app, { addUser });   // 1.99anv: GET /signup, /settings/invites, /api/invites*, /api/admin/invites*
guestAccess.register(app, { addUser });   // 1.99anv: GET/POST /api/admin/guest-access (the 🚪 Guest access card, /admin/users#guests)

// ── OAuth (Twitch / Discord) sign-in ──
// `state` ties the callback to the browser that started it: without it, someone could send you a
// callback link carrying THEIR code and link their Twitch/Discord to your account (or sign you in
// as them). The start route also remembers where to return to.
function oauthBegin(req, provider) {
  const state = crypto.randomBytes(18).toString("hex");
  req.session.oauth = { provider, state, next: guard.safeNext(req.query.next), at: Date.now() };
  return state;
}
function oauthCheck(req, provider) {
  const o = req.session && req.session.oauth;
  if (req.session) delete req.session.oauth;
  const got = typeof req.query.state === "string" ? req.query.state : "";
  if (!o || o.provider !== provider || !o.state || got.length !== o.state.length) return null;
  if (Date.now() - (o.at || 0) > 15 * 60 * 1000) return null;
  if (!crypto.timingSafeEqual(Buffer.from(got), Buffer.from(o.state))) return null;
  return o;
}
// The session cookie is per host: start on the same host the provider will call back to.
function oauthHostBounce(req, redirectUri) {
  try {
    const cb = new URL(redirectUri);
    if (cb.host && req.get("host") && cb.host !== req.get("host")) return cb.origin + req.originalUrl;
  } catch (e) { /* bad config: carry on */ }
  return null;
}
function oauthFail(req, res, msg) {
  req.flash("error", msg);
  return res.redirect("/login");
}

// HTTP GET endpoint for verifying endpoint
app.get("/verify-email", async (req, res) => {
  const { token } = req.query;
  const sql = `SELECT userId, tokenExpires FROM users WHERE emailVerificationToken = ?`;

  try {
    const results = await getQuery(sql, [token]);
    if (!results || results.length === 0) {
      req.flash("error", "Invalid or expired token");
      return res.redirect("/login");
    }

    const result = results[0];
    if (new Date(result.tokenExpires) < new Date()) {
      req.flash("error", "Token has expired");
      return res.redirect("/login");
    }

    const updateSql = `UPDATE users SET isEmailVerified = 1, emailVerificationToken = NULL, tokenExpires = NULL WHERE userId = ?`;
    const updateResult = await runQuery(updateSql, [result.userId]);
    if (updateResult.changes > 0) {
      // Award badge for email verification
      await oauthLink.safeBadge(result.userId, 'ilovespam');   // 1.99gb: a badge problem never fails the verification
      req.flash("success", "Email verified successfully!");
    } else {
      req.flash("error", "No changes made to the database.");
    }
    res.redirect("/login");
  } catch (error) {
    console.error("Failed to verify email", error);
    req.flash("error", "Server error");
    res.redirect("/login");
  }
});

app.get("/auth/twitch", (req, res) => {
  const redirectUri = process.env.TWITCH_AUTH_CALLBACK;
  if (!redirectUri || !process.env.TWITCH_CLIENT_ID) return oauthFail(req, res, "Twitch sign-in isn't available right now.");
  const bounce = oauthHostBounce(req, redirectUri);
  if (bounce) return res.redirect(bounce);
  const twitchAuthUrl = `https://id.twitch.tv/oauth2/authorize?${querystring.stringify(
    {
      client_id: process.env.TWITCH_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: oauthLink.TWITCH_SCOPE,        // 1.99gb: user:read:email only (subscriptions was never used)
      state: oauthBegin(req, "twitch"),
    }
  )}`;
  res.redirect(twitchAuthUrl);
});

app.get("/auth/twitch/callback", async (req, res) => {
  if (req.query.error || !req.query.code) return oauthFail(req, res, "Twitch sign-in was cancelled.");
  const oauth = oauthCheck(req, "twitch");
  if (!oauth) return oauthFail(req, res, "That Twitch sign-in expired or didn't start here. Please try again.");
  try {
    const code = req.query.code;
    const redirectUri = process.env.TWITCH_AUTH_CALLBACK;

    // Exchange code for an access token
    const tokenResponse = await axios.post(
      "https://id.twitch.tv/oauth2/token",
      querystring.stringify({
        client_id: process.env.TWITCH_CLIENT_ID,
        client_secret: process.env.TWITCH_SECRET_KEY,
        code: code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );

    const accessToken = tokenResponse.data.access_token;

    // Use the access token to get user information from Twitch
    const userProfileResponse = await axios.get(
      "https://api.twitch.tv/helix/users",
      {
        headers: oauthLink.twitchHeaders(accessToken),   // 1.99gb: Client-ID from TWITCH_CLIENT_ID (was hard-coded)
      }
    );

    const twitchUser = userProfileResponse.data.data[0];
    if (!twitchUser || !twitchUser.id) throw new Error("no Twitch user in the response");
    // 1.99bu: keep the real Twitch login (the channel name) fresh on whichever account holds this id;
    // saved again below once a link / new account exists
    await twitchLogin.save(twitchUser.id, twitchUser.login);

    // Attempt to decode the existing JWT from the cookie
    let currentUser;
    let signedUp = false;   // 1.99wj: this sign-in created the account (no new-device notice)
    if (req.cookies.jwt) {
      try {
        currentUser = jwt.verify(req.cookies.jwt, process.env.SECRET_KEY);
      } catch (error) {
        console.error("JWT verification failed:", error);
      }
    }

    if (currentUser) {
      // Check if Twitch ID is already associated with another account
      const existingTwitchUser = await getQuery(
        "SELECT * FROM users WHERE twitchId = ? AND userId != ?",
        [twitchUser.id, currentUser.userId]
      );
      if (existingTwitchUser.length > 0) {
        // There is another user with the same Twitch ID
        // Temporarily store necessary info in session or another store
        req.session.conflict = {
          existingUserId: existingTwitchUser[0].userId,
          existingPAT: existingTwitchUser[0].points_balance,
          currentUserId: currentUser.userId,
          currentUserUsername: currentUser.username,
          twitchId: twitchUser.id,
          twitchDisplayname: twitchUser.display_name,
          twitchLogin: twitchLogin.clean(twitchUser.login),
          email: twitchUser.email || null,          // 1.99gb: added to the account after a merge (captureEmail)
          emailVerified: !!twitchUser.email,        // Twitch only reports a verified address
        };
        return res.redirect("/resolve-twitch-conflict"); // Redirect to a page to handle the decision
      } else {
        // No conflict, update current user with Twitch ID. 1.99gb: the id is saved FIRST - the badge / bonus
        // come after and can't block it (oauthlink.linkRewards; the legacy flag alone no longer blocks them)
        const prior = (await getQuery(`SELECT twitchBonus FROM users WHERE userId = ?`, [currentUser.userId]))[0];
        await runQuery(
          "UPDATE users SET twitchId = ?, twitchDisplayname = ?, twitchBonus = ?, twitchBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
          [twitchUser.id, twitchUser.display_name, 1, currentUser.userId]
        );
        await twitchLogin.save(twitchUser.id, twitchUser.login);
        await oauthLink.linkRewards({ userId: currentUser.userId, provider: "twitch", providerId: twitchUser.id, priorFlag: prior ? prior.twitchBonus : 1 });
        await oauthLink.captureAndNotify(req, { userId: currentUser.userId, username: currentUser.username, provider: "twitch",
                                                email: twitchUser.email, verified: !!twitchUser.email });
        return res.redirect("/settings/account#connections");   // 1.99vz: Connections live on Settings -> Account
      }
    } else {
      // Handle new or returning Twitch users
      const existingUser = await getQuery(
        "SELECT * FROM users WHERE twitchId = ?",
        [twitchUser.id]
      );

      // Returning User Found
      if (existingUser.length > 0) {
        currentUser = existingUser[0];
        await siteBan.assertSignIn(currentUser, req);   // 1.99aoi: a site-banned account stops here, before anything is touched (siteban.js)
        // 1.99anv: an account the Twitch bot made while sign-ups are invite-only needs an invite for its FIRST website sign-in (invites.js)
        const shadow_ = await invites.shadowGate(req, currentUser.userId);
        if (!shadow_.ok) return invites.refuseOauth(req, res, shadow_);
        // 1.99gb: an account with no / a placeholder / an unverified email gets Twitch's verified one
        await oauthLink.captureAndNotify(req, { userId: currentUser.userId, username: currentUser.username, provider: "twitch",
                                                email: twitchUser.email, verified: !!twitchUser.email });
      } else {
        // No user found, check if there is a user with the same email.
        // (Twitch only reports a verified email address)
        const existingTwitchEmail = twitchUser.email ? await getQuery(
          "SELECT userId, username, class, isEmailVerified, twitchId FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1",
          [twitchUser.email]
        ) : [];
        // 1.99fy: auto-link only into an account whose email it has VERIFIED and which has no other
        // Twitch - else anyone could register a PATV account under someone's address and have their
        // Twitch sign-in land in it (or take over an account already linked to another Twitch)
        if (existingTwitchEmail.length > 0 && !providerMerge.emailLinkable(existingTwitchEmail[0], "twitchId", twitchUser.id)) {
          return oauthFail(req, res, "An account with this email already exists. Sign in to it, then link Twitch from your profile.");
        }
        if (existingTwitchEmail.length > 0) {
          await siteBan.assertSignIn(existingTwitchEmail[0], req);   // 1.99aoi: never link Twitch onto a site-banned account it can't sign in to
          const prior = (await getQuery(`SELECT twitchBonus FROM users WHERE userId = ?`, [existingTwitchEmail[0].userId]))[0];
          await runQuery(
            "UPDATE users SET twitchId = ?, twitchDisplayname = ?, twitchBonus = ?, twitchBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
            [twitchUser.id, twitchUser.display_name, 1, existingTwitchEmail[0].userId]
          );
          await oauthLink.linkRewards({ userId: existingTwitchEmail[0].userId, provider: "twitch", providerId: twitchUser.id, priorFlag: prior ? prior.twitchBonus : 1 });
          currentUser = existingTwitchEmail[0];
        } else {
          // 1.99ajn padppl (review fix): a network ban (netban.js) refuses the new account BEFORE it exists - never an orphan account
          const nbWhy_ = await require("./netban").newAccountRefusal(req);
          if (nbWhy_) return oauthFail(req, res, nbWhy_);
          // 1.99anv: sign-ups invite-only (invites.js) - a brand-new Twitch identity needs an invite (parked in this browser's session
          // by an invite link / the sign-up form's field), else NO account
          const inv_ = await invites.gate(req);
          if (!inv_.ok) return invites.refuseOauth(req, res, inv_);
          //create a new user
          const newUserUsername = await generateUniqueUsername(twitchUser.display_name);
          const password = Math.random().toString(36).substring(2, 15);
          const hashedPassword = await bcrypt.hash(password, 12);
          const newUser = {
            userId: uuidv4(),
            username: newUserUsername,
            displayname: displaynames.usable(twitchUser.display_name) || newUserUsername,
            email: twitchUser.email,
            password: hashedPassword,
            twitchId: twitchUser.id,
            twitchDisplayname: twitchUser.display_name,
            avatar: twitchUser.profile_image_url,
            points_balance: 0,          // 1.99bg: the welcome bonus vests instead (welcome.js)
          };
          try {
            await invites.withInvite(req, inv_, newUser.userId, () => runQuery(   // 1.99anv: the invite is used in the INSERT's transaction
              "INSERT INTO users (userId, username, displayname, email, isEmailVerified, password, twitchId, twitchDisplayname, avatar, points_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              [
                newUser.userId,
                newUser.username,
                newUser.displayname,
                newUser.email || null,
                newUser.email ? 1 : 0,          // 1.99gb: Twitch only reports a verified address
                newUser.password,
                newUser.twitchId,
                newUser.twitchDisplayname,
                newUser.avatar,
                newUser.points_balance,
              ]
            ));
          } catch (e) {
            if (e && e.code === "E_INVITE_GONE") return invites.refuseOauth(req, res, { error: e.message });
            throw e;
          }
          await displaynames.markNewAccount(newUser.userId).catch(() => {});
          await oauthLink.safeBadge(newUser.userId, 'fresh_meat');
          await oauthLink.safeBadge(newUser.userId, 'twitch-user');
          // 1.99bg: no connect bonus for an account this sign-in created - its welcome bonus vests
          await welcome.enroll(newUser.userId, "twitch", req, res);
          await require("./cfnames").hintAfter(req, newUser.userId, newUser.username);   // 1.99ajw padppl rework: "Is <name> your Camfrog name?…"
          await runQuery(
            "UPDATE users SET twitchBonus = ?, twitchBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
            [1, newUser.userId]
          );
          currentUser = newUser;
          signedUp = true;
        }
      }
      await twitchLogin.save(twitchUser.id, twitchUser.login);
      await stale.touch(currentUser.userId, "twitch sign-in");   // 1.99bm: an archived account comes back
      // Sign them in (90-day sliding login - see middleware/loginCookie.js; 1.99wj: a server-side session, sessions.js)
      await loginSessions.signIn(req, res, currentUser, "twitch", { signup: signedUp });
      res.redirect(oauth.next || "/");
    }
  } catch (error) {
    console.error("Failed to authenticate with Twitch:", error && error.message);
    if (!res.headersSent) oauthFail(req, res, siteBan.isRefusal(error) ? error.message : "Twitch sign-in didn't work. Please try again.");   // 1.99ajn padppl: a network ban's own words (1.99aoi: and a site ban's)
  }
});

// ── Twitch / Discord account conflicts ──
// Linking a Twitch/Discord that another PATV account already has: the callback stores the details
// in the session and sends you here to merge that account into yours (or keep them apart).
const LINKS = {
  twitch: { label: "Twitch", idCol: "twitchId", nameCol: "twitchDisplayname", id: (c) => c.twitchId, name: (c) => c.twitchDisplayname,
            bonusCol: "twitchBonus", badge: "twitch-user", bonusType: "twitch connect", otherIdCol: "discordId", otherNameCol: "discordUsername" },
  discord: { label: "Discord", idCol: "discordId", nameCol: "discordUsername", id: (c) => c.discordId, name: (c) => c.discordUsername,
             bonusCol: "discordBonus", badge: "discord-user", bonusType: "discord connect", otherIdCol: "twitchId", otherNameCol: "twitchDisplayname" },
};

// The pending conflict for this provider, only for the signed-in account it was made for.
function pendingConflict(req, provider) {
  const c = req.session && req.session.conflict;
  if (!c || !LINKS[provider].id(c)) return null;
  if (!req.user || req.user.userId !== c.currentUserId) return null;
  return c;
}

async function conflictPage(req, res, provider) {
  const L = LINKS[provider];
  const c = pendingConflict(req, provider);
  if (!c) return res.redirect(req.user ? "/settings/account#connections" : "/login");
  try {
    const other = (await getQuery("SELECT username, displayname, points_balance FROM users WHERE userId = ?", [c.existingUserId]))[0];
    if (!other) {
      delete req.session.conflict;
      req.flash("error", `That ${L.label} account's other PATV account no longer exists. Try linking ${L.label} again.`);
      return res.redirect("/settings/account#connections");
    }
    res.render("resolve-conflict", {
      user: req.user.username,
      provider,
      label: L.label,
      action: `/merge-accounts-${provider}`,
      linkedName: L.name(c) || "",
      currentUsername: req.user.username,
      otherUsername: other.username,
      otherPAT: Number(other.points_balance) || 0,
      errors: req.flash("error"),
    });
  } catch (e) {
    console.error(`[auth] ${provider} conflict page:`, e.message);
    res.status(500).send("Something went wrong. Please try again.");
  }
}

async function mergeConflict(req, res, provider) {
  const L = LINKS[provider];
  if (!guard.sameSite(req)) return res.status(403).send("Cross-site request refused");
  const c = pendingConflict(req, provider);
  if (!c) return res.redirect(req.user ? "/settings/account#connections" : "/login");
  const body = req.body || {};
  if (body.decision === "yes" && body.confirm !== "1") {
    req.flash("error", "Tick the box to confirm the merge.");
    return res.redirect(`/resolve-${provider}-conflict`);
  }
  // one decision per conflict: a double-submit or a replay finds nothing pending
  delete req.session.conflict;
  const edit = "/settings/account#connections";
  if (body.decision !== "yes") {
    req.flash("success", `Kept separate - your ${L.label} stays linked to the other account.`);
    return res.redirect(edit);
  }
  const fromId = c.existingUserId, toId = c.currentUserId;
  try {
    // 1.99fy: one transaction, a guarded balance move, holds refused, archived PAT restored first
    // (providermerge.js) - a double-submit or a crash partway can no longer duplicate PAT
    const r = await providerMerge.mergeProviderAccount({ provider, L, fromId, toId, linkId: L.id(c), linkName: L.name(c) });
    if (!r.ok) {
      const why = {
        busy: "That merge is already running - give it a moment and check your profile.",
        holds: `The other account has PAT or items in flight (${(r.holds || []).join(", ")}), so it can't be merged automatically - please contact staff to merge it.`,
        negative: "The other account has a negative balance - please contact staff to merge it.",
        archived: "The other account is archived - please contact staff to merge it.",
        // 1.99aoi: a site-banned account / one PATV staff scheduled for deletion is never merged (providermerge.js)
        banned: req.t ? req.t("auth.merge.banned") : "The other account is banned from PATV, so it can't be merged - please contact staff.",
        deleting: req.t ? req.t("auth.merge.deleting") : "The other account is scheduled for deletion by PATV staff, so it can't be merged - please contact staff.",
      }[r.code] || "That account no longer exists or has changed - nothing to merge.";
      req.flash("error", why);
      return res.redirect(edit);
    }
    // 1.99bu: the Twitch login comes along with the Twitch id (this sign-in's, else the merged account's)
    if (provider === "twitch" && c.twitchLogin) await twitchLogin.save(L.id(c), c.twitchLogin);
    else if (r.twitch) await twitchLogin.save(r.twitch.id, r.twitch.login);
    const prior = (await getQuery(`SELECT ${L.bonusCol} AS b FROM users WHERE userId = ?`, [toId]))[0];
    await runQuery(`UPDATE users SET ${L.bonusCol} = 1, ${L.bonusCol}_at = COALESCE(${L.bonusCol}_at, CURRENT_TIMESTAMP) WHERE userId = ?`, [toId]);
    // 1.99gb: badge + connect bonus never throw (oauthlink.linkRewards); the provider's verified email onto
    // an account without a verified one
    await oauthLink.linkRewards({ userId: toId, provider, providerId: L.id(c), priorFlag: prior ? prior.b : 1 });
    await oauthLink.captureAndNotify(req, { userId: toId, username: req.user.username, provider, email: c.email, verified: !!c.emailVerified });
    req.flash("success", `Accounts merged - ${L.label} is linked here now and ${r.amount.toLocaleString("en-US")} PAT came with it.`);
    res.redirect(edit);
  } catch (error) {
    console.error(`[auth] ${provider} merge failed:`, error && error.message);
    req.flash("error", "Merging the accounts failed - nothing was changed. Please try again or ask staff.");
    res.redirect(edit);
  }
}

app.get("/resolve-twitch-conflict", addUser, (req, res) => conflictPage(req, res, "twitch"));
app.post("/merge-accounts-twitch", addUser, (req, res) => mergeConflict(req, res, "twitch"));
app.get("/resolve-discord-conflict", addUser, (req, res) => conflictPage(req, res, "discord"));
app.post("/merge-accounts-discord", addUser, (req, res) => mergeConflict(req, res, "discord"));

// Endpoint for Discord auth
app.get("/auth/discord", (req, res) => {
  const redirectUri = process.env.DISCORD_AUTH_CALLBACK;
  if (!redirectUri || !process.env.DISCORD_CLIENT_ID) return oauthFail(req, res, "Discord sign-in isn't available right now.");
  const bounce = oauthHostBounce(req, redirectUri);
  if (bounce) return res.redirect(bounce);
  const discordAuthUrl = `https://discord.com/api/oauth2/authorize?${querystring.stringify(
    {
      client_id: process.env.DISCORD_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "identify email",
      state: oauthBegin(req, "discord"),
    }
  )}`;
  res.redirect(discordAuthUrl);
});

app.get("/auth/discord/callback", async (req, res) => {
  if (req.query.error || !req.query.code) return oauthFail(req, res, "Discord sign-in was cancelled.");
  const oauth = oauthCheck(req, "discord");
  if (!oauth) return oauthFail(req, res, "That Discord sign-in expired or didn't start here. Please try again.");
  try {
    const code = req.query.code;
    const redirectUri = process.env.DISCORD_AUTH_CALLBACK;

    // Exchange the code for an access token
    const tokenResponse = await axios.post(
      "https://discord.com/api/oauth2/token",
      querystring.stringify({
        client_id: process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_SECRET_KEY,
        code: code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }
    );

    const accessToken = tokenResponse.data.access_token;

    // Use the access token to get user information from Discord
    const userProfileResponse = await axios.get(
      "https://discord.com/api/users/@me",
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    const discordUser = userProfileResponse.data;
    if (!discordUser || !discordUser.id) throw new Error("no Discord user in the response");
    // Only trust a Discord email Discord has verified: it's used to find an existing account to sign
    // in to, so an unverified one would let anyone claim an account by its email.
    const discordEmail = discordUser.verified && discordUser.email ? discordUser.email : null;

    // Attempt to decode the existing JWT from the cookie
    let currentUser;
    let signedUp = false;   // 1.99wj: this sign-in created the account (no new-device notice)
    if (req.cookies.jwt) {
      try {
        currentUser = jwt.verify(req.cookies.jwt, process.env.SECRET_KEY);
      } catch (error) {
        console.error("JWT verification failed:", error);
      }
    }

    if (currentUser) {
      // Update existing user record with Discord ID
      const existingDiscordUser = await getQuery(
        "SELECT * FROM users WHERE discordId = ? AND userId != ?",
        [discordUser.id, currentUser.userId]
      );
      if (existingDiscordUser.length > 0) {
        req.session.conflict = {
          existingUserId: existingDiscordUser[0].userId,
          existingPAT: existingDiscordUser[0].points_balance,
          currentUserId: currentUser.userId,
          currentUserUsername: currentUser.username,
          discordId: discordUser.id,
          discordUsername: discordUser.username,
          email: discordEmail,                       // 1.99gb: verified only - added after a merge (captureEmail)
          emailVerified: !!discordEmail,
        };
        return res.redirect("/resolve-discord-conflict");
      } else {
        // 1.99gb: the id is saved FIRST - badge / bonus after, never blocking it (oauthlink.linkRewards)
        const prior = (await getQuery(`SELECT discordBonus FROM users WHERE userId = ?`, [currentUser.userId]))[0];
        await runQuery(
          "UPDATE users SET discordId = ?, discordUsername = ?, discordBonus = ?, discordBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
          [discordUser.id, discordUser.username, 1, currentUser.userId]
        );
        await oauthLink.linkRewards({ userId: currentUser.userId, provider: "discord", providerId: discordUser.id, priorFlag: prior ? prior.discordBonus : 1 });
        await oauthLink.captureAndNotify(req, { userId: currentUser.userId, username: currentUser.username, provider: "discord",
                                                email: discordEmail, verified: !!discordEmail });
        require("./requestroles").kick(currentUser.userId);   // 1.99la: a store role bought before linking Discord is given now
        return res.redirect("/settings/account#connections");   // 1.99vz: Connections live on Settings -> Account
      }
    } else {
      // Handle new or returning Discord users
      const existingUser = await getQuery(
        "SELECT * FROM users WHERE discordId = ?",
        [discordUser.id]
      );
      if (existingUser.length > 0) {
        currentUser = existingUser[0];
        await siteBan.assertSignIn(currentUser, req);   // 1.99aoi: a site-banned account stops here, before anything is touched (siteban.js)
        // 1.99anv: an account the Discord bot made while sign-ups are invite-only needs an invite for its FIRST website sign-in (invites.js)
        const shadow_ = await invites.shadowGate(req, currentUser.userId);
        if (!shadow_.ok) return invites.refuseOauth(req, res, shadow_);
        // 1.99gb: an account with no / a placeholder / an unverified email gets Discord's verified one
        await oauthLink.captureAndNotify(req, { userId: currentUser.userId, username: currentUser.username, provider: "discord",
                                                email: discordEmail, verified: !!discordEmail });
      } else {
        // No user found, check if there is a user with the same email.
        const existingDiscordEmail = discordEmail ? await getQuery(
          "SELECT userId, username, class, isEmailVerified, discordId FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1",
          [discordEmail]
        ) : [];
        // 1.99fy: auto-link only into an account whose email it has VERIFIED and which has no other
        // Discord (see the Twitch callback)
        if (existingDiscordEmail.length > 0 && !providerMerge.emailLinkable(existingDiscordEmail[0], "discordId", discordUser.id)) {
          return oauthFail(req, res, "An account with this email already exists. Sign in to it, then link Discord from your profile.");
        }
        if (existingDiscordEmail.length > 0) {
          await siteBan.assertSignIn(existingDiscordEmail[0], req);   // 1.99aoi: never link Discord onto a site-banned account it can't sign in to
          const prior = (await getQuery(`SELECT discordBonus FROM users WHERE userId = ?`, [existingDiscordEmail[0].userId]))[0];
          await runQuery(
            "UPDATE users SET discordId = ?, discordUsername = ?, discordBonus = ?, discordBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
            [discordUser.id, discordUser.username, 1, existingDiscordEmail[0].userId]
          );
          await oauthLink.linkRewards({ userId: existingDiscordEmail[0].userId, provider: "discord", providerId: discordUser.id, priorFlag: prior ? prior.discordBonus : 1 });
          require("./requestroles").kick(existingDiscordEmail[0].userId);   // 1.99la
          currentUser = existingDiscordEmail[0];
        } else {
          // 1.99ajn padppl (review fix): a network ban (netban.js) refuses the new account BEFORE it exists - never an orphan account
          const nbWhy_ = await require("./netban").newAccountRefusal(req);
          if (nbWhy_) return oauthFail(req, res, nbWhy_);
          // 1.99anv: sign-ups invite-only (invites.js) - a brand-new Discord identity needs an invite, else NO account
          const inv_ = await invites.gate(req);
          if (!inv_.ok) return invites.refuseOauth(req, res, inv_);
          // Create a new user
          const password = Math.random().toString(36).substring(2, 15);
          const hashedPassword = await bcrypt.hash(password, 12);
          const newUserUsername = await generateUniqueUsername(discordUser.username);
          const newUser = {
            userId: uuidv4(),
            username: newUserUsername, // Discord username
            // the Discord display ("global") name, else their Discord username, else ours
            displayname: displaynames.usable(discordUser.global_name) || displaynames.usable(discordUser.username) || newUserUsername,
            email: discordEmail, // Discord email (verified only)
            password: hashedPassword,
            // 1.99aek: a Discord account with no picture has avatar null - ".../null.png" was a 404 on every page; the default then
            avatar: discordUser.avatar && /^[A-Za-z0-9_]+$/.test(String(discordUser.avatar))
              ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png` : require("./userlook").DEFAULT_AVATAR,
            discordId: discordUser.id,
            discordUsername: discordUser.username,
            points_balance: 0,          // 1.99bg: the welcome bonus vests instead (welcome.js)
          };
          
          try {
            await invites.withInvite(req, inv_, newUser.userId, () => runQuery(   // 1.99anv: the invite is used in the INSERT's transaction
              "INSERT INTO users (userId, username, displayname, email, isEmailVerified, password, avatar, discordId, discordUsername, points_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              [
                newUser.userId,
                newUser.username,
                newUser.displayname,
                newUser.email || null,
                newUser.email ? 1 : 0,          // 1.99gb: discordEmail is Discord-verified only
                newUser.password,
                newUser.avatar,
                newUser.discordId,
                newUser.discordUsername,
                newUser.points_balance,
              ]
            ));
          } catch (e) {
            if (e && e.code === "E_INVITE_GONE") return invites.refuseOauth(req, res, { error: e.message });
            throw e;
          }
          await displaynames.markNewAccount(newUser.userId).catch(() => {});
          await oauthLink.safeBadge(newUser.userId, 'fresh_meat');
          await oauthLink.safeBadge(newUser.userId, 'discord-user');
          // 1.99bg: no connect bonus for an account this sign-in created - its welcome bonus vests
          await welcome.enroll(newUser.userId, "discord", req, res);
          await require("./cfnames").hintAfter(req, newUser.userId, newUser.username);   // 1.99ajw padppl rework: "Is <name> your Camfrog name?…"
          await runQuery(
            "UPDATE users SET discordBonus = ?, discordBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
            [1, newUser.userId]
          );
          currentUser = newUser;
          signedUp = true;
        }
      }
      await stale.touch(currentUser.userId, "discord sign-in");   // 1.99bm: an archived account comes back
      // Sign them in (90-day sliding login - see middleware/loginCookie.js; 1.99wj: a server-side session, sessions.js)
      await loginSessions.signIn(req, res, currentUser, "discord", { signup: signedUp });
      res.redirect(oauth.next || "/");
    }
  } catch (error) {
    console.error("Failed to authenticate with Discord:", error && error.message);
    if (!res.headersSent) oauthFail(req, res, siteBan.isRefusal(error) ? error.message : "Discord sign-in didn't work. Please try again.");   // 1.99ajn padppl: a network ban's own words (1.99aoi: and a site ban's)
  }
});

// Who's on the public/OBS wheel, with their equipped name colour (cosmetics.nameStyle is a cached
// lookup) - resolved ONCE here and carried on the events, never per viewer.
async function spinnerLook(userId) {
  try {
    const u = (await getQuery("SELECT username, displayname FROM users WHERE userId = ?", [userId]))[0];
    if (!u) return { name: "", display: "", nameCss: "" };
    // nameStyles() WAITS for the name cache; the sync nameStyle() returned "" on a cold cache (the first
    // spins after a site restart showed no colour on the stage / OBS wheel)
    const css = (await cosmetics.nameStyles([u.username]))[u.username] || "";
    return { name: u.username, display: u.displayname || u.username, nameCss: css };
  } catch (e) {
    return { name: "", display: "", nameCss: "" };
  }
}

// The stage wheel's "NOW SPINNING / LAST SPIN" line (homepage): the latest public spin as JSON.
app.get("/api/g/wheel/last.json", async (req, res) => {
  try {
    const r = (await getQuery("SELECT userId, result, payout, timestamp FROM wheel_spins WHERE type = 'public' AND result IN ('PENDING','SETTLED') ORDER BY timestamp DESC LIMIT 1"))[0];
    if (!r) return res.json({ spin: null });
    // 1.99acf: an incognito spinner is "someone" here too ({anon: true}, eventsauth.watchLook) - the stage stream's first paint
    res.json({ spin: Object.assign({ state: r.result === "PENDING" ? "spinning" : "done", result: r.result === "SETTLED" ? Number(r.payout) || 0 : null, at: r.timestamp },
                                   await eventsAuth.watchLook(r.userId, await spinnerLook(r.userId))) });
  } catch (e) {
    res.json({ spin: null });
  }
});

// HTTP GET endpoint to retrieve the last result.
app.get("/api/g/wheel/last-result", async (req, res) => {
  const sql = `
        SELECT userId, result
        FROM wheel_spins
        WHERE type = 'public'
        ORDER BY timestamp DESC
        LIMIT 1
    `;

  try {
    const lastResult = await getQuery(sql);
    if (!lastResult) {
      return res.status(404).send("No public spin results found.");
    }

    // Fetch username based on userId
    const userSql = `SELECT displayname FROM users WHERE userId = ?`;
    const user = await getQuery(userSql, [lastResult[0].userId]);
    console.log(user[0]);

    if (lastResult[0].result === "PENDING") {
      res.render("nowSpinning", { username: user[0].displayname });
    } else {
      res.render("lastSpinner", { username: user[0].displayname });
    }
  } catch (error) {
    console.error("Database error:", error);
    res.status(500).send("Failed to fetch the last result.");
  }
});

// ── Forgot / reset password ──
// The emailed link carries a random token; the database keeps only its SHA-256, with an expiry
// (ms since epoch). The forgot form always answers the same way, so it can't be used to find out
// which emails have accounts, and the email goes out in the background (no timing hint either).
// (This used to call db.get/db.run as if they returned rows - they return the Database - so every
// reset link "worked", even made-up ones, expired tokens still changed the password, and a bad
// token reported "Success!" while changing nothing.)
const RESET_TTL_MS = 60 * 60 * 1000;
const forgotIpLimit = guard.limiter({ max: 6, windowMs: 60 * 60 * 1000 });
const forgotEmailLimit = guard.limiter({ max: 3, windowMs: 60 * 60 * 1000 });
const resetTokenOk = (t) => typeof t === "string" && /^[a-f0-9]{40,64}$/i.test(t);
const sha256 = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

// Links in emails point at the real site, never at whatever Host header the request carried.
function siteOrigin(req) {
  const h = String(req.get("host") || "").toLowerCase();
  return /^((www|staging)\.)?publicaccess\.tv$/.test(h) ? `https://${h}` : "https://publicaccess.tv";
}

async function sendResetMail(to, resetUrl) {
  const subject = "Reset your PATV password";
  const text = `Someone (hopefully you) asked to reset the password for your publicaccess.tv account.\n\n`
    + `Choose a new password here (the link works for 1 hour):\n${resetUrl}\n\n`
    + `If you didn't ask for this, ignore this email - your password stays the same.\n`;
  const html = `<p>Someone (hopefully you) asked to reset the password for your publicaccess.tv account.</p>`
    + `<p><a href="${resetUrl}">Choose a new password</a> - the link works for 1 hour.</p>`
    + `<p>If you didn't ask for this, ignore this email - your password stays the same.</p>`;
  if (process.env.RESEND_API_KEY) {
    const r = await instanceResend.emails.send({ from: "no-reply@publicaccess.tv", to, subject, text, html });
    if (r && r.error) throw new Error(r.error.message || "Resend refused the email");
    return "resend";
  }
  if (process.env.SENDGRID_API_KEY) {
    await sgMail.send({ from: "no-reply@publicaccess.tv", to, subject, text, html });
    return "sendgrid";
  }
  throw new Error("no mailer configured");
}

app.get("/forgot-password", addUser, (req, res) => {
  res.render("forgotPassword", authView(req));
});

app.post("/forgot-password", async (req, res) => {
  if (!guard.authFormOk(req, { lowValue: true })) return res.status(403).send(guard.FORM_REFUSED);
  const email = String((req.body && req.body.email) || "").trim();
  const bad = guard.checkEmail(email);
  if (bad) {
    req.flash("error", bad);
    req.flash("authForm", JSON.stringify({ email: email.slice(0, 254), field: "email" }));
    return res.redirect("/forgot-password");
  }
  const ip = guard.clientIp(req);
  const wait = forgotIpLimit.blocked(ip);
  if (wait) {
    req.flash("error", `Too many reset requests. Try again in ${guard.waitText(wait)}.`);
    return res.redirect("/forgot-password");
  }
  forgotIpLimit.hit(ip);
  try {
    const key = email.toLowerCase();
    if (!forgotEmailLimit.blocked(key)) {
      forgotEmailLimit.hit(key);
      const rows = await getQuery("SELECT userId FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1", [email]);
      if (rows.length) {
        const token = crypto.randomBytes(32).toString("hex");
        await runQuery("UPDATE users SET resetPasswordToken = ?, resetPasswordExpires = ? WHERE userId = ?",
                       [sha256(token), Date.now() + RESET_TTL_MS, rows[0].userId]);
        if (guard.undeliverable(email)) {
          console.log("[auth] reset email skipped (reserved test domain)");
        } else {
          sendResetMail(email, `${siteOrigin(req)}/reset-password/${token}`)
            .then((via) => console.log(`[auth] reset email sent (${via})`))
            .catch((e) => console.error("[auth] reset email failed:", e.message));
        }
      }
    }
  } catch (error) {
    console.error("[auth] forgot-password error:", error.message);
  }
  req.flash("success", "If an account uses that email, a reset link is on its way. It works for 1 hour - check your spam folder too.");
  req.flash("authForm", JSON.stringify({ sent: true }));
  res.redirect("/forgot-password");
});

app.get("/reset-password/:token", addUser, async (req, res) => {
  const token = req.params.token;
  try {
    const ok = resetTokenOk(token) && (await getQuery(
      "SELECT userId FROM users WHERE resetPasswordToken = ? AND resetPasswordExpires > ? LIMIT 1", [sha256(token), Date.now()])).length > 0;
    if (!ok) {
      req.flash("error", "That reset link is invalid or has expired. Ask for a new one below.");
      return res.redirect("/forgot-password");
    }
    // the token is in this URL: never sent to another site. 1.99zl: was "no-referrer", which makes every browser
    // post the form with "Origin: null" - the CSRF check refused every password reset.
    res.set("Referrer-Policy", "same-origin");
    res.render("resetPassword", authView(req, { token }));
  } catch (error) {
    console.error("[auth] reset page error:", error.message);
    req.flash("error", "Something went wrong opening that link. Please try again.");
    res.redirect("/forgot-password");
  }
});

app.post("/reset-password/:token", async (req, res) => {
  if (!guard.authFormOk(req, { lowValue: true })) return res.status(403).send(guard.FORM_REFUSED);
  const token = req.params.token;
  const backHere = (msg, field) => {
    req.flash("error", msg);
    req.flash("authForm", JSON.stringify({ field }));
    return res.redirect(`/reset-password/${encodeURIComponent(token)}`);
  };
  const expired = () => {
    req.flash("error", "That reset link is invalid or has expired. Ask for a new one below.");
    return res.redirect("/forgot-password");
  };
  try {
    if (!resetTokenOk(token)) return expired();
    const hash = sha256(token);
    const rows = await getQuery(
      "SELECT userId, username FROM users WHERE resetPasswordToken = ? AND resetPasswordExpires > ? LIMIT 1", [hash, Date.now()]);
    if (!rows.length) return expired();
    const password = typeof (req.body && req.body.password) === "string" ? req.body.password : "";
    const problem = guard.checkPassword(password, rows[0].username);
    if (problem) return backHere(problem, "password");
    if (password !== (req.body && req.body.confirm_password)) return backHere("Those passwords don't match.", "confirm_password");
    const hashedPassword = await bcrypt.hash(password, 12);
    const r = await runQuery(
      "UPDATE users SET password = ?, resetPasswordToken = NULL, resetPasswordExpires = NULL WHERE userId = ? AND resetPasswordToken = ? AND resetPasswordExpires > ?",
      [hashedPassword, rows[0].userId, hash, Date.now()]);
    if (!r.changes) return expired();
    await require("./ssolinks").markPassword(rows[0].userId, true);   // 1.99lb: last-method guard
    // 1.99wj: a reset by email signs every device out (whoever had the old password, or a stolen cookie, is out)
    await loginSessions.revokeAll(rows[0].userId, { why: "password reset" }).catch((e) => console.error("[auth] reset revoke:", e.message));
    console.log(`[auth] password reset for ${rows[0].username}`);
    clearLogin(res);
    req.flash("success", "Password changed. Sign in with your new password.");
    req.flash("authForm", JSON.stringify({ username: rows[0].username }));
    res.redirect("/login");
  } catch (error) {
    console.error("[auth] reset password error:", error.message);
    backHere("Something went wrong changing your password. Please try again.");
  }
});

app.get("/info", addUser, (req, res) => {
  const username = req.user ? req.user.username : null; // Fallback to null if no user in session
  // Retrieve flash messages and pass them to the EJS template
  let errorMessages = req.flash("error");
  let successMessages = req.flash("success");
  res.render("info", {
    user: username,
    errors: errorMessages,
    success: successMessages,
  });
});

// ── PAT history: a readable transaction log (history.js). You see your own; admins/staff can
// look anyone up by username or Camfrog name. ──
// Clips & snaps (moved off Netlify) and prediction markets. The feed (1.99bv, feedweb.js) owns /feed:
// user posts to the main feed and to rooms, plus these captures.
// 1.99ck: "pads" (p/<slug>) - the 301s from the old /rooms/..., /feed/c/<slug> addresses come first
require("./pads").register(app, { addUser });   // S1 V2: addUser for /p/<slug>/mod's chat moderation page (chatwidget.padModPage)
// 1.99fu: who can see a pad (Public / Members / Approved) - its page + API gates run before every pad route below
require("./padaccess").register(app, { addUser });
// adultgate site: the 18+ pad gate's owner switch (/pads/admin#adult, off by default) + the one-time age confirmation (/confirm-age)
require("./adultgate").register(app, { addUser });
require("./feedweb").register(app, { isBotToken, addUser });
require("./feedtags").register(app, { addUser });   // 1.99iq: content tags - a pad mod removes a tag, popular tags (/api/feed/tags)
require("./padflair").register(app, { addUser });   // 1.99ir: user flair per pad (/api/pads/:slug/flair...)
require("./search").register(app, { addUser });     // 1.99is: /search + /api/search - people, posts, pads (FTS5 index on posts)
require("./aigen").register(app, { isBotToken, addUser });
require("./jackpotflows").register(app, { isBotToken });   // 1.99gx: the House's site-side flows per day (wheel spins/prizes...) for Pepe's vault flow table   // 1.99di: AI pictures / videos for posts (Pepe's !imagine / !video from the composer)
require("./econflows").register(app, { isBotToken, addUser });   // 1.99app econ flows: daily PAT flows, players <-> sources and between the vaults (POST /api/g/econ/flows bot, GET /api/admin/econ/flows admin)
require("./pepefeed").register(app, { isBotToken, addUser });   // 1.99cg: Pepe answers mentions / takes part on the feed (bot API + settings)
require("./feedautomod").register(app, { isBotToken, addUser });   // 1.99dc: Pepe's feed automod (verdicts, settings, reversals, notices)
require("./padrules").register(app, { addUser });   // 1.99dc: a pad's own rules (else Padiquette)
require("./padsettings").register(app, { addUser });   // 1.99dc: the pad settings hub /p/:slug/settings (was /manage + /mod)
require("./padaddress").register(app, { addUser });   // 1.99iy: change a pad's address (/api/rooms/:slug/address; old slugs 301 - pads.js)
require("./padguide").register(app, { addUser });     // 1.99uj: /pads/owners - the pad owners guide (the reference stays /pads/owner-guide)
require("./chatformat").register(app, { addUser, markdownOn: () => !!require("./feedstore").config().feed_markdown });   // 1.99aem: /help/formatting - the member guide to formatting messages in PATV Chat (1.99aij: its posts section follows feed_markdown)
require("./padcreate").register(app, { addUser });    // 1.99iz: members create pads (/pads/new, /api/pads/create) + the empty-pad reclaim sweep (off by default)
require("./padconnect").register(app, { addUser, isBotToken });   // 1.99ja: connect a pad to Camfrog (verified) / Twitch; Pepe's /api/pads/verify
require("./imagesafety").register(app, { isBotToken, addUser });   // 1.99fc: image safety checks via Pepe's vision (OFF by default; /admin/imagesafety)
require("./imagesafety").install();   // 1.99fc: padlook / stories / feed posts / DM pictures go through it (a pass-through while it's off)
require("./shopart").register(app, { addUser });   // 1.99xr: the shop's 🎨 Generate image button (house pixel style; GEMINI_API_KEY; /admin/shopart)
require("./help").register(app, { addUser, isBotToken, clientIp: guard.clientIp });   // 1.99fq: /help (Pepe's commands, published by Pepe) + its "ask how to do something" prompter
require("./padlook").register(app, { addUser });       // 1.99es: a pad's look - avatar, banner, accent (/api/rooms/:slug/look, /media/pad/<file>)
require("./padcosmetics").register(app, { addUser });   // 1.99ew: premium pad cosmetics - frames, glows, badges, animated avatar (/api/rooms/:slug/cosmetics; 100% Fort Knox / gift 50/50)
require("./premium").register(app, { addUser });        // 1.99iv: Prime Time (pad tier) + Season Pass (personal tier) - /premium, PAT subscriptions, daily renewals, admin comps
require("./creatorsweb").register(app, { addUser, isBotToken });   // 1.99pv: ⭐ PATV Creators - creator subscriptions, locked posts, 18+ communities (creators.js)
require("./takedown").register(app, { addUser });   // 1.99pv: TAKE IT DOWN - the 48-hour NCII removal process (/takedown, /admin/takedowns)
require("./stripebilling").register(app, { addUser });
require("./cryptoweb").register(app, { addUser });   // 1.99ks: stablecoin donations (USDC/USDT) -> PAT, /support + /admin/crypto
require("./payments").register(app, { addUser });    // /admin/payments: every donation and card purchase (card, crypto, subscriptions) for Admins - reads only
require("./donationpromo").register(app, { addUser });   // 1.99tq: time-limited donation promos (boosted PAT per $1, per-donor cap, budget) - /admin/economy#donations
require("./supplyhistory").register(app, { addUser });   // 1.99jw: GET /api/admin/econ/supply-history (Admin) - the daily supply record  // 1.99ix: Stripe Checkout/Billing for the same tiers - OFF and hidden unless STRIPE_ENABLED (404 otherwise)
require("./stickers").register(app, { addUser });       // 1.99iw: chat sticker packs (DMs + posts), sold for PAT, Season Pass allowance
require("./stagecover").register(app, { addUser });     // 1.99ahq: 🎙 the stage cover - the mic stage's picture of you while your cam isn't live (/settings/stage-cover)
require("./likeness").register(app, { addUser, isBotToken });   // 1.99qw: likeness royalties (subject cuts, held + released daily) + opt-outs (/settings/likeness)
require("./incognito").register(app, { addUser, isBotToken });   // 1.99wa: Settings → Privacy - !incognito from the website (Pepe applies it, reports the state back)
require("./memoryoptout").register(app, { addUser });   // wave 3 (design §N): 🧠 Pepe's memory - "don't remember me" from the website (Pepe's report rides incognito's sync)
require("./soundboards").register(app, { addUser, isBotToken });   // 1.99rh: 🔊 soundboards (packs, season board, legendaries, pad boards, the drawer, /soundboards)
require("./voicestore").register(app, { addUser, isBotToken });   // 1.99rh: 🗣️ the voice store (/voices, /voices/mine) - Pepe is a client
require("./voiceclone").register(app, { addUser, isBotToken });   // 1.99ri: 🎙️ !clonemyvoice - consent, recording checks, review, revocation (/voices/clone)
require("./botupload").register(app, { isBotToken });   // 1.99vk: Pepe's big uploads in <=512 KB chunks (nginx 1m) -> finish hands the body to its route
require("./follows").register(app, { addUser });   // 1.99bz: following rooms + people
require("./golive").register(app, { addUser, discordBridge });   // 1.99kp: 🎥 go-live alerts + stream-start announcements
messages.register(app, { isBotToken, addUser });   // 1.99cp: direct messages + Pepe's Camfrog alerts for them
require("./stories").register(app, { addUser });   // 1.99bz: Pepe's captures as stories
require("./feedseen").register(app, { addUser });  // 1.99ex: the feed's "N new" seen state per account (GET/POST /api/feed/seen)
require("./storykeep").register(app, { addUser });   // 1.99eq: stories -> 📌 Post to pad / 🔖 Save (/u/<me>/saved), "Remove me"
require("./userstories").register(app, { addUser });  // 1.99ez: your own story (pad / profile), captures of you in your story
// storyreact site: ▲▼ votes, 💸 tips (the tip path, idempotent) and ↩ replies (a DM) on stories + the DM story card's routes
require("./storyreact").register(app, { addUser, idemBegin });
require("./hop").register(app, { addUser });   // 1.99eq: Hop - the full-screen media viewer (/hop, /p/<pad>/hop, /u/<user>/hop, /api/hop)
require("./feedgallery").register(app, { addUser });   // 1.99fn: the feeds' Gallery view (/api/feed/gallery) + the per-account List / Gallery choice (/api/feed/view)
require("./media").register(app, { isBotToken, addUser });
require("./pvpcfg").register(app, { isBotToken, addUser });    // 1.99yc: duels / brawls accept + replacement knobs (/admin/games#pvp, Pepe reads POST /api/pvp/cfg)
require("./spincfg").register(app, { addUser });                 // 1.99yz: chat !spin private by default (/admin/games#chatspin; sent with each chat spin)
require("./twitchcp").register(app, { addUser });                // 1.99afh: which Twitch channel-point rewards pay PAT (/admin/economy#twitchcp; botcredits reads it)
require("./mktcfg").register(app, { isBotToken, addUser });    // 1.99ur: market close bounds (admins) - before /markets/:id
require("./markets").register(app, { isBotToken, addUser });
require("./automkt").register(app, { isBotToken, addUser });   // 1.99th: Pepe's auto markets - status/requests from Pepe, the feed post, /admin/markets
const gtf = require("./gtf");
gtf.register(app, { isBotToken, addUser });
require("./gtfheist").register(app, { isBotToken, addUser });    // 1.99zh: 📺 the live heist page /gtf/heist (Pepe's own overlay, fed from the site)
require("./bounties").register(app, { isBotToken, addUser });
// 1.99al: paid Main Stage slots (book, RTMP key / browser relay, per-minute billing, admin cut)
require("./mainstage").register(app, { isBotToken, addUser });
require("./restream").register(app, { addUser, isBotToken });   // 1.99fk: "Also stream to Twitch" relay (deploy/restream)
require("./onair").register(app, { addUser, isBotToken });
require("./staffroles").register(app, { isBotToken });
require("./bingo").register(app, { addUser, isBotToken });     // 1.99abn: 🎱 the live Bingo page     // 1.99abn: Pepe's roles shared with the site
require("./onairconsent").register(app, { addUser });   // 1.99aag: 📺 the pad / cam owner's on-demand OK for Pepe's main stream   // 1.99yt: 📺 put a live slot / a cam on Pepe's OBS (main stream + his Camfrog cam) - POC
require("./mediaweb").register(app, { addUser });   // 1.99ji: Plex / media - 📼 play from library on a stage (deploy/mediactl), 🎬 Overseerr requests (/requests), 🎟️ Wizarr invites; /admin/media
require("./plexhub").register(app, { addUser });   // 1.99kp: 📼 /plex - the Plex hub (requests, your requests, access, Play from Plex, perks)
require("./plexchat").register(app, { isBotToken });   // 1.99ajk: 📼 Plex from chat - Pepe's bot route (its own 16 kB body parser)
require("./requestroles").register(app, { addUser, discordBridge });   // 1.99la: 🔭 Scout / 🎟️ Curator store roles -> PATV + Seerr + Discord; /admin/media/roles
require("./mediaissues").register(app, { addUser });   // 1.99la: 🛠️ report a problem with a Plex title (Seerr issues) + /plex/manage for curators
require("./plexstats").register(app, { addUser });   // 1.99nj: 📼 Plex watch stats on profiles (Tautulli, hourly sync) + the 📼 pad achievements' metadata job
require("./plexmembers").register(app, { addUser });   // 1.99jp: 📼 which PATV users are on our Plex server (hourly sync via mediactl), links, PATV-sold access + removal review
require("./comps").register(app, { addUser });         // 1.99ma: 🎁 admin comps (Plex trial/lifetime, Prime Time / Season Pass timed, store items) - /admin/comps
require("./subscriptions").register(app, { addUser }); // 1.99jp: 🔁 store subscriptions (Plex monthly) + /subscriptions (also Prime Time / Season Pass auto-renew)
// 1.99cr: viewers snap / clip the stages (server-side from the HLS on disk) -> the pad's story
require("./stagecap").register(app, { isBotToken, addUser });
// 1.91: link previews — every page knows its absolute URL; og.js draws the preview images
og.register(app);
// 1.90: one action queue for everything started on the site, plus the new game pages
require("./actions").register(app, { isBotToken, addUser });
require("./lotto").register(app, { isBotToken, addUser });
require("./lotto/routes").register(app, { isBotToken, addUser, updateLevel });   // 1.99ml: Pepeball owned by the site (docs/lotto-backend.md)
require("./polls").register(app, { isBotToken, addUser });
require("./wagers").register(app, { isBotToken, addUser });
require("./embedcards").register(app, { addUser });   // live feed cards for linked markets / pools / polls / bounties (GET /api/embeds)
require("./wallet").register(app, { isBotToken, addUser });
// 1.99ne: a paid command's charge + its routing as one entry group (route intents Pepe applies and acks)
const patroutes = require("./patroutes");
patroutes.register(app, { isBotToken });
// 1.99ne: stashes live on the site (Pepe is a client); the web + bot routes and the one-off import from Pepe
require("./stashes").register(app, { isBotToken, addUser });
// 1.99nq: Grand Theft Frogger's persistent data (heist sheets, loadouts, avatars, pvp records) behind the GTF backend switch
require("./gtfstore").register(app, { isBotToken, addUser });
// 1.99rn: the heist sheet page (/gtf/sheet/:login) + web re-rolls + Pepe's sheet mirror / catalog
require("./gtfsheet").register(app, { isBotToken, addUser });
// 1.99wg: the GTF leaderboards (/gtf/leaderboards) - from the site's GTF records or Pepe's mirror (retires the Netlify heist board)
require("./gtfboards").register(app, { addUser });
// 1.99tt: the 🥷 heist market (/gtf/market) - players sell heist items for PAT; Pepe moves the items (heistmarket.js)
require("./heistmarket").register(app, { isBotToken, addUser });
// 1.99xk: 🎫 PAT Raffles (/raffles) - site-owned raffles: escrowed tickets, provably fair draws; Pepe is a chat client (raffles.js)
require("./raffles").register(app, { isBotToken, addUser });
// 1.99ns Phase 1: every protocol pool on the site (pools.js) + the economy settings and journals (econstore.js)
require("./pools").register(app, { isBotToken, addUser, patSupply: (...a) => patSupply(...a) });
// 1.99ou Phase 2: the escrow ledger (every escrowed stake) + the escrow game engines (wagers, ...) - docs/escrow-cutover-runbook.md
require("./escrow/ledger").register(app, { isBotToken, addUser, patSupply: (...a) => patSupply(...a) });
require("./escrow/games").register(app, { isBotToken, addUser });
// Phase 5 (5.15): the AI judge proposes outcomes here; the site runs the dispute window and settles what it owns (oracle.js)
require("./oracle").register(app, { isBotToken, addUser });
require("./oracleadmin").register(app, { addUser });   // 1.99uc: /admin/oracle - the AI judge's proposals and disputes, admin actions
require("./econstore").register(app, { isBotToken, addUser });
// G1: the gang system on the site (gangs.js) - registry, ranks, treasuries (keyed pools rows), rep; /gtf/gangs pages
require("./gangs").register(app, { isBotToken, addUser, patSupply: (...a) => patSupply(...a) });
// Room Wars R4a/R4b/R8: Pepe's room map + room control (read-only copy, daily history), /gtf/roomwars, /gtf/london, pad + gang cards
require("./roomwars").register(app, { isBotToken, addUser });
// Phase 3: the capital cluster (LMSR markets + Market maker, Reserve loans + Bank, the staking vaults) - capital/service.js
require("./capital/service").register(app, { isBotToken, addUser, patSupply: (...a) => patSupply(...a) });
// Phase 4: the policy engines (treasury waterfall + daily release, the monetary day, the burn accrual) on ONE site scheduler
require("./policy/scheduler").register(app, { isBotToken, addUser });
require("./policy/budget").register(app, { isBotToken, addUser, resolveCounterparty });   // 1.99aop: the incentive week (dark while Pepe owns it)
// PO-2 (economy policy -> site, "Phase 6"): the policy config store (mirror + dual read until H1; the site's after it) and the
// hand-over endpoints - policy/config.js, policy/handover.js
require("./policy/config").register(app, { isBotToken, addUser });
require("./policy/handover").register(app, { isBotToken, addUser });
require("./policy/budgethandover").register(app, { isBotToken, addUser });   // 1.99apm: the incentive week's hand-over (Pepe's report, the owner's flip)
// P4-1: the Fed's one-off operations (admin mint, grants, Fed loans, flash, donation mints) + their journal and the monthly
// mint caps on the site - one writer (fed/service.js, docs/fed-events-cutover-runbook.md)
require("./fed/service").register(app, { isBotToken, addUser });
// 1.99ne: website actions queued for Pepe expire (refund / mark / notify) - actionttl.js
require("./actionttl").register(app, { addUser });
require("./staking").register(app, { isBotToken, addUser });
inbox.register(app, { isBotToken, addUser });
require("./mentions").register(app, { addUser });      // 1.99ii: 📣 room mention alerts (/settings/mentions)
require("./feedmentions").register(app, { addUser });  // 1.99kk: @mentions + #hashtags in posts and comments - /api/mentions/suggest (autocomplete)
require("./banner").register(app, { addUser, isBotToken });        // 1.99kk: the homepage banner slot - paid PAT bookings (off until priced), house promos, /sponsor, /admin/banner
require("./telegram").register(app, { isBotToken, addUser });   // 1.99kn: Telegram link + alerts + access tiers (/settings/telegram); the bot runs in Pepe
require("./opsalerts").register(app, { isBotToken });   // 1.99aai: POST /api/ops/alert - VPS watchdogs (loopback + bot token) -> admins' inbox + Telegram outbox
require("./settingshub").register(app, { addUser });   // 1.99vz: the /settings hub - one map of every account / preference page
require("./blocks").register(app, { addUser });        // 1.99ajn padppl: 🚫 Block from the person menu / profile / /settings/blocked (blocks.js)
require("./cfnames").register(app, { addUser });       // 1.99ajn padppl: the Camfrog-name tag's admin list (/admin/users#nameclash)
require("./netban").register(app, { addUser });        // 1.99ajn padppl: 🌐⛔ network bans - admin routes (/api/admin/netbans, /api/admin/nets/:userId)
require("./webpush").register(app, { addUser });   // 1.99acd: 🔔 Web Push (QW-1) - browser notifications for DMs + mentions, /admin/push (OFF by default; /sw.js is mounted at the top)
require("./tables").register(app, { isBotToken, addUser });   // /casino /poker /blackjack: Pepe's live tables, playable from the web
require("./casino/routes").register(app, { isBotToken, addUser, discordBridge });   // 1.99lj: the casino backend - blackjack owned by the site (docs/casino-backend.md); h22 phase 2: + discordBridge (tournament posts)
require("./userstats").register(app, { isBotToken });
require("./streaks").register(app, { isBotToken, addUser });   // 1.99xi: 🔥 daily activity streaks (Pepe's !streak, /api/streaks/me, the grace rule)
require("./econ").register(app, { isBotToken, addUser });       // economy v2 E-0: revenue attribution, watch-minutes, participation
require("./roomstats").register(app, { isBotToken, addUser });   // /p/:slug/analytics (before bridge: it adds the pad pages' analytics links)
require("./seethrough").register(app, { addUser });              // 1.99afn: the see-through audit log (/api/admin/seethrough) + its 180-day prune
require("./privwire").register(app, { addUser });                // wave 2: the "Privacy wire v2" switch (/api/admin/privwire; ships OFF)
require("./incogcams").register(app, { addUser });
require("./privact").register(app, { addUser });                // 1.99ajs mfproof: "Private-activity presence lines" (/api/admin/privact; default = today's mask)
require("./textreveal").register(app, { addUser });             // 1.99aid (privacy controls S4t): the "Text reveal roles" switch (/api/admin/textreveal; ships OFF)               // 1.99aid (privacy controls S5): the "Incognito cams" switch (/api/admin/incogcams; ships OFF)
// 1.99aid (privacy controls S4): cam reveals - a moderator views a hidden cam, logged (/api/rooms/:slug/livecam/reveal*, the by-login entry,
// /api/admin/camreveal; ships OFF) + their evidence stills / clips (/api/evidence/cam*)
require("./camreveal").register(app, { addUser, bySlug: (s) => require("./bridge").bySlug(s), isLive: (R) => require("./bridge").isLiveShown(R) });
// 1.99aid (privacy controls S6): the privacy switchboard v3 - Settings → Privacy "On the website" (/api/privacy/state) + its switch
// (/api/admin/privacyv3; ships OFF)
require("./privacystate").register(app, { addUser });
require("./camevidence").register(app, { addUser, bySlug: (s) => require("./bridge").bySlug(s) });
require("./pepecontrol").register(app, { isBotToken, addUser });
require("./roomctl").register(app, { isBotToken, addUser });   // 1.99kp: 📡 /admin/pepe/rooms - join / leave / active / mute Pepe's Camfrog rooms
require("./fastgrab").register(app, { addUser });   // grabcard 1.99amm: ⚡ /admin/pepe/rooms#fastgrab - Pepe's !mic fastgrab switches + caps (website action mic.fastgrab)
require("./mictiming").register(app, { addUser });  // micspeed 1.99anb: ⏱ /admin/pepe/rooms#mictiming - Pepe's mic timing pads, speed-ups + yield list (website action mic.timing)
require("./cmdswitch").register(app, { isBotToken, addUser }); // 1.99vc: 🎛️ /admin/pepe/commands - master switch + global default per command
require("./roomaudiocfg").register(app, { isBotToken, addUser }); // 1.99yd: 🔊 /admin/pepe/audio - room-audio settings Pepe streams pads with
require("./paddock").register(app, { addUser });
require("./cfstickers").register(app, { isBotToken, addUser });
require("./gifs").register(app, { addUser });
require("./avsync").register(app, { addUser }); // 1.99??: measured browser-side cam/mic sync, disabled by default
require("./textscan").register(app, { isBotToken }); // 1.99xh: POST /api/pepe/textscan - the content filter for Pepe's !say moderator
require("./burns").register(app, { isBotToken, addUser });   // 1.99dk: PAT burning - the burn reserve's public log + admin burns   // admin-only Pepe control panel (homepage) + VM supervisor poll/ack
// 1.99bi: room owners + per-room stages + royalties (pad owner dashboard /p/:slug/manage, /pads/admin)
require("./roomsweb").register(app, { isBotToken, addUser });
require("./royalties").start();
require("./likeness").start();   // 1.99qw: likeness royalties - the daily release
require("./voiceclone").start();   // 1.99ri: consent audio retention (30 days after a revocation)
const bridge = require("./bridge");
bridge.register(app, { isBotToken, addUser });   // Camfrog rooms live on PATV (read-only v1): /p (Pads), /p/:slug (pad page), /api/bridge/sync
require("./roomdj").register(app, { isBotToken, addUser });   // 1.99ba: the room pages' DJ panel (/api/dj/sync, /api/rooms/:slug/dj)
profileLayout.register(app, { addUser });   // profile section order + visibility (edit page)
require("./textstyle").register(app, { addUser });   // S1 V3: the chat text-style picker's save (Edit profile #textstyle; looks switch)
cosmetics.register(app, { isBotToken, addUser });   // /cosmetics shop, market, inventory + bot API
app.get("/economy", addUser, async (req, res) => {
  // economy v2 E-2: the incentive budget + weekly waterfall section renders only while Pepe's treasury is live;
  // E-3 room vaults; 1.99lx: the live numbers up top (supply, Fed band, budget, vaults, supply history) - econpage.js
  res.render("economy", await require("./econpage").locals(req, { patSupply }));
});

const history = require("./history");
app.get("/history", addUser, async (req, res) => {
  const me = req.user;
  const canLookup = SP.can(me, "history.lookup");
  const period = ["7d", "30d", "90d", "all"].includes(req.query.period) ? req.query.period : "30d";
  const cat = req.query.cat || null;
  const page = parseInt(req.query.page) || 1;
  const render = (o) => res.render("history", Object.assign({ user: me ? me.username : null, canLookup, period, cat,
                                                              target: null, targetId: null, own: false, data: null, error: null }, o));
  try {
    if (!me) return render({ error: "Log in to see your PAT history." });
    let target = me.username, userId = me.userId;
    const asked = String(req.query.user || "").trim();
    if (asked && asked.toLowerCase() !== me.username.toLowerCase()) {
      if (!canLookup) return render({ target: me.username, error: "You can only see your own history." });
      const u = await getQuery(
        `SELECT userId, username FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(camfrogUsername) = LOWER(?)
         ORDER BY CASE WHEN LOWER(username) = LOWER(?) THEN 0 ELSE 1 END LIMIT 1`, [asked, asked, asked]);
      if (!u.length) return render({ target: asked, error: `No user called "${asked}".` });
      target = u[0].username; userId = u[0].userId;
    }
    const data = await history.forUser(userId, { period, cat, page });
    const tu = await getQuery("SELECT username, camfrogUsername, discordUsername, twitchDisplayname FROM users WHERE userId = ?", [userId]);
    render({ target, targetId: history.identity(tu[0]), own: userId === me.userId, data });
  } catch (e) {
    console.error("[history]", e);
    render({ error: "Couldn't load the history." });
  }
});

// ── Camfrog achievements (achievements.js / achievements.json) ──
const achievements = require("./achievements");
app.get("/achievements", addUser, async (req, res) => {
  try {
    await achievements.ready;
    const holders = Object.fromEntries((await getQuery(
      "SELECT badgeId, COUNT(*) AS n FROM user_badges WHERE badgeId LIKE 'cf_%' GROUP BY badgeId")).map((r) => [r.badgeId, r.n]));
    let owned = null, viewing = null;
    // ?user=name shows that person's achievements (Pepe's !achievements links here); otherwise yours.
    const asked = String(req.query.user || "").trim();
    let who = req.user && req.user.userId ? { userId: req.user.userId, username: req.user.username } : null;
    if (asked) {
      const u = await getQuery(
        `SELECT userId, username, displayname FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(camfrogUsername) = LOWER(?)
         ORDER BY CASE WHEN LOWER(username) = LOWER(?) THEN 0 ELSE 1 END LIMIT 1`, [asked, asked, asked]);
      if (u.length) { who = u[0]; viewing = u[0].displayname || u[0].username; }
    }
    if (who) {
      owned = new Set((await getQuery("SELECT badgeId FROM user_badges WHERE userId = ?", [who.userId])).map((r) => r.badgeId));
    }
    // The original PATV badges (sign-up, email, Discord, Twitch, casino) sit alongside the Camfrog ones.
    const site = (await getQuery("SELECT badgeId, name, description, icon, points FROM badges WHERE badgeId NOT LIKE 'cf_%'"))
      .map((b) => ({ id: b.badgeId, name: b.name, desc: b.description, icon: b.icon, xp: b.points || 0, pat: 0,
                     tier: "common", site: true }));
    const siteHolders = Object.fromEntries((await getQuery(
      "SELECT badgeId, COUNT(*) AS n FROM user_badges WHERE badgeId NOT LIKE 'cf_%' GROUP BY badgeId")).map((r) => [r.badgeId, r.n]));
    res.render("achievements", { user: req.user ? req.user.username : null, viewing,
                                 own: !viewing || (req.user && who && who.userId === req.user.userId),
                                 achievements: site.concat(achievements.list()), events: await achievements.eventState(),
                                 holders: Object.assign({}, holders, siteHolders), owned });
  } catch (e) {
    console.error("[achievements] page:", e);
    res.status(500).send("Couldn't load achievements.");
  }
});
app.get("/api/achievements", async (req, res) => {
  res.json({ achievements: achievements.list() });
});
achievements.setUpdateLevel(updateLevel);
// Phase 5 (5.14): the achievement counters on the site - Pepe posts metric events, the site evaluates and awards (achprogress.js)
require("./achprogress").register(app, { isBotToken, addUser });
app.get("/api/g/achievement-feed", async (req, res) => {
  if (!isBotToken(req.get("x-bot-token") || req.query.password)) return res.status(403).json({ error: "unauthorized" });
  try { res.json({ feed: await achievements.feed() }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/g/achievement-feed/ack", async (req, res) => {
  if (!isBotToken((req.body || {}).password)) return res.status(403).json({ error: "unauthorized" });
  try { await achievements.ackFeed((req.body || {}).ids); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});
// Pepe awards an achievement when he sees its threshold crossed in Camfrog.
app.post("/api/g/achievement", async (req, res) => {
  const b = req.body || {};
  if (!isBotToken(b.password)) return res.status(403).json({ error: "unauthorized" });
  try {
    const r = await achievements.award({ userId: b.userId, camfrogUsername: b.camfrogUsername, username: b.username },
                                       String(b.badgeId || ""), updateLevel, { silent: !!b.silent });
    // Phase 5: while the site owns the counters, an unlock Pepe gave this way (his quiet backfills) is kept in the record too
    if (r.ok && b.camfrogUsername) await require("./achprogress").noteAward(b.camfrogUsername, String(b.badgeId || ""));
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) {
    console.error("[achievements] award:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// HTTP GET endpoint to retrieve the leaderboards.
app.get("/rankings", addUser, async (req, res) => {
  const username = req.user ? req.user.username : null; // Fallback to null if no user in session

  const cols = "u.userId, u.username, u.displayname, u.avatar, u.points_balance, u.xp, u.level";
  const sql = `SELECT ${cols} FROM users u WHERE ${stale.LIVE("u")} ORDER BY u.points_balance DESC LIMIT 100`;
  // xp is progress inside the current level, so level first
  const levelSql = `SELECT ${cols} FROM users u WHERE (u.level > 1 OR u.xp > 0) AND ${stale.LIVE("u")} ORDER BY u.level DESC, u.xp DESC LIMIT 100`;
  const badgeSql = `SELECT ${cols}, COUNT(*) AS badges FROM user_badges ub JOIN users u ON u.userId = ub.userId
        WHERE ${stale.LIVE("u")} GROUP BY ub.userId ORDER BY badges DESC, u.level DESC, u.xp DESC LIMIT 100`;

  // Recent jackpot winners — match both full ("Jackpot Win") and partial
  // ("Jackpot Win (partial)") payouts. Since 2026-07-19 wins record as partial,
  // so the old exact `= 'Jackpot Win'` match silently dropped every recent winner.
  const jackpotSql = `
        SELECT u.username, u.displayname, t.points AS amount, t.timestamp
        FROM transactions t
        JOIN users u ON t.userId = u.userId
        WHERE t.type LIKE 'Jackpot Win%'
        ORDER BY t.timestamp DESC
        LIMIT 50
    `;

  try {
    const users = await getQuery(sql);
    const byLevel = await getQuery(levelSql);
    let byBadges = [];
    try { byBadges = await getQuery(badgeSql); } catch (e) { console.error("rankings badges:", e.message); }
    // 1.99aek: never the relative "avatar.png" default (leaderboard.ejs printed it: a /avatar.png 404 per default picture)
    for (const r of [...users, ...byLevel, ...byBadges]) r.avatar = require("./userlook").avatarSrc(r.avatar);
    const jackpots = await getQuery(jackpotSql);
    // Current jackpot pot total
    const potRow = await getQuery(`SELECT SUM(amount) AS pot FROM jackpot_rakes`);
    const currentPot = (potRow[0] && potRow[0].pot) || 0;
    let supply = null;
    try { supply = await patSupply(); } catch (e) { console.error("supply:", e.message); }
    // GTF pixel avatars for the podiums (top 3 of each board), rendered server-side like the profile's
    const gtfAvatars = {};
    const podium = new Set([users, byLevel, byBadges].flatMap((l) => l.slice(0, 3).map((u) => u.username)));
    for (const name of podium) {
      try {
        const av = userstats.avatarFor(await cosmetics.profileData(name));
        if (av && av.svg) gtfAvatars[name] = av.svg;
      } catch (e) { console.error("rankings avatar:", e.message); }
    }
    res.render("leaderboard", { user: username, users, byLevel, byBadges, gtfAvatars, jackpots, currentPot, supply, xpForNextLevel });
  } catch (error) {
    console.error("Database error:", error);
    res.status(500).send("Failed to fetch rankings.");
  }
});

// ── Total PAT supply ── every PAT is in a wallet or a pool (supply.js, Phase 5: the site counts every pool it owns from its
// own tables; Pepe posts a snapshot of only the rows he still holds every few minutes).
app.post("/api/stats/supply", async (req, res) => {
  if (!isBotToken((req.body || {}).password)) return res.status(403).json({ ok: false });
  try {
    await require("./supply").putSnapshot(req.body.pools);
    // 1.99jw: today's row of the daily supply history (+ Pepe's mint journal / Fed band) - never fails the snapshot
    try {
      const SH = require("./supplyhistory");
      await SH.record(await patSupply(), SH.cleanMonetary(req.body.monetary));
    } catch (e) { console.error("supply history:", e.message); }
    res.json({ ok: true });
  } catch (e) {
    console.error("supply snapshot:", e);
    res.status(500).json({ ok: false });
  }
});
async function patSupply() {
  return require("./supply").patSupply();
}
app.get("/api/stats/supply", async (req, res) => {
  try { res.json(await patSupply()); } catch (e) { res.status(500).json({ error: "failed" }); }
});
// the supply page, by economy layer, lives on the rankings page's Supply tab
app.get("/supply", (req, res) => res.redirect(302, "/rankings#supply"));

// HTTP POST endpoint for registering a new user.
app.post("/register", registerUser);

// HTTP POST endpoint for logging in.
app.post("/login", loginUser);

function escHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// 1.99add: `message` is plain text (the template escapes it); `messageHtml` is markup the caller built and escaped
// itself (escHtml on every user-supplied part) - only the profile pages' "<code>name</code>" lines use it.
function notFound(req, res, heading, message, messageHtml) {
  res.status(404).render("notFound", {
    user: req.user ? req.user.username : null,
    heading: heading || null,
    message: message || null,
    messageHtml: messageHtml || null,
  });
}

// HTTP POST endpoint for logging out.
app.post("/logout", async (req, res) => {
  if (!guard.sameSite(req)) return res.status(403).send("Cross-site sign-out refused");
  // 1.99wj: the session ends on the server too (sessions.js) - a copy of the cookie stops working
  const s = req.loginSession;
  if (s && s.id) await loginSessions.revoke(s.userId, s.id, "signed out").catch((e) => console.error("[auth] logout revoke:", e.message));
  clearLogin(res);
  res.redirect("/");
});

// 1.99dv: the profile is /u/<username> (was /u/<username>/profile) - its default tab (Posts) - and each tab is a path:
// /u/<username>/posts, /u/<username>/overview, /u/<username>/analytics; the editor is /u/<username>/edit. The old
// addresses (/profile, /profile?tab=, /profile/edit) 301 (pads.js).
// 1.99ez: the profile's story strip - the member's person story (signed in: items; signed out: the circle only)
async function profileStoryFor(user, viewer, owner) {
  const US = require("./userstories");
  const signed = !!(viewer && viewer.userId);
  const st = await US.personStory(signed ? viewer : null, user.userId);
  return { rooms: st ? [st] : [], signed, owner, prefs: owner ? await US.prefs(user.userId) : null, uid: user.userId };
}

// Get user profile
// 1.99vy: /u/<name>/vault - the 💰 profile vault on a page of its own (was a card above the feed; an old #vault link
// lands there through profile-tabs.js). With profile vaults off it goes back to the profile.
app.get(["/u/:username", "/u/:username/:tab(posts|overview|analytics|plex|vault)"], addUser, async (req, res) => {
  const username = req.user ? req.user.username : null; // Fallback to null if no user in session
  const usernameProfile = req.params.username; // Fallback to null if no user in session
  const sql =
    "SELECT userId, username, displayname, class, level, xp, avatar, email, points_balance, camfrogUsername FROM users WHERE username = ?";

  try {
    const results = await getQuery(sql, [usernameProfile]);
    if (results.length > 0) {
      const user = results[0]; // Extract user data
      const badges = await getQuery('SELECT b.* FROM badges b JOIN user_badges ub ON b.badgeId = ub.badgeId WHERE ub.userId = ?', [user.userId]);
      const isOwner = !!req.user && req.user.username === user.username;
      const isAdmin = SP.can(req.user, "profile.see_private");
      // ?preview=visitor: the owner sees their page exactly as a signed-out visitor would
      const preview = isOwner && req.query.preview === "visitor";
      let layout = null;
      try { layout = await profileLayout.get(user.userId); } catch (e) {
        // can't read their choices: fail closed (privacy panels owner/admin-only), never open
        console.error("profile layout:", e.message);
        layout = { priv: profileLayout.PRIV_IDS };
      }
      const L = profileLayout.view(layout, { owner: isOwner, admin: isAdmin, preview });
      // 2026-10-12: 💰 the profile's vault once profile vaults are on (roomvaults.js; Pepe's econ_profile_vaults).
      // 1.99vy: shown on /u/<name>/vault only - the main profile carries a "💰 Vault" link in its tab bar (no card data)
      const wantVault = req.params.tab === "vault" || (!req.params.tab && String(req.query.tab || "").toLowerCase() === "vault");
      const profileVault = await (async () => {
        const RV = require("./roomvaults");
        await RV.init();
        if (!RV.profileVaultsOn()) return null;
        const P = await require("./rooms").ensureProfile(user.userId);
        if (!P) return null;
        return { slug: P.slug, card: wantVault ? await RV.card(P.id, preview ? null : req.user, {}) : null };
      })().catch((e) => { console.error("profile vault:", e.message); return null; });
      const vr = profileLayout.vaultRoute({ tab: req.params.tab, qtab: req.query.tab, has: !!(profileVault && (profileVault.card || !wantVault)),
                                            username: user.username, preview });
      if (vr.redirect) return res.redirect(vr.status, vr.redirect);
      // profmod: the ⋯ menu's "Admin" group - the existing per-account staff actions this viewer's class holds (profilemod.js: never on
      // your own profile / a preview / Pepe / an archived account / your own alt, never on staff of your rank or above; each action's own
      // route checks again). Review fix: a page that carries it (ban reasons, who set them) is private - never kept by a cache
      const profileMod = await require("./profilemod").forProfile(req.user, user, { preview }).catch((e) => { console.error("profile mod:", e.message); return null; });
      if (profileMod) res.set("Cache-Control", "private, no-store");
      res.render("profile", {
        // Render profile.ejs with user data
        username: username,
        usernameProfile: user.username,
        displayname: user.displayname,
        classh: user.class,
        level: user.level,
        xp: Math.round(user.xp),
        avatar: require("./userlook").avatarSrc(user.avatar),   // 1.99aek: never the relative "avatar.png" default
        email: user.email,
        points_balance: user.points_balance,
        badges: badges,
        xpForNextLevel: xpForNextLevel,
        // 1.99abt: 🏳️ the country they last signed in from (their newest sign-in session's Cloudflare country; "country"
        // layout item - members can hide it). Never "XX" (unknown) / "T1" (Tor), never while they're incognito (to others).
        // 1.99anx: two sessions made in the same millisecond go to the later row (rowid) - the same rule as 👥 All members'
        // country (members.js), so the admin list and the profile always agree.
        country: await (async () => {
          if (!L.show("country")) return null;
          if (!(req.user && req.user.userId === user.userId)) {
            const inc = await require("./incognito").stateOf(user.userId).catch(() => null);
            if (inc && inc.on) return null;
          }
          const r = (await getQuery(`SELECT country FROM sessions WHERE user_id = ? AND country IS NOT NULL AND length(country) = 2
                                     AND upper(country) NOT IN ('XX', 'T1') ORDER BY created DESC, rowid DESC LIMIT 1`, [String(user.userId)]))[0];
          return r && /^[A-Za-z]{2}$/.test(r.country) ? String(r.country).toUpperCase() : null;
        })().catch(() => null),
        // 1.99xi: 🔥 the daily activity streak (streaks.js) - shown in the header like the level ("streak" layout item)
        streak: await require("./streaks").forUser(user.userId).catch((e) => { console.error("profile streak:", e.message); return null; }),
        // 1.99zm: 🔥 their longest running regular streak in one pad (padstreaks.js) - not shown to others while they're incognito
        padRegular: await (async () => {
          if (!(req.user && req.user.userId === user.userId)) {
            const inc = await require("./incognito").stateOf(user.userId).catch(() => null);
            if (inc && inc.on) return null;
          }
          return require("./padstreaks").topForUser(user.userId);
        })().catch(() => null),
        // PAT history is private: the owner, plus site Admin/Staff (same rule as /history)
        canSeeHistory: !preview && !!req.user && (req.user.username === user.username || SP.can(req.user, "history.lookup")),
        // 1.99ajn padppl: 🚫 Block / ✅ Unblock in ⋯ More (blocks.js) - a signed-in visitor only, never on Pepe's profile; `blocked` = the
        // VISITOR blocked them (never "they blocked you")
        profileBlock: await (async () => {
          if (!req.user || !req.user.userId || isOwner || preview) return null;
          if (String(user.userId) === String(require("./feedstore").PEPE_ID)) return null;
          const B = require("./blocks");
          return { blocked: (await B.blockedBy(req.user.userId)).ids.has(String(user.userId)) };
        })().catch(() => null),
        heistSheet: await gtf.sheetFor(user.camfrogUsername),
        gtf: gtf.LINKS,
        camfrog: user.camfrogUsername || null,
        // GTF avatar, server-rendered with the equipped cosmetic layers (userstats.js -> avatar.js)
        gtfAvatar: userstats.avatarFor(res.locals.profileCosmetics),
        // Camfrog activity analytics (userstats.js). The privacy panels (top words, moderated against,
        // itemised mod list, mod commands) follow the user's layout: only data this viewer may see is loaded.
        // 1.99xa: an account with no chat login: its web-relay chat, kept by Pepe under "u:<userId>"
        analytics: await userstats.forProfile(user.camfrogUsername || ("u:" + String(user.userId).toLowerCase()), {
          owner: isOwner && !preview,
          admin: isAdmin && !preview,
          show: L.show,
        }),
        // 1.99nj: the 📼 Plex tab (plexstats.js): Tautulli watch stats + PATV pad plays, each panel only when this viewer may see it
        plexProfile: await require("./plexstats").forProfile(user.userId, { show: L.show, owner: isOwner && !preview })
          .catch((e) => { console.error("profile plex:", e.message); return null; }),
        // section order + visibility (profilelayout.js)
        layout: L,
        // 1.99du: the profile's tabs (profilelayout.tabsFor / pickTab) - ?tab= picks the open one, Posts by default
        profileLayoutMod: profileLayout,
        profileTab: String(req.params.tab || req.query.tab || "").slice(0, 20),     // 1.99dv: the path picks the tab
        // 1.99bz: the Posts panel (layout section "posts") + follower counts and the Follow button
        // 1.99df: the Posts panel is the profile feed (sorts, the owner's composer) - its query string and the host for embeds
        // 1.99anv guest access (review): no Posts tab for a signed-out visitor while Feed & Hop is off for guests (guestOff) - nor in the
        // owner's ?preview=visitor, which shows the page as a signed-out visitor gets it
        social: await require("./feedweb").profileSocial(user, preview ? null : req.user, { show: L.show("posts"), query: req.query, host: req.hostname || "publicaccess.tv",
                                                                                           guestOff: preview ? !guestAccess.isOn("feed") : guestAccess.hiddenFor(req, "feed") })
          .catch((e) => { console.error("profile social:", e.message); return null; }),
        previewVisitor: preview,
        profileVault,
        vaultView: vr.vault,      // 1.99vy: /u/<name>/vault - the header, the tab bar and the vault card, nothing else
        viewerIsAdmin: SP.can(req.user, "comps.manage") && !preview,      // 1.99ma: the ⋯ menu's "🎁 Comp…" (admins: /admin/comps?user=)
        profileMod,      // profmod (above)
        // 1.99qp: ⭐ PATV Creators on the profile - the Creator chip + Subscribe (their creator page), the owner's dashboard /
        // "Become a creator" link; nothing while the feature is off
        creatorProfile: (() => { try { const CR = require("./creators"); const on = !!CR.config().enabled;
          return { on, badge: on && CR.isCreatorBadge(user.userId), active: on && CR.isActiveCreator(user.userId) }; } catch (e) { return { on: false }; } })(),
        // 1.99ez: their story ring (own uploads + captures of them, userstories.js); the owner also gets "＋ Your story"
        // and the "Show captures of me in my story" switch
        profileStory: await profileStoryFor(user, preview ? null : req.user, isOwner && !preview).catch((e) => { console.error("profile story:", e.message); return null; }),
        // the owner's recent "New avatar" requests (website action queue, tag "avatar")
        avatarActs: isOwner && !preview ? await require("./actions").recentFor(req.user.userId, "avatar", 3) : [],
        // 1.99ade: the notice after an avatar form (notices.js: ?m=<catalog key | the owner's held notice>, never ?msg= text)
        avatarMsg: isOwner && !preview ? require("./notices").read(req) || "" : "",
        // "N new tips" on the owner's tip-jar button (since they last opened it)
        tipJarNew: isOwner && !preview ? await tipJarNewCount(user.userId).catch(() => 0) : 0,
        // 1.99ade: the link preview shows the PAT balance only when the member shows it to visitors (og.profileVis)
        og: og.forProfile(req, user, await og.profileVis(user.userId))
      });
    } else {
      // A profile that doesn't exist is a 404 - it used to log the visitor out (clearLogin).
      notFound(req, res, "No such profile", null,
        "There's no PATV account called <code>" + escHtml(usernameProfile) + "</code>.");
    }
  } catch (error) {
    console.error("Failed to retrieve user data:", error);
    res.status(500).send("Internal Server Error.");
  }
});

// 1.99fy (security): the Discord / Twitch bot user lookups - bot token required (X-Bot-Token header),
// a minimal field set (never password / email / tokens), touch() only for the bot. userlookup.js.
// 1.99fz: also GET /api/users/camfrog/:login (Pepe), the same way.
require("./userlookup").register(app, { isPlatformBot, stale, userRoles });

// This endpoint checks if a user with the given username exists.
app.get('/api/users/username/:username', async (req, res) => {
    const { username } = req.params;
    try {
      const user = await getQuery('SELECT username FROM users WHERE LOWER(username) = LOWER(?)', [username]);
      if (user && user.length > 0) {
        res.json({ exists: true });
      } else {
        res.json({ exists: false });
      }
    } catch (error) {
      console.error('Error checking username:', error.message);
      res.status(500).send('Server error');
    }
  });

// This endpoint creates a new Twitch user based on the info sent from the bot.
app.post('/api/users/twitch/register', async (req, res) => {
    // Bot-only (it used to take ANY caller, with the starting balance from the request body).
    // New accounts start at 0; their welcome bonus vests (welcome.js, 1.99bg).
    if (!isPlatformBot((req.body || {}).botToken)) {
      return res.status(403).json({ error: "unauthorized" });
    }
    const { email, twitchId, profileImage, twitchDisplayname, avatar } = req.body;
    // 1.99gb: the bot's name goes through the register form's rules here too (charset, 3-48 since 1.99ui, no "CF" prefix,
    // free in any letter case) - a raw Discord / Twitch name used to become the username as-is
    let username;
    try { username = await generateUniqueUsername(req.body.username || twitchDisplayname); }
    catch (e) { return res.status(500).json({ error: 'Failed to create new user' }); }
    const displayname = displaynames.usable(req.body.displayname) || displaynames.usable(twitchDisplayname) || username;
    const points_balance = 0;
    const userId = uuidv4();

    try {
      // 1.99bs: racing chat messages could register one Twitch id twice - hand back the account instead
      const had = twitchId ? (await getQuery("SELECT userId, username, displayname, points_balance FROM users WHERE twitchId = ? LIMIT 1", [String(twitchId)]))[0] : null;
      if (had) return res.json({ user: had, existing: true });
      const password = Math.random().toString(36).substring(2, 15);
      const hashedPassword = await bcrypt.hash(password, 12);
      try {
        await runQuery(
          'INSERT INTO users (userId, username, displayname, email, password, twitchId, twitchDisplayname, avatar, points_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [userId, username, displayname, email, hashedPassword, twitchId, twitchDisplayname, avatar, points_balance]
        );
      } catch (e) {   // 1.99fy: the unique twitchId index caught a true race - hand back the winner
        const won = /UNIQUE/i.test(e.message) && twitchId ? (await getQuery("SELECT userId, username, displayname, points_balance FROM users WHERE twitchId = ? LIMIT 1", [String(twitchId)]))[0] : null;
        if (won) return res.json({ user: won, existing: true });
        throw e;
      }
      await displaynames.markNewAccount(userId).catch(() => {});
      // 1.99anv: a chat account the Twitch bot made, not a website sign-up - but made while sign-ups are invite-only, its first
      // website sign-in (Sign in with Twitch) will need an invite (invites.shadowGate)
      await invites.markShadow(userId, "twitch-bot");
      await oauthLink.safeBadge(userId, 'fresh_meat');
      await oauthLink.safeBadge(userId, 'twitch-user');
      await welcome.enroll(userId, "twitch-bot");    // 1.99bg: the welcome bonus vests (no instant connect bonus)
      await runQuery(
        "UPDATE users SET twitchBonus = ?, twitchBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
        [1, userId]
      );
      res.json({ user: { userId, username, displayname, points_balance } });
    } catch (error) {
      res.status(500).json({ error: 'Failed to create new user' });
    }
  });

  // This endpoint creates a new Discord user based on the info sent from the bot.
app.post('/api/users/discord/register', async (req, res) => {
    // Bot-only (it used to take ANY caller, with the starting balance from the request body).
    // New accounts start at 0; their welcome bonus vests (welcome.js, 1.99bg).
    if (!isPlatformBot((req.body || {}).botToken)) {
      return res.status(403).json({ error: "unauthorized" });
    }
    const { email, discordId, profileImage, discordUsername, avatar } = req.body;
    // 1.99gb: the bot's name goes through the register form's rules here too (charset, 3-48 since 1.99ui, no "CF" prefix,
    // free in any letter case) - a raw Discord / Twitch name used to become the username as-is
    let username;
    try { username = await generateUniqueUsername(req.body.username || discordUsername); }
    catch (e) { return res.status(500).json({ error: 'Failed to create new user' }); }
    const displayname = displaynames.usable(req.body.displayname) || displaynames.usable(discordUsername) || username;
    const points_balance = 0;
    const userId = uuidv4();

    try {
      // 1.99bs: racing messages could register one Discord id twice - hand back the account instead
      const had = discordId ? (await getQuery("SELECT userId, username, displayname, points_balance FROM users WHERE discordId = ? LIMIT 1", [String(discordId)]))[0] : null;
      if (had) return res.json({ user: had, existing: true });
      const password = Math.random().toString(36).substring(2, 15);
      const hashedPassword = await bcrypt.hash(password, 12);
      try {
        await runQuery(
          'INSERT INTO users (userId, username, displayname, email, password, discordId, discordUsername, avatar, points_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [userId, username, displayname, email, hashedPassword, discordId, discordUsername, avatar, points_balance]
        );
      } catch (e) {   // 1.99fy: the unique discordId index caught a true race - hand back the winner
        const won = /UNIQUE/i.test(e.message) && discordId ? (await getQuery("SELECT userId, username, displayname, points_balance FROM users WHERE discordId = ? LIMIT 1", [String(discordId)]))[0] : null;
        if (won) return res.json({ user: won, existing: true });
        throw e;
      }
      await displaynames.markNewAccount(userId).catch(() => {});
      // 1.99anv: a chat account the Discord bot made (see the Twitch one above; invites.markShadow / shadowGate)
      await invites.markShadow(userId, "discord-bot");
      await oauthLink.safeBadge(userId, 'fresh_meat');
      await oauthLink.safeBadge(userId, 'discord-user');
      await welcome.enroll(userId, "discord-bot");   // 1.99bg: the welcome bonus vests (no instant connect bonus)
      await runQuery(
        "UPDATE users SET discordBonus = ?, discordBonus_at = CURRENT_TIMESTAMP WHERE userId = ?",
        [1, userId]
      );
      res.json({ user: { userId, username, displayname, points_balance } });
    } catch (error) {
      res.status(500).json({ error: 'Failed to create new user' });
    }
  });

// The tip page (views/tip.ejs): the recipient's card (GTF avatar, equipped name colour, level,
// pinned badges), the viewer's own balance and the recent tips between the two of them.
// The recipient's PAT balance is NOT shown here - it's a profile privacy option (stats_balance).
app.get("/u/:username/tip", addUser, async (req, res) => {
  const viewer = req.user ? req.user.username : null;
  try {
    const rows = await getQuery(
      "SELECT userId, username, displayname, class, level, avatar, camfrogUsername FROM users WHERE username = ?",
      [req.params.username]);
    if (!rows.length) {
      return notFound(req, res, "No such profile", null,
        "There's no PATV account called <code>" + escHtml(req.params.username) + "</code> to tip.");
    }
    const r = rows[0];
    let pc = null;
    try { pc = await cosmetics.profileData(r.username); } catch (e) { console.error("tip cosmetics:", e.message); }
    let badgeCount = 0;
    try {
      const b = await getQuery("SELECT COUNT(*) AS n FROM user_badges WHERE userId = ?", [r.userId]);
      badgeCount = b.length ? b[0].n || 0 : 0;
    } catch (e) { /* cosmetic only */ }
    let balance = null, recent = [], sentTotal = 0, recvTotal = 0, jar = null;
    const isSelf = !!viewer && viewer === r.username;
    if (isSelf) {
      // The owner's own tip jar: a dashboard of what they've received/sent (owner-only data).
      try { jar = await tipJarData(req.user.userId); } catch (e) { console.error("tip jar:", e.message); }
    }
    if (req.user && !isSelf) {
      const me = await getQuery("SELECT points_balance FROM users WHERE userId = ?", [req.user.userId]);
      balance = me.length ? Math.floor(me[0].points_balance || 0) : 0;
      await tipNoteReady;
      // The viewer's own ledger rows with this person (both directions live on the viewer's side).
      recent = await getQuery(
        `SELECT type, points, timestamp, note FROM transactions
          WHERE userId = ? AND counterparty = ? AND type IN ('tip sent', 'tip received')
          ORDER BY timestamp DESC, rowid DESC LIMIT 8`, [req.user.userId, r.userId]);
      const tot = await getQuery(
        `SELECT type, COALESCE(SUM(ABS(points)), 0) AS total FROM transactions
          WHERE userId = ? AND counterparty = ? AND type IN ('tip sent', 'tip received') GROUP BY type`,
        [req.user.userId, r.userId]);
      for (const t of tot) { if (t.type === "tip sent") sentTotal = t.total; else recvTotal = t.total; }
    }
    res.render("tip", {
      username: viewer,
      usernameProfile: r.username,
      displayname: r.displayname,
      classh: r.class,
      level: r.level || 0,
      avatar: require("./userlook").avatarSrc(r.avatar),          // 1.99aek: never the relative "avatar.png" default
      camfrog: r.camfrogUsername || null,
      badgeCount,
      profileCosmetics: pc,
      gtfAvatar: userstats.avatarFor(pc),
      isSelf,
      balance,
      recent,
      sentTotal,
      recvTotal,
      jar,
      noteMax: TIP_NOTE_MAX,
    });
  } catch (error) {
    console.error("Failed to load tip page:", error);
    res.status(500).send("Internal Server Error.");
  }
});

// ── Tip jar (owner-only dashboard on /u/<you>/tip) ──
// Per-user "last opened my tip jar" time, for the "N new tips" count on the profile. Its own
// tiny table so the users table stays untouched.
const tipJarReady = runQuery(`CREATE TABLE IF NOT EXISTS tipjar_seen (
  userId TEXT PRIMARY KEY, seen_at TEXT NOT NULL)`).catch((e) => console.error("tipjar_seen:", e.message));
const TIPJAR_PAGE = 20;
/** Tips received since the owner last opened their jar (first visit: the last 7 days). */
async function tipJarNewCount(userId) {
  await tipJarReady;
  const s = await getQuery("SELECT seen_at FROM tipjar_seen WHERE userId = ?", [userId]);
  const since = s.length ? s[0].seen_at : null;
  const r = await getQuery(
    `SELECT COUNT(*) AS n FROM transactions WHERE userId = ? AND type = 'tip received' AND timestamp > `
      + (since ? "?" : "datetime('now', '-7 days')"), since ? [userId, since] : [userId]);
  return r.length ? r[0].n || 0 : 0;
}
// Who was on the other end of a tip row `t`. Most older tips (Camfrog !tip before Oct 2026) have no
// counterparty stored, but every transfer writes its two ledger rows back to back (sent, then
// received, same amount), so the partner row sits at rowid -1 / +1. Read-only: nothing is rewritten.
const TIP_PARTNER_JOIN = `LEFT JOIN transactions p
      ON p.rowid = (CASE WHEN t.type = 'tip received' THEN t.rowid - 1 ELSE t.rowid + 1 END)
     AND p.type = (CASE WHEN t.type = 'tip received' THEN 'tip sent' ELSE 'tip received' END)
     AND p.points = -t.points`;
const TIP_CP = "COALESCE(t.counterparty, p.userId)";
/** One page of the owner's received or sent tips, with who was on the other end. */
async function tipJarPage(userId, kind, offset) {
  await tipNoteReady;
  const type = kind === "sent" ? "tip sent" : "tip received";
  const rows = await getQuery(
    `SELECT t.points, t.timestamp, t.note, u.username, u.displayname, u.avatar
       FROM transactions t ${TIP_PARTNER_JOIN} LEFT JOIN users u ON u.userId = ${TIP_CP}
      WHERE t.userId = ? AND t.type = ?
      ORDER BY t.timestamp DESC, t.rowid DESC LIMIT ? OFFSET ?`,
    [userId, type, TIPJAR_PAGE + 1, Math.max(0, offset | 0)]);
  for (const r of rows) r.avatar = require("./userlook").avatarSrc(r.avatar);   // 1.99aek: never the relative "avatar.png" default
  return { items: rows.slice(0, TIPJAR_PAGE), more: rows.length > TIPJAR_PAGE };
}
async function tipJarData(userId) {
  await tipJarReady; await tipNoteReady;
  const seenRow = await getQuery("SELECT seen_at FROM tipjar_seen WHERE userId = ?", [userId]);
  const seenAt = seenRow.length ? seenRow[0].seen_at : null;
  const [tot] = await getQuery(
    `SELECT COALESCE(SUM(CASE WHEN t.type = 'tip received' THEN t.points END), 0) AS recv,
            COALESCE(SUM(CASE WHEN t.type = 'tip received' AND t.timestamp >= datetime('now', '-7 days') THEN t.points END), 0) AS week,
            COALESCE(SUM(CASE WHEN t.type = 'tip received' AND t.timestamp >= datetime('now', '-30 days') THEN t.points END), 0) AS month,
            COUNT(CASE WHEN t.type = 'tip received' THEN 1 END) AS recvCount,
            COUNT(DISTINCT CASE WHEN t.type = 'tip received' THEN ${TIP_CP} END) AS tippers,
            COALESCE(-SUM(CASE WHEN t.type = 'tip sent' THEN t.points END), 0) AS sent,
            COUNT(CASE WHEN t.type = 'tip sent' THEN 1 END) AS sentCount
       FROM transactions t ${TIP_PARTNER_JOIN}
      WHERE t.userId = ? AND t.type IN ('tip received', 'tip sent')`, [userId]);
  const top = await getQuery(
    `SELECT u.username, u.displayname, u.avatar, SUM(t.points) AS total, COUNT(*) AS n, MAX(t.timestamp) AS last
       FROM transactions t ${TIP_PARTNER_JOIN} JOIN users u ON u.userId = ${TIP_CP}
      WHERE t.userId = ? AND t.type = 'tip received'
      GROUP BY u.userId ORDER BY total DESC LIMIT 5`, [userId]);
  for (const t of top) t.avatar = require("./userlook").avatarSrc(t.avatar);     // 1.99aek: never the relative "avatar.png" default
  // GTF pixel avatars for the top tippers (server-rendered like the rankings podium)
  const avatars = {};
  for (const t of top) {
    try {
      const av = userstats.avatarFor(await cosmetics.profileData(t.username));
      if (av && av.svg) avatars[t.username] = av.svg;
    } catch (e) { /* cosmetic only */ }
  }
  const received = await tipJarPage(userId, "received", 0);
  const sent = await tipJarPage(userId, "sent", 0);
  const newCount = received.items.filter((t) => seenAt ? t.timestamp > seenAt : false).length;
  // Opening the jar marks everything as seen (the profile's "new" count resets).
  await runQuery(
    `INSERT INTO tipjar_seen (userId, seen_at) VALUES (?, datetime('now'))
     ON CONFLICT(userId) DO UPDATE SET seen_at = excluded.seen_at`, [userId]).catch((e) => console.error("tipjar seen:", e.message));
  return { totals: tot || {}, top, avatars, received, sent, seenAt, newCount, pageSize: TIPJAR_PAGE };
}
// "Load more" for the tip jar lists. Owner-only by construction: it only ever reads req.user's rows.
app.get("/api/tipjar", addUser, async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Sign in" });
  try {
    const kind = req.query.kind === "sent" ? "sent" : "received";
    const page = await tipJarPage(req.user.userId, kind, parseInt(req.query.offset, 10) || 0);
    await cosmetics.nameStyles(page.items.map((t) => t.username).filter(Boolean));
    res.set("Cache-Control", "no-store").json({
      more: page.more,
      items: page.items.map((t) => ({
        username: t.username || null, displayname: t.displayname || null, avatar: t.avatar || null,
        nameCss: t.username ? cosmetics.nameStyle(t.username) : "",
        points: Math.abs(Math.floor(t.points || 0)), timestamp: t.timestamp, note: t.note || null,
      })),
    });
  } catch (e) {
    console.error("tipjar api:", e.message);
    res.status(500).json({ error: "Failed to load tips" });
  }
});

// 1.99pv: the tip money path (transferPat, the note rules) lives in tips.js, shared with 💸 post tips (posttips.js)
const { transferPat, cleanTipNote, TIP_NOTE_MAX } = require("./tips");
const tipNoteReady = require("./tips").noteReady();

// Tip another user through a chatbot
app.post("/u/:username/chattip", async (req, res) => {
  if (!isBotToken(req.body.password)) {
    return res.status(403).send("Access denied");
  }
  try {
    const r = await transferPat(req.body.sender, req.body.recipient, req.body.amount);
    if (!r.ok) return res.status(r.status).send(r.msg);
    res.json({ message: r.msg });
  } catch (error) {
    console.error("Failed to process tip:", error);
    res.status(500).send("Failed to process tip");
  }
});

// Tip another user
app.post("/u/:username/tip", authenticateToken, addUser, async (req, res) => {
  const senderUsername = req.user ? req.user.username : null; // Logged in user's username
  if (!senderUsername) {
    return res.status(401).send("Authentication required");
  }
  // Same-origin only (the login cookie is SameSite=Lax; this is a second check where the browser
  // sends Origin/Referer).
  const host = req.get("host"), src = req.get("origin") || req.get("referer");
  if (src && host) {
    let same = false;
    try { same = new URL(src).host === host; } catch (e) { same = false; }
    if (!same) return res.status(403).send("Cross-site tip refused");
  }
  // The page sends a per-attempt idempotency key so a double-click / retried request can't send
  // twice. Keys are namespaced by sender so one user's key can never replay another user's result.
  req.body = req.body || {};
  const rawKey = req.body.idempotency_key || req.get("Idempotency-Key");
  if (rawKey) req.body.idempotency_key = `tip:${senderUsername}:${String(rawKey).slice(0, 64)}`;
  const idem = await idemBegin(req, res, "tip");
  if (idem.replay) return;
  try {
    const r = await transferPat(senderUsername, req.params.username, req.body.amount, cleanTipNote(req.body.note));
    if (!r.ok) { idem.fail(); return res.status(r.status).send(r.msg); }
    const body = { message: r.msg, amount: r.amount, balance: r.balance };
    // 1.99il: made from a pad's page (the tip modal): Pepe announces it in that Camfrog room when the recipient is in it
    if (req.body.room && typeof req.body.room === "string") {
      const a = await require("./bridge").tipAnnounce({ slug: req.body.room.slice(0, 128), senderId: req.userId, recipient: req.params.username, amount: r.amount });
      body.announce = !!a.queued;
    }
    idem.done(200, body);
    res.json(body);
  } catch (error) {
    idem.fail();
    console.error("Failed to process tip:", error);
    res.status(500).send("Failed to process tip");
  }
});

// 1.99pv: 💸 tips on feed posts - the same tip path, tagged with the post (posttips.js)
require("./posttips").register(app, { addUser, idemBegin });
require("./engagement").register(app, { addUser, idemBegin, isBotToken });   // 2026-10-12: posts count as activity (engagement) + 💸 boost upvotes

// The other person a bot-moved PAT row was with (duel opponent, loan lender/borrower, wager
// opponent), sent by Pepe as a username or Camfrog name. Stored as their userId in
// transactions.counterparty so /history can say "Won a duel vs bob". Unknown -> null.
async function resolveCounterparty(name) {
  if (!name) return null;
  try {
    const r = await getQuery(
      "SELECT userId FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(camfrogUsername) = LOWER(?) LIMIT 1",
      [String(name), String(name)]);
    return r.length ? r[0].userId : null;
  } catch (e) {
    return null;
  }
}

// ── Idempotency for bot money routes ──
// A bot that retries a request whose response it never saw (timeout, restart) must not move PAT
// twice. Callers may send `idempotency_key` (or an Idempotency-Key header); the first request with a
// key claims it, and any repeat gets the original response back instead of running again.
const idemReady = runQuery(`CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY, endpoint TEXT NOT NULL, status INTEGER, body TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`).catch(() => {});
const idemClaim = require("./idemclaim");
function idemKey(req) {
  const k = (req.body && req.body.idempotency_key) || req.get("Idempotency-Key");
  return k ? String(k).slice(0, 120) : null;
}
// Returns {replay: true} after sending the stored response, or {replay: false, done(status, body), commit(move)}.
// 1.99apv `atomic` (the wager routes): the route moves PAT through commit() only, so the move and its answer are one transaction and
// a claim whose process died is free again after a minute (idemclaim.js).
async function idemBegin(req, res, endpoint, { atomic = false } = {}) {
  const key = idemKey(req);
  if (!key) return { replay: false, done: () => {}, fail: () => {}, commit: (move) => idemClaim.commit(null, endpoint, move) };
  await idemReady;
  const claimed = await runQuery("INSERT OR IGNORE INTO idempotency_keys (key, endpoint, body) VALUES (?, ?, ?)", [key, endpoint, atomic ? idemClaim.MARK : null]);
  if ((!claimed || claimed.changes === 0) && !(atomic && (await idemClaim.takeOver(key)))) {
    const prev = await getQuery("SELECT status, body FROM idempotency_keys WHERE key = ?", [key]);
    if (prev.length && prev[0].status) {
      // 1.99kn: marked as a replay, so the caller doesn't book the side effects (Pepe's routing of a charge) twice
      res.status(prev[0].status).json(Object.assign(JSON.parse(prev[0].body || "{}"), { replayed: true }));
    } else {
      res.status(409).json({ ok: false, error: "in_progress" });   // the first attempt is still running
    }
    return { replay: true };
  }
  return {
    replay: false,
    // 1.99acf: huboutbox.idemDone - the same UPDATE; for a key in the chat hub's namespace ("ix:...") also the econ/committed
    // callback row, in one transaction (switch hubseam.econ; no v1 path issues ix: keys yet)
    done: (status, body) => require("./huboutbox").idemDone(key, endpoint, status, body),
    // a crash releases the key so a retry can run (nothing was committed)
    fail: () => runQuery("DELETE FROM idempotency_keys WHERE key = ? AND status IS NULL", [key]).catch(() => {}),
    commit: (move) => idemClaim.commit(key, endpoint, move),
  };
}

// ── Wager escrow for bot-run games (duels, brawls) ──
// charge = atomically lock a stake (can't be tipped out afterward); payout = release
// winnings/refund. Bot-token gated. The atomic conditional debit is what makes escrow safe.
app.post("/api/wager/charge", async (req, res) => {
  const { username, password } = req.body || {};
  const amount = Math.floor(Number(req.body && req.body.amount));
  const reason = ((req.body && req.body.reason) || "Wager").toString().slice(0, 40);
  if (!isBotToken(password)) return res.status(403).json({ ok: false, error: "unauthorized" });
  const byId = req.body && req.body.userId ? String(req.body.userId) : null;     // 1.99tc: the stable id when Pepe has it
  if ((!username && !byId) || !Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: "bad_request" });
  const idem = await idemBegin(req, res, "wager/charge", { atomic: true });
  if (idem.replay) return;
  const reply = (status, body) => { idem.done(status, body); return res.status(status).json(body); };     // the refusals before any debit
  const refused = (debit) => (debit.code === ledger.E_INSUFFICIENT
    ? { status: 402, body: { ok: false, error: "insufficient" } }
    : { status: 404, body: { ok: false, error: "no_user", code: ledger.E_TARGET_NOT_FOUND } });
  try {
    // 1.99tc: userId (followed through merges), else the username - an old (renamed / merged) one via usernames.js
    const who = await require("./usernames").resolveRecord({ userId: byId, username }, { cols: "userId, username, casino_banned" });
    if (!who.ok) return reply(who.code === "E_AMBIGUOUS" ? 409 : 404, { ok: false, error: who.code === "E_AMBIGUOUS" ? "ambiguous_user" : "no_user", detail: who.error });
    const users = [who.user];
    const userId = users[0].userId;
    // Casino-banned users can't be charged for casino games (blackjack/hold'em/poker/wheel).
    if (users[0].casino_banned && /^(blackjack|holdem|poker|wheel)/i.test(reason)) {
      return reply(403, { ok: false, error: "casino_banned" });
    }
    // 1.99aoi review (siteban.js): a site-banned account - or one whose deletion PATV staff scheduled - is charged for nothing it
    // starts (a duel / brawl stake, a paid command, heist gear); a fine or a clawback (siteban.systemCharge) still goes through
    if (!siteBan.systemCharge(reason)) {
      const lock = await siteBan.startLock(userId);
      if (lock) return reply(403, { ok: false, error: lock.kind === "deletion" ? "deleting" : "banned", code: lock.kind === "deletion" ? "deleting" : "banned", message: siteBan.botText(lock) });
    }
    // Atomic conditional debit: only succeeds if the balance covers it RIGHT NOW (1.99ga: ledger.post).
    const cp = await resolveCounterparty(req.body.counterparty);
    // 1.99ne: a paid command's charge that Pepe routes into his pools carries `route` + an idempotency key: the
    // debit and its route intent are written in ONE transaction under that key (patroutes.js), so a Pepe crash
    // between charging and routing can't lose the routed PAT - the intent waits until he has applied it.
    const route = patroutes.cleanRoute(req.body.route);
    const rkey = route ? idemKey(req) : null;
    if (route && patroutes.validKey(rkey)) {
      await patroutes.init();             // its table is made outside the transaction
      const out = await idem.commit(async () => {
        const debit = await patroutes.charge({ key: rkey, userId, username: users[0].username || username, amount, reason, counterparty: cp, route });
        return debit.ok ? { status: 200, body: { ok: true, route_key: rkey } } : refused(debit);
      });
      return res.status(out.status).json(out.body);
    }
    const out = await idem.commit(async () => {
      const debit = await ledger.post(userId, -amount, reason, { requireCover: true, system: siteBan.systemCharge(reason), counterparty: cp, source: "wager/charge" });
      if (!debit.ok) return refused(debit);
      // 1.99apv: `at` = the wallet row's own second. Pepe sends it back with a heist's buy-ins (pools.js charged_at), so a crew that
      // forms over New York's midnight is booked on the day it paid
      const row = (await getQuery("SELECT CAST(strftime('%s', timestamp) AS INTEGER) AS s FROM transactions WHERE transactionId = ?", [debit.transactionId]))[0];
      return { status: 200, body: Object.assign({ ok: true }, row && row.s ? { at: row.s } : {}) };
    });
    res.status(out.status).json(out.body);
  } catch (e) {
    idem.fail();
    console.error("wager charge error:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.post("/api/wager/payout", async (req, res) => {
  const { username, password } = req.body || {};
  const amount = Math.floor(Number(req.body && req.body.amount));
  const reason = ((req.body && req.body.reason) || "Winnings").toString().slice(0, 40);
  if (!isBotToken(password)) return res.status(403).json({ ok: false, error: "unauthorized" });
  const byId = req.body && req.body.userId ? String(req.body.userId) : null;     // 1.99tc: the stable id when Pepe has it
  if ((!username && !byId) || !Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: "bad_request" });
  const idem = await idemBegin(req, res, "wager/payout", { atomic: true });
  if (idem.replay) return;
  try {
    // 1.99tc: a payout Pepe kept for days names the account as it was then: userId first, else the username - an old
    // (renamed / merged) one resolved through usernames.js when exactly one live account had it
    const who = await require("./usernames").resolveRecord({ userId: byId, username }, { cols: "userId, username" });
    if (!who.ok) {
      const body = { ok: false, error: who.code === "E_AMBIGUOUS" ? "ambiguous_user" : "no_user", detail: who.error };
      idem.done(who.code === "E_AMBIGUOUS" ? 409 : 404, body);
      return res.status(who.code === "E_AMBIGUOUS" ? 409 : 404).json(body);
    }
    const users = [who.user];
    const cp = await resolveCounterparty(req.body.counterparty);
    let paid;
    const out = await idem.commit(async () => {
      paid = await ledger.post(users[0].userId, amount, reason, { counterparty: cp, resolveMerged: true, source: "wager/payout" });
      return paid.ok ? { status: 200, body: { ok: true } } : { status: 404, body: { ok: false, error: "no_user", code: ledger.E_TARGET_NOT_FOUND } };
    });
    res.status(out.status).json(out.body);
    if (!paid.ok) return;
    // 1.99nc: cf_market for the account a market win is actually paid to (web-only too; Pepe no longer counts market_wins
    // by name). Once per payout (Pepe's idempotency key); the badge itself is given once anyway.
    if (/^market-win/.test(reason)) {
      const key = String((req.body && req.body.idempotency_key) || paid.transactionId || "");
      if (key) require("./casino/rewards").siteCount(`mkt:${key}`, paid.userId || users[0].userId, "market_wins", 1).catch(() => {});
    }
  } catch (e) {
    idem.fail();
    console.error("wager payout error:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

// ── Casino ban ── one flag (users.casino_banned) blocks a user from ALL casino play:
// the web wheel & blackjack, the chat games, and Discord (which routes to the web). Every
// casino money endpoint checks it. Admin sets it via the bot token.
app.post("/api/admin/casino-ban", async (req, res) => {
  const { username, banned, password } = req.body || {};
  if (!isBotToken(password)) return res.status(403).json({ ok: false, error: "unauthorized" });
  if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
  try {
    const r = await runQuery(
      "UPDATE users SET casino_banned = ? WHERE LOWER(username) = LOWER(?) OR LOWER(camfrogUsername) = LOWER(?)",
      [banned ? 1 : 0, username, username]
    );
    if (!r || r.changes === 0) return res.status(404).json({ ok: false, error: "no_user" });
    res.json({ ok: true, banned: !!banned });
  } catch (e) {
    console.error("casino-ban error:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

// Everyone currently casino-banned — for the bot's admin panel, which needs to SHOW the list, not
// just probe one user at a time. Same bot-token auth as the setter; sent as a POST so the token
// isn't sitting in a URL/query string.
app.post("/api/admin/casino-bans", async (req, res) => {
  const { password } = req.body || {};
  if (!isBotToken(password)) return res.status(403).json({ ok: false, error: "unauthorized" });
  try {
    const rows = await getQuery(
      "SELECT username, camfrogUsername FROM users WHERE casino_banned = 1 ORDER BY LOWER(username)"
    );
    res.json({ ok: true, users: rows || [] });
  } catch (e) {
    console.error("casino-bans list error:", e);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

// Is a user banned from the casino? (chat/Discord bots use this for a clean message)
app.get("/api/u/:username/casino-banned", async (req, res) => {
  try {
    const u = await getQuery(
      "SELECT casino_banned FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(camfrogUsername) = LOWER(?)",
      [req.params.username, req.params.username]
    );
    res.json({ banned: !!(u.length && u[0].casino_banned) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get the user avatar
app.get("/api/u/:username/avatar", addUser, async (req, res) => {
  const username = req.user ? req.user.username : null; // Fallback to null if no user in session
  const userId = req.user ? req.user.userId : null; // Fallback to null if no user in session
  const sql = "SELECT avatar FROM users WHERE userId = ?";
  try {
    // 1.99aek: the picture as a page may print it (userlook.avatarSrc - never the relative "avatar.png" default); signed out
    // (no row) is the 404 it always meant to be, not a TypeError's 500
    const rows = userId ? await getQuery(sql, [userId]) : [];
    if (rows.length) {
      res.json({ avatar: require("./userlook").avatarSrc(rows[0].avatar) });
    } else {
      res.status(404).json({ error: "User not found" });
    }
  } catch (error) {
    console.error("Failed to retrieve avatar:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Get user profile editor (1.99dv: was /u/:username/profile/edit). 1.99vz: Edit profile is only how others see you (display
// name, avatar, layout); the account cards (username / email, Connections, Password, Security, Time zone) moved to
// /settings/account and Language lives on /language - each setting has ONE home. Old #fragments forward client-side.
app.get(
  "/u/:username/edit",
  authenticateToken,
  addUser,
  async (req, res) => {
    const username = req.user ? req.user.username : null; // Fallback to null if no user in session
    const usernameProfile = req.params.username; // Fallback to null if no user in session
    const sql =
      "SELECT userId, username, displayname, class, level, camfrogUsername, avatar, points_balance FROM users WHERE username = ?";

    try {
      if (username == usernameProfile) {
        // 1.99vz: back from the Plex link flow (an old forwardUrl) -> Connections' new home
        if (/^\d{1,15}$/.test(String(req.query.plex || ""))) return res.redirect("/settings/account?plex=" + String(req.query.plex) + "#connections");
        const results = await getQuery(sql, [usernameProfile]);
        if (results.length > 0) {
          const user = results[0]; // Extract user data
          let errorMessages = req.flash("error");
          let successMessages = req.flash("success");
          let pc = null, layout = profileLayout.sanitize(profileLayout.DEFAULT);
          try { pc = await cosmetics.profileData(user.username); } catch (e) { console.error("edit profile cosmetics:", e.message); }
          try { layout = await profileLayout.get(user.userId); } catch (e) { console.error("edit profile layout:", e.message); }
          // S1 V3: the chat text-style picker - the palette's choices and what is saved (none when the read fails); no card
          // while the `looks` switch is off (textstyle.editData)
          const ts = await require("./textstyle").editData(user.userId);
          // 1.99ajs mfproof: the Analytics section's note on what private activity does on pads (privact.js, micfollow private_cover)
          let privact = { mask: true, cover: false };
          try { privact.mask = require("./privact").masked() !== false; } catch (e) { privact.mask = true; }
          try { privact.cover = require("./micfollow").privateCover() === true; } catch (e) { privact.cover = false; }
          res.render("editProfile", {
            privact,
            username: user.username,
            displayname: user.displayname,
            camfrogUsername: user.camfrogUsername,
            avatar: require("./userlook").avatarSrc(user.avatar),   // 1.99aek: never the relative "avatar.png" default
            points_balance: user.points_balance,
            level: user.level,
            classh: user.class,
            profileCosmetics: pc,
            layout,
            sections: profileLayout.SECTIONS,
            subSections: profileLayout.SUBS,
            privPanels: profileLayout.PRIV,
            textStyle: ts.textStyle,
            textStyles: ts.textStyles,
            textStyleFonts: ts.textStyleFonts,
            errors: errorMessages,
            success: successMessages,
          });
        } else {
          res.status(404).send("User not found.");
        }
      } else {
        res.redirect(`/u/${encodeURIComponent(username || "")}/edit`);
      }
    } catch (error) {
      console.error("Failed to retrieve user data:", error);
      res.status(500).send("Internal Server Error.");
    }
  }
);

// 1.99vz: Settings -> Account & sign-in - username / email, Connections (Twitch, Discord, Camfrog, Plex, Google, Telegram,
// crypto wallets), Password, Security (chat sign-in) and Time zone; moved here from Edit profile (the ONE home for each).
// The account forms and link flows redirect back here (user.controller ACCOUNT_PAGE) with their flash messages.
app.get("/settings/account", addUser, async (req, res) => {
  if (!req.user || !req.user.userId) return res.redirect("/login?next=" + encodeURIComponent(req.originalUrl.split("#")[0]));
  try {
    const user = (await getQuery("SELECT userId, username, displayname, twitchDisplayname, discordUsername, camfrogUsername, email FROM users WHERE userId = ?", [req.user.userId]))[0];
    if (!user) return res.redirect("/login?next=%2Fsettings%2Faccount");
    res.set("Cache-Control", "private, no-store");
    // 1.99jr: Connections → 📼 Plex (plexmembers.js self-link)
    let plex = null, plexLink = false;
    try { plex = await require("./plexmembers").mine(user.userId); plexLink = !!require("./mediaconf").get().plex_selflink; } catch (e) { console.error("settings account plex:", e.message); }
    // 1.99kn: Connections -> Telegram (telegram.js)
    let telegram = null;
    try { const tl = await require("./telegram").linkOf(user.userId); telegram = { linked: !!tl, handle: tl && tl.handle ? tl.handle : null, signin: telegramSso.enabled() }; } catch (e) { console.error("settings account telegram:", e.message); }
    // 1.99lb: Connections -> Google (googlesso.js; ssolinks sso_links)
    let google = null;
    try { const gl = await ssoLinks.linkOf("google", user.userId); google = { on: googleSso.enabled(), linked: !!gl, email: gl ? gl.email || gl.name || "" : "" }; } catch (e) { console.error("settings account google:", e.message); }
    // Connections -> Apple (applesso.js; ssolinks sso_links): a relay address is shown as "Hidden email", never spelled out
    let apple = null;
    try {
      const al = await ssoLinks.linkOf("apple", user.userId);
      apple = { on: appleSso.enabled(), linked: !!al, name: al ? al.name || "" : "", email: al && !al.email_relay ? al.email || "" : "",
                relay: !!(al && al.email_relay), mailOff: !!(al && al.email_off) };
    } catch (e) { console.error("settings account apple:", e.message); }
    // 1.99ks: Connections → 🪙 Crypto wallets (cryptopay.js: linked by signature only)
    let cryptoW = null;
    try { const CP = require("./cryptopay"); await CP.init(); const ws = await CP.wallets(user.userId); if (CP.enabled() || ws.length) cryptoW = { on: CP.enabled(), wallets: ws }; } catch (e) { console.error("settings account crypto:", e.message); }
    res.render("settingsAccount", {
      user: user.username,
      username: user.username,
      displayname: user.displayname,
      twitchDisplayname: user.twitchDisplayname,
      discordUsername: user.discordUsername,
      camfrogUsername: user.camfrogUsername,
      email: user.email,
      errors: req.flash ? req.flash("error") : [],
      success: req.flash ? req.flash("success") : [],
      plex, plexLink, telegram, google, apple, cryptoW,
      plexPin: /^\d{1,15}$/.test(String(req.query.plex || "")) ? String(req.query.plex) : null,
    });
  } catch (error) {
    console.error("settings account:", error);
    res.status(500).send("Internal Server Error.");
  }
});

// Fetch user profile
// 1.99ade: /api/u/:username/profile (no balance) and /api/u/:username/transactions (private) - userapi.js
require("./userapi").register(app, { addUser, isBotToken });

// Update user profile
// app.post('/api/u/:username/profile', addUser, async (req, res) => {
//     const { username, displayname, avatar, email, password } = req.body;
//     const userId = req.user ? req.user.userId : null;  // Fallback to null if no user in session

//     try {
//         // Handle password update separately if provided
//         if (password) {
//             const hashedPassword = await bcrypt.hash(password, 10);
//             await runQuery('UPDATE users SET password = ? WHERE userId = ?', [hashedPassword, userId]);
//         }

//         const updateSql = 'UPDATE users SET username = ?, displayname = ?, avatar = ?, email = ? WHERE userId = ?';
//         const result = await runQuery(updateSql, [username, displayname, avatar, email, userId]);

//         if (result.changes > 0) {
//             res.send("Profile updated successfully.");
//         } else {
//             res.status(404).send("No updates made. User not found.");
//         }
//     } catch (error) {
//         console.error("Failed to update profile:", error);
//         res.status(500).send("Failed to update profile.");
//     }
// });

app.post(
  "/api/u/:username/update/username",
  authenticateToken,
  addUser,
  updateUsername
);

app.post(
  "/api/u/:username/update/displayname",
  authenticateToken,
  addUser,
  updateDisplayname
);

app.post(
  "/api/u/:username/update/email",
  authenticateToken,
  addUser,
  updateEmail
);

app.post(
  "/api/u/:username/update/password",
  authenticateToken,
  addUser,
  updatePassword
);

app.post(
  "/api/u/:username/update/avatar",
  authenticateToken,
  addUser,
  UG.guard(avatarUpload.single("avatar"), UG.AVATAR, "avatar"),   // 1.99anw: one picture, capped (uploadguard.js)
  UG.safe(updateAvatar, "avatar")
);

app.post(
  "/api/u/:username/update/camfrog",
  authenticateToken,
  addUser,
  updateCamfrogUsername
);

// Verify a pending Camfrog link — called by the bot when a user types !verify CODE
app.post("/api/users/camfrog/verify", verifyCamfrogLink);
// verifyfix: the link answers at once; its auto-account merge is a job (camfrog_link_jobs) - this tick retries one that failed
require("./user.controller").startCamfrogLinkJobs();

// 1.99jw: POST /api/users/zero-balance is gone - Pepe's auto-account merge moves the whole balance atomically with
// POST /api/users/merge-balance (botcredits.js), so nothing is zeroed after a separate credit any more.

// GET /api/users/camfrog/:camfrogUsername (lookup by Camfrog login) lives in userlookup.js since
// 1.99fz: bot token required, minimal field set, touch() only for the bot.

// Bot-only: rename the publicaccess.tv username of the account linked to a Camfrog login.
// Used by Pepe's !patv set (a player renaming themselves, or an admin renaming a player). The
// website's own /update/username needs that user's login cookie, which the bot can't have.
// Every other table references users by userId, so only users.username changes.
app.post("/api/users/camfrog/rename", async (req, res) => {
  const { camfrogUsername, newUsername, password } = req.body || {};
  if (!isBotToken(password)) {
    return res.status(403).json({ ok: false, error: "unauthorized" });
  }
  const name = String(newUsername || "").trim();
  // 1.99ui: 3..usernamerules.USERNAME_MAX (48) characters, was 24
  if (!require("./usernamerules").NEW_USERNAME_RE.test(name)) {
    return res.status(400).json({ ok: false, error: `usernames are 3-${require("./usernamerules").USERNAME_MAX} characters: letters, numbers, _ . -` });
  }
  try {
    const rows = await getQuery(
      "SELECT userId, username FROM users WHERE LOWER(camfrogUsername) = LOWER(?)",
      [camfrogUsername]
    );
    if (rows.length === 0) {
      return res.status(404).json({ ok: false, error: "no account for that Camfrog user" });
    }
    const user = rows[0];
    const taken = await getQuery(
      "SELECT userId FROM users WHERE LOWER(username) = LOWER(?) AND userId != ?",
      [name, user.userId]
    );
    if (taken.length > 0) {
      return res.status(409).json({ ok: false, error: "that username is taken" });
    }
    // 1.99tc: a name another account used to have stays theirs (old Pepe records may still name them) - usernames.js
    const usernames = require("./usernames");
    if (await usernames.reservedFor(name, user.userId)) {
      return res.status(409).json({ ok: false, error: "that username belonged to another account - pick another" });
    }
    // (1.99ajw padppl rework, owner: a name Pepe has seen on Camfrog is never refused - here neither; the pad tags a clash, cfnames.clashOf)
    await usernames.ensure();
    await require("./dbUtils").tx(async () => {
      await runQuery("UPDATE users SET username = ? WHERE userId = ?", [name, user.userId]);
      await usernames.record(user.userId, user.username, name, "rename:pepe");   // 1.99tc: username history
    });
    res.json({ ok: true, old: user.username, username: name, userId: user.userId });
  } catch (error) {
    console.error("Error renaming Camfrog user:", error);
    res.status(500).json({ ok: false, error: "internal server error" });
  }
});

// 1.99tc: POST /api/users/resolve - old (renamed / merged) usernames and merged-away userIds -> today's account (usernames.js)
require("./usernames").register(app, { isBotToken });
// 1.99tj: POST /api/users/login-changes - Camfrog login changes; Pepe re-keys his login-keyed records from them (loginrekey.js)
require("./loginrekey").register(app, { isBotToken });
// 1.99tj: POST /api/users/login-changes - Camfrog login changes; Pepe re-keys his login-keyed records from them (loginrekey.js)
require("./loginrekey").register(app, { isBotToken });

// This endpoint creates a new Camfrog user
// Bot-only routes: the caller must present the bot token. An unset token
// never matches, so a server without one (staging) refuses them all.
const funding = require("./funding");
const ledger = require("./ledger");   // 1.99ga: credits/debits only to accounts that exist
ledger.ensure();   // account_merges + the transactions_user_must_exist trigger (no-op until the tables exist)

// ── Funded payouts (1.63): Pepe syncs the Reserve balance + which vault pays each website payout
// flow, and settles the Reserve claims the website records. See funding.js.
app.post("/api/g/funding-sync", (req, res) => {
  if (!isBotToken((req.body || {}).password)) return res.status(403).json({ error: "unauthorized" });
  funding.sync(req.body || {});
  require("./burns").sync((req.body || {}).burn);     // 1.99dk: Pepe's burn reserve + settings for the admin card
  res.json({ ok: true });
});
app.get("/api/g/reserve-claims", async (req, res) => {
  if (!isBotToken(req.get("x-bot-token") || req.query.password)) return res.status(403).json({ error: "unauthorized" });
  try { res.json({ claims: await funding.claims() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/g/reserve-claims/settle", async (req, res) => {
  if (!isBotToken((req.body || {}).password)) return res.status(403).json({ error: "unauthorized" });
  try { res.json({ settled: await funding.settle((req.body || {}).ids) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// The Discord/Twitch bots authenticate with their own shared token (same .env as this server).
// 1.99acf: both are botkeys.js now (R-11) - true for the request's resolved X-PATV-Key caller, else the legacy compare
// (TWITCH_BOT_TOKEN; isPlatformBot also DISCORD_BOT_TOKEN), and every legacy use is counted in legacy_token_use.
function isPlatformBot(token) {
  return botkeys.isPlatformBot(token);
}

function isBotToken(token) {
  return botkeys.isBotToken(token);
}

// Pepe registers new Camfrog users here. It can set a PAT balance, so it's bot-only.
// ("password" in the body is the new account's hashed password, not the token.)
// 1.99anv: never gated by sign-ups being invite-only (invites.js) - an automatic Camfrog account holds chat rewards (auto-account
// escrow) and nobody can sign in to it; claiming it (!signup) needs a website account, and making one needs the invite.
app.post('/api/users/camfrog/register', async (req, res) => {
  if (!isBotToken((req.body || {}).botToken)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const { username, email, password, camfrogUsername, avatar } = req.body;
  // 1.99ui: the automatic "CF..." name is a username like any other - the charset and 3..USERNAME_MAX (48) characters
  // (it had no check at all; Pepe sends "CF" + 8 characters)
  if (typeof username !== "string" || !require("./usernamerules").NEW_USERNAME_RE.test(username)) {
    return res.status(400).json({ error: `usernames are 3-${require("./usernamerules").USERNAME_MAX} characters: letters, numbers, _ . -` });
  }
  // Pepe's Camfrog display name for them (markup stripped), else their Camfrog login - never the
  // random CF account name.
  const displayname = displaynames.usable(req.body.displayname) || displaynames.usable(camfrogUsername, true) || username;
  const userId = uuidv4();
  // 1.99bs: one account per Camfrog login. Two racing calls used to make two "CF…" accounts; now the
  // second gets the first's account back (check first, and the unique index catches a true race).
  const { accountForLogin } = require("./accountMerge");
  const existing = async () => {
    const u = await accountForLogin(camfrogUsername);
    return u ? res.json({ user: { userId: u.userId, username: u.username, displayname: u.displayname, camfrogUsername: u.camfrogUsername,
                                   points_balance: u.points_balance }, existing: true }) : null;
  };

  try {
    if (await existing()) return;
    try {
      await runQuery(
        'INSERT INTO users (userId, username, displayname, email, password, camfrogUsername, avatar, points_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [userId, username, displayname, email, password, camfrogUsername, avatar, 0]
      );
    } catch (e) {
      if (/UNIQUE/i.test(e.message) && await existing()) return;
      throw e;
    }
    await displaynames.markNewAccount(userId).catch(() => {});
    await require("./autoaccount").markNew(userId);           // provenance: Pepe made it (auto-account escrow, autoaccount.js)
    // 1.99bg: no welcome cash at sign-up (it was farmable with alts). The welcome bonus vests once
    // the account has really been used, once per person - welcome.js. `identity` is Pepe's alias
    // identity for this login (one person, several Camfrog logins). points_balance is ignored.
    await welcome.enroll(userId, "camfrog", null, null, typeof req.body.identity === "string" ? req.body.identity.slice(0, 60) : null);
    await oauthLink.safeBadge(userId, 'fresh_meat');
    await inbox.attachPendingSafe(userId, camfrogUsername);   // notices Pepe sent before the account existed
    // 1.99ajn padppl (review fix): blocks / website bans / frog-name gifts made on this login before it had an account follow it onto
    // the account Pepe just made, as on a !verify link (never throws)
    const cfl_ = String(camfrogUsername || "").toLowerCase();
    if (cfl_) {
      try { await require("./blocks").linked(userId, cfl_); } catch (e) { /* blocks.js logs */ }
      try { await require("./padbans").linked(userId, cfl_); } catch (e) { /* padbans.js logs */ }
      try { await require("./veilgift").linked(userId, cfl_); } catch (e) { /* veilgift.js logs */ }
    }
    res.json({ user: { userId, username, displayname, camfrogUsername, points_balance: 0 } });
  } catch (error) {
    console.error('Error creating Camfrog user:', error.message);
    res.status(500).json({ error: 'Failed to create new user' });
  }
});

// Pepe's Camfrog display names (1.99az): [{login, display}] from his room user lists, batched and
// only when they change. Refreshes AUTOMATIC display names only - never one a user chose.
app.post("/api/users/camfrog/displaynames", async (req, res) => {
  const body = req.body || {};
  if (!isBotToken(body.password)) return res.status(403).json({ error: "unauthorized" });
  try { res.json(Object.assign({ ok: true }, await displaynames.applyCamfrogNames(body.names))); }
  catch (e) { console.error("[displaynames] camfrog sync:", e.message); res.status(500).json({ error: "failed" }); }
});

// Pepe's !displayname (1.99bc): a Camfrog user reads / sets / resets the display name of the PATV
// account linked to their Camfrog login. {login, action: get|set|reset, name, actor, admin,
// camfrogDisplay}. Same rules as the profile page (displaynames.validate), one self-change an hour,
// every change in displayname_log. A set name is the user's own (displayname_auto = 0).
app.post("/api/users/camfrog/displayname", async (req, res) => {
  const body = req.body || {};
  if (!isBotToken(body.password)) return res.status(403).json({ ok: false, error: "unauthorized" });
  try {
    const r = await displaynames.camfrogChange({
      login: body.login, action: String(body.action || "get"), name: body.name,
      actor: body.actor ? String(body.actor).slice(0, 64) : null, admin: body.admin === true,
      camfrogDisplay: body.camfrogDisplay,
    });
    res.status(r.status).json(r.body);
  } catch (e) {
    console.error("[displaynames] camfrog set:", e.message);
    res.status(500).json({ ok: false, error: "failed" });
  }
});

// ─── Prize store ──────────────────────────────────────────────────────────────────────────────
// The shop (official prize store + user marketplace) lives in shop.js: the purchase path for the
// website (/shop), the Discord bot (/chatshop) and Pepe (/api/shop/camfrog/buy), listings, orders,
// seller/buyer dashboards and the shop admin. userRoles + discordBridge stay here (used elsewhere).
async function userRoles(userId) {
  const rows = await getQuery("SELECT role FROM user_roles WHERE userId = ?", [userId]);
  return rows.map((r) => r.role);
}

// The Discord bot's local bridge (discord-bot/botBridge.js): announce a purchase in the
// purchases channel and grant a role there. Prod only - unset on staging, where it's skipped.
// Never throws; resolves to the bridge's answer or {error}.
function discordBridge(path, body, timeoutMs = 8000) {
  // BOT_BRIDGE_*; the earlier STORE_BRIDGE_* names still work.
  const secret = process.env.BOT_BRIDGE_SECRET || process.env.STORE_BRIDGE_SECRET;
  const url = process.env.BOT_BRIDGE_URL || process.env.STORE_BRIDGE_URL || "http://127.0.0.1:3020";
  if (!secret) return Promise.resolve({ error: "bridge not configured" });
  return axios
    .post(url + path, body, { headers: { "x-bot-secret": secret }, timeout: timeoutMs })
    .then((r) => r.data)
    .catch((e) => {
      const data = e.response && e.response.data;
      console.error(`discord bridge ${path} failed:`, (data && data.error) || e.message);
      return data && data.error ? data : { error: e.message };
    });
}

const shop = require("./shop");
shop.register(app, { isBotToken, addUser, requireUser, achievements, discordBridge, userRoles });

// Function to get the total jackpot
function getJackpotTotal(req, res) {
  db.get("SELECT SUM(amount) AS total FROM jackpot_rakes", (err, row) => {
    if (err) {
      res.status(500).json({ error: err.message });
      return;
    }
    const total = row.total || 0;
    // jackpotTotal = the whole casino pot (Pepe's vault reads this). wheelJackpot = what the wheel's
    // jackpot slice rolls against: the pot, capped.
    return res.json({ jackpotTotal: total, wheelJackpot: Math.min(Math.max(0, total), WHEEL_JACKPOT_CAP),
                      wheelJackpotCap: WHEEL_JACKPOT_CAP });
  });
}

// Function to get the username from a userId
function getUsername(userId) {
  return new Promise((resolve, reject) => {
    db.get(
      `SELECT username FROM users WHERE userId = ?`,
      [userId],
      (err, row) => {
        if (err) {
          reject(err.message); // Reject the promise with the error
        } else if (row) {
          resolve(row.username); // Resolve the promise with the username
        } else {
          reject("User not found"); // Reject if no user is found
        }
      }
    );
  });
}

// Function to get the User Balance
function getUserBalance(req, res) {
  const username = req.params.username;
  db.get(
    `SELECT userId, points_balance FROM users WHERE username = ?`,
    [username],
    (err, row) => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }
      if (row) {
        // auto-account escrow: what is waiting to be claimed (Pepe's !balance shows it) - only when there is some
        return require("./autoescrow").waiting(row.userId).then((w) => res.json(w.amount > 0
          ? { balance: row.points_balance, waiting: w.amount, waiting_next_expiry: w.next_expiry } : { balance: row.points_balance }))
          .catch(() => res.json({ balance: row.points_balance }));
      } else {
        return res.status(404).json({ error: "User not found" });
      }
    }
  );
}

// Function to get the User Level
function getUserLevel (req, res) {
    const username = req.params.username;
    db.get(
      `SELECT xp, level FROM users WHERE username = ?`,
      [username],
      (err, row) => {
        if (err) {
          return res.status(500).json({ error: err.message });
        }
        if (row) {
          // 1.99xi: + the level's tier name (Pepe's !level / !rank)
          return res.json({ xp: row.xp, level: row.level, tier: require("./leveltiers").forApi(row.level) });
        } else {
          return res.status(404).json({ error: "User not found" });
        }
      }
    );
  }

// HTTP GET endpoint to get the list of classes
app.get("/api/classes", async (req, res) => {
  const sql = "SELECT class FROM classes";
  try {
    db.all(sql, [], (err, rows) => {
      if (err) {
        console.error(err.message);
        res.status(500).send("Failed to retrieve classes.");
        return;
      }
      // Ensure to send an array of class names
      const classNames = rows.map((row) => row.class);
      res.json(classNames);
    });
  } catch (error) {
    console.error(error);
    res.status(500).send("Failed to retrieve classes.");
  }
});

// HTTP GET endpoint to get top balances (JSON)
app.get("/api/rankings/top", async (req, res) => {
  const limit = parseInt(req.query.limit) || 5;
  const sql = `SELECT username, displayname, points_balance FROM users WHERE ${stale.LIVE()} ORDER BY points_balance DESC LIMIT ?`;
  try {
    const users = await getQuery(sql, [limit]);
    res.json({ users });
  } catch (error) {
    console.error("Database error:", error);
    res.status(500).json({ error: "Failed to fetch rankings" });
  }
});

// HTTP GET endpoint to get user balance
app.get("/api/u/:username/balance", getUserBalance);

// HTTP GET endpoint to get user balance
app.get("/api/u/:username/level", getUserLevel);

// (GET /api/u/:username/transactions: userapi.js, registered with /profile above)

// HTTP GET endpoint to retrieve the jackpot total.
app.get("/api/jackpot", getJackpotTotal);

// HTTP GET endpoint to show the wheel.
app.get("/u/:username/wheel", authenticateToken, addUser, async (req, res) => {
  const username = req.params.username;
  const sql =
    "SELECT username, displayname, class, level, xp, avatar, email, points_balance FROM users WHERE username = ?";
  try {
    if (req.username !== username) {
      req.flash("error", "Invalid login.");
      return res.redirect("/login");
    }
    const results = await getQuery(sql, [username]);
    const user = results[0];
    res.render("wheel", { 
        user: req.username,
        level: user.level,
        xp: Math.round(user.xp),
        xpForNextLevel: xpForNextLevel
     });
    // Proceed with fetching user data and generating wheel
  } catch (error) {
    res.status(500).json({ error: error });
  }
});

// HTTP GET endpoint to show the public wheel.
app.get("/g/wheel", addUser, (req, res) => {
  const username = req.user ? req.user.username : null; // Fallback to null if no user in session
  res.render("publicwheel", { user: username });
  // Proceed with fetching user data and generating wheel
});

// Remaining gold spins for the day (goldwheel.js: 100 + 25 per level, plus any purchased +100 boosts).
app.get("/api/u/:username/wheel/spins-left", authenticateToken, async (req, res) => {
  try {
    const username = req.params.username;
    if (req.username !== username) return res.status(403).send("Access denied");
    const user = await getQuery(
      "SELECT userId, level, extra_daily_spins FROM users WHERE username = ?;",
      [username]
    );
    if (!user.length) return res.status(404).json({ error: "User not found" });
    const limit = goldDailyLimit(user[0].level, user[0].extra_daily_spins);
    const cnt = await getQuery(
      "SELECT COUNT(*) AS c FROM wheel_spins WHERE userId = ? AND type = 'gold' AND result != 'FAILED' AND date(timestamp) = date('now');",
      [user[0].userId]
    );
    const used = cnt[0].c;
    res.json({ used, limit, left: Math.max(0, limit - used),
               level: user[0].level || 0, extra: user[0].extra_daily_spins || 0, base: GOLD_BASE, per_level: GOLD_PER_LEVEL });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// HTTP Post endpoint to update the jackpot
// 1.99jw: ADMIN ONLY (Staff lost it), a written reason, and a Fed <-> House MOVE - never a free mint: + is paid by the
// Federal Reserve (a house_adjust claim, refused when the Reserve can't cover it), - returns only what the House holds
// to the Reserve. Audited (staffgrant.houseAdjust).
// PO-0b (D-6): moving PAT between the Fed and the House is a Pepe OWNER's (class + the owner role on the linked chat login) -
// the handler lives in staffgrant.js (houseAdjustRoute) so the test mounts the same code
app.post("/api/g/wheel/jackpot", addUser, requireUser, (req, res) => require("./staffgrant").houseAdjustRoute(req, res));
// Owner answers 2026-10-20 (3): the PAT grant and the House adjust need the password step-up - a single-use nonce for a Pepe
// owner of that action ({for: grant|house}; same-origin fetch only), then the account password with the request (stepup.js)
app.post("/api/admin/stepup/nonce", addUser, (req, res) => require("./stepup").nonceRoute(req, res));

// HTTP Post Endpoint To Get Last 100 Spin Results
app.post("/api/g/wheel/results", async (req, res) => {
  const sql = `
        SELECT userId, result
        FROM wheel_spins
        ORDER BY timestamp DESC
        LIMIT 100
    `;

  try {
    const results = await getQuery(sql); // Assuming getQuery can handle multiple rows and is adjusted accordingly
    res.json(results);
  } catch (error) {
    console.error("Database error:", error);
    res.status(500).send("Failed to retrieve wheel spin results.");
  }
});

// HTTP Post endpoint to update the user balance.
app.post(
  "/api/admin/transfer/:username",
  authenticateToken,
  addUser,
  // 1.99jw: ADMIN ONLY (Staff lost access); paid by the INCENTIVE BUDGET (an incentives:staff_grant claim Pepe
  // settles), refused when it can't cover it or the weekly staff-grant cap is reached - never minted, never the Reserve.
  // PO-0b (D-6): a PAT grant is a Pepe OWNER's (class + the owner role on the linked chat login, read fresh). The handler
  // lives in staffgrant.js (grantRoute) so the test mounts the same code.
  (req, res) => require("./staffgrant").grantRoute(req, res)
);

// HTTP POST endpoint to update a user class.
// 1.99abn: Admins only (Staff could set anyone's class - Admin included), same-site + fetch header; Admin / Staff /
// Assistant go through Pepe's shared roles (staffroles.js - his hierarchy: only owners make admins).
const classGuard = (req, res) => {
  const g = require("./middleware/authGuard");
  if (!(g.sameSite(req) && req.get("X-Requested-With") === "fetch")) { res.status(403).json({ message: "Security check failed - reload the page." }); return false; }
  return true;
};
app.post("/api/u/:username/class/update", addUser, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!classGuard(req, res)) return;
  try {
    res.json(await require("./staffroles").classUpdate(req.user, req.params.username, (req.body || {}).class));
  } catch (e) {
    if (e && e.refuse) return res.status(e.status).json({ message: e.message });
    console.error("[class update]", e);
    res.status(500).json({ message: "Failed to update user class." });
  }
});

// HTTP POST endpoint to edit the list of classes.
app.post("/api/classes/edit", addUser, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!classGuard(req, res)) return;
  try {
    const b = req.body || {};
    res.json(await require("./staffroles").classesEdit(req.user, b.action, b.className));
  } catch (e) {
    if (e && e.refuse) return res.status(e.status).json({ message: e.message });
    console.error("[classes edit]", e);
    res.status(500).json({ message: "Failed to edit the class list." });
  }
});

// HTTP POST endpoint to edit the list of redemption codes.
// Owner answers 2026-10-20 (1): a code is PAT members redeem out of a vault - adding or changing one is a Pepe OWNER's. The
// handler lives in staffgrant.js (codesRoute) so the test mounts the same code.
app.post("/api/admin/redemption-codes", authenticateToken, addUser, (req, res) => require("./staffgrant").codesRoute(req, res));

// HTTP GET end to list redemption codes.
app.get("/api/admin/redemption-codes", authenticateToken, addUser, async (req, res) => {
    if (SP.can(req.user, "econ.codes_view")) {
        try {
            const codes = await getQuery("SELECT code, points, uses_remaining FROM redemption_codes WHERE uses_remaining > 0 ORDER BY created_at DESC");
            res.json(codes);
        } catch (error) {
            console.error("Error fetching redemption codes:", error);
            res.status(500).send("Failed to fetch redemption codes");
        }
    } else {
        req.flash(
        "error",
        "Access denied. You must be an admin or staff to access this page."
        );
        return res.redirect("/login");
    }
});

// HTTP DELETE endpoint for redemption code
app.delete("/api/admin/redemption-codes/:code", authenticateToken, addUser, async (req, res) => {
        if (SP.can(req.user, "econ.codes_manage")) {   // 1.99abn: Admins only (codes pay out of a vault)
        const { code } = req.params;
        try {
            await runQuery("DELETE FROM redemption_codes WHERE code = ?", [code]);
            res.send("Redemption code deleted successfully");
        } catch (error) {
            console.error("Error deleting redemption code:", error);
            res.status(500).send("Failed to delete redemption code");
        }
    } else {
        req.flash(
        "error",
        "Access denied. You must be an admin or staff to access this page."
        );
        return res.redirect("/login");
    }
});

// Get Users Who Redeemed a Code
app.get("/api/admin/redemption-codes/:code/users", authenticateToken, addUser, async (req, res) => {
    const { code } = req.params;
    if (SP.can(req.user, "econ.codes_view")) {
        try {
            const users = await getQuery(
                "SELECT u.username, u.userId FROM user_redemptions ur JOIN users u ON ur.userId = u.userId WHERE ur.code = ?",
                [code]
            );
            res.json(users);
        } catch (error) {
            console.error("Failed to fetch users for code:", error);
            res.status(500).send("Failed to fetch users");
        }
} else {
    req.flash(
    "error",
    "Access denied. You must be an admin or staff to access this page."
    );
    return res.redirect("/login");
}
});

// HTTP POST endpoint to edit the list of redemption codes.
app.post("/api/redeem-code", authenticateToken, addUser, async (req, res) => {
    // redeem.js: the used-check and the claim run inside one transaction with conditional writes (no double-spend)
    const userId = req.user && req.user.userId; // authenticateToken ran first, but don't assume
    const out = await require("./redeem").redeemCode(userId, (req.body || {}).code);
    res.status(out.status).json(out.body);
});

// Get all badges
app.get("/api/badges", async (req, res) => {
    try {
      const badges = await getQuery("SELECT * FROM badges");
      console.log(badges);
      res.json(badges);
    } catch (error) {
      console.error("Failed to fetch badges:", error);
      res.status(500).send("Failed to retrieve badges");
    }
  });

// Create a new badge ADMIN
// 1.99anw (review): signed in and a badge manager BEFORE any multipart is read - multer parsed it first, for anyone; then the form
// (text fields only, capped) behind uploadguard.guard. The refusal is the handler's own, unchanged.
function badgeManager(req, res, next) {
  if (SP.can(req.user, "badges.manage")) return next();
  req.flash("error", "Access denied. You must be an admin or staff to access this page.");
  return res.redirect("/login");
}
app.post("/api/badges/add", authenticateToken, addUser, badgeManager, UG.guard(upload.none(), UG.BADGE_FORM, "badge form"), async (req, res) => {
    const { name, description, icon, points, requirement } = req.body;
    const badgeId = uuidv4();
    if (SP.can(req.user, "badges.manage")) {
    try {
      await runQuery("INSERT INTO badges (badgeId, name, description, icon, points, requirement) VALUES (?, ?, ?, ?, ?, ?)", [badgeId, name, description, icon, points, requirement]);
      res.json({ message: "Badge created successfully." });
    } catch (error) {
      console.error("Failed to create badge:", error);
      res.status(500).send("Failed to create badge");
    }
} else {
    req.flash(
    "error",
    "Access denied. You must be an admin or staff to access this page."
    );
    return res.redirect("/login");
}
  });

  // Delete a badge ADMIN
  app.delete("/api/badges/:badgeId", authenticateToken, addUser, async (req, res) => {
    const { badgeId } = req.params;
    if (SP.can(req.user, "badges.manage")) {
    try {
      await runQuery("DELETE FROM badges WHERE badgeId = ?", [badgeId]);
      res.send("Badge deleted successfully");
    } catch (error) {
      console.error("Failed to delete badge:", error);
      res.status(500).send("Failed to delete badge");
    }
} else {
    req.flash(
    "error",
    "Access denied. You must be an admin or staff to access this page."
    );
    return res.redirect("/login");
}
  });

  // Get user badges
  app.get("/api/badges/:badgeId/users", authenticateToken, addUser, async (req, res) => {
    const { badgeId } = req.params;
    console.log(badgeId);
    try {
        const badgeUsers = await getQuery(
            "SELECT u.username, u.userId FROM user_badges ub JOIN users u ON ub.userId = u.userId WHERE ub.badgeId = ?",
            [badgeId]
        ); console.log(badgeUsers);
      res.json(badgeUsers);
    } catch (error) {
      console.error("Failed to fetch user badges:", error);
      res.status(500).send("Failed to retrieve user badges");
    }
  });

  // Endpoint to start a blackjack hand and record the wager
app.post("/api/blackjack/wager", async (req, res) => {
    const { userId, wager } = req.body || {};

    // 1.99mv: legacy Discord blackjack only - 410 unless LEGACY_DISCORD_BLACKJACK=1, then a real bot token (legacybj.js).
    // (It compared with process.env.BOT_TOKEN, which isn't set: a request without a password got in.)
    const gate = require("./legacybj").gate(req.body, isBotToken);
    if (gate) return typeof gate.body === "string" ? res.status(gate.status).send(gate.body) : res.status(gate.status).json(gate.body);
  
    // Input validation
    if (!userId || !wager || wager <= 0) {
      return res.status(400).json({ success: false, message: "Invalid inputs" });
    }
  
    try {
      // 1.99st: the site's shared transaction (dbUtils.tx) - no raw BEGIN / bare ROLLBACK on the shared connection
      const out = await require("./dbUtils").tx(async () => {
        // Check if the user has enough balance
        const users = await getQuery("SELECT points_balance, casino_banned FROM users WHERE userId = ?", [userId]);
        if (users.length === 0 || users[0].points_balance < wager) {
          return { status: 400, body: { success: false, message: "Insufficient balance" } };
        }
        if (users[0].casino_banned) {
          return { status: 403, body: { success: false, message: "You are banned from the casino." } };
        }

        // 1.63: the table is banked by the casino jackpot - refuse a wager it couldn't pay out
        // (everything still in play x2), then the wager goes INTO the jackpot.
        const potRow = await getQuery("SELECT COALESCE(SUM(amount),0) AS t FROM jackpot_rakes");
        // open hands = no payout transaction yet (payout defaults to 0, so "payout IS NULL" never counted them)
        const open = await require("./legacybj").openStakes(getQuery);
        if (((potRow[0] && potRow[0].t) || 0) < 2 * (open + Number(wager))) {
          return { status: 409, body: { success: false, message: "The casino jackpot can't cover that bet right now." } };
        }
        // Deduct the wager from the user's balance
        const transactionId = uuidv4();
        // balance + ledger row together (1.99ga), for an account that exists
        await ledger.postOrThrow(userId, -Number(wager), "blackjack wager", { transactionId, source: "blackjack" });
        await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount) VALUES (?, ?, ?, ?)",
                       [uuidv4(), "bj:" + transactionId, userId, Number(wager)]);   // 1.99gx: tagged (jackpotflows.js)

        // Create a new blackjack row
        const blackjackId = uuidv4();
        await runQuery(
          "INSERT INTO blackjack (blackjackId, userId, wager, wagerTransactionId) VALUES (?, ?, ?, ?)",
          [blackjackId, userId, wager, transactionId]
        );
        return { status: 200, body: { success: true, message: "Blackjack wager recorded", blackjackId } };
      });
      return res.status(out.status).json(out.body);
    } catch (error) {
      console.error("Failed to record blackjack wager:", error);
      return res.status(500).json({ success: false, message: "Failed to record blackjack wager" });
    }
  });

  // Endpoint to record blackjack results and payout
app.post("/api/blackjack/result", async (req, res) => {
    const { blackjackId, userId, payout, result, pvalue, spvalue, dvalue } = req.body || {};

    // 1.99mv: legacy Discord blackjack only - 410 unless LEGACY_DISCORD_BLACKJACK=1, then a real bot token (legacybj.js).
    // (It compared with process.env.BOT_TOKEN, which isn't set: anyone could post any payout to any account.)
    const gate = require("./legacybj").gate(req.body, isBotToken);
    if (gate) return typeof gate.body === "string" ? res.status(gate.status).send(gate.body) : res.status(gate.status).json(gate.body);
  
    // Input validation
    if (!blackjackId || !userId || payout == null || !result || pvalue == null || dvalue == null) {
      return res.status(400).json({ success: false, message: "Invalid inputs" });
    }
  
    try {
      // 1.99st: the site's shared transaction (dbUtils.tx) - no raw BEGIN / bare ROLLBACK on the shared connection
      const refused = await require("./dbUtils").tx(async () => {
        // 1.99mv: only an OPEN hand of this user, once, with a payout the game can produce (legacybj.checkResult)
        const hand = (await getQuery("SELECT userId, wager, payoutTransactionId FROM blackjack WHERE blackjackId = ?", [blackjackId]))[0];
        const why = require("./legacybj").checkResult(hand, userId, payout);
        if (why) return why;

        // Log the payout transaction
        const transactionId = uuidv4();
        // Add the payout to the user's balance - paid OUT of the casino jackpot (1.63); logged only
        // when the account exists (1.99ga - else the throw rolls the whole result back)
        await ledger.postOrThrow(userId, Number(payout), "blackjack payout", { transactionId, source: "blackjack" });
        if (Number(payout) > 0) {
          // 1.99jw: House flash liquidity - a payout that takes the House below its hard floor books the gap as a
          // flash:house:blackjack claim (the Fed lends it to the House) while Pepe allows it; otherwise as before
          await funding.houseFlashCover("blackjack", Number(payout), userId, "blackjack payout", "bj:" + transactionId);
          await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount) VALUES (?, ?, ?, ?)",
                         [uuidv4(), "bj:" + transactionId, userId, -Number(payout)]);   // 1.99gx: tagged (jackpotflows.js)
        }

        // Update the blackjack row with the payout and result
        const settled = await runQuery(
          "UPDATE blackjack SET payout = ?, result = ?, payoutTransactionId = ?, pvalue = ?, spvalue = ?, dvalue = ? WHERE blackjackId = ? AND payoutTransactionId IS NULL",
          [payout, result, transactionId, pvalue, spvalue, dvalue, blackjackId]
        );
        if (!settled || settled.changes !== 1) throw new Error("blackjack hand already settled");   // rolls the payout back
        return null;
      });
      if (refused) {
        console.warn(`[blackjack] result refused (${refused}) for hand ${String(blackjackId).slice(0, 40)}`);
        return res.status(refused === "no_hand" ? 404 : 409).json({ success: false, message: "Invalid hand", error: refused });
      }
      xp = Math.abs(payout) * 0.005;
      const levelUpInfo = await updateLevel(userId, xp);
      return res.json({ success: true, message: "Blackjack result recorded", payout, levelUpInfo });
    } catch (error) {
      console.error("Failed to record blackjack result:", error);
      return res.status(500).json({ success: false, message: "Failed to record blackjack result" });
    }
  });

// Create an endpoint for awarding badges
app.post("/api/award-badge", async (req, res) => {
    const { userId, badgeId, password } = req.body;
  
    // Check for authentication
    if (!isBotToken(password)) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }
  
    // Validate the required fields
    if (!userId || !badgeId) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }
  
    try {
      // Call the awardBadge function to award the badge
      const result = await awardBadge(userId, badgeId);
  
      // 1.99gb: awardBadge no longer throws for a badge the user has (the bots read success == false)
      if (result && result.already) return res.status(400).json({ success: false, message: "Badge already awarded" });
      return res.json(result);
    } catch (error) {
      if (error.message === 'Badge not found') {
        return res.status(404).json({ success: false, message: "Badge not found" });
      } else if (error.message === 'Badge already awarded') {
        return res.status(400).json({ success: false, message: "Badge already awarded" });
      } else {
        console.error("Failed to award badge:", error);
        return res.status(500).json({ success: false, message: "Failed to award badge" });
      }
    }
  });
  
// HTTP POST endpoint to trigger wheel spin
app.post("/api/u/:username/wheel/spin", authenticateToken, async (req, res) => {
  const username = req.body.username;
  const pageId = req.body.pageId;

  if (req.username !== username) {
    return res.status(403).send("Access denied");
  }

  try {
    checkAndResolveStalledSpins();
    checkAndResolvePendingSpins();
    const user = await getQuery(
      `SELECT userId, points_balance, level, extra_daily_spins, casino_banned FROM users WHERE username = ?;`,
      [username]
    );

    if (!user.length || user[0].points_balance < 5000) {
      return res.status(400).send("Insufficient points or user not found");
    }
    if (user[0].casino_banned) {
      return res.status(403).send("You are banned from the casino.");
    }

    // Daily gold-spin cap (goldwheel.js): 100 + 25 per level, plus any purchased "+100 Daily Gold Spins" boosts.
    const dailyLimit = goldDailyLimit(user[0].level, user[0].extra_daily_spins);
    const spunToday = await getQuery(
      `SELECT COUNT(*) AS c FROM wheel_spins WHERE userId = ? AND type = 'gold' AND result != 'FAILED' AND date(timestamp) = date('now');`,
      [user[0].userId]
    );
    if (spunToday[0].c >= dailyLimit) {
      return res.status(429).send(
        `Daily gold-spin limit reached (${dailyLimit}/day). Come back tomorrow, level up for more, or buy +100 Daily Gold Spins in the shop.`
      );
    }

    const pendingSpin = await getQuery(
      `SELECT * FROM wheel_spins WHERE result = 'PENDING' AND type = 'gold' AND userId = ? ORDER BY rowid DESC LIMIT 1;`,
      [user[0].userId]
    );

    if (pendingSpin.length) {
      return res.status(400).send("Spin in progress.");
    }

    const stalledSpin = await getQuery(
      `SELECT * FROM wheel_spins WHERE result = 'INTENT' AND type = 'gold' AND userId = ? ORDER BY rowid DESC LIMIT 1;`,
      [user[0].userId]
    );

    if (stalledSpin.length) {
      return res.status(400).send("Stalled spin.");
    }

    // Prepare a potential transaction but do not commit
    const spinId = uuidv4();
    const transactionId = uuidv4();

    // Log the intent to spin, pending client acknowledgment
    await runQuery(
      `INSERT INTO wheel_spins (spinId, userId, type, result, transactionId) VALUES (?, ?, ?, ?, ?);`,
      [spinId, user[0].userId, "gold", "INTENT", transactionId]
    );

    // Send the spin command to the client
    // 1.99acf: to the page id as before and to "<userId>:<pageId>" - the name a page registers under while /events is enforced
    // (eventsauth.js); only one of the two has listeners
    const goldMsg = {
      message: `Request: ${username}`,
      spinId: spinId, // Include the spin ID for tracking
      timestamp: new Date(),
    };
    sendEvent("spin", pageId, goldMsg);
    sendEvent("spin", `${user[0].userId}:${pageId}`, goldMsg);

    res.json({ spinId });
  } catch (error) {
    console.error("Failed to prepare spin:", error);
    res.status(500).send("Failed to process spin");
  }
});

// Endpoint to finalize the spin after client acknowledgment
app.post("/api/u/acknowledge-spin", authenticateToken, async (req, res) => {
  const { spinId } = req.body;
  const transactionId = uuidv4();
  const jackpotId = uuidv4();

  try {
    const spinDetails = await getQuery(
      `SELECT userId FROM wheel_spins WHERE spinId = ? AND result = 'INTENT'`,
      [spinId]
    );

    if (!spinDetails.length) {
      return res.status(404).send("Spin not found or already processed");
    }

    // Gold wheel scales prizes by the spinner's level (matches the wheel's displayed values).
    const lvlRow = await getQuery("SELECT level FROM users WHERE userId = ?", [spinDetails[0].userId]);
    const spinnerLevel = (lvlRow[0] && lvlRow[0].level) || 0;
    const outcome = await computeSpinResult(goldWheelMultiplier(spinnerLevel));

    // 1.99sr: the shared serialized transaction (mainstage tx: one at a time, BEGIN retried while another module's is
    // open). A raw BEGIN here raced the public wheel's: one handler's failed BEGIN + ROLLBACK undid the other's ledger
    // row mid-flight and its balance update then committed alone (prod 2026-10-12: a 5,000 debit with no row). The
    // spin is claimed (INTENT -> PENDING) inside the transaction, so a double acknowledge can't charge twice.
    const claimed = await require("./mainstage")._tx(async () => {
      const up = await runQuery(
        `UPDATE wheel_spins SET result = 'PENDING', type = 'gold', segment_index = ?, payout = ?, jackpot_pct = ? WHERE spinId = ? AND result = 'INTENT'`,
        [outcome.segmentIndex, outcome.payout, outcome.jackpotPct, spinId]
      );
      if (!up || up.changes !== 1) return false;
      await ledger.postOrThrow(spinDetails[0].userId, -5000, "Wager: Gold Spin", { transactionId, source: "gold spin" });
      await runQuery(
        `INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount) VALUES (?, ?, ?, ?);`,
        [jackpotId, spinId, spinDetails[0].userId, 5000]
      );
      return true;
    });
    if (!claimed) return res.status(404).send("Spin not found or already processed");

    res.json({
      success: true,
      message: "Spin confirmed and points deducted",
      targetIndex: outcome.segmentIndex,
      display: spinDisplay({ segment_index: outcome.segmentIndex, payout: outcome.payout, jackpot_pct: outcome.jackpotPct }),
    });
  } catch (error) {
    // 1.99sr: no bare ROLLBACK - tx() rolled back its own transaction; a bare one could undo ANOTHER request's
    console.error("Failed to finalize spin:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to finalize spin" });
  }
});

// Public-wheel spin cooldown — mirrors the Camfrog bot's !spin cooldown (in-memory, 60s per user,
// started only on a SUCCESSFUL spin so a rejected attempt doesn't lock anyone out). Kept separate
// from the bot (which uses /api/g/wheel/chatspin with its own in-memory cooldown), so the two never
// interfere. In-memory like the bot's — it simply resets if the server restarts.
const publicSpinCooldowns = new Map(); // userId -> last successful spin timestamp (ms)
const PUBLIC_SPIN_COOLDOWN_MS = 60 * 1000;

// HTTP POST endpoint to trigger a public wheel spin
app.post("/api/g/wheel/spin", authenticateToken, async (req, res) => {
  const username = req.body.username;
  const pageId = req.body.pageId;

  if (req.username !== username) {
    return res.status(403).send("Access denied");
  }

  try {
    checkAndResolveStalledPublicSpins();
    checkAndResolvePendingPublicSpins();
    const user = await getQuery(
      `SELECT userId, points_balance, casino_banned FROM users WHERE username = ?;`,
      [username]
    );

    if (!user.length || user[0].points_balance < 5000) {
      return res.status(400).send("Insufficient points or user not found");
    }
    if (user[0].casino_banned) {
      return res.status(403).send("You are banned from the casino.");
    }

    // Per-user cooldown (only started on a successful spin below).
    const lastSpin = publicSpinCooldowns.get(user[0].userId) || 0;
    const remainingMs = PUBLIC_SPIN_COOLDOWN_MS - (Date.now() - lastSpin);
    if (remainingMs > 0) {
      return res.status(429).send(`Slow down! You can spin again in ${Math.ceil(remainingMs / 1000)}s.`);
    }

    const pendingSpin = await getQuery(
      `SELECT * FROM wheel_spins WHERE result = 'PENDING' AND type = 'public' AND userId = ? ORDER BY rowid DESC LIMIT 1;`,
      [user[0].userId]
    );

    if (pendingSpin.length) {
      return res.status(400).send("Spin in progress.");
    }

    const stalledSpin = await getQuery(
      `SELECT * FROM wheel_spins WHERE result = 'INTENT' AND type = 'public' AND userId = ? ORDER BY rowid DESC LIMIT 1;`,
      [user[0].userId]
    );

    if (stalledSpin.length) {
      return res.status(400).send("Stalled spin.");
    }

    // Prepare a potential transaction but do not commit
    const spinId = uuidv4();
    const transactionId = uuidv4();

    // Log the intent to spin, pending client acknowledgment
    await runQuery(
      `INSERT INTO wheel_spins (spinId, userId, type, result, transactionId) VALUES (?, ?, ?, ?, ?);`,
      [spinId, user[0].userId, "public", "INTENT", transactionId]
    );

    // Send the spin command to the client
    sendEvent("spin", "public", {
      message: `Request: ${username}`,
      spinId: spinId, // Include the spin ID for tracking
      timestamp: new Date(),
    });

    // Spin accepted — NOW start this user's cooldown (same as the bot: only on success).
    publicSpinCooldowns.set(user[0].userId, Date.now());

    res.json({ spinId });
  } catch (error) {
    console.error("Failed to prepare spin:", error);
    res.status(500).send("Failed to process spin");
  }
});

// HTTP POST endpoint to trigger a chatbot spin
app.post("/api/g/wheel/chatspin", async (req, res) => {
    const username = req.body.username;
    const password = req.body.password;
    const pageId = req.body.pageId;
    if (!isBotToken(password)) {
        return res.status(403).send("Access denied");
    }
    
    try {
      checkAndResolveStalledPublicSpins();
      checkAndResolvePendingPublicSpins();
      const user = await getQuery(
        `SELECT userId, points_balance, casino_banned FROM users WHERE username = ?;`,
        [username]
      );

      if (!user.length || user[0].points_balance < 5000) {
        return res.status(400).send("Insufficient points.");
      }
      if (user[0].casino_banned) {
        return res.status(403).send("You are banned from the casino.");
      }
      if (await siteBan.lockOf(user[0].userId)) return res.status(403).send(siteBan.botText());   // 1.99aoi: a site-banned account (siteban.js)

      const pendingSpin = await getQuery(
        `SELECT * FROM wheel_spins WHERE result = 'PENDING' AND type = 'public' ORDER BY rowid DESC LIMIT 1;`
      );
  
      if (pendingSpin.length) {
        return res.status(400).send("Spin in progress.");
      }
  
      const stalledSpin = await getQuery(
        `SELECT * FROM wheel_spins WHERE result = 'INTENT' AND type = 'public' AND userId = ? ORDER BY rowid DESC LIMIT 1;`,
        [user[0].userId]
      );
  
      if (stalledSpin.length) {
        return res.status(400).send("Stalled spin.");
      }
  
      // Prepare a potential transaction but do not commit
      const spinId = uuidv4();
      const transactionId = uuidv4();
  
      // Log the intent to spin, pending client acknowledgment
      await runQuery(
        `INSERT INTO wheel_spins (spinId, userId, type, result, transactionId) VALUES (?, ?, ?, ?, ?);`,
        [spinId, user[0].userId, "public", "INTENT", transactionId]
      );
  
      // Send the spin command to the client
      sendEvent("spin", "public", {
        message: `Request: ${username}`,
        spinId: spinId, // Include the spin ID for tracking
        timestamp: new Date(),
      });
  
      // 1.99yz: chat_private = how Pepe answers a chat !spin (spincfg.js, /admin/games#chatspin; default private)
      res.json({ spinId, chat_private: await require("./spincfg").chatPrivate() });
    } catch (error) {
      console.error("Failed to prepare spin:", error);
      res.status(500).send("Failed to process spin");
    }
  });

  // On your backend, run once at server startup
setInterval(() => {
    // 'clients' is your object storing active SSE connections
    Object.values(clients).forEach(identifierMap => {
        Object.values(identifierMap).forEach(clientArray => {
            clientArray.forEach(client => {
                try {
                    // An SSE comment starts with a colon and is ignored by the onmessage handler
                    client.write(': keep-alive\n\n');
                } catch (e) { /* handle error if client is disconnected */ }
            });
        });
    });
}, 30000); // 30 seconds

// Endpoint to finalize the spin after client acknowledgment
app.post("/api/g/acknowledge-spin", async (req, res) => {
  const { spinId } = req.body;
  const transactionId = uuidv4();
  const jackpotId = uuidv4();

  try {
    const spinDetails = await getQuery(
      `SELECT userId FROM wheel_spins WHERE spinId = ? AND result = 'INTENT'`,
      [spinId]
    );
    if (!spinDetails.length) {
      return res.status(404).send("Spin not found or already processed");
    }
    const spinUser = await getQuery(
      "SELECT username FROM users WHERE userId = ?",
      [spinDetails[0].userId]
    );
    const username = spinUser[0].username;

    // Public/OBS wheel prizes are fixed (PUBLIC_WHEEL_MULTIPLIER), same as publicwheel.js.
    const outcome = await computeSpinResult(PUBLIC_WHEEL_MULTIPLIER);

    // 1.99sr: the shared serialized transaction, the spin claimed inside it - see /api/u/acknowledge-spin
    const claimed = await require("./mainstage")._tx(async () => {
      const up = await runQuery(
        `UPDATE wheel_spins SET result = 'PENDING', type = 'public', segment_index = ?, payout = ?, jackpot_pct = ? WHERE spinId = ? AND result = 'INTENT'`,
        [outcome.segmentIndex, outcome.payout, outcome.jackpotPct, spinId]
      );
      if (!up || up.changes !== 1) return false;
      await ledger.postOrThrow(spinDetails[0].userId, -5000, "Wager: Public Spin", { transactionId, source: "public spin" });
      await runQuery(
        `INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount) VALUES (?, ?, ?, ?);`,
        [jackpotId, spinId, spinDetails[0].userId, 5000]
      );
      return true;
    });
    if (!claimed) return res.status(404).send("Spin not found or already processed");
    // 1.99acf: the public surfaces never name an incognito spinner ({anon: true}; the OBS wheel says "someone"), and while
    // /events is enforced this open endpoint's answer carries no username at all (spinner.display names a visible spinner)
    const look = await eventsAuth.watchLook(spinDetails[0].userId, await spinnerLook(spinDetails[0].userId));
    const ackMessage = look.anon ? `public spinid ${spinId} from someone`
      : eventsAuth.enforcing() ? `public spinid ${spinId}` : `public spinid ${spinId} from ${username}`;
    const spinData = {
      message: `public spinid ${spinId} from ${username}`,
      spinId: spinId, // Include the spin ID for tracking
      timestamp: new Date(),
    };
      const timeoutId = setTimeout(() => {
        sendEvent("spin", spinId, spinData);
    }, 500);

    // homepage stage (not the OBS channel); 1.99acf: "someone" for an incognito spinner (look above)
    sendEvent("spin", "watch", Object.assign({ type: "spinning", spinId }, look));
    res.json({
      success: true,
      message: ackMessage,
      spinner: look,
      targetIndex: outcome.segmentIndex,
      display: spinDisplay({ segment_index: outcome.segmentIndex, payout: outcome.payout, jackpot_pct: outcome.jackpotPct }),
    });
  } catch (error) {
    // 1.99sr: no bare ROLLBACK - tx() rolled back its own transaction; a bare one could undo ANOTHER request's
    console.error("Failed to finalize spin:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to finalize spin" });
  }
});

// Prune pending/unresolved spins.
const checkAndResolvePendingSpins = () => {
  const now = new Date();
  const oneMinuteAgo = new Date(now.getTime() - 30000); // 30000 milliseconds = 30 seconds
  let sqliteTimestamp = oneMinuteAgo
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  console.log("Current time:", now);
  console.log("One minute ago:", oneMinuteAgo);

  db.all(
    `SELECT spinId, userId, timestamp FROM wheel_spins WHERE result = 'PENDING' AND type = 'gold' AND timestamp < ?`,
    [sqliteTimestamp],
    (err, spins) => {
      if (err) {
        console.error("Error fetching pending spins:", err);
        return;
      }

      if (spins.length === 0) {
        console.log("No pending spins older than one minute.");
        return;
      }

      console.log(`Found ${spins.length} pending spins to process.`);
      spins.forEach((spin) => {
        // Timeout auto-settle: the outcome was decided server-side at spin time, so credit
        // it even though the wheel page never pinged back (e.g. OBS was closed). Idempotent.
        settleSpin(spin.spinId).catch((e) =>
          console.error("Auto-settle failed for " + spin.spinId + ":", e && e.message)
        );
      });
    }
  );
};

// Prune pending/unresolved spins.
const checkAndResolveStalledSpins = () => {
  const now = new Date();
  const oneMinuteAgo = new Date(now.getTime() - 2000); // 2000 milliseconds = 2 seconds
  let sqliteTimestamp = oneMinuteAgo
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  console.log("Current time:", now);
  console.log("One minute ago:", oneMinuteAgo);

  db.all(
    `SELECT spinId, userId, timestamp FROM wheel_spins WHERE result = 'INTENT' AND type = 'gold' AND timestamp < ?`,
    [sqliteTimestamp],
    (err, spins) => {
      if (err) {
        console.error("Error fetching stalled spins:", err);
        return;
      }

      if (spins.length === 0) {
        console.log("No stalled spins older than 2 seconds.");
        return;
      }

      console.log(`Found ${spins.length} stalled spins to process.`);
      spins.forEach((spin) => {
        console.log(
          `Processing spin: ${spin.spinId}, Timestamp: ${spin.timestamp}`
        );
        // Update spin status to FAILED
        db.run(
          `UPDATE wheel_spins SET result = 'FAILED' WHERE spinId = ?`,
          [spin.spinId],
          (err) => {
            if (err) {
              console.error(
                "Error updating spin status for spin ID " + spin.spinId + ":",
                err
              );
              return;
            }
          }
        );
      });
    }
  );
};

// Prune pending/unresolved spins.
const checkAndResolvePendingPublicSpins = () => {
  const now = new Date();
  const oneMinuteAgo = new Date(now.getTime() - 30000); // 30000 milliseconds = 30 seconds
  let sqliteTimestamp = oneMinuteAgo
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  console.log("Current time:", now);
  console.log("One minute ago:", oneMinuteAgo);

  db.all(
    `SELECT spinId, userId, timestamp FROM wheel_spins WHERE result = 'PENDING' AND type = 'public' AND timestamp < ?`,
    [sqliteTimestamp],
    (err, spins) => {
      if (err) {
        console.error("Error fetching pending spins:", err);
        return;
      }

      if (spins.length === 0) {
        console.log("No pending spins older than one minute.");
        return;
      }

      console.log(`Found ${spins.length} pending spins to process.`);
      spins.forEach((spin) => {
        // Timeout auto-settle: the outcome was decided server-side at spin time, so credit
        // it even though the wheel page never pinged back (e.g. OBS was closed). Idempotent.
        settleSpin(spin.spinId).catch((e) =>
          console.error("Auto-settle failed for " + spin.spinId + ":", e && e.message)
        );
      });
    }
  );
};

// Prune pending/unresolved spins.
const checkAndResolveStalledPublicSpins = () => {
  const now = new Date();
  const oneMinuteAgo = new Date(now.getTime() - 2000); // 2000 milliseconds = 2 seconds
  let sqliteTimestamp = oneMinuteAgo
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  console.log("Current time:", now);
  console.log("One minute ago:", oneMinuteAgo);

  db.all(
    `SELECT spinId, userId, timestamp FROM wheel_spins WHERE result = 'INTENT' AND type = 'public' AND timestamp < ?`,
    [sqliteTimestamp],
    (err, spins) => {
      if (err) {
        console.error("Error fetching stalled spins:", err);
        return;
      }

      if (spins.length === 0) {
        console.log("No stalled spins older than 2 seconds.");
        return;
      }

      console.log(`Found ${spins.length} stalled spins to process.`);
      spins.forEach((spin) => {
        console.log(
          `Processing spin: ${spin.spinId}, Timestamp: ${spin.timestamp}`
        );
        // Update spin status to FAILED
        db.run(
          `UPDATE wheel_spins SET result = 'FAILED' WHERE spinId = ?`,
          [spin.spinId],
          (err) => {
            if (err) {
              console.error(
                "Error updating spin status for spin ID " + spin.spinId + ":",
                err
              );
              return;
            }
          }
        );
      });
    }
  );
};

// 1.99st: refundUser() removed - dead code (never called) that ran a raw BEGIN/ROLLBACK on index.js's connection.

// Set interval to run this cleanup function every minute
// setInterval(checkAndResolvePendingSpins, 5000);

// HTTP POST endpoint to record the result of a public wheel spin.
// ── Jackpot config ──
// The wheel is house-banked: every spin's 5,000 PAT goes into the casino jackpot and every prize
// (regular slices included) is paid out of it. The jackpot slice is a thin glowing sliver
// (~1 in 3,000 spins) and EVERY landing pays - there's no hidden second gate. What it pays is a
// rolled % of the WHEEL JACKPOT, which is the casino pot capped at WHEEL_JACKPOT_CAP; anything above
// the cap stays in the pot as the casino's bank (blackjack, the lottery, heists).
// Monte Carlo (Oct 2026, real spin mix): regular slices 90% + jackpot ~4.6% => ~95% total payback,
// pot grows ~1.5M / 2 weeks from the wheel alone; a hit is ~400k typical, 1 in 10 >= ~1.9M.
const WHEEL_JACKPOT_CAP = 5000000;
// Floor: if a win ever leaves the pot below this, it's topped back up from the Reserve (funding.wheelReseed) so the
// wheel always shows a live jackpot. With the cap, a win can only empty the pot when it's under 5M. Economy v2
// (1.99gq, Pepe's layers on): the House backstops the wheel and there is no Reserve top-up.
const JACKPOT_MINIMUM = 100000;

// Landing the jackpot slice rolls what PERCENT of the wheel jackpot you win. Skewed low so most hits are modest and the full 100% (GRAND) is
// rare-but-possible, and the payout scales with (and is drawn from) the pot so the wheel
// self-regulates. [weight, minPct, maxPct]; weights sum to 1. Average ≈ 14% of the pot;
// GRAND ≈ 1 in 200 slice hits (~1 in 93k spins at current odds). Tune freely.
const JACKPOT_TIERS = [
  { w: 0.45,  min: 0.02, max: 0.06 },
  { w: 0.28,  min: 0.06, max: 0.14 },
  { w: 0.15,  min: 0.14, max: 0.28 },
  { w: 0.08,  min: 0.28, max: 0.50 },
  { w: 0.025, min: 0.50, max: 0.75 },
  { w: 0.010, min: 0.75, max: 0.99 },
  { w: 0.005, min: 1.00, max: 1.00 }, // GRAND — the whole pot
];
function rollJackpotPercent() {
  let r = Math.random();
  for (const t of JACKPOT_TIERS) {
    if (r < t.w) return t.min + Math.random() * (t.max - t.min);
    r -= t.w;
  }
  return JACKPOT_TIERS[0].min; // float-rounding fallback
}

// ─── Server-authoritative wheel ──────────────────────────────────────────────
// The wheel layout is the single source of truth here — the server weighted-picks
// the winning slice and computes the payout at spin time. The client only renders
// this config and animates to land on the chosen slice; it never decides or reports
// the prize. Keep this in sync with public/publicwheel.js + public/script.js visuals
// (served via GET /api/wheel/config so they can't drift).
const PUBLIC_WHEEL_MULTIPLIER = 1.10; // the public/OBS wheel's fixed bonus (~97.5% total payback - the max any spinner gets)
// The gold wheel's prizes grow 1% every TWO spinner levels, capped at level 20 (x1.09). Rule: no
// spinner gets back more than ~97.5% including the jackpot slice. With these slices: level 1 ~89%,
// level 20+ ~96.6%, the public wheel ~97.5%, and the real spin mix averages ~95%.
const GOLD_WHEEL_MAX_LEVEL = 20;
function goldWheelMultiplier(level) {
  const lv = Math.max(1, Math.min(GOLD_WHEEL_MAX_LEVEL, Math.floor(Number(level) || 1)));
  return 1 + Math.floor((lv - 1) / 2) * 0.01;
}
const WHEEL_SEGMENTS = [
  { color: '#FF6347', base: 2700,  size: 1 },
  { color: '#FFD700', base: 5350,  size: 1 },
  { color: '#ADFF2F', base: 3650,  size: 1 },
  { color: '#00FA9A', base: 7750,  size: 0.9 },
  { color: '#1E90FF', base: 700,   size: 1 },
  { color: '#EE82EE', base: 0,     size: 1 },
  { color: '#FF69B4', base: 22500, size: 0.5 },
  { color: '#20B2AA', base: 920,   size: 1 },
  { color: '#FFA500', base: 5950,  size: 1 },
  { color: '#B22222', base: 4550,  size: 1 },
  { color: '#8A2BE2', base: 4100,  size: 1 },
  { color: '#5F9EA0', base: 1400,  size: 1 },
  { color: '#EE82EE', base: 0,     size: 1 },
  { color: '#FFD700', base: 46000, size: 0.1 },
  { color: '#DB7093', base: 2250,  size: 1 },
  { color: '#3CB371', base: 430,   size: 1 },
  { color: '#4682B4', base: 1850,  size: 1 },
  { color: '#FF1493', base: 11500, size: 0.8 },
  { color: '#00CED1', base: 0,     size: 1 },
  { color: '#FFD700', base: 6900,  size: 1 },
  { color: '#3CB371', base: 4950,  size: 1 },
  { color: '#4682B4', base: 3250,  size: 1 },
  { color: '#FF1493', base: 8200,  size: 1 },
  { color: '#8A2BE2', base: 9200,  size: 1 },
  { color: '#00CED1', base: 0,     size: 1 },
  { color: '#FFD700', jackpot: true, label: '🏆 JACKPOT 🏆', size: 0.00777 },  // 23.3 / 0.00777 => 1 in 3,000
];
function segValue(seg, multiplier) { return seg.jackpot ? 0 : Math.round(seg.base * multiplier); }

// Weighted pick over slice `size`.
function pickSegment() {
  const total = WHEEL_SEGMENTS.reduce((a, s) => a + s.size, 0);
  let r = Math.random() * total;
  for (let i = 0; i < WHEEL_SEGMENTS.length; i++) {
    r -= WHEEL_SEGMENTS[i].size;
    if (r < 0) return i;
  }
  return WHEEL_SEGMENTS.length - 1;
}

function getJackpotPot() {
  return getQuery("SELECT COALESCE(SUM(amount),0) AS total FROM jackpot_rakes").then((r) => (r[0] ? r[0].total : 0) || 0);
}

// Compute the result for a spin: which slice + payout. `multiplier` scales the fixed prizes —
// the gold wheel uses the spinner's level, the public/OBS wheel is fixed at x1.10. The
// jackpot slice rolls a % of the wheel jackpot (the pot, capped) and ignores the multiplier.
async function computeSpinResult(multiplier) {
  const idx = pickSegment();
  const seg = WHEEL_SEGMENTS[idx];
  if (seg.jackpot) {
    const pot = Math.min(Math.max(0, await getJackpotPot()), WHEEL_JACKPOT_CAP);
    const pct = rollJackpotPercent();
    return { segmentIndex: idx, payout: Math.max(0, Math.round(pot * pct)), jackpotPct: Math.round(pct * 100) };
  }
  return { segmentIndex: idx, payout: segValue(seg, multiplier), jackpotPct: null };
}

function spinDisplay(spin) {
  const seg = WHEEL_SEGMENTS[spin.segment_index];
  const isJackpot = !!(seg && seg.jackpot);
  const grand = isJackpot && (spin.jackpot_pct >= 100);
  return { result: spin.payout || 0, jackpot: isJackpot, jackpotPct: spin.jackpot_pct || 0, grand };
}

// The ONLY crediting path for the wheel. Idempotent: the atomic PENDING->SETTLED claim
// guarantees a spin can only ever be credited once, no matter how many times it's called
// (client "landed" ping, the timeout sweep, a retry, or a forged request).
async function settleSpin(spinId) {
  const rows = await getQuery(
    "SELECT spinId, userId, type, result, segment_index, payout, jackpot_pct FROM wheel_spins WHERE spinId = ?",
    [spinId]
  );
  if (!rows.length) return { ok: false, status: 404, error: 'not_found' };
  let spin = rows[0];
  if (spin.result === 'SETTLED') return { ok: true, already: true, ...spinDisplay(spin) };
  if (spin.result !== 'PENDING') return { ok: false, status: 409, error: 'not_pending' };
  // 1.99ga: the spinner's account as it is NOW - a spin started before a merge pays the account it
  // was merged into; one whose account is gone stays PENDING (nothing taken, nothing logged)
  const owner = await ledger.resolveUserId(spin.userId);
  if (!owner) {
    console.warn(`[wheel] spin ${spinId}: account ${spin.userId} is gone - not settled (${ledger.E_TARGET_NOT_FOUND})`);
    return { ok: false, status: 404, error: 'no_user', code: ledger.E_TARGET_NOT_FOUND };
  }
  if (owner !== spin.userId) {
    await runQuery("UPDATE wheel_spins SET userId = ? WHERE spinId = ?", [owner, spinId]);
    spin = { ...spin, userId: owner };
  }

  const claim = await runQuery("UPDATE wheel_spins SET result = 'SETTLED' WHERE spinId = ? AND result = 'PENDING'", [spinId]);
  if (!claim || claim.changes === 0) {
    const again = await getQuery("SELECT * FROM wheel_spins WHERE spinId = ?", [spinId]);
    return { ok: true, already: true, ...(again.length ? spinDisplay(again[0]) : {}) };
  }

  const seg = WHEEL_SEGMENTS[spin.segment_index];
  const isJackpot = !!(seg && seg.jackpot);
  const grand = isJackpot && (spin.jackpot_pct >= 100);
  let payout = spin.payout || 0;
  if (!isJackpot && payout > 0) {
    // Regular prizes are paid out of the casino jackpot (the house bank). Whatever the pot can't
    // cover comes from the "wheel_shortfall" vault - v1 the Reserve, economy v2 (1.99gq) the House itself
    // (funding.wheelDraw) - or isn't paid; never minted.
    const d = await funding.wheelDraw(payout, spinId, spin.userId);
    if (d.paid !== payout) {
      payout = d.paid;
      await runQuery("UPDATE wheel_spins SET payout = ? WHERE spinId = ?", [payout, spinId]);
    }
  }
  const txnType = isJackpot
    ? (grand ? "Jackpot Win" : "Jackpot Win (partial)")
    : (spin.type === 'gold' ? "Reward: Gold Spin" : "Reward: Public Spin");
  const credited = await ledger.post(spin.userId, payout, txnType, { resolveMerged: true, source: "wheel settle" });
  if (!credited.ok) console.error(`[wheel] spin ${spinId}: payout ${payout} not credited (${credited.code})`);
  if (isJackpot && payout > 0) {
    await runQuery("INSERT INTO jackpot_rakes (jackpotId, spinId, userId, amount) VALUES (?, ?, ?, ?)", [uuidv4(), spinId, spin.userId, -payout]);
    // back up to the floor: v1 from the Reserve (a claim Pepe settles); v2 (1.99gq, House-backed) not at all -
    // the pot IS the House, so there is nothing else to refill it from
    await funding.wheelReseed(spinId, spin.userId, JACKPOT_MINIMUM);
  }

  const xp = payout * 0.005;
  const levelUpInfo = await updateLevel(spin.userId, xp);
  achievements.checkWeb(spin.userId);              // spins / wheel winnings / jackpot achievements
  require("./streaks").note(spin.userId, "spin");   // 1.99xi: 🔥 a settled spin keeps the daily streak
  const out = { result: payout, jackpot: isJackpot, jackpotPct: spin.jackpot_pct || 0, grand, xp, levelUp: levelUpInfo };
  // 1.99: a settled spin can drop a cosmetic - very rarely (the wheel runs ~850 times a day), the
  // jackpot slice more often (rare or better). Rates and the shared daily cap come from Pepe's table.
  // Once per spin: only the call that won the PENDING->SETTLED claim above gets here.
  const drop = isJackpot
    ? await cosmetics.rollDrop(spin.userId, "wheel_jackpot", spinId, { minRarity: "rare" })
    : await cosmetics.rollDrop(spin.userId, "wheel", spinId, { organic: true });
  if (drop) out.cosmetic = drop;
  sendEvent("results", spinId, out);
  if (spin.type === "public") {
    sendEvent("spin", "watch", Object.assign({ type: "result", spinId, result: payout, jackpot: isJackpot, grand },
                                             await eventsAuth.watchLook(spin.userId, await spinnerLook(spin.userId))));   // 1.99acf
  }
  return { ok: true, ...out };
}

// Client renders the wheel from this so its visuals match the authoritative weights.
app.get("/api/wheel/config", (req, res) => {
  // Optional ?level=N returns the gold wheel's level-scaled labels; otherwise the fixed public wheel.
  const level = parseInt(req.query.level);
  const multiplier = Number.isFinite(level) ? goldWheelMultiplier(level) : PUBLIC_WHEEL_MULTIPLIER;
  res.json({
    multiplier,
    segments: WHEEL_SEGMENTS.map((s) => ({
      color: s.color,
      size: s.size,
      jackpot: !!s.jackpot,
      label: s.jackpot ? s.label : String(Math.round(s.base * multiplier)),
    })),
    jackpotCap: WHEEL_JACKPOT_CAP,
  });
});

// Called by the wheel page when the animation LANDS. Carries only spinId — the payout
// was decided server-side at spin time, so nothing here is client-controlled.
app.post("/api/wheel/settle", async (req, res) => {
  const spinId = req.body && req.body.spinId;
  if (!spinId) return res.status(400).json({ error: 'missing spinId' });
  try {
    const r = await settleSpin(spinId);
    if (!r.ok) return res.status(r.status || 500).json(r);
    res.json(r);
  } catch (e) {
    console.error("settle error:", e);
    res.status(500).json({ error: 'settle failed' });
  }
});

// Back-compat shim: the client no longer decides the prize. Any posted `result` is
// ignored; we settle from the server-computed payout (so a stale wheel page still works).
app.post("/api/g/wheel/spin/result", async (req, res) => {
  const spinId = req.body && req.body.spinId;
  if (!spinId) return res.status(400).json({ error: 'missing spinId' });
  try {
    const r = await settleSpin(spinId);
    if (!r.ok) return res.status(r.status || 500).json(r);
    res.json(r);
  } catch (e) {
    console.error("spin/result settle error:", e);
    res.status(500).json({ error: 'settle failed' });
  }
});

// Back-compat shim (gold): ignores any posted `result`, settles server-side.
app.post(
  "/api/u/:username/wheel/spin/result",
  authenticateToken,
  async (req, res) => {
    const spinId = req.body && req.body.spinId;
    if (!spinId) return res.status(400).json({ error: 'missing spinId' });
    try {
      const r = await settleSpin(spinId);
      if (!r.ok) return res.status(r.status || 500).json(r);
      res.json(r);
    } catch (e) {
      console.error("gold spin/result settle error:", e);
      res.status(500).json({ error: 'settle failed' });
    }
  }
);

// 1.99jw: the bot credit / House endpoints live in botcredits.js: POST /api/bonus/chatwinner (a positive non-platform
// credit must name its source + ref; every call logged in bot_credit_log, idempotent per ref), POST /api/g/heist/jackpot-adjust
// (source + ref required, logged, idempotent), POST /api/users/merge-balance, POST /api/g/stale/reclaimed.
require("./botcredits").register(app, { isBotToken, idemBegin, resolveCounterparty });
require("./autoescrow").register(app, { isBotToken, addUser });
loginSessions.register(app, { addUser });   // 1.99wj: Settings → Account → Security: your devices, sign out everywhere (sessions.js)
require("./accountexport").register(app, { addUser, isBotToken });   // 1.99wj: Settings → Account → Your data: "Download my data" (mic retention: + Pepe's part, bot routes)
require("./micrec").register(app, { addUser });   // mic retention: the mic-recordings policy switch + the owner sync's keep block (/admin/bridge "Mic recordings")
require("./accountdelete").register(app, { addUser });
require("./members").register(app, { addUser });         // 1.99anv: 👥 /admin/users#members - every account, sortable (GET /api/admin/members)
require("./accountsadmin").register(app, { addUser });   // 1.99wl: /admin/accounts - Account security for admins   // 1.99wj: Settings → Account → Delete account (docs/account-deletion.md)
require("./chatsignin").register(app, { isBotToken, addUser });   // !signin: a one-time sign-in link by PM for a linked Camfrog login (chatsignin.js)   // auto-account escrow (docs/auto-account-escrow.md): Pepe's PM list, the admin card, the 10-min tick

// Grant XP to a user (bot-authenticated) — used for duel/heist wins. Runs the same
// updateLevel path as the wheel, so level-ups and their bonuses behave identically.
app.post("/api/u/grant-xp", async (req, res) => {
  const { userId, xp, password } = req.body;
  if (!isBotToken(password)) {
    return res.status(403).send("Access denied");
  }
  if (!userId || xp === undefined || xp === null || isNaN(Number(xp))) {
    return res.status(400).send("Missing or invalid userId/xp");
  }
  try {
    const info = await updateLevel(userId, Number(xp));
    res.status(200).json({ success: true, info });
  } catch (error) {
    console.error("grant-xp error:", error);
    res.status(500).send("Failed to grant XP");
  }
});

// (1.99jw: POST /api/g/heist/jackpot-adjust moved to botcredits.js; the dead POST /api/bonus/winner - it always
// answered 403 - is gone.)

// Is a wheel page (the OBS "WheelSource") connected to receive spins? Pepe checks before a
// !spin and his OBS watchdog refreshes the source when nothing is listening.
app.get("/api/g/wheel/listeners", (req, res) => {
  const list = (clients.spin && clients.spin.public) || [];
  res.json({ listeners: list.length });
});

app.get("/events", async (req, res) => {
  const { type, identifier } = req.query; // 'type' could be 'spin' or 'results'
  // 1.99acf: who may listen (eventsauth.js, R-11): observe (default) = as before + counted; enforce = a spin's owner or a bot
  // key for spin / results channels, a session for a gold-wheel page (registered as <userId>:<pageId>), public / watch open
  // but non-identifying. The old log lines that printed the identifier (it can be a spin id) are gone.
  let d;
  try { d = await eventsAuth.decide(req, type, identifier); }
  catch (e) {
    console.error("[events] auth:", e.message);
    if (botkeys.settings().events === "enforce") return res.status(503).json({ ok: false, error: "unavailable" });
    d = { ok: true, register: String(identifier == null ? "" : identifier) };
  }
  // 1.99cp: type=dm is the signed-in user's own direct-message stream (messages.js) - never keyed by the URL
  if (type === "dm") return messages.sse(req, res);
  if (!d.ok) { res.set("Cache-Control", "no-store"); return res.status(d.status || 403).json({ ok: false, error: d.error || "forbidden" }); }
  const chan = d.register;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders(); // Flush the headers to establish SSE connection

  // Register this connection to receive updates for the specified spinId
  registerClient(type, chan, res);

  req.on("close", () => {
    unregisterClient(type, chan, res); // Clean up when the client disconnects
    res.end();
  });
});

function registerClient(type, identifier, res) {
  if (!clients[type]) {
    clients[type] = {};
  }
  if (!clients[type][identifier]) {
    clients[type][identifier] = [];
  }
  clients[type][identifier].push(res);
}

function unregisterClient(type, identifier, res) {
  clients[type][identifier] = clients[type][identifier].filter(
    (client) => client !== res
  );
  if (clients[type][identifier].length === 0) {
    delete clients[type][identifier];
  }
  res.end();
}

// Function to send events to clients listening for them.
// 1.99acf: the public OBS / homepage channels get eventsauth.publicView (enforce: no username, no spin id there)
function sendEvent(type, identifier, message) {
  if (type === "spin" && (identifier === "public" || identifier === "watch")) message = eventsAuth.publicView(identifier, message);
  const data = JSON.stringify(message);
  if (clients[type] && clients[type][identifier]) {
    clients[type][identifier].forEach((client) =>
      client.write(`data: ${data}\n\n`)
    );
  }
}

// Function to add a new poker game
async function addPokerNowGame(pokerNowId, userId, url, blinds) {
  try {
      // Dedup: the game can be reported by both the selfbot and the Discord bot's
      // messageUpdate listener — only insert the first time.
      const existing = await getQuery("SELECT pokerNowId FROM poker_now_games WHERE pokerNowId = ?", [pokerNowId]);
      if (existing.length > 0) {
          console.log(`Poker game ${pokerNowId} already registered, skipping.`);
          return;
      }
      const insertSql = "INSERT INTO poker_now_games (pokerNowId, userId, url, blinds) VALUES (?, ?, ?, ?)";
      await runQuery(insertSql, [pokerNowId, userId, url, blinds]);
      console.log(`Poker game ${pokerNowId} added by user ${userId}`);
  } catch (error) {
      console.error("Failed to add PokerNow game:", error.message);
  }
}

// HTTP POST endpoint for Discord bot to add Poker Now game
app.post("/api/pokernow/add", async (req, res) => {
  // 2026-10-11: the PokerNow selfbot is retired - 410 unless LEGACY_POKERNOW=1 (legacypokernow.js); it took unauthenticated adds
  const gate = require("./legacypokernow").gate();
  if (gate) return res.status(gate.status).json(gate.body);
  const { pokerNowId, userId, url, blinds } = req.body || {};
  try {
      if (!pokerNowId || !userId || !url || !blinds) {
          return res.status(400).json({ error: "Missing required fields" });
      }
      await addPokerNowGame(pokerNowId, userId, url, blinds);
      res.status(200).json({ message: "Poker Now game added successfully" });
  } catch (error) {
      res.status(500).json({ error: "Failed to add Poker Now game" });
  }
});

// List active Poker Now games as JSON (for the Camfrog bot's !poker command)
app.get("/api/pokernow/games", async (req, res) => {
  try {
    const games = await getQuery(`
        SELECT p.pokerNowId, p.url, p.blinds, p.date_created, u.displayname, u.username
        FROM poker_now_games p
        JOIN users u ON p.userId = u.userId
        ORDER BY p.date_created DESC`);
    res.json({ games });
  } catch (error) {
    console.error("Failed to list poker games:", error.message);
    res.status(500).json({ error: "Failed to list games" });
  }
});

// Manually remove a Poker Now game from the list (host-triggered via the Camfrog bot).
app.post("/api/pokernow/remove", async (req, res) => {
  const { pokerNowId, password } = req.body;
  if (!isBotToken(password)) {
    return res.status(403).json({ error: "Access denied" });
  }
  if (!pokerNowId) {
    return res.status(400).json({ error: "Missing pokerNowId" });
  }
  try {
    const result = await runQuery("DELETE FROM poker_now_games WHERE pokerNowId = ?", [pokerNowId]);
    const removed = result && typeof result.changes === "number" ? result.changes : 0;
    res.json({ message: "removed", removed });
  } catch (error) {
    console.error("Failed to remove poker game:", error.message);
    res.status(500).json({ error: "Failed to remove game" });
  }
});

// Function to get game stats from Poker Now API
async function getPokerNowGameStats(pokerNowId) {
  try {
      const response = await fetch(`https://www.pokernow.club/api/v2/games/${pokerNowId}`);
      const data = await response.json();
      return data;
  } catch (error) {
      console.error("Failed to fetch game stats:", error.message);
      return null;
  }
}

// /poker is Pepe's Hold'em table page now (tables.js); it still lists any Discord PokerNow tables.

// Function to clean up old Poker Now games (older than 12 hours)
async function cleanUpOldGames() {
  try {
      const deleteSql = `DELETE FROM poker_now_games WHERE date_created < datetime('now', '-12 hours')`;
      await runQuery(deleteSql);
      console.log("Old Poker Now games cleaned up successfully.");
  } catch (error) {
      console.error("Failed to clean up old games:", error.message);
  }
}

// Run cleanup every hour (3600000 ms)
setInterval(cleanUpOldGames, 3600000);  // Run cleanup every 1 hour

// ─── Bot Stats API ───

// Leaderboard: top balances
app.get("/api/leaderboard", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 15;
    const rows = await getQuery(
      `SELECT username, displayname, points_balance, xp, level FROM users WHERE points_balance > 0 AND ${stale.LIVE()} ORDER BY points_balance DESC LIMIT ?`,
      [limit]
    );
    res.json(rows);
  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

// Helper: parse "since" query param into a Date
function parseSince(s) {
  if (!s) return null;
  s = s.toLowerCase();
  if (s === "today") { const d = new Date(); d.setHours(0,0,0,0); return d; }
  if (s === "week") return new Date(Date.now() - 7 * 86400000);
  if (s === "month") return new Date(Date.now() - 30 * 86400000);
  if (s === "year") return new Date(Date.now() - 365 * 86400000);
  if (s.endsWith("h")) { const h = parseInt(s); if (!isNaN(h)) return new Date(Date.now() - h * 3600000); }
  if (s.endsWith("d")) { const d = parseInt(s); if (!isNaN(d)) return new Date(Date.now() - d * 86400000); }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// Spin stats: top winners by total PAT won (includes jackpot winnings)
// Query params: limit, since, user
// Total tip volume (PAT) across the room over a recent window — used by the turf Laundering tap.
app.get("/api/stats/tips-volume", async (req, res) => {
  try {
    const minutes = Math.max(1, Math.min(20160, parseInt(req.query.minutes) || 1440));
    const row = await getQuery(
      "SELECT COALESCE(SUM(ABS(points)), 0) AS volume FROM transactions WHERE type = 'tip sent' AND timestamp >= datetime('now', ?)",
      [`-${minutes} minutes`]
    );
    res.json({ volume: (row[0] && row[0].volume) || 0, minutes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/stats/spins", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 15;
    const user = req.query.user;
    const sinceDate = parseSince(req.query.since);
    let sinceClause = "";
    let sinceTxClause = "";
    const params = [];
    const txParams = [];

    if (sinceDate) {
      sinceClause = " AND ws.timestamp >= ?";
      sinceTxClause = " AND t.timestamp >= ?";
      params.push(sinceDate.toISOString());
      txParams.push(sinceDate.toISOString());
    }

    let userClause = "";
    let userTxClause = "";
    if (user) {
      userClause = " AND u.username = ? COLLATE NOCASE";
      userTxClause = " AND u.username = ? COLLATE NOCASE";
      params.push(user);
      txParams.push(user);
    }

    // Get ALL spin data (no limit in SQL — we limit after merging with jackpots)
    const spinRows = await getQuery(
      `SELECT u.username, ws.userId,
              COUNT(ws.spinId) as total_spins,
              SUM(CASE WHEN ws.result = 'FAILED' THEN 1 ELSE 0 END) as failed_spins,
              SUM(CASE
                    WHEN ws.result = 'SETTLED' AND ws.jackpot_pct IS NULL THEN COALESCE(ws.payout,0)
                    WHEN ws.result NOT LIKE '%JACKPOT%' AND ws.result NOT IN ('PENDING','INTENT','FAILED','SETTLED') THEN CAST(ws.result AS INTEGER)
                    ELSE 0 END) as regular_won,
              MAX(CASE
                    WHEN ws.result = 'SETTLED' AND ws.jackpot_pct IS NULL THEN COALESCE(ws.payout,0)
                    WHEN ws.result NOT LIKE '%JACKPOT%' AND ws.result NOT IN ('PENDING','INTENT','FAILED','SETTLED') THEN CAST(ws.result AS INTEGER)
                    ELSE 0 END) as biggest_regular,
              SUM(CASE
                    WHEN ws.result = 'SETTLED' AND ws.jackpot_pct IS NOT NULL THEN 1
                    WHEN ws.result LIKE '%JACKPOT%' THEN 1
                    ELSE 0 END) as jackpot_count
       FROM wheel_spins ws
       JOIN users u ON ws.userId = u.userId
       WHERE ws.result NOT IN ('PENDING','INTENT')${sinceClause}${userClause}
       GROUP BY ws.userId`,
      params
    );

    // Get jackpot winnings from transactions table (full + partial jackpot wins)
    const jackpotRows = await getQuery(
      `SELECT u.username, SUM(t.points) as jackpot_won, MAX(t.points) as biggest_jackpot
       FROM transactions t
       JOIN users u ON t.userId = u.userId
       WHERE t.type LIKE 'Jackpot Win%'${sinceTxClause}${userTxClause}
       GROUP BY t.userId`,
      txParams
    );
    const jackpotMap = {};
    for (const jr of jackpotRows) {
      jackpotMap[jr.username] = { won: jr.jackpot_won || 0, biggest: jr.biggest_jackpot || 0 };
    }

    // Merge results
    const results = spinRows.map(r => {
      const jp = jackpotMap[r.username] || { won: 0, biggest: 0 };
      const total_won = (r.regular_won || 0) + jp.won;
      const paid_spins = (r.total_spins || 0) - (r.failed_spins || 0);  // FAILED spins are refunded
      const wager_cost = paid_spins * 5000;
      const net_profit = total_won - wager_cost;
      return {
        username: r.username,
        total_spins: r.total_spins,
        regular_won: r.regular_won || 0,
        jackpot_won: jp.won,
        jackpot_count: r.jackpot_count || 0,
        total_won,
        wager_cost,
        net_profit,
        biggest_win: Math.max(r.biggest_regular || 0, jp.biggest),
      };
    });

    // Sort by total_won (including jackpots) and THEN limit
    results.sort((a, b) => b.total_won - a.total_won);
    res.json(results.slice(0, limit));
  } catch (error) {
    console.error("Spin stats error:", error);
    res.status(500).json({ error: "Failed to fetch spin stats" });
  }
});

// Jackpot history
app.get("/api/stats/jackpots", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;
    const sinceDate = parseSince(req.query.since);
    let sinceClause = "";
    const params = [];

    if (sinceDate) {
      sinceClause = " AND t.timestamp >= ?";
      params.push(sinceDate.toISOString());
    }

    params.push(limit);
    const rows = await getQuery(
      `SELECT u.username, t.points as amount, t.timestamp
       FROM transactions t
       JOIN users u ON t.userId = u.userId
       WHERE t.type = 'Jackpot Win'${sinceClause}
       ORDER BY t.timestamp DESC
       LIMIT ?`,
      params
    );

    // Current jackpot pot
    const potRow = await getQuery(`SELECT SUM(amount) as pot FROM jackpot_rakes`);
    const currentPot = potRow[0]?.pot || 0;

    // Total jackpots hit
    const countRow = await getQuery(
      `SELECT COUNT(*) as count FROM transactions WHERE type = 'Jackpot Win'${sinceClause}`,
      sinceDate ? [sinceDate.toISOString()] : []
    );

    res.json({
      current_pot: currentPot,
      total_jackpots: countRow[0]?.count || 0,
      recent: rows
    });
  } catch (error) {
    console.error("Jackpot stats error:", error);
    res.status(500).json({ error: "Failed to fetch jackpot stats" });
  }
});

// User spin history
app.get("/api/stats/spins/:username", async (req, res) => {
  try {
    const username = req.params.username;
    const user = await getQuery(`SELECT userId FROM users WHERE username = ? COLLATE NOCASE`, [username]);
    if (!user.length) return res.status(404).json({ error: "User not found" });

    const rows = await getQuery(
      `SELECT ws.result, ws.payout, ws.jackpot_pct, ws.timestamp
       FROM wheel_spins ws
       WHERE ws.userId = ? AND ws.type = 'public' AND ws.result NOT IN ('PENDING','INTENT')
       ORDER BY ws.timestamp DESC
       LIMIT 50`,
      [user[0].userId]
    );
    // New rows store the amount in `payout` (result='SETTLED'); old rows kept it in `result`.
    const wonOf = (r) => {
      if (r.result === 'SETTLED') return r.payout || 0;
      if (r.result === 'FAILED') return 0;
      const n = parseInt(r.result, 10);
      return Number.isFinite(n) ? n : 0;
    };
    const total_spins = rows.length;
    const total_won = rows.reduce((sum, r) => sum + wonOf(r), 0);
    const biggest = Math.max(0, ...rows.map(wonOf));
    res.json({ username, total_spins, total_won, biggest_win: biggest, recent: rows.slice(0, 10) });
  } catch (error) {
    console.error("User spin stats error:", error);
    res.status(500).json({ error: "Failed to fetch user spin stats" });
  }
});

// XP leaderboard
app.get("/api/stats/xp", async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 15;
    const rows = await getQuery(
      `SELECT username, displayname, xp, level FROM users WHERE xp > 0 AND ${stale.LIVE()} ORDER BY xp DESC LIMIT ?`,
      [limit]
    );
    res.json(rows);
  } catch (error) {
    console.error("XP stats error:", error);
    res.status(500).json({ error: "Failed to fetch XP stats" });
  }
});

// Anything no route matched: a friendly 404 (keeps the visitor signed in).
app.use(addUser, (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "not found" });
  notFound(req, res);
});
// 1.99anw review: an error passed on with next(err) - a body the parsers above refused ('{', 1001 form fields, a bad gzip) - is
// answered with its status's name, never Express's page with the stack and the server's paths (errorhandler.js). Last, always.
app.use(require("./errorhandler").errorHandler());

// 1.99cf: loopback only (nginx is the way in); BIND_HOST overrides. See listen.js.
// 1.99ne: not before funding.js has restored Pepe's last synced state (Fort Knox / room vaults / flash liquidity),
// so the first boost after a restart can't be booked on the "never synced" defaults. A failure is logged and the
// site starts anyway (at most 10 s later).
Promise.race([funding.init(), new Promise((r) => setTimeout(r, 10000))]).catch(() => {}).then(() => {
  require("./listen").listen(app, port, "site", () => {
    console.log(`Server running on ${require("./listen").bindHost()}:${port}`);
    // 1.99anx: the site is up - an unhandled rejection is survived (logged) from 10 s after this (processguard.js SETTLE_MS)
    require("./processguard").ready(process);
  });
});

