const { app, BrowserWindow, session, shell, powerSaveBlocker, screen } = require('electron');
// Keep the music steady: do not slow the window when it is covered or in the background, and do not let Windows sleep while Booth is open.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
let psb = null;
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
  const started = await startServer(ROOT, PORT, hub, path.join(app.getPath('userData'), 'web'));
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
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(origin + '/screen.html')) {
      // The video screen: use the attached monitor in full screen when there is one, otherwise a normal window.
      const ds = screen.getAllDisplays(), pr = screen.getPrimaryDisplay(), ext = ds.find(x => x.id !== pr.id);
      const pos = ext ? { x: ext.bounds.x, y: ext.bounds.y, width: ext.bounds.width, height: ext.bounds.height, fullscreen: true } : { width: 960, height: 540 };
      return { action: 'allow', overrideBrowserWindowOptions: Object.assign({ backgroundColor: '#000000', autoHideMenuBar: true, title: 'Booth video screen', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } }, pos) };
    }
    shell.openExternal(url); return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) { e.preventDefault(); shell.openExternal(url); } });
  // Run with a user gesture so the saved music folders reconnect on their own at launch.
  win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript('window.__boothReconnect && window.__boothReconnect()', true).catch(() => {});
  });
  win.loadURL(origin + '/index.html');
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(() => { try { psb = powerSaveBlocker.start('prevent-app-suspension'); } catch (e) {} createWindow(); });
app.on('window-all-closed', () => { if (hub) hub.close(); if (server) server.close(); app.quit(); });
