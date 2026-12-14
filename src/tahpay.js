// Try a House: Stripe (Checkout + Billing) and the maker's passwordless account.
//
// Secrets (Eva sets them in Cloudflare, never in code): STRIPE_SECRET (sk_live_… or a restricted key).
// Everything else sets itself up on first use and is kept in KV (TAHKV):
//   - products + prices (lookup keys tah5_m … tah50_y, tah_install), statement descriptor TRYAHOUSE;
//   - the Billing Portal configuration (change plan, cancel at period end, card, invoices);
//   - the webhook endpoint https://tryahouse.com/api/tah/stripe and its signing secret (unless STRIPE_WEBHOOK_SECRET is set).
// VAT: TAH_STRIPE_TAX = "on" turns on Stripe Tax (needs the Estonian registration in Stripe → Tax).
//
// Account = e-mail address (same e-mail = same account). Houses = the company's jobs (e-mail domain, or the
// exact address on a free-mail domain). Sign-in: a link by e-mail (1 h), exchanged for a 30-day session.

const API = 'https://api.stripe.com/v1/';
const SITE = 'https://tryahouse.com';
export const PLANS = {
  5: { m: 14900, y: 149000, name: '5 houses' },
  15: { m: 29900, y: 299000, name: '15 houses' },
  50: { m: 59000, y: 590000, name: '50 houses' },
};
const INSTALL = { amount: 9900, name: 'We’ll install it for you' };
const DESCRIPTOR = 'TRYAHOUSE';
const EVENTS = ['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated',
  'customer.subscription.deleted', 'invoice.payment_failed', 'invoice.paid'];

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, message) => json({ ok: false, error, message }, status);
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

// ---- Stripe API --------------------------------------------------------------------------------------------
function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === 'object' ? form(x, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(x))));
    else if (typeof v === 'object') form(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}
async function stripe(env, method, path, params) {
  const init = { method, headers: { authorization: 'Bearer ' + env.STRIPE_SECRET, 'stripe-version': '2024-06-20' } };
  let url = API + path;
  if (params && method === 'GET') url += '?' + form(params).toString();
  else if (params) { init.body = form(params); init.headers['content-type'] = 'application/x-www-form-urlencoded'; }
  const r = await fetch(url, init), d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`stripe ${method} ${path}: ${(d.error && d.error.message) || r.status}`);
  return d;
}

// products and prices, made once (found again by lookup key)
async function prices(env) {
  const cached = await env.TAHKV.get('stripe/prices', 'json');
  if (cached) return cached;
  const keys = ['tah_install', ...Object.keys(PLANS).flatMap(n => [`tah${n}_m`, `tah${n}_y`])];
  const have = await stripe(env, 'GET', 'prices', { lookup_keys: keys, active: 'true', limit: 20 });
  const map = Object.fromEntries(have.data.map(p => [p.lookup_key, p.id]));
  const mk = async (name, key, amount, interval) => {
    const prod = await stripe(env, 'POST', 'products', { name: `Try a House – ${name}`, statement_descriptor: DESCRIPTOR, metadata: { tah: key } });
    const p = await stripe(env, 'POST', 'prices', { product: prod.id, currency: 'eur', unit_amount: amount, lookup_key: key, tax_behavior: 'exclusive',
      ...(interval ? { recurring: { interval } } : {}) });
    map[key] = p.id;
  };
  for (const [n, pl] of Object.entries(PLANS)) {
    if (!map[`tah${n}_m`] || !map[`tah${n}_y`]) {
      // one product per plan with a monthly and a yearly price
      const prod = await stripe(env, 'POST', 'products', { name: `${pl.name} (Try a House)`, statement_descriptor: DESCRIPTOR, metadata: { tah: `tah${n}`, houses: n } });
      for (const [per, interval] of [['m', 'month'], ['y', 'year']]) {
        if (map[`tah${n}_${per}`]) continue;
        const p = await stripe(env, 'POST', 'prices', { product: prod.id, currency: 'eur', unit_amount: pl[per], lookup_key: `tah${n}_${per}`,
          tax_behavior: 'exclusive', recurring: { interval }, metadata: { houses: n } });
        map[`tah${n}_${per}`] = p.id;
      }
    }
  }
  if (!map.tah_install) await mk(INSTALL.name, 'tah_install', INSTALL.amount, null);
  await env.TAHKV.put('stripe/prices', JSON.stringify(map));
  return map;
}

// Checkout's trial heading reads "Try <product>": the plan products are named "5 houses (Try a House)", not "Try a House – 5 houses"
async function planNames(env, map) {
  if (await env.TAHKV.get('stripe/names2')) return;
  for (const [n, pl] of Object.entries(PLANS)) {
    const pr = await stripe(env, 'GET', `prices/${map[`tah${n}_m`]}`);
    if (pr && pr.product) await stripe(env, 'POST', `products/${pr.product}`, { name: `${pl.name} (Try a House)` });
  }
  await env.TAHKV.put('stripe/names2', '1');
}

async function webhookSecret(env) {
  if (env.STRIPE_WEBHOOK_SECRET) return env.STRIPE_WEBHOOK_SECRET;
  return env.TAHKV.get('stripe/whsec');
}
async function ensureWebhook(env) {
  if (env.STRIPE_WEBHOOK_SECRET || await env.TAHKV.get('stripe/whsec')) return;
  const w = await stripe(env, 'POST', 'webhook_endpoints', { url: SITE + '/api/tah/stripe', enabled_events: EVENTS, description: 'Try a House' });
  await env.TAHKV.put('stripe/whsec', w.secret);
}
async function portalConfig(env) {
  const have = await env.TAHKV.get('stripe/portal');
  if (have) return have;
  const p = await prices(env);
  const products = [];
  for (const n of Object.keys(PLANS)) {
    const pr = await stripe(env, 'GET', `prices/${p[`tah${n}_m`]}`);
    products.push({ product: pr.product, prices: [p[`tah${n}_m`], p[`tah${n}_y`]] });
  }
  const c = await stripe(env, 'POST', 'billing_portal/configurations', {
    business_profile: { headline: 'Try a House', privacy_policy_url: SITE + '/privacy/', terms_of_service_url: SITE + '/terms/' },
    default_return_url: SITE + '/account/',
    features: {
      customer_update: { enabled: true, allowed_updates: ['email', 'address', 'tax_id', 'name'] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
      subscription_update: { enabled: true, default_allowed_updates: ['price'], proration_behavior: 'create_prorations', products },
    },
  });
  await env.TAHKV.put('stripe/portal', c.id);
  return c.id;
}

// ---- tables --------------------------------------------------------------------------------------------------
let acctDone = false;
async function acctTable(env) {
  if (acctDone) return;
  await env.HVLOG.exec('CREATE TABLE IF NOT EXISTS tah_acct (email TEXT PRIMARY KEY, co TEXT, customer TEXT, sub TEXT, houses INTEGER, period TEXT, status TEXT, ends INTEGER, install INTEGER, ts INTEGER, updated INTEGER)');
  acctDone = true;
}

// the company's houses are live while the plan is active; the oldest ones first, up to the plan's number
async function syncPaid(env, co, houses, active) {
  const d = env.HVLOG;
  if (!active) { await d.prepare('UPDATE tah_jobs SET paid=NULL WHERE co=?').bind(co).run(); return; }
  let offCol = true; try { await d.prepare('SELECT off FROM tah_jobs LIMIT 1').first(); } catch { offCol = false; }
  const on = (await d.prepare("SELECT id FROM tah_jobs WHERE co=? AND paid=1 ORDER BY ts").bind(co).all()).results.map(r => r.id);
  for (const id of on.slice(houses)) await d.prepare('UPDATE tah_jobs SET paid=NULL WHERE id=?').bind(id).run();
  const room = houses - Math.min(on.length, houses);
  if (room > 0) await d.prepare(`UPDATE tah_jobs SET paid=1 WHERE id IN (SELECT id FROM tah_jobs WHERE co=? AND status='published' AND paid IS NULL${offCol ? ' AND off IS NULL' : ''} ORDER BY ts LIMIT ?)`).bind(co, room).run();
}

// ---- sign-in tokens (HMAC, nothing stored) ----------------------------------------------------------------------
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
async function hmac(env, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode('tah-login|' + (env.TAH_LOGIN_SECRET || env.TAH_PIPE_TOKEN || '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)));
}
export async function makeToken(env, kind, email, ttl) {
  const body = b64u(new TextEncoder().encode(JSON.stringify({ k: kind, e: email, x: Date.now() + ttl })));
  return body + '.' + await hmac(env, body);
}
export async function readToken(env, kind, tok) {
  const [body, sig] = String(tok || '').split('.');
  if (!body || !sig || await hmac(env, body) !== sig) return null;
  try { const d = JSON.parse(decodeURIComponent(escape(fromB64u(body)))); return d.k === kind && d.x > Date.now() && EMAIL_RE.test(d.e) ? d.e : null; } catch { return null; }
}
async function sessionEmail(request, env) {
  const a = request.headers.get('authorization') || '';
  return a.startsWith('Bearer ') ? readToken(env, 's', a.slice(7)) : null;
}

// ---- handlers ----------------------------------------------------------------------------------------------------
// POST /api/tah/checkout {id: house id, houses: 5|15|50, period: "m"|"y", install: bool} → {url}
export async function handleCheckout(request, env, h) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  if (!env.STRIPE_SECRET) return fail(503, 'not_configured', 'Payments are not set up yet.');
  let b; try { b = await request.json(); } catch { return fail(400, 'bad', 'Could not read the request.'); }
  const n = Number(b.houses), per = b.period === 'y' ? 'y' : 'm';
  if (!PLANS[n]) return fail(400, 'plan', 'Unknown plan.');
  const d = await h.db(env); await acctTable(env);
  let email = '', co = '', house = '';
  const sess = await sessionEmail(request, env);
  if (/^[a-z0-9]{8,12}$/.test(String(b.id || ''))) {
    const row = await d.prepare('SELECT email, co, house FROM tah_jobs WHERE id=?').bind(b.id).first();
    if (!row) return fail(404, 'not_found', 'No such house.');
    ({ email, co, house } = row);
  } else if (sess) { email = sess; co = (await h.coOf(env, h, sess)) || h.companyKey(sess); }
  else return fail(400, 'who', 'Sign in or open your house first.');
  const acct = await d.prepare('SELECT * FROM tah_acct WHERE email=?').bind(email.toLowerCase()).first();
  if (acct && acct.sub && ['active', 'trialing', 'past_due'].includes(acct.status)) return json({ ok: true, url: SITE + '/account/', already: true });
  // the first plan of a company starts with 7 free days (card now, the plan charges itself after the trial; Eva 14.12)
  const had = await d.prepare('SELECT 1 FROM tah_acct WHERE (co=? OR email=?) AND sub IS NOT NULL LIMIT 1').bind(co, email.toLowerCase()).first();
  const trial = !had;
  const p = await prices(env);
  await planNames(env, p).catch(e => console.error('tah plan names', e && e.message));
  await ensureWebhook(env);
  let customer = acct && acct.customer;
  if (!customer) { const c = await stripe(env, 'GET', 'customers', { email, limit: 1 }); customer = c.data[0] && c.data[0].id; }
  const params = {
    mode: 'subscription',
    line_items: [{ price: p[`tah${n}_${per}`], quantity: 1 }, ...(b.install ? [{ price: p.tah_install, quantity: 1 }] : [])],
    success_url: SITE + (b.id ? `/h/${b.id}?paid=1` : '/account/?paid=1'),
    cancel_url: SITE + (b.id ? `/go/?h=${b.id}` : '/go/'),
    billing_address_collection: 'required',
    tax_id_collection: { enabled: true },
    consent_collection: { terms_of_service: 'required' },
    allow_promotion_codes: true,
    client_reference_id: b.id || undefined,
    metadata: { email: email.toLowerCase(), co, houses: n, period: per, install: b.install ? 1 : 0, house },
    subscription_data: { metadata: { email: email.toLowerCase(), co, houses: n },
      ...(trial ? { trial_period_days: 7, trial_settings: { end_behavior: { missing_payment_method: 'cancel' } } } : {}) },
    payment_method_collection: 'always',
    ...(customer ? { customer, customer_update: { name: 'auto', address: 'auto' } } : { customer_email: email }),
    ...(env.TAH_STRIPE_TAX === 'on' ? { automatic_tax: { enabled: true } } : {}),
  };
  const s = await stripe(env, 'POST', 'checkout/sessions', params);
  if (b.id && h.hot) await h.hot(env, h, b.id, 'go', `avas makse (${n} houses, ${per === 'y' ? 'aastane' : 'kuine'})`).catch(() => {});
  return json({ ok: true, url: s.url });
}

// POST /api/tah/stripe — Stripe webhook
export async function handleStripeHook(request, env, ctx, h) {
  const secret = await webhookSecret(env);
  const raw = await request.text();
  if (!secret) return fail(503, 'not_configured', 'No webhook secret.');
  const sig = request.headers.get('stripe-signature') || '';
  const parts = Object.fromEntries(sig.split(',').map(x => x.split('=')).filter(x => x.length === 2).map(([k, v]) => [k, v]));
  const t = Number(parts.t), v1s = sig.split(',').filter(x => x.startsWith('v1=')).map(x => x.slice(3));
  if (!t || Math.abs(Date.now() / 1000 - t) > 300 || !v1s.length) return fail(400, 'sig', 'Bad signature.');
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${t}.${raw}`)))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (!v1s.some(v => v.length === mac.length && [...v].reduce((a, c, i) => a | (c.charCodeAt(0) ^ mac.charCodeAt(i)), 0) === 0)) return fail(400, 'sig', 'Bad signature.');
  const ev = JSON.parse(raw), o = ev.data && ev.data.object || {};
  const d = await h.db(env); await acctTable(env);
  const now = Date.now();
  const upsertSub = async (sub) => {
    const md = sub.metadata || {}, email = String(md.email || '').toLowerCase(); if (!email) return null;
    const item = sub.items && sub.items.data && sub.items.data.find(i => i.price && i.price.recurring);
    const houses = Number((item && item.price.metadata && item.price.metadata.houses) || md.houses) || 5;
    const per = item && item.price.recurring.interval === 'year' ? 'y' : 'm';
    const co = md.co || h.companyKey(email);
    const ends = (sub.current_period_end || (item && item.current_period_end) || 0) * 1000;
    await d.prepare(`INSERT INTO tah_acct (email, co, customer, sub, houses, period, status, ends, ts, updated) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(email) DO UPDATE SET co=excluded.co, customer=excluded.customer, sub=excluded.sub, houses=excluded.houses, period=excluded.period, status=excluded.status, ends=excluded.ends, updated=excluded.updated`)
      .bind(email, co, sub.customer, sub.id, houses, per, sub.status, ends, now, now).run();
    await syncPaid(env, co, houses, ['active', 'trialing', 'past_due'].includes(sub.status));
    return { email, co, houses, per, status: sub.status };
  };
  if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
    const sub = await stripe(env, 'GET', `subscriptions/${o.subscription}`);
    const a = await upsertSub(sub);
    if (a && o.metadata && o.metadata.install === '1') await d.prepare('UPDATE tah_acct SET install=1 WHERE email=?').bind(a.email).run();
    if (a) ctx.waitUntil(h.mailEva(env, a.status === 'trialing' ? `Try a House: PROOV ALGAS (kaart sees) – ${a.email}` : `Try a House: MAKSE – ${a.email}`,
      `${a.email} võttis paketi ${a.houses} houses (${a.per === 'y' ? 'aastane' : 'kuine'})${o.metadata && o.metadata.install === '1' ? ' + paigaldus €99 (tee ise ära!)' : ''}.\nSumma: €${((o.amount_total || 0) / 100).toFixed(2)}\n\nhttps://dashboard.stripe.com/subscriptions/${o.subscription}`));
  } else if (ev.type.startsWith('customer.subscription.')) {
    const a = await upsertSub(o);
    if (a && ev.type === 'customer.subscription.deleted') ctx.waitUntil(h.mailEva(env, `Try a House: pakett lõppes – ${a.email}`, `${a.email} pakett (${a.houses} houses) lõppes. Majad on maas.`));
  } else if (ev.type === 'invoice.payment_failed') {
    ctx.waitUntil(h.mailEva(env, `Try a House: makse ebaõnnestus – ${o.customer_email || o.customer}`, `Arve ${o.number || o.id} jäi maksmata. Stripe proovib uuesti.\nhttps://dashboard.stripe.com/invoices/${o.id}`));
  }
  return json({ received: true });
}

// POST /api/tah/login {email} → e-mail with a sign-in link (always "ok": no hint whether the address is known)
export async function handleLogin(request, env, ctx, h) {
  if (request.method !== 'POST') return fail(405, 'method', 'POST only.');
  let b; try { b = await request.json(); } catch { return fail(400, 'bad', 'Could not read the request.'); }
  const email = String(b.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return fail(400, 'email', 'Please check the e-mail address.');
  const d = await h.db(env); await acctTable(env);
  const ip = request.headers.get('cf-connecting-ip') || '', slot = `rl/login/${ip}/${Math.floor(Date.now() / 36e5)}`;
  const n = Number(await env.TAHKV.get(slot) || 0);
  if (n >= 6) return fail(429, 'rate', 'Too many requests. Please try again later.');
  await env.TAHKV.put(slot, String(n + 1), { expirationTtl: 7200 });
  const co = await h.coOf(env, h, email);
  const known = co && await d.prepare('SELECT 1 FROM tah_jobs WHERE lower(email)=? OR co=? UNION SELECT 1 FROM tah_acct WHERE email=? LIMIT 1').bind(email, co, email).first();
  if (known && env.MAKER_EMAIL) {
    const link = `${SITE}/account/#t=${await makeToken(env, 'l', email, 3600e3)}`;
    ctx.waitUntil(env.MAKER_EMAIL.send({ from: { email: 'hello@tryahouse.com', name: 'Try a House' }, to: email,
      subject: 'Your Try a House sign-in link',
      text: `Sign in to Try a House:\n${link}\n\nThe link works for one hour. If you didn't ask for it, ignore this e-mail.\n\nTry a House · tryahouse.com`,
      html: h.makerHtml('Your link', 'here', 'Sign in to Try a House. The link works for one hour. If you didn’t ask for it, ignore this e-mail.', { href: link, label: 'Sign in' }),
    }).catch(e => console.error('tah login mail', e && (e.code || e.message))));
  }
  return json({ ok: true });
}
// POST /api/tah/session {t} → {s: 30-day session token}
export async function handleSession(request, env) {
  let b; try { b = await request.json(); } catch { return fail(400, 'bad', 'Could not read the request.'); }
  const email = await readToken(env, 'l', b.t);
  if (!email) return fail(401, 'expired', 'This link has expired. Ask for a new one.');
  return json({ ok: true, s: await makeToken(env, 's', email, 30 * 864e5), email });
}
// GET /api/tah/account (Bearer session) → the account and the company's houses
export async function handleAccount(request, env, h) {
  const email = await sessionEmail(request, env);
  if (!email) return fail(401, 'signin', 'Please sign in.');
  const d = await h.db(env); await acctTable(env);
  const co = await h.coOf(env, h, email);
  if (!co) return fail(401, 'signin', 'Please sign in.');
  const acct = await d.prepare('SELECT houses, period, status, ends, install FROM tah_acct WHERE email=? OR co=? ORDER BY updated DESC LIMIT 1').bind(email, co).first();
  const { results } = await d.prepare("SELECT id, house, status, pub, paid, ts FROM tah_jobs WHERE co=? AND status NOT IN ('replaced','extra') ORDER BY ts").bind(co).all();
  const houses = results.map(r => ({ id: r.id, house: r.house, live: !!r.paid, state: r.paid ? 'live' : r.status === 'published' ? 'preview' : r.status === 'review' || r.status === 'queued' || r.status === 'working' ? 'in the works' : r.status }));
  const m = await h.makerOf(env, co);
  const page = `${SITE}/m/${m.slug}/`;
  const live = results.filter(r => r.paid);
  return json({ ok: true, email, plan: acct || null, houses, site: { page, domains: m.domains, snippet: snippet(m.slug),
    links: live.map(r => ({ house: r.house, url: page + '#' + h.houseSlug(r.house) })) } });
}

// ---- on the maker's website ------------------------------------------------------------------------------------
export const snippet = (slug) => `<script src="${SITE}/e/${slug}.js" async></script>`;
export const iframeSnippet = (slug) =>
  `<iframe src="${SITE}/m/${slug}/" title="Our houses in 3D" style="width:100%;height:85vh;min-height:560px;border:0" allow="xr-spatial-tracking; fullscreen; clipboard-write" loading="lazy"></iframe>\n` +
  `<p style="margin:6px 0 0;font:12px/1.4 sans-serif;text-align:right"><a href="${SITE}/?ref=${slug}" target="_blank" rel="noopener">Made with Try a House</a></p>`;
const GUIDES = [
  ['WordPress', 'Edit the page, add a “Custom HTML” block, paste the code, then Update.'],
  ['Wix', 'Add → Embed Code → Embed HTML, paste the code, stretch it to full width and about 800 px high, then Publish.'],
  ['Squarespace', 'Edit the page, add a Code block, paste the code, then Save. If your plan has no Code block, use the link instead.'],
  ['Webflow', 'Add a Code Embed element, paste the code, Save & Close, then Publish.'],
];
// POST /api/tah/domains {domains: [...]} (session) → where the configurator may be embedded
export async function handleDomains(request, env, h) {
  const email = await sessionEmail(request, env);
  if (!email) return fail(401, 'signin', 'Please sign in.');
  let b; try { b = await request.json(); } catch { return fail(400, 'bad', 'Could not read the request.'); }
  const list = Array.isArray(b.domains) ? b.domains : String(b.domains || '').split(/[\s,]+/);
  const co = await h.coOf(env, h, email); if (!co) return fail(401, 'signin', 'Please sign in.');
  return json({ ok: true, domains: await h.setDomains(env, co, list) });
}
// POST /api/tah/instructions {to} (session) → the code, the link and four short guides by e-mail (e.g. to their web person)
export async function handleInstructions(request, env, ctx, h) {
  const email = await sessionEmail(request, env);
  if (!email) return fail(401, 'signin', 'Please sign in.');
  let b; try { b = await request.json(); } catch { return fail(400, 'bad', 'Could not read the request.'); }
  const to = String(b.to || '').trim();
  if (!EMAIL_RE.test(to)) return fail(400, 'email', 'Please check the e-mail address.');
  if (!env.MAKER_EMAIL) return fail(503, 'not_configured', 'Sending is not set up.');
  const slot = `rl/instr/${email}/${new Date().toISOString().slice(0, 10)}`, n = Number(await env.TAHKV.get(slot) || 0);
  if (n >= 10) return fail(429, 'rate', 'Too many e-mails today.');
  await env.TAHKV.put(slot, String(n + 1), { expirationTtl: 172800 });
  const co = await h.coOf(env, h, email); if (!co) return fail(401, 'signin', 'Please sign in.');
  const m = await h.makerOf(env, co), code = snippet(m.slug), page = `${SITE}/m/${m.slug}/`;
  const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const text = [`${email} asked us to send you how to put their houses on their website.`, '',
    'Paste once. Every new house and every change appears on its own.', '', 'The code:', '', code, '',
    `Or link a button to: ${page}`, '', ...GUIDES.map(([k, v]) => `${k}: ${v}`), '', 'Questions? Reply to this e-mail.', '', 'Try a House · tryahouse.com'].join('\n');
  const html = h.makerHtml('Your website', 'next', `${esc(email)} asked us to send you how to put their houses on their website. Paste once. Every new house and every change appears on its own.<br><br>
<b>The code</b><br><code style="display:block;white-space:pre-wrap;word-break:break-all;background:#F6F4EF;border:1px solid #C9C5BA;padding:12px;font-size:12px;color:#1B1D1C">${esc(code)}</code><br>
Or link a button to:<br><a href="${page}" style="color:#A5532E">${page}</a><br><br>${GUIDES.map(([k, v]) => `<b>${k}</b> · ${esc(v)}`).join('<br>')}<br><br>Questions? Reply to this e-mail.`);
  await env.MAKER_EMAIL.send({ from: { email: 'hello@tryahouse.com', name: 'Try a House' }, to, replyTo: email, subject: 'How to put the houses on the website', text, html });
  return json({ ok: true });
}
// POST /api/tah/portal (Bearer session) → {url} of the Stripe Billing Portal
export async function handlePortal(request, env, h) {
  const email = await sessionEmail(request, env);
  if (!email) return fail(401, 'signin', 'Please sign in.');
  if (!env.STRIPE_SECRET) return fail(503, 'not_configured', 'Payments are not set up yet.');
  const d = await h.db(env); await acctTable(env);
  const acct = await d.prepare('SELECT customer FROM tah_acct WHERE email=?').bind(email).first();
  if (!acct || !acct.customer) return fail(404, 'no_plan', 'No plan yet.');
  const s = await stripe(env, 'POST', 'billing_portal/sessions', { customer: acct.customer, configuration: await portalConfig(env), return_url: SITE + '/account/' });
  return json({ ok: true, url: s.url });
}
