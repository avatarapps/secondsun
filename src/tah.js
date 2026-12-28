// Try a House pipeline on the platform side (tryahouse.com/api/tah/…).
//
//  Manufacturer  POST /api/tah/upload           drawings (PDF/IFC) -> job; GET /api/tah/job/:id -> "working" until Eva publishes
//                GET  /api/tah/model/:id.glb    the published model
//  GitHub        GET  /api/tah/file/:id/:name   job.json and drawings      (header x-tah-token)
//                POST /api/tah/done/:id         result.json, model, check pictures
//                POST /api/tah/read             Anthropic Messages API through our key (the reader's one model call)
//  Eva           /api/tah/admin/…               queue, files, re-run with a corrected spec, publish, funnel
//                                               (Cloudflare Access login, app „Try a House admin“; x-tah-token also works)
//  Visitors      POST /api/tah/ev               funnel events: home → cta → start → attempt → fail/ok (no cookies)
//
// A house that passes every check is published at once; one that stops waits for Eva in the queue.
//
// Files live in KV (TAHKV, 25 MiB per value), job rows in D1 (HVLOG, table tah_jobs).
// The pipeline itself runs in GitHub Actions (avatarapps/homeview-ios, .github/workflows/tah-job.yml).
// Secrets: TAH_PIPE_TOKEN (same value in GitHub), GITHUB_DISPATCH_TOKEN (starts the GitHub job).
import { EmailMessage } from 'cloudflare:email';
import { handleCheckout, handleStripeHook, handleLogin, handleSession, handleAccount, handlePortal, handleDomains, handleInstructions, makeToken, readToken } from './tahpay.js';
import { upsertContact, handleUnsub, handleOpen, hot, pixel, contacts, csv, followUps, contactTable, followList } from './tahcrm.js';
import { handleProspect, handleClaim, adminProspects, expireProspects, makerLangs, mailLang, prospectCols, hvClient, importHv, markProspect } from './tahprosp.js';
import { mail as mailT, makerHtml as makerHtmlL, langOk, t as tMail } from './tahmail.js';
import { propTables, publicProp, afterInquiry, crmBroken } from './tahprop.js';
import { crmCallback, handlePlot, crmInquiry, crmWon, crmState } from './tahlink.js';
import { siteTables, uploadScan, scanDone, handleScan, weeklyRescan, adminSite, LANGS_OK, startCheck } from './tahsite.js';
import { coOf, handleDash, adminOverview, adminRequests, adminRequestDone, adminRequestImg, optsOf, brandWith, choicesFor, pricesFor, pricingOf, saveInquiry, seenOn, embedJs } from './tahdash.js';
import { logText } from './hvlog.js';
export { seenOn, embedJs };

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, message) => json({ ok: false, error, message }, status);
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, max).trim();
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

const MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);
const MAX_READ_BODY = 20 * 1024 * 1024, MAX_TOKENS = 16000;
const TRUSTED_IP = 'token';   // tokeniga üles laaditud tööde ip-väli
const MAX_FILES = 8, MAX_FILE = 24 * 1024 * 1024, MAX_TOTAL = 60 * 1024 * 1024;
const PER_IP_DAY = 3;              // uploads per address per 24 h (model calls cost money); the day's total: TAH_DAY_BUILDS
const REPO = 'avatarapps/homeview-ios';

// ---- helpers ------------------------------------------------------------------------------
function tokenOk(request, env) {
  const t = request.headers.get('x-tah-token') || '';
  const k = env.TAH_PIPE_TOKEN || '';
  if (!k || t.length !== k.length) return false;
  let d = 0; for (let i = 0; i < k.length; i++) d |= t.charCodeAt(i) ^ k.charCodeAt(i);
  return d === 0;
}
function guard(request, env) {
  if (!env.TAH_PIPE_TOKEN) return fail(503, 'not_configured', 'TAH_PIPE_TOKEN is not set.');
  if (!tokenOk(request, env)) return fail(401, 'unauthorized', 'Bad or missing x-tah-token.');
  return null;
}
// Cloudflare Access: the login in front of /admin and /api/tah/admin hands us a signed JWT (RS256).
let accessKeys = null, accessKeysAt = 0;
const b64u = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((t.length + 3) % 4)), c => c.charCodeAt(0));
async function accessOk(request, env) {
  const jwt = request.headers.get('cf-access-jwt-assertion');
  if (!jwt || !env.ACCESS_TEAM || !env.ACCESS_AUD) return false;
  try {
    const [h, p, sig] = jwt.split('.');
    const head = JSON.parse(new TextDecoder().decode(b64u(h))), body = JSON.parse(new TextDecoder().decode(b64u(p)));
    const iss = `https://${env.ACCESS_TEAM}.cloudflareaccess.com`;
    if (body.iss !== iss || !(Array.isArray(body.aud) ? body.aud : [body.aud]).includes(env.ACCESS_AUD) || !(body.exp * 1000 > Date.now())) return false;
    if (!accessKeys || Date.now() - accessKeysAt > 3600e3) {
      accessKeys = (await (await fetch(iss + '/cdn-cgi/access/certs')).json()).keys || []; accessKeysAt = Date.now();
    }
    const jwk = accessKeys.find(k => k.kid === head.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(sig), new TextEncoder().encode(h + '.' + p));
  } catch (e) { return false; }
}
async function adminGuard(request, env) {
  if (tokenOk(request, env) || await accessOk(request, env)) return null;
  return fail(401, 'unauthorized', 'Log in.');
}
// house page ids: 8 random base36 characters (tryahouse.com/h/k7qm2xpa); older jobs have 12
const B36 = 'abcdefghijklmnopqrstuvwxyz0123456789';
const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => B36[b % 36]).join('');
const newId = () => rnd(8), newKey = () => rnd(20);
const ID_RE = /^[a-z0-9]{8,12}$/;
const TRIAL_DAYS = 7;
// the owner's link carries ?o=<key>; the plain /h/<id> link is the buyer's (shareable) view
const ownerOk = (row, key) => { const a = String(row && row.okey || ''), b = String(key || ''); if (!a || a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };
const safeName = (n) => clean(n, 120).replace(/[\\/]/g, '_').replace(/[^\w.\- ()äöüõÄÖÜÕ]/g, '_') || 'file';
const extOf = (n) => (n.split('.').pop() || '').toLowerCase();

// src: the client id from a "Made with Try a House" link (?ref=), if the visit came through one
let schemaDone = false;
async function db(env) {
  if (schemaDone) return env.HVLOG;
  await env.HVLOG.exec("CREATE TABLE IF NOT EXISTS tah_jobs (id TEXT PRIMARY KEY, ts INTEGER, updated INTEGER, maker TEXT, house TEXT, email TEXT, note TEXT, gross REAL, files TEXT, status TEXT, reasons TEXT, runs INTEGER DEFAULT 0, ip TEXT, src TEXT, co TEXT, hk TEXT, website TEXT, okey TEXT, pub INTEGER, paid INTEGER)");
  await env.HVLOG.exec('CREATE TABLE IF NOT EXISTS tah_ev (ts INTEGER, v TEXT, s TEXT, d TEXT, p TEXT, ref TEXT, country TEXT, src TEXT)');
  for (const [t, cs] of [['tah_jobs', ['src', 'co', 'hk', 'website', 'okey', 'pub INTEGER', 'paid INTEGER', 'sk', 'fromweb INTEGER', 'prices']], ['tah_ev', ['src']]]) {   // tables made before these columns existed
    const cols = (await env.HVLOG.prepare(`PRAGMA table_info(${t})`).all()).results.map(c => c.name);
    for (const c of cs) { const [name, type = 'TEXT'] = c.split(' '); if (!cols.includes(name)) await env.HVLOG.exec(`ALTER TABLE ${t} ADD COLUMN ${name} ${type}`); }
  }
  schemaDone = true;
  return env.HVLOG;
}
const REF_RE = /^[a-z0-9_-]{1,40}$/;

// iPhone AR through the Try a House App Clip: only once the app in the App Store is 1.1.0 or newer (it reads
// models from tryahouse.com). Checked from Apple's lookup API at most every 6 h; TAH_CLIP = "on"/"off" overrides.
const APP_ID = '6835436520';
let clipMem = null;
async function clipOn(env) {
  if (env.TAH_CLIP === 'on') return true;
  if (env.TAH_CLIP === 'off') return false;
  if (clipMem && clipMem.t > Date.now() - 6 * 36e5) return clipMem.on;
  let c = await env.TAHKV.get('ios/clip', 'json');
  if (!c || c.t < Date.now() - 6 * 36e5) {
    let on = c ? c.on : false;
    try {
      const r = await (await fetch(`https://itunes.apple.com/lookup?id=${APP_ID}&country=ee`, { cf: { cacheTtl: 3600 } })).json();
      const v = String((r.results && r.results[0] && r.results[0].version) || '0').split('.').map(Number);
      on = v[0] > 1 || (v[0] === 1 && (v[1] || 0) >= 1);
    } catch {}
    c = { on, t: Date.now() };
    await env.TAHKV.put('ios/clip', JSON.stringify(c));
  }
  clipMem = c;
  return c.on;
}

// ---- the maker's page for their website: tryahouse.com/m/<slug>/ = every live house, one configurator ---------
// Embedded with an iframe (or linked). Only paid (live) houses are on it; previews never are.
// frame-ancestors = the maker's own domains (set in the account; by default their website and e-mail domain).
const SLUG_RE = /^[a-z0-9]{6,12}$/;
let makerDone = false;
async function makerTable(env) {
  if (makerDone) return;
  await env.HVLOG.exec('CREATE TABLE IF NOT EXISTS tah_maker (co TEXT PRIMARY KEY, slug TEXT UNIQUE, domains TEXT, ts INTEGER)');
  makerDone = true;
}
export const houseSlug = (h) => String(h || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'house';
async function defaultDomains(d, co) {
  const out = new Set();
  if (!co.includes('@')) out.add(co);
  const { results } = await d.prepare("SELECT DISTINCT website FROM tah_jobs WHERE co=? AND website IS NOT NULL AND website<>''").bind(co).all();
  for (const r of results) out.add(String(r.website).split('/')[0].toLowerCase());
  for (const x of [...out]) out.add(x.startsWith('www.') ? x.slice(4) : 'www.' + x);
  return [...out];
}
async function makerOf(env, co) {
  const d = await db(env); await makerTable(env);
  let m = await d.prepare('SELECT co, slug, domains FROM tah_maker WHERE co=?').bind(co).first();
  if (!m) {
    m = { co, slug: rnd(8), domains: JSON.stringify(await defaultDomains(d, co)) };
    await d.prepare('INSERT OR IGNORE INTO tah_maker (co, slug, domains, ts) VALUES (?,?,?,?)').bind(m.co, m.slug, m.domains, Date.now()).run();
    m = await d.prepare('SELECT co, slug, domains FROM tah_maker WHERE co=?').bind(co).first();
  }
  return { co: m.co, slug: m.slug, domains: JSON.parse(m.domains || '[]') };
}
async function setDomains(env, co, list) {
  const clean = [...new Set(list.map(x => String(x).trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]).filter(x => /^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?$/.test(x)))].slice(0, 10);
  await makerOf(env, co);
  await (await db(env)).prepare('UPDATE tah_maker SET domains=? WHERE co=?').bind(JSON.stringify(clean), co).run();
  return clean;
}
// for the worker: who may put /m/<slug>/ in an iframe
export async function frameAncestors(env, slug) {
  if (!SLUG_RE.test(slug)) return "'self'";
  try {
    await makerTable(env);
    const m = await (await db(env)).prepare('SELECT domains FROM tah_maker WHERE slug=?').bind(slug).first();
    const list = m ? JSON.parse(m.domains || '[]') : [];
    return ["'self'", ...list.map(x => 'https://' + x)].join(' ');
  } catch { return "'self'"; }
}
// GET /api/tah/maker/<slug> → the maker's live houses
async function handleMaker(env, slug) {
  if (!SLUG_RE.test(slug)) return fail(404, 'not_found', 'No such page.');
  const d = await db(env); await makerTable(env);
  const m = await d.prepare('SELECT co FROM tah_maker WHERE slug=?').bind(slug).first();
  if (!m) return fail(404, 'not_found', 'No such page.');
  const opts = await optsOf(env, m.co);   // also makes sure tah_jobs.opts exists
  const { results } = await d.prepare("SELECT id, house, maker, gross, opts, prices FROM tah_jobs WHERE co=? AND status='published' AND paid=1 ORDER BY ts").bind(m.co).all();
  const seen = new Set(), houses = [];
  let brand = null, maker = '';
  for (const r of results) {
    let k = houseSlug(r.house), i = 2; while (seen.has(k)) k = houseSlug(r.house) + '-' + i++; seen.add(k);
    const res = (await env.TAHKV.get(`job/${r.id}/out/result.json`, 'json')) || {};
    if (res.brand) brand = res.brand;
    maker = r.maker || maker;
    const usdz = res.model_usdz && await clipOn(env) ? `https://tryahouse.com/api/tah/model/${r.id}.usdz` : undefined;   // result.json says the USDZ came
    houses.push({ id: r.id, house: r.house, slug: k, area: areaOf(res, r.gross), model: `/api/tah/model/${r.id}.glb`, usdz, opts: choicesFor(opts, r.opts), prices: pricesFor(r.prices, opts), plans: await plansOf(env, r.id) });
  }
  brand = brandWith(brand, opts);
  const o = opts && opts.own ? { own: opts.own } : undefined;   // the maker's own colours: one palette for all their houses
  const langs = await makerLangs(env, helpers(null), m.co);
  return new Response(JSON.stringify({ ok: true, slug, maker, brand, houses, opts: o, langs }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// ---- one free house per company (Eva 10.–11.12) -------------------------------------------------------------
// company = e-mail domain; on a free-mail domain, the exact address. house = name without case or spaces.
// Same company + same house name again = a new version of that house (replaces the earlier job).
// Same company + another house = "2. maja soov": drawings kept, nothing built, Eva gets a mail. Token uploads are exempt.
const FREE_MAIL = new Set(('gmail.com googlemail.com outlook.com hotmail.com hotmail.co.uk live.com msn.com icloud.com me.com mac.com ' +
  'yahoo.com yahoo.co.uk ymail.com aol.com proton.me protonmail.com pm.me gmx.com gmx.de gmx.net web.de mail.com zoho.com ' +
  'yandex.ru yandex.com mail.ru inbox.lv hot.ee mail.ee online.ee neti.ee suomi24.fi luukku.com kolumbus.fi fastmail.com hey.com').split(' '));
const companyKey = (email) => { const e = String(email || '').trim().toLowerCase(), dom = e.split('@')[1] || ''; return FREE_MAIL.has(dom) ? e : dom; };
// the house's area: the maker's own number (drawings or website, e.g. Fridhem 113) before the model's (Eva 17.12)
export const areaOf = (res, gross) => { const a = (res && res.checks && res.checks.area) || {}; return a.drawing_gross || a.model_gross || gross || null; };
const houseKey = (h) => String(h || '').toLowerCase().replace(/\s+/g, '');
const HOLDS_FREE = "('queued','confirm','waiting','working','ready','review','published')";
// a paying company: its plan (houses) — the one-free-house rule does not apply, published houses go live up to the plan
async function planOf(d, co) {
  try { return await d.prepare("SELECT houses FROM tah_acct WHERE co=? AND status IN ('active','trialing','past_due') ORDER BY updated DESC LIMIT 1").bind(co).first(); }
  catch { return null; }   // no payments yet: the table does not exist
}
async function liveIfPlan(d, id) {
  const row = await d.prepare('SELECT co FROM tah_jobs WHERE id=?').bind(id).first(); if (!row) return;
  const plan = await planOf(d, row.co); if (!plan) return;
  const used = await d.prepare("SELECT COUNT(*) n FROM tah_jobs WHERE co=? AND paid=1 AND id<>?").bind(row.co, id).first();
  if ((used ? used.n : 0) < plan.houses) await d.prepare('UPDATE tah_jobs SET paid=1 WHERE id=?').bind(id).run();
}
async function ipKey(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const day = new Date().toISOString().slice(0, 10);
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('tah|' + day + '|' + ip));
  return [...new Uint8Array(h)].slice(0, 6).map(b => b.toString(16).padStart(2, '0')).join('');
}
async function mailEva(env, buildMime, subject, text) {
  if (!env.EMAIL || !buildMime) return;
  try {
    const raw = buildMime({ from: env.FROM_ADDRESS, fromName: 'Try a House', to: env.TO_ADDRESS, subject, text, attachments: [] });
    await env.EMAIL.send(new EmailMessage(env.FROM_ADDRESS, env.TO_ADDRESS, raw));
  } catch (e) { console.error('tah mail', e && e.message); }
}

// Mail to the manufacturer from hello@tryahouse.com (Cloudflare Email Service binding MAKER_EMAIL).
// Off until Eva has approved the texts and sending is set up: TAH_MAKER_MAIL = "on".
const MAKER_FROM = 'hello@tryahouse.com';
const escH = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const SERIF = "font-family:'Instrument Serif',Georgia,'Times New Roman',serif", SANS = "font-family:'Inter Tight',Helvetica,Arial,sans-serif";
// layout and texts: tahmail.js (Eva approved the English 10.12, „Tootja kirjad.html“); makerHtml(title, accent, …) stays for older callers
function makerHtml(title, accent, body, button, lang = 'en') { return makerHtmlL(lang, `${title} is *${accent}*`, body, button); }
const MAKER_MAIL = {
  upload: (lang, house) => mailT(lang, 'upload', { house }),
  confirm: (lang, house, link, x) => mailT(lang, 'confirm', { house, href: x.href }),
  // DRAFT (Eva has not approved yet): sent only with TAH_FIX_MAIL = "on"
  fix: (lang, house, link, fix) => mailT(lang, 'fix', { house, href: link, extraText: '\n' + fix.map(f => '- ' + f.text).join('\n'),
    extraHtml: '<br>' + fix.map(f => '· ' + escH(f.text)).join('<br>') }),
  ready: (lang, house, link, x) => mailT(lang, 'ready', { house, href: link, ...(x && x.web ? { extraText: '\n\n' + tMail(lang, 'web.line'), extraHtml: '<br><br>' + escH(tMail(lang, 'web.line')) } : {}) }),
};
const houseLink = (id) => `https://tryahouse.com/h/${id}`;
const confirmLink = (id, okey) => `https://tryahouse.com/api/tah/confirm/${id}?o=${okey}`;
// the link in the e-mail to a free mailbox: the build starts, then the house page
async function handleConfirm(env, id, request, buildMime) {
  const o = new URL(request.url).searchParams.get('o') || '';
  if (!ID_RE.test(id || '')) return fail(404, 'not_found', 'No such house.');
  const d = await db(env), row = await d.prepare('SELECT id, okey, status, email FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row || !row.okey || row.okey !== o) return fail(404, 'not_found', 'No such house.');
  if (row.status === 'confirm') await gateStart(env, id, { email: row.email, confirmed: true }, buildMime);
  return Response.redirect(`https://tryahouse.com/h/${id}?o=${encodeURIComponent(o)}`, 302);
}   // one link for the maker and everyone they share it with
async function mailMaker(env, kind, row, id, extra) {
  if (env.TAH_MAKER_MAIL !== 'on' || !env.MAKER_EMAIL || !MAKER_MAIL[kind] || row.ip === TRUSTED_IP || !EMAIL_RE.test(row.email || '')) return;
  if (kind === 'fix' && env.TAH_FIX_MAIL !== 'on') return;
  const sent = `job/${id}/out/mail-${kind}`;
  if (kind !== 'fix' && await env.TAHKV.get(sent)) return;
  try {
    const lang = await mailLang(env, helpers(null), row.email, row.co || companyKey(row.email));
    const m = MAKER_MAIL[kind](lang, row.house, houseLink(id, row.okey), extra);
    await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to: row.email, subject: m.subject, text: m.text, html: m.html.replace('</body>', pixel(id) + '</body>') });
    await env.TAHKV.put(sent, String(Date.now()));
  } catch (e) { console.error('tah maker mail', e && (e.code || e.message)); }
}

// a mail of any kind in tahmailtext.js to a maker address (scans, "new on your website")
async function mailMakerKind(env, to, lang, kind, vars) {
  if (env.TAH_MAKER_MAIL !== 'on' || !env.MAKER_EMAIL || !EMAIL_RE.test(to || '')) return;
  try { const m = mailT(lang, kind, vars); await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to, subject: m.subject, text: m.text, html: m.html }); }
  catch (e) { console.error('tah maker mail', kind, e && (e.code || e.message)); }
}
async function dispatch(env, id) {
  if (!env.GITHUB_DISPATCH_TOKEN) return 'GITHUB_DISPATCH_TOKEN is not set';
  const r = await fetch(`https://api.github.com/repos/${REPO}/dispatches`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.GITHUB_DISPATCH_TOKEN, accept: 'application/vnd.github+json', 'user-agent': 'tryahouse-worker', 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: 'tah-job', client_payload: { id, api: 'https://tryahouse.com/api/tah' } }),
  });
  return r.status === 204 ? null : `GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`;
}
// ---- how many builds run, and what they cost (Eva 17.12) -----------------------------------------------------
// Builds without the token: a free mailbox (gmail…) starts only from the link in the e-mail; at most TAH_DAY_BUILDS (30) a
// day, the rest wait ("waiting") for the daily cron and Eva hears once a day. Token builds (prospects, tests, reruns) don't count.
const dayK = (t = Date.now()) => new Date(t).toISOString().slice(0, 10), monK = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);
const dayLimit = (env) => Math.max(1, parseInt(env.TAH_DAY_BUILDS || '30', 10) || 30);
const isFreeMail = (email) => FREE_MAIL.has(String(email || '').toLowerCase().split('@')[1] || '');
async function bump(env, key, by, ttl) { const n = Number(await env.TAHKV.get(key) || 0) + by; await env.TAHKV.put(key, String(n), ttl ? { expirationTtl: ttl } : {}); return n; }
async function counted(env, id) { await bump(env, 'lim/b/' + dayK(), 1, 4 * 86400); await bump(env, 'lim/bm/' + monK(), 1, 400 * 86400); return startJob(env, id); }
async function gateStart(env, id, o, buildMime) {
  const d = await db(env);
  if (!o.confirmed && isFreeMail(o.email) && !(await planOf(d, companyKey(o.email)))) {
    await d.prepare("UPDATE tah_jobs SET status='confirm', updated=? WHERE id=?").bind(Date.now(), id).run();
    return { state: 'confirm' };
  }
  const n = Number(await env.TAHKV.get('lim/b/' + dayK()) || 0);
  if (n >= dayLimit(env)) {
    await d.prepare("UPDATE tah_jobs SET status='waiting', updated=? WHERE id=?").bind(Date.now(), id).run();
    if (!(await env.TAHKV.get('lim/w/' + dayK()))) {
      await env.TAHKV.put('lim/w/' + dayK(), '1', { expirationTtl: 2 * 86400 });
      await mailEva(env, buildMime, `Try a House: päevalimiit täis (${dayLimit(env)})`,
        `Täna on tehtud ${n} ehitust. Uued majad jäävad järjekorda (waiting) ja käivituvad homme hommikul.\nLimiiti muudab TAH_DAY_BUILDS (wrangler.jsonc).\n\nhttps://tryahouse.com/admin/`);
    }
    return { state: 'waiting' };
  }
  return { state: 'started', err: await counted(env, id) };
}
// the daily cron: the houses that waited start, up to today's limit
async function releaseWaiting(env) {
  const d = await db(env), room = dayLimit(env) - Number(await env.TAHKV.get('lim/b/' + dayK()) || 0);
  if (room <= 0) return;
  const { results } = await d.prepare("SELECT id FROM tah_jobs WHERE status='waiting' ORDER BY ts LIMIT ?").bind(room).all();
  for (const r of results) await counted(env, r.id);
}
// what the AI reader cost (USD per million tokens; 5-minute cache writes)
const PRICE = { 'claude-opus-5-5': [4, 20, 5, 0.2], 'claude-sonnet-5-5': [2, 10, 2.5, 0.1] };
async function logCost(env, model, u) {
  const p = PRICE[model]; if (!p || !u) return;
  const usd = ((u.input_tokens || 0) * p[0] + (u.output_tokens || 0) * p[1] + (u.cache_creation_input_tokens || 0) * p[2] + (u.cache_read_input_tokens || 0) * p[3]) / 1e6;
  const m = Math.round(usd * 1e4);   // in 1/100 cents
  if (!m) return;
  await bump(env, 'cost/d/' + dayK(), m, 40 * 86400); await bump(env, 'cost/m/' + monK(), m, 400 * 86400);
}
// Cloudflare Turnstile (invisible): on once Eva has set TURNSTILE_SECRET; the token comes as cf-turnstile-response
async function humanOk(env, token, request) {
  humanOk.last = [];
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  try {
    const f = new FormData(); f.append('secret', env.TURNSTILE_SECRET); f.append('response', String(token)); f.append('remoteip', request.headers.get('cf-connecting-ip') || '');
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: f }).then(r => r.json());
    if (!(r && r.success)) { console.error('tah turnstile', JSON.stringify(r && r['error-codes'])); humanOk.last = (r && r['error-codes']) || []; }
    if (humanOk.last && humanOk.last.some(c => /secret/.test(c))) return true;   // our own setup is wrong: never stop real makers for that
    return !!(r && r.success);
  } catch (e) { console.error('tah turnstile', e && e.message); return true; }   // their outage must not stop real makers
}
// tryahouse.com/check (Eva 28.12): POST {url, email, lang, token} → {id, o}; the page then asks GET /api/tah/scan/<id>?o=<o>
async function handleSiteCheck(request, env, ctx, buildMime) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  let b; try { b = await request.json(); } catch { return fail(400, 'form', 'form'); }
  if (clean(b.website, 100)) return json({ ok: true, id: newId(), o: newKey() });   // honeypot
  const site = cleanSite(b.url), email = clean(b.email, 200).trim(), lang = clean(b.lang, 5);
  if (!site) return fail(400, 'url', 'url');
  if (!EMAIL_RE.test(email)) return fail(400, 'email', 'email');
  if (!(await humanOk(env, b.token, request))) return fail(403, 'human', 'human');
  const src = REF_RE.test(String(b.ref || '')) ? String(b.ref) : 'check';
  return startCheck(request, env, ctx, siteKit(buildMime), { email, site, lang, src });
}
// ---- the contact form (tryahouse.com/contact/, Eva 28.12): one message to Eva, reply goes to the sender ----
async function handleContact(request, env, buildMime) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  let b; try { b = await request.json(); } catch { return fail(400, 'form', 'Could not read the form.'); }
  if (clean(b.website, 200)) return json({ ok: true });   // honeypot
  const line = (v, n) => clean(v, n).replace(/\s+/g, ' ').trim();
  const name = line(b.name, 120), email = line(b.email, 200), msg = String(b.message == null ? '' : b.message).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').slice(0, 5000).trim(), lang = line(b.lang, 5) || 'en';
  if (!EMAIL_RE.test(email)) return fail(400, 'email', 'email');
  if (msg.length < 2) return fail(400, 'message', 'message');
  if (!(await humanOk(env, b.token, request))) return fail(403, 'human', 'human');
  const ip = await ipKey(request), slot = `rl/contact/${ip}/${Math.floor(Date.now() / 36e5)}`;
  const n = Number(await env.TAHKV.get(slot) || 0);
  if (n >= 5) return fail(429, 'rate', 'rate');
  await env.TAHKV.put(slot, String(n + 1), { expirationTtl: 7200 });
  const subject = 'Try a House kontakt: ' + (name || email);
  const text = `${msg}\n\n— ${name || '(nimi puudub)'} <${email}>\nKeel: ${lang} · Leht: ${line(b.page, 200)}`;
  try {
    if (env.MAKER_EMAIL) await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to: env.TO_ADDRESS, replyTo: email, subject, text });
    else if (buildMime) { const raw = buildMime({ from: env.FROM_ADDRESS, fromName: 'Try a House', to: env.TO_ADDRESS, replyTo: email, subject, text, attachments: [] }); await env.EMAIL.send(new EmailMessage(env.FROM_ADDRESS, env.TO_ADDRESS, raw)); }
  } catch (e) { console.error('tah contact', e && e.message); return fail(502, 'send', 'send'); }
  return json({ ok: true });
}
async function startJob(env, id) {
  const err = await dispatch(env, id);
  const d = await db(env);
  await d.prepare("UPDATE tah_jobs SET status=?, updated=?, runs=runs+1, reasons=? WHERE id=?")
    .bind(err ? 'failed' : 'working', Date.now(), err ? JSON.stringify(['Töö käivitamine ebaõnnestus: ' + err]) : null, id).run();
  return err;
}

// ---- model call through our key -------------------------------------------------------------
// The reader wants one plain Messages API JSON. Long readings (~2 min) would hit the 100 s proxy limit, so
// we always stream from Anthropic, send a space every 10 s (JSON ignores leading whitespace) and then the
// assembled message.
async function collect(stream) {
  const reader = stream.getReader(), dec = new TextDecoder();
  let buf = '', msg = null; const blocks = [];
  const handle = (ev) => {
    const t = ev.type;
    if (t === 'message_start') msg = ev.message;
    else if (t === 'content_block_start') { const b = Object.assign({}, ev.content_block); if (b.type === 'tool_use' || b.type === 'server_tool_use') { b._json = ''; } blocks[ev.index] = b; }
    else if (t === 'content_block_delta') {
      const b = blocks[ev.index], d = ev.delta;
      if (d.type === 'text_delta') b.text = (b.text || '') + d.text;
      else if (d.type === 'input_json_delta') b._json += d.partial_json;
      else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
      else if (d.type === 'signature_delta') b.signature = d.signature;
      else if (d.type === 'citations_delta') (b.citations = b.citations || []).push(d.citation);
    } else if (t === 'content_block_stop') {
      const b = blocks[ev.index];
      if (b && b._json !== undefined) { b.input = b._json ? JSON.parse(b._json) : {}; delete b._json; }
    } else if (t === 'message_delta') {
      Object.assign(msg, ev.delta || {});
      msg.usage = Object.assign({}, msg.usage, ev.usage || {});
    } else if (t === 'error') throw new Error((ev.error && ev.error.message) || 'stream error');
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = chunk.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
      if (data) handle(JSON.parse(data));
    }
  }
  if (!msg) throw new Error('empty stream');
  msg.content = blocks.filter(Boolean);
  return msg;
}

async function handleRead(request, env, ctx) {
  const g = guard(request, env); if (g) return g;
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (!env.ANTHROPIC_API_KEY) return fail(503, 'ai_not_configured', 'ANTHROPIC_API_KEY is not set.');
  if (Number(request.headers.get('content-length') || 0) > MAX_READ_BODY) return fail(413, 'too_large', 'Body over 20 MB.');
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_READ_BODY) return fail(413, 'too_large', 'Body over 20 MB.');
  let body; try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return fail(400, 'bad_json', 'Body is not JSON.'); }
  if (!MODELS.has(body.model)) return fail(400, 'model', 'Allowed models: ' + [...MODELS].join(', '));
  if (!(Number.isInteger(body.max_tokens) && body.max_tokens > 0 && body.max_tokens <= MAX_TOKENS)) return fail(400, 'max_tokens', 'max_tokens 1…' + MAX_TOKENS);
  const passStream = body.stream === true;
  body.stream = true;
  const up = await fetch((env.ANTHROPIC_BASE || 'https://api.anthropic.com') + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!up.ok) return new Response(await up.text(), { status: up.status, headers: { 'content-type': 'application/json' } });
  if (passStream) {
    const [a, b] = up.body.tee();
    ctx.waitUntil(collect(b).then(m => logCost(env, body.model, m && m.usage)).catch(() => {}));
    return new Response(a, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
  }
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder();
  const keep = setInterval(() => { w.write(enc.encode(' ')).catch(() => {}); }, 10000);
  (async () => {
    let out;
    try { out = await collect(up.body); await logCost(env, body.model, out && out.usage).catch(() => {}); }
    catch (e) { out = { type: 'error', error: { type: 'proxy_error', message: String(e && e.message || e) } }; }
    clearInterval(keep);
    try { await w.write(enc.encode(JSON.stringify(out))); await w.close(); } catch {}
  })();
  return new Response(readable, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// ---- manufacturer: upload and status ------------------------------------------------------------
function looksRight(ext, b) {
  if (ext === 'pdf') return b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;   // %PDF
  if (ext === 'ifc') return new TextDecoder().decode(b.subarray(0, 64)).includes('ISO-10303-21');
  return false;
}

// PDF / IFC files of a form, checked; { kept } or { err: Response }
async function takeFiles(form) {
  const files = form.getAll('files').filter(f => f && typeof f === 'object' && f.size > 0);
  if (!files.length) return { err: fail(400, 'no_files', 'Add the drawings (PDF or IFC).') };
  if (files.length > MAX_FILES) return { err: fail(400, 'too_many', `Up to ${MAX_FILES} files.`) };
  let total = 0;
  const kept = [];
  for (const f of files) {
    const name = safeName(f.name), ext = extOf(name);
    if (!['pdf', 'ifc'].includes(ext)) return { err: fail(400, 'type', `${name}: only PDF or IFC.`) };
    if (f.size > MAX_FILE) return { err: fail(413, 'too_large', `${name}: over 24 MB.`) };
    total += f.size;
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (!looksRight(ext, bytes)) return { err: fail(400, 'type', `${name} is not a real ${ext.toUpperCase()} file.`) };
    let n = name, k = 2; while (kept.some(x => x.name === n)) n = name.replace(/(\.\w+)$/, ` (${k++})$1`);
    kept.push({ name: n, bytes });
  }
  if (total > MAX_TOTAL) return { err: fail(413, 'too_large', 'Files are too large (max 60 MB in total).') };
  return { kept };
}
const cleanSite = (v) => { let t = clean(v, 200).trim(); if (!t) return ''; t = t.replace(/^https?:\/\//i, '').replace(/\/+$/, ''); return /^[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(t) ? t : ''; };

// add files to an existing job (same house again, or the house page's "Add …" button) and run it again
async function appendFiles(env, d, id, kept, website, buildMime) {
  const job = (await env.TAHKV.get(`job/${id}/in/job.json`, 'json')) || { files: [] };
  const row = await d.prepare('SELECT files, status, ip FROM tah_jobs WHERE id=?').bind(id).first();
  const have = new Set(job.files || []), list = JSON.parse((row && row.files) || '[]');
  for (const f of kept) {
    let n = f.name, k = 2; while (have.has(n)) n = f.name.replace(/(\.\w+)$/, ` (${k++})$1`);
    have.add(n); job.files = [...(job.files || []), n]; list.push({ name: n, size: f.bytes.length });
    await env.TAHKV.put(`job/${id}/in/${n}`, f.bytes);
  }
  if (website) job.website = website;
  // a house made from the website: the maker's own drawings win, it is built again from them (Eva 16.12)
  if (kept.length && job.find_from) { job.was_from_site = { find_from: job.find_from, site_house: job.site_house || null }; delete job.find_from; delete job.site_house; delete job.house_from_site; }
  await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify(job, null, 1));
  const wait = row && (row.status === 'confirm' || row.status === 'waiting') ? row.status : 'queued';   // not confirmed yet: it stays so
  await d.prepare("UPDATE tah_jobs SET files=?, status=?, updated=?, website=COALESCE(?, website), fromweb=CASE WHEN ? THEN 0 ELSE fromweb END WHERE id=?").bind(JSON.stringify(list), wait, Date.now(), website || null, kept.length ? 1 : 0, id).run();
  if (wait !== 'queued') return null;
  if (row && row.ip === TRUSTED_IP) return startJob(env, id);
  return (await gateStart(env, id, { confirmed: true }, buildMime)).err || null;
}

async function handleUpload(request, env, ctx, buildMime) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (!env.TAHKV) return fail(503, 'not_configured', 'Storage is not configured.');
  if (Number(request.headers.get('content-length') || 0) > MAX_TOTAL + 1024 * 1024) return fail(413, 'too_large', 'Files are too large (max 60 MB in total).');
  let form; try { form = await request.formData(); } catch { return fail(400, 'bad_form', 'Could not read the form.'); }
  const maker = clean(form.get('maker'), 120);
  const email = clean(form.get('email'), 200), note = clean(form.get('note'), 2000);
  // "Or paste your website" (Eva 16.12): no files, only the maker's site; the drawings chat's PDF finder picks a house there
  const fromSite = cleanSite(form.get('fromsite'));
  const website = cleanSite(form.get('site')) || (fromSite ? fromSite.split('/')[0] : '');
  const house = clean(form.get('house'), 120) || (fromSite ? fromSite.split('/')[0].replace(/^www\./, '') : '');
  const src = REF_RE.test(String(form.get('ref') || '')) ? String(form.get('ref')) : null;
  const gross = parseFloat(String(form.get('gross') || '').replace(',', '.'));
  if (!maker || !house) return fail(400, 'missing', 'Add the company and house name.');
  if (!EMAIL_RE.test(email)) return fail(400, 'email', 'Please check the e-mail address.');
  if (clean(form.get('website'), 100)) return json({ ok: true, id: newId() });   // honeypot
  if (!tokenOk(request, env) && !(await humanOk(env, form.get('cf-turnstile-response'), request))) return fail(403, 'human', 'Please try again.');
  const hasFiles = form.getAll('files').some(f => f && typeof f === 'object' && f.size > 0);
  const siteHouse = clean(form.get('site_house'), 80);
  // TAH_SCAN = "on" once the pipeline reads job.json scan_site (drawings chat); until then a website still builds one house
  if (env.TAH_SCAN === 'on' && fromSite && !hasFiles && !siteHouse && !tokenOk(request, env)) {
    if (!maker) return fail(400, 'missing', 'Add the company name.');
    if (!EMAIL_RE.test(email)) return fail(400, 'email', 'Please check the e-mail address.');
    if (clean(form.get('website'), 100)) return json({ ok: true, scan: newId() });   // honeypot
    return uploadScan(request, env, ctx, siteKit(buildMime), { maker, email, site: fromSite, lang: String(form.get('lang') || ''), src, trusted: false });
  }
  const { kept, err: fileErr } = hasFiles || !fromSite ? await takeFiles(form) : { kept: [] };
  if (fileErr) return fileErr;
  // Õige x-tah-token (Eva / jooniste test): päevalimiit ei kehti, kirju ei saadeta, ei loe tootjate limiidi hulka.
  const trusted = tokenOk(request, env);
  const d = await db(env), ip = trusted ? TRUSTED_IP : await ipKey(request), since = Date.now() - 864e5;
  if (!trusted) {
    // per address; the day's total no longer refuses: over TAH_DAY_BUILDS a house waits for the next day (gateStart)
    const mine = await d.prepare('SELECT COUNT(*) n FROM tah_jobs WHERE ip=? AND ts>?').bind(ip, since).first();
    if (mine && mine.n >= PER_IP_DAY) return fail(429, 'busy', 'We have many houses in the works today. Please try again tomorrow.');
  }
  const co = companyKey(email), hk = houseKey(house);
  if (!trusted) await upsertContact(env, { email, company: maker, website, src, co });
  let extraOf = null, same = null;
  if (!trusted && !(await planOf(d, co))) {
    const prev = (await d.prepare(`SELECT id, house, hk, okey, status FROM tah_jobs WHERE co=? AND ip<>? AND status IN ('queued','confirm','waiting','working','ready','review','published','failed') ORDER BY ts DESC`).bind(co, TRUSTED_IP).all()).results;
    same = prev.find(r => (r.hk || houseKey(r.house)) === hk) || null;
    if (!same) extraOf = prev.find(r => r.status !== 'failed') || null;
  }
  // the same house again: the new files join the earlier job (same id, same link) and it runs again
  if (same && kept.length) {
    let okey = same.okey;
    if (!okey) { okey = newKey(); await d.prepare('UPDATE tah_jobs SET okey=? WHERE id=?').bind(okey, same.id).run(); }
    ctx.waitUntil((async () => {
      const e = await appendFiles(env, d, same.id, kept, website, buildMime);
      await mailEva(env, buildMime, `Try a House: failid lisatud – ${maker}, ${house}`,
        `${maker} (${email}) laadis maja „${house}“ uuesti üles: ${kept.length} faili lisati sama töö juurde ja töö käivitus uuesti.` +
        (e ? `\nTöö käivitamine ebaõnnestus: ${e}` : '') + `\n\nJärjekord: https://tryahouse.com/admin/#${same.id}`);
    })());
    return json({ ok: true, id: same.id, o: okey, merged: true });
  }
  const id = newId(), okey = newKey();
  for (const f of kept) await env.TAHKV.put(`job/${id}/in/${f.name}`, f.bytes);
  const job = { maker, house, files: kept.map(f => f.name) };
  if (website) job.website = website;
  if (!kept.length && fromSite) { job.find_from = 'https://' + fromSite; job.house_from_site = !clean(form.get('house'), 120); if (siteHouse) job.site_house = siteHouse; }
  if (gross > 0 && gross < 5000) job.gross_m2 = gross;
  if (note) job.note = note;
  await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify(job, null, 1));
  // the language of the page they uploaded from: their house page and mails speak it (until they choose otherwise)
  const ul = String(form.get('lang') || '');
  if (['et', 'fi', 'sv', 'no', 'de', 'en'].includes(ul)) {
    await prospectCols(env);
    const m = await makerOf(env, co), cur = await d.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(m.co).first();
    if (!cur || !cur.langs) await d.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([ul]), m.co).run();
  }
  await d.prepare('INSERT INTO tah_jobs (id, ts, updated, maker, house, email, note, gross, files, status, runs, ip, src, co, hk, reasons, website, okey, sk, fromweb) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?)')
    .bind(id, Date.now(), Date.now(), maker, house, email, note, job.gross_m2 || null, JSON.stringify(kept.map(f => ({ name: f.name, size: f.bytes.length }))),
      extraOf ? 'extra' : 'queued', ip, src, co, hk, extraOf ? JSON.stringify([`2. maja soov: tasuta maja on „${extraOf.house}“`]) : null, website || null, okey,
      job.find_from ? (siteHouse || null) : null, job.find_from ? 1 : null).run();
  if (extraOf) {
    ctx.waitUntil(mailEva(env, buildMime, `2. maja soov – ${maker}, ${email}, ${house}`,
      `${maker} (${email}) laadis üles teise maja „${house}“. Tasuta maja on „${extraOf.house}“.\nJoonised on salvestatud, mudelit ei tehtud.\n${note ? 'Märkus: ' + note + '\n' : ''}\nJärjekord: https://tryahouse.com/admin/#${id}`));
    return json({ ok: true, id, o: okey, extra: true, free: { id: extraOf.id, house: extraOf.house } });
  }
  const g = trusted ? { state: 'started', err: await startJob(env, id) } : await gateStart(env, id, { email }, buildMime), err = g.err;
  ctx.waitUntil((async () => {
    if (trusted) return;
    if (g.state === 'confirm') await mailMaker(env, 'confirm', { house, email, ip, okey }, id, { href: confirmLink(id, okey) });
    else await mailMaker(env, 'upload', { house, email, ip, okey }, id);
    await mailEva(env, buildMime, `Try a House: uus maja – ${maker}, ${house}`,
      (job.find_from ? `${maker} andis ainult kodulehe: ${job.find_from}\nJooniste otsija leiab sealt maja.` : `${maker} laadis üles maja „${house}“ (${kept.length} faili).`) + `\nE-post: ${email}\n${website ? 'Koduleht: ' + website + '\n' : ''}${note ? 'Märkus: ' + note + '\n' : ''}` +
      (g.state === 'confirm' ? '\nTasuta postkast: ehitus algab, kui tootja klõpsab kirjas linki.\n' : g.state === 'waiting' ? '\nPäevalimiit täis: töö ootab homseni.\n' : err ? `\nTöö käivitamine ebaõnnestus: ${err}\n` : '\nTöö käivitus.\n') + `\nJärjekord: https://tryahouse.com/admin/#${id}`);
  })());
  return json({ ok: true, id, o: okey, ...(g.state === 'confirm' ? { confirm: true } : {}) });
}

// ---- the house page tryahouse.com/h/<id> (owner: ?o=<key>) ----------------------------------------------
// The company's plan: 'on' (paying or in the 7 free days), 'had' (it ended), null (never started)
async function coPlan(d, co, email) {
  try {
    const r = await d.prepare("SELECT status FROM tah_acct WHERE co=? OR email=? ORDER BY CASE WHEN status IN ('active','trialing','past_due') THEN 0 ELSE 1 END LIMIT 1").bind(co || '', String(email || '').toLowerCase()).first();
    return r ? (['active', 'trialing', 'past_due'].includes(r.status) ? 'on' : 'had') : null;
  } catch { return null; }
}
// A ready house: the maker sees it in full (3D, AR); sharing and inquiries start with the 7 free days (card first, Eva 14.12).
async function houseState(env, d, row, id) {
  const res = (await env.TAHKV.get(`job/${id}/out/result.json`, 'json')) || {};
  let status = 'working', plan = null;
  if (row.status === 'published') {
    if (row.paid) status = 'live';
    else if (row.prospect) status = 'ready';   // a house we made for them: always ready to claim, whatever the address had before
    else { plan = await coPlan(d, row.co, row.email); status = plan === 'had' ? 'ended' : 'ready'; }
  }
  else if (row.status === 'review' && res.review_kind === 'maker') status = 'fix';
  else if (row.status === 'extra') status = 'extra';
  else if (row.status === 'confirm') status = 'confirm';   // a free mailbox: the build starts from the e-mail link
  return { res, status, plan };
}
async function handleHouse(request, env, id) {
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such house.');
  const d = await db(env);
  let row = await d.prepare('SELECT * FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row || row.status === 'gone') return fail(404, 'not_found', 'No such house.');
  if (row.status === 'replaced') {   // an older version from before files were merged: the newest job of the same house
    const next = await d.prepare("SELECT id FROM tah_jobs WHERE co=? AND hk=? AND status<>'replaced' ORDER BY ts DESC LIMIT 1").bind(row.co, row.hk).first();
    if (next) return json({ ok: true, status: 'moved', id: next.id });
  }
  // one link, one page: everyone who has it sees the same preview (bar, note, where inquiries go)
  const { res, status, plan } = await houseState(env, d, row, id);
  const area = areaOf(res, row.gross);
  const out = { ok: true, id, house: row.house, maker: row.maker, status, area };
  if (res.made_from_website === true) out.web = true;   // "We built X from the drawings on your website"
  // languages: the maker's (buyers can switch between them); a prospect speaks the language it was made in
  await prospectCols(env);
  out.langs = row.prospect && row.lang ? [langOk(row.lang)] : await makerLangs(env, helpers(null), row.co || companyKey(row.email));
  if (row.prospect) out.prospect = true;
  if (status === 'ready' || status === 'live') {
    out.model = `/api/tah/model/${id}.glb`;
    const pl = await plansOf(env, id); if (pl) out.plans = pl;
    if (res.model_usdz && await clipOn(env)) out.usdz = `https://tryahouse.com/api/tah/model/${id}.usdz`;
  }
  const opts = await optsOf(env, row.co);
  const brand = brandWith(res.brand, opts);
  if (brand) out.brand = brand;
  out.opts = choicesFor(opts, row.opts);
  const pr = pricesFor(row.prices, opts); if (pr) out.prices = pr;   // the maker's prices and add-ons (Eva 17.12)
  if (status !== 'live') {
    if (!row.prospect) out.email = row.email;   // a prospect's page does not show the address we found
    if (row.website) out.site = row.website;   // the maker's domain for the "on your website" picture
    if (status === 'ready') out.start = plan !== 'on';   // true: no plan yet → "Start 7 days free"; false: on a plan, this house is switched off
    if (status === 'fix') out.fix = Array.isArray(res.maker_fix) ? res.maker_fix : [];
    if (status === 'extra') {
      const free = await d.prepare(`SELECT id, house FROM tah_jobs WHERE co=? AND status IN ${HOLDS_FREE} ORDER BY ts DESC LIMIT 1`).bind(row.co).first();
      out.free = free ? { id: free.id, house: free.house } : null;
    }
  }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}
// the house page's "Add …" button: owner only, files join the same job
async function handleAdd(request, env, ctx, id, buildMime) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such house.');
  const d = await db(env), row = await d.prepare('SELECT id, maker, house, email, okey FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such house.');   // the house link itself is the key (8 random characters)
  let form; try { form = await request.formData(); } catch { return fail(400, 'bad_form', 'Could not read the form.'); }
  const { kept, err } = await takeFiles(form);
  if (err) return err;
  ctx.waitUntil((async () => {
    const e = await appendFiles(env, d, id, kept, '', buildMime);
    await mailEva(env, buildMime, `Try a House: failid lisatud – ${row.maker}, ${row.house}`,
      `${row.maker} (${row.email}) lisas maja lehelt ${kept.length} faili. Töö käivitus uuesti.` + (e ? `\nTöö käivitamine ebaõnnestus: ${e}` : '') + `\n\nJärjekord: https://tryahouse.com/admin/#${id}`);
  })());
  return json({ ok: true });
}
// buyers' inquiries from the house page go to the manufacturer (reply-to = buyer); Eva gets a copy (hot signal)
const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', heic: 'image/heic' };
// the homepage demo (/demo/): the inquiry goes to the visitor's own address, as a maker would get it (Eva 16.12)
async function handleDemoInquiry(request, env, ctx, buildMime) {
  const ip = await ipKey(request), hour = `rl/dinq/${ip}/${Math.floor(Date.now() / 36e5)}`, day = `rl/dinq/${ip}/d${Math.floor(Date.now() / 864e5)}`;
  const [h, dd] = await Promise.all([env.TAHKV.get(hour), env.TAHKV.get(day)]);
  if (Number(h || 0) >= 3 || Number(dd || 0) >= 8) return fail(429, 'rate', 'Too many requests. Please try again later.');
  let form, meta; try { form = await request.formData(); meta = JSON.parse(String(form.get('meta') || '')); } catch { return fail(400, 'form', 'Could not read the form.'); }
  if (clean(meta.website, 200)) return json({ ok: true });   // honeypot
  const line = (v, n = 200) => clean(v, n).replace(/\s+/g, ' ').trim();
  const email = line(meta.email || meta.contact, 200);
  if (!EMAIL_RE.test(email)) return fail(400, 'email', 'Please check the e-mail address.');
  await Promise.all([env.TAHKV.put(hour, String(Number(h || 0) + 1), { expirationTtl: 7200 }), env.TAHKV.put(day, String(Number(dd || 0) + 1), { expirationTtl: 172800 })]);
  const L = LANGS_OK.includes(new URL(request.url).searchParams.get('l')) ? new URL(request.url).searchParams.get('l') : 'en';
  const I = (k, v) => tMail(L, 'inquiry.' + k, v || {});
  const house = line(meta.house, 120) || 'Sume', name = line(meta.name);
  const rows = Array.isArray(meta.summary) ? meta.summary.slice(0, 40).map(r => line(r && r[0], 60) + ': ' + line(r && r[1]) + (r && r[2] ? ' – ' + line(r[2], 60) : '')) : [];
  const attachments = [];
  let total = 0;
  for (const f of form.getAll('files').filter(f => f && typeof f === 'object' && f.size > 0).slice(0, 5)) {
    const ext = extOf(safeName(f.name)); if (!IMG[ext] || f.size > 10 * 1048576) continue;
    total += f.size; if (total > 15 * 1048576) break;
    const b = new Uint8Array(await f.arrayBuffer()); let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
    attachments.push({ content: btoa(bin), filename: safeName(f.name), type: IMG[ext], disposition: 'attachment' });
  }
  const text = [tMail(L, 'inquiry.demo'), '', I('title', { house }), '', ...rows, '',
    `${I('name')}: ${name || '—'}`, `${I('email')}: ${email}`, `${I('phone')}: ${line(meta.phone, 60) || '—'}`, `${I('plot')}: ${line(meta.plot, 300) || '—'}`,
    `${I('stage')}: ${line(meta.stage, 60) || '—'}`, `${I('when')}: ${line(meta.timing, 60) || '—'}`, '', clean(meta.info, 2000),
    attachments.length ? `${I('photos')}: ${attachments.map(a => a.filename).join(', ')}` : '', '', 'https://tryahouse.com' + (L === 'en' ? '/' : `/${L}/`)].join('\n');
  if (!env.MAKER_EMAIL) return fail(503, 'not_configured', 'Sending is not set up.');
  try {
    await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to: email,
      subject: I('subject', { house }) + (name ? ' – ' + name : ''), text, ...(attachments.length ? { attachments } : {}) });
  } catch (e) { console.error('tah demo inquiry', e && (e.code || e.message)); return fail(502, 'send', 'Could not send. Please try again.'); }
  ctx.waitUntil(mailEva(env, buildMime, `Try a House: DEMO-PÄRING – ${email}`,
    `Keegi proovis avalehe demos päringut ja sai selle oma aadressile ${email} (${L}).\nMaja: ${house}\n${rows.join('\n')}`));
  return json({ ok: true });
}

async function handleInquiry(request, env, ctx, id, buildMime) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (id === 'demo') return handleDemoInquiry(request, env, ctx, buildMime);
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such house.');
  const d = await db(env), row = await d.prepare('SELECT * FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such house.');
  const { status } = await houseState(env, d, row, id);
  if (status !== 'live') return fail(402, 'not_live', 'This house is not on the website yet.');
  const ip = await ipKey(request), slot = `rl/inq/${ip}/${Math.floor(Date.now() / 36e5)}`;
  const n = Number(await env.TAHKV.get(slot) || 0);
  if (n >= 5) return fail(429, 'rate', 'Too many requests. Please try again later.');
  await env.TAHKV.put(slot, String(n + 1), { expirationTtl: 7200 });
  let form, meta; try { form = await request.formData(); meta = JSON.parse(String(form.get('meta') || '')); } catch { return fail(400, 'form', 'Could not read the form.'); }
  if (clean(meta.website, 200)) return json({ ok: true });   // honeypot
  // one "Email or phone" field on the house page (meta.contact); the older form sends email and phone apart
  const line = (v, n = 200) => clean(v, n).replace(/\s+/g, ' ').trim();
  const contact = line(meta.contact, 200);
  let email = clean(meta.email, 200).trim(), phone = line(meta.phone, 60);
  if (contact) { if (EMAIL_RE.test(contact)) email = contact; else if (/^[+()\d][\d\s()+.\-]{5,}$/.test(contact)) phone = contact; }
  if (!EMAIL_RE.test(email) && !phone) return fail(400, 'contact', 'Please add your e-mail or phone.');
  if (!EMAIL_RE.test(email)) email = '';
  const name = line(meta.name);
  const rows = Array.isArray(meta.summary) ? meta.summary.slice(0, 40).map(r => line(r && r[0], 60) + ': ' + line(r && r[1]) + (r && r[2] ? ' – ' + line(r[2], 60) : '')) : [];
  const attachments = [], kept = [];
  let total = 0;
  for (const f of form.getAll('files').filter(f => f && typeof f === 'object' && f.size > 0).slice(0, 5)) {
    const ext = extOf(safeName(f.name)); if (!IMG[ext] || f.size > 10 * 1048576) continue;
    total += f.size; if (total > 15 * 1048576) break;
    const b = new Uint8Array(await f.arrayBuffer()); let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
    attachments.push({ content: btoa(bin), filename: safeName(f.name), type: IMG[ext], disposition: 'attachment' });
    kept.push({ bytes: b, type: IMG[ext] });
  }
  const L = await mailLang(env, helpers(null), row.email, row.co || companyKey(row.email));
  const I = (k, v) => tMail(L, 'inquiry.' + k, v || {});
  const text = [I('title', { house: row.house }), '', ...rows, '',
    `${I('name')}: ${name || '—'}`, `${I('email')}: ${email || '—'}`, `${I('phone')}: ${phone || '—'}`, `${I('plot')}: ${line(meta.plot, 300) || '—'}`,
    `${I('stage')}: ${line(meta.stage, 60) || '—'}`, `${I('when')}: ${line(meta.timing, 60) || '—'}`, '', clean(meta.info, 4000),
    attachments.length ? `${I('photos')}: ${attachments.map(a => a.filename).join(', ')}` : '', '',
    email ? I('replyMail', { email }) : I('replyPhone', { phone })].join('\n');
  if (!env.MAKER_EMAIL) return fail(503, 'not_configured', 'Sending is not set up.');
  try {
    await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to: row.email, ...(email ? { replyTo: email } : {}),
      subject: I('subject', { house: row.house }) + (name ? ' – ' + name : ''), text, ...(attachments.length ? { attachments } : {}) });
  } catch (e) { console.error('tah inquiry', e && (e.code || e.message)); return fail(502, 'send', 'Could not send. Please try again.'); }
  let iid = '';
  try {
    await propTables(env);
    iid = await saveInquiry(env, row, { name, email, phone, rows: Array.isArray(meta.summary) ? meta.summary.slice(0, 40).map(r => r && r[2] ? [line(r[0], 60), line(r[1]), line(r[2], 60)] : [line(r && r[0], 60), line(r && r[1])]) : [],
      plot: line(meta.plot, 300), stage: line(meta.stage, 60), timing: line(meta.timing, 60), info: clean(meta.info, 4000),
      link: /^https:\/\/[\w.-]+\.[a-z]{2,}\//.test(meta.link || '') ? clean(meta.link, 500) : '', lang: langOk(meta.lang) }, kept);
  } catch (e) { console.error('tah inquiry save', e && e.message); }
  // the buyer's copy, the maker's other addresses and their webhook (Eva 17.12)
  try {
    const opts = await optsOf(env, row.co), res0 = (await env.TAHKV.get(`job/${id}/out/result.json`, 'json')) || {}, br = brandWith(res0.brand, opts);
    await afterInquiry(env, ctx, opts, { co: row.co, iid, value: Number(meta.value) > 0 ? Math.round(Number(meta.value)) : null, currency: /^[A-Z]{3}$/.test(meta.currency || '') ? meta.currency : '',
      maker: (br && br.name) || row.maker, makerEmail: row.email, house: row.house, lang: langOk(meta.lang), name, email, phone,
      plot: line(meta.plot, 300), stage: line(meta.stage, 60), timing: line(meta.timing, 60), info: clean(meta.info, 4000), photos: kept.length,
      link: /^https:\/\/[\w.-]+\.[a-z]{2,}\//.test(meta.link || '') ? clean(meta.link, 500) : `https://tryahouse.com/h/${id}`,
      rows: Array.isArray(meta.summary) ? meta.summary.slice(0, 40).map(r => [line(r && r[0], 60), line(r && r[1]), line(r && r[2], 60)]) : [],
      subject: I('subject', { house: row.house }) + (name ? ' – ' + name : ''), text, attachments });
  } catch (e) { console.error('tah inquiry after', e && e.message); }
  // Eva gets the signal, not the buyer's personal data (we only deliver it for the maker: DPA)
  ctx.waitUntil(mailEva(env, buildMime, `Try a House: PÄRING – ${row.maker}, ${row.house}`,
    `Ostja saatis maja lehelt päringu, see läks tootjale ${row.email}.\n\n${rows.join('\n')}\nKontakt: ${email ? 'e-post' : 'telefon'}${attachments.length ? ` · ${attachments.length} pilti` : ''}\n\nhttps://tryahouse.com/admin/#${id}`));
  return json({ ok: true });
}

async function handleStatus(env, id) {
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such job.');
  const d = await db(env);
  const row = await d.prepare('SELECT maker, house, status, co, hk FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such job.');
  if (row.status === 'replaced') {   // an older version: send the page on to the newest one of the same house
    const next = await d.prepare("SELECT id FROM tah_jobs WHERE co=? AND hk=? AND status<>'replaced' ORDER BY ts DESC LIMIT 1").bind(row.co, row.hk).first();
    if (next) return json({ ok: true, status: 'moved', id: next.id });
  }
  if (row.status === 'extra') {
    const free = await d.prepare(`SELECT id, house FROM tah_jobs WHERE co=? AND status IN ${HOLDS_FREE} ORDER BY ts DESC LIMIT 1`).bind(row.co).first();
    return json({ ok: true, maker: row.maker, house: row.house, status: 'extra', free: free ? { id: free.id, house: free.house } : null });
  }
  // the manufacturer sees the house only once it is published; everything before that is "working"
  const ready = row.status === 'published';
  return json({ ok: true, maker: row.maker, house: row.house, status: ready ? 'ready' : 'working', model: ready ? `/api/tah/model/${id}.glb` : null });
}

// ---- floor plans for buyers (Eva 28.12): the maker's own plan sheets, as the pipeline read them ----
// out/plans.json = [{ f: '1.png', label: 'ground'|'upper'|'basement'|null }]; KV job/<id>/planoff = '1' hides them (dashboard)
async function sha(v) {
  const b = typeof v === 'string' ? new TextEncoder().encode(v) : v;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
async function storePlans(env, id, form) {
  const pics = form.getAll('plans').filter(f => f && typeof f === 'object' && f.size).slice(0, 6);
  if (!pics.length) return;
  let info = []; try { const t = form.get('planinfo'); info = JSON.parse(typeof t === 'string' ? t : t ? await t.text() : '[]'); } catch {}
  const by = Object.fromEntries((Array.isArray(info) ? info : []).map(x => [safeName(String(x.file || '')), x.label]));
  const cut = Object.fromEntries((Array.isArray(info) ? info : []).map(x => [safeName(String(x.file || '')), x.cropped === true ? true : x.cropped === false ? false : null]));
  const out = [];
  for (const p of pics) {
    const n = safeName(p.name); if (!/\.(png|jpe?g)$/i.test(n)) continue;
    await env.TAHKV.put(`job/${id}/out/plans/${n}`, await p.arrayBuffer());
    out.push({ f: n, label: ['ground', 'upper', 'basement'].includes(by[n]) ? by[n] : null, cropped: cut[n] ?? null });
  }
  await env.TAHKV.put(`job/${id}/out/plans.json`, JSON.stringify(out));
}
async function plansOf(env, id) {
  if (await env.TAHKV.get(`job/${id}/planoff`)) return undefined;
  const l = await env.TAHKV.get(`job/${id}/out/plans.json`, 'json');
  return Array.isArray(l) && l.length ? l.map(x => ({ src: `/api/tah/plan/${id}/${x.f}`, label: x.label || null })) : undefined;
}
async function handlePlan(env, id, name, request) {
  if (!ID_RE.test(id) || !/^[\w.-]+\.(png|jpe?g)$/i.test(name || '')) return new Response('Not found', { status: 404 });
  const d = await db(env); await prospectCols(env);
  const row = await d.prepare('SELECT status, pub, paid, okey, co, email, prospect FROM tah_jobs WHERE id=?').bind(id).first();
  const open = row && row.status === 'published' && (row.paid || row.prospect || (await coPlan(d, row.co, row.email)) !== 'had');
  if (!row || !(open || tokenOk(request, env) || ownerOk(row, new URL(request.url).searchParams.get('o')))) return new Response('Not found', { status: 404 });
  if (await env.TAHKV.get(`job/${id}/planoff`)) return new Response('Not found', { status: 404 });
  const v = await env.TAHKV.get(`job/${id}/out/plans/${name}`, 'arrayBuffer');
  if (!v) return new Response('Not found', { status: 404 });
  return new Response(v, { headers: { 'content-type': /\.png$/i.test(name) ? 'image/png' : 'image/jpeg', 'cache-control': 'public, max-age=300', 'x-robots-tag': 'noindex' } });
}
async function handleModel(env, name, request) {
  const usdz = /\.usdz$/.test(name), id = name.replace(/\.(glb|usdz)$/, '');
  if (!ID_RE.test(id)) return new Response('Not found', { status: 404 });
  const d = await db(env);
  await prospectCols(env);
  const row = await d.prepare('SELECT status, pub, paid, okey, co, email, prospect FROM tah_jobs WHERE id=?').bind(id).first();
  const open = row && row.status === 'published' && (row.paid || row.prospect || (await coPlan(d, row.co, row.email)) !== 'had');
  if (!row || !(open || tokenOk(request, env) || ownerOk(row, new URL(request.url).searchParams.get('o')))) return new Response('Not found', { status: 404 });
  const v = await env.TAHKV.get(`job/${id}/out/model.${usdz ? 'usdz' : 'glb'}`, 'arrayBuffer');
  if (!v) return new Response('Not found', { status: 404 });
  return new Response(v, { headers: { 'content-type': usdz ? 'model/vnd.usdz+zip' : 'model/gltf-binary', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' } });
}

// ---- GitHub: inputs and results ---------------------------------------------------------------
async function handleFile(request, env, id, name) {
  const g = guard(request, env); if (g) return g;
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such job.');
  const v = await env.TAHKV.get(`job/${id}/in/${name}`, 'arrayBuffer');
  if (!v) return fail(404, 'not_found', 'No such file.');
  return new Response(v, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
}

async function handleDone(request, env, ctx, id, buildMime) {
  const g = guard(request, env); if (g) return g;
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such job.');
  const d = await db(env);
  const row = await d.prepare('SELECT * FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row) {   // a website scan (tahsite.js)
    const form = await request.formData();
    const t = typeof form.get('result') === 'string' ? form.get('result') : await (form.get('result') || new Blob(['{}'])).text();
    let res; try { res = JSON.parse(t); } catch { res = { status: 'error' }; }
    await env.TAHKV.put(`job/${id}/out/result.json`, t);
    const log = form.get('log');
    if (log) await env.TAHKV.put(`job/${id}/out/log.txt`, typeof log === 'string' ? log.slice(-200000) : (await log.text()).slice(-200000));
    return (await scanDone(env, ctx, siteKit(buildMime), id, res)) || fail(404, 'not_found', 'No such job.');
  }
  const form = await request.formData();
  const resText = typeof form.get('result') === 'string' ? form.get('result') : await (form.get('result') || new Blob(['{}'])).text();
  let res; try { res = JSON.parse(resText); } catch { res = { status: 'review', reasons: ['Torustik ei andnud loetavat tulemust.'] }; }
  if (res.status === 'plans') {   // a plans_only run (admin plans-run): only the floor plan pictures; the house, its model and result stay
    // not for buyers until Eva has looked at the pictures (admin Plans: approve / redo), Eva 28.12
    if (form.getAll('plans').some(f => f && typeof f === 'object' && f.size)) { await env.TAHKV.put(`job/${id}/planoff`, '1'); await env.TAHKV.put(`job/${id}/planreview`, '1'); }
    await storePlans(env, id, form);
    const orig = await env.TAHKV.get(`job/${id}/in/job.orig.json`);
    if (orig) { await env.TAHKV.put(`job/${id}/in/job.json`, orig); await env.TAHKV.delete(`job/${id}/in/job.orig.json`); }
    return json({ ok: true, plans: true });
  }
  await env.TAHKV.put(`job/${id}/out/result.json`, resText);
  // a house found on the maker's website ("Or paste your website"): the finder names it (result.house)
  const named = clean(res.house, 120);
  if (named) { const j = await env.TAHKV.get(`job/${id}/in/job.json`, 'json'); if (j && j.house_from_site) { await d.prepare('UPDATE tah_jobs SET house=?, hk=? WHERE id=?').bind(named, houseKey(named), id).run(); row.house = named; } }
  const model = form.get('model');
  if (model && typeof model === 'object' && model.size) await env.TAHKV.put(`job/${id}/out/model.glb`, await model.arrayBuffer());
  const usdz = form.get('usdz');   // the App Clip's model (iOS 1.1.0+), served at /api/tah/model/<id>.usdz
  if (usdz && typeof usdz === 'object' && usdz.size) await env.TAHKV.put(`job/${id}/out/model.usdz`, await usdz.arrayBuffer());
  const pics = form.getAll('checks').filter(f => f && typeof f === 'object' && f.size);
  const names = [];
  for (const p of pics.slice(0, 12)) { const n = safeName(p.name); names.push(n); await env.TAHKV.put(`job/${id}/out/checks/${n}`, await p.arrayBuffer()); }
  await env.TAHKV.put(`job/${id}/out/checks.json`, JSON.stringify(names));
  await storePlans(env, id, form);
  const spec = form.get('spec');
  if (spec) await env.TAHKV.put(`job/${id}/out/spec.json`, typeof spec === 'string' ? spec : await spec.text());
  const log = form.get('log');
  if (log) await env.TAHKV.put(`job/${id}/out/log.txt`, typeof log === 'string' ? log.slice(-200000) : (await log.text()).slice(-200000));
  // passed every check -> published straight away (Eva 9.12); anything else waits in her queue
  const status = res.status === 'ready' && model ? 'published' : res.status === 'error' ? 'failed' : 'review';
  const reasons = Array.isArray(res.reasons) ? res.reasons : [];
  // the 7-day preview starts when the house is first published
  await d.prepare('UPDATE tah_jobs SET status=?, reasons=?, updated=?, pub=CASE WHEN ?=1 THEN COALESCE(pub, ?) ELSE pub END WHERE id=?')
    .bind(status, JSON.stringify(reasons), Date.now(), status === 'published' ? 1 : 0, Date.now(), id).run();
  if (status === 'published') await liveIfPlan(d, id);
  const fixFor = status === 'review' && res.review_kind === 'maker' && Array.isArray(res.maker_fix) && res.maker_fix.length ? res.maker_fix : null;
  if (row.ip !== TRUSTED_IP) ctx.waitUntil(mailEva(env, buildMime,
    `Try a House: ${row.maker}, ${row.house} – ${status === 'published' ? 'avaldatud' : fixFor ? 'tootja peab lisama' : 'vajab vaatamist'}`,
    (status === 'published' ? `Kõik kontrollid läbisid, maja on avaldatud.\n${houseLink(id)}\n` :
      (fixFor ? 'Tootjalt on puudu:\n- ' + fixFor.map(f => f.text).join('\n- ') + '\n\n' : '') + 'Põhjused:\n- ' + (reasons.join('\n- ') || 'tundmatu')) + '\n\nJärjekord: https://tryahouse.com/admin/#' + id));
  if (status === 'published') ctx.waitUntil(mailMaker(env, 'ready', row, id, { web: row.fromweb === 1 }));
  if (fixFor) ctx.waitUntil(mailMaker(env, 'fix', row, id, fixFor));
  if (row.prospect === 1) ctx.waitUntil(prospectDigest(env, buildMime).catch(e => console.error('tah digest', e && e.message)));
  return json({ ok: true, status });
}

// Prospects (Eva's own batches) send no mail each; once the last of a batch is done, Eva gets one list (Eva 17.12)
async function prospectDigest(env, buildMime) {
  const d = await db(env), since = Date.now() - 2 * 86400000;
  const busy = await d.prepare("SELECT COUNT(*) n FROM tah_jobs WHERE prospect=1 AND ts>? AND status IN ('queued','working')").bind(since).first();
  if (busy && busy.n) return;
  const { results } = await d.prepare("SELECT id, maker, house, status, reasons, lang FROM tah_jobs WHERE prospect=1 AND ts>? AND status IN ('published','review','failed') ORDER BY ts").bind(since).all();
  const fresh = [];
  for (const r of results) if (!(await env.TAHKV.get('dig/' + r.id))) fresh.push(r);
  if (!fresh.length) return;
  await Promise.all(fresh.map(r => env.TAHKV.put('dig/' + r.id, '1', { expirationTtl: 30 * 86400 })));
  const ok = fresh.filter(r => r.status === 'published'), bad = fresh.filter(r => r.status !== 'published');
  const why = (r) => { try { return JSON.parse(r.reasons || '[]').slice(0, 3).join('; '); } catch { return ''; } };
  await mailEva(env, buildMime, `Try a House: prospektid valmis – ${ok.length} korras, ${bad.length} ei läbinud kontrolli`,
    (ok.length ? 'Korras (vaata pilt üle enne saatmist):\n' + ok.map(r => `- ${r.maker}, ${r.house}: https://tryahouse.com/h/${r.id}?x=1`).join('\n') + '\n\n' : '') +
    (bad.length ? 'Ei läbinud kontrolli (uuesti ei ehitata):\n' + bad.map(r => `- ${r.maker}, ${r.house}: ${why(r) || r.status}\n  https://tryahouse.com/admin/#${r.id}`).join('\n') + '\n' : ''));
}

// ---- funnel events (visitors; no cookies: a random id per browser tab) ---------------------------------
const EV_STEPS = new Set(['home', 'cta', 'start', 'attempt', 'fail', 'ok', 'h-open', 'h-design', 'h-ar', 'h-inquiry']);   // h-*: a buyer on a house page (d = job id)
const EV_BOT = /bot|crawl|spider|headless|preview|scan|python|curl|wget|facebookexternalhit|slurp|lighthouse/i;
async function evTable(env) { await db(env); }
async function handleEv(request, env, ctx, buildMime) {
  const ok = new Response(null, { status: 204 });
  if (request.method !== 'POST' || EV_BOT.test(request.headers.get('user-agent') || '')) return ok;
  let b; try { const t = await request.text(); if (t.length > 2000) return ok; b = JSON.parse(t); } catch { return ok; }
  const s = clean(b.s, 12), v = clean(b.v, 16);
  if (!EV_STEPS.has(s) || !/^[a-z0-9]{6,16}$/.test(v)) return ok;
  let ref = clean(b.r, 200);
  try { const u = new URL(ref); ref = u.hostname === 'tryahouse.com' ? '' : u.hostname; } catch { ref = ''; }
  await evTable(env);
  const src = REF_RE.test(String(b.src || '')) ? String(b.src) : null;
  await env.HVLOG.prepare('INSERT INTO tah_ev (ts, v, s, d, p, ref, country, src) VALUES (?,?,?,?,?,?,?,?)')
    .bind(Date.now(), v, s, clean(b.d, 200), clean(b.p, 60), ref, (request.cf && request.cf.country) || '', src).run();
  // a hot signal for Eva: somebody stood a preview house on a real plot
  if (s === 'h-ar' && ID_RE.test(clean(b.d, 20))) ctx.waitUntil(hot(env, helpers(buildMime), clean(b.d, 20), 'ar', 'AR avati').catch(() => {}));
  return ok;
}

// ---- Eva: queue ---------------------------------------------------------------------------------
async function handleAdmin(request, env, ctx, parts, buildMime) {
  const g = await adminGuard(request, env); if (g) return g;
  const d = await db(env);
  const [what, id, ...rest] = parts;
  const h = helpers(buildMime);
  if (what === 'overview') return json(await adminOverview(env, h, followList));
  // Eva: a made-up inquiry and an accepted offer into a maker's connected CRMs (to test HubSpot / Pipedrive)
  if (what === 'crm-test' && request.method === 'POST') {
    const b = await request.json().catch(() => ({})), co = String(b.co || '').toLowerCase(), iid = 'test' + Date.now().toString(36);
    const q = { co, iid, house: 'Test house', name: 'Test Buyer', email: 'test.buyer+' + iid + '@example.com', phone: '+372 5555 0000', value: 125000, currency: 'EUR',
      rows: [['House', 'Test house', '€110,000'], ['Facade', 'Wood, grey', '+€8,000'], ['Solar panels', 'Yes', '+€7,000']], plot: 'Tallinn', stage: 'Plot bought', timing: 'This year',
      info: 'Made by Try a House admin to test the CRM link.', photos: 0, link: 'https://tryahouse.com/' };
    const owner = await d.prepare('SELECT lower(email) email FROM tah_jobs WHERE co=? ORDER BY ts LIMIT 1').bind(co).first();
    const mails = [], note = async (c, p, name) => { mails.push(name); if (owner) await crmBroken(env, owner.email, name); };   // the real e-mail to the maker
    await crmInquiry(env, co, q, note);
    if (b.won) await crmWon(env, co, { inq: iid, name: q.name, email: q.email, house: q.house, link: 'https://tryahouse.com/', value: 120000, currency: 'EUR' }, note);
    const deals = {}; for (const p of ['hubspot', 'pipedrive']) deals[p] = await env.TAHKV.get(`crmdeal/${iid}/${p}`);
    return json({ ok: true, iid, deals, broken: mails, crm: await crmState(env, co) });
  }
  // Eva's test of a lost CRM link: the stored token stops working (the maker then reconnects)
  if (what === 'crm-break' && request.method === 'POST') {
    const b = await request.json().catch(() => ({})), k = `crm/${String(b.co || '').toLowerCase()}/${b.p === 'hubspot' ? 'hubspot' : 'pipedrive'}`;
    const t = await env.TAHKV.get(k, 'json'); if (!t) return fail(404, 'not_found', 'Not connected.');
    Object.assign(t, { access: 'broken-test', refresh: 'broken-test', exp: 0 }); await env.TAHKV.put(k, JSON.stringify(t));
    return json({ ok: true });
  }
  if (what === 'usage') {   // builds today / this month and what the AI reader cost (Eva 17.12)
    const g = (k) => env.TAHKV.get(k).then(v => Number(v || 0));
    const [bd, bm, cd, cm, wait, conf] = await Promise.all([g('lim/b/' + dayK()), g('lim/bm/' + monK()), g('cost/d/' + dayK()), g('cost/m/' + monK()),
      d.prepare("SELECT COUNT(*) n FROM tah_jobs WHERE status='waiting'").first(), d.prepare("SELECT COUNT(*) n FROM tah_jobs WHERE status='confirm'").first()]);
    return json({ ok: true, today: bd, month: bm, limit: dayLimit(env), costToday: cd / 1e4, costMonth: cm / 1e4, waiting: wait.n, confirm: conf.n, turnstile: !!env.TURNSTILE_SECRET });
  }
  if (what === 'requests') return json(await adminRequests(env, h));
  if (what === 'prospects') return json(await adminProspects(env, h));
  // ---- floor plans for houses made before 28.12 (Eva 28.12): plans_only jobs, no AI read, cost 0 -------------------------
  // plans-run {ids, pages?}: the original job.json is kept byte for byte (job.orig.json) and put back when the run answers;
  // plans-state {ids}: hashes of job.json, result.json and the model, and the status, to show that nothing else changed;
  // plans: the houses with pictures; plans-approve {id}: buyers see them; plan-img/<id>/<file>: the picture for the admin
  if (what === 'plans-run' && request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const ids = Array.isArray(b.ids) && b.ids.length ? b.ids.filter(x => ID_RE.test(String(x))).slice(0, 40)
      : (await d.prepare("SELECT id FROM tah_jobs WHERE status='published' ORDER BY ts DESC LIMIT 40").all()).results.map(r => r.id);
    const pages = Array.isArray(b.pages) ? b.pages.map(Number).filter(n => Number.isInteger(n) && n > 0 && n < 500).slice(0, 6) : [];
    const out = [];
    for (const jid of ids) {
      if (!b.force && !pages.length && await env.TAHKV.get(`job/${jid}/out/plans.json`)) { out.push({ id: jid, skip: 'has plans' }); continue; }
      if (await env.TAHKV.get(`job/${jid}/in/job.orig.json`)) { out.push({ id: jid, skip: 'a run is going' }); continue; }
      const [raw, spec] = await Promise.all([env.TAHKV.get(`job/${jid}/in/job.json`), env.TAHKV.get(`job/${jid}/out/spec.json`)]);
      let job = null; try { job = JSON.parse(raw); } catch {}
      if (!job || !spec) { out.push({ id: jid, skip: 'no job or spec' }); continue; }
      await env.TAHKV.put(`job/${jid}/in/job.orig.json`, raw);
      await env.TAHKV.put(`job/${jid}/in/plans-spec.json`, spec);
      await env.TAHKV.put(`job/${jid}/in/job.json`, JSON.stringify({ ...job, plans_only: true, spec: 'plans-spec.json', ...(pages.length ? { plan_pages: pages } : {}) }));
      const err = await dispatch(env, jid);
      if (err) { await env.TAHKV.put(`job/${jid}/in/job.json`, raw); await env.TAHKV.delete(`job/${jid}/in/job.orig.json`); }
      out.push({ id: jid, jobSha: await sha(raw), err: err || null });
    }
    return json({ ok: true, out });
  }
  if (what === 'plans-state' && request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter(x => ID_RE.test(String(x))).slice(0, 40);
    return json({ ok: true, out: await Promise.all(ids.map(async (jid) => {
      const [job, res, model, row, run] = await Promise.all([env.TAHKV.get(`job/${jid}/in/job.json`), env.TAHKV.get(`job/${jid}/out/result.json`),
        env.TAHKV.get(`job/${jid}/out/model.glb`, 'arrayBuffer'), d.prepare('SELECT status, updated FROM tah_jobs WHERE id=?').bind(jid).first(), env.TAHKV.get(`job/${jid}/in/job.orig.json`)]);
      return { id: jid, running: !!run, status: row && row.status, updated: row && row.updated, jobSha: job && await sha(job), resultSha: res && await sha(res), modelSha: model && await sha(model),
        plans: await env.TAHKV.get(`job/${jid}/out/plans.json`, 'json'), review: !!(await env.TAHKV.get(`job/${jid}/planreview`)), off: !!(await env.TAHKV.get(`job/${jid}/planoff`)) };
    })) });
  }
  if (what === 'plans') {
    const { results } = await d.prepare("SELECT id, house, maker, co, status FROM tah_jobs WHERE status='published' ORDER BY ts DESC LIMIT 300").all();
    const out = [];
    for (const r of results) {
      const l = await env.TAHKV.get(`job/${r.id}/out/plans.json`, 'json');
      const run = !!(await env.TAHKV.get(`job/${r.id}/in/job.orig.json`));
      if (!(Array.isArray(l) && l.length) && !run) continue;
      const spec = await env.TAHKV.get(`job/${r.id}/out/spec.json`, 'json');
      out.push({ id: r.id, house: r.house, maker: r.maker, co: r.co, running: run, review: !!(await env.TAHKV.get(`job/${r.id}/planreview`)), off: !!(await env.TAHKV.get(`job/${r.id}/planoff`)),
        pages: spec && Array.isArray(spec.pages) ? spec.pages : null, pics: (l || []).map(x => ({ src: `/api/tah/admin/plan-img/${r.id}/${x.f}`, label: x.label, cropped: x.cropped ?? null })) });
    }
    return json({ ok: true, plans: out });
  }
  if (what === 'plans-approve' && request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!ID_RE.test(String(b.id || ''))) return fail(400, 'id', 'id');
    await env.TAHKV.delete(`job/${b.id}/planreview`); await env.TAHKV.delete(`job/${b.id}/planoff`);
    return json({ ok: true });
  }
  if (what === 'plan-img') {
    const jid = id, f = rest[0];
    const v = ID_RE.test(jid || '') && /^[\w.-]+\.(png|jpe?g)$/i.test(f || '') && await env.TAHKV.get(`job/${jid}/out/plans/${f}`, 'arrayBuffer');
    if (!v) return new Response('Not found', { status: 404 });
    return new Response(v, { headers: { 'content-type': /png$/i.test(f) ? 'image/png' : 'image/jpeg', 'cache-control': 'no-store' } });
  }
  if (what === 'checks') {   // tryahouse.com/check: url, grade, e-mail, the house built from it (Eva 28.12)
    await siteTables(env);
    const { results } = await d.prepare("SELECT s.id, s.ts, s.site, s.email, s.status, s.grade, s.chk, s.best, s.house, s.lang, j.house hname, j.status hstatus FROM tah_scan s LEFT JOIN tah_jobs j ON j.id=s.house WHERE s.kind='check' ORDER BY s.ts DESC LIMIT 300").all();
    return json({ ok: true, checks: results.map(r => { let c = null, b = null; try { c = JSON.parse(r.chk || 'null'); b = JSON.parse(r.best || 'null'); } catch {}
      return { id: r.id, ts: r.ts, site: r.site, email: r.email, status: r.status, grade: r.grade, lang: r.lang, blocked: !!(c && c.blocked), signals: c && c.signals, best: b && b.name, house: r.house ? { id: r.house, name: r.hname, status: r.hstatus } : null }; }) });
  }
  if (what === 'hv-client') return hvClient(env, id || '');
  if (what === 'hv-log') return new Response(await logText(env, new URL(request.url).searchParams.get('days')), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  if (what === 'import-hv' && request.method === 'POST') return importHv(env, h, await request.json().catch(() => ({})));
  if (/^(site-|prospect-email)/.test(what || '')) { const r = await adminSite(request, env, ctx, siteKit(buildMime), what, id, markProspect, h); if (r) return r; }
  if (what === 'request-img') return adminRequestImg(env, id || '');
  if (what === 'request-done' && request.method === 'POST') return json(await adminRequestDone(env, h, await request.json().catch(() => ({}))));
  // Eva opens a maker's dashboard as they see it (her Access login, not their e-mail)
  if (what === 'as') {
    const co = String(id || '').toLowerCase();
    if (!co || !(await d.prepare('SELECT 1 FROM tah_jobs WHERE co=? LIMIT 1').bind(co).first())) return fail(404, 'not_found', 'No such maker.');
    const owner = await d.prepare('SELECT lower(email) email FROM tah_jobs WHERE co=? ORDER BY ts LIMIT 1').bind(co).first();
    return handleDash(request, env, ctx, h, { co, email: owner ? owner.email : co, admin: true }, rest);
  }
  if (what === 'contacts') {
    const rows = await contacts(env);
    if (new URL(request.url).searchParams.get('csv')) return new Response('\ufeff' + csv(rows), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="tryahouse-contacts-${new Date().toISOString().slice(0, 10)}.csv"`, 'cache-control': 'no-store' } });
    return json({ ok: true, contacts: rows });
  }
  if (what === 'replied' && request.method === 'POST') {   // Eva: this maker answered — no more follow-ups
    const b = await request.json().catch(() => ({})); await contactTable(env);
    await d.prepare('UPDATE tah_contact SET replied=? WHERE email=?').bind(b.undo ? null : Date.now(), String(b.email || '').toLowerCase()).run();
    return json({ ok: true });
  }
  if (what === 'jobs') {
    const { results } = await d.prepare('SELECT id, ts, updated, maker, house, email, note, gross, files, status, reasons, runs, src FROM tah_jobs ORDER BY ts DESC LIMIT 200').all();
    return json({ ok: true, jobs: results.map(r => ({ ...r, files: JSON.parse(r.files || '[]'), reasons: JSON.parse(r.reasons || '[]') })) });
  }
  if (what === 'funnel') {
    const days = Math.min(365, Math.max(1, parseInt(new URL(request.url).searchParams.get('days') || '30', 10) || 30));
    const since = Date.now() - days * 864e5;
    await evTable(env);
    const [steps, fails, daily, refEv, refJobs] = await Promise.all([
      d.prepare('SELECT s, COUNT(DISTINCT v) n FROM tah_ev WHERE ts>? GROUP BY s').bind(since).all(),
      d.prepare("SELECT ts, d, country FROM tah_ev WHERE ts>? AND s='fail' ORDER BY ts DESC LIMIT 50").bind(since).all(),
      d.prepare("SELECT date(ts/1000,'unixepoch') day, s, COUNT(DISTINCT v) n FROM tah_ev WHERE ts>? GROUP BY day, s ORDER BY day").bind(since).all(),
      d.prepare("SELECT src, COUNT(DISTINCT v) visits, COUNT(DISTINCT CASE WHEN s='start' THEN v END) starts FROM tah_ev WHERE ts>? AND src IS NOT NULL GROUP BY src").bind(since).all(),
      d.prepare('SELECT src, COUNT(*) n FROM tah_jobs WHERE ts>? AND src IS NOT NULL GROUP BY src').bind(since).all(),
    ]);
    const refs = {};
    for (const r of refEv.results) refs[r.src] = { src: r.src, visits: r.visits, starts: r.starts, uploads: 0 };
    for (const r of refJobs.results) (refs[r.src] ??= { src: r.src, visits: 0, starts: 0, uploads: 0 }).uploads = r.n;
    return json({ ok: true, days, steps: Object.fromEntries(steps.results.map(r => [r.s, r.n])), fails: fails.results, daily: daily.results, refs: Object.values(refs).sort((a, b) => b.visits - a.visits) });
  }
  if (!ID_RE.test(id || '')) return fail(404, 'not_found', 'No such job.');
  if (what === 'job') {
    const row = await d.prepare('SELECT * FROM tah_jobs WHERE id=?').bind(id).first();
    if (!row) return fail(404, 'not_found', 'No such job.');
    const [result, checks, spec, outSpec, model] = await Promise.all([
      env.TAHKV.get(`job/${id}/out/result.json`, 'json'), env.TAHKV.get(`job/${id}/out/checks.json`, 'json'),
      env.TAHKV.get(`job/${id}/in/spec.json`, 'json'), env.TAHKV.get(`job/${id}/out/spec.json`, 'json'),
      env.TAHKV.get(`job/${id}/out/model.glb`, 'stream')]);
    if (model) model.cancel();
    return json({ ok: true, job: { ...row, files: JSON.parse(row.files || '[]'), reasons: JSON.parse(row.reasons || '[]') }, result, checks: checks || [], spec: spec || outSpec, specGiven: !!spec, model: !!model });
  }
  if (what === 'file') {
    const key = `job/${id}/${rest.join('/')}`;
    if (!/^job\/[a-z0-9]{8,12}\/(in|out)\/[^]+$/.test(key) || key.includes('..')) return fail(400, 'path', 'Bad path.');
    const v = await env.TAHKV.get(key, 'arrayBuffer');
    if (!v) return fail(404, 'not_found', 'No such file.');
    const ext = extOf(key);
    const type = { pdf: 'application/pdf', png: 'image/png', glb: 'model/gltf-binary', json: 'application/json', txt: 'text/plain; charset=utf-8' }[ext] || 'application/octet-stream';
    return new Response(v, { headers: { 'content-type': type, 'cache-control': 'no-store' } });
  }
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (what === 'rerun') {
    // optional corrected spec: the pipeline then skips the reader and only builds and checks
    let body = {}; try { body = await request.json(); } catch {}
    const job = await env.TAHKV.get(`job/${id}/in/job.json`, 'json');
    if (!job) return fail(404, 'not_found', 'No such job.');
    if (body.spec && typeof body.spec === 'object') { await env.TAHKV.put(`job/${id}/in/spec.json`, JSON.stringify(body.spec, null, 1)); job.spec = 'spec.json'; }
    else if (body.spec === null) { await env.TAHKV.delete(`job/${id}/in/spec.json`); delete job.spec; }
    await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify(job, null, 1));
    const err = await startJob(env, id);
    return err ? fail(502, 'dispatch', err) : json({ ok: true });
  }
  if (what === 'publish' || what === 'unpublish') {
    const row = await d.prepare('SELECT house, email, ip, status, okey FROM tah_jobs WHERE id=?').bind(id).first();
    if (!row) return fail(404, 'not_found', 'No such job.');
    if (what === 'publish' && !(await env.TAHKV.get(`job/${id}/out/model.glb`, 'stream'))) return fail(409, 'no_model', 'No model to publish.');
    await d.prepare('UPDATE tah_jobs SET status=?, updated=?, pub=CASE WHEN ?=1 THEN COALESCE(pub, ?) ELSE pub END WHERE id=?')
      .bind(what === 'publish' ? 'published' : 'ready', Date.now(), what === 'publish' ? 1 : 0, Date.now(), id).run();
    if (what === 'publish') { await liveIfPlan(d, id); ctx.waitUntil(mailMaker(env, 'ready', row, id)); }
    else await d.prepare('UPDATE tah_jobs SET paid=NULL WHERE id=?').bind(id).run();
    return json({ ok: true });
  }
  return fail(404, 'not_found', 'Unknown action.');
}

// ---- router ---------------------------------------------------------------------------------------
// what tahsite.js needs from here
const siteKit = (buildMime) => ({ db, newId, newKey, dispatch, startJob, gateStart: (e, id, o) => gateStart(e, id, o, buildMime), confirmLink, humanOk, ipKey, companyKey, houseKey, upsertContact, makerOf, planOf, ownerOk, tokenOk, cleanSite,
  HOLDS_FREE, TRUSTED_IP, mailMaker, mailMakerKind, mailLang: (e, email, co) => mailLang(e, helpers(buildMime), email, co),
  mailEva: (e, subject, text) => mailEva(e, buildMime, subject, text) });
const helpers = (buildMime) => ({ siteKit: () => siteKit(buildMime), db, companyKey, coOf, makerHtml, makerOf, setDomains, houseSlug, makeToken, readToken, hot, upsertContact,
  tokenOk, mailLang: (e, email, co) => mailLang(e, helpers(buildMime), email, co),
  mailEva: (e, subject, text) => mailEva(e, buildMime, subject, text) });
// daily cron (worker.js): follow-up mails to makers in their preview (off until TAH_FOLLOWUP = "on")
export async function tahDaily(env, buildMime) {
  await db(env);
  try { await expireProspects(env, helpers(buildMime)); } catch (e) { console.error('tah expire', e && e.message); }
  await followUps(env, helpers(buildMime));
  try { await weeklyRescan(env, siteKit(buildMime)); } catch (e) { console.error('tah rescan', e && e.message); }
  try { await releaseWaiting(env); } catch (e) { console.error('tah waiting', e && e.message); }
}
export async function handleTah(request, env, ctx, url, buildMime) {
  const p = url.pathname.replace(/^\/api\/tah\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const h = helpers(buildMime);   // for tahpay.js and tahcrm.js
  try {
    switch (p[0]) {
      case 'read': return await handleRead(request, env, ctx);
      case 'upload': return await handleUpload(request, env, ctx, buildMime);
      case 'job': return await handleStatus(env, p[1] || '');
      case 'model': return await handleModel(env, p[1] || '', request);
      case 'plan': return await handlePlan(env, p[1] || '', p[2] || '', request);
      case 'file': return await handleFile(request, env, p[1] || '', p.slice(2).join('/'));
      case 'done': return await handleDone(request, env, ctx, p[1] || '', buildMime);
      case 'admin': return await handleAdmin(request, env, ctx, p.slice(1), buildMime);
      case 'ev': return await handleEv(request, env, ctx, buildMime);
      case 'house': return await handleHouse(request, env, p[1] || '');
      case 'add': return await handleAdd(request, env, ctx, p[1] || '', buildMime);
      case 'inquiry': return await handleInquiry(request, env, ctx, p[1] || '', buildMime);
      case 'checkout': return await handleCheckout(request, env, h);
      case 'stripe': return await handleStripeHook(request, env, ctx, h);
      case 'login': return await handleLogin(request, env, ctx, h);
      case 'session': return await handleSession(request, env);
      case 'account': return await handleAccount(request, env, h);
      case 'portal': return await handlePortal(request, env, h);
      case 'maker': return await handleMaker(env, p[1] || '');
      case 'thumb': {   // a picture of the house for the dashboard (drawn there once, see tahdash.js)
        const id = String(p[1] || '').replace(/\.jpg$/, '');
        if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such picture.');
        const v = await env.TAHKV.get(`job/${id}/out/thumb.jpg`, 'arrayBuffer');
        if (!v) return fail(404, 'not_found', 'No such picture.');
        return new Response(v, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
      }
      case 'dash': {   // the maker's dashboard (Bearer session)
        const a = request.headers.get('authorization') || '';
        const email = a.startsWith('Bearer ') ? await readToken(env, 's', a.slice(7)) : null;
        const co = email && await coOf(env, h, email);
        if (!co) return fail(401, 'signin', 'Please sign in.');
        return await handleDash(request, env, ctx, h, { email: email.toLowerCase(), co, admin: false }, p.slice(1));
      }
      case 'unsub': return await handleUnsub(request, env, h);
      case 'o': return await handleOpen(env, p[1] || '');
      case 'domains': return await handleDomains(request, env, h);
      case 'instructions': return await handleInstructions(request, env, ctx, h);
      case 'prospect': return await handleProspect(request, env, ctx, h, p.slice(1), (req) => handleUpload(req, env, ctx, buildMime));
      case 'claim': return await handleClaim(request, env, ctx, h, p[1] || '');
      case 'scan': return await handleScan(request, env, ctx, siteKit(buildMime), p.slice(1));
      case 'confirm': return await handleConfirm(env, p[1] || '', request, buildMime);
      case 'contact': return await handleContact(request, env, buildMime);
      case 'sitecheck': return await handleSiteCheck(request, env, ctx, buildMime);
      case 'crm': return p[2] === 'callback' && ['hubspot', 'pipedrive'].includes(p[1]) ? await crmCallback(env, p[1], request) : fail(404, 'not_found', 'Not found.');
      case 'plot': return await handlePlot(env, p[1], p[2], request);
      case 'prop': return await publicProp(request, env, ctx, h, p[1], p[2], pricingOf, optsOf, brandWith, (e, sub, txt) => mailEva(e, buildMime, sub, txt));
    }
  } catch (e) {
    console.error('tah', e && e.stack || e);
    if (p[0] === 'admin') return fail(500, 'server', String(e && e.message || e).slice(0, 300));   // Eva sees why (behind Access)
    return fail(500, 'server', 'Something went wrong.');
  }
  return fail(404, 'not_found', 'Unknown endpoint.');
}
