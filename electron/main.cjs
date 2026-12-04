const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { app, BrowserWindow, protocol, shell } = require('electron');
const { ipcMain } = require('electron');

const INSTALLED_PLUGINS_FILE = 'installed-plugins.json';
const APP_SCHEME = 'app';
const APP_HOST = 'orbit';

// A real, secure origin for the renderer instead of file://, so IndexedDB and
// localStorage behave the same as on the web (file:// origins can fail with
// "Internal error" on some Windows setups).
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    const requestUrl = new URL(request.url);
    if (requestUrl.host !== APP_HOST) {
      return new Response('Not found', { status: 404 });
    }

    let pathname = decodeURIComponent(requestUrl.pathname);
    if (!pathname || pathname === '/') {
      pathname = '/index.html';
    }

    const root = path.join(__dirname, '..', 'dist');
    const filePath = path.normalize(path.join(root, pathname));

    // Reject path traversal outside dist/.
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }

    try {
      const data = await fs.readFile(filePath);
      const mimeType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      return new Response(data, {
        headers: {
          'Content-Type': mimeType,
          'Cache-Control': 'no-cache'
        }
      });
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        return new Response('Not found', { status: 404 });
      }
      return new Response('Internal error', { status: 500 });
    }
  });
}

function getInstalledPluginsFilePath() {
  return path.join(app.getPath('userData'), INSTALLED_PLUGINS_FILE);
}

async function readInstalledPluginsFile() {
  const filePath = getInstalledPluginsFilePath();

  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return null;
    }

    throw error;
  }
}

async function writeInstalledPluginsFile(payload) {
  const filePath = getInstalledPluginsFilePath();
  const dirPath = path.dirname(filePath);

  await fs.mkdir(dirPath, { recursive: true });
  await fs.writeFile(filePath, payload, 'utf8');
}

function createWindow() {
  // Resolve an icon from electron/assets if present (ico/icns/png)
  const iconCandidates = [
    path.join(process.resourcesPath, 'assets', 'icon.ico'),
    path.join(process.resourcesPath, 'assets', 'icon.icns'),
    path.join(process.resourcesPath, 'assets', 'icon.png'),
    path.join(__dirname, 'assets', 'icon.ico'),
    path.join(__dirname, 'assets', 'icon.icns'),
    path.join(__dirname, 'assets', 'icon.png')
  ];

  let resolvedIcon = null;
  for (const p of iconCandidates) {
    try {
      if (fsSync.existsSync(p)) {
        resolvedIcon = p;
        break;
      }
    } catch (err) {
      // ignore
    }
  }

  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    autoHideMenuBar: true,
    icon: resolvedIcon || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const devServerUrl = process.argv[2];
  const isDevServer = Boolean(devServerUrl && /^https?:\/\//i.test(devServerUrl));
  const allowedOrigin = isDevServer ? new URL(devServerUrl).origin : null;
  const devToolsAllowed = isDevServer || process.env.ORBIT_ALLOW_DEVTOOLS === '1';

  // External https links open in the system browser, never in an app window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Only the app itself may navigate this window.
  window.webContents.on('will-navigate', (event, url) => {
    const isAppUrl = allowedOrigin ? url.startsWith(allowedOrigin) : url.startsWith('file://');
    if (isAppUrl) {
      return;
    }

    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  // Block <webview> attachment entirely.
  window.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  // Production builds keep DevTools closed unless explicitly enabled.
  window.webContents.on('before-input-event', (event, input) => {
    if (devToolsAllowed || input.type !== 'keyDown') {
      return;
    }

    const key = String(input.key || '').toLowerCase();
    const devToolsShortcut =
      key === 'f12' ||
      (input.control && input.shift && key === 'i') ||
      (input.meta && input.alt && key === 'i');

    if (devToolsShortcut) {
      event.preventDefault();
    }
  });

  if (isDevServer) {
    window.loadURL(devServerUrl);
    window.webContents.openDevTools({ mode: 'detach' });
  } else {
    window.loadURL(`${APP_SCHEME}://${APP_HOST}/index.html`);
  }
}

app.whenReady().then(() => {
  registerAppProtocol();

  ipcMain.handle('orbit:installedPlugins:get', async () => {
    return await readInstalledPluginsFile();
  });

  ipcMain.handle('orbit:installedPlugins:set', async (_event, payload) => {
    if (typeof payload !== 'string') {
      throw new Error('Installed plugins payload must be a JSON string.');
    }

    await writeInstalledPluginsFile(payload);
    return true;
  });


  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
