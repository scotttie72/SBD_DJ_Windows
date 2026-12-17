// Phone remote hub. The Booth window talks to it over /host/* (this computer only).
// Phones reach a separate LAN server that only exists while the remote is switched on and PIN-protected.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const REMOTE_FILES = { '/': 'remote.html', '/remote.html': 'remote.html', '/request': 'guest.html', '/guest.html': 'guest.html', '/icon-192.png': 'icon-192.png' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.png': 'image/png' };
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function createHub(appRoot, lanPort) {
  let pin = '', lan = null, lanActual = 0, guestOn = false;
  const guestHits = new Map();
  let gopts = { perHour: 5, gap: 15, block: [] }, glist = [];
  const gvotes = new Map(), voteAt = new Map();
  const nz = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  let state = 'null', library = '[]';
  const phones = new Set(), hosts = new Set(), fails = new Map();

  const send = (res, event, data) => { try { res.write('event: ' + event + '\ndata: ' + data + '\n\n'); } catch (e) {} };
  const status = () => JSON.stringify({ host: hosts.size > 0, phones: phones.size });
  const broadcastStatus = () => { const s = status(); phones.forEach(r => send(r, 'status', s)); hosts.forEach(r => send(r, 'status', s)); };
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const sse = (req, res, set) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n'); set.add(res);
    const beat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch (e) {} }, 15000);
    req.on('close', () => { clearInterval(beat); set.delete(res); broadcastStatus(); });
  };
  const readBody = (req, limit) => new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
  const urls = () => {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push('http://' + a.address + ':' + lanActual);
    return out;
  };

  async function configure(wantOn, newPin, guest, opts) {
    pin = String(newPin || '').replace(/\D/g, ''); guestOn = !!guest;
    if (opts && typeof opts === 'object') gopts = { perHour: Math.max(1, Math.min(50, parseInt(opts.perHour, 10) || 5)), gap: Math.max(0, Math.min(600, parseInt(opts.gap, 10) || 0)), block: (Array.isArray(opts.block) ? opts.block : []).map(nz).filter(Boolean).slice(0, 200) };
    if (pin.length < 4) wantOn = false;
    if (wantOn && !lan) await startLan();
    else if (!wantOn && lan) stopLan();
    return { enabled: !!lan, port: lanActual, urls: lan ? urls() : [], guest: !!lan && guestOn };
  }
  function startLan() {
    return new Promise(resolve => {
      const s = http.createServer(handleRemote);
      const attempt = p => {
        s.removeAllListeners('error');
        s.once('error', e => { if (e.code === 'EADDRINUSE' && p !== 0) attempt(0); else resolve(); });
        s.listen(p, '0.0.0.0', () => { lan = s; lanActual = s.address().port; resolve(); });
      };
      attempt(lanPort);
    });
  }
  function stopLan() {
    phones.forEach(r => { try { r.end(); } catch (e) {} }); phones.clear();
    lan.close(); if (lan.closeAllConnections) lan.closeAllConnections();
    lan = null; lanActual = 0; broadcastStatus();
  }

  function authOk(req, res, given) {
    const ip = req.socket.remoteAddress, f = fails.get(ip) || { n: 0, until: 0 };
    if (f.until > Date.now()) { json(res, 429, { error: 'Too many wrong PINs. Wait a minute.' }); return false; }
    if (typeof given !== 'string' || !pin || given !== pin) {
      f.n++; if (f.n >= 5) { f.until = Date.now() + 60000; f.n = 0; }
      fails.set(ip, f); json(res, 401, { error: 'Wrong PIN' }); return false;
    }
    fails.delete(ip); return true;
  }

  async function handleRemote(req, res) {
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    if (req.method === 'GET' && REMOTE_FILES[p]) {
      const file = path.join(appRoot, REMOTE_FILES[p]);
      return fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'text/plain', 'Cache-Control': 'no-cache' }); res.end(data);
      });
    }
    /* guests: no PIN, and the only thing they can do is send a song request */
    if (p === '/guest/status' && req.method === 'GET') return json(res, 200, { open: guestOn && hosts.size > 0 });
    if (p === '/guest/request' && req.method === 'POST') {
      if (!guestOn) return json(res, 403, { error: 'Requests are closed right now.' });
      if (!hosts.size) return json(res, 503, { error: 'The DJ is not ready right now.' });
      const ip = req.socket.remoteAddress, now = Date.now(), h = (guestHits.get(ip) || []).filter(t => now - t < 3600000);
      if (h.length && now - h[h.length - 1] < gopts.gap * 1000) return json(res, 429, { error: 'Please wait a few seconds before sending another.' });
      if (h.length >= gopts.perHour) return json(res, 429, { error: 'That is plenty for now. Ask the DJ in person.' });
      let b; try { b = JSON.parse(await readBody(req, 2000)); } catch (e) { return json(res, 400, { error: 'Bad request' }); }
      const clean = (v, n) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
      const song = clean(b.song, 120), from = clean(b.from, 30);
      if (song.length < 2) return json(res, 400, { error: 'Type a song and artist first.' });
      { const padded = ' ' + nz(song) + ' '; if (gopts.block.some(t => padded.includes(' ' + t + ' '))) return json(res, 403, { error: 'Sorry, the DJ is not able to play that one tonight. Try another!' }); }
      h.push(now); guestHits.set(ip, h);
      hosts.forEach(r => send(r, 'guest', JSON.stringify({ song, from })));
      return json(res, 200, { ok: true });
    }
    if (p === '/guest/list' && req.method === 'GET') return json(res, 200, guestOn ? glist.slice(0, 12) : []);
    if (p === '/guest/vote' && req.method === 'POST') {
      if (!guestOn || !hosts.size) return json(res, 403, { error: 'Requests are closed right now.' });
      const ip = req.socket.remoteAddress, now = Date.now(); if (now - (voteAt.get(ip) || 0) < 1500) return json(res, 429, { error: 'Slow down a little.' }); voteAt.set(ip, now);
      let b; try { b = JSON.parse(await readBody(req, 500)); } catch (e) { return json(res, 400, { error: 'Bad request' }); }
      const id = String(b.id || ''), it = glist.find(x => x.id === id); if (!it) return json(res, 404, { error: 'That request is no longer on the list.' });
      const seen = gvotes.get(ip) || new Set(); if (seen.has(id)) return json(res, 409, { error: 'You already voted for that one.' });
      if (seen.size >= 30) return json(res, 429, { error: 'That is plenty of votes for now.' });
      seen.add(id); gvotes.set(ip, seen); it.votes = (it.votes || 1) + 1;
      hosts.forEach(r => send(r, 'gvote', JSON.stringify({ id })));
      return json(res, 200, { ok: true, votes: it.votes });
    }
    if (!['/auth', '/events', '/library', '/cmd'].includes(p)) { res.writeHead(404); return res.end(); }
    const given = req.headers['x-pin'] || u.searchParams.get('pin');
    if (!authOk(req, res, given)) return;
    if (p === '/auth') return json(res, 200, { ok: true });
    if (p === '/library') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(library); }
    if (p === '/events') {
      sse(req, res, phones); send(res, 'status', status()); if (state !== 'null') send(res, 'state', state); broadcastStatus(); return;
    }
    if (p === '/cmd' && req.method === 'POST') {
      if (!hosts.size) return json(res, 503, { error: 'Booth is not open on the computer.' });
      let body; try { body = await readBody(req, 200000); JSON.parse(body); } catch (e) { return json(res, 400, { error: 'Bad command' }); }
      hosts.forEach(r => send(r, 'cmd', body)); res.writeHead(204); return res.end();
    }
    res.writeHead(405); res.end();
  }

  async function handleHost(req, res) {
    if (!LOOPBACK.includes(req.socket.remoteAddress)) { res.writeHead(403); return res.end(); }
    const p = new URL(req.url, 'http://x').pathname;
    try {
      if (p === '/host/ping') return json(res, 200, { host: true });
      if (p === '/host/commands' && req.method === 'GET') { sse(req, res, hosts); send(res, 'status', status()); broadcastStatus(); return; }
      if (p === '/host/state' && req.method === 'POST') { state = await readBody(req, 100000); phones.forEach(r => send(r, 'state', state)); res.writeHead(204); return res.end(); }
      if (p === '/host/library' && req.method === 'POST') { library = await readBody(req, 8e6); phones.forEach(r => send(r, 'library', '1')); res.writeHead(204); return res.end(); }
      if (p === '/host/config' && req.method === 'POST') { const c = JSON.parse(await readBody(req, 2000)); return json(res, 200, await configure(!!c.enabled, c.pin, !!c.guest, c.opts)); }
      if (p === '/host/guestlist' && req.method === 'POST') { const a = JSON.parse(await readBody(req, 30000)); glist = (Array.isArray(a) ? a : []).slice(0, 30).map(x => ({ id: String(x.id).slice(0, 40), song: String(x.song || '').slice(0, 120), votes: Math.max(1, Math.min(999, parseInt(x.votes, 10) || 1)) })); res.writeHead(204); return res.end(); }
    } catch (e) { return json(res, 400, { error: String(e.message || e) }); }
    res.writeHead(404); res.end();
  }
  return { handleHost, configure, close() { if (lan) stopLan(); hosts.forEach(r => { try { r.end(); } catch (e) {} }); } };
}
module.exports = { createHub };
