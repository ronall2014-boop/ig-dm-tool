import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// load .env (no dependencies)
try { for (const l of fs.readFileSync('.env', 'utf8').split('\n')) { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/); if (m && !l.trim().startsWith('#') && !(m[1] in process.env)) process.env[m[1]] = m[2]; } } catch {}
const E = process.env;
const PORT = +E.PORT || 3000;
const BASE = (E.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const GRAPH = 'https://graph.facebook.com/v27.0';
const DATA_FILE = E.DATA_FILE || './data.json';
const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- storage ----------
let db = { automations: [], contacts: {}, events: [], clicks: [], links: {}, queue: [], seen: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
let saveT; const save = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFileSync(DATA_FILE, JSON.stringify(db)), 200); };
const id = () => crypto.randomBytes(5).toString('hex');
const log = (type, d) => { db.events.push({ t: Date.now(), type, ...d }); if (db.events.length > 5000) db.events.splice(0, 1000); save(); };

// ---------- Instagram API ----------
async function api(p, body, method = 'POST') {
  const r = await fetch(`${GRAPH}${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${E.IG_ACCESS_TOKEN}` }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(JSON.stringify(j.error || j));
  return j;
}
const sendPrivateReply = (commentId, text) => api(`/${E.IG_USER_ID}/messages`, { recipient: { comment_id: commentId }, message: { text } });
const sendDM = (userId, text) => api(`/${E.IG_USER_ID}/messages`, { recipient: { id: userId }, message: { text } });
const replyToComment = (commentId, text) => api(`/${commentId}/replies`, { message: text });

// ---------- message building: tracked links ----------
function trackLinks(text, autoId, userId) {
  return text.replace(/https?:\/\/[^\s]+/g, url => {
    const k = id(); db.links[k] = { url, autoId, userId }; save();
    return `${BASE}/r/${k}`;
  });
}
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
const fill = (t, vars) => t.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

// ---------- matching ----------
function matches(a, text) {
  const t = (text || '').toLowerCase();
  const kws = (a.keywords || []).map(k => k.toLowerCase().trim()).filter(Boolean);
  if (!kws.length) return true; // no keywords = any comment
  return kws.some(k => a.matchMode === 'exact' ? t.trim() === k : t.includes(k));
}
const active = (trigger, mediaId) => db.automations.filter(a => a.enabled && a.trigger === trigger && (!a.mediaId || a.mediaId === mediaId || a.mediaId === 'all'));

// ---------- handlers ----------
async function onComment(c) {
  if (!c?.id || db.seen[c.id]) return; db.seen[c.id] = Date.now();
  if (c.from?.id === E.IG_USER_ID) return; // ignore own comments
  const mediaId = c.media?.id;
  for (const a of active('comment', mediaId)) {
    if (!matches(a, c.text)) continue;
    const user = c.from?.id, username = c.from?.username || '';
    if (a.oncePerUser && db.contacts[`${a.id}:${user}`]) continue;
    db.contacts[`${a.id}:${user}`] = { t: Date.now(), username, lastInteraction: 0 };
    db.queue.push({ k: id(), due: Date.now(), kind: 'private', autoId: a.id, commentId: c.id, user, username });
    if (a.publicReplies?.length) db.queue.push({ k: id(), due: Date.now() + 2000 + Math.random() * 8000, kind: 'public', autoId: a.id, commentId: c.id, user, username });
    log('comment_matched', { autoId: a.id, username, text: c.text });
    break; // one automation per comment
  }
  save();
}
async function onMessage(m) {
  const sender = m.sender?.id; if (!sender || sender === E.IG_USER_ID || m.message?.is_echo) return;
  const mid = m.message?.mid; if (mid && db.seen[mid]) return; if (mid) db.seen[mid] = Date.now();
  for (const k of Object.keys(db.contacts)) if (k.endsWith(`:${sender}`)) db.contacts[k].lastInteraction = Date.now();
  const text = m.message?.text || m.postback?.payload || '';
  const isStory = !!m.message?.reply_to?.story;
  for (const a of active(isStory ? 'story_reply' : 'dm_keyword')) {
    if (!matches(a, text)) continue;
    db.queue.push({ k: id(), due: Date.now(), kind: 'dm', autoId: a.id, user: sender, username: '' });
    log('dm_matched', { autoId: a.id, text }); break;
  }
  save();
}

// ---------- sender queue (rate-limited, with retry) ----------
let busy = false;
async function pump() {
  if (busy) return; busy = true;
  try {
    const now = Date.now();
    const job = db.queue.filter(j => j.due <= now).sort((x, y) => x.due - y.due)[0];
    if (job) {
      db.queue = db.queue.filter(j => j !== job);
      const a = db.automations.find(x => x.id === job.autoId);
      if (a) await run(job, a);
      save();
    }
  } finally { busy = false; }
}
async function run(job, a) {
  const vars = { username: job.username || '' };
  try {
    if (job.kind === 'private') {
      await sendPrivateReply(job.commentId, trackLinks(fill(a.message, vars), a.id, job.user));
      log('dm_sent', { autoId: a.id, user: job.user });
      if (a.followUp?.text) db.queue.push({ k: id(), due: Date.now() + (a.followUp.afterHours || 1) * 3600e3, kind: 'followup', autoId: a.id, user: job.user, username: job.username });
    } else if (job.kind === 'dm') {
      await sendDM(job.user, trackLinks(fill(a.message, vars), a.id, job.user));
      log('dm_sent', { autoId: a.id, user: job.user });
    } else if (job.kind === 'public') {
      await replyToComment(job.commentId, fill(pick(a.publicReplies), vars));
      log('public_reply', { autoId: a.id });
    } else if (job.kind === 'followup') {
      // Meta only allows a follow-up DM within 24h of the user's last message to you
      const c = db.contacts[`${a.id}:${job.user}`];
      if (!c || Date.now() - c.lastInteraction > 23 * 3600e3) { log('followup_skipped', { autoId: a.id, reason: 'outside 24h window' }); return; }
      await sendDM(job.user, trackLinks(fill(a.followUp.text, vars), a.id, job.user));
      log('followup_sent', { autoId: a.id });
    }
  } catch (e) {
    job.tries = (job.tries || 0) + 1;
    log('error', { autoId: a.id, kind: job.kind, error: String(e.message).slice(0, 300) });
    if (job.tries < 3 && !/2534025|"code":100/.test(e.message)) { job.due = Date.now() + 60e3 * job.tries; db.queue.push(job); }
  }
}
setInterval(pump, 1200); // ~50 sends/min max, well under Meta's limits

// ---------- http ----------
const readBody = req => new Promise(r => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
const authed = req => { const h = req.headers.authorization || ''; if (!h.startsWith('Basic ')) return false; const pw = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':'); return E.ADMIN_PASSWORD && crypto.timingSafeEqual(Buffer.from(pw.padEnd(200)), Buffer.from(E.ADMIN_PASSWORD.padEnd(200))) && pw.length === E.ADMIN_PASSWORD.length; };

http.createServer(async (req, res) => {
  const u = new URL(req.url, BASE);
  try {
    // webhook verify
    if (u.pathname === '/webhook' && req.method === 'GET') {
      if (u.searchParams.get('hub.verify_token') === E.VERIFY_TOKEN) { res.writeHead(200); return res.end(u.searchParams.get('hub.challenge')); }
      res.writeHead(403); return res.end();
    }
    // webhook events
    if (u.pathname === '/webhook' && req.method === 'POST') {
      const raw = await readBody(req);
      const sig = (req.headers['x-hub-signature-256'] || '').replace('sha256=', '');
      const exp = crypto.createHmac('sha256', E.APP_SECRET || '').update(raw).digest('hex');
      if (!sig || sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) { res.writeHead(401); return res.end(); }
      res.writeHead(200); res.end('ok');
      const body = JSON.parse(raw);
      for (const en of body.entry || []) {
        for (const ch of en.changes || []) if (ch.field === 'comments') await onComment(ch.value);
        for (const m of en.messaging || []) await onMessage(m);
      }
      return;
    }
    // tracked link
    if (u.pathname.startsWith('/r/')) {
      const l = db.links[u.pathname.slice(3)];
      if (!l) { res.writeHead(404); return res.end('Not found'); }
      db.clicks.push({ t: Date.now(), autoId: l.autoId, userId: l.userId, url: l.url }); save();
      res.writeHead(302, { Location: l.url }); return res.end();
    }
    if (u.pathname === '/privacy') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<h1>Privacy</h1><p>This app is for personal use. It processes Instagram comments and messages only to send automatic replies. Data is stored on the owner\'s own server and is not shared.</p>'); }
    // everything else needs admin
    if (!authed(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="admin"' }); return res.end('Login'); }
    if (u.pathname === '/' ) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(here, 'public/index.html'))); }
    if (u.pathname === '/api/state') {
      const stats = {}; for (const a of db.automations) stats[a.id] = { sent: 0, clicks: 0, errors: 0 };
      for (const e of db.events) if (stats[e.autoId]) { if (e.type === 'dm_sent') stats[e.autoId].sent++; if (e.type === 'error') stats[e.autoId].errors++; }
      for (const c of db.clicks) if (stats[c.autoId]) stats[c.autoId].clicks++;
      return json(res, 200, { automations: db.automations, stats, queue: db.queue.length, events: db.events.slice(-60).reverse(), webhookUrl: `${BASE}/webhook`, configured: !!(E.IG_ACCESS_TOKEN && E.IG_USER_ID && E.APP_SECRET) });
    }
    if (u.pathname === '/api/media') { const j = await api(`/${E.IG_USER_ID}/media?fields=id,caption,permalink,media_type,media_url,thumbnail_url,timestamp&limit=100`, null, 'GET'); return json(res, 200, j); }
    if (u.pathname === '/api/automation' && req.method === 'POST') {
      const a = JSON.parse((await readBody(req)).toString());
      if (a.id) { const i = db.automations.findIndex(x => x.id === a.id); if (i >= 0) db.automations[i] = a; } else { a.id = id(); db.automations.push(a); }
      save(); return json(res, 200, a);
    }
    if (u.pathname === '/api/automation' && req.method === 'DELETE') { db.automations = db.automations.filter(x => x.id !== u.searchParams.get('id')); save(); return json(res, 200, {}); }
    res.writeHead(404); res.end('Not found');
  } catch (e) { console.error(e); if (!res.headersSent) json(res, 500, { error: String(e.message) }); }
}).listen(PORT, () => console.log(`Running on ${BASE}`));
setInterval(() => { const cut = Date.now() - 14 * 864e5; for (const k in db.seen) if (db.seen[k] < cut) delete db.seen[k]; save(); }, 36e5);
