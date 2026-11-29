const { app, BrowserWindow, session, shell } = require('electron');
const path = require('path');
const { startServer } = require('./server');
const { createHub } = require('./remote');

// A fixed port keeps the browser storage (crate, MIDI mappings, API key) between launches.
const PORT = 47651;
const ROOT = __dirname;
const DENIED = ['media', 'geolocation', 'notifications', 'openExternal'];

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (!app.requestSingleInstanceLock()) app.quit();

let win, server, hub;
async function createWindow() {
  hub = createHub(ROOT, 47652);
  const started = await startServer(ROOT, PORT, hub);
  server = started.server;
  const origin = 'http://localhost:' + started.port;

  // Audio-only access is allowed so the output device list can show names (the app never records).
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'media') return callback(!!details && Array.isArray(details.mediaTypes) && details.mediaTypes.length > 0 && details.mediaTypes.every(t => t === 'audio'));
    callback(!DENIED.includes(permission));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin, details) => permission === 'media' ? !!details && details.mediaType === 'audio' : !DENIED.includes(permission));

  win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 360, minHeight: 600,
    title: 'Booth', backgroundColor: '#0d0f13', autoHideMenuBar: true,
    icon: path.join(ROOT, 'icon-512.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  });
  const isNsr = u => { try { const x = new URL(u); return x.protocol === 'https:' && /(^|\.)nosongrequests\.com$/i.test(x.hostname); } catch (e) { return false; } };
  // NoSongRequests opens in its own window with a saved session, so you stay logged in between launches.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isNsr(url)) return { action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 850, title: 'NoSongRequests', autoHideMenuBar: true, webPreferences: { partition: 'persist:nsr', contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    shell.openExternal(url); return { action: 'deny' };
  });
  app.on('web-contents-created', (e, wc) => {
    if (wc.getType() !== 'window' || wc === win.webContents) return;
    wc.setWindowOpenHandler(({ url }) => { if (isNsr(url)) return { action: 'allow' }; shell.openExternal(url); return { action: 'deny' }; });
    wc.on('will-navigate', (ev, url) => { if (!/^https:/i.test(url)) ev.preventDefault(); });
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) { e.preventDefault(); shell.openExternal(url); } });
  // Run with a user gesture so the saved music folders reconnect on their own at launch.
  win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript('window.__boothReconnect && window.__boothReconnect()', true).catch(() => {});
  });
  win.loadURL(origin + '/index.html');
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (hub) hub.close(); if (server) server.close(); app.quit(); });
