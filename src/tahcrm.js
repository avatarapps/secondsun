// Try a House: contacts (makers who uploaded), their signals, follow-up mails and unsubscribe.
//
// Table tah_contact: one row per e-mail address. Status is worked out from the jobs and the plan:
//   paid  = the company has an active plan; trial = a house is in the works or in its 7-day preview; ended = otherwise.
// Signals (tah_ev, d = job id): m-open (a mail to the maker was opened), h-ar (AR opened on a house page), h-inquiry.
// Follow-ups (daily cron): day 1 if AR not opened, day 3, day 6 "ends tomorrow", day 9 "ended"; at most 4.
//   Never after unsubscribe, payment or a reply. "House ready" is not a follow-up and always goes.
//   OFF until Eva has approved the texts: TAH_FOLLOWUP = "on". The texts below are DRAFTS.

const SITE = 'https://tryahouse.com';
const DAY = 864e5;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

let done = false;
export async function contactTable(env) {
  if (done) return;
  await env.HVLOG.exec('CREATE TABLE IF NOT EXISTS tah_contact (email TEXT PRIMARY KEY, company TEXT, website TEXT, source TEXT, co TEXT, ts INTEGER, unsub INTEGER, replied INTEGER, mails INTEGER DEFAULT 0, last_mail INTEGER)');
  done = true;
}
// on every upload (not the token uploads): keep the first source, update company and website
export async function upsertContact(env, { email, company, website, src, co }) {
  await contactTable(env);
  const source = !src ? 'free house' : src === 'demo' ? 'demo' : 'ref:' + src;
  await env.HVLOG.prepare(`INSERT INTO tah_contact (email, company, website, source, co, ts, mails) VALUES (?,?,?,?,?,?,0)
    ON CONFLICT(email) DO UPDATE SET company=excluded.company, website=COALESCE(NULLIF(excluded.website,''), tah_contact.website)`)
    .bind(String(email).toLowerCase(), company || '', website || '', source, co, Date.now()).run();
}

// ---- unsubscribe (link in every follow-up + List-Unsubscribe / one-click POST) -------------------------------------
export async function handleUnsub(request, env, h) {
  const t = new URL(request.url).searchParams.get('t') || '';
  const email = await h.readToken(env, 'u', t);
  const page = (title, text) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} – Try a House</title><link rel="stylesheet" href="/legal.css"><link href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Inter+Tight:wght@400;500&display=swap" rel="stylesheet"></head><body><header><div class="bar"><a class="logo" href="/">Try <em>a</em> House<span>1:1</span></a></div></header><main><h1>${title}</h1><p>${text}</p></main></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
  if (!email) return request.method === 'POST' ? json({ ok: false }, 400) : page('Link expired', 'This link no longer works. Write to hello@tryahouse.com and we’ll take you off the list.');
  await contactTable(env);
  await env.HVLOG.prepare('INSERT INTO tah_contact (email, ts, unsub, mails) VALUES (?,?,?,0) ON CONFLICT(email) DO UPDATE SET unsub=COALESCE(tah_contact.unsub, excluded.unsub)')
    .bind(email, Date.now(), Date.now()).run();
  return request.method === 'POST' ? json({ ok: true }) : page('You’re unsubscribed', 'We won’t send you more e-mails about your preview. Messages about your houses and your account still come.');
}

// ---- mail-open pixel ---------------------------------------------------------------------------------------------------
const GIF = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), c => c.charCodeAt(0));
export async function handleOpen(env, id) {
  id = String(id || '').replace(/\.gif$/, '');
  if (/^[a-z0-9]{8,12}$/.test(id)) {
    try { await env.HVLOG.prepare('INSERT INTO tah_ev (ts, v, s, d, p, ref, country, src) VALUES (?,?,?,?,?,?,?,?)').bind(Date.now(), 'mail', 'm-open', id, '', '', '', null).run(); } catch {}
  }
  return new Response(GIF, { headers: { 'content-type': 'image/gif', 'cache-control': 'no-store, private' } });
}
export const pixel = (id) => `<img src="${SITE}/api/tah/o/${id}.gif" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;

// ---- hot signals to Eva (once per job and kind) -------------------------------------------------------------------------
export async function hot(env, h, id, kind, text) {
  const key = `job/${id}/out/hot-${kind}`;
  if (await env.TAHKV.get(key)) return;
  await env.TAHKV.put(key, String(Date.now()));
  const row = await env.HVLOG.prepare('SELECT maker, house, email, paid FROM tah_jobs WHERE id=?').bind(id).first();
  if (!row || row.paid) return;
  await h.mailEva(env, `Try a House: KUUM – ${row.maker}, ${row.house}: ${text}`,
    `${text}\n\n${row.maker} · ${row.house} · ${row.email}\nhttps://tryahouse.com/h/${id}\nhttps://tryahouse.com/admin/#${id}`);
}

// ---- the list for Eva (admin) ---------------------------------------------------------------------------------------------
export async function contacts(env) {
  await contactTable(env);
  const d = env.HVLOG;
  // makers from before this table existed (token uploads are ours, not makers)
  await d.prepare(`INSERT OR IGNORE INTO tah_contact (email, company, website, source, co, ts, mails)
    SELECT lower(email), maker, website, CASE WHEN src IS NULL OR src='' THEN 'free house' WHEN src='demo' THEN 'demo' ELSE 'ref:' || src END, co, MIN(ts), 0
    FROM tah_jobs WHERE ip <> 'token' AND email IS NOT NULL AND email <> '' GROUP BY lower(email)`).run();
  const { results: cs } = await d.prepare('SELECT * FROM tah_contact ORDER BY ts DESC LIMIT 2000').all();
  const { results: jobs } = await d.prepare("SELECT id, co, lower(email) email, status, pub, paid, house FROM tah_jobs WHERE status NOT IN ('replaced')").all();
  let accts = []; try { accts = (await d.prepare("SELECT co FROM tah_acct WHERE status IN ('active','trialing','past_due')").all()).results; } catch {}
  const paidCo = new Set(accts.map(a => a.co));
  const { results: evs } = await d.prepare("SELECT d, s, COUNT(*) n FROM tah_ev WHERE s IN ('m-open','h-ar','h-inquiry') GROUP BY d, s").all();
  const evBy = {}; for (const e of evs) (evBy[e.d] = evBy[e.d] || {})[e.s] = e.n;
  const now = Date.now();
  return cs.map(c => {
    const mine = jobs.filter(j => j.email === c.email || (c.co && j.co === c.co));
    const sum = (s) => mine.reduce((a, j) => a + ((evBy[j.id] || {})[s] || 0), 0);
    const trial = mine.some(j => ['queued', 'working', 'review'].includes(j.status) || (j.status === 'published' && (!j.pub || now < j.pub + 7 * DAY)));
    return { email: c.email, company: c.company, website: c.website, source: c.source, created: c.ts,
      status: paidCo.has(c.co) ? 'paid' : trial ? 'trial' : 'ended', unsubscribed_at: c.unsub || null, replied_at: c.replied || null,
      mails: c.mails || 0, houses: mine.map(j => j.house).join(', '), mail_opened: sum('m-open'), ar_opened: sum('h-ar'), inquiries: sum('h-inquiry') };
  });
}
export function csv(rows) {
  const cols = ['email', 'company', 'website', 'source', 'status', 'created', 'unsubscribed_at', 'replied_at', 'mails', 'houses', 'mail_opened', 'ar_opened', 'inquiries'];
  const cell = (v) => { if (v == null) return ''; if (typeof v === 'number' && v > 1e12) v = new Date(v).toISOString().slice(0, 10); const s = String(v); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n');
}

// ---- follow-ups (DRAFT texts; off until TAH_FOLLOWUP = "on") -----------------------------------------------------------
const FOLLOW = {
  d1: { day: 1, onlyIfNoAR: true, subject: (h) => `${h} on your own plot`, accent: 'on your plot',
    body: (h) => `Open ${h} on your phone and stand it on a real plot, at real size. That’s what your buyers will do.` },
  d3: { day: 3, subject: (h) => `${h}: your buyers’ choices`, accent: 'yours to set',
    body: (h) => `Every cladding, colour and roof on ${h} is yours to choose. Add what you sell, hide what you don’t.` },
  d6: { day: 6, subject: (h) => `${h}: the preview ends tomorrow`, accent: 'ending tomorrow',
    body: (h) => `Put ${h} on your website and keep the link working. €149 a month, up to 5 houses.` },
  d9: { day: 9, subject: (h) => `${h}: the preview has ended`, accent: 'paused',
    body: (h) => `The link to ${h} is paused. Go live and it works again, on your own website too.` },
};
export async function followUps(env, h) {
  if (env.TAH_FOLLOWUP !== 'on' || !env.MAKER_EMAIL) return;
  await contactTable(env);
  const d = env.HVLOG, now = Date.now();
  const { results } = await d.prepare(`SELECT j.id, j.house, j.email, j.pub, j.co, j.paid, c.unsub, c.replied, c.mails FROM tah_jobs j
    JOIN tah_contact c ON c.email = lower(j.email) WHERE j.status='published' AND j.pub IS NOT NULL AND (j.paid IS NULL OR j.paid=0)
    AND c.unsub IS NULL AND c.replied IS NULL AND COALESCE(c.mails,0) < 4 AND j.pub > ?`).bind(now - 12 * DAY).all();
  for (const j of results) {
    let paid = null; try { paid = await d.prepare("SELECT 1 FROM tah_acct WHERE co=? AND status IN ('active','trialing','past_due')").bind(j.co).first(); } catch {}
    if (paid) continue;
    const age = Math.floor((now - j.pub) / DAY);
    for (const [kind, f] of Object.entries(FOLLOW)) {
      if (age < f.day || age > f.day + 1) continue;   // the right day (one day of slack if a run was missed)
      const key = `job/${j.id}/out/mail-${kind}`;
      if (await env.TAHKV.get(key)) continue;
      if (f.onlyIfNoAR) { const ar = await d.prepare("SELECT 1 FROM tah_ev WHERE s='h-ar' AND d=? LIMIT 1").bind(j.id).first(); if (ar) { await env.TAHKV.put(key, 'skip'); continue; } }
      const unsub = `${SITE}/api/tah/unsub?t=${await h.makeToken(env, 'u', String(j.email).toLowerCase(), 365 * DAY)}`;
      const link = `${SITE}/h/${j.id}`, go = `${SITE}/go/?h=${j.id}`;
      const btn = kind === 'd6' || kind === 'd9' ? { href: go, label: 'Go live' } : { href: link, label: `See ${j.house}` };
      const html = h.makerHtml(j.house, f.accent, f.body(j.house), btn).replace('</table></body>',
        `</table><p style="text-align:center;font:12px Helvetica,Arial,sans-serif;color:#6A6E70;margin:0 0 24px"><a href="${unsub}" style="color:#6A6E70">Unsubscribe</a></p>${pixel(j.id)}</body>`);
      try {
        await env.MAKER_EMAIL.send({ from: { email: 'hello@tryahouse.com', name: 'Try a House' }, to: j.email, subject: f.subject(j.house),
          text: `${f.body(j.house)}\n\n${btn.label}: ${btn.href}\n\nTry a House · tryahouse.com\nUnsubscribe: ${unsub}`, html,
          headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
        await env.TAHKV.put(key, String(now));
        await d.prepare('UPDATE tah_contact SET mails=COALESCE(mails,0)+1, last_mail=? WHERE email=?').bind(now, String(j.email).toLowerCase()).run();
      } catch (e) { console.error('tah follow-up', kind, j.id, e && (e.code || e.message)); }
      break;   // one mail per run
    }
  }
}

// ---- Eva's overview: which follow-up each maker in a preview gets today (the same rules as followUps) -------------------
export async function followList(env) {
  await contactTable(env);
  const d = env.HVLOG, now = Date.now(), out = [];
  const { results } = await d.prepare(`SELECT j.id, j.maker, j.house, j.email, j.pub, j.co, c.unsub, c.replied, c.mails FROM tah_jobs j
    LEFT JOIN tah_contact c ON c.email = lower(j.email) WHERE j.status='published' AND j.pub IS NOT NULL AND (j.paid IS NULL OR j.paid=0)
    AND j.ip <> 'token' AND j.pub > ? ORDER BY j.pub`).bind(now - 12 * DAY).all();
  const { results: ar } = await d.prepare("SELECT d, COUNT(*) n FROM tah_ev WHERE s='h-ar' GROUP BY d").all();
  const arBy = Object.fromEntries(ar.map(r => [r.d, r.n]));
  for (const j of results) {
    let paid = null; try { paid = await d.prepare("SELECT 1 FROM tah_acct WHERE co=? AND status IN ('active','trialing','past_due')").bind(j.co).first(); } catch {}
    if (paid) continue;
    const age = Math.floor((now - j.pub) / DAY);
    let mail = '';
    if (j.unsub) mail = 'Stopped · unsubscribed';
    else if (j.replied) mail = 'Stopped · replied';
    else for (const [kind, f] of Object.entries(FOLLOW)) {
      if (age < f.day || age > f.day + 1) continue;
      if (await env.TAHKV.get(`job/${j.id}/out/mail-${kind}`)) continue;
      if (f.onlyIfNoAR && arBy[j.id]) continue;
      mail = `Day ${f.day}` + (kind === 'd6' ? ' · ends tomorrow' : kind === 'd9' ? ' · ended' : '');
      break;
    }
    if (!mail) continue;
    out.push({ id: j.id, who: j.maker, house: j.house, mail, ar: arBy[j.id] || 0 });
  }
  return out;
}
