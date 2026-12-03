const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { app, BrowserWindow, shell } = require('electron');
const { ipcMain } = require('electron');

const INSTALLED_PLUGINS_FILE = 'installed-plugins.json';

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
    window.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

app.whenReady().then(() => {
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
