// Try a House: houses from the maker's own website (Eva 16.12).
// The maker can always upload drawings; the website is a second way to start. Their own files always win:
// drawings added to a house made from the website rebuild it from those drawings.
//
// 1) /start "Or paste your website" SCANS the site, nothing is built:
//    job.json {"scan_site": "<URL>"} (no files) → the pipeline (drawings chat) posts result.json
//    {"status": "done"|"error", "houses": [{"key","name","url","image","area_m2","buildable": bool, "source": "pdf"|"images"|"plan"}]}
//    ("plan" = a plan picture only, heights estimated: the house always goes to Eva's review; extra "drawings" is ignored)
//    The maker sees "We found N houses on your website" (/start/?scan=<id>&o=<key>, also by e-mail) and picks:
//    free = 1 house, with a plan up to the plan. The rest stay in the list.
// 2) A picked house: job.json {"find_from": "<URL>", "site_house": "<key>"} → the usual pipeline (result "house" = name).
// 3) Dashboard "From your website": the whole list, add/remove any time. Makers with a plan: the site is scanned
//    again weekly; a new house → "New on your website: <name>. Add it?" (added only when the maker says so).
// 4) A house made from the website says so on its card and in the "ready" mail, with "Add drawings".
// 5) Prospects (cold mail): the drawings chat picks the house itself (upload with fromsite + site_house, token).
//
// Tables: tah_scan (one row per scan); tah_jobs.sk (the site house key) and tah_jobs.fromweb (1 = built from the website).

const DAY = 864e5;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error, message) => json({ ok: false, error, message }, status);
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, max).trim();
const okUrl = (u) => { try { const x = new URL(String(u)); return /^https?:$/.test(x.protocol) ? x.href.slice(0, 500) : ''; } catch { return ''; } };
const SCAN_IP_DAY = 3, SCAN_ALL_DAY = 40, RESCAN_PER_DAY = 10;
export const LANGS_OK = ['en', 'et', 'fi', 'sv', 'no', 'de'];

let done = false;
export async function siteTables(env) {
  if (done) return;
  await env.HVLOG.exec('CREATE TABLE IF NOT EXISTS tah_scan (id TEXT PRIMARY KEY, ts INTEGER, updated INTEGER, co TEXT, email TEXT, maker TEXT, site TEXT, status TEXT, houses TEXT, okey TEXT, lang TEXT, ip TEXT, src TEXT, kind TEXT, fresh TEXT, fresh_seen INTEGER)');
  // tryahouse.com/check (kind 'check'): the grade, the check itself, the house picked and the house built from it
  for (const c of ['grade INTEGER', 'chk TEXT', 'best TEXT', 'house TEXT']) { try { await env.HVLOG.exec(`ALTER TABLE tah_scan ADD COLUMN ${c}`); } catch {} }
  done = true;
}

// how many more houses this company may pick: free = 1 (if its free house is not taken yet), a plan = up to the plan
export async function maxPicks(env, k, d, co) {
  const plan = await k.planOf(d, co);
  const n = (await d.prepare(`SELECT COUNT(*) n FROM tah_jobs WHERE co=? AND ip<>? AND status IN ${k.HOLDS_FREE}`).bind(co, k.TRUSTED_IP).first()).n;
  return { plan: !!plan, max: plan ? Math.max(0, plan.houses - n) : (n ? 0 : 1) };
}

function sanitize(list) {
  const out = [], keys = new Set();
  for (const h of Array.isArray(list) ? list.slice(0, 200) : []) {
    const key = clean(h && h.key, 80) || clean(h && h.name, 80).toLowerCase().replace(/\s+/g, '-');
    if (!key || keys.has(key)) continue; keys.add(key);
    const area = parseFloat(h.area_m2);
    out.push({ key, name: clean(h.name, 120) || key, url: okUrl(h.url), image: okUrl(h.image), area: area > 0 && area < 5000 ? Math.round(area) : null,
      buildable: h.buildable === true, source: ['pdf', 'images', 'plan', 'none'].includes(h.source) ? h.source : 'none' });
  }
  return out;
}

// ---- a scan ------------------------------------------------------------------------------------------------------------------
export async function startScan(env, k, { maker, email, site, lang, ip, src, co, kind = 'first' }) {
  await siteTables(env);
  const d = await k.db(env), id = k.newId(), okey = k.newKey(), now = Date.now();
  await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify({ scan_site: 'https://' + site, maker, files: [] }, null, 1));
  await d.prepare('INSERT INTO tah_scan (id, ts, updated, co, email, maker, site, status, okey, lang, ip, src, kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, now, now, co, email, maker, site, 'working', okey, LANGS_OK.includes(lang) ? lang : 'en', ip, src || null, kind).run();
  const err = await k.dispatch(env, id);
  if (err) await d.prepare("UPDATE tah_scan SET status='failed', updated=? WHERE id=?").bind(Date.now(), id).run();
  return { id, okey, err };
}

// from handleUpload: "Or paste your website" without files → a scan (the page shows the list, nothing is built yet)
export async function uploadScan(request, env, ctx, k, { maker, email, site, lang, src, trusted }) {
  await siteTables(env);
  const d = await k.db(env), ip = trusted ? k.TRUSTED_IP : await k.ipKey(request), since = Date.now() - DAY;
  if (!trusted) {
    const [mine, all] = await Promise.all([
      d.prepare('SELECT COUNT(*) n FROM tah_scan WHERE ip=? AND ts>?').bind(ip, since).first(),
      d.prepare("SELECT COUNT(*) n FROM tah_scan WHERE ts>? AND kind='first'").bind(since).first(),
    ]);
    if (mine.n >= SCAN_IP_DAY || all.n >= SCAN_ALL_DAY) return fail(429, 'busy', 'We have many houses in the works today. Please try again tomorrow.');
  }
  const co = k.companyKey(email);
  if (!trusted) await k.upsertContact(env, { email, company: maker, website: site.split('/')[0], src, co });
  // the language of the page: their pages and mails speak it (until they choose otherwise)
  if (LANGS_OK.includes(lang)) {
    const m = await k.makerOf(env, co), cur = await d.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(m.co).first();
    if (!cur || !cur.langs) await d.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([lang]), m.co).run();
  }
  const s = await startScan(env, k, { maker, email, site, lang, ip, src, co });
  if (!trusted) ctx.waitUntil(k.mailEva(env, `Try a House: kodulehe skann – ${maker}`,
    `${maker} (${email}) andis kodulehe: https://${site}\nSkann käivitus${s.err ? ' EBAÕNNESTUS: ' + s.err : ''}. Midagi ei ehitata enne tootja valikut.\n\nVaade: https://tryahouse.com/start/?scan=${s.id}&o=${s.okey}`));
  return json({ ok: true, scan: s.id, o: s.okey });
}

// ---- tryahouse.com/check (Eva 28.12): grade the website, then build its best house free --------------------------------------
// job.json {"site_check": "<URL>", "maker": "<domain>"} → result {"status": "done", "route": "check", "check": {blocked, why, final_url,
// signals: {three_d, ar, tour, price, inquiry, mobile, drawings, vendor}, grade, house_pages, config_page}, houses, best}
// The check itself costs nothing; the house goes through the usual free-house rule (build → gateStart: day limit, free mailbox confirms).
export async function startCheck(request, env, ctx, k, { email, site, lang, src }) {
  await siteTables(env);
  const d = await k.db(env), ip = await k.ipKey(request), since = Date.now() - DAY;
  const [mine, all] = await Promise.all([
    d.prepare('SELECT COUNT(*) n FROM tah_scan WHERE ip=? AND ts>?').bind(ip, since).first(),
    d.prepare("SELECT COUNT(*) n FROM tah_scan WHERE ts>? AND kind IN ('first','check')").bind(since).first(),
  ]);
  if (mine.n >= SCAN_IP_DAY || all.n >= SCAN_ALL_DAY) return fail(429, 'busy', 'busy');
  const co = k.companyKey(email), domain = site.split('/')[0].replace(/^www\./, ''), now = Date.now();
  await k.upsertContact(env, { email, company: domain, website: site.split('/')[0], src: src || 'check', co });
  if (LANGS_OK.includes(lang)) {
    const m = await k.makerOf(env, co), cur = await d.prepare('SELECT langs FROM tah_maker WHERE co=?').bind(m.co).first();
    if (!cur || !cur.langs) await d.prepare('UPDATE tah_maker SET langs=? WHERE co=?').bind(JSON.stringify([lang]), m.co).run();
  }
  const id = k.newId(), okey = k.newKey();
  await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify({ site_check: 'https://' + site, maker: domain, files: [] }, null, 1));
  await d.prepare('INSERT INTO tah_scan (id, ts, updated, co, email, maker, site, status, okey, lang, ip, src, kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, now, now, co, email, domain, site, 'working', okey, LANGS_OK.includes(lang) ? lang : 'en', ip, src || null, 'check').run();
  const err = await k.dispatch(env, id);
  if (err) { await d.prepare("UPDATE tah_scan SET status='failed', updated=? WHERE id=?").bind(Date.now(), id).run(); return fail(503, 'start', 'start'); }
  return json({ ok: true, id, o: okey });
}
const SIG = ['three_d', 'ar', 'price', 'inquiry', 'mobile', 'drawings', 'tour'];
function cleanCheck(c) {
  c = c && typeof c === 'object' ? c : {};
  const s = c.signals && typeof c.signals === 'object' ? c.signals : {};
  const g = Math.round(Number(c.grade));
  return { blocked: !!c.blocked, why: clean(c.why, 200), grade: g >= 0 && g <= 100 ? g : null,
    signals: { ...Object.fromEntries(SIG.map(x => [x, s[x] === true])), vendor: clean(s.vendor, 60) || null } };
}
async function checkDone(env, ctx, k, d, row, res) {
  const chk = cleanCheck(res && res.check), houses = sanitize(res && res.houses);
  const b = res && res.best && typeof res.best === 'object' ? { key: clean(res.best.key, 80), name: clean(res.best.name, 120) } : null;
  const best = b && houses.find(h => h.key === b.key && h.buildable) ? b : null;
  const ok = res && res.status === 'done' && chk.grade != null;
  await d.prepare('UPDATE tah_scan SET status=?, houses=?, updated=?, grade=?, chk=?, best=? WHERE id=?')
    .bind(ok ? 'done' : 'failed', JSON.stringify(houses), Date.now(), chk.grade, JSON.stringify(chk), best ? JSON.stringify(best) : null, row.id).run();
  let built = null;
  if (ok && !chk.blocked && best) {   // the free house from the website, by the usual rules (one free house per company)
    const r = await build(env, ctx, k, d, { ...row, houses: JSON.stringify(houses) }, [best.key], null);
    if (r.out && r.out[0]) { built = r.out[0]; await d.prepare('UPDATE tah_scan SET house=? WHERE id=?').bind(built.id, row.id).run(); }
  }
  ctx.waitUntil(k.mailEva(env, `Try a House: kodulehe kontroll – ${row.site.split('/')[0]} ${chk.grade != null ? chk.grade + '/100' : '(ebaõnnestus)'}`,
    `${row.email}: https://${row.site}\n${chk.blocked ? 'Kodulehte ei saanud lugeda' + (chk.why ? ' (' + chk.why + ')' : '') + '.' :
      `Hinne ${chk.grade}/100: ` + SIG.filter(x => x !== 'tour').map(x => (chk.signals[x] ? '✓ ' : '✗ ') + x).join(', ') + (chk.signals.vendor ? `\nKonfiguraator: ${chk.signals.vendor}` : '')}
${best ? `Parim maja: ${best.name}${built ? ' – ehitus: https://tryahouse.com/admin/#' + built.id : ' – ei ehitatud (tasuta maja juba kasutatud)'}` : 'Ehitatavat maja ei leitud.'}\n\nAdmin: https://tryahouse.com/admin/#checks`));
  return json({ ok: true });
}

// the pipeline's answer to a scan (handleDone, when the id is a scan)
export async function scanDone(env, ctx, k, id, res) {
  await siteTables(env);
  const d = await k.db(env);
  const row = await d.prepare('SELECT * FROM tah_scan WHERE id=?').bind(id).first();
  if (!row) return null;
  if (row.kind === 'check') return checkDone(env, ctx, k, d, row, res);
  const houses = sanitize(res && res.houses);
  const status = res && res.status === 'error' && !houses.length ? 'failed' : 'done';
  let fresh = [];
  if (row.kind === 'rescan') {   // what is new since the earlier scans of this company
    const { results } = await d.prepare("SELECT houses FROM tah_scan WHERE co=? AND id<>? AND status='done'").bind(row.co, id).all();
    const known = new Set(results.flatMap(r => { try { return JSON.parse(r.houses || '[]').map(h => h.key); } catch { return []; } }));
    fresh = houses.filter(h => !known.has(h.key) && h.buildable).map(h => h.key);
  }
  await d.prepare('UPDATE tah_scan SET status=?, houses=?, updated=?, fresh=? WHERE id=?').bind(status, JSON.stringify(houses), Date.now(), fresh.length ? JSON.stringify(fresh) : null, id).run();
  if (row.ip === k.TRUSTED_IP) return json({ ok: true, status });
  const lang = await k.mailLang(env, row.email, row.co);
  const base = `https://tryahouse.com${lang === 'en' ? '' : '/' + lang}`;
  if (row.kind === 'rescan') {
    if (fresh.length) {
      const h = houses.find(x => x.key === fresh[0]);
      ctx.waitUntil(k.mailMakerKind(env, row.email, lang, 'newsite', { house: h.name, site: row.site.split('/')[0], href: `${base}/account/#web` }));
      ctx.waitUntil(k.mailEva(env, `Try a House: uus maja tootja kodulehel – ${row.maker}`, `${row.maker}: kodulehelt leiti uus maja ${fresh.map(x => houses.find(h => h.key === x).name).join(', ')}. Tootja sai kirja; lisatakse ainult tema märkimisel.`));
    }
    return json({ ok: true, status });
  }
  const n = houses.filter(h => h.buildable).length;
  ctx.waitUntil(k.mailMakerKind(env, row.email, lang, n === 0 ? 'scan0' : n === 1 ? 'scan1' : 'scan',
    { n, site: row.site.split('/')[0], href: n ? `${base}/start/?scan=${id}&o=${row.okey}` : `${base}/start/` }));
  ctx.waitUntil(k.mailEva(env, `Try a House: kodulehe skann valmis – ${row.maker} (${n} ehitatavat)`,
    `${row.maker} (${row.email}): https://${row.site}\nLeitud ${houses.length} maja, neist joonistega ${n}.\n${houses.map(h => `- ${h.name}${h.area ? ' ' + h.area + ' m²' : ''}${h.buildable ? '' : ' (jooniseid pole)'}`).join('\n')}\n\nVaade: https://tryahouse.com/start/?scan=${id}&o=${row.okey}`));
  return json({ ok: true, status });
}

async function view(env, k, d, row) {
  const houses = JSON.parse(row.houses || '[]');
  const { results } = await d.prepare("SELECT id, sk, okey FROM tah_jobs WHERE co=? AND sk IS NOT NULL AND status NOT IN ('gone','replaced')").bind(row.co).all();
  const added = Object.fromEntries(results.map(r => [r.sk, r.id]));
  const { plan, max } = await maxPicks(env, k, d, row.co);
  if (row.kind === 'check') {
    let chk = null, best = null; try { chk = JSON.parse(row.chk || 'null'); best = JSON.parse(row.best || 'null'); } catch {}
    const j = row.house && await d.prepare('SELECT id, house, status, okey FROM tah_jobs WHERE id=?').bind(row.house).first();
    return { id: row.id, kind: 'check', site: row.site, status: row.status, check: chk, best: best && { name: best.name },
      house: j ? { id: j.id, name: j.house, ready: j.status === 'published', confirm: j.status === 'confirm', waiting: j.status === 'waiting' } : null };
  }
  return { id: row.id, site: row.site, status: row.status, ts: row.ts, maker: row.maker, plan, max,
    houses: houses.map(h => ({ key: h.key, name: h.name, image: h.image, area: h.area, buildable: h.buildable, source: h.source, added: added[h.key] || null })) };
}

// build the picked houses (the free one, or up to the plan)
async function build(env, ctx, k, d, scan, keys, by) {
  const houses = JSON.parse(scan.houses || '[]'), { max } = await maxPicks(env, k, d, scan.co);
  const want = [...new Set(keys)].map(x => houses.find(h => h.key === x)).filter(h => h && h.buildable);
  if (!want.length) return { err: fail(400, 'pick', 'Choose a house.') };
  const { results } = await d.prepare("SELECT sk FROM tah_jobs WHERE co=? AND sk IS NOT NULL AND status NOT IN ('gone','replaced')").bind(scan.co).all();
  const have = new Set(results.map(r => r.sk)), todo = want.filter(h => !have.has(h.key));
  if (todo.length > max) return { err: fail(409, 'limit', max ? `Up to ${max}.` : 'No room for more houses.') };
  const out = [];
  for (const h of todo) {
    const id = k.newId(), okey = k.newKey(), now = Date.now();
    const job = { maker: scan.maker, house: h.name, files: [], website: scan.site.split('/')[0], find_from: h.url || 'https://' + scan.site, site_house: h.key };
    if (h.area) job.gross_m2 = h.area;
    await env.TAHKV.put(`job/${id}/in/job.json`, JSON.stringify(job, null, 1));
    await d.prepare('INSERT INTO tah_jobs (id, ts, updated, maker, house, email, note, gross, files, status, runs, ip, src, co, hk, reasons, website, okey, sk, fromweb) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,1)')
      .bind(id, now, now, scan.maker, h.name, by || scan.email, null, h.area || null, '[]', 'queued', scan.ip, scan.src, scan.co, k.houseKey(h.name), null, job.website, okey, h.key).run();
    // a free mailbox starts from the e-mail link; at most the day's limit (tah.js gateStart); a signed-in maker (by) is confirmed
    const g = scan.ip === k.TRUSTED_IP ? { state: 'started', err: await k.startJob(env, id) } : await k.gateStart(env, id, { email: by || scan.email, confirmed: !!by }), e = g.err;
    out.push({ id, o: okey, house: h.name, ...(g.state === 'confirm' ? { confirm: true } : {}) });
    if (scan.ip !== k.TRUSTED_IP) {
      const row = { house: h.name, email: by || scan.email, ip: scan.ip, okey, co: scan.co };
      ctx.waitUntil(g.state === 'confirm' ? k.mailMaker(env, 'confirm', row, id, { href: k.confirmLink(id, okey) }) : k.mailMaker(env, 'upload', row, id));
      ctx.waitUntil(k.mailEva(env, `Try a House: maja kodulehelt – ${scan.maker}, ${h.name}`,
        `${scan.maker} valis kodulehelt maja „${h.name}“ (${h.url || scan.site}).${g.state === 'confirm' ? '\nTasuta postkast: ehitus algab, kui tootja klõpsab kirjas linki.' : g.state === 'waiting' ? '\nPäevalimiit täis: töö ootab homseni.' : e ? '\nTöö käivitamine ebaõnnestus: ' + e : '\nTöö käivitus.'}\n\nJärjekord: https://tryahouse.com/admin/#${id}`));
    }
  }
  return { out };
}

// GET /api/tah/scan/<id>?o=<key>   POST /api/tah/scan/<id>/pick {o, keys}
export async function handleScan(request, env, ctx, k, parts) {
  await siteTables(env);
  const [id, what] = parts, d = await k.db(env);
  const row = /^[a-z0-9]{8,12}$/.test(id || '') && await d.prepare('SELECT * FROM tah_scan WHERE id=?').bind(id).first();
  const u = new URL(request.url);
  let body = {}; if (request.method === 'POST') { try { body = await request.json(); } catch {} }
  if (!row || !(k.ownerOk(row, body.o || u.searchParams.get('o')) || k.tokenOk(request, env))) return fail(404, 'not_found', 'No such scan.');
  if (what === 'pick' && request.method === 'POST') {
    const r = await build(env, ctx, k, d, row, Array.isArray(body.keys) ? body.keys.map(x => clean(x, 80)) : [], null);
    return r.err || json({ ok: true, houses: r.out });
  }
  return json({ ok: true, ...(await view(env, k, d, row)) });
}

// ---- dashboard -----------------------------------------------------------------------------------------------------------------
export async function dashSite(env, k, d, co) {
  await siteTables(env);
  const last = await d.prepare("SELECT * FROM tah_scan WHERE co=? ORDER BY CASE WHEN status='done' THEN 0 ELSE 1 END, ts DESC LIMIT 1").bind(co).first();
  const busy = await d.prepare("SELECT site FROM tah_scan WHERE co=? AND status='working' AND ts>? ORDER BY ts DESC LIMIT 1").bind(co, Date.now() - DAY).first();
  if (!last) return { scan: null, busy: busy ? busy.site : null, fresh: [] };
  const v = await view(env, k, d, last);
  let fresh = [];
  const r = await d.prepare("SELECT fresh FROM tah_scan WHERE co=? AND fresh IS NOT NULL AND fresh_seen IS NULL ORDER BY ts DESC LIMIT 1").bind(co).first();
  try { fresh = r ? JSON.parse(r.fresh).filter(x => v.houses.some(h => h.key === x && !h.added)) : []; } catch {}
  return { scan: v, busy: busy && busy.site !== last.site ? busy.site : (last.status === 'working' ? last.site : null), fresh };
}
export async function dashSiteAction(request, env, ctx, k, d, who, what, body) {
  await siteTables(env);
  const { co, email } = who;
  if (what === 'site-scan') {   // a first scan (or a new address) from the dashboard
    const site = k.cleanSite(body.site);
    if (!site) return fail(400, 'site', 'Check the address.');
    const recent = await d.prepare('SELECT COUNT(*) n FROM tah_scan WHERE co=? AND ts>?').bind(co, Date.now() - DAY).first();
    if (recent.n >= 3) return fail(429, 'busy', 'Please try again tomorrow.');
    const m = await d.prepare('SELECT maker FROM tah_jobs WHERE co=? ORDER BY ts DESC LIMIT 1').bind(co).first();
    const lang = await k.mailLang(env, email, co);
    const s = await startScan(env, k, { maker: (m && m.maker) || co, email, site, lang, ip: 'dash', src: null, co });
    return s.err ? fail(502, 'start', 'Could not start. Please try again.') : json({ ok: true, site });
  }
  if (what === 'site-add') {
    const scan = await d.prepare("SELECT * FROM tah_scan WHERE co=? AND status='done' ORDER BY ts DESC LIMIT 1").bind(co).first();
    if (!scan) return fail(404, 'not_found', 'No list yet.');
    const r = await build(env, ctx, k, d, scan, [clean(body.key, 80)], email);
    return r.err || json({ ok: true, houses: r.out });
  }
  if (what === 'site-remove') {   // the house leaves the account (and the website); the list keeps it, it can be added again
    const row = await d.prepare("SELECT id, house FROM tah_jobs WHERE id=? AND co=? AND sk IS NOT NULL").bind(clean(body.id, 12), co).first();
    if (!row) return fail(404, 'not_found', 'No such house.');
    await d.prepare("UPDATE tah_jobs SET status='gone', paid=0, updated=? WHERE id=?").bind(Date.now(), row.id).run();
    return json({ ok: true });
  }
  if (what === 'site-seen') {
    await d.prepare('UPDATE tah_scan SET fresh_seen=? WHERE co=? AND fresh IS NOT NULL AND fresh_seen IS NULL').bind(Date.now(), co).run();
    return json({ ok: true });
  }
  return null;
}

// ---- weekly: makers with a plan, their website again ---------------------------------------------------------------------------
export async function weeklyRescan(env, k) {
  await siteTables(env);
  const d = await k.db(env);
  let acct = []; try { acct = (await d.prepare("SELECT DISTINCT co FROM tah_acct WHERE status IN ('active','trialing','past_due')").all()).results.map(r => r.co); } catch { return; }
  let n = 0;
  for (const co of acct) {
    if (n >= RESCAN_PER_DAY) break;
    const last = await d.prepare("SELECT * FROM tah_scan WHERE co=? ORDER BY ts DESC LIMIT 1").bind(co).first();
    if (!last || last.ts > Date.now() - 7 * DAY) continue;
    const ok = await d.prepare("SELECT COUNT(*) n FROM tah_scan WHERE co=? AND status='done'").bind(co).first();
    if (!ok.n) continue;   // the site was never read: no point in asking again every week
    await startScan(env, k, { maker: last.maker, email: last.email, site: last.site, lang: last.lang, ip: 'weekly', src: null, co, kind: 'rescan' });
    n++;
  }
}

// ---- admin: Eva scans a website and makes prospects from it (no mails; the drawings chat checks the result) -----------------
export async function adminSite(request, env, ctx, k, what, id, markProspect, h) {
  await siteTables(env);
  const d = await k.db(env);
  if (what === 'site-scan' && request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const site = k.cleanSite(b.site);
    if (!site) return fail(400, 'site', 'Check the address.');
    const lang = LANGS_OK.includes(b.lang) ? b.lang : 'en';
    const s = await startScan(env, k, { maker: clean(b.maker, 120) || site.split('/')[0], email: '', site, lang, ip: k.TRUSTED_IP, src: 'admin', co: 'site:' + site.split('/')[0] });
    return s.err ? fail(502, 'start', 'Could not start: ' + s.err) : json({ ok: true, id: s.id });
  }
  if (what === 'site-scan' && id) {
    const row = await d.prepare('SELECT * FROM tah_scan WHERE id=?').bind(id).first();
    if (!row) return fail(404, 'not_found', 'No such scan.');
    const houses = JSON.parse(row.houses || '[]');
    const dom = row.site.split('/')[0];
    const { results } = await d.prepare("SELECT id, sk FROM tah_jobs WHERE website=? AND sk IS NOT NULL AND status NOT IN ('gone','replaced')").bind(dom).all();
    const made = Object.fromEntries(results.map(r => [r.sk, r.id]));
    return json({ ok: true, id: row.id, site: row.site, status: row.status, maker: row.maker, lang: row.lang, houses: houses.map(x => ({ ...x, job: made[x.key] || null })) });
  }
  if (what === 'prospect-email' && request.method === 'POST') return adminProspectEmail(env, k, await request.json().catch(() => ({})));
  if (what === 'site-prospect' && request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    let scan = await d.prepare('SELECT * FROM tah_scan WHERE id=?').bind(clean(b.scan, 12)).first();
    let x = scan && JSON.parse(scan.houses || '[]').find(z => z.key === clean(b.key, 80));
    // or straight from one house's page (Eva gives the URL and the name): no scan
    if (!scan && b.url && clean(b.house, 120)) {
      let u; try { u = new URL(String(b.url)); } catch { return fail(400, 'url', 'Check the address.'); }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail(400, 'url', 'Check the address.');
      const dom = u.hostname.replace(/^www\./, '');
      const key = clean(b.house, 120).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'house';
      scan = { maker: clean(b.maker, 120) || dom, lang: LANGS_OK.includes(b.lang) ? b.lang : 'en', site: dom, co: 'site:' + dom };
      x = { key, name: clean(b.house, 120), url: u.href };
    }
    if (!x) return fail(404, 'not_found', 'No such house in this scan.');
    const jid = k.newId(), okey = k.newKey(), now = Date.now(), maker = clean(b.maker, 120) || scan.maker, lang = LANGS_OK.includes(b.lang) ? b.lang : scan.lang;
    const job = { maker, house: x.name, files: [], website: scan.site.split('/')[0], find_from: x.url || 'https://' + scan.site, site_house: x.key };
    if (x.area) job.gross_m2 = x.area;
    await env.TAHKV.put(`job/${jid}/in/job.json`, JSON.stringify(job, null, 1));
    await d.prepare('INSERT INTO tah_jobs (id, ts, updated, maker, house, email, note, gross, files, status, runs, ip, src, co, hk, reasons, website, okey, sk, fromweb) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,1)')
      .bind(jid, now, now, maker, x.name, clean(b.email, 200) || '', null, x.area || null, '[]', 'queued', k.TRUSTED_IP, 'admin', scan.co, k.houseKey(x.name), null, job.website, okey, x.key).run();
    const e = await k.startJob(env, jid);
    // the maker's address only if Eva gives it; without it the company is the website's domain (nothing is mailed)
    const r = await (await markProspect(env, h, jid, { maker, website: job.website, lang, email: clean(b.email, 200) })).json();
    return json({ ok: !e, id: jid, link: r.link || `https://tryahouse.com/h/${jid}`, err: e || null });
  }
  return null;
}

export async function adminProspectEmail(env, k, b) {
  const d = await k.db(env), id = clean(b.id, 12), email = clean(b.email, 200).toLowerCase();
  const row = await d.prepare('SELECT id, website FROM tah_jobs WHERE id=? AND prospect=1').bind(id).first();
  if (!row) return fail(404, 'not_found', 'No such prospect.');
  const co = email ? k.companyKey(email) : String(row.website || '').split('/')[0].replace(/^www\./, '');
  await d.prepare('UPDATE tah_jobs SET email=?, co=? WHERE id=?').bind(email, co, id).run();
  return json({ ok: true, id, email, co });
}
