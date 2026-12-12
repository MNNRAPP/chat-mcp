// Stand-in for the Electron app object used by src/main/main.ts.
// isPackaged and getAppPath follow Electron 34.0.0:
// - shell/browser/api/electron_api_app.cc IsPackaged / GetAppPath
// - lib/browser/init.ts and default_app/main.ts set the app path to the
//   directory that contains the launched main script when that directory
//   has no package.json (npm start runs dist/main/main.js).

let releaseReady = () => {};
const ready = new Promise((resolve) => {
    releaseReady = resolve;
});

export const app = {
    get isPackaged() {
        return process.env.TEST_ELECTRON_PACKAGED === '1';
    },
    getAppPath() {
        const appPath = process.env.TEST_APP_PATH;
        if (!appPath) {
            throw new Error('TEST_APP_PATH is not set');
        }
        return appPath;
    },
    whenReady() {
        return ready;
    },
    on() {},
    quit() {},
    exit() {},
};

export class BrowserWindow {
    constructor() {}
    loadFile() {}
}

export const ipcMain = {
    handle() {},
};

export function releaseAppReady() {
    releaseReady();
}
