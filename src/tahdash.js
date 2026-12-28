// Try a House: the maker's dashboard (tryahouse.com/account/) and Eva's overview (tryahouse.com/admin/), Eva 11.12.
//
//  Maker   GET  /api/tah/dash/home            everything the dashboard shows, in one call (Bearer session)
//          POST /api/tah/dash/live            {id, on}   a house on / off the website, within the plan
//          POST /api/tah/dash/opts            {opts}     what buyers can choose (all the company's houses) + brand
//          POST /api/tah/dash/team            {email}    add to the team: a sign-in link by e-mail
//          POST /api/tah/dash/team-remove     {email}
//          POST /api/tah/dash/request         form: text, link, scope, house, image → Eva's "Option requests"
//          POST /api/tah/dash/thumb/<id>      image/jpeg: the dashboard draws a picture of a house that has none
//          POST /api/tah/dash/seen            inquiries read
//          GET  /api/tah/dash/photo/<iid>/<n> a buyer's plot photo
//  Eva     GET  /api/tah/admin/overview       KPIs, review queue, follow-ups, funnel, "Made with", makers
//          GET  /api/tah/admin/requests  ·  POST /api/tah/admin/request-done {id, undo}
//          /api/tah/admin/as/<co>/<dash path> the maker's dashboard as Eva sees it (Cloudflare Access, no maker e-mail)
//
// Who belongs to a company (Eva 11.12): an address on the company's own domain gets in by itself; anyone else
// (Gmail too) only when someone in the team adds them. If the first house came from a Gmail address, that address
// is the company and everyone else is added. Table tah_team keeps who joined how, and who was removed.
import { dashSite, dashSiteAction } from './tahsite.js';
import { propTables, dashProp, cleanInq, view as propView } from './tahprop.js';
import { crmState, crmConnect, crmOff } from './tahlink.js';
import { mail, LANGS } from './tahmail.js';
import { makerLangs, setMakerLangs, prospectCols } from './tahprosp.js';
import { PLANS, snippet, iframeSnippet } from './tahpay.js';

const SITE = 'https://tryahouse.com';
const DAY = 864e5;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, message) => json({ ok: false, error, message }, status);
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, max).trim();
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const ID_RE = /^[a-z0-9]{8,12}$/;
const TRIAL_DAYS = 7;

let done = false;
export async function dashTables(env) {
  if (done) return;
  const d = env.HVLOG;
  await d.exec('CREATE TABLE IF NOT EXISTS tah_team (email TEXT PRIMARY KEY, co TEXT, how TEXT, by TEXT, ts INTEGER, last INTEGER, removed INTEGER)');
  await d.exec('CREATE TABLE IF NOT EXISTS tah_inq (id TEXT PRIMARY KEY, ts INTEGER, job TEXT, co TEXT, house TEXT, name TEXT, email TEXT, phone TEXT, rows TEXT, plot TEXT, stage TEXT, timing TEXT, info TEXT, photos INTEGER, seen INTEGER)');
  await d.exec('CREATE TABLE IF NOT EXISTS tah_optreq (id TEXT PRIMARY KEY, ts INTEGER, co TEXT, email TEXT, text TEXT, link TEXT, scope TEXT, house TEXT, img TEXT, status TEXT, done INTEGER)');
  await d.exec('CREATE TABLE IF NOT EXISTS tah_maker (co TEXT PRIMARY KEY, slug TEXT UNIQUE, domains TEXT, ts INTEGER)');
  const add = async (t, cs) => {
    const cols = (await d.prepare(`PRAGMA table_info(${t})`).all()).results.map(c => c.name);
    for (const c of cs) { const [name, type = 'TEXT'] = c.split(' '); if (!cols.includes(name)) await d.exec(`ALTER TABLE ${t} ADD COLUMN ${name} ${type}`); }
  };
  await add('tah_maker', ['opts', 'seen_host', 'seen_ts INTEGER']);
  await add('tah_jobs', ['off INTEGER', 'opts']);
  done = true;
}
const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

// ---- who is signed in, and for which company ------------------------------------------------------------------------
// null = this address may not sign in (removed from the team)
export async function coOf(env, h, email) {
  await dashTables(env);
  const e = String(email || '').toLowerCase();
  const t = await env.HVLOG.prepare('SELECT co, removed FROM tah_team WHERE email=?').bind(e).first();
  if (t) return t.removed ? null : t.co;
  return h.companyKey(e);
}
// every signed-in call: the team list knows when each person was last here (and how they joined)
async function touch(env, h, email, co) {
  const e = email.toLowerCase(), own = h.companyKey(e) === co;
  await env.HVLOG.prepare(`INSERT INTO tah_team (email, co, how, ts, last) VALUES (?,?,?,?,?)
    ON CONFLICT(email) DO UPDATE SET last=excluded.last`).bind(e, co, own ? 'domain' : 'invite', Date.now(), Date.now()).run();
}

// ---- the maker's choices (tah_maker.opts) ------------------------------------------------------------------------------
// { off: {group: [ids]}, hide: [groups], noCustom: [groups], own: {group: [{hex, name}]}, brand: {use, accent, ink} }
const GROUPS = ['facadeMat', 'facadeColor', 'roofMat', 'roofColor', 'frame', 'muntins', 'fascia', 'door', 'garage', 'deck'];
const HEX = /^#[0-9A-Fa-f]{6}$/;
function cleanOpts(o) {
  o = o && typeof o === 'object' ? o : {};
  const ids = (v) => Array.isArray(v) ? [...new Set(v.map(x => clean(x, 30)).filter(Boolean))].slice(0, 60) : [];
  const out = { off: {}, hide: ids(o.hide).filter(g => GROUPS.includes(g)), noCustom: ids(o.noCustom).filter(g => GROUPS.includes(g)), own: {} };
  for (const g of GROUPS) {
    const off = ids(o.off && o.off[g]); if (off.length) out.off[g] = off;
    const own = Array.isArray(o.own && o.own[g]) ? o.own[g].filter(c => c && HEX.test(c.hex)).slice(0, 20).map(c => ({ hex: c.hex.toUpperCase(), name: clean(c.name, 40) || c.hex.toUpperCase() })) : [];
    if (own.length) out.own[g] = own;
  }
  if (o.brand && typeof o.brand === 'object') {
    const b = {}; if (typeof o.brand.use === 'boolean') b.use = o.brand.use;
    for (const k of ['accent', 'ink']) if (HEX.test(o.brand[k] || '')) b[k] = o.brand[k].toUpperCase();
    if (Object.keys(b).length) out.brand = b;
  }
  return out;
}
// ---- prices and add-ons (Eva 17.12): only the maker's own numbers; the configurator only adds them up ---------------------------
// per house (tah_jobs.prices): { on, base, opt: {group: {optionId: price}}, extras: [{id, name, price, type: 'always'|'check'|'one', group}] }
// per company (tah_maker.opts.price): { cur, vat: 'incl'|'excl'|'hide' }
export const CURRENCIES = ['EUR', 'USD', 'GBP', 'SEK', 'NOK', 'DKK', 'CHF', 'PLN', 'CZK', 'AUD', 'NZD', 'CAD'];
const money = (v) => { if (v === '' || v == null) return null; const n = Math.round(Number(String(v).replace(/[\s\u00a0']/g, '').replace(',', '.')) * 100) / 100; return Number.isFinite(n) && n >= 0 && n < 1e9 ? n : null; };
export function cleanExtra(x, i) {
  const type = ['always', 'check', 'one'].includes(x && x.type) ? x.type : 'check';
  const name = clean(x && x.name, 80); if (!name) return null;
  return { id: clean(x.id, 12) || ('x' + Date.now().toString(36) + i), name, price: money(x.price), type, ...(type === 'one' ? { group: clean(x.group, 60) || name } : {}) };
}
export function cleanPrices(p) {
  p = p && typeof p === 'object' ? p : {};
  const opt = {};
  for (const g of GROUPS) {
    const m = p.opt && p.opt[g]; if (!m || typeof m !== 'object') continue;
    const o = {}; for (const [id, v] of Object.entries(m).slice(0, 80)) { const n = money(v); if (n != null) o[clean(id, 30)] = n; }
    if (Object.keys(o).length) opt[g] = o;
  }
  const extras = (Array.isArray(p.extras) ? p.extras : []).slice(0, 40).map(cleanExtra).filter(Boolean);
  return { on: p.on === true, base: money(p.base), opt, extras };
}
export const pricingOf = (opts) => { const x = (opts && opts.price) || {}; return { cur: CURRENCIES.includes(x.cur) ? x.cur : 'EUR', vat: ['incl', 'excl', 'hide'].includes(x.vat) ? x.vat : 'incl' }; };
// what the buyer's page gets: nothing when prices are off and there are no add-ons
export function pricesFor(json, opts) {
  let p = null; try { p = json ? JSON.parse(json) : null; } catch {}
  if (!p || (!p.on && !(p.extras || []).length)) return undefined;
  return { on: !!p.on, base: p.base, opt: p.on ? p.opt || {} : {}, extras: (p.extras || []).map(x => p.on ? x : { ...x, price: null }), ...pricingOf(opts) };
}
export async function optsOf(env, co) {
  await dashTables(env);
  const m = await env.HVLOG.prepare('SELECT opts FROM tah_maker WHERE co=?').bind(co).first();
  try { return m && m.opts ? JSON.parse(m.opts) : null; } catch { return null; }
}
// what buyers can choose on one house: the house's own choices (off, hide, noCustom), or the company's default
// (the last house the maker published = the start for new houses); own colours are one palette for the company
export function choicesFor(mopts, jobJson) {
  let j = null; try { j = jobJson ? JSON.parse(jobJson) : null; } catch {}
  const src = j || mopts || {};
  const out = { off: src.off || {}, hide: src.hide || [], noCustom: src.noCustom || [] };
  if (mopts && mopts.own) out.own = mopts.own;
  return out;
}
// the brand a house page uses: what the pipeline read from the maker's site, with the maker's own changes
export function brandWith(brand, opts) {
  const b = opts && opts.brand;
  if (!b) return brand && brand.use !== false ? brand : null;
  if (b.use === false) return null;
  if (!brand && !b.accent && !b.ink) return null;
  const out = { ...(brand || {}), use: true, colors: { ...((brand && brand.colors) || {}) } };
  if (b.accent) out.colors.accent = b.accent;
  if (b.ink) out.colors.ink = b.ink;
  return out;
}

// ---- inquiries: kept for the maker's dashboard (we are their processor: DPA) -----------------------------------------------
export async function saveInquiry(env, row, q, photos) {
  await dashTables(env);
  const id = rnd(10);
  await env.HVLOG.prepare('INSERT INTO tah_inq (id, ts, job, co, house, name, email, phone, rows, plot, stage, timing, info, photos, link, lang) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, Date.now(), row.id, row.co, row.house, q.name || '', q.email || '', q.phone || '', JSON.stringify(q.rows || []), q.plot || '', q.stage || '', q.timing || '', q.info || '', photos.length, q.link || '', q.lang || '').run();
  let i = 0;
  for (const p of photos) await env.TAHKV.put(`inq/${id}/${i++}`, p.bytes, { metadata: { type: p.type }, expirationTtl: 400 * 86400 });
  return id;
}

// ---- "Installed on yourcompany.com · seen today": the embed tells us where it runs ------------------------------------------
export async function seenOn(env, slug, referer) {
  let host = ''; try { host = new URL(referer).hostname.toLowerCase(); } catch { return; }
  if (!host || host === 'tryahouse.com' || host.endsWith('.tryahouse.com')) return;
  await dashTables(env);
  await env.HVLOG.prepare('UPDATE tah_maker SET seen_host=?, seen_ts=? WHERE slug=? AND (seen_ts IS NULL OR seen_ts<? OR seen_host<>?)')
    .bind(host, Date.now(), slug, Date.now() - 36e5, host).run();
}
// tryahouse.com/e/<slug>.js: the one line the maker pastes. Puts the houses (an iframe) where the line is.
export function embedJs(slug) {
  return `(function(){var s=document.currentScript;if(!s)return;var w=document.createElement('div');w.className='tryahouse';
var f=document.createElement('iframe');f.src='${SITE}/m/${slug}/';f.title='Our houses in 3D';f.loading='lazy';
f.allow='xr-spatial-tracking; fullscreen; clipboard-write';f.style.cssText='width:100%;height:85vh;min-height:560px;border:0;display:block';
var p=document.createElement('p');p.style.cssText='margin:6px 0 0;font:12px/1.4 sans-serif;text-align:right';
var a=document.createElement('a');a.href='${SITE}/?ref=${slug}';a.target='_blank';a.rel='noopener';a.textContent='Made with Try a House';p.appendChild(a);
w.appendChild(f);w.appendChild(p);s.parentNode.insertBefore(w,s.nextSibling);
if(!window.__tahEv){window.__tahEv=1;window.addEventListener('message',function(e){if(e.origin!=='${SITE}'||!e.data||e.data.type!=='tah-ev')return;var d=e.data,x={event:d.event,house:d.house},q={house:d.house};
if(d.value!=null){x.value=q.value=d.value;x.currency=q.currency=d.currency;}(window.dataLayer=window.dataLayer||[]).push(x);
if(typeof window.fbq==='function'){if(d.event==='tah_inquiry_sent')window.fbq('track','Lead',q);else window.fbq('trackCustom',d.event,q);}});}})();`;
}

// ---- numbers ---------------------------------------------------------------------------------------------------------------------
const STEP = { 'h-open': 'visitors', 'h-design': 'designed', 'h-ar': 'ar' };
async function evCounts(d, co, since, until) {
  const per = {}, tot = { visitors: 0, designed: 0, ar: 0 };
  const sub = 'SELECT id FROM tah_jobs WHERE co=?';
  const [a, b] = await Promise.all([
    d.prepare(`SELECT d, s, COUNT(DISTINCT v) n FROM tah_ev WHERE ts>? AND ts<=? AND s IN ('h-open','h-design','h-ar') AND d IN (${sub}) GROUP BY d, s`).bind(since, until, co).all(),
    d.prepare(`SELECT s, COUNT(DISTINCT v) n FROM tah_ev WHERE ts>? AND ts<=? AND s IN ('h-open','h-design','h-ar') AND d IN (${sub}) GROUP BY s`).bind(since, until, co).all(),
  ]);
  for (const r of a.results) (per[r.d] ??= { visitors: 0, designed: 0, ar: 0 })[STEP[r.s]] = r.n;
  for (const r of b.results) tot[STEP[r.s]] = r.n;
  return { per, tot };
}
const price = (plan) => { const p = PLANS[plan.houses]; if (!p) return ''; const y = plan.period === 'y'; return `€${((y ? p.y : p.m) / 100).toLocaleString('en-US')} a ${y ? 'year' : 'month'}`; };
async function planRow(d, co, email) {
  try { return await d.prepare("SELECT houses, period, status, ends FROM tah_acct WHERE (co=? OR email=?) ORDER BY CASE WHEN status IN ('active','trialing','past_due') THEN 0 ELSE 1 END, updated DESC LIMIT 1").bind(co, email || '').first(); }
  catch { return null; }
}
const activePlan = (p) => p && ['active', 'trialing', 'past_due'].includes(p.status) ? p : null;

async function houseRows(env, d, co, plan, had) {
  const { results } = await d.prepare("SELECT id, house, maker, status, pub, paid, off, ts, gross, website, opts, fromweb, prices FROM tah_jobs WHERE co=? AND status NOT IN ('replaced','gone') ORDER BY ts").bind(co).all();
  const now = Date.now(), out = [];
  for (const r of results) {
    const res = (await env.TAHKV.get(`job/${r.id}/out/result.json`, 'json')) || {};
    const a = (res.checks && res.checks.area) || {}, area = a.drawing_gross || a.model_gross || r.gross || null;
    let state, label;
    if (r.status === 'published') {
      if (r.paid) { state = 'live'; label = 'Live'; }
      else if (plan) { state = 'off'; label = 'Not on website'; }
      else if (had) { state = 'ended'; label = 'Plan ended'; }
      else { state = 'preview'; label = 'Ready'; }
    } else if (r.status === 'review' && res.review_kind === 'maker') { state = 'fix'; label = 'Almost ready'; }
    else if (r.status === 'extra') { state = 'extra'; label = plan ? 'In the works' : 'Needs a plan'; }
    else { state = 'work'; label = 'In the works'; }
    const fix = state === 'fix' && Array.isArray(res.maker_fix) ? res.maker_fix.map(f => clean(f && (f.text || f), 300)).filter(Boolean) : [];
    out.push({ id: r.id, house: r.house, maker: r.maker, area: area ? Math.round(area) : null, state, label, ts: r.ts,
      days: null,
      fix, thumb: !!(await env.TAHKV.get(`job/${r.id}/out/thumb.jpg`, 'stream').then(s => { if (s) s.cancel(); return s; })),
      plans: (((await env.TAHKV.get(`job/${r.id}/out/plans.json`, 'json')) || []).length) || 0, planOff: !!(await env.TAHKV.get(`job/${r.id}/planoff`)), planReview: !!(await env.TAHKV.get(`job/${r.id}/planreview`)),
      brand: res.brand || null, website: r.website || '', own: r.opts || null, web: r.fromweb === 1, prices: (() => { try { return r.prices ? JSON.parse(r.prices) : null; } catch { return null; } })() });
  }
  return out;
}

async function home(env, h, co, email) {
  const d = await h.db(env); await dashTables(env);
  const pr = await planRow(d, co, email), plan = activePlan(pr);
  const houses = await houseRows(env, d, co, plan, !!pr && !plan);
  const opts0 = await optsOf(env, co);
  const now = Date.now();
  const [cur, prev] = await Promise.all([evCounts(d, co, now - 30 * DAY, now), evCounts(d, co, now - 60 * DAY, now - 30 * DAY)]);
  const inqN = await d.prepare('SELECT job, COUNT(*) n FROM tah_inq WHERE co=? AND ts>? GROUP BY job').bind(co, now - 30 * DAY).all();
  const inqBy = Object.fromEntries(inqN.results.map(r => [r.job, r.n]));
  const inqTot = inqN.results.reduce((a, r) => a + r.n, 0);
  const inqPrev = (await d.prepare('SELECT COUNT(*) n FROM tah_inq WHERE co=? AND ts>? AND ts<=?').bind(co, now - 60 * DAY, now - 30 * DAY).first()).n;
  const fresh = (await d.prepare('SELECT COUNT(*) n FROM tah_inq WHERE co=? AND seen IS NULL').bind(co).first()).n;
  const week = (await d.prepare('SELECT COUNT(*) n FROM tah_inq WHERE co=? AND ts>?').bind(co, now - 7 * DAY).first()).n;
  for (const x of houses) { x.choices = choicesFor(opts0, x.own); delete x.own; delete x.choices.own; }
  for (const x of houses) Object.assign(x, cur.per[x.id] || { visitors: 0, designed: 0, ar: 0 }, { inquiries: inqBy[x.id] || 0 });
  await propTables(env);
  const { results: inq } = await d.prepare('SELECT id, ts, job, house, name, email, phone, rows, plot, stage, timing, info, photos, seen, link FROM tah_inq WHERE co=? ORDER BY ts DESC LIMIT 200').bind(co).all();
  const m = await h.makerOf(env, co);
  const mk = await d.prepare('SELECT opts, seen_host, seen_ts FROM tah_maker WHERE co=?').bind(co).first();
  let opts = null; try { opts = mk && mk.opts ? JSON.parse(mk.opts) : null; } catch {}
  const { results: team } = await d.prepare('SELECT email, how, by, ts, last, removed FROM tah_team WHERE co=? AND removed IS NULL ORDER BY ts').bind(co).all();
  const first = await d.prepare("SELECT lower(email) email FROM tah_jobs WHERE co=? AND email IS NOT NULL ORDER BY ts LIMIT 1").bind(co).first();
  const { results: reqs } = await d.prepare('SELECT id, ts, text, scope, house, status, done FROM tah_optreq WHERE co=? ORDER BY ts DESC LIMIT 20').bind(co).all();
  const brand = houses.map(x => x.brand).filter(Boolean).pop() || null;
  const name = (brand && brand.name) || (houses[houses.length - 1] || {}).maker || co;
  const domain = co.includes('@') ? ((houses.find(x => x.website) || {}).website || '').split('/')[0] : co;
  const live = houses.filter(x => x.state === 'live');
  const page = `${SITE}/m/${m.slug}/`;
  return {
    ok: true, email, co, freeMail: co.includes('@'), company: { name, domain, brand, logo: brand && (brand.logo || (brand.logo_svg ? 'svg' : '')) || '' },
    plan: plan ? { houses: plan.houses, period: plan.period, status: plan.status, ends: plan.ends, price: price(plan) } : null,
    stats: { ...cur.tot, inquiries: inqTot, prev: { ...prev.tot, inquiries: inqPrev }, fresh, week },
    houses: houses.map(({ brand, website, ...x }) => x),
    inquiries: inq.map(r => ({ ...r, rows: JSON.parse(r.rows || '[]') })),
    site: { slug: m.slug, page, snippet: snippet(m.slug), iframe: iframeSnippet(m.slug), domains: m.domains,
      seen: mk && mk.seen_host ? { host: mk.seen_host, ts: mk.seen_ts } : null,
      links: live.map(r => ({ id: r.id, house: r.house, url: page + '#' + h.houseSlug(r.house) })) },
    opts: opts || {},
    team: team.map(t => ({ ...t, first: first && t.email === first.email })),
    firstUploader: first ? first.email : null,
    requests: reqs,
  };
}

// ---- router ----------------------------------------------------------------------------------------------------------------
// who: { email, co, admin }
export async function handleDash(request, env, ctx, h, who, parts) {
  const d = await h.db(env); await dashTables(env);
  const [what, a, b] = parts;
  const { co, email } = who;
  if (!who.admin) await touch(env, h, email, co);
  const body = async () => { try { return await request.json(); } catch { return {}; } };
  const own = async (id) => ID_RE.test(id || '') && await d.prepare('SELECT id, co, house, status, paid FROM tah_jobs WHERE id=? AND co=?').bind(id, co).first();

  if (what === 'home') {
    const out = await home(env, h, co, email);
    // languages: the buyers' (the company's, first = default) and this person's own for the dashboard and mails
    try {
      out.langs = await makerLangs(env, h, co);
      const t = await d.prepare('SELECT lang FROM tah_team WHERE email=?').bind(String(email).toLowerCase()).first();
      out.mylang = (t && t.lang) || null;
    } catch (e) { console.error('tah dash langs', e && e.message); }
    try { out.web = await dashSite(env, h.siteKit(), d, co); } catch (e) { console.error('tah dash site', e && e.message); }   // "From your website"
    try {   // offers the company has made (Eva 17.12)
      await propTables(env);
      const { results } = await d.prepare('SELECT p.*, j.house FROM tah_prop p LEFT JOIN tah_jobs j ON j.id=p.job WHERE p.co=? ORDER BY p.updated DESC LIMIT 200').bind(co).all();
      out.props = results.map(propView);
      out.inqSet = ((await optsOf(env, co)) || {}).inq || null;
      out.crm = await crmState(env, co);
    } catch (e) { console.error('tah dash props', e && e.message); }
    return json(out);
  }
  // "Show floor plan to buyers" per house (Eva 28.12), on unless switched off
  if (what === 'plan-show' && request.method === 'POST') {
    const row = await own(a); if (!row) return fail(404, 'not_found', 'No such house.');
    const b = await body();
    if (b.on === false) await env.TAHKV.put(`job/${row.id}/planoff`, '1'); else await env.TAHKV.delete(`job/${row.id}/planoff`);
    return json({ ok: true, on: b.on !== false });
  }
  // offers (tahprop.js)
  if (/^prop/.test(what || '')) { const r = await dashProp(request, env, ctx, h, d, who, what, a, body, pricingOf, optsOf); if (r) return r; }
  // HubSpot / Pipedrive (tahlink.js)
  if (what === 'crm-connect' && request.method === 'POST') { const b = await body(); return crmConnect(env, co, String(b.p || '')); }
  if (what === 'crm-off' && request.method === 'POST') { const b = await body(); return crmOff(env, co, String(b.p || '')); }
  // inquiries: more addresses, a webhook
  if (what === 'inq-settings' && request.method === 'POST') {
    await h.makerOf(env, co);
    const cur = (await optsOf(env, co)) || {};
    cur.inq = cleanInq(await body(), cur.inq);
    await d.prepare('UPDATE tah_maker SET opts=? WHERE co=?').bind(JSON.stringify(cur), co).run();
    return json({ ok: true, inq: cur.inq });
  }
  if (/^site-/.test(what || '') && request.method === 'POST') {
    const r = await dashSiteAction(request, env, ctx, h.siteKit(), d, who, what, await body());
    if (r) return r;
  }
  if (what === 'langs' && request.method === 'POST') {   // which languages buyers get (several possible, the first is the default)
    const x = await body(), list = await setMakerLangs(env, h, co, x.langs);
    return list ? json({ ok: true, langs: list }) : fail(400, 'langs', 'Choose at least one language.');
  }
  if (what === 'mylang' && request.method === 'POST') {   // this person's dashboard and mail language
    const x = await body(), l = LANGS.includes(x.lang) ? x.lang : null;
    if (!l) return fail(400, 'lang', 'Unknown language.');
    await prospectCols(env);
    if (!who.admin) await d.prepare('UPDATE tah_team SET lang=? WHERE email=?').bind(l, String(email).toLowerCase()).run();
    return json({ ok: true, lang: l });
  }
  if (what === 'photo') {
    const r = await d.prepare('SELECT id FROM tah_inq WHERE id=? AND co=?').bind(a || '', co).first();
    if (!r) return fail(404, 'not_found', 'No such photo.');
    const v = await env.TAHKV.getWithMetadata(`inq/${r.id}/${parseInt(b, 10) || 0}`, 'arrayBuffer');
    if (!v.value) return fail(404, 'not_found', 'No such photo.');
    return new Response(v.value, { headers: { 'content-type': (v.metadata && v.metadata.type) || 'image/jpeg', 'cache-control': 'private, max-age=3600' } });
  }
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (what === 'seen') { if (!who.admin) await d.prepare('UPDATE tah_inq SET seen=? WHERE co=? AND seen IS NULL').bind(Date.now(), co).run(); return json({ ok: true }); }
  if (what === 'thumb') {
    const row = await own(a); if (!row) return fail(404, 'not_found', 'No such house.');
    const buf = await request.arrayBuffer();
    if (buf.byteLength < 2000 || buf.byteLength > 600000) return fail(400, 'size', 'Bad picture.');
    const v = new Uint8Array(buf); if (!(v[0] === 0xFF && v[1] === 0xD8)) return fail(400, 'type', 'JPEG only.');
    await env.TAHKV.put(`job/${row.id}/out/thumb.jpg`, buf);
    return json({ ok: true });
  }
  if (what === 'live') {
    const x = await body(), row = await own(x.id); if (!row) return fail(404, 'not_found', 'No such house.');
    if (!x.on) { await d.prepare('UPDATE tah_jobs SET paid=NULL, off=1 WHERE id=?').bind(row.id).run(); return json({ ok: true }); }
    if (row.status !== 'published') return fail(409, 'not_ready', 'This house is not ready yet.');
    const plan = activePlan(await planRow(d, co, email));
    if (!plan) return json({ ok: false, error: 'plan', go: `/go/?h=${row.id}` }, 402);
    const used = (await d.prepare('SELECT COUNT(*) n FROM tah_jobs WHERE co=? AND paid=1 AND id<>?').bind(co, row.id).first()).n;
    if (used >= plan.houses) return json({ ok: false, error: 'full', message: `Your plan has room for ${plan.houses} houses. Switch one off, or choose a bigger plan.` }, 409);
    await d.prepare('UPDATE tah_jobs SET paid=1, off=NULL WHERE id=?').bind(row.id).run();
    return json({ ok: true });
  }
  if (what === 'opts') {
    const x = await body();
    await h.makerOf(env, co);
    const cur = (await optsOf(env, co)) || {};
    if (x.brand !== undefined) {   // Brand page
      const b = cleanOpts({ brand: x.brand }).brand; if (b) cur.brand = b; else delete cur.brand;
      await d.prepare('UPDATE tah_maker SET opts=? WHERE co=?').bind(JSON.stringify(cur), co).run();
      return json({ ok: true, opts: cur });
    }
    // Options page: one house. Houses that still follow the company default keep what they show now;
    // this house's choices become the default for houses that come later.
    const row = await own(x.id); if (!row) return fail(404, 'not_found', 'No such house.');
    if (x.opts && x.opts.prices) await d.prepare('UPDATE tah_jobs SET prices=? WHERE id=?').bind(JSON.stringify(cleanPrices(x.opts.prices)), row.id).run();
    if (x.opts && x.opts.pricing) cur.price = pricingOf({ price: x.opts.pricing });
    const o = cleanOpts(x.opts), mine = { off: o.off, hide: o.hide, noCustom: o.noCustom };
    const was = JSON.stringify({ off: cur.off || {}, hide: cur.hide || [], noCustom: cur.noCustom || [] });
    await d.prepare('UPDATE tah_jobs SET opts=? WHERE co=? AND opts IS NULL AND id<>?').bind(was, co, row.id).run();
    await d.prepare('UPDATE tah_jobs SET opts=? WHERE id=?').bind(JSON.stringify(mine), row.id).run();
    const next = { ...cur, ...mine }; if (Object.keys(o.own).length) next.own = o.own; else delete next.own;
    await d.prepare('UPDATE tah_maker SET opts=? WHERE co=?').bind(JSON.stringify(next), co).run();
    const pr = await d.prepare('SELECT prices FROM tah_jobs WHERE id=?').bind(row.id).first();
    return json({ ok: true, opts: next, choices: mine, prices: pr && pr.prices ? JSON.parse(pr.prices) : null });
  }
  // an add-on to every house of the company (same name: left as it is) — 50 houses, one click
  if (what === 'extra-all') {
    const x = cleanExtra((await body()).extra, 0); if (!x) return fail(400, 'name', 'Add a name.');
    const { results } = await d.prepare("SELECT id, prices FROM tah_jobs WHERE co=? AND status NOT IN ('gone','replaced')").bind(co).all();
    let n = 0;
    for (const r of results) {
      let p = {}; try { p = r.prices ? JSON.parse(r.prices) : {}; } catch {}
      p.extras = Array.isArray(p.extras) ? p.extras : [];
      if (p.extras.some(e => e.name.toLowerCase() === x.name.toLowerCase())) continue;
      p.extras.push({ ...x }); await d.prepare('UPDATE tah_jobs SET prices=? WHERE id=?').bind(JSON.stringify(cleanPrices(p)), r.id).run(); n++;
    }
    return json({ ok: true, added: n });
  }
  if (what === 'team') {
    const x = await body(), e = String(x.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(e)) return fail(400, 'email', 'Please check the e-mail address.');
    const t = await d.prepare('SELECT co, removed FROM tah_team WHERE email=?').bind(e).first();
    if (t && !t.removed && t.co !== co) return fail(409, 'taken', 'This address already belongs to another company.');
    if (!t && h.companyKey(e) !== e && h.companyKey(e) !== co && (await d.prepare('SELECT 1 FROM tah_jobs WHERE co=? LIMIT 1').bind(h.companyKey(e)).first()))
      return fail(409, 'taken', 'This address already belongs to another company.');
    await d.prepare(`INSERT INTO tah_team (email, co, how, by, ts) VALUES (?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET co=excluded.co, how=excluded.how, by=excluded.by, ts=excluded.ts, removed=NULL, last=NULL`)
      .bind(e, co, h.companyKey(e) === co ? 'domain' : 'invite', who.admin ? 'Try a House' : email, Date.now()).run();
    if (env.MAKER_EMAIL) {
      const link = `${SITE}/account/#t=${await h.makeToken(env, 'l', e, 7 * DAY)}`;
      const from = who.admin ? 'Try a House' : email;
      const m = mail(await h.mailLang(env, email, co), 'team', { from: from.replace(/[<>&"]/g, ''), href: link });
      ctx.waitUntil(env.MAKER_EMAIL.send({ from: { email: 'hello@tryahouse.com', name: 'Try a House' }, to: e, ...(who.admin ? {} : { replyTo: email }),
        subject: m.subject, text: m.text, html: m.html,
      }).catch(err => console.error('tah team mail', err && (err.code || err.message))));
    }
    return json({ ok: true });
  }
  if (what === 'team-remove') {
    const x = await body(), e = String(x.email || '').trim().toLowerCase();
    if (e === String(email).toLowerCase()) return fail(400, 'self', 'You can’t remove yourself.');
    if (e === co) return fail(400, 'owner', 'This address is the company account.');
    await d.prepare('UPDATE tah_team SET removed=? WHERE email=? AND co=?').bind(Date.now(), e, co).run();
    return json({ ok: true });
  }
  if (what === 'request') {
    let form; try { form = await request.formData(); } catch { return fail(400, 'form', 'Could not read the form.'); }
    const text = clean(form.get('text'), 2000), link = clean(form.get('link'), 500);
    const img = form.get('image');
    if (!text && !link && !(img && typeof img === 'object' && img.size)) return fail(400, 'empty', 'Tell us what buyers should be able to choose.');
    const id = rnd(10), house = await own(clean(form.get('house'), 12));
    let key = null;
    if (img && typeof img === 'object' && img.size && img.size < 10 * 1048576 && /^image\//.test(img.type || '')) {
      key = `optreq/${id}`; await env.TAHKV.put(key, await img.arrayBuffer(), { metadata: { type: img.type } });
    }
    const scope = house ? 'house' : 'all';   // the house page it was asked from
    await d.prepare('INSERT INTO tah_optreq (id, ts, co, email, text, link, scope, house, img, status) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(id, Date.now(), co, who.admin ? 'eva' : email, text, link, scope, house ? house.house : '', key, 'new').run();
    if (!who.admin) ctx.waitUntil(h.mailEva(env, `Try a House: valiku soov – ${co}`,
      `${email} (${co}) soovib uut valikut${house ? ` (maja ${house.house})` : ''}:\n\n${text}${link ? '\n\n' + link : ''}${key ? '\n\n(pilt kaasas)' : ''}\n\nhttps://tryahouse.com/admin/#requests`));
    return json({ ok: true });
  }
  return fail(404, 'not_found', 'Unknown action.');
}

// ---- Eva -----------------------------------------------------------------------------------------------------------------------
export async function adminOverview(env, h, followList) {
  const d = await h.db(env); await dashTables(env);
  const now = Date.now(), since = now - 30 * DAY;
  let accts = []; try { accts = (await d.prepare("SELECT co, email, houses, period, status, ends, ts, updated FROM tah_acct").all()).results; } catch {}
  const paying = accts.filter(a => ['active', 'past_due'].includes(a.status));
  const trialing = accts.filter(a => a.status === 'trialing');
  const mrr = paying.reduce((s, a) => { const p = PLANS[a.houses]; return s + (p ? (a.period === 'y' ? p.y / 12 : p.m) : 0); }, 0) / 100;
  const mrrWeek = paying.filter(a => a.ts > now - 7 * DAY).reduce((s, a) => { const p = PLANS[a.houses]; return s + (p ? (a.period === 'y' ? p.y / 12 : p.m) : 0); }, 0) / 100;
  const mix = {}; for (const a of paying) mix[a.houses] = (mix[a.houses] || 0) + 1;
  const payCo = new Set(paying.map(a => a.co));
  const { results: jobs } = await d.prepare("SELECT id, co, maker, house, email, status, pub, paid, ts, updated, src, website, reasons FROM tah_jobs WHERE status<>'replaced' AND (ip IS NULL OR ip<>'token') ORDER BY ts").all();
  // makers: one row per company
  const cos = new Map();
  for (const j of jobs) j.co = j.co || h.companyKey(j.email) || 'unknown';   // the oldest jobs have no company
  for (const j of jobs) {
    const c = cos.get(j.co) || { co: j.co, name: j.maker, domain: j.co.includes('@') ? (j.website || '').split('/')[0] : j.co, first: j.ts, src: j.src, jobs: [] };
    c.name = j.maker || c.name; c.jobs.push(j); cos.set(j.co, c);
  }
  const trialOf = (co) => trialing.find(a => a.co === co);
  const trials = [...cos.values()].filter(c => trialOf(c.co));
  const endSoon = trialing.filter(a => a.ends && a.ends - now < 2 * DAY).length;
  const waitingCard = [...cos.values()].filter(c => !payCo.has(c.co) && !trialOf(c.co) && !accts.some(a => a.co === c.co) && c.jobs.some(j => j.status === 'published')).length;
  // trial → paid: trials that started 7–37 days ago (so they have ended), how many are paying now
  const ended = accts.filter(a => a.ts > since - 7 * DAY && a.ts < now - 7 * DAY);
  const conv = ended.length ? Math.round(100 * ended.filter(a => ['active', 'past_due'].includes(a.status)).length / ended.length) : null;
  // review queue
  const queue = [];
  for (const j of jobs.filter(j => j.status === 'review')) {
    const res = (await env.TAHKV.get(`job/${j.id}/out/result.json`, 'json')) || {};
    let why = ''; try { why = (JSON.parse(j.reasons || '[]')[0]) || ''; } catch {}
    if (res.review_kind === 'maker' && Array.isArray(res.maker_fix) && res.maker_fix[0]) why = clean(res.maker_fix[0].text || res.maker_fix[0], 120);
    queue.push({ id: j.id, house: j.house, maker: j.maker, why, who: res.review_kind === 'maker' ? 'maker' : 'ours', since: j.updated || j.ts });
  }
  queue.sort((a, b) => a.since - b.since);
  const ours = queue.filter(q => q.who === 'ours');
  // events per company, 30 days
  const { results: ev } = await d.prepare(`SELECT j.co co, e.s s, COUNT(DISTINCT e.v) n FROM tah_ev e JOIN tah_jobs j ON e.d=j.id
    WHERE e.ts>? AND e.s IN ('h-open','h-design','h-ar') GROUP BY j.co, e.s`).bind(since).all();
  const evBy = {}; for (const r of ev) (evBy[r.co] ??= {})[STEP[r.s]] = r.n;
  const { results: iq } = await d.prepare('SELECT co, COUNT(*) n FROM tah_inq WHERE ts>? GROUP BY co').bind(since).all();
  const iqBy = Object.fromEntries(iq.map(r => [r.co, r.n]));
  // where the company came from: "Made with" link, or the referrer of the visit that uploaded
  const { results: refs } = await d.prepare(`SELECT e.d d, (SELECT x.ref FROM tah_ev x WHERE x.v=e.v AND x.ref<>'' ORDER BY x.ts LIMIT 1) ref FROM tah_ev e WHERE e.s='ok'`).all().catch(() => ({ results: [] }));
  const refOf = {}; for (const r of refs) if (r.ref) refOf[r.d] = r.ref;
  const { results: mk } = await d.prepare('SELECT co, slug, domains FROM tah_maker').all();
  const slugCo = Object.fromEntries(mk.map(m => [m.slug, m]));
  const nice = (ref) => { const r = String(ref || '').toLowerCase(); if (!r) return 'Direct'; if (r.includes('linkedin')) return 'LinkedIn'; if (r.includes('google')) return 'Google'; if (r.includes('facebook') || r.includes('fb.')) return 'Facebook'; return r.replace(/^www\./, ''); };
  const cameFrom = (c) => {
    if (c.src && c.src !== 'demo') { const m = slugCo[c.src]; return '“Made with” · ' + (m ? (cos.get(m.co) || {}).name || m.co : c.src); }
    if (c.src === 'demo') return 'Demo';
    const j = c.jobs.find(j => refOf[j.id]); return nice(j && refOf[j.id]);
  };
  const makers = [...cos.values()].map(c => {
    const a = paying.find(a => a.co === c.co), e = evBy[c.co] || {};
    const t = trialOf(c.co), gone = !a && !t && accts.some(x => x.co === c.co);
    const status = a ? 'paid' : t ? 'trial' : gone ? 'ended' : c.jobs.some(j => j.status === 'published') ? 'card' : 'work';
    return { co: c.co, name: c.name, domain: c.domain, status, days: t && t.ends ? Math.max(0, Math.ceil((t.ends - now) / DAY)) : null,
      plan: a ? a.houses : t ? t.houses : null, live: c.jobs.filter(j => j.paid).length, visitors: e.visitors || 0, designed: e.designed || 0, ar: e.ar || 0,
      inquiries: iqBy[c.co] || 0, from: cameFrom(c), first: c.first };
  }).sort((x, y) => (y.status === 'paid') - (x.status === 'paid') || y.visitors - x.visitors || y.first - x.first);
  // funnel, 30 days
  const step = async (s) => (await d.prepare('SELECT COUNT(DISTINCT v) n FROM tah_ev WHERE ts>? AND s=?').bind(since, s).first()).n;
  const [homeV, startV, arV] = await Promise.all([step('home'), step('start'), step('h-ar')]);
  const ready = jobs.filter(j => j.pub && Number(j.pub) > since).length;
  const paidNew = accts.filter(a => a.ts > since).length;
  // "Made with" visitors (?ref=slug)
  const { results: rv } = await d.prepare('SELECT src, COUNT(DISTINCT v) n FROM tah_ev WHERE ts>? AND src IS NOT NULL GROUP BY src ORDER BY n DESC LIMIT 8').bind(since).all();
  const made = rv.map(r => { const m = slugCo[r.src]; let dom = r.src; try { dom = m ? (JSON.parse(m.domains || '[]').find(x => !x.startsWith('www.')) || m.co) : r.src; } catch {} return { src: r.src, name: dom, n: r.n }; });
  const { results: reqs } = await d.prepare("SELECT COUNT(*) n FROM tah_optreq WHERE status='new'").all();
  return {
    ok: true, now,
    kpi: { mrr, mrrWeek, paying: paying.length, mix, trials: trials.length, endSoon, waitingCard, conv, waiting: ours.length, oldest: ours[0] ? ours[0].since : null },
    queue, follow: await followList(env), followOn: env.TAH_FOLLOWUP === 'on',
    funnel: [['Homepage visits', homeV], ['Started upload', startV], ['House ready', ready], ['Opened in AR', arV], ['Added a card', paidNew]],
    made, makers, requests: reqs[0] ? reqs[0].n : 0,
  };
}
export async function adminRequests(env, h) {
  const d = await h.db(env); await dashTables(env);
  const { results } = await d.prepare('SELECT r.*, (SELECT maker FROM tah_jobs j WHERE j.co=r.co ORDER BY ts DESC LIMIT 1) maker FROM tah_optreq r ORDER BY (status=\'new\') DESC, ts DESC LIMIT 200').all();
  return { ok: true, requests: results };
}
export async function adminRequestDone(env, h, b) {
  const d = await h.db(env); await dashTables(env);
  await d.prepare('UPDATE tah_optreq SET status=?, done=? WHERE id=?').bind(b.undo ? 'new' : 'done', b.undo ? null : Date.now(), String(b.id || '')).run();
  return { ok: true };
}
export async function adminRequestImg(env, id) {
  const v = await env.TAHKV.getWithMetadata(`optreq/${String(id).replace(/[^a-z0-9]/g, '')}`, 'arrayBuffer');
  if (!v.value) return new Response('Not found', { status: 404 });
  return new Response(v.value, { headers: { 'content-type': (v.metadata && v.metadata.type) || 'image/jpeg', 'cache-control': 'no-store' } });
}
