// (tahlink.js; tahcrm.js is our own lead list)
// Try a House: inquiries straight into the maker's CRM (Eva 17.12) — HubSpot and Pipedrive over OAuth.
// The maker signs in to their own CRM from the dashboard (Inquiries → Where inquiries go) and can disconnect.
//   each inquiry      → a contact/person (name, e-mail, phone) + a deal (house, amount when prices are on) + the details
//   an accepted offer → the deal is marked won (or a won deal is made when the offer didn't come from an inquiry)
//   a broken link     → a red mark on the dashboard and one e-mail to the maker
// Keys: HUBSPOT_CLIENT_ID / PIPEDRIVE_CLIENT_ID (vars), HUBSPOT_CLIENT_SECRET / PIPEDRIVE_CLIENT_SECRET (secrets, Eva sets).
// Tokens live in KV crm/<co>/<p> (never sent to the browser).
//
// Routes:  dashboard  POST /api/tah/dash/crm-connect {p} → {url}     POST /api/tah/dash/crm-off {p}
//          public     GET  /api/tah/crm/<p>/callback?code&state      GET  /api/tah/plot/<iid>/<n>?k=  (a plot photo, signed)
const SITE = 'https://tryahouse.com';
const PROVIDERS = ['hubspot', 'pipedrive'];
const NAMES = { hubspot: 'HubSpot', pipedrive: 'Pipedrive' };
const cbUrl = (p) => `${SITE}/api/tah/crm/${p}/callback`;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
const idOf = (p) => (p === 'hubspot' ? 'HUBSPOT' : 'PIPEDRIVE');
export const crmReady = (env, p) => !!(env[idOf(p) + '_CLIENT_ID'] && env[idOf(p) + '_CLIENT_SECRET']);

// ---- signed links to a buyer's plot photos (for the CRM note) ----------------------------------------------------------
async function sign(env, s) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('plot:' + (env.TAH_PIPE_TOKEN || 'x')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const b = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(s)));
  return [...b.slice(0, 12)].map(x => x.toString(16).padStart(2, '0')).join('');
}
export const plotLinks = async (env, iid, n) => Promise.all([...Array(n).keys()].map(async i => `${SITE}/api/tah/plot/${iid}/${i}?k=${await sign(env, iid + '/' + i)}`));
export async function handlePlot(env, iid, n, request) {
  const k = new URL(request.url).searchParams.get('k') || '';
  if (!/^[a-z0-9]{6,16}$/.test(iid || '') || !/^\d{1,2}$/.test(n || '') || k !== await sign(env, iid + '/' + n)) return new Response('Not found', { status: 404 });
  const { value, metadata } = await env.TAHKV.getWithMetadata(`inq/${iid}/${n}`, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404 });
  return new Response(value, { headers: { 'content-type': (metadata && metadata.type) || 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
}

// ---- connecting ------------------------------------------------------------------------------------------------------
export async function crmState(env, co) {
  const out = {};
  for (const p of PROVIDERS) {
    if (!crmReady(env, p)) continue;
    const t = await env.TAHKV.get(`crm/${co}/${p}`, 'json');
    out[p] = t ? { on: true, account: t.account || '', broken: !!t.broken } : { on: false };
  }
  return out;
}
export async function crmConnect(env, co, p) {
  if (!PROVIDERS.includes(p) || !crmReady(env, p)) return json({ ok: false, error: 'crm', message: 'Not available yet.' }, 400);
  const state = rnd(24);
  await env.TAHKV.put(`crmst/${state}`, JSON.stringify({ co, p }), { expirationTtl: 900 });
  const id = env[idOf(p) + '_CLIENT_ID'];
  const url = p === 'hubspot'
    ? `https://app.hubspot.com/oauth/authorize?client_id=${encodeURIComponent(id)}&redirect_uri=${encodeURIComponent(cbUrl(p))}&scope=${encodeURIComponent('crm.objects.contacts.read crm.objects.contacts.write crm.objects.deals.read crm.objects.deals.write oauth')}&state=${state}`
    : `https://oauth.pipedrive.com/oauth/authorize?client_id=${encodeURIComponent(id)}&redirect_uri=${encodeURIComponent(cbUrl(p))}&state=${state}`;
  return json({ ok: true, url });
}
export async function crmOff(env, co, p) {
  if (!PROVIDERS.includes(p)) return json({ ok: false }, 400);
  await env.TAHKV.delete(`crm/${co}/${p}`);
  return json({ ok: true, crm: await crmState(env, co) });
}
async function tokenCall(env, p, form) {
  const id = env[idOf(p) + '_CLIENT_ID'], secret = env[idOf(p) + '_CLIENT_SECRET'];
  const body = new URLSearchParams(form);
  let r;
  if (p === 'hubspot') {
    body.set('client_id', id); body.set('client_secret', secret);
    r = await fetch('https://api.hubapi.com/oauth/v1/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  } else {
    r = await fetch('https://oauth.pipedrive.com/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + btoa(id + ':' + secret) }, body });
  }
  const x = await r.json().catch(() => ({}));
  if (!r.ok || !x.access_token) throw Object.assign(new Error('token ' + r.status + ' ' + (x.error || x.message || '')), { status: r.status, grant: /invalid_grant|BAD_REFRESH_TOKEN|invalid/i.test(JSON.stringify(x)) });
  return x;
}
export async function crmCallback(env, p, request) {
  const u = new URL(request.url), back = (q) => Response.redirect(`${SITE}/account/#inquiries${q}`, 302);
  const st = await env.TAHKV.get(`crmst/${u.searchParams.get('state') || '-'}`, 'json');
  if (!st || st.p !== p || !u.searchParams.get('code')) return back('');
  await env.TAHKV.delete(`crmst/${u.searchParams.get('state')}`);
  try {
    const x = await tokenCall(env, p, { grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: cbUrl(p) });
    const t = { access: x.access_token, refresh: x.refresh_token, exp: Date.now() + ((x.expires_in || 1800) - 60) * 1000, api: x.api_domain || '', ts: Date.now() };
    if (p === 'hubspot') {
      const i = await fetch(`https://api.hubapi.com/oauth/v1/access-tokens/${encodeURIComponent(t.access)}`).then(r => r.json()).catch(() => ({}));
      t.account = i.hub_domain || (i.hub_id ? 'Hub ' + i.hub_id : ''); t.hub = i.hub_id || null;
    } else {
      const i = await fetch(`${t.api}/api/v1/users/me`, { headers: { authorization: 'Bearer ' + t.access } }).then(r => r.json()).catch(() => ({}));
      t.account = (i.data && (i.data.company_domain ? i.data.company_domain + '.pipedrive.com' : i.data.company_name)) || t.api.replace(/^https:\/\//, '');
    }
    await env.TAHKV.put(`crm/${st.co}/${p}`, JSON.stringify(t));
    return back('');
  } catch (e) { console.error('tah crm callback', p, e && e.message); return back(''); }
}

// ---- calling the CRM ---------------------------------------------------------------------------------------------------
async function tokenFor(env, co, p) {
  const k = `crm/${co}/${p}`, t = await env.TAHKV.get(k, 'json');
  if (!t || t.broken) return null;
  if (Date.now() < t.exp) return t;
  try {
    const x = await tokenCall(env, p, { grant_type: 'refresh_token', refresh_token: t.refresh, ...(p === 'hubspot' ? { redirect_uri: cbUrl(p) } : {}) });
    Object.assign(t, { access: x.access_token, refresh: x.refresh_token || t.refresh, exp: Date.now() + ((x.expires_in || 1800) - 60) * 1000, api: x.api_domain || t.api });
    await env.TAHKV.put(k, JSON.stringify(t));
    return t;
  } catch (e) {
    if (e.grant || e.status === 400 || e.status === 401) throw Object.assign(new Error('auth'), { broken: true });
    throw e;
  }
}
async function call(t, p, method, path, body) {
  const base = p === 'hubspot' ? 'https://api.hubapi.com' : t.api;
  const r = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + t.access, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const x = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error('auth ' + r.status), { broken: true });
  if (!r.ok && !(p === 'hubspot' && r.status === 409)) throw new Error(`${p} ${method} ${path} ${r.status} ${JSON.stringify(x).slice(0, 200)}`);
  return { status: r.status, x };
}
// a broken link: a red mark on the dashboard and one e-mail to the maker
async function broke(env, co, p, notify) {
  const k = `crm/${co}/${p}`, t = await env.TAHKV.get(k, 'json');
  if (!t || t.broken) return;
  t.broken = Date.now(); await env.TAHKV.put(k, JSON.stringify(t));
  try { await notify(co, p, NAMES[p]); } catch (e) { console.error('tah crm notify', e && e.message); }
}
async function each(env, co, notify, fn) {
  for (const p of PROVIDERS) {
    if (!crmReady(env, p)) continue;
    try {
      const t = await tokenFor(env, co, p);
      if (t) await fn(p, t);
    } catch (e) {
      if (e && e.broken) await broke(env, co, p, notify);
      else console.error('tah crm', p, e && e.message);
    }
  }
}
const split = (name) => { const s = String(name || '').trim().split(/\s+/); return { first: s[0] || '', last: s.slice(1).join(' ') }; };
async function person(p, t, b) {
  if (p === 'hubspot') {
    const n = split(b.name), props = { email: b.email || undefined, firstname: n.first, lastname: n.last, phone: b.phone || undefined };
    if (b.email) {
      const s = await call(t, p, 'POST', '/crm/v3/objects/contacts/search', { filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: b.email }] }], limit: 1 });
      const hit = s.x.results && s.x.results[0];
      if (hit) return hit.id;
    }
    const c = await call(t, p, 'POST', '/crm/v3/objects/contacts', { properties: props });
    if (c.status === 409) { const m = /Existing ID:\s*(\d+)/.exec(c.x.message || ''); return m ? m[1] : null; }
    return c.x.id;
  }
  if (b.email) {
    const s = await call(t, p, 'GET', `/api/v1/persons/search?term=${encodeURIComponent(b.email)}&fields=email&exact_match=true&limit=1`);
    const hit = s.x.data && s.x.data.items && s.x.data.items[0];
    if (hit) return hit.item.id;
  }
  const c = await call(t, p, 'POST', '/api/v1/persons', { name: b.name || b.email || 'Buyer', ...(b.email ? { email: [{ value: b.email, primary: true }] } : {}), ...(b.phone ? { phone: [{ value: b.phone, primary: true }] } : {}) });
  return c.x.data && c.x.data.id;
}
async function deal(p, t, pid, d) {
  if (p === 'hubspot') {
    const props = { dealname: d.title, pipeline: 'default', dealstage: d.won ? 'closedwon' : 'appointmentscheduled', description: d.note.slice(0, 60000), ...(d.value ? { amount: String(d.value) } : {}), ...(d.currency ? { deal_currency_code: d.currency } : {}) };
    const tryMake = (pp) => call(t, p, 'POST', '/crm/v3/objects/deals', { properties: pp, ...(pid ? { associations: [{ to: { id: pid }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] }] } : {}) });
    let r; try { r = await tryMake(props); } catch (e) { const { deal_currency_code, ...rest } = props; r = await tryMake(rest); }   // a portal without that currency
    return r.x.id;
  }
  const r = await call(t, p, 'POST', '/api/v1/deals', { title: d.title, ...(pid ? { person_id: pid } : {}), ...(d.value ? { value: d.value, currency: d.currency || 'EUR' } : {}), ...(d.won ? { status: 'won' } : {}) });
  const id = r.x.data && r.x.data.id;
  if (id) await call(t, p, 'POST', '/api/v1/notes', { deal_id: id, content: d.html }).catch(e => console.error('tah crm note', e && e.message));
  return id;
}

// an inquiry → contact + deal + details
export async function crmInquiry(env, co, q, notify) {
  if (!PROVIDERS.some(p => crmReady(env, p))) return;
  const photos = q.iid && q.photos ? await plotLinks(env, q.iid, q.photos) : [];
  const lines = [
    `Try a House inquiry: ${q.house}`,
    ...q.rows.map(r => `${r[0]}: ${r[1]}${r[2] ? ' – ' + r[2] : ''}`),
    q.plot ? `Plot: ${q.plot}` : '', q.stage ? `Stage: ${q.stage}` : '', q.timing ? `Timing: ${q.timing}` : '',
    q.info ? `Message: ${q.info}` : '',
    ...photos.map((u, i) => `Plot photo ${i + 1}: ${u}`),
    `House: ${q.link}`, 'Source: Try a House (tryahouse.com)',
  ].filter(Boolean);
  const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const html = lines.map(l => esc(l).replace(/(https:\/\/\S+)/g, '<a href="$1">$1</a>')).join('<br>');
  await each(env, co, notify, async (p, t) => {
    const pid = await person(p, t, { name: q.name, email: q.email, phone: q.phone });
    const id = await deal(p, t, pid, { title: `${q.house} – ${q.name || q.email}`, value: q.value, currency: q.currency, note: lines.join('\n'), html });
    if (id && q.iid) await env.TAHKV.put(`crmdeal/${q.iid}/${p}`, String(id), { expirationTtl: 400 * 86400 });
  });
}
// an accepted offer → that deal won (or a new won deal)
export async function crmWon(env, co, o, notify) {
  if (!PROVIDERS.some(p => crmReady(env, p))) return;
  await each(env, co, notify, async (p, t) => {
    const id = o.inq ? await env.TAHKV.get(`crmdeal/${o.inq}/${p}`) : null;
    if (id) {
      if (p === 'hubspot') await call(t, p, 'PATCH', `/crm/v3/objects/deals/${id}`, { properties: { dealstage: 'closedwon', ...(o.value ? { amount: String(o.value) } : {}) } });
      else {
        await call(t, p, 'PUT', `/api/v1/deals/${id}`, { status: 'won', ...(o.value ? { value: o.value, currency: o.currency } : {}) });
        await call(t, p, 'POST', '/api/v1/notes', { deal_id: Number(id), content: `Offer accepted: <a href="${o.link}">${o.link}</a>` }).catch(() => {});
      }
      return;
    }
    const pid = await person(p, t, { name: o.name, email: o.email });
    const note = `Try a House offer accepted: ${o.house}\nOffer: ${o.link}\nSource: Try a House (tryahouse.com)`;
    await deal(p, t, pid, { title: `${o.house} – ${o.name || o.email}`, value: o.value, currency: o.currency, won: true, note, html: note.replace(/\n/g, '<br>').replace(/(https:\/\/\S+)/g, '<a href="$1">$1</a>') });
  });
}
