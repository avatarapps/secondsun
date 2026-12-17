// Try a House: prospect houses and the claim (Eva 16.12).
//
// The drawings chat (jooniste chat) builds a maker's own house from their public drawings (token upload) and marks it a
// prospect: a private page in the maker's brand and language, with "Put it on your website — 7 days free".
//   POST /api/tah/prospect            (x-tah-token) {id, maker, website, lang, email} → {ok, id, link}
//        or multipart = the upload form + prospect fields (one step: drawings and prospect together)
//   POST /api/tah/prospect/<id>/sent  (x-tah-token) the first mail went out
//   GET  /api/tah/prospect/<id>       (x-tah-token) where it stands
// The maker claims it:
//   POST /api/tah/claim/<id> {email}  → a mail with a link (24 h); the house is not moved yet
//   POST /api/tah/claim/<id> {t}      → the house moves to that company (choices and brand with it), a 30-day session back;
//                                       the page then shows the plans (the trial with a card, as before)
// An unclaimed prospect is deleted 30 days after it was made (daily cron). Eva: admin → Prospects; AR opened = hot mail.
import { mail, langOk, LANGS } from './tahmail.js';

const SITE = 'https://tryahouse.com';
const DAY = 864e5, KEEP_DAYS = 30;
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const ID_RE = /^[a-z0-9]{8,12}$/;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, message) => json({ ok: false, error, message }, status);
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, max).trim();

let cols = false;
export async function prospectCols(env) {
  if (cols) return;
  for (const [t, cs] of [['tah_jobs', ['prospect INTEGER', 'lang', 'sent INTEGER', 'claimed INTEGER', 'claim_email']], ['tah_maker', ['langs']], ['tah_team', ['lang']]]) {
    let have = [];
    try { have = (await env.HVLOG.prepare(`PRAGMA table_info(${t})`).all()).results.map(c => c.name); } catch { continue; }
    if (!have.length) continue;   // the table is made elsewhere; columns come on the next run
    for (const c of cs) { const [name, type = 'TEXT'] = c.split(' '); if (!have.includes(name)) await env.HVLOG.exec(`ALTER TABLE ${t} ADD COLUMN ${name} ${type}`); }
  }
  cols = true;
}

// ---- languages ---------------------------------------------------------------------------------------------------------
// <html lang> → ours ("nb", "nn", "no" → no; "de-AT" → de; anything else → en)
export const toLang = (x) => { const l = String(x || '').toLowerCase().slice(0, 2); return l === 'nb' || l === 'nn' ? 'no' : langOk(l); };
async function siteLang(website) {
  if (!website) return null;
  try {
    const u = /^https?:/.test(website) ? website : 'https://' + website;
    const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TryAHouse/1.0)' }, redirect: 'follow', cf: { cacheTtl: 86400 } });
    const head = (await r.text()).slice(0, 4000);
    const m = head.match(/<html[^>]*\blang=["']?([a-zA-Z-]{2,8})/i);
    return m ? toLang(m[1]) : null;
  } catch { return null; }
}
// the maker's languages for buyers: [default, …]. Not set yet: their website's language (looked up once), else English.
export async function makerLangs(env, h, co) {
  await prospectCols(env);
  const m = await h.makerOf(env, co);
  const row = await env.HVLOG.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(co).first();
  let list = []; try { list = JSON.parse((row && row.langs) || '[]'); } catch {}
  list = list.filter(l => LANGS.includes(l));
  if (list.length) return list;
  const j = await env.HVLOG.prepare("SELECT lang, website FROM tah_jobs WHERE co=? ORDER BY (lang IS NULL), ts DESC LIMIT 1").bind(co).first();
  const l = (j && j.lang && langOk(j.lang)) || (await siteLang(j && j.website)) || (co.includes('@') ? null : await siteLang(co)) || 'en';
  await env.HVLOG.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([l]), m.co).run();
  return [l];
}
export async function setMakerLangs(env, h, co, list) {
  await prospectCols(env); await h.makerOf(env, co);
  const clean = [...new Set((Array.isArray(list) ? list : []).filter(l => LANGS.includes(l)))].slice(0, LANGS.length);
  if (!clean.length) return null;
  await env.HVLOG.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify(clean), co).run();
  return clean;
}
// which language a mail to this person goes in: their own dashboard choice, else the company's first language
export async function mailLang(env, h, email, co) {
  try {
    await prospectCols(env);
    const t = email && await env.HVLOG.prepare('SELECT lang FROM tah_team WHERE email=?').bind(String(email).toLowerCase()).first();
    if (t && t.lang) return langOk(t.lang);
    if (co) return (await makerLangs(env, h, co))[0];
  } catch (e) { console.error('tah mailLang', e && e.message); }
  return 'en';
}

// ---- the drawings chat: make a prospect ---------------------------------------------------------------------------------
const cleanSite = (v) => clean(v, 200).replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
export async function markProspect(env, h, id, b) {
  const d = await h.db(env); await prospectCols(env);
  const row = await d.prepare('SELECT id, maker, email, website FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such house.');
  // the maker's address is optional (Eva 17.12: no guessing): without it the company is the website's domain
  let email = clean(b.email, 200).toLowerCase() || row.email || '';
  if (email && !EMAIL_RE.test(email)) return fail(400, 'email', 'Check the maker’s e-mail address.');
  const lang = toLang(b.lang || 'en'), maker = clean(b.maker, 120) || row.maker, website = cleanSite(b.website) || row.website || '';
  const dom = website.split('/')[0].replace(/^www\./, '');
  if (!email && !dom) return fail(400, 'email', 'Add the maker’s e-mail address or website.');
  const co = email ? h.companyKey(email) : dom;
  await d.prepare('UPDATE tah_jobs SET prospect=1, lang=?, email=?, co=?, maker=?, website=? WHERE id=?').bind(lang, email, co, maker, website || null, id).run();
  // the maker's page speaks their language from the start (unless they already chose)
  const m = await h.makerOf(env, co), cur = await d.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(m.co).first();
  if (!cur || !cur.langs) await d.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([lang]), m.co).run();
  return json({ ok: true, id, link: `${SITE}/h/${id}`, lang, expires: new Date(Date.now() + KEEP_DAYS * DAY).toISOString().slice(0, 10) });
}
export async function handleProspect(request, env, ctx, h, parts, upload) {
  if (!h.tokenOk(request, env)) return fail(401, 'unauthorized', 'Bad or missing x-tah-token.');
  const [id, what] = parts;
  const d = await h.db(env); await prospectCols(env);
  if (!id) {
    if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
    if ((request.headers.get('content-type') || '').includes('multipart/')) {
      // one step: the upload form (token) + maker, website, lang, email
      const form = await request.clone().formData();
      const r = await (await upload(request)).json();
      if (!r.ok) return json(r, 400);
      return markProspect(env, h, r.id, { maker: form.get('maker'), website: form.get('site') || form.get('web'), lang: form.get('lang'), email: form.get('email') });
    }
    const b = await request.json().catch(() => ({}));
    if (!ID_RE.test(String(b.id || ''))) return fail(400, 'id', 'Upload the drawings with the token first and send that id.');
    return markProspect(env, h, String(b.id), b);
  }
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such house.');
  if (what === 'sent' && request.method === 'POST') {
    await d.prepare('UPDATE tah_jobs SET sent=COALESCE(sent, ?) WHERE id=? AND prospect IS NOT NULL').bind(Date.now(), id).run();
    return json({ ok: true });
  }
  const row = await d.prepare('SELECT id, maker, house, status, prospect, lang, sent, claimed, ts FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such house.');
  const ev = await d.prepare("SELECT s, COUNT(*) n, MIN(ts) first FROM tah_ev WHERE d=? AND s IN ('h-open','h-ar') GROUP BY s").bind(id).all();
  const e = Object.fromEntries(ev.results.map(r => [r.s, r]));
  return json({ ok: true, ...row, link: `${SITE}/h/${id}`, opens: e['h-open'] ? e['h-open'].n : 0, ar: e['h-ar'] ? e['h-ar'].n : 0 });
}

// ---- the maker claims the house --------------------------------------------------------------------------------------
export async function handleClaim(request, env, ctx, h, id) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (!ID_RE.test(id)) return fail(404, 'not_found', 'No such house.');
  const d = await h.db(env); await prospectCols(env);
  const row = await d.prepare('SELECT * FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row || row.status === 'gone') return fail(404, 'not_found', 'No such house.');
  const b = await request.json().catch(() => ({}));
  const lang = langOk(b.lang || row.lang || 'en');
  // step 2: the link from the mail
  if (b.t) {
    const email = await h.readToken(env, 'c' + id, b.t);
    if (!email) return fail(401, 'expired', 'This link has expired. Ask for a new one.');
    if (row.prospect) {
      const co = await h.coOf(env, h, email) || h.companyKey(email);
      await d.prepare("UPDATE tah_jobs SET prospect=NULL, claimed=?, claim_email=?, email=?, co=?, ip='claim' WHERE id=?").bind(Date.now(), email, email, co, id).run();
      // every other house we made for the same maker goes with it (Homeview demos: several houses per maker)
      if (row.co && row.co !== co) await d.prepare("UPDATE tah_jobs SET prospect=NULL, claimed=?, claim_email=?, email=?, co=?, ip='claim' WHERE prospect=1 AND co=? AND status<>'gone'").bind(Date.now(), email, email, co, row.co).run();
      else await d.prepare("UPDATE tah_jobs SET prospect=NULL, claimed=?, claim_email=?, ip='claim' WHERE prospect=1 AND co=? AND status<>'gone'").bind(Date.now(), email, co).run();
      // the new company speaks the prospect's language until they choose otherwise
      const m = await h.makerOf(env, co), cur = await d.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(m.co).first();
      if (!cur || !cur.langs) await d.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([langOk(row.lang)]), m.co).run();
      await d.prepare(`INSERT INTO tah_team (email, co, how, ts, lang) VALUES (?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET lang=COALESCE(tah_team.lang, excluded.lang)`)
        .bind(email, co, h.companyKey(email) === co ? 'domain' : 'claim', Date.now(), lang).run().catch(() => {});
      await h.upsertContact(env, { email, company: row.maker, website: row.website, src: 'prospect', co });
      ctx.waitUntil(h.mailEva(env, `Try a House: CLAIM – ${row.maker}, ${row.house}`,
        `${email} võttis maja „${row.house}“ (${row.maker}) oma kontole. Järgmine samm: pakett ja kaart.\n\nhttps://tryahouse.com/admin/#prospects`));
    } else if (String(row.claim_email || '').toLowerCase() !== email && String(row.email || '').toLowerCase() !== email) {
      return fail(409, 'taken', 'This house already belongs to a company.');
    }
    return json({ ok: true, s: await h.makeToken(env, 's', email, 30 * DAY), email });
  }
  // step 1: the address
  if (!row.prospect) return fail(409, 'taken', 'This house already belongs to a company.');
  const email = clean(b.email, 200).toLowerCase();
  if (!EMAIL_RE.test(email)) return fail(400, 'email', 'Please check the e-mail address.');
  const ip = request.headers.get('cf-connecting-ip') || '', slot = `rl/claim/${ip}/${Math.floor(Date.now() / 36e5)}`;
  const n = Number(await env.TAHKV.get(slot) || 0);
  if (n >= 5) return fail(429, 'rate', 'Too many requests. Please try again later.');
  await env.TAHKV.put(slot, String(n + 1), { expirationTtl: 7200 });
  if (!env.MAKER_EMAIL) return fail(503, 'not_configured', 'Sending is not set up.');
  const link = `${SITE}/h/${id}?c=${await h.makeToken(env, 'c' + id, email, DAY)}`;
  const m = mail(lang, 'claim', { house: row.house, href: link });
  await env.MAKER_EMAIL.send({ from: { email: 'hello@tryahouse.com', name: 'Try a House' }, to: email, subject: m.subject, text: m.text, html: m.html });
  ctx.waitUntil(h.mailEva(env, `Try a House: KUUM – ${row.maker}, ${row.house}: tahab oma kodulehele`,
    `${email} vajutas „Put it on your website“ ja sai kinnituslingi.\n\nhttps://tryahouse.com/h/${id}?x=1\nhttps://tryahouse.com/admin/#prospects`));
  return json({ ok: true });
}

// ---- Eva: the prospects list --------------------------------------------------------------------------------------------
export async function adminProspects(env, h) {
  const d = await h.db(env); await prospectCols(env);
  const { results } = await d.prepare(`SELECT id, ts, maker, house, email, website, lang, status, sent, claimed, claim_email, co, prospect, paid
    FROM tah_jobs WHERE prospect IS NOT NULL OR claimed IS NOT NULL ORDER BY ts DESC LIMIT 1000`).all();
  const ids = results.map(r => r.id);
  const ev = {};
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const { results: e } = await d.prepare(`SELECT d, s, COUNT(*) n, MIN(ts) first, MAX(ts) last FROM tah_ev WHERE s IN ('h-open','h-ar') AND d IN (${part.map(() => '?').join(',')}) GROUP BY d, s`).bind(...part).all();
    for (const x of e) (ev[x.d] = ev[x.d] || {})[x.s] = x;
  }
  let accts = []; try { accts = (await d.prepare('SELECT co, status, houses, updated FROM tah_acct').all()).results; } catch {}
  const acct = {}; for (const a of accts) acct[a.co] = a;
  const now = Date.now();
  return { ok: true, keepDays: KEEP_DAYS, prospects: results.map(r => {
    const e = ev[r.id] || {}, a = r.claimed ? acct[r.co] : null;
    return { id: r.id, ts: r.ts, maker: r.maker, house: r.house, email: r.email, website: r.website, lang: r.lang, status: r.status,
      sent: r.sent, opens: e['h-open'] ? e['h-open'].n : 0, opened: e['h-open'] ? e['h-open'].first : null,
      ar: e['h-ar'] ? e['h-ar'].n : 0, arAt: e['h-ar'] ? e['h-ar'].first : null,
      claimed: r.claimed, claimEmail: r.claim_email, plan: a ? a.status : null,
      expires: r.prospect ? r.ts + KEEP_DAYS * DAY : null, daysLeft: r.prospect ? Math.max(0, Math.ceil((r.ts + KEEP_DAYS * DAY - now) / DAY)) : null };
  }) };
}

// ---- daily: unclaimed prospects older than 30 days are deleted ----------------------------------------------------------
export async function expireProspects(env, h) {
  const d = await h.db(env); await prospectCols(env);
  const { results } = await d.prepare("SELECT id FROM tah_jobs WHERE prospect=1 AND status<>'gone' AND ts<?").bind(Date.now() - KEEP_DAYS * DAY).all();
  for (const r of results) {
    let cursor;
    do {
      const l = await env.TAHKV.list({ prefix: `job/${r.id}/`, cursor });
      for (const k of l.keys) await env.TAHKV.delete(k.name);
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
    await d.prepare("UPDATE tah_jobs SET status='gone', updated=? WHERE id=?").bind(Date.now(), r.id).run();
  }
  return results.length;
}

// ---- Eva: Homeview demo houses → Try a House prospect houses (the Estonian makers, Eva 16.12) -----------------------------
// The admin page reads the demo's client.js (hv-client), Eva picks the houses, and each one becomes a published prospect house
// with the same model (and the App Clip model) — no upload, no pipeline. Claiming one moves all of that maker's prospects.
const PAGES = 'https://homeview-24n.pages.dev';
const HV_FOLDER = /^[a-z0-9]{10}$/;
export async function hvClient(env, folder) {
  if (!HV_FOLDER.test(folder || '')) return fail(400, 'folder', 'Bad folder.');
  const r = await fetch(`${PAGES}/${folder}/client.js`, { cf: { cacheTtl: 60 } });
  if (!r.ok) return fail(404, 'not_found', 'No such demo.');
  return new Response(await r.text(), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
}
export async function importHv(env, h, b) {
  const d = await h.db(env); await prospectCols(env);
  const folder = String(b.folder || ''), email = clean(b.email, 200).toLowerCase(), maker = clean(b.maker, 120);
  if (!HV_FOLDER.test(folder)) return fail(400, 'folder', 'Bad folder.');
  if (email && !EMAIL_RE.test(email)) return fail(400, 'email', 'Check the maker’s e-mail address.');
  if (!maker) return fail(400, 'maker', 'Add the maker’s name.');
  const lang = toLang(b.lang || 'et'), website = cleanSite(b.website || ''), co = email ? h.companyKey(email) : website.split('/')[0].replace(/^www\./, '');
  if (!co) return fail(400, 'email', 'Add the maker’s e-mail address or website.');
  const houses = (Array.isArray(b.houses) ? b.houses : []).slice(0, 30);
  if (!houses.length) return fail(400, 'houses', 'Pick at least one house.');
  const B36 = 'abcdefghijklmnopqrstuvwxyz0123456789', rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(x => B36[x % 36]).join('');
  const out = [];
  for (const x of houses) {
    const file = String(x.file || ''), name = clean(x.name, 120);
    if (!/^[a-z0-9_]{3,60}$/.test(file) || !name) { out.push({ name, error: 'bad file' }); continue; }
    const glb = await fetch(`${PAGES}/${folder}/${file}.glb`);
    if (!glb.ok) { out.push({ name, error: `model ${glb.status}` }); continue; }
    const id = rnd(8);
    await env.TAHKV.put(`job/${id}/out/model.glb`, await glb.arrayBuffer());
    const usdz = await fetch(`${PAGES}/${folder}/app/${file}.usdz`);
    if (usdz.ok) await env.TAHKV.put(`job/${id}/out/model.usdz`, await usdz.arrayBuffer());
    const area = parseFloat(String(x.area || '').replace(',', '.')) || null;
    const result = { status: 'ready', source: 'homeview', folder, file, model_usdz: usdz.ok, checks: area ? { area: { model_gross: area } } : {},
      brand: { name: maker, website: website ? 'https://' + website : undefined } };
    await env.TAHKV.put(`job/${id}/out/result.json`, JSON.stringify(result));
    await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify({ maker, house: name, files: [], from_homeview: `${folder}/${file}` }));
    const now = Date.now();
    await d.prepare(`INSERT INTO tah_jobs (id, ts, updated, maker, house, email, note, gross, files, status, runs, ip, src, co, hk, reasons, website, okey, pub, prospect, lang)
      VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,1,?)`)
      .bind(id, now, now, maker, name, email, 'Homeview demo ' + folder, area, '[]', 'published', 'token', 'homeview', co, name.toLowerCase().replace(/\s+/g, ''), null, website || null, rnd(20), now, lang).run();
    out.push({ id, name, link: `${SITE}/h/${id}`, usdz: usdz.ok });
  }
  const m = await h.makerOf(env, co), cur = await d.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(m.co).first();
  if (!cur || !cur.langs) await d.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([lang]), m.co).run();
  return json({ ok: true, houses: out });
}
