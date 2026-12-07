const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

let mainWindow;

// Chromium's sandbox cannot start inside an AppImage on distros that restrict
// unprivileged user namespaces (e.g. Ubuntu 24.04+), so the app fails to launch
// when started from a terminal. The AppImage's .desktop entry already passes
// --no-sandbox, but direct AppImage launches do not go through it. The
// APPIMAGE env var is only set by the AppImage runtime, so this never applies
// to `npm start` or a regular (non-AppImage) Linux build.
if (process.platform === 'linux' && process.env.APPIMAGE) {
    app.commandLine.appendSwitch('no-sandbox');
}

function createWindow() {
    const iconPath = path.join(__dirname, 'build', 'icon.png');
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        icon: fs.existsSync(iconPath) ? iconPath : undefined,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    });

    mainWindow.loadFile('index.html');

    // DevTools disabled for production build
    // mainWindow.webContents.openDevTools();
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});

// IPC handlers for file operations
ipcMain.handle('load-file', async (event, filePath) => {
    try {
        const data = fs.readFileSync(filePath);
        return { success: true, data: data };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('save-file', async (event, filePath, data) => {
    try {
        fs.writeFileSync(filePath, Buffer.from(data));
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('show-open-dialog', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [
            { name: 'RXData Files', extensions: ['rxdata'] },
            { name: 'All Files', extensions: ['*'] }
        ]
    });
    return result;
});

ipcMain.handle('show-save-dialog', async (event, options = {}) => {
    const opts = {
        filters: [
            { name: 'RXData Files', extensions: ['rxdata'] },
            { name: 'All Files', extensions: ['*'] }
        ]
    };
    if (options && Array.isArray(options.filters) && options.filters.length > 0) {
        opts.filters = options.filters;
    }
    if (options && typeof options.defaultPath === 'string' && options.defaultPath) {
        opts.defaultPath = options.defaultPath;
    }
    const result = await dialog.showSaveDialog(mainWindow, opts);
    return result;
});