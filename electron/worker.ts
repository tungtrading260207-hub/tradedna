import path from "node:path";
import { LocalDatabase, type RiskAndEngineConfig } from "./storage/sqlite";
import { CircuitBreaker } from "./core/circuitBreaker";
import { CandleRingBuffer } from "./core/ringBuffer";
import { FunnelScheduler, type MarketMonitorSnapshot } from "./market/funnelScheduler";
import type { ForecastSnapshot } from "./forecast/multiTimeframeEngine";
import type { SingleAssetInterval } from "./forecast/singleAssetAnalyzer";
import { ExecutionEngine, type PlaceOrderInput } from "./execution/executionEngine";
import type { BinanceTradeCredentials } from "./execution/binanceTradeClient";

type WorkerInboundMessage =
  | { type: "INIT"; dbPath: string }
  | { type: "START" }
  | { type: "PAUSE" }
  | { type: "GET_STATUS" }
  | { type: "GET_MARKET_SNAPSHOT" }
  | { type: "GET_FORECAST_SNAPSHOT" }
  | { type: "GET_SYMBOL_CHARTS"; symbol: string }
  | { type: "SET_FOCUSED_ASSET"; symbol: string; interval: SingleAssetInterval }
  | { type: "GET_TRADABLE_SYMBOLS" }
  | { type: "SET_CREDENTIALS"; payload: BinanceTradeCredentials | null }
  | { type: "VERIFY_CREDENTIALS" }
  | { type: "GET_LEVERAGE_BRACKETS" }
  | { type: "GET_EXECUTION_SNAPSHOT" }
  | { type: "PLACE_ORDER"; payload: PlaceOrderInput }
  | { type: "CLOSE_ORDER"; clientOrderId: string; reason?: string }
  | { type: "CLOSE_ALL_ORDERS"; reason?: string }
  | { type: "REFRESH_LIVE_NOW" }
  | { type: "RESET_PAPER"; balance?: number }
  | { type: "GET_CONFIG" }
  | { type: "UPDATE_CONFIG"; payload: Partial<RiskAndEngineConfig> }
  | { type: "GET_DB_STATS" }
  | { type: "GET_LOGS"; limit?: number }
  | { type: "SHUTDOWN" };

export interface EngineStatusPayload {
  running: boolean;
  startedAt: number | null;
  uptimeSec: number;
  cycleCount: number;
  lastTickAt: number | null;
  memoryRssMb: number;
  heapUsedMb: number;
  ringBufferSymbols: number;
  circuitBreakers: Array<ReturnType<CircuitBreaker["getSnapshot"]>>;
}

const parentPort = (process as unknown as {
  parentPort?: {
    on: (event: "message", cb: (e: { data: WorkerInboundMessage }) => void) => void;
    postMessage: (msg: unknown) => void;
  };
}).parentPort;

let db: LocalDatabase | null = null;
let funnel: FunnelScheduler | null = null;
let execution: ExecutionEngine | null = null;
let running = false;
let startedAt: number | null = null;
let cycleCount = 0;
let lastTickAt: number | null = null;
let tickTimer: NodeJS.Timeout | null = null;
let livePriceTimer: NodeJS.Timeout | null = null;
let liveReconcileTimer: NodeJS.Timeout | null = null;
let pruneCounter = 0;
let cycleInFlight = false;
let liveTickInFlight = false;
let reconcileInFlight = false;

// Bộ nhớ đệm RAM phân tách theo key: `${symbol}:${interval}`
const ringBuffers = new Map<string, CandleRingBuffer>();

// Cầu dao bảo vệ API Binance Futures
const fapiCircuit = new CircuitBreaker({
  name: "BINANCE_FAPI",
  failureThreshold: 5,
  cooldownMs: 30_000,
});

const tradeCircuit = new CircuitBreaker({
  name: "BINANCE_TRADE",
  failureThreshold: 6,
  cooldownMs: 10_000,
});

function post(msg: unknown): void {
  parentPort?.postMessage(msg);
}

function getStatusSnapshot(): EngineStatusPayload {
  const mem = process.memoryUsage();
  return {
    running,
    startedAt,
    uptimeSec: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0,
    cycleCount,
    lastTickAt,
    memoryRssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    ringBufferSymbols: ringBuffers.size,
    circuitBreakers: [fapiCircuit.getSnapshot(), tradeCircuit.getSnapshot()],
  };
}

async function runHeartbeatCycle(): Promise<void> {
  if (!running || !db || cycleInFlight) return;
  cycleInFlight = true;
  try {
    cycleCount++;
    lastTickAt = Date.now();
    pruneCounter++;

    if (funnel) {
      const config = db.getConfig();
      await funnel.runCycle(cycleCount, config);
      if (execution) {
        execution.setSymbolSpecs(funnel.getSymbolSpecs());
        execution.setUsdtVndRate(funnel.getUsdtVndRate());
        await execution.reconcileLiveState(config);
        await execution.refreshLiveBalanceIfNeeded(config);
        const execSnap = await execution.processCycle({
          priceMap: funnel.getPriceMap(),
          forecast: funnel.getForecastSnapshot(),
          config,
        });
        post({ type: "EXECUTION_SNAPSHOT_PUSH", payload: execSnap });
      }
    }

    // Dọn rác định kỳ: mỗi 360 chu kỳ (~6 giờ) dọn SQLite + RAM cache
    if (pruneCounter >= 360) {
      pruneCounter = 0;
      try {
        const pruned = db.pruneOldData(3);
        const ramPruned = funnel?.pruneRamCaches() ?? { removedBuffers: 0, removedForecasts: 0 };
        db.appendLog(
          "INFO",
          "worker",
          `Dọn dữ liệu định kỳ: ${pruned.deletedCandles} nến, ${pruned.deletedRankings} rankings, ${pruned.deletedLogs} logs, ${pruned.deletedOrders} orders | RAM: -${ramPruned.removedBuffers} buffers.`
        );
      } catch (err) {
        db.appendLog("ERROR", "worker", `Lỗi dọn dữ liệu: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    post({ type: "STATUS_UPDATE", payload: getStatusSnapshot() });
  } finally {
    cycleInFlight = false;
  }
}

async function runLivePricePulse(): Promise<void> {
  if (!running || !db || !funnel || liveTickInFlight) return;
  liveTickInFlight = true;
  try {
    await funnel.ensureFreshPricesFallback();
    const prices = funnel.getLivePricesRecord();
    if (Object.keys(prices).length === 0) return;

    let execSnap = null;
    if (execution) {
      const priceMap = new Map<string, number>();
      for (const [sym, v] of Object.entries(prices)) {
        priceMap.set(sym, v.p);
      }
      // Cập nhật PnL tức thời trên RAM mỗi 1 giây (không ghi SSD thừa) và chốt SL/TP PAPER ngay lập tức
      execSnap = await execution.processCycle({
        priceMap,
        forecast: null,
        config: db.getConfig(),
        persistActivePnl: false,
      });
    }

    post({
      type: "LIVE_PRICES_PUSH",
      payload: { prices, executionSnapshot: execSnap, ts: Date.now() },
    });
  } finally {
    liveTickInFlight = false;
  }
}

async function runLiveReconcilePulse(): Promise<void> {
  if (!running || !db || !execution || reconcileInFlight) return;
  const cfg = db.getConfig();
  if (cfg.executionMode !== "LIVE") return;
  reconcileInFlight = true;
  try {
    const snap = await execution.reconcileLiveState(cfg);
    if (snap) {
      post({ type: "EXECUTION_SNAPSHOT_PUSH", payload: snap });
    }
  } finally {
    reconcileInFlight = false;
  }
}

function startEngine(): void {
  if (running) return;
  running = true;
  if (!startedAt) startedAt = Date.now();
  db?.appendLog("INFO", "worker", "Động cơ chạy ngầm 24/7 đã khởi động.");
  funnel?.startStream();

  void runHeartbeatCycle();
  tickTimer = setInterval(() => {
    void runHeartbeatCycle();
  }, 60_000);
  livePriceTimer = setInterval(() => {
    void runLivePricePulse();
  }, 1_000);
  liveReconcileTimer = setInterval(() => {
    void runLiveReconcilePulse();
  }, 15_000);
  post({ type: "STATUS_UPDATE", payload: getStatusSnapshot() });
}

function pauseEngine(): void {
  if (!running) return;
  running = false;
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (livePriceTimer) {
    clearInterval(livePriceTimer);
    livePriceTimer = null;
  }
  if (liveReconcileTimer) {
    clearInterval(liveReconcileTimer);
    liveReconcileTimer = null;
  }
  funnel?.stopStream();
  db?.appendLog("INFO", "worker", "Động cơ chạy ngầm đã tạm dừng.");
  post({ type: "STATUS_UPDATE", payload: getStatusSnapshot() });
}

function shutdown(): void {
  pauseEngine();
  ringBuffers.clear();
  if (db) {
    db.appendLog("INFO", "worker", "Đóng kết nối SQLite WAL an toàn trước khi thoát.");
    db.close();
    db = null;
  }
  post({ type: "SHUTDOWN_ACK" });
  process.exit(0);
}

if (parentPort) {
  parentPort.on("message", (event) => {
    const msg = event.data;
    try {
      switch (msg.type) {
        case "INIT": {
          const targetPath = msg.dbPath || path.join(process.cwd(), "mrtungdna-desktop.sqlite");
          db = new LocalDatabase(targetPath);
          execution = new ExecutionEngine(db, tradeCircuit);
          funnel = new FunnelScheduler({
            db,
            breaker: fapiCircuit,
            ringBuffers,
            onSnapshot: (snap: MarketMonitorSnapshot) => {
              post({ type: "MARKET_SNAPSHOT_PUSH", payload: snap });
            },
            onForecast: (forecast: ForecastSnapshot) => {
              post({ type: "FORECAST_SNAPSHOT_PUSH", payload: forecast });
            },
            onSingleAnalysis: (bundle) => {
              post({ type: "SINGLE_ASSET_ANALYSIS_PUSH", payload: bundle });
            },
          });
          db.appendLog("INFO", "worker", `Khởi tạo SQLite WAL tại ${targetPath}`);
          post({ type: "INIT_OK", payload: getStatusSnapshot() });
          break;
        }
        case "START":
          startEngine();
          break;
        case "PAUSE":
          pauseEngine();
          break;
        case "GET_STATUS":
          post({ type: "STATUS_UPDATE", payload: getStatusSnapshot() });
          break;
        case "GET_MARKET_SNAPSHOT":
          post({ type: "MARKET_SNAPSHOT", payload: funnel?.getSnapshot() ?? null });
          break;
        case "GET_FORECAST_SNAPSHOT":
          post({ type: "FORECAST_SNAPSHOT", payload: funnel?.getForecastSnapshot() ?? null });
          break;
        case "GET_SYMBOL_CHARTS":
          if (funnel) {
            void funnel.getSymbolChartBundle(msg.symbol).then((bundle) => {
              post({ type: "SYMBOL_CHARTS", payload: bundle });
            });
          } else {
            post({ type: "SYMBOL_CHARTS", payload: null });
          }
          break;
        case "SET_FOCUSED_ASSET":
          if (funnel) {
            void funnel.setFocusedAsset(msg.symbol, msg.interval).then((res) => {
              post({ type: "SINGLE_ASSET_RESULT", payload: res });
            });
          } else {
            post({ type: "SINGLE_ASSET_RESULT", payload: { ok: false, error: "Engine chưa sẵn sàng." } });
          }
          break;
        case "GET_TRADABLE_SYMBOLS":
          post({ type: "TRADABLE_SYMBOLS", payload: funnel?.getTradableSymbols() ?? [] });
          break;
        case "GET_CONFIG":
          if (db) post({ type: "CONFIG_DATA", payload: db.getConfig() });
          break;
        case "UPDATE_CONFIG":
          if (db) {
            const updated = db.saveConfig(msg.payload);
            db.appendLog("INFO", "config", "Cập nhật cấu hình quản trị vốn / bộ lọc.");
            post({ type: "CONFIG_DATA", payload: updated });
          }
          break;
        case "GET_DB_STATS":
          if (db) post({ type: "DB_STATS", payload: db.getStats() });
          break;
        case "SET_CREDENTIALS":
          execution?.setCredentials(msg.payload);
          if (msg.payload && execution) {
            void execution.verifyCredentials(msg.payload).then((res) => {
              post({ type: "ACCOUNT_VERIFY_PUSH", payload: res });
            });
          } else {
            post({ type: "ACCOUNT_VERIFY_PUSH", payload: null });
          }
          break;
        case "VERIFY_CREDENTIALS":
          if (execution) {
            void execution.verifyCredentials().then((res) => {
              post({ type: "ACCOUNT_VERIFY_RESULT", payload: res });
            });
          } else {
            post({
              type: "ACCOUNT_VERIFY_RESULT",
              payload: { ok: false, error: "Engine chưa sẵn sàng." },
            });
          }
          break;
        case "GET_LEVERAGE_BRACKETS":
          post({
            type: "LEVERAGE_BRACKETS",
            payload: execution?.getLeverageBrackets() ?? {},
          });
          break;
        case "GET_EXECUTION_SNAPSHOT":
          post({
            type: "EXECUTION_SNAPSHOT",
            payload: db && execution ? execution.getSnapshot(db.getConfig()) : null,
          });
          break;
        case "PLACE_ORDER":
          if (db && execution) {
            const payload = { ...msg.payload };
            // Với lệnh MARKET, luôn lấy giá live mới nhất ngay tại mili-giây vào lệnh từ WebSocket RAM
            if (payload.orderType === "MARKET") {
              const livePrice = funnel?.getPriceMap().get(payload.symbol);
              if (livePrice && livePrice > 0) {
                payload.entryPrice = livePrice;
              }
            }
            void execution
              .placeOrder(payload, db.getConfig())
              .then((order) => {
                post({
                  type: "EXECUTION_ACTION_RESULT",
                  payload: { ok: true, order, snapshot: execution!.getSnapshot(db!.getConfig()) },
                });
              })
              .catch((err) => {
                post({
                  type: "EXECUTION_ACTION_RESULT",
                  payload: { ok: false, error: err instanceof Error ? err.message : String(err) },
                });
              });
          }
          break;
        case "CLOSE_ORDER":
          if (db && execution) {
            const curPrice = funnel?.getPriceMap().get(
              db.getOrders(100).find((o) => o.clientOrderId === msg.clientOrderId)?.symbol ?? ""
            ) ?? 0;
            void execution
              .closeOrCancelOrder(msg.clientOrderId, curPrice, msg.reason ?? "Đóng thủ công", db.getConfig())
              .then(() => {
                post({
                  type: "EXECUTION_ACTION_RESULT",
                  payload: { ok: true, snapshot: execution!.getSnapshot(db!.getConfig()) },
                });
              })
              .catch((err) => {
                post({
                  type: "EXECUTION_ACTION_RESULT",
                  payload: { ok: false, error: err instanceof Error ? err.message : String(err) },
                });
              });
          }
          break;
        case "CLOSE_ALL_ORDERS":
          if (db && execution) {
            const priceMap = funnel?.getPriceMap() ?? new Map<string, number>();
            void execution
              .closeAllOrders(priceMap, msg.reason ?? "Đóng tất cả trên UI", db.getConfig())
              .then((snap) => {
                post({
                  type: "EXECUTION_ACTION_RESULT",
                  payload: { ok: true, snapshot: snap },
                });
              })
              .catch((err) => {
                post({
                  type: "EXECUTION_ACTION_RESULT",
                  payload: { ok: false, error: err instanceof Error ? err.message : String(err) },
                });
              });
          }
          break;
        case "REFRESH_LIVE_NOW":
          if (db && funnel) {
            void (async () => {
              await funnel!.ensureFreshPricesFallback(true);
              const cfg = db!.getConfig();
              if (execution && cfg.executionMode === "LIVE") {
                await execution.reconcileLiveState(cfg);
                await execution.refreshLiveBalanceIfNeeded(cfg);
              }
              await runLivePricePulse();
              post({ type: "REFRESH_LIVE_DONE", payload: { ok: true, ts: Date.now() } });
            })();
          } else {
            post({ type: "REFRESH_LIVE_DONE", payload: { ok: false, ts: Date.now() } });
          }
          break;
        case "RESET_PAPER":
          if (db && execution) {
            db.setPaperBalance(msg.balance ?? 10_000);
            db.appendLog("INFO", "execution", `Đã đặt lại số dư PAPER về $${msg.balance ?? 10_000}.`);
            post({ type: "EXECUTION_SNAPSHOT", payload: execution.getSnapshot(db.getConfig()) });
          }
          break;
        case "GET_LOGS":
          if (db) post({ type: "LOGS_DATA", payload: db.getRecentLogs(msg.limit ?? 400, 12) });
          break;
        case "SHUTDOWN":
          shutdown();
          break;
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      db?.appendLog("ERROR", "worker", errorMessage);
      post({ type: "WORKER_ERROR", error: errorMessage });
    }
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
