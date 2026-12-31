import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerSaveBlocker,
  Tray,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { detectAndVerifyUsbMode } from "./security/usbLock";
import { LocalVault } from "./security/vault";

const usbState = detectAndVerifyUsbMode();
const isVirtualUsbSession = Boolean(process.env.TRADEDNA_HOST_DRIVE && usbState.isUsbMode && usbState.valid);
const persistentDataDir = usbState.isUsbMode && usbState.valid ? usbState.usbDataDir : null;
if (persistentDataDir && !isVirtualUsbSession) {
  app.setPath("userData", persistentDataDir);
  app.commandLine.appendSwitch("disk-cache-size", "52428800");
} else if (isVirtualUsbSession) {
  app.commandLine.appendSwitch("disk-cache-size", "52428800");
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let engineWorker: UtilityProcess | null = null;
let powerSaveId: number | null = null;
let isQuitting = false;
let vault: LocalVault | null = null;

// Hàng đợi callback đơn giản cho các yêu cầu đồng bộ tới worker
const pendingResolvers = new Map<string, Array<(val: unknown) => void>>();

function resolvePending(eventType: string, payload: unknown): void {
  const queue = pendingResolvers.get(eventType);
  if (!queue || queue.length === 0) return;
  const resolver = queue.shift();
  resolver?.(payload);
}

function requestWorker<T>(outbound: { type: string; [key: string]: unknown }, expectedResponseType: string): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!engineWorker) {
      reject(new Error("Engine Worker chưa khởi tạo."));
      return;
    }
    const queue = pendingResolvers.get(expectedResponseType) ?? [];
    const timer = setTimeout(() => {
      const idx = queue.indexOf(wrappedResolve);
      if (idx !== -1) queue.splice(idx, 1);
      reject(new Error(`Timeout chờ phản hồi từ worker (${expectedResponseType}).`));
    }, 15000);

    const wrappedResolve = (val: unknown) => {
      clearTimeout(timer);
      resolve(val as T);
    };

    queue.push(wrappedResolve);
    pendingResolvers.set(expectedResponseType, queue);
    engineWorker.postMessage(outbound);
  });
}

function resolveAppIcon(): Electron.NativeImage | undefined {
  const candidates = [
    path.join(__dirname, "../public/icon-192.png"),
    path.join(__dirname, "../public/tradedna.ico"),
    path.join(__dirname, "../public/favicon.ico"),
    path.join(process.resourcesPath || "", "app.asar.unpacked/public/icon-192.png"),
    path.join(process.resourcesPath || "", "app.asar.unpacked/public/tradedna.ico"),
    path.join(process.resourcesPath || "", "public/icon-192.png"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img;
    }
  }
  return undefined;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    title: "TradeDNA — Crypto Quant & Execution Desktop",
    icon: resolveAppIcon(),
    backgroundColor: "#0b0f17",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  // Thu nhỏ xuống System Tray khi đóng cửa sổ để Engine tiếp tục chạy 24/7
  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.hide();
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/** Gửi IPC xuống Renderer an toàn, tuyệt đối tránh lỗi Object has been destroyed khi app đang tắt. */
function safeSendToRenderer(channel: string, payload?: unknown): void {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const wc = mainWindow.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send(channel, payload);
  } catch {
    // Bỏ qua an toàn nếu cửa sổ vừa bị hủy trong tích tắc giữa lúc kiểm tra và gửi
  }
}

function createTray(): void {
  const icon = resolveAppIcon() ?? nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip("TradeDNA Desktop Engine (24/7)");

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Mở Bảng Điều Khiển",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: "Khởi động Engine 24/7",
      click: () => engineWorker?.postMessage({ type: "START" }),
    },
    {
      label: "Tạm dừng Engine",
      click: () => engineWorker?.postMessage({ type: "PAUSE" }),
    },
    { type: "separator" },
    {
      label: "Thoát hoàn toàn",
      click: () => {
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on("double-click", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

let workerInitOk = false;
let workerCrashCount = 0;
let lastWorkerStderr = "";

function startWorker(): void {
  const unpackedWorker = path.join(process.resourcesPath || "", "app.asar.unpacked/dist-electron/worker.cjs");
  const workerPath = fs.existsSync(unpackedWorker)
    ? unpackedWorker
    : path.join(__dirname, "worker.cjs");
  const dbPath = path.join(persistentDataDir ?? app.getPath("userData"), "tradedna-desktop.sqlite");
  workerInitOk = false;
  lastWorkerStderr = "";

  engineWorker = utilityProcess.fork(workerPath, [], {
    serviceName: "tradedna-engine-worker",
    stdio: "pipe",
  });

  engineWorker.stdout?.on("data", (chunk) => {
    lastWorkerStderr = (lastWorkerStderr + chunk.toString()).slice(-3000);
  });
  engineWorker.stderr?.on("data", (chunk) => {
    lastWorkerStderr = (lastWorkerStderr + chunk.toString()).slice(-3000);
  });

  engineWorker.on("message", (msg: { type: string; payload?: unknown }) => {
    if (msg.type === "INIT_OK") {
      workerInitOk = true;
      workerCrashCount = 0;
      resolvePending("INIT_OK", msg.payload);
      if (vault) {
        engineWorker?.postMessage({ type: "SET_CREDENTIALS", payload: vault.loadCredentials() });
      }
      engineWorker?.postMessage({ type: "START" });
    } else if (msg.type === "STATUS_UPDATE") {
      resolvePending("STATUS_UPDATE", msg.payload);
      safeSendToRenderer("engine:status-push", msg.payload);
    } else if (msg.type === "MARKET_SNAPSHOT") {
      resolvePending("MARKET_SNAPSHOT", msg.payload);
    } else if (msg.type === "MARKET_SNAPSHOT_PUSH") {
      safeSendToRenderer("market:snapshot-push", msg.payload);
    } else if (msg.type === "FORECAST_SNAPSHOT") {
      resolvePending("FORECAST_SNAPSHOT", msg.payload);
    } else if (msg.type === "FORECAST_SNAPSHOT_PUSH") {
      safeSendToRenderer("forecast:snapshot-push", msg.payload);
    } else if (msg.type === "SYMBOL_CHARTS") {
      resolvePending("SYMBOL_CHARTS", msg.payload);
    } else if (msg.type === "SINGLE_ASSET_RESULT") {
      resolvePending("SINGLE_ASSET_RESULT", msg.payload);
    } else if (msg.type === "SINGLE_ASSET_ANALYSIS_PUSH") {
      safeSendToRenderer("analysis:single-push", msg.payload);
    } else if (msg.type === "TRADABLE_SYMBOLS") {
      resolvePending("TRADABLE_SYMBOLS", msg.payload);
    } else if (msg.type === "ACCOUNT_VERIFY_RESULT") {
      resolvePending("ACCOUNT_VERIFY_RESULT", msg.payload);
    } else if (msg.type === "ACCOUNT_VERIFY_PUSH") {
      safeSendToRenderer("vault:verify-push", msg.payload);
    } else if (msg.type === "LEVERAGE_BRACKETS") {
      resolvePending("LEVERAGE_BRACKETS", msg.payload);
    } else if (msg.type === "EXECUTION_SNAPSHOT") {
      resolvePending("EXECUTION_SNAPSHOT", msg.payload);
    } else if (msg.type === "EXECUTION_SNAPSHOT_PUSH") {
      safeSendToRenderer("execution:snapshot-push", msg.payload);
    } else if (msg.type === "LIVE_PRICES_PUSH") {
      safeSendToRenderer("live:prices-push", msg.payload);
    } else if (msg.type === "EXECUTION_ACTION_RESULT") {
      resolvePending("EXECUTION_ACTION_RESULT", msg.payload);
    } else if (msg.type === "CONFIG_DATA") {
      resolvePending("CONFIG_DATA", msg.payload);
    } else if (msg.type === "DB_STATS") {
      resolvePending("DB_STATS", msg.payload);
    } else if (msg.type === "LOGS_DATA") {
      resolvePending("LOGS_DATA", msg.payload);
    } else if (msg.type === "SHUTDOWN_ACK") {
      resolvePending("SHUTDOWN_ACK", true);
    }
  });

  engineWorker.on("exit", (code) => {
    if (!isQuitting) {
      if (!workerInitOk) {
        workerCrashCount += 1;
      }
      console.error(`[Main] Worker thoát bất thường (code=${code}, crashCount=${workerCrashCount}).`);
      if (workerCrashCount >= 3) {
        try {
          fs.writeFileSync(
            path.join(persistentDataDir ?? app.getPath("userData"), "worker-crash.log"),
            `code=${code}\n${lastWorkerStderr}`,
            "utf8"
          );
        } catch {
          // ignore
        }
        dialog.showErrorBox(
          "TradeDNA — Lỗi tiến trình nền",
          `Tiến trình Worker không thể khởi động (mã thoát ${code}).\n${lastWorkerStderr.slice(-600) || "Không có chi tiết stderr."}`
        );
        return;
      }
      setTimeout(() => {
        if (!isQuitting) startWorker();
      }, 3000);
    }
  });

  engineWorker.postMessage({ type: "INIT", dbPath });
}

function registerIpcHandlers(): void {
  ipcMain.handle("engine:status", () => requestWorker({ type: "GET_STATUS" }, "STATUS_UPDATE"));
  ipcMain.handle("market:snapshot", () => requestWorker({ type: "GET_MARKET_SNAPSHOT" }, "MARKET_SNAPSHOT"));
  ipcMain.handle("forecast:snapshot", () =>
    requestWorker({ type: "GET_FORECAST_SNAPSHOT" }, "FORECAST_SNAPSHOT")
  );
  ipcMain.handle("forecast:charts", (_e, symbol: string) =>
    requestWorker({ type: "GET_SYMBOL_CHARTS", symbol }, "SYMBOL_CHARTS")
  );
  ipcMain.handle("analysis:set-focus", (_e, symbol: string, interval: string) =>
    requestWorker({ type: "SET_FOCUSED_ASSET", symbol, interval }, "SINGLE_ASSET_RESULT")
  );
  ipcMain.handle("market:tradable-symbols", () =>
    requestWorker({ type: "GET_TRADABLE_SYMBOLS" }, "TRADABLE_SYMBOLS")
  );
  ipcMain.handle("execution:snapshot", () =>
    requestWorker({ type: "GET_EXECUTION_SNAPSHOT" }, "EXECUTION_SNAPSHOT")
  );
  ipcMain.handle("execution:place", (_e, payload: Record<string, unknown>) =>
    requestWorker({ type: "PLACE_ORDER", payload }, "EXECUTION_ACTION_RESULT")
  );
  ipcMain.handle("execution:close", (_e, clientOrderId: string, reason?: string) =>
    requestWorker({ type: "CLOSE_ORDER", clientOrderId, reason }, "EXECUTION_ACTION_RESULT")
  );
  ipcMain.handle("execution:close-all", (_e, reason?: string) =>
    requestWorker({ type: "CLOSE_ALL_ORDERS", reason }, "EXECUTION_ACTION_RESULT")
  );
  ipcMain.handle("engine:refresh-live", () =>
    requestWorker({ type: "REFRESH_LIVE_NOW" }, "REFRESH_LIVE_DONE")
  );
  ipcMain.handle("execution:reset-paper", (_e, balance = 10_000) =>
    requestWorker({ type: "RESET_PAPER", balance }, "EXECUTION_SNAPSHOT")
  );
  ipcMain.handle("engine:control", (_e, action: "START" | "PAUSE") =>
    requestWorker({ type: action }, "STATUS_UPDATE")
  );
  ipcMain.handle("config:get", () => requestWorker({ type: "GET_CONFIG" }, "CONFIG_DATA"));
  ipcMain.handle("config:set", (_e, partial: Record<string, unknown>) =>
    requestWorker({ type: "UPDATE_CONFIG", payload: partial }, "CONFIG_DATA")
  );
  ipcMain.handle("db:stats", () => requestWorker({ type: "GET_DB_STATS" }, "DB_STATS"));
  ipcMain.handle("db:logs", (_e, limit = 400) =>
    requestWorker({ type: "GET_LOGS", limit }, "LOGS_DATA")
  );

  ipcMain.handle("vault:status", () => vault?.getPublicStatus());
  ipcMain.handle("vault:verify", () =>
    requestWorker({ type: "VERIFY_CREDENTIALS" }, "ACCOUNT_VERIFY_RESULT")
  );
  ipcMain.handle("execution:leverage-brackets", () =>
    requestWorker({ type: "GET_LEVERAGE_BRACKETS" }, "LEVERAGE_BRACKETS")
  );
  ipcMain.handle("vault:save", (_e, input: { apiKey: string; apiSecret: string; testnet?: boolean }) => {
    const res = vault?.saveCredentials(input);
    engineWorker?.postMessage({ type: "SET_CREDENTIALS", payload: vault?.loadCredentials() ?? null });
    return res;
  });
  ipcMain.handle("vault:clear", () => {
    const res = vault?.clearCredentials();
    engineWorker?.postMessage({ type: "SET_CREDENTIALS", payload: null });
    return res;
  });
}

// Trên một số cấu hình USB (thư mục ẩn +h+s hoặc ánh xạ ảo), Chromium ProcessSingleton có thể trả false
// -> chỉ áp dụng requestSingleInstanceLock cho bản cài cố định trên PC.
const gotSingleInstanceLock = usbState.isUsbMode ? true : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (usbState.isUsbMode && !usbState.valid) {
      dialog.showErrorBox("TradeDNA — Khóa cứng USB không hợp lệ", usbState.reason);
      app.quit();
      return;
    }

    Menu.setApplicationMenu(null);
    vault = new LocalVault(
      persistentDataDir ?? app.getPath("userData"),
      usbState.isUsbMode && usbState.valid ? usbState.usbHardwareKey : null
    );
    powerSaveId = powerSaveBlocker.start("prevent-app-suspension");

    registerIpcHandlers();
    startWorker();
    createTray();
    createWindow();
  });

  app.on("before-quit", async (event) => {
    if (engineWorker && !isQuitting) {
      event.preventDefault();
      isQuitting = true;
      try {
        await requestWorker({ type: "SHUTDOWN" }, "SHUTDOWN_ACK");
      } catch {
        // Tiến hành thoát dù worker không kịp phản hồi
      }
      if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
        powerSaveBlocker.stop(powerSaveId);
      }
      app.quit();
    }
  });
}
