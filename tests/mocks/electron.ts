/**
 * Minimal Node/Vitest stub for the `electron` module.
 *
 * Starting in Electron 45, requiring `node_modules/electron/index.js` outside the Electron runtime
 * triggers an on-demand binary download (`install.js`). Under parallel Vitest workers on a clean
 * CI checkout, concurrent workers race while extracting `node_modules/electron/dist` (`EEXIST`).
 * Aliasing `electron` to this stub keeps unit tests fast, offline-safe, and race-free while
 * preserving the exact `undefined` fallback behavior used outside Electron.
 */

export const app = undefined
export const BrowserWindow = undefined
export const clipboard = undefined
export const contextBridge = undefined
export const dialog = undefined
export const ipcMain = undefined
export const ipcRenderer = undefined
export const nativeTheme = undefined
export const net = undefined
export const protocol = undefined
export const safeStorage = undefined
export const session = undefined
export const shell = undefined
export const systemPreferences = undefined
export const WebContentsView = undefined

export default {}
