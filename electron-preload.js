/* ============================================================
   electron-preload.js — minimal, safe bridge for the dashboard.
   Exposes window.luminaShell:
     setTheme('light'|'dark')  → native title bar follows the theme
     copyImage(pngDataUrl)     → screenshot to the clipboard
     quit()                    → exit the desktop app
   ============================================================ */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('luminaShell', {
    setTheme: (mode) => ipcRenderer.send('lumina:set-theme', mode === 'dark' ? 'dark' : 'light'),
    copyImage: (dataUrl) => ipcRenderer.invoke('lumina:copy-image', String(dataUrl)),
    quit: () => ipcRenderer.send('lumina:quit')
});
