// Try a House: offers the maker sends, the buyer's copy of an inquiry, and inquiries into the maker's own systems (Eva 17.12).
//
// Offers (tah_prop): the maker puts a house together in the configurator (from nothing, or from a buyer's inquiry), adds
// lines (a discount, anything else), a message and a date; the buyer gets a mail from the maker with a link to
// tryahouse.com/p/<id>: the maker's brand, the house in 3D and AR, the lines and the total, PDF (print) and "Accept".
// The maker hears when the offer is first opened and when it is accepted. No payment here.
//
// Inquiries: the buyer gets a copy (choices, prices, a link to their house); the maker can send them to more addresses
// and to a webhook (POST JSON, header x-tryahouse-secret).
import { mail, langOk } from './tahmail.js';
import { crmInquiry, crmWon } from './tahlink.js';

const DAY = 864e5;
const SITE = 'https://tryahouse.com';
const MAKER_FROM = 'hello@tryahouse.com';
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, message) => json({ ok: false, error, message }, status);
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ').slice(0, max).trim();
const line = (v, n = 200) => clean(v, n).replace(/\s+/g, ' ');
const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
const escH = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const num = (v) => { if (v === '' || v == null) return null; const n = Math.round(Number(String(v).replace(/[\s\u00a0']/g, '').replace(',', '.')) * 100) / 100; return Number.isFinite(n) && Math.abs(n) < 1e9 ? n : null; };
const LOCALE = { en: 'en-GB', et: 'et-EE', fi: 'fi-FI', sv: 'sv-SE', no: 'nb-NO', de: 'de-DE' };
export const money = (n, cur, lang) => { try { return new Intl.NumberFormat(LOCALE[langOk(lang)], { style: 'currency', currency: cur || 'EUR', maximumFractionDigits: 0 }).format(n); } catch { return Math.round(n) + ' ' + (cur || 'EUR'); } };

let done = false;
export async function propTables(env) {
  if (done) return;
  const d = env.HVLOG;
  await d.exec('CREATE TABLE IF NOT EXISTS tah_prop (id TEXT PRIMARY KEY, co TEXT, job TEXT, ts INTEGER, updated INTEGER, status TEXT, by TEXT, inq TEXT, name TEXT, email TEXT, lang TEXT, cfg TEXT, rows TEXT, base REAL, ask INTEGER, lines TEXT, message TEXT, valid TEXT, sent INTEGER, viewed INTEGER, accepted INTEGER)');
  const cols = (await d.prepare('PRAGMA table_info(tah_inq)').all()).results.map(c => c.name);
  for (const c of ['link', 'lang']) if (!cols.includes(c)) await d.exec(`ALTER TABLE tah_inq ADD COLUMN ${c} TEXT`);
  done = true;
}

// rows from the configurator: [label, value, price text]; the total line is shown separately
const cleanRows = (rows) => (Array.isArray(rows) ? rows : []).slice(0, 40).map(r => [line(r && r[0], 60), line(r && r[1], 200), line(r && r[2], 60)]).filter(r => r[0]);
const cleanLines = (ls) => (Array.isArray(ls) ? ls : []).slice(0, 20).map(l => ({ text: line(l && l.text, 120), price: num(l && l.price) })).filter(l => l.text);
const totalOf = (p) => (p.base || 0) + JSON.parse(p.lines || '[]').reduce((s, l) => s + (l.price || 0), 0);

// ---- dashboard: /api/tah/dash/prop… -----------------------------------------------------------------------------------
export async function dashProp(request, env, ctx, h, d, who, what, a, body, pricingOf, optsOf) {
  await propTables(env);
  const { co, email } = who;
  const get = async (id) => /^[a-z0-9]{12}$/.test(id || '') && await d.prepare('SELECT * FROM tah_prop WHERE id=? AND co=?').bind(id, co).first();
  if (what === 'props') {
    const { results } = await d.prepare('SELECT p.*, j.house FROM tah_prop p LEFT JOIN tah_jobs j ON j.id=p.job WHERE p.co=? ORDER BY p.updated DESC LIMIT 200').bind(co).all();
    return json({ ok: true, props: results.map(view) });
  }
  if (what === 'prop-new') {   // from nothing (a house) or from an inquiry (its house, buyer and choices)
    const b = await body();
    let job = clean(b.job, 12), inq = null;
    if (b.inq) {
      inq = await d.prepare('SELECT * FROM tah_inq WHERE id=? AND co=?').bind(clean(b.inq, 12), co).first();
      if (!inq) return fail(404, 'not_found', 'No such inquiry.');
      job = inq.job;
    }
    const house = await d.prepare("SELECT id, house FROM tah_jobs WHERE id=? AND co=? AND status='published'").bind(job, co).first();
    if (!house) return fail(404, 'not_found', 'Choose a published house.');
    const id = rnd(12), now = Date.now();
    const cfg = inq && inq.link ? (String(inq.link).match(/#h\d[^#]*$/) || [''])[0] : '';
    await d.prepare('INSERT INTO tah_prop (id, co, job, ts, updated, status, by, inq, name, email, lang, cfg, rows, lines, valid) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(id, co, job, now, now, 'draft', email, inq ? inq.id : null, inq ? inq.name : '', inq ? inq.email : '', langOk((inq && inq.lang) || b.lang || 'en'), cfg,
        inq ? inq.rows : '[]', '[]', new Date(now + 30 * DAY).toISOString().slice(0, 10)).run();
    return json({ ok: true, id });
  }
  const p = await get(a);
  if (!p) return fail(404, 'not_found', 'No such offer.');
  if (what === 'prop' && request.method === 'GET') return json({ ok: true, prop: view(p) });
  if (what === 'prop-save' || what === 'prop-send') {
    const b = await body();
    const v = {
      name: line(b.name, 120), email: line(b.email, 200).toLowerCase(), lang: langOk(b.lang), cfg: clean(b.cfg, 400).replace(/[^#\w\-.~%]/g, ''),
      rows: JSON.stringify(cleanRows(b.rows)), base: num(b.base), ask: Math.max(0, Math.min(99, parseInt(b.ask, 10) || 0)),
      lines: JSON.stringify(cleanLines(b.lines)), message: clean(b.message, 3000), valid: /^\d{4}-\d{2}-\d{2}$/.test(b.valid || '') ? b.valid : null,
    };
    await d.prepare('UPDATE tah_prop SET name=?, email=?, lang=?, cfg=?, rows=?, base=?, ask=?, lines=?, message=?, valid=?, updated=? WHERE id=?')
      .bind(v.name, v.email, v.lang, v.cfg, v.rows, v.base, v.ask, v.lines, v.message, v.valid, Date.now(), p.id).run();
    if (what === 'prop-save') return json({ ok: true });
    if (!EMAIL_RE.test(v.email)) return fail(400, 'email', 'Add the buyer’s e-mail address.');
    if (!env.MAKER_EMAIL) return fail(503, 'not_configured', 'Sending is not set up.');
    const job = await d.prepare('SELECT id, house, maker FROM tah_jobs WHERE id=?').bind(p.job).first();
    const maker = await makerName(env, d, co, job, optsOf);
    const m = mail(v.lang, 'offer', { maker, house: job.house, name: v.name, href: `${SITE}/p/${p.id}`,
      extraText: v.message ? '\n\n' + v.message : '', extraHtml: v.message ? '<br><br>' + escH(v.message).replace(/\n/g, '<br>') : '' });
    try {
      await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: maker }, to: v.email, replyTo: email, subject: m.subject, text: m.text, html: m.html });
    } catch (e) { console.error('tah offer', e && (e.code || e.message)); return fail(502, 'send', 'Could not send. Please try again.'); }
    await d.prepare("UPDATE tah_prop SET status=CASE WHEN status='accepted' THEN status ELSE 'sent' END, sent=? WHERE id=?").bind(Date.now(), p.id).run();
    return json({ ok: true, link: `${SITE}/p/${p.id}` });
  }
  if (what === 'prop-del') { await d.prepare('DELETE FROM tah_prop WHERE id=?').bind(p.id).run(); return json({ ok: true }); }
  return null;
}
export function view(p) {
  let rows = [], lines = []; try { rows = JSON.parse(p.rows || '[]'); lines = JSON.parse(p.lines || '[]'); } catch {}
  return { id: p.id, job: p.job, house: p.house, status: p.status, ts: p.ts, updated: p.updated, inq: p.inq, name: p.name, email: p.email, lang: p.lang,
    cfg: p.cfg, rows, base: p.base, ask: p.ask, lines, message: p.message, valid: p.valid, sent: p.sent, viewed: p.viewed, accepted: p.accepted, total: totalOf(p) };
}
async function makerName(env, d, co, job, optsOf) {
  const res = job && await env.TAHKV.get(`job/${job.id || ''}/out/result.json`, 'json').catch(() => null);
  return (res && res.brand && res.brand.name) || (job && job.maker) || co;
}

// ---- the buyer's page: GET /api/tah/prop/<id>, POST /api/tah/prop/<id>/accept ---------------------------------------------
export async function publicProp(request, env, ctx, h, id, what, pricingOf, optsOf, brandWith, mailEva) {
  await propTables(env);
  if (!/^[a-z0-9]{12}$/.test(id || '')) return fail(404, 'not_found', 'No such offer.');
  const d = await h.db(env);
  const p = await d.prepare('SELECT * FROM tah_prop WHERE id=?').bind(id).first();
  if (!p || p.status === 'draft' && !new URL(request.url).searchParams.get('x')) return fail(404, 'not_found', 'No such offer.');
  const job = await d.prepare('SELECT id, house, maker, website, email, co FROM tah_jobs WHERE id=?').bind(p.job).first();
  if (!job) return fail(404, 'not_found', 'No such offer.');
  const opts = await optsOf(env, p.co), res = (await env.TAHKV.get(`job/${job.id}/out/result.json`, 'json')) || {};
  const brand = brandWith(res.brand, opts), maker = (brand && brand.name) || job.maker;
  const pr = pricingOf(opts);
  const preview = !!new URL(request.url).searchParams.get('x');
  if (what === 'accept' && request.method === 'POST') {
    if (preview) return json({ ok: true });
    if (!p.accepted) {
      await d.prepare("UPDATE tah_prop SET status='accepted', accepted=? WHERE id=?").bind(Date.now(), id).run();
      const total = money(totalOf(p), pr.cur, p.lang);
      ctx.waitUntil(notifyMaker(env, d, p, job, 'offerYes', { buyer: p.name || p.email, house: job.house, total }));
      ctx.waitUntil(crmWon(env, p.co, { inq: p.inq, name: p.name, email: p.email, house: job.house, link: `${SITE}/p/${id}`, value: totalOf(p) || null, currency: pr.cur }, (co, x, name) => crmBroken(env, p.by, name)).catch(e => console.error('tah crm won', e && e.message)));
      ctx.waitUntil(hook(env, opts, { event: 'offer.accepted', offer: `${SITE}/p/${id}`, house: job.house, buyer: { name: p.name, email: p.email }, total: totalOf(p), currency: pr.cur, ts: Date.now() }));
      ctx.waitUntil(mailEva(env, `Try a House: PAKKUMINE AKTSEPTEERITUD – ${maker}, ${job.house}`, `${maker} pakkumine (${total}) võeti vastu.\n${SITE}/p/${id}`));
    }
    return json({ ok: true });
  }
  if (!preview && !p.viewed) {   // the first time the buyer opens it: the maker hears at once
    await d.prepare("UPDATE tah_prop SET viewed=?, status=CASE WHEN status='sent' THEN 'viewed' ELSE status END WHERE id=?").bind(Date.now(), id).run();
    ctx.waitUntil(notifyMaker(env, d, p, job, 'offerSeen', { buyer: p.name || p.email, house: job.house }));
  }
  let rows = [], lines = []; try { rows = JSON.parse(p.rows || '[]'); lines = JSON.parse(p.lines || '[]'); } catch {}
  return json({ ok: true, id, lang: p.lang, house: job.house, job: job.id, maker, brand, site: job.website || '', cfg: p.cfg || '', name: p.name,
    rows, base: p.base, ask: p.ask, lines, total: totalOf(p), cur: pr.cur, vat: pr.vat, message: p.message, valid: p.valid,
    accepted: p.accepted || null, by: p.by });
}
async function notifyMaker(env, d, p, job, kind, v) {
  if (!env.MAKER_EMAIL || !EMAIL_RE.test(p.by || '')) return;
  const t = await d.prepare('SELECT lang FROM tah_team WHERE email=?').bind(p.by).first();
  const m = mail((t && t.lang) || 'en', kind, { ...v, href: `${SITE}/account/#offers` });
  try { await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to: p.by, subject: m.subject, text: m.text, html: m.html }); }
  catch (e) { console.error('tah offer notify', e && (e.code || e.message)); }
}

// one e-mail to the maker when their CRM link breaks (the dashboard shows it in red too)
export async function crmBroken(env, to, name) {
  if (!env.MAKER_EMAIL || !EMAIL_RE.test(to || '')) return;
  const t = await env.HVLOG.prepare('SELECT lang FROM tah_team WHERE email=?').bind(to).first().catch(() => null);
  const m = mail((t && t.lang) || 'en', 'crmBroken', { crm: name, href: `${SITE}/account/#inquiries` });
  await env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to, subject: m.subject, text: m.text, html: m.html }).catch(e => console.error('tah crm mail', e && (e.code || e.message)));
}

// ---- inquiries: the buyer's copy, more addresses, the webhook --------------------------------------------------------------
export async function afterInquiry(env, ctx, opts, q) {
  const tasks = [];
  // the buyer's copy, in the language of the page they used; replies go to the maker
  if (env.MAKER_EMAIL && EMAIL_RE.test(q.email || '')) {
    const rowsT = q.rows.map(r => `${r[0]}: ${r[1]}${r[2] ? ' – ' + r[2] : ''}`).join('\n');
    const rowsH = '<br><br>' + q.rows.map(r => `<span style="color:#6A6E70">${escH(r[0])}:</span> ${escH(r[1])}${r[2] ? ` <b style="font-weight:500">${escH(r[2])}</b>` : ''}`).join('<br>');
    const m = mail(q.lang, 'copy', { maker: q.maker, house: q.house, href: q.link, extraText: '\n\n' + rowsT, extraHtml: rowsH });
    tasks.push(env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: q.maker }, to: q.email, replyTo: q.makerEmail, subject: m.subject, text: m.text, html: m.html })
      .catch(e => console.error('tah copy', e && (e.code || e.message))));
  }
  // the same inquiry to more of the maker's addresses
  const inq = (opts && opts.inq) || {};
  for (const to of (inq.cc || []).filter(e => EMAIL_RE.test(e))) {
    if (!env.MAKER_EMAIL) break;
    tasks.push(env.MAKER_EMAIL.send({ from: { email: MAKER_FROM, name: 'Try a House' }, to, ...(EMAIL_RE.test(q.email || '') ? { replyTo: q.email } : {}),
      subject: q.subject, text: q.text, ...(q.attachments && q.attachments.length ? { attachments: q.attachments } : {}) }).catch(e => console.error('tah cc', e && (e.code || e.message))));
  }
  // HubSpot / Pipedrive, when the maker has connected them
  if (q.co) tasks.push(crmInquiry(env, q.co, q, (co, p, name) => crmBroken(env, q.makerEmail, name)).catch(e => console.error('tah crm inq', e && e.message)));
  tasks.push(hook(env, opts, { event: 'inquiry', house: q.house, link: q.link, buyer: { name: q.name, email: q.email, phone: q.phone },
    plot: q.plot, stage: q.stage, timing: q.timing, message: q.info, choices: q.rows.map(r => ({ label: r[0], value: r[1], price: r[2] || null })), photos: q.photos, ts: Date.now() }));
  ctx.waitUntil(Promise.all(tasks));
}
async function hook(env, opts, payload) {
  const inq = (opts && opts.inq) || {};
  if (!/^https:\/\//.test(inq.hook || '')) return;
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 8000);
    await fetch(inq.hook, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'TryAHouse-Webhook/1', 'x-tryahouse-secret': inq.secret || '' }, body: JSON.stringify(payload), signal: c.signal });
    clearTimeout(t);
  } catch (e) { console.error('tah hook', e && e.message); }
}
// the dashboard's settings for inquiries: more addresses and a webhook
export function cleanInq(b, cur) {
  const cc = [...new Set((Array.isArray(b.cc) ? b.cc : String(b.cc || '').split(/[\s,;]+/)).map(e => String(e).trim().toLowerCase()).filter(e => EMAIL_RE.test(e)))].slice(0, 5);
  const hookUrl = /^https:\/\/[^\s]{4,400}$/.test(b.hook || '') ? b.hook : '';
  return { cc, hook: hookUrl, secret: (cur && cur.secret) || rnd(24) };
}
