// Tiny static file server so Booth runs from http://localhost.
// YouTube refuses to play embeds from file:// pages, so the app cannot load its files directly.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

const ALLOWED = new Set(['index.html', 'sw.js', 'manifest.webmanifest', 'remote.html', 'screen.html', 'icon-192.png', 'icon-512.png', 'maskable-512.png']);


// ---- In-app update: new web files are unpacked into the user data folder and served instead of the bundled ones. ----
const UPDATABLE = new Set(['index.html', 'sw.js', 'manifest.webmanifest', 'remote.html', 'screen.html']);
function readZip(buf) {
  let e = -1; for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65600); i--) { if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; } }
  if (e < 0) throw new Error('That is not a zip file.');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16); const out = []; let total = 0;
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The zip file is damaged.');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24), nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl); p += 46 + nl + el + cl;
    const base = name.split('/').pop();
    if (name.endsWith('/') || !UPDATABLE.has(base) || name.includes('..')) continue;
    total += usize; if (total > 60e6) throw new Error('The update is too large.');
    const ln = buf.readUInt16LE(lo + 26), le = buf.readUInt16LE(lo + 28), start = lo + 30 + ln + le, raw = buf.subarray(start, start + csize);
    const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error('Unsupported zip compression.');
    out.push({ base, data });
  }
  return out;
}
function prepOverride(dir, root) {
  try {
    const sig = require('crypto').createHash('sha1').update(fs.readFileSync(path.join(root, 'index.html'))).digest('hex'), mp = path.join(dir, 'meta.json');   // content hash: file dates inside the installer are not stable
    let m = null; try { m = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch (e) {}
    if (m && m.base !== sig) fs.rmSync(dir, { recursive: true, force: true });   // a newer installer replaced the bundled files
    fs.mkdirSync(dir, { recursive: true }); if (!m || m.base !== sig) fs.writeFileSync(mp, JSON.stringify({ base: sig }));
  } catch (e) {}
}
function trusted(req, port) {
  const ok = h => h === 'localhost:' + port || h === '127.0.0.1:' + port, o = req.headers.origin;
  return req.headers['x-booth-update'] === '1' && ok(req.headers.host || '') && (!o || o === 'http://localhost:' + port || o === 'http://127.0.0.1:' + port);
}
function handleUpdate(req, res, dir, port) {
  const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (req.method === 'GET') return send(200, { ok: true, custom: fs.existsSync(path.join(dir, 'index.html')) });
  if (req.method !== 'POST' || !trusted(req, port)) return send(403, { error: 'Not allowed.' });
  if (req.url.startsWith('/__update/reset')) { try { fs.readdirSync(dir).forEach(f => { if (UPDATABLE.has(f)) fs.rmSync(path.join(dir, f), { force: true }); }); } catch (e) {} return send(200, { ok: true }); }
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > 60e6) { req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    try {
      const files = readZip(Buffer.concat(chunks));
      if (!files.some(f => f.base === 'index.html')) throw new Error('That zip has no index.html. Choose booth-native-flat.zip or booth-pages.zip.');
      files.forEach(f => fs.writeFileSync(path.join(dir, f.base), f.data));
      send(200, { ok: true, files: files.map(f => f.base) });
    } catch (e) { send(400, { error: e.message || String(e) }); }
  });
}

function startServer(root, preferredPort, hub, overrideDir) {
  if (overrideDir) prepOverride(overrideDir, root);
  const server = http.createServer((req, res) => {
    if (hub && req.url.startsWith('/host/')) return hub.handleHost(req, res);
    if (overrideDir && req.url.startsWith('/__update')) return handleUpdate(req, res, overrideDir, server.address().port);
    let p;
    try { p = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(root, p));
    if (path.dirname(file) !== root || !ALLOWED.has(path.basename(file))) { res.writeHead(404); return res.end('Not found'); }
    let serve = file; if (overrideDir && UPDATABLE.has(path.basename(file))) { const o = path.join(overrideDir, path.basename(file)); if (fs.existsSync(o)) serve = o; }
    fs.readFile(serve, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    const listen = port => {
      server.once('error', err => { if (err.code === 'EADDRINUSE' && port !== 0) listen(0); else reject(err); });
      server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    };
    listen(preferredPort);
  });
}
module.exports = { startServer };
