import { contextBridge, ipcRenderer } from "electron";

export interface DesktopApiBridge {
  getEngineStatus: () => Promise<unknown>;
  getMarketSnapshot: () => Promise<unknown>;
  getForecastSnapshot: () => Promise<unknown>;
  getSymbolCharts: (symbol: string) => Promise<unknown>;
  setFocusedAsset: (symbol: string, interval: "15m" | "1h" | "4h" | "1d") => Promise<unknown>;
  getTradableSymbols: () => Promise<unknown>;
  getExecutionSnapshot: () => Promise<unknown>;
  placeOrder: (payload: Record<string, unknown>) => Promise<unknown>;
  closeOrder: (clientOrderId: string, reason?: string) => Promise<unknown>;
  closeAllOrders: (reason?: string) => Promise<unknown>;
  refreshLiveNow: () => Promise<unknown>;
  resetPaperBalance: (balance?: number) => Promise<unknown>;
  controlEngine: (action: "START" | "PAUSE") => Promise<unknown>;
  getConfig: () => Promise<unknown>;
  saveConfig: (partial: Record<string, unknown>) => Promise<unknown>;
  getDbStats: () => Promise<unknown>;
  getRecentLogs: (limit?: number) => Promise<unknown>;
  getVaultStatus: () => Promise<unknown>;
  saveVaultCredentials: (input: { apiKey: string; apiSecret: string; testnet?: boolean }) => Promise<unknown>;
  clearVaultCredentials: () => Promise<unknown>;
  verifyVaultConnection: () => Promise<unknown>;
  getLeverageBrackets: () => Promise<Record<string, number>>;
  onEngineStatus: (callback: (status: unknown) => void) => () => void;
  onMarketSnapshot: (callback: (snap: unknown) => void) => () => void;
  onForecastSnapshot: (callback: (forecast: unknown) => void) => () => void;
  onExecutionSnapshot: (callback: (exec: unknown) => void) => () => void;
  onLivePrices: (callback: (data: unknown) => void) => () => void;
  onSingleAnalysisPush: (callback: (bundle: unknown) => void) => () => void;
  onAccountVerifyPush: (callback: (res: unknown) => void) => () => void;
}

const api: DesktopApiBridge = {
  getEngineStatus: () => ipcRenderer.invoke("engine:status"),
  getMarketSnapshot: () => ipcRenderer.invoke("market:snapshot"),
  getForecastSnapshot: () => ipcRenderer.invoke("forecast:snapshot"),
  getSymbolCharts: (symbol) => ipcRenderer.invoke("forecast:charts", symbol),
  setFocusedAsset: (symbol, interval) => ipcRenderer.invoke("analysis:set-focus", symbol, interval),
  getTradableSymbols: () => ipcRenderer.invoke("market:tradable-symbols"),
  getExecutionSnapshot: () => ipcRenderer.invoke("execution:snapshot"),
  placeOrder: (payload) => ipcRenderer.invoke("execution:place", payload),
  closeOrder: (clientOrderId, reason) => ipcRenderer.invoke("execution:close", clientOrderId, reason),
  closeAllOrders: (reason) => ipcRenderer.invoke("execution:close-all", reason),
  refreshLiveNow: () => ipcRenderer.invoke("engine:refresh-live"),
  resetPaperBalance: (balance = 10_000) => ipcRenderer.invoke("execution:reset-paper", balance),
  controlEngine: (action) => ipcRenderer.invoke("engine:control", action),
  getConfig: () => ipcRenderer.invoke("config:get"),
  saveConfig: (partial) => ipcRenderer.invoke("config:set", partial),
  getDbStats: () => ipcRenderer.invoke("db:stats"),
  getRecentLogs: (limit = 400) => ipcRenderer.invoke("db:logs", limit),
  getVaultStatus: () => ipcRenderer.invoke("vault:status"),
  saveVaultCredentials: (input) => ipcRenderer.invoke("vault:save", input),
  clearVaultCredentials: () => ipcRenderer.invoke("vault:clear"),
  verifyVaultConnection: () => ipcRenderer.invoke("vault:verify"),
  getLeverageBrackets: () => ipcRenderer.invoke("execution:leverage-brackets"),
  onEngineStatus: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("engine:status-push", listener);
    return () => ipcRenderer.removeListener("engine:status-push", listener);
  },
  onMarketSnapshot: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("market:snapshot-push", listener);
    return () => ipcRenderer.removeListener("market:snapshot-push", listener);
  },
  onForecastSnapshot: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("forecast:snapshot-push", listener);
    return () => ipcRenderer.removeListener("forecast:snapshot-push", listener);
  },
  onExecutionSnapshot: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("execution:snapshot-push", listener);
    return () => ipcRenderer.removeListener("execution:snapshot-push", listener);
  },
  onLivePrices: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("live:prices-push", listener);
    return () => ipcRenderer.removeListener("live:prices-push", listener);
  },
  onSingleAnalysisPush: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("analysis:single-push", listener);
    return () => ipcRenderer.removeListener("analysis:single-push", listener);
  },
  onAccountVerifyPush: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on("vault:verify-push", listener);
    return () => ipcRenderer.removeListener("vault:verify-push", listener);
  },
};

contextBridge.exposeInMainWorld("desktopApi", api);
