/* ============================================================
   electron-main.js — LUMINA Studio OS — Electron Main Process
   Starts the existing Node server, then opens the dashboard
   in a native window. The Windows title bar follows the app theme
   (light/dark) through nativeTheme, driven from electron-preload.js.
   ============================================================ */

const { app, BrowserWindow, Menu, shell, ipcMain, nativeTheme, clipboard, nativeImage } = require('electron');
const path = require('path');

let mainWindow = null;
const PORT = Number(process.env.LUMINA_PORT) || 3001;
const DASHBOARD_URL = `http://localhost:${PORT}/lumina%20dashboard.html`;

const WEB_PREFS = {
    nodeIntegration: false,
    contextIsolation: true,
    preload: path.join(__dirname, 'electron-preload.js')
};

/* ---- Bridge for the page (see electron-preload.js) ---- */
ipcMain.on('lumina:set-theme', (_e, mode) => {
    // Drives the native Windows title bar colour
    nativeTheme.themeSource = mode === 'dark' ? 'dark' : 'light';
    const bg = mode === 'dark' ? '#1b2130' : '#b3bcd6';
    BrowserWindow.getAllWindows().forEach(w => { try { w.setBackgroundColor(bg); } catch (_) {} });
});
ipcMain.on('lumina:quit', () => app.quit());
ipcMain.handle('lumina:copy-image', (_e, dataUrl) => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return false;
    clipboard.writeImage(nativeImage.createFromDataURL(dataUrl));
    return true;
});
// Native screenshot of the calling window → clipboard. Fast, exact pixels, no DOM cloning.
ipcMain.handle('lumina:capture-window', async (e) => {
    const img = await e.sender.capturePage();
    if (img.isEmpty()) return { ok: false };
    clipboard.writeImage(img);
    const size = img.getSize();
    return { ok: true, width: size.width, height: size.height };
});

/* ---- App settings ---- */
app.setName('LUMINA Studio OS');

/* ---- Create the main window ---- */
function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1600,
        height: 960,
        minWidth: 1024,
        minHeight: 600,
        title: '\uD83D\uDC8E Lumina \u2014 Studio Dashboard',
        icon: path.join(__dirname, 'lumina-crystal.ico'),
        backgroundColor: '#eef1f4',
        show: false,                  // show after ready-to-show
        autoHideMenuBar: true,        // clean look, Alt shows menu
        webPreferences: WEB_PREFS
    });

    mainWindow.loadURL(DASHBOARD_URL);

    // Show when ready (avoids white flash)
    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
        mainWindow.focus();
    });

    // Allow detached tab popups, open other links externally
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.includes('detach=')) {
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    width: 1200,
                    height: 800,
                    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0b0d10' : '#eef1f4',
                    icon: path.join(__dirname, 'lumina-crystal.ico'),
                    autoHideMenuBar: true,
                    webPreferences: WEB_PREFS
                }
            };
        }
        shell.openExternal(url);
        return { action: 'deny' };
    });

    // Style child windows (detached tabs)
    mainWindow.webContents.on('did-create-window', (childWindow) => {
        childWindow.webContents.setWindowOpenHandler(({ url }) => {
            shell.openExternal(url);
            return { action: 'deny' };
        });
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

/* ---- Minimal application menu ---- */
function buildMenu() {
    const template = [
        {
            label: 'LUMINA',
            submenu: [
                {
                    label: 'Reload',
                    accelerator: 'CmdOrCtrl+R',
                    click: () => { if (mainWindow) mainWindow.reload(); }
                },
                {
                    label: 'Force Reload',
                    accelerator: 'CmdOrCtrl+Shift+R',
                    click: () => { if (mainWindow) mainWindow.webContents.reloadIgnoringCache(); }
                },
                { type: 'separator' },
                {
                    label: 'Toggle DevTools',
                    accelerator: 'F12',
                    click: () => { if (mainWindow) mainWindow.webContents.toggleDevTools(); }
                },
                { type: 'separator' },
                {
                    label: 'Zoom In',
                    accelerator: 'CmdOrCtrl+=',
                    click: () => {
                        if (mainWindow) {
                            var z = mainWindow.webContents.getZoomLevel();
                            mainWindow.webContents.setZoomLevel(z + 0.5);
                        }
                    }
                },
                {
                    label: 'Zoom Out',
                    accelerator: 'CmdOrCtrl+-',
                    click: () => {
                        if (mainWindow) {
                            var z = mainWindow.webContents.getZoomLevel();
                            mainWindow.webContents.setZoomLevel(z - 0.5);
                        }
                    }
                },
                {
                    label: 'Reset Zoom',
                    accelerator: 'CmdOrCtrl+0',
                    click: () => {
                        if (mainWindow) mainWindow.webContents.setZoomLevel(0);
                    }
                },
                { type: 'separator' },
                {
                    label: 'Quit LUMINA',
                    accelerator: 'Alt+F4',
                    click: () => { app.quit(); }
                }
            ]
        }
    ];

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---- App lifecycle ---- */
app.whenReady().then(() => {
    // Start the server (it self-starts on require)
    require('./server.js');

    // Give the server a moment to bind, then open window
    setTimeout(() => {
        buildMenu();
        createWindow();
    }, 500);
});

app.on('window-all-closed', () => {
    app.quit();
});

// End every live Claude terminal Lumina runs (node-pty) so no claude process is orphaned
app.on('will-quit', () => {
    try { require('./server/lib/pty-sessions').killAllSync(); } catch (_) { /* server not loaded */ }
});

app.on('activate', () => {
    if (mainWindow === null) createWindow();
});
