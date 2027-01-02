import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  BarChart2,
  Cpu,
  Crosshair,
  Database,
  KeyRound,
  Layers,
  LayoutDashboard,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  TrendingUp,
} from "lucide-react";
import { ForecastChartRow, type SymbolChartsBundle } from "./components/ForecastChartCard";
import { MrTungBrainDrawer } from "./components/MrTungBrainDrawer";
import { SingleAssetTerminal } from "./pages/SingleAssetTerminal";
import { TradingViewChartPage } from "./pages/TradingViewChartPage";
import { recommendCapitalConfig } from "./core/capitalAdvisor";
import { evaluateLocalAiMatrix } from "./core/localAiMatrix";
import type { SingleAssetAnalysisBundle, SingleAssetInterval } from "../electron/forecast/singleAssetAnalyzer";

type NavTab = "overview" | "sectors" | "forecast" | "analysis" | "tradingview" | "execution" | "settings";

interface CircuitSnapshot {
  name: string;
  state: "CLOSED" | "OPEN" | "HALF_OPEN";
  failureCount: number;
  remainingCooldownMs: number;
  lastErrorMessage: string;
}

interface EngineStatus {
  running: boolean;
  startedAt: number | null;
  uptimeSec: number;
  cycleCount: number;
  lastTickAt: number | null;
  memoryRssMb: number;
  heapUsedMb: number;
  ringBufferSymbols: number;
  circuitBreakers: CircuitSnapshot[];
}

interface EngineConfig {
  riskPct: number;
  maxOpenPositions: number;
  dailyMaxDrawdownPct: number;
  executionMode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
  minQuoteVolume24hUsdt: number;
  minForecastProbability: number;
  minRiskRewardRatio: number;
  maxEntryDriftPct: number;
  maxRiskCapitalUsdt?: number;
  maxOrdersPerSector?: number;
  scalpEnabled?: boolean;
  scalpMaxOpenPositions?: number;
  scalpRiskPct?: number;
  metaLabelingEnabled?: boolean;
}

interface DbStats {
  dbPath: string;
  journalMode: string;
  candleCount: number;
  rankingCount: number;
  orderCount: number;
  logCount: number;
  fileSizeBytes: number;
}

interface LogEntry {
  id: number;
  level: "INFO" | "WARN" | "ERROR";
  source: string;
  message: string;
  created_at: number;
}

interface VaultStatus {
  hasKeys: boolean;
  encryptionAvailable: boolean;
  maskedApiKey: string | null;
  testnet: boolean;
  updatedAt: number | null;
}

interface AccountVerifyResult {
  ok: boolean;
  testnet: boolean;
  walletBalance: number;
  availableBalance: number;
  isHedgeMode: boolean;
  isMultiAssetMode?: boolean;
  bracketsCount: number;
  leverageMap: Record<string, number>;
  checkedAt: number;
  error?: string;
}

interface CleanAssetItem {
  symbol: string;
  sector: string;
  lastPrice: number;
  priceChangePercent: number;
  rsVsBtc24h: number;
  quoteVolume24h: number;
  tradesCount24h: number;
  volatility24hPct: number;
  liquidityRankScore: number;
  fundingRatePct: number | null;
  openInterestUsd: number | null;
  takerBuyPct1h: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
  oiReady?: boolean;
}

interface SectorSummary {
  sector: string;
  assetCount: number;
  totalQuoteVolume24h: number;
  weightedChange24hPct: number;
  leaderSymbol: string;
  leaderChange24hPct: number;
}

interface TierSyncState {
  lastSyncAt: number | null;
  syncedSymbols: number;
  inProgress: boolean;
  lastError: string | null;
}

interface MarketMonitorSnapshot {
  wsConnected: boolean;
  wsLastPacketAt: number;
  wsTickerCount: number;
  funnelCandidateCount?: number;
  funnelBreakdown?: {
    mode: "V13" | "WARMUP";
    openOrders: number;
    l1LiquidTrend: number;
    l2Align1d1h: number;
    l3SurgeBreak: number;
    l4ExpansionRs: number;
    l5MegaBreak: number;
    totalPassed: number;
    selectedCount: number;
  } | null;
  filterResult: {
    totalScanned: number;
    passedCount: number;
    rejectedCount: number;
    rejectedReasons: {
      ineligibleContract: number;
      lowLiquidity: number;
      invalidOrNoisyPrice: number;
    };
    cleanAssets: CleanAssetItem[];
    sectors: SectorSummary[];
    filteredAt: number;
  } | null;
  tiers: {
    tf1d: TierSyncState;
    tf1h: TierSyncState;
    tf5m: TierSyncState;
  };
  candleCoverage: Record<
    string,
    {
      d1: number;
      h1: number;
      m5: number;
      ready: boolean;
      rVol1h?: number | null;
      rOi1h?: number | null;
      oiChange1hPct?: number | null;
      oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
      oiReady?: boolean;
    }
  >;
}

interface TimeframeForecastSummary {
  bias: "LONG" | "SHORT" | "NEUTRAL";
  probability: number;
  expectedReturnPct: number;
  regime: string;
  projectedBarsCount: number;
}

interface ForecastRankingItem {
  symbol: string;
  sector: string;
  tier: "S-TIER" | "A-TIER" | "WATCH" | "AVOID";
  score: number;
  isSuper?: boolean;
  direction: "LONG" | "SHORT" | "NEUTRAL";
  triggerState: "GOLDEN_TRIGGER" | "WAITING_PULLBACK" | "CHASE_BLOCKED" | "WATCHING";
  triggerReason: string;
  lastPrice: number;
  suggestedEntry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  takeProfit3: number;
  riskRewardRatio: number;
  effectiveRRAtCurrentPrice: number;
  entryDriftPct: number;
  slDistancePct?: number;
  optimalLeverage: number;
  liquidationPrice?: number;
  tf1d: TimeframeForecastSummary;
  tf1h: TimeframeForecastSummary;
  tf5m: TimeframeForecastSummary | null;
  fundingRatePct: number | null;
  openInterestUsd: number | null;
  takerBuyPct1h: number | null;
  rVol1h?: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
  oiReady?: boolean;
  rsVsBtc24h: number;
  updatedAt: number;
}

interface ForecastSnapshot {
  evaluatedCount: number;
  goldenTriggerCount: number;
  waitingPullbackCount: number;
  sTierCount: number;
  marketRegimeBlocked?: boolean;
  btcSideway?: boolean;
  items: ForecastRankingItem[];
  evaluatedAt: number;
}

interface OrderRecord {
  clientOrderId: string;
  exchangeOrderId: string | null;
  symbol: string;
  side: "LONG" | "SHORT";
  mode: "PAPER" | "LIVE";
  status: "PENDING" | "ACTIVE" | "CLOSED" | "CANCELLED";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  qty: number;
  leverage: number;
  riskPct: number;
  pnl: number;
  createdAt: number;
  updatedAt: number;
  metaJson: string;
}

interface ExecutionSnapshot {
  mode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
  walletBalanceUsdt?: number;
  lockedMarginUsdt?: number;
  availableBalanceUsdt: number;
  effectiveRiskCapitalUsdt?: number;
  capitalBelowCapWarning?: string | null;
  unrealizedPnlUsd?: number;
  unrealizedPnlVnd?: number;
  usdtVndRate?: number;
  dailyRealizedPnlUsd: number;
  dailyRealizedPnlVnd?: number;
  dailyDrawdownPct: number;
  killSwitchActive: boolean;
  activeCount: number;
  pendingCount: number;
  maxOpenPositions: number;
  trendOpenCount?: number;
  scalpOpenCount?: number;
  scalpMaxOpenPositions?: number;
  scalpEnabled?: boolean;
  winRatePct: number;
  totalClosedTrades: number;
  metaLabelingEnabled?: boolean;
  metaAdvisoryBySymbol?: Record<string, { prob: number; scale: number; trained: boolean; samples: number }>;
  metaLearningStatus?: {
    trained: boolean;
    sampleCount: number;
    minSamples: number;
    rollingCap: number;
    featureWeights: Array<{ key: string; label: string; weight: number }>;
    updatedAt: number;
  };
  openOrders: OrderRecord[];
  closedOrders: OrderRecord[];
}

declare global {
  interface Window {
    desktopApi?: {
      getEngineStatus: () => Promise<EngineStatus>;
      getMarketSnapshot: () => Promise<MarketMonitorSnapshot | null>;
      getForecastSnapshot: () => Promise<ForecastSnapshot | null>;
      getSymbolCharts: (symbol: string) => Promise<SymbolChartsBundle | null>;
      setFocusedAsset: (
        symbol: string,
        interval: SingleAssetInterval
      ) => Promise<{ ok: boolean; error?: string; bundle?: SingleAssetAnalysisBundle | null }>;
      getTradableSymbols: () => Promise<string[]>;
      getExecutionSnapshot: () => Promise<ExecutionSnapshot | null>;
      placeOrder: (payload: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; snapshot?: ExecutionSnapshot }>;
      closeOrder: (clientOrderId: string, reason?: string) => Promise<{ ok: boolean; error?: string; snapshot?: ExecutionSnapshot }>;
      closeAllOrders: (reason?: string) => Promise<{ ok: boolean; error?: string; snapshot?: ExecutionSnapshot }>;
      refreshLiveNow: () => Promise<{ ok: boolean; ts: number }>;
      resetPaperBalance: (balance?: number) => Promise<ExecutionSnapshot | null>;
      controlEngine: (action: "START" | "PAUSE") => Promise<EngineStatus>;
      getConfig: () => Promise<EngineConfig>;
      saveConfig: (partial: Partial<EngineConfig>) => Promise<EngineConfig>;
      getDbStats: () => Promise<DbStats>;
      getRecentLogs: (limit?: number) => Promise<LogEntry[]>;
      getVaultStatus: () => Promise<VaultStatus>;
      saveVaultCredentials: (input: {
        apiKey: string;
        apiSecret: string;
        testnet?: boolean;
      }) => Promise<VaultStatus>;
      clearVaultCredentials: () => Promise<VaultStatus>;
      verifyVaultConnection: () => Promise<AccountVerifyResult>;
      getLeverageBrackets: () => Promise<Record<string, number>>;
      onEngineStatus: (cb: (status: EngineStatus) => void) => () => void;
      onMarketSnapshot: (cb: (snap: MarketMonitorSnapshot) => void) => () => void;
      onForecastSnapshot: (cb: (forecast: ForecastSnapshot) => void) => () => void;
      onExecutionSnapshot: (cb: (exec: ExecutionSnapshot) => void) => () => void;
      onSingleAnalysisPush: (cb: (bundle: SingleAssetAnalysisBundle) => void) => () => void;
      onAccountVerifyPush: (cb: (res: AccountVerifyResult | null) => void) => () => void;
      onLivePrices: (
        cb: (data: {
          prices: Record<string, { p: number; c: number }>;
          executionSnapshot: ExecutionSnapshot | null;
          ts: number;
        }) => void
      ) => () => void;
    };
  }
}

const NAV_ITEMS: Array<{ id: NavTab; label: string; badge?: string; icon: typeof LayoutDashboard }> = [
  { id: "overview", label: "Trung tâm Điều khiển", icon: LayoutDashboard },
  { id: "sectors", label: "Xếp hạng Ngành", icon: Layers },
  { id: "tradingview", label: "Biểu đồ TradingView", icon: BarChart2 },
  { id: "analysis", label: "Phân tích Mã đơn", icon: Crosshair },
  { id: "forecast", label: "Kèo Vàng Dự phóng", icon: TrendingUp },
  { id: "execution", label: "Lệnh & Quản trị Rủi ro", icon: Activity },
  { id: "settings", label: "Cấu hình & Két sắt API", icon: Settings },
];

function formatUsdCompact(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatTime(ts: number | null): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString("vi-VN", { hour12: false });
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("overview");
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [config, setConfig] = useState<EngineConfig | null>(null);
  const [dbStats, setDbStats] = useState<DbStats | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [accountVerify, setAccountVerify] = useState<AccountVerifyResult | null>(null);
  const [verifyingVault, setVerifyingVault] = useState(false);
  const [market, setMarket] = useState<MarketMonitorSnapshot | null>(null);
  const [forecast, setForecast] = useState<ForecastSnapshot | null>(null);
  const [executionSnap, setExecutionSnap] = useState<ExecutionSnapshot | null>(null);
  const [livePrices, setLivePrices] = useState<Record<string, { p: number; c: number }>>({});
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [chartBundle, setChartBundle] = useState<SymbolChartsBundle | null>(null);
  const [showForecastCharts, setShowForecastCharts] = useState(true);
  const [brainOpen, setBrainOpen] = useState(false);
  const [selectedOrderSymbol, setSelectedOrderSymbol] = useState<string | null>(null);
  const [orderChartBundle, setOrderChartBundle] = useState<SymbolChartsBundle | null>(null);
  const [singleAnalysis, setSingleAnalysis] = useState<SingleAssetAnalysisBundle | null>(null);
  const [tradableSymbols, setTradableSymbols] = useState<string[]>([]);
  const [singleLoading, setSingleLoading] = useState(false);
  const [tvMounted, setTvMounted] = useState(false);

  useEffect(() => {
    if (activeTab === "tradingview" && !tvMounted) {
      setTvMounted(true);
    }
  }, [activeTab, tvMounted]);
  const [forecastOnlyGolden, setForecastOnlyGolden] = useState(false);
  const [forecastBiasFilter, setForecastBiasFilter] = useState<"ALL" | "LONG" | "SHORT">("ALL");
  const [forecastSearch, setForecastSearch] = useState("");
  const [forecastSortKey, setForecastSortKey] = useState<"default" | "symbol" | "score" | "rr" | "state">("default");
  const [forecastSortDir, setForecastSortDir] = useState<"asc" | "desc">("desc");
  const [selectedSector, setSelectedSector] = useState<string>("ALL");
  const [searchSymbol, setSearchSymbol] = useState("");
  const [cleanSortKey, setCleanSortKey] = useState<
    "symbol" | "sector" | "price" | "change24h" | "rs" | "vol24h" | "rVol1h" | "rOi1h" | "oi" | "funding" | "taker" | "candles"
  >("vol24h");
  const [cleanSortDir, setCleanSortDir] = useState<"desc" | "asc">("desc");
  const [onlyFunnelReady, setOnlyFunnelReady] = useState(false);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);
  const [closingAll, setClosingAll] = useState(false);
  const [confirmCloseOrderId, setConfirmCloseOrderId] = useState<string | null>(null);
  const [closingOrderId, setClosingOrderId] = useState<string | null>(null);
  const [paperResetOpen, setPaperResetOpen] = useState(false);
  const [paperCapInput, setPaperCapInput] = useState("10000");

  const formatMicroPrice = (val: number, refPrice: number): string => {
    if (!Number.isFinite(val)) return "—";
    if (refPrice > 0 && refPrice < 0.001) return val.toFixed(7);
    if (refPrice > 0 && refPrice < 0.01) return val.toFixed(6);
    if (refPrice > 0 && refPrice < 0.1) return val.toFixed(5);
    if (refPrice > 0 && refPrice < 1) return val.toFixed(4);
    return String(val);
  };

  /**
   * Ước tính PnL ròng (USDT, đã trừ phí mở + phí đóng) khi giá chạm mục tiêu SL hoặc TP.
   * Đồng bộ công thức với ExecutionEngine.closeOrCancelOrder.
   */
  const estimateTargetNetPnlUsdt = (
    side: "LONG" | "SHORT",
    entryPrice: number,
    targetPrice: number,
    qty: number,
    entryFeeRate: number,
    exitFeeRate: number
  ): number | null => {
    if (!(entryPrice > 0 && targetPrice > 0 && qty > 0)) return null;
    const rawPnl = side === "LONG" ? (targetPrice - entryPrice) * qty : (entryPrice - targetPrice) * qty;
    const totalFee = entryPrice * qty * entryFeeRate + targetPrice * qty * exitFeeRate;
    return Math.round((rawPnl - totalFee) * 100) / 100;
  };

  // Form state cho Cấu hình vốn & Vault
  const [draftConfig, setDraftConfig] = useState<EngineConfig | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [apiSecretInput, setApiSecretInput] = useState("");
  const [testnetInput, setTestnetInput] = useState(false);

  const refreshAll = useCallback(async () => {
    const api = window.desktopApi;
    if (!api) return;
    const [st, cfg, stats, recentLogs, v, snap, fc, ex] = await Promise.all([
      api.getEngineStatus(),
      api.getConfig(),
      api.getDbStats(),
      api.getRecentLogs(400),
      api.getVaultStatus(),
      api.getMarketSnapshot(),
      api.getForecastSnapshot(),
      api.getExecutionSnapshot(),
    ]);
    setStatus(st);
    setConfig(cfg);
    setDraftConfig(cfg);
    setDbStats(stats);
    setLogs(recentLogs);
    setVault(v);
    if (v?.hasKeys) {
      void api.verifyVaultConnection().then((vr) => {
        if (vr) setAccountVerify(vr);
      });
    } else {
      setAccountVerify(null);
    }
    if (snap) setMarket(snap);
    if (fc) setForecast(fc);
    if (ex) setExecutionSnap(ex);
  }, []);

  useEffect(() => {
    if (vault) {
      setTestnetInput(Boolean(vault.testnet));
    }
  }, [vault?.hasKeys, vault?.testnet]);

  useEffect(() => {
    void refreshAll();
    const api = window.desktopApi;
    if (!api) return;
    const unsubStatus = api.onEngineStatus((next) => {
      setStatus(next);
      void api.getRecentLogs(400).then(setLogs);
      void api.getDbStats().then(setDbStats);
    });
    const unsubMarket = api.onMarketSnapshot((snap) => {
      setMarket(snap);
    });
    const unsubForecast = api.onForecastSnapshot((fc) => {
      setForecast(fc);
    });
    const unsubExec = api.onExecutionSnapshot((ex) => {
      setExecutionSnap(ex);
    });
    const unsubSingle = api.onSingleAnalysisPush((bundle) => {
      setSingleAnalysis(bundle);
      setSingleLoading(false);
    });
    const unsubVerify = api.onAccountVerifyPush((vr) => {
      setAccountVerify(vr);
    });
    const unsubLive = api.onLivePrices((data) => {
      setLivePrices(data.prices);
      if (data.executionSnapshot) {
        setExecutionSnap(data.executionSnapshot);
      }
    });
    void api.getTradableSymbols().then((syms) => {
      if (Array.isArray(syms) && syms.length > 0) setTradableSymbols(syms);
    });
    setSingleLoading(true);
    void api
      .setFocusedAsset("BTCUSDT", "1h")
      .then((res) => {
        if (res?.bundle) setSingleAnalysis(res.bundle);
      })
      .finally(() => setSingleLoading(false));
    return () => {
      unsubStatus();
      unsubMarket();
      unsubForecast();
      unsubExec();
      unsubSingle();
      unsubVerify();
      unsubLive();
    };
  }, [refreshAll]);

  // Tự động chọn mã đầu bảng nếu chưa chọn và nạp lại 3 biểu đồ khi có dự phóng mới
  useEffect(() => {
    const api = window.desktopApi;
    if (!api || !forecast || forecast.items.length === 0) return;
    const target =
      selectedSymbol && forecast.items.some((i) => i.symbol === selectedSymbol)
        ? selectedSymbol
        : forecast.items[0].symbol;
    if (target !== selectedSymbol) {
      setSelectedSymbol(target);
    }
    void api.getSymbolCharts(target).then((bundle) => {
      if (bundle) setChartBundle(bundle);
    });
  }, [forecast, selectedSymbol]);

  // Tự động nạp 3 biểu đồ dự phóng cho lệnh đang đánh (ưu tiên lệnh đang chọn hoặc lệnh đầu tiên)
  useEffect(() => {
    const api = window.desktopApi;
    const open = executionSnap?.openOrders ?? [];
    if (!api || open.length === 0) {
      setOrderChartBundle(null);
      return;
    }
    const targetOrder =
      open.find((o) => o.symbol === selectedOrderSymbol) ?? open[0];
    if (targetOrder.symbol !== selectedOrderSymbol) {
      setSelectedOrderSymbol(targetOrder.symbol);
    }
    void api.getSymbolCharts(targetOrder.symbol).then((bundle) => {
      if (bundle) {
        // Gắn đúng tọa độ Entry / SL / TP của lệnh đang giữ lên biểu đồ
        setOrderChartBundle({
          ...bundle,
          direction: targetOrder.side,
          suggestedEntry: targetOrder.entryPrice,
          stopLoss: targetOrder.slPrice,
          takeProfit3: targetOrder.tpPrice,
        });
      }
    });
  }, [executionSnap, forecast, selectedOrderSymbol]);

  const toggleEngine = async () => {
    if (!window.desktopApi || !status) return;
    const next = await window.desktopApi.controlEngine(status.running ? "PAUSE" : "START");
    setStatus(next);
    void refreshAll();
  };

  const handleSaveConfig = async () => {
    if (!window.desktopApi || !draftConfig) return;
    try {
      const saved = await window.desktopApi.saveConfig(draftConfig);
      setConfig(saved);
      setDraftConfig(saved);
      setNotice({ type: "ok", text: "Đã lưu cấu hình quản trị vốn & bộ lọc xuống SQLite." });
      void refreshAll();
    } catch (err) {
      setNotice({ type: "err", text: err instanceof Error ? err.message : "Lỗi lưu cấu hình." });
    }
  };

  const handleVerifyVault = async () => {
    if (!window.desktopApi) return;
    setVerifyingVault(true);
    try {
      const res = await window.desktopApi.verifyVaultConnection();
      setAccountVerify(res);
      if (res.ok) {
        setNotice({
          type: "ok",
          text: `Kết nối Binance ${res.testnet ? "Testnet" : "LIVE"} thành công! Tổng ví: $${res.walletBalance} | Đã nạp ${res.bracketsCount} cặp đòn bẩy thật.`,
        });
      } else {
        setNotice({
          type: "err",
          text: `Xác thực khóa thất bại: ${res.error ?? "Không kết nối được Binance."}`,
        });
      }
    } finally {
      setVerifyingVault(false);
    }
  };

  const handleSaveVault = async () => {
    if (!window.desktopApi) return;
    try {
      const next = await window.desktopApi.saveVaultCredentials({
        apiKey: apiKeyInput,
        apiSecret: apiSecretInput,
        testnet: testnetInput,
      });
      setVault(next);
      setApiKeyInput("");
      setApiSecretInput("");
      setNotice({ type: "ok", text: "Đã lưu khóa cục bộ. Đang kiểm tra kết nối thật với Binance..." });
      void handleVerifyVault();
    } catch (err) {
      setNotice({ type: "err", text: err instanceof Error ? err.message : "Không thể lưu API Key." });
    }
  };

  const handleClearVault = async () => {
    if (!window.desktopApi) return;
    const next = await window.desktopApi.clearVaultCredentials();
    setVault(next);
    setAccountVerify(null);
    setNotice({ type: "ok", text: "Đã xóa khóa API khỏi két sắt cục bộ." });
  };

  const handleQuickOrder = async (item: ForecastRankingItem) => {
    if (!window.desktopApi || item.direction === "NEUTRAL") return;
    const isTrigger = item.triggerState === "GOLDEN_TRIGGER";
    const liveP = livePrices[item.symbol]?.p ?? item.lastPrice;
    const res = await window.desktopApi.placeOrder({
      symbol: item.symbol,
      side: item.direction,
      entryPrice: isTrigger ? liveP : item.suggestedEntry,
      slPrice: item.stopLoss,
      tpPrice: item.takeProfit3,
      tp1Price: item.takeProfit1,
      leverage: item.optimalLeverage,
      orderType: isTrigger ? "MARKET" : "LIMIT",
      reason: `1-Click (${item.tier} ${item.score}đ)`,
    });
    if (res.ok) {
      if (res.snapshot) setExecutionSnap(res.snapshot);
      setNotice({
        type: "ok",
        text: `Đã gửi lệnh ${item.direction} ${item.symbol} (${isTrigger ? "MARKET" : "LIMIT"}).`,
      });
    } else {
      setNotice({ type: "err", text: res.error ?? "Không thể mở lệnh." });
    }
  };

  const handleCloseOrder = async (clientOrderId: string) => {
    if (!window.desktopApi || closingOrderId === clientOrderId) return;
    if (confirmCloseOrderId !== clientOrderId) {
      setConfirmCloseOrderId(clientOrderId);
      setTimeout(() => {
        setConfirmCloseOrderId((prev) => (prev === clientOrderId ? null : prev));
      }, 3500);
      return;
    }
    setConfirmCloseOrderId(null);
    setClosingOrderId(clientOrderId);
    try {
      const res = await window.desktopApi.closeOrder(clientOrderId, "Đóng thủ công trên UI");
      if (res.ok) {
        if (res.snapshot) setExecutionSnap(res.snapshot);
        setNotice({ type: "ok", text: "Đã xử lý đóng/hủy lệnh." });
      } else {
        setNotice({ type: "err", text: res.error ?? "Lỗi đóng lệnh." });
      }
    } finally {
      setClosingOrderId((prev) => (prev === clientOrderId ? null : prev));
    }
  };

  const handleCloseAllOrders = async () => {
    if (!window.desktopApi || closingAll) return;
    if (!confirmCloseAll) {
      setConfirmCloseAll(true);
      setTimeout(() => setConfirmCloseAll(false), 5000);
      return;
    }
    setConfirmCloseAll(false);
    setClosingAll(true);
    try {
      const res = await window.desktopApi.closeAllOrders("Đóng tất cả trên UI");
      await refreshAll();
      if (res.ok) {
        if (res.snapshot) setExecutionSnap(res.snapshot);
        setNotice({ type: "ok", text: "Đã đóng & đồng bộ toàn bộ vị thế / lệnh chờ." });
      } else {
        setNotice({ type: "err", text: res.error ?? "Lỗi khi đóng tất cả lệnh." });
      }
    } finally {
      setClosingAll(false);
    }
  };

  const handleRefreshLiveNow = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await window.desktopApi?.refreshLiveNow();
      await refreshAll();
      setNotice({ type: "ok", text: "Đã đồng bộ giá live, dự phóng & vị thế mới nhất từ sàn." });
    } finally {
      setTimeout(() => setRefreshing(false), 1200);
    }
  };

  const handleResetPaper = async (amount = 10_000) => {
    if (!window.desktopApi) return;
    const val = Math.max(50, Math.round(amount));
    const snap = await window.desktopApi.resetPaperBalance(val);
    if (snap) setExecutionSnap(snap);
    setPaperResetOpen(false);
    setNotice({ type: "ok", text: `Đã đặt lại số dư ví PAPER về $${val.toLocaleString("en-US")} USDT.` });
  };

  const [togglingAuto, setTogglingAuto] = useState(false);

  const handleToggleAutoTrade = async () => {
    if (!window.desktopApi || !config || togglingAuto) return;
    const nextVal = !config.autoTradeEnabled;
    setTogglingAuto(true);
    try {
      const saved = await window.desktopApi.saveConfig({ autoTradeEnabled: nextVal });
      if (saved) {
        setConfig(saved);
        setDraftConfig(saved);
      }
      if (nextVal && executionSnap?.killSwitchActive) {
        setNotice({
          type: "err",
          text: `Đã BẬT Full-Auto, nhưng Kill-Switch đang khóa mở lệnh mới (Drawdown ngày ${executionSnap.dailyDrawdownPct}% / ${saved?.dailyMaxDrawdownPct ?? config.dailyMaxDrawdownPct}%).`,
        });
      } else {
        setNotice({
          type: "ok",
          text: nextVal
            ? "Đã BẬT chế độ Tự động hoàn toàn (Full-Auto) cho các kèo S-TIER / A-TIER."
            : "Đã chuyển về chế độ Bán tự động (Semi-Auto 1-Click).",
        });
      }
      void refreshAll();
    } catch (err) {
      setNotice({
        type: "err",
        text: err instanceof Error ? `Không thể đổi chế độ Auto: ${err.message}` : "Không thể đổi chế độ Auto, vui lòng thử lại.",
      });
    } finally {
      setTogglingAuto(false);
    }
  };

  const forecastAiVerdict = useMemo(() => {
    if (!chartBundle) return null;
    const fcItem = forecast?.items.find((i) => i.symbol === chartBundle.symbol);
    const mktItem = market?.filterResult?.cleanAssets.find((a) => a.symbol === chartBundle.symbol);
    const liveP = livePrices[chartBundle.symbol]?.p ?? chartBundle.lastPrice;
    return evaluateLocalAiMatrix({
      symbol: chartBundle.symbol,
      lastPrice: liveP,
      direction: chartBundle.direction,
      triggerState: fcItem?.triggerState,
      score: fcItem?.score,
      entryDriftPct: fcItem?.entryDriftPct,
      riskRewardRatio: fcItem?.riskRewardRatio,
      effectiveRR: fcItem?.effectiveRRAtCurrentPrice,
      tf1d: fcItem?.tf1d ?? chartBundle.timeframes.d1.summary,
      tf1h: fcItem?.tf1h ?? chartBundle.timeframes.h1.summary,
      tf5m: fcItem?.tf5m ?? chartBundle.timeframes.m5.summary,
      fundingRatePct: fcItem?.fundingRatePct ?? mktItem?.fundingRatePct,
      openInterestUsd: fcItem?.openInterestUsd ?? mktItem?.openInterestUsd,
      takerBuyPct1h: fcItem?.takerBuyPct1h ?? mktItem?.takerBuyPct1h,
      rOi1h: fcItem?.rOi1h ?? mktItem?.rOi1h,
      oiChange1hPct: fcItem?.oiChange1hPct ?? mktItem?.oiChange1hPct,
      oiRegime: fcItem?.oiRegime ?? mktItem?.oiRegime,
      oiReady: fcItem?.oiReady ?? mktItem?.oiReady,
      rsVsBtc24h: fcItem?.rsVsBtc24h ?? mktItem?.rsVsBtc24h,
    });
  }, [chartBundle, forecast, market, livePrices]);

  const orderAiVerdict = useMemo(() => {
    if (!orderChartBundle) return null;
    const ord = executionSnap?.openOrders.find((o) => o.symbol === orderChartBundle.symbol);
    const fcItem = forecast?.items.find((i) => i.symbol === orderChartBundle.symbol);
    const mktItem = market?.filterResult?.cleanAssets.find((a) => a.symbol === orderChartBundle.symbol);
    const liveP = livePrices[orderChartBundle.symbol]?.p ?? orderChartBundle.lastPrice;
    return evaluateLocalAiMatrix({
      symbol: orderChartBundle.symbol,
      lastPrice: liveP,
      direction: orderChartBundle.direction,
      tf1d: fcItem?.tf1d ?? orderChartBundle.timeframes.d1.summary,
      tf1h: fcItem?.tf1h ?? orderChartBundle.timeframes.h1.summary,
      tf5m: fcItem?.tf5m ?? orderChartBundle.timeframes.m5.summary,
      fundingRatePct: fcItem?.fundingRatePct ?? mktItem?.fundingRatePct,
      openInterestUsd: fcItem?.openInterestUsd ?? mktItem?.openInterestUsd,
      takerBuyPct1h: fcItem?.takerBuyPct1h ?? mktItem?.takerBuyPct1h,
      rOi1h: fcItem?.rOi1h ?? mktItem?.rOi1h,
      oiChange1hPct: fcItem?.oiChange1hPct ?? mktItem?.oiChange1hPct,
      oiRegime: fcItem?.oiRegime ?? mktItem?.oiRegime,
      oiReady: fcItem?.oiReady ?? mktItem?.oiReady,
      rsVsBtc24h: fcItem?.rsVsBtc24h ?? mktItem?.rsVsBtc24h,
      activeOrder: ord
        ? {
            side: ord.side,
            status: ord.status === "PENDING" ? "PENDING" : "ACTIVE",
            entryPrice: ord.entryPrice,
            slPrice: ord.slPrice,
            tpPrice: ord.tpPrice,
            pnl: ord.pnl,
          }
        : null,
    });
  }, [orderChartBundle, executionSnap, forecast, livePrices]);

  const fapiBreaker = status?.circuitBreakers?.[0];

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      {/* SIDEBAR TRÁI CỐ ĐỊNH */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-[hsl(var(--sidebar-background))]">
        {/* Brand Header */}
        <div className="flex items-center gap-3 border-b border-[hsl(var(--sidebar-border))] px-4 py-4">
          <img src="./logo.png" alt="TradeDNA" className="h-10 w-10 rounded-lg shadow-gold" />
          <div className="min-w-0">
            <div className="bg-gradient-to-r from-amber-200 via-yellow-400 to-amber-500 bg-clip-text text-base font-extrabold tracking-wider text-transparent">
              TRADEDNA
            </div>
            <div className="text-[11px] font-medium text-muted-foreground">
              QUANT DESKTOP • 24/7
            </div>
          </div>
        </div>

        {/* Navigation */}
        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-xs font-medium transition ${
                  active
                    ? "border border-primary/40 bg-primary/10 text-primary shadow-sm"
                    : "border border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </span>
                {item.badge && (
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Worker Status Footer (Nền trong suốt, đổi màu chữ động) */}
        <div className="border-t border-[hsl(var(--sidebar-border))] bg-transparent p-3.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Tiến trình nền</span>
            <span className={`font-bold ${status?.running ? "text-emerald-400" : "text-rose-400"}`}>
              ● {status?.running ? "ĐANG CHẠY" : "TẠM DỪNG"}
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
            <span>Uptime: {formatUptime(status?.uptimeSec ?? 0)}</span>
            <span>RAM: {status?.memoryRssMb ?? 0} MB</span>
          </div>
        </div>
      </aside>

      {/* KHU VỰC NỘI DUNG CHÍNH */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Topbar */}
        <header className="flex h-16 shrink-0 items-center justify-between border-b border-border bg-card/40 px-6 backdrop-blur">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-bold tracking-wide text-foreground">
              {NAV_ITEMS.find((n) => n.id === activeTab)?.label}
            </h2>
            <span className="rounded border border-primary/30 bg-transparent px-2 py-0.5 text-[11px] font-semibold text-primary">
              Đa khung 1D → 1H → 5M
            </span>
            <span
              className={`rounded border px-2 py-0.5 text-[11px] font-semibold bg-transparent ${
                config?.executionMode === "LIVE"
                  ? vault?.testnet || accountVerify?.testnet
                    ? "border-sky-500/50 text-sky-400"
                    : "border-amber-500/40 text-amber-400"
                  : "border-sky-500/40 text-sky-400"
              }`}
            >
              {config?.executionMode === "LIVE"
                ? vault?.testnet || accountVerify?.testnet
                  ? "LIVE • DEMO/TESTNET"
                  : "LIVE • THẬT"
                : config?.executionMode ?? "PAPER"}
            </span>
            <button
              onClick={() => void handleToggleAutoTrade()}
              disabled={togglingAuto}
              title="Bấm để bật/tắt Tự động vào lệnh (Full-Auto)"
              className={`rounded border px-2.5 py-0.5 text-[11px] font-bold bg-transparent transition disabled:opacity-60 ${
                config?.autoTradeEnabled
                  ? "border-emerald-500/60 text-emerald-400 hover:border-emerald-400"
                  : "border-amber-500/40 text-amber-400 hover:border-amber-400"
              }`}
            >
              {togglingAuto ? "ĐANG LƯU..." : config?.autoTradeEnabled ? "● FULL-AUTO ĐANG BẬT" : "○ SEMI-AUTO (BẤM BẬT AUTO)"}
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              onClick={() => setBrainOpen((v) => !v)}
              className="flex items-center gap-1.5 rounded-lg border border-primary/50 bg-transparent px-3 py-1.5 text-xs font-bold text-primary transition hover:border-primary hover:bg-primary/10"
            >
              MrTung Brain AI
            </button>
            <button
              onClick={() => void handleRefreshLiveNow()}
              disabled={refreshing}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-transparent px-3 py-1.5 text-xs text-muted-foreground transition hover:border-primary/40 hover:text-foreground disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-primary" : ""}`} />
              {refreshing ? "Đang đồng bộ..." : "Làm mới"}
            </button>
            <button
              onClick={toggleEngine}
              className={`flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-bold transition ${
                status?.running
                  ? "border border-rose-500/50 bg-transparent text-rose-400 hover:border-rose-400"
                  : "bg-gradient-gold text-primary-foreground shadow-gold hover:opacity-95"
              }`}
            >
              {status?.running ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {status?.running ? "Tạm dừng Engine" : "Khởi động 24/7"}
            </button>
          </div>
        </header>

        {/* Main Scrollable Viewport */}
        <main className="flex-1 overflow-y-auto p-4">
          {notice && (
            <div
              className={`mb-4 flex items-center justify-between rounded-lg border bg-transparent px-4 py-2.5 text-xs font-medium ${
                notice.type === "ok"
                  ? "border-emerald-500/40 text-emerald-400"
                  : "border-rose-500/40 text-rose-400"
              }`}
            >
              <span>{notice.text}</span>
              <button onClick={() => setNotice(null)} className="text-[11px] opacity-75 hover:opacity-100">
                Đóng
              </button>
            </div>
          )}

          {activeTab === "overview" && (
            <div className="space-y-6">
              {/* 4 KPI Cards */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
                <div className="rounded-xl border border-border bg-gradient-card p-4 shadow-card">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Động cơ Ngầm 24/7</span>
                    <Cpu className="h-4 w-4 text-primary" />
                  </div>
                  <div className={`mt-2 text-xl font-bold ${status?.running ? "text-emerald-400" : "text-rose-400"}`}>
                    {status?.running ? "HOẠT ĐỘNG" : "TẠM DỪNG"}
                  </div>
                  <div className="mt-1.5 text-[11px] text-muted-foreground">
                    Chu kỳ: {status?.cycleCount ?? 0} • Tick cuối: {formatTime(status?.lastTickAt ?? null)}
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-gradient-card p-4 shadow-card">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Quản trị Vốn Mặc định</span>
                    <ShieldCheck className="h-4 w-4 text-primary" />
                  </div>
                  <div className="mt-2 text-xl font-bold text-primary">
                    {config?.riskPct ?? 2.5}% <span className="text-xs font-normal text-sky-400">({config?.scalpEnabled === false ? "Scalp Tắt" : `Scalp ${config?.scalpRiskPct ?? 2}%`})</span>
                  </div>
                  <div className="mt-1.5 text-[11px] text-muted-foreground">
                    Trend {config?.maxOpenPositions ?? 4} + Scalp {config?.scalpEnabled === false ? 0 : (config?.scalpMaxOpenPositions ?? 6)} lệnh • Kill-Switch {config?.dailyMaxDrawdownPct ?? 8}%
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-gradient-card p-4 shadow-card">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Kho SQLite Cục bộ</span>
                    <Database className="h-4 w-4 text-primary" />
                  </div>
                  <div className="mt-2 text-xl font-bold uppercase text-sky-400">
                    {dbStats?.journalMode ?? "WAL"}
                  </div>
                  <div className="mt-1.5 text-[11px] text-muted-foreground">
                    Nến: {dbStats?.candleCount ?? 0} • Lệnh: {dbStats?.orderCount ?? 0} • Log: {dbStats?.logCount ?? 0}
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-gradient-card p-4 shadow-card">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Cầu dao API & Két sắt</span>
                    <KeyRound className="h-4 w-4 text-primary" />
                  </div>
                  <div
                    className={`mt-2 text-xl font-bold ${
                      fapiBreaker?.state === "OPEN" ? "text-rose-400" : "text-emerald-400"
                    }`}
                  >
                    {fapiBreaker?.state === "OPEN" ? "TẠM NGẮT (OPEN)" : "AN TOÀN (CLOSED)"}
                  </div>
                  <div className={`mt-1.5 text-[11px] ${vault?.hasKeys ? "text-emerald-400" : "text-amber-400"}`}>
                    {vault?.hasKeys
                      ? `API: ${vault.maskedApiKey} • ${vault.testnet ? "DEMO/TESTNET" : "SÀN THẬT"}`
                      : "Chưa nạp Binance API Key"}
                  </div>
                </div>
              </div>

              {/* Bảng Trạng thái Đa tầng & Nhật ký hệ thống (Nền trong suốt, giãn vừa khít màn hình) */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-5 lg:min-h-[460px] lg:h-[calc(100vh-270px)]">
                <div className="flex flex-col rounded-xl border border-border bg-transparent p-5 lg:col-span-2">
                  <h3 className="mb-4 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-primary">
                    <Layers className="h-4 w-4" />
                    Luồng Lọc Phễu V13 (5 Bước Thực Chiến)
                  </h3>
                  <div className="flex flex-1 flex-col justify-between space-y-2 text-xs">
                    <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
                      <span className="text-muted-foreground">B1. Giá sàn Realtime (1s)</span>
                      <span className={`font-semibold ${market?.wsConnected ? "text-emerald-400" : "text-amber-400"}`}>
                        {market?.wsConnected
                          ? `LIVE (${market.wsTickerCount} mã)`
                          : market?.wsTickerCount
                          ? `REST Fallback (${market.wsTickerCount} mã)`
                          : "Đang kết nối..."}
                      </span>
                    </div>
                    <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
                      <span className="text-muted-foreground">
                        B2. Sàng thanh khoản (Vol ≥ {((config?.minQuoteVolume24hUsdt ?? 3_000_000) / 1_000_000).toFixed(0)}M)
                      </span>
                      <span className={`font-semibold ${market?.filterResult ? "text-emerald-400" : "text-amber-400"}`}>
                        {market?.filterResult
                          ? `${market.filterResult.passedCount}/${market.filterResult.totalScanned} mã sạch (${market.filterResult.sectors.length} ngành)`
                          : "Đang quét..."}
                      </span>
                    </div>
                    <div className="border-b border-border/60 pb-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-muted-foreground">B3. Phễu V13 (Lọc đi ngang • Trần 120)</span>
                        <span className="font-semibold text-primary">
                          {market?.funnelBreakdown
                            ? `${market.funnelBreakdown.selectedCount}/120 mã (đạt chuẩn: ${market.funnelBreakdown.totalPassed})`
                            : market?.funnelCandidateCount !== undefined
                            ? `${market.funnelCandidateCount}/120 mã qua phễu`
                            : "Đang chọn lọc..."}
                        </span>
                      </div>
                      {market?.funnelBreakdown && (
                        <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 pl-2 text-[11px] text-muted-foreground">
                          <div className="flex items-center justify-between">
                            <span>• L1 Thanh khoản (≥15M, rung ≥1.6%)</span>
                            <span className="font-semibold text-foreground/90">{market.funnelBreakdown.l1LiquidTrend}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>• L2 Đồng pha 2 khung (1D + 1H)</span>
                            <span className="font-semibold text-foreground/90">{market.funnelBreakdown.l2Align1d1h}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>• L3 Dòng tiền nổ / Phá vỡ 6H</span>
                            <span className="font-semibold text-foreground/90">{market.funnelBreakdown.l3SurgeBreak}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>• L4 Bung biên / Tách đàn RS</span>
                            <span className="font-semibold text-foreground/90">{market.funnelBreakdown.l4ExpansionRs}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>• L5 Vốn lớn phá vỡ (≥30M)</span>
                            <span className="font-semibold text-foreground/90">{market.funnelBreakdown.l5MegaBreak}</span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span>• Giữ lệnh mở (Open Orders)</span>
                            <span className="font-semibold text-emerald-400">{market.funnelBreakdown.openOrders}</span>
                          </div>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
                      <span className="text-muted-foreground">B4. Đồng bộ Nến (1D • 1H • 5M)</span>
                      <span className="text-right font-semibold text-emerald-400">
                        {market
                          ? `1D:${market.tiers.tf1d.inProgress ? "..." : market.tiers.tf1d.syncedSymbols} • 1H:${market.tiers.tf1h.inProgress ? "..." : market.tiers.tf1h.syncedSymbols} • 5M:${market.tiers.tf5m.inProgress ? "..." : market.tiers.tf5m.syncedSymbols}`
                          : "Chờ chu kỳ"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between border-b border-border/60 pb-2.5">
                      <span className="text-muted-foreground">B5. Lõi Dự Phóng 30 Nến</span>
                      <span className="font-semibold text-primary">
                        {forecast
                          ? `${forecast.evaluatedCount} mã (${forecast.goldenTriggerCount} Kèo Vàng • ${forecast.sTierCount} S-Tier)`
                          : "Đang tổng hợp..."}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-muted-foreground">Lá chắn Thị trường (Regime Shield)</span>
                      <span
                        className={`font-semibold ${
                          forecast?.marketRegimeBlocked
                            ? "text-rose-400"
                            : forecast?.btcSideway
                            ? "text-amber-400"
                            : "text-emerald-400"
                        }`}
                      >
                        {forecast?.marketRegimeBlocked
                          ? "ĐANG KHÓA TOÀN SÀN (Nhiễu cực đoan)"
                          : forecast?.btcSideway
                          ? "KHÓA LINH HOẠT K3 (Mở Siêu Kèo & Tách đàn ≥ 2.5%)"
                          : "BÌNH THƯỜNG (Cho phép Auto)"}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-transparent p-5 lg:col-span-3">
                  <h3 className="mb-4 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-primary">
                    <Terminal className="h-4 w-4" />
                    Nhật ký Hệ thống Cục bộ (12 giờ gần nhất • SQLite)
                  </h3>
                  <div className="min-h-[260px] flex-1 space-y-1.5 overflow-y-auto pr-1 font-mono text-[11px]">
                    {logs.length === 0 ? (
                      <div className="text-muted-foreground">Chưa có nhật ký nào.</div>
                    ) : (
                      logs.map((log) => (
                        <div
                          key={log.id}
                          className="flex items-start gap-2.5 border-b border-border/40 py-1.5 bg-transparent"
                        >
                          <span className="shrink-0 text-muted-foreground">{formatTime(log.created_at)}</span>
                          <span
                            className={`shrink-0 font-bold ${
                              log.level === "ERROR"
                                ? "text-rose-400"
                                : log.level === "WARN"
                                ? "text-amber-400"
                                : "text-emerald-400"
                            }`}
                          >
                            [{log.level}]
                          </span>
                          <span className="shrink-0 text-sky-400">{log.source}:</span>
                          <span className="text-foreground/90">{log.message}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === "settings" && draftConfig && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Cấu hình Quản trị vốn & Bộ lọc */}
              <div className="rounded-xl border border-border bg-gradient-card p-6 shadow-card">
                <h3 className="mb-1 text-sm font-bold text-primary">Quản trị Vốn & Bộ lọc Tín hiệu</h3>
                <p className="mb-5 text-xs text-muted-foreground">
                  Lưu trực tiếp vào SQLite cục bộ. Áp dụng tức thì cho cả Bán tự động và Tự động.
                </p>

                <div className="grid grid-cols-2 gap-4 text-xs">
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Rủi ro mỗi lệnh Trend (%)</span>
                    <input
                      type="number"
                      step="0.25"
                      value={draftConfig.riskPct}
                      onChange={(e) => setDraftConfig({ ...draftConfig, riskPct: Number(e.target.value) })}
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Số lệnh mở tối đa (Trend)</span>
                    <input
                      type="number"
                      value={draftConfig.maxOpenPositions}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, maxOpenPositions: Number(e.target.value) })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Số lệnh Scalp tối đa (1H·5M)</span>
                    <input
                      type="number"
                      min={0}
                      max={10}
                      value={draftConfig.scalpMaxOpenPositions ?? 6}
                      onChange={(e) =>
                        setDraftConfig({
                          ...draftConfig,
                          scalpMaxOpenPositions: Math.max(0, Math.min(10, Number(e.target.value))),
                        })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Rủi ro lệnh Scalp (%)</span>
                    <input
                      type="number"
                      step="0.25"
                      min={0.5}
                      max={5}
                      value={draftConfig.scalpRiskPct ?? 2.0}
                      onChange={(e) =>
                        setDraftConfig({
                          ...draftConfig,
                          scalpRiskPct: Math.max(0.5, Math.min(5, Number(e.target.value))),
                        })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="flex items-center gap-2 pt-5 sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={draftConfig.scalpEnabled !== false}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, scalpEnabled: e.target.checked })
                      }
                      className="h-4 w-4 accent-sky-400"
                    />
                    <span className="text-[11px] font-semibold text-sky-400">
                      Bật nhánh song hành Momentum Scalp 1H·5M (Slot riêng, TP 1.8R, 1/ngành)
                    </span>
                  </label>
                  <label className="flex items-center gap-2 sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={draftConfig.metaLabelingEnabled !== false}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, metaLabelingEnabled: e.target.checked })
                      }
                      className="h-4 w-4 accent-emerald-400"
                    />
                    <span className="text-[11px] font-semibold text-emerald-400">
                      Bật AI Meta-Labeling tự điều chỉnh Bet Size (0.50x–1.35x theo xác suất thắng)
                    </span>
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Tối đa lệnh trùng ngành (1–3)</span>
                    <select
                      value={draftConfig.maxOrdersPerSector ?? 1}
                      onChange={(e) =>
                        setDraftConfig({
                          ...draftConfig,
                          maxOrdersPerSector: Math.max(1, Math.min(3, Number(e.target.value))),
                        })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value={1}>1 lệnh / ngành (Chuẩn an toàn)</option>
                      <option value={2}>2 lệnh / ngành</option>
                      <option value={3}>3 lệnh / ngành (Tối đa)</option>
                    </select>
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Kill-Switch lỗ ngày (%)</span>
                    <input
                      type="number"
                      step="0.5"
                      value={draftConfig.dailyMaxDrawdownPct}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, dailyMaxDrawdownPct: Number(e.target.value) })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Vol 24h tối thiểu (USDT)</span>
                    <input
                      type="number"
                      step="1000000"
                      value={draftConfig.minQuoteVolume24hUsdt}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, minQuoteVolume24hUsdt: Number(e.target.value) })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Xác suất dự phóng tối thiểu (%)</span>
                    <input
                      type="number"
                      value={draftConfig.minForecastProbability}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, minForecastProbability: Number(e.target.value) })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">Tỷ lệ R:R tối thiểu</span>
                    <input
                      type="number"
                      step="0.1"
                      value={draftConfig.minRiskRewardRatio}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, minRiskRewardRatio: Number(e.target.value) })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                  <label className="space-y-1.5">
                    <span className="text-muted-foreground">
                      Trần vốn tính Risk tối đa (USDT) — <span className="text-sky-400">0 = theo tổng ví</span>
                    </span>
                    <input
                      type="number"
                      min="0"
                      step="50"
                      value={draftConfig.maxRiskCapitalUsdt ?? 0}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, maxRiskCapitalUsdt: Math.max(0, Number(e.target.value)) })
                      }
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-4 border-t border-border pt-4 text-xs">
                  <label className="flex items-center gap-2">
                    <span className="text-muted-foreground">Chế độ:</span>
                    <select
                      value={draftConfig.executionMode}
                      onChange={(e) =>
                        setDraftConfig({
                          ...draftConfig,
                          executionMode: e.target.value as "PAPER" | "LIVE",
                        })
                      }
                      className="rounded-lg border border-border bg-input px-3 py-1.5 text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value="PAPER">PAPER (Giả lập an toàn)</option>
                      <option value="LIVE">
                        {vault?.hasKeys && vault.testnet
                          ? "LIVE (Testnet / Demo Tiền ảo)"
                          : "LIVE (Binance Futures Thật)"}
                      </option>
                    </select>
                  </label>

                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={draftConfig.autoTradeEnabled}
                      onChange={(e) =>
                        setDraftConfig({ ...draftConfig, autoTradeEnabled: e.target.checked })
                      }
                      className="h-4 w-4 accent-primary"
                    />
                    <span>Bật Tự động vào lệnh (Full-Auto)</span>
                  </label>
                </div>

                {/* AI Cố vấn Cấu hình theo Vốn thực tế */}
                {(() => {
                  const refBal =
                    executionSnap?.walletBalanceUsdt ?? executionSnap?.availableBalanceUsdt ?? 10_000;
                  const rec = recommendCapitalConfig(refBal);
                  return (
                    <div className="mt-5 rounded-xl border border-primary/30 bg-transparent p-4 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-primary">
                          AI Cố vấn Cấu hình ({rec.tierLabel})
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const next = {
                              ...draftConfig,
                              riskPct: rec.riskPct,
                              maxOpenPositions: rec.maxOpenPositions,
                              maxOrdersPerSector: rec.maxOrdersPerSector,
                              scalpEnabled: true,
                              scalpMaxOpenPositions: rec.scalpMaxOpenPositions,
                              scalpRiskPct: rec.scalpRiskPct,
                              metaLabelingEnabled: true,
                              dailyMaxDrawdownPct: rec.dailyMaxDrawdownPct,
                              minQuoteVolume24hUsdt: rec.minQuoteVolume24hUsdt,
                              maxRiskCapitalUsdt: Math.round(refBal),
                            };
                            setDraftConfig(next);
                            void window.desktopApi?.saveConfig(next).then((saved) => {
                              setConfig(saved);
                              setNotice({
                                type: "ok",
                                text: `Đã áp dụng cấu hình tối ưu cho vốn $${refBal.toLocaleString("en-US")} (Trend: Risk ${rec.riskPct}% / Max ${rec.maxOpenPositions} | Scalp 1H·5M: Risk ${rec.scalpRiskPct}% / Max ${rec.scalpMaxOpenPositions}, Kill-Switch ${rec.dailyMaxDrawdownPct}%).`,
                              });
                            });
                          }}
                          className="rounded-lg border border-primary/60 bg-transparent px-3 py-1 text-[11px] font-bold text-primary transition hover:bg-primary/15"
                        >
                          Áp dụng cho vốn ${refBal.toLocaleString("en-US")}
                        </button>
                      </div>
                      <div className="mt-1.5 font-semibold text-foreground">{rec.headline}</div>
                      <div className="mt-1 text-[11px] text-sky-400">
                        Tổng ký quỹ ước tính: {rec.estimatedTotalMarginPct} • Tự động chặn mã dưới MIN_NOTIONAL sàn thật.
                      </div>
                      <ul className="mt-2 space-y-1 text-[11px] text-muted-foreground">
                        {rec.whyBullets.map((b) => (
                          <li key={b}>• {b}</li>
                        ))}
                      </ul>
                    </div>
                  );
                })()}

                <div className="mt-5 flex flex-wrap gap-2.5">
                  <button
                    onClick={() => void handleSaveConfig()}
                    className="flex-1 rounded-lg bg-gradient-gold py-2.5 text-xs font-bold text-primary-foreground shadow-gold transition hover:opacity-95"
                  >
                    Lưu Cấu Hình Vốn & Bộ Lọc
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (
                        !window.confirm(
                          "Khôi phục toàn bộ thông số Quản trị Vốn & Bộ lọc về Mặc định chuẩn (Trend: Risk 2.5%, Tối đa 4 lệnh | Scalp 1H·5M: Bật, Risk 2.0%, Tối đa 6 lệnh | 1 lệnh/ngành, Kill-Switch 8%, Vol 24h 3M, Xác suất 75%, R:R 1.5, Trần vốn 0, Chế độ PAPER, Tắt Auto)?"
                        )
                      ) {
                        return;
                      }
                      const defCfg: EngineConfig = {
                        riskPct: 2.5,
                        maxOpenPositions: 4,
                        maxOrdersPerSector: 1,
                        scalpEnabled: true,
                        scalpMaxOpenPositions: 6,
                        scalpRiskPct: 2.0,
                        metaLabelingEnabled: true,
                        dailyMaxDrawdownPct: 8,
                        executionMode: "PAPER",
                        autoTradeEnabled: false,
                        minQuoteVolume24hUsdt: 3_000_000,
                        minForecastProbability: 75,
                        minRiskRewardRatio: 1.5,
                        maxEntryDriftPct: 1.2,
                        maxRiskCapitalUsdt: 0,
                      };
                      setDraftConfig(defCfg);
                      void window.desktopApi?.saveConfig(defCfg).then((saved) => {
                        if (saved) setConfig(saved);
                        setNotice({
                          type: "ok",
                          text: "Đã khôi phục toàn bộ cấu hình về Mặc định chuẩn ban đầu.",
                        });
                      });
                    }}
                    className="rounded-lg border border-border bg-transparent px-4 py-2.5 text-xs font-semibold text-muted-foreground transition hover:border-amber-400 hover:text-amber-400"
                  >
                    Khôi phục Mặc định
                  </button>
                </div>
              </div>

              {/* Két sắt DPAPI Binance API */}
              <div className="rounded-xl border border-border bg-gradient-card p-6 shadow-card">
                <div className="mb-1 flex items-center justify-between">
                  <h3 className="flex items-center gap-2 text-sm font-bold text-primary">
                    <Lock className="h-4 w-4" />
                    Két sắt API Binance Futures (DPAPI)
                  </h3>
                  <span
                    className={`text-xs font-semibold ${
                      vault?.hasKeys ? "text-emerald-400" : "text-amber-400"
                    }`}
                  >
                    {vault?.hasKeys ? `Đã mã hóa (${vault.maskedApiKey})` : "Chưa có khóa"}
                  </span>
                </div>
                <p className="mb-5 text-xs text-muted-foreground">
                  Khóa được mã hóa cục bộ bằng Windows DPAPI (`safeStorage`) trên chính máy PC này, không bao giờ gửi ra ngoài.
                </p>

                <div className="space-y-4 text-xs">
                  <label className="block space-y-1.5">
                    <span className="text-muted-foreground">Binance Futures API Key</span>
                    <input
                      type="text"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder="Nhập API Key..."
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <span className="text-muted-foreground">Binance Futures API Secret</span>
                    <input
                      type="password"
                      value={apiSecretInput}
                      onChange={(e) => setApiSecretInput(e.target.value)}
                      placeholder="Nhập API Secret..."
                      className="w-full rounded-lg border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                    />
                  </label>

                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={testnetInput}
                      onChange={(e) => setTestnetInput(e.target.checked)}
                      className="h-4 w-4 accent-primary"
                    />
                    <span>Sử dụng Binance Futures Testnet / Demo Trading (Tiền ảo)</span>
                  </label>

                  <div className="flex flex-wrap gap-2 pt-2">
                    <button
                      onClick={() => void handleSaveVault()}
                      className="flex-1 rounded-lg bg-gradient-gold py-2.5 font-bold text-primary-foreground shadow-gold transition hover:opacity-95"
                    >
                      Mã hóa & Lưu Khóa
                    </button>
                    {vault?.hasKeys && (
                      <>
                        <button
                          onClick={() => void handleVerifyVault()}
                          disabled={verifyingVault}
                          className="rounded-lg border border-sky-500/50 bg-transparent px-3.5 py-2.5 font-semibold text-sky-400 hover:border-sky-400 disabled:opacity-50"
                        >
                          {verifyingVault ? "Đang kiểm tra..." : "Kiểm tra kết nối"}
                        </button>
                        <button
                          onClick={() => void handleClearVault()}
                          className="rounded-lg border border-rose-500/40 bg-transparent px-3.5 py-2.5 font-semibold text-rose-400 hover:border-rose-400"
                        >
                          Xóa khóa
                        </button>
                      </>
                    )}
                  </div>

                  {vault?.hasKeys && accountVerify && (
                    <div
                      className={`mt-3 rounded-lg border bg-transparent p-3 font-mono text-[11px] ${
                        accountVerify.ok ? "border-emerald-500/40" : "border-rose-500/40"
                      }`}
                    >
                      {accountVerify.ok ? (
                        <div className="space-y-1">
                          <div className="font-bold text-emerald-400">
                            Đã xác thực Binance Futures ({accountVerify.testnet ? "TESTNET" : "TÀI KHOẢN THẬT"})
                          </div>
                          <div className="flex flex-wrap gap-4 text-foreground">
                            <span>
                              Tổng ví: <strong className="text-primary">${accountVerify.walletBalance.toLocaleString("en-US")}</strong>
                            </span>
                            <span>
                              Khả dụng: <strong className="text-emerald-400">${accountVerify.availableBalance.toLocaleString("en-US")}</strong>
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-3 text-[10px]">
                            <span className={accountVerify.isHedgeMode ? "font-bold text-rose-400" : "text-sky-400"}>
                              Vị thế: {accountVerify.isHedgeMode ? "Hedge Mode (Cần chuyển sang 1 chiều!)" : "One-Way Mode (Hợp lệ)"}
                            </span>
                            <span className={accountVerify.isMultiAssetMode ? "font-bold text-rose-400" : "text-sky-400"}>
                              Tài sản: {accountVerify.isMultiAssetMode ? "Multi-Assets (Cần chuyển Single-Asset!)" : "Single-Asset (Hợp lệ)"}
                            </span>
                            <span className="text-muted-foreground">
                              Đòn bẩy thật: {accountVerify.bracketsCount} mã
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="text-rose-400">
                          <div className="font-bold">Chưa kết nối được tài khoản Binance:</div>
                          <div className="mt-0.5 text-[10px]">{accountVerify.error}</div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Hướng dẫn tạo API Key Binance chuẩn & an toàn */}
                  <div className="mt-4 rounded-xl border border-border/80 bg-transparent p-3.5 text-[11px] leading-relaxed">
                    <div className="mb-1.5 font-bold text-primary">
                      Hướng dẫn tạo API Key Binance Futures chuẩn & an toàn (5 bước):
                    </div>
                    <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
                      <li>
                        Đăng nhập Binance → vào <strong className="text-foreground">Quản lý API (API Management)</strong> → bấm{" "}
                        <strong className="text-foreground">Create API</strong> → chọn{" "}
                        <strong className="text-sky-400">System generated (HMAC)</strong>.
                      </li>
                      <li>
                        Đặt tên nhãn (VD: <code className="text-foreground">TradeDNA</code>), xác thực 2FA và{" "}
                        <strong className="text-amber-400">lưu ngay API Key & Secret Key</strong> (Secret chỉ hiện 1 lần).
                      </li>
                      <li>
                        Bấm <strong className="text-foreground">Edit restrictions</strong>: bật{" "}
                        <strong className="text-emerald-400">Enable Reading</strong> (nếu chỉ soi số dư/đòn bẩy thật) và bật{" "}
                        <strong className="text-emerald-400">Enable Futures</strong> (khi đánh LIVE).{" "}
                        <strong className="text-rose-400">TUYỆT ĐỐI KHÔNG bật Withdrawals (Rút tiền).</strong>
                      </li>
                      <li>
                        Mục <strong className="text-foreground">IP Access</strong>: nên gắn IP tĩnh (hoặc chọn{" "}
                        <code className="text-foreground">Restrict access to trusted IPs</code> theo IP mạng hiện tại; nếu dùng IP động có thể chọn Unrestricted nhưng Binance yêu cầu gia hạn định kỳ đối với quyền Futures).
                      </li>
                      <li>
                        Mở <strong className="text-foreground">Binance Futures → Cài đặt (Preferences)</strong>: chọn{" "}
                        <strong className="text-sky-400">Position Mode = One-Way Mode (Một chiều)</strong>,{" "}
                        <strong className="text-sky-400">Asset Mode = Single-Asset Mode (Đơn tài sản)</strong>, và{" "}
                        <strong className="text-amber-400">không giữ vị thế/lệnh chờ CROSS cũ</strong> (tránh lỗi -4048 khi bot ép Isolated). Sau đó dán Key vào trên → bấm{" "}
                        <strong className="text-primary">Mã hóa & Lưu Khóa</strong>.
                      </li>
                    </ol>

                    <div className="mt-3 border-t border-border/60 pt-2.5">
                      <div className="mb-1 font-bold text-sky-400">
                        Quy trình Test liên kết sàn qua Binance Demo / Testnet (Tiền ảo — Khuyên dùng trước khi đánh thật):
                      </div>
                      <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
                        <li>
                          Mở <code className="text-sky-400">demo.binance.com/en/futures/BTCUSDT</code> → đăng nhập bằng tài khoản Binance{" "}
                          <span className="text-foreground">(nếu bị lỗi &quot;networkMenu went wrong&quot; hãy bấm F5 tải lại trang)</span>.
                        </li>
                        <li>
                          Nhận tiền ảo USDT Demo: bấm biểu tượng <strong className="text-foreground">Cái Ví</strong> (góc trên bên phải) hoặc tab{" "}
                          <strong className="text-foreground">Assets</strong> bên dưới để nhận tiền thử nghiệm.
                        </li>
                        <li>
                          Lấy API Key Demo: bấm biểu tượng <strong className="text-foreground">Hình người (góc trên phải) → API Management</strong>{" "}
                          (hoặc mở thẳng <code className="text-sky-400">demo.binance.com/en/my/settings/api-management</code>) → tạo API Key bật{" "}
                          <strong className="text-emerald-400">Enable Reading + Enable Futures</strong>.
                        </li>
                        <li>
                          Dán Key vào Két sắt → <strong className="text-amber-400">TÍCH chọn ô Testnet / Demo Trading</strong> → bấm{" "}
                          <strong className="text-primary">Mã hóa &amp; Lưu Khóa</strong> → chuyển <strong className="text-foreground">Chế độ</strong> bên trái sang{" "}
                          <strong className="text-emerald-400">LIVE</strong> để test khớp lệnh &amp; SL/TP trực tiếp trên sàn ảo. Khi đánh thật, bấm{" "}
                          <strong className="text-rose-400">Xóa khóa</strong>, nhập Key sàn thật và <strong className="text-rose-400">BỎ TÍCH Testnet</strong>.
                        </li>
                      </ol>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === "sectors" && (
            <div className="space-y-6">
              {/* Tổng quan Bộ lọc Siết Mã Rác (nền trong suốt, đổi màu chữ động) */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="text-xs text-muted-foreground">Tổng hợp đồng quét</div>
                  <div className="mt-1 text-xl font-bold text-foreground">
                    {market?.filterResult?.totalScanned ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="text-xs text-muted-foreground">Mã sạch đạt chuẩn</div>
                  <div className="mt-1 text-xl font-bold text-emerald-400">
                    {market?.filterResult?.passedCount ?? 0}
                  </div>
                </div>
                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="text-xs text-muted-foreground">Đã siết loại (Rác / Vol thấp)</div>
                  <div className="mt-1 text-xl font-bold text-rose-400">
                    {market?.filterResult?.rejectedCount ?? 0}
                  </div>
                  {market?.filterResult && (
                    <div className="mt-1 text-[10px] text-muted-foreground">
                      Vol thấp: {market.filterResult.rejectedReasons.lowLiquidity} • Hợp đồng:{" "}
                      {market.filterResult.rejectedReasons.ineligibleContract} • Nhiễu:{" "}
                      {market.filterResult.rejectedReasons.invalidOrNoisyPrice}
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="text-xs text-muted-foreground">Số ngành đang hoạt động</div>
                  <div className="mt-1 text-xl font-bold text-primary">
                    {market?.filterResult?.sectors.length ?? 0}
                  </div>
                </div>
              </div>

              {/* Bảng Sức mạnh Dòng tiền Ngành */}
              <div className="rounded-xl border border-border bg-transparent p-5">
                <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-primary">
                  Sức mạnh Dòng tiền Theo Ngành (24h)
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-[11px] uppercase text-muted-foreground">
                        <th className="py-2 pr-4">Ngành</th>
                        <th className="py-2 pr-4 text-right">Số mã sạch</th>
                        <th className="py-2 pr-4 text-right">Tổng Vol 24h</th>
                        <th className="py-2 pr-4 text-right">Biến động TB</th>
                        <th className="py-2">Mã dẫn dắt (Leader)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(market?.filterResult?.sectors ?? []).map((sec) => (
                        <tr
                          key={sec.sector}
                          onClick={() => setSelectedSector(sec.sector === selectedSector ? "ALL" : sec.sector)}
                          className="cursor-pointer border-b border-border/40 bg-transparent transition hover:bg-muted/20"
                        >
                          <td className="py-2.5 pr-4 font-semibold text-foreground">{sec.sector}</td>
                          <td className="py-2.5 pr-4 text-right text-muted-foreground">{sec.assetCount}</td>
                          <td className="py-2.5 pr-4 text-right font-mono text-primary">
                            {formatUsdCompact(sec.totalQuoteVolume24h)}
                          </td>
                          <td
                            className={`py-2.5 pr-4 text-right font-mono font-semibold ${
                              sec.weightedChange24hPct >= 0 ? "text-emerald-400" : "text-rose-400"
                            }`}
                          >
                            {sec.weightedChange24hPct >= 0 ? "+" : ""}
                            {sec.weightedChange24hPct.toFixed(2)}%
                          </td>
                          <td className="py-2.5 font-mono text-sky-400">
                            <button
                              type="button"
                              title={`Mở ${sec.leaderSymbol} sang Phân tích Mã đơn`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveTab("analysis");
                                if (window.desktopApi) {
                                  void window.desktopApi
                                    .setFocusedAsset(sec.leaderSymbol, singleAnalysis?.interval ?? "1h")
                                    .then((res) => {
                                      if (res.ok && res.bundle) setSingleAnalysis(res.bundle);
                                    });
                                }
                              }}
                              className="font-bold hover:underline"
                            >
                              {sec.leaderSymbol}
                            </button>{" "}
                            <span
                              className={sec.leaderChange24hPct >= 0 ? "text-emerald-400" : "text-rose-400"}
                            >
                              ({sec.leaderChange24hPct >= 0 ? "+" : ""}
                              {sec.leaderChange24hPct.toFixed(2)}%)
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Bộ lọc & Bảng Danh sách Mã Sạch */}
              <div className="rounded-xl border border-border bg-transparent p-5">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-primary">
                    Danh sách Mã Sạch Đang Theo Dõi
                  </h3>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-muted-foreground hover:text-foreground">
                      <input
                        type="checkbox"
                        checked={onlyFunnelReady}
                        onChange={(e) => setOnlyFunnelReady(e.target.checked)}
                        className="accent-primary"
                      />
                      <span>Chỉ hiện Phễu đã nạp nến</span>
                    </label>
                    <select
                      value={selectedSector}
                      onChange={(e) => setSelectedSector(e.target.value)}
                      className="rounded-lg border border-border bg-input px-3 py-1.5 text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value="ALL">Tất cả ngành</option>
                      {(market?.filterResult?.sectors ?? []).map((s) => (
                        <option key={s.sector} value={s.sector}>
                          {s.sector} ({s.assetCount})
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={searchSymbol}
                      onChange={(e) => setSearchSymbol(e.target.value)}
                      placeholder="Tìm mã (BTC, SOL...)"
                      className="rounded-lg border border-border bg-input px-3 py-1.5 text-foreground focus:border-primary focus:outline-none"
                    />
                  </div>
                </div>

                <div className="max-h-[540px] overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-background">
                      <tr className="border-b border-border text-[11px] uppercase text-muted-foreground">
                        {(
                          [
                            { key: "symbol", label: "Mã", align: "left" },
                            { key: "sector", label: "Ngành", align: "left" },
                            { key: "price", label: "Giá", align: "right" },
                            { key: "change24h", label: "24h %", align: "right" },
                            { key: "rs", label: "RS vs BTC", align: "right" },
                            { key: "vol24h", label: "Vol 24h", align: "right" },
                            { key: "rVol1h", label: "R-Vol 1H", align: "right" },
                            { key: "rOi1h", label: "R-OI 1H", align: "right" },
                            { key: "oi", label: "OI (USD)", align: "right" },
                            { key: "funding", label: "Funding", align: "right" },
                            { key: "taker", label: "Mua CĐ 1H", align: "right" },
                            { key: "candles", label: "Nến (1D/1H/5M)", align: "right" },
                          ] as const
                        ).map((col) => {
                          const isActive = cleanSortKey === col.key;
                          const arrow = isActive ? (cleanSortDir === "desc" ? " ▼" : " ▲") : "";
                          return (
                            <th
                              key={col.key}
                              onClick={() => {
                                if (cleanSortKey === col.key) {
                                  setCleanSortDir((d) => (d === "desc" ? "asc" : "desc"));
                                } else {
                                  setCleanSortKey(col.key);
                                  setCleanSortDir(col.key === "symbol" || col.key === "sector" ? "asc" : "desc");
                                }
                              }}
                              title={`Bấm để sắp xếp theo ${col.label}`}
                              className={`cursor-pointer select-none py-2 ${col.key === "candles" ? "" : "pr-3"} ${
                                col.align === "right" ? "text-right" : "text-left"
                              } transition hover:text-primary ${isActive ? "text-primary font-bold" : ""}`}
                            >
                              {col.label}
                              {arrow}
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {(market?.filterResult?.cleanAssets ?? [])
                        .filter((a) => selectedSector === "ALL" || a.sector === selectedSector)
                        .filter((a) => a.symbol.includes(searchSymbol.trim().toUpperCase()))
                        .filter((a) => {
                          if (!onlyFunnelReady) return true;
                          const c = market?.candleCoverage[a.symbol];
                          return (c?.h1 ?? 0) > 0 || (c?.d1 ?? 0) > 0;
                        })
                        .slice()
                        .sort((a, b) => {
                          const covA = market?.candleCoverage[a.symbol];
                          const covB = market?.candleCoverage[b.symbol];
                          const dir = cleanSortDir === "desc" ? -1 : 1;
                          if (cleanSortKey === "symbol") return a.symbol.localeCompare(b.symbol) * dir;
                          if (cleanSortKey === "sector") return a.sector.localeCompare(b.sector) * dir;

                          const numVal = (x: typeof a, c: typeof covA): number | null => {
                            if (cleanSortKey === "price") return livePrices[x.symbol]?.p ?? x.lastPrice;
                            if (cleanSortKey === "change24h") return livePrices[x.symbol]?.c ?? x.priceChangePercent;
                            if (cleanSortKey === "rs") return x.rsVsBtc24h;
                            if (cleanSortKey === "vol24h") return x.quoteVolume24h;
                            if (cleanSortKey === "rVol1h") return c?.rVol1h ?? null;
                            if (cleanSortKey === "rOi1h") return c?.rOi1h ?? x.rOi1h ?? null;
                            if (cleanSortKey === "oi") return x.openInterestUsd ?? null;
                            if (cleanSortKey === "funding") return x.fundingRatePct ?? null;
                            if (cleanSortKey === "taker") return x.takerBuyPct1h ?? null;
                            if (cleanSortKey === "candles") return (c?.d1 ?? 0) + (c?.h1 ?? 0) + (c?.m5 ?? 0);
                            return x.quoteVolume24h;
                          };
                          const va = numVal(a, covA);
                          const vb = numVal(b, covB);
                          if (va === null && vb === null) return 0;
                          if (va === null) return 1;
                          if (vb === null) return -1;
                          return (va - vb) * dir;
                        })
                        .map((asset) => {
                          const cov = market?.candleCoverage[asset.symbol];
                          const rVol1h = cov?.rVol1h ?? null;
                          const isLeader = (market?.filterResult?.sectors ?? []).some(
                            (s) => s.leaderSymbol === asset.symbol
                          );
                          const isRsBreakout = !isLeader && Math.abs(asset.rsVsBtc24h) >= 1.5;
                          const taker = asset.takerBuyPct1h;
                          const live = livePrices[asset.symbol];
                          const curPrice = live?.p ?? asset.lastPrice;
                          const curChg = live?.c ?? asset.priceChangePercent;
                          return (
                            <tr
                              key={asset.symbol}
                              className="border-b border-border/40 bg-transparent hover:bg-muted/20"
                            >
                              <td className="py-2 pr-3 font-mono font-bold text-primary">
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    title={`Mở ${asset.symbol} sang Phân tích Mã đơn`}
                                    onClick={() => {
                                      setActiveTab("analysis");
                                      if (window.desktopApi) {
                                        void window.desktopApi
                                          .setFocusedAsset(asset.symbol, singleAnalysis?.interval ?? "1h")
                                          .then((res) => {
                                            if (res.ok && res.bundle) setSingleAnalysis(res.bundle);
                                          });
                                      }
                                    }}
                                    className="hover:underline"
                                  >
                                    {asset.symbol}
                                  </button>
                                  {isLeader && (
                                    <span className="rounded border border-amber-500/40 px-1 py-0.5 text-[9px] font-semibold text-amber-400">
                                      KÉO NGÀNH
                                    </span>
                                  )}
                                  {isRsBreakout && (cov?.h1 ?? 0) > 0 && (
                                    <span className="rounded border border-sky-500/40 px-1 py-0.5 text-[9px] font-semibold text-sky-400">
                                      RS
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="py-2 pr-3 text-[11px] text-muted-foreground">{asset.sector}</td>
                              <td className="py-2 pr-3 text-right font-mono text-foreground">
                                {curPrice}
                              </td>
                              <td
                                className={`py-2 pr-3 text-right font-mono font-semibold ${
                                  curChg >= 0 ? "text-emerald-400" : "text-rose-400"
                                }`}
                              >
                                {curChg >= 0 ? "+" : ""}
                                {curChg.toFixed(2)}%
                              </td>
                              <td
                                className={`py-2 pr-3 text-right font-mono text-[11px] font-semibold ${
                                  asset.rsVsBtc24h > 0
                                    ? "text-emerald-400"
                                    : asset.rsVsBtc24h < 0
                                    ? "text-rose-400"
                                    : "text-muted-foreground"
                                }`}
                              >
                                {asset.rsVsBtc24h >= 0 ? "+" : ""}
                                {asset.rsVsBtc24h.toFixed(2)}%
                              </td>
                              <td className="py-2 pr-3 text-right font-mono text-foreground">
                                {formatUsdCompact(asset.quoteVolume24h)}
                              </td>
                              <td
                                className={`py-2 pr-3 text-right font-mono text-[11px] font-semibold ${
                                  rVol1h === null
                                    ? "text-muted-foreground"
                                    : rVol1h >= 1.5
                                    ? "text-amber-400 font-bold"
                                    : rVol1h >= 1.0
                                    ? "text-emerald-400"
                                    : "text-muted-foreground"
                                }`}
                              >
                                {rVol1h !== null ? `${rVol1h.toFixed(2)}x` : "—"}
                              </td>
                              {(() => {
                                const rOi = cov?.rOi1h ?? asset.rOi1h ?? null;
                                const regime = cov?.oiRegime ?? asset.oiRegime ?? null;
                                const oiReady = cov?.oiReady ?? asset.oiReady ?? false;
                                const regimeText =
                                  regime === "GOM_LONG"
                                    ? "Gom Long"
                                    : regime === "GOM_SHORT"
                                    ? "Gom Short"
                                    : regime === "SHORT_COVER"
                                    ? "Đóng Short"
                                    : regime === "LONG_LIQ"
                                    ? "Xả Long"
                                    : null;
                                const regimeTone =
                                  regime === "GOM_LONG"
                                    ? "text-emerald-400"
                                    : regime === "GOM_SHORT"
                                    ? "text-rose-400"
                                    : regime === "SHORT_COVER"
                                    ? "text-sky-400"
                                    : regime === "LONG_LIQ"
                                    ? "text-amber-400"
                                    : "text-muted-foreground";
                                return (
                                  <td className="py-2 pr-3 text-right font-mono text-[11px] bg-transparent">
                                    {rOi !== null ? (
                                      <div className="leading-tight">
                                        <span
                                          className={`font-semibold ${
                                            rOi >= 2.0 ? "text-amber-400 font-bold" : oiReady ? "text-foreground" : "text-muted-foreground"
                                          }`}
                                        >
                                          {rOi.toFixed(2)}x
                                        </span>
                                        {regimeText && (
                                          <div className={`text-[9px] font-semibold ${regimeTone}`}>{regimeText}</div>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="text-muted-foreground">—</span>
                                    )}
                                  </td>
                                );
                              })()}
                              <td className="py-2 pr-3 text-right font-mono text-muted-foreground">
                                {asset.openInterestUsd ? formatUsdCompact(asset.openInterestUsd) : "—"}
                              </td>
                              <td
                                className={`py-2 pr-3 text-right font-mono text-[11px] ${
                                  asset.fundingRatePct === null
                                    ? "text-muted-foreground"
                                    : asset.fundingRatePct >= 0.03
                                    ? "text-amber-400"
                                    : asset.fundingRatePct < 0
                                    ? "text-sky-400"
                                    : "text-foreground/80"
                                }`}
                              >
                                {asset.fundingRatePct !== null
                                  ? `${asset.fundingRatePct >= 0 ? "+" : ""}${asset.fundingRatePct.toFixed(4)}%`
                                  : "—"}
                              </td>
                              <td
                                className={`py-2 pr-3 text-right font-mono text-[11px] font-semibold ${
                                  taker === null
                                    ? "text-muted-foreground"
                                    : taker >= 53
                                    ? "text-emerald-400"
                                    : taker <= 47
                                    ? "text-rose-400"
                                    : "text-foreground/80"
                                }`}
                              >
                                {taker !== null ? `${taker.toFixed(1)}%` : "—"}
                              </td>
                              <td
                                className={`py-2 text-right font-mono text-[11px] ${
                                  cov?.ready ? "text-emerald-400" : "text-sky-400"
                                }`}
                              >
                                {cov ? `${cov.d1} / ${cov.h1} / ${cov.m5}` : "0 / 0 / 0"}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {activeTab === "forecast" && (
            <div className="space-y-3.5">
              {/* Thanh thống kê gọn nhẹ dành tối đa không gian cho Biểu đồ & Bảng xếp hạng */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-transparent px-4 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-6">
                  <div>
                    <span className="text-muted-foreground">Đã dự phóng: </span>
                    <span className="font-mono font-bold text-foreground">{forecast?.evaluatedCount ?? 0}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">GOLDEN_TRIGGER: </span>
                    <span className="font-mono font-bold text-emerald-400">
                      {forecast?.goldenTriggerCount ?? 0}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">PULLBACK: </span>
                    <span className="font-mono font-bold text-amber-400">
                      {forecast?.waitingPullbackCount ?? 0}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">S-TIER (≥80đ): </span>
                    <span className="font-mono font-bold text-primary">{forecast?.sTierCount ?? 0}</span>
                  </div>
                </div>
                <button
                  onClick={() => setShowForecastCharts((v) => !v)}
                  className="rounded border border-border bg-transparent px-2.5 py-1 text-[11px] font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground"
                >
                  {showForecastCharts ? "Thu gọn 3 biểu đồ" : "Hiện 3 biểu đồ"}
                </button>
              </div>

              {/* 3 Biểu đồ Dự phóng xếp hàng ngang (1D | 1H | 5M) + Dòng nhận định AI Local */}
              {showForecastCharts && (
                <ForecastChartRow
                  bundle={chartBundle}
                  livePrice={chartBundle ? livePrices[chartBundle.symbol]?.p : undefined}
                  aiVerdict={forecastAiVerdict}
                />
              )}

              {/* Bảng Xếp hạng Kèo Vàng Dự phóng */}
              <div className="rounded-xl border border-border bg-transparent p-4">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-primary">
                      Xếp hạng Dự phóng ChronoFractal Đa khung (1D → 1H → 5M)
                    </h3>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      Cập nhật lần cuối: {formatTime(forecast?.evaluatedAt ?? null)} • Tự động lưu lịch sử xuống SQLite
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <input
                      type="text"
                      value={forecastSearch}
                      onChange={(e) => setForecastSearch(e.target.value)}
                      placeholder="Tìm mã (BTC, SOL...)"
                      className="w-36 rounded-lg border border-border bg-input px-2.5 py-1.5 text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                    />
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={forecastOnlyGolden}
                        onChange={(e) => setForecastOnlyGolden(e.target.checked)}
                        className="h-3.5 w-3.5 accent-primary"
                      />
                      <span>Chỉ hiện Kèo Vàng (Trigger / Pullback)</span>
                    </label>
                    <select
                      value={forecastBiasFilter}
                      onChange={(e) => setForecastBiasFilter(e.target.value as "ALL" | "LONG" | "SHORT")}
                      className="rounded-lg border border-border bg-input px-3 py-1.5 text-foreground focus:border-primary focus:outline-none"
                    >
                      <option value="ALL">Mọi hướng</option>
                      <option value="LONG">Chỉ LONG</option>
                      <option value="SHORT">Chỉ SHORT</option>
                    </select>
                  </div>
                </div>

                {(() => {
                  const openOrderSymbols = new Set(
                    (executionSnap?.openOrders ?? [])
                      .filter((o) => o.status === "ACTIVE" || o.status === "PENDING")
                      .map((o) => o.symbol)
                  );
                  const toggleForecastSort = (key: "symbol" | "score" | "rr" | "state") => {
                    if (forecastSortKey === key) {
                      setForecastSortDir((d) => (d === "desc" ? "asc" : "desc"));
                    } else {
                      setForecastSortKey(key);
                      setForecastSortDir(key === "symbol" ? "asc" : "desc");
                    }
                  };
                  const sortArrow = (key: "symbol" | "score" | "rr" | "state") =>
                    forecastSortKey === key ? (forecastSortDir === "desc" ? " ↓" : " ↑") : "";
                  const stateRank = (st: string) =>
                    st === "GOLDEN_TRIGGER"
                      ? 4
                      : st === "WAITING_PULLBACK"
                        ? 3
                        : st === "WATCHING"
                          ? 2
                          : 1;
                  const q = forecastSearch.trim().toUpperCase();
                  const filteredItems = (forecast?.items ?? [])
                    .filter(
                      (it) =>
                        !forecastOnlyGolden ||
                        it.triggerState === "GOLDEN_TRIGGER" ||
                        it.triggerState === "WAITING_PULLBACK"
                    )
                    .filter((it) => forecastBiasFilter === "ALL" || it.direction === forecastBiasFilter)
                    .filter((it) => !q || it.symbol.toUpperCase().includes(q) || it.sector.toUpperCase().includes(q));
                  const sortedItems =
                    forecastSortKey === "default"
                      ? filteredItems
                      : [...filteredItems].sort((a, b) => {
                          let cmp = 0;
                          if (forecastSortKey === "symbol") {
                            cmp = a.symbol.localeCompare(b.symbol);
                          } else if (forecastSortKey === "score") {
                            cmp = a.score - b.score;
                          } else if (forecastSortKey === "rr") {
                            cmp = a.riskRewardRatio - b.riskRewardRatio;
                          } else if (forecastSortKey === "state") {
                            cmp = stateRank(a.triggerState) - stateRank(b.triggerState);
                          }
                          return forecastSortDir === "asc" ? cmp : -cmp;
                        });
                  return (
                    <div className="max-h-[460px] overflow-y-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="sticky top-0 bg-background">
                          <tr className="border-b border-border text-[11px] uppercase text-muted-foreground">
                            <th
                              onClick={() => toggleForecastSort("symbol")}
                              className="cursor-pointer select-none py-2 pr-3 hover:text-foreground"
                            >
                              Mã & Ngành{sortArrow("symbol")}
                            </th>
                            <th
                              onClick={() => toggleForecastSort("score")}
                              className="cursor-pointer select-none py-2 pr-3 text-center hover:text-foreground"
                            >
                              Hạng{sortArrow("score")}
                            </th>
                            <th className="py-2 pr-3 text-center">1D / 1H / 5M</th>
                            <th className="py-2 pr-3 text-right">Giá / Entry</th>
                            <th className="py-2 pr-3 text-right">SL / TP1 / TP3</th>
                            <th
                              onClick={() => toggleForecastSort("rr")}
                              className="cursor-pointer select-none py-2 pr-3 text-right hover:text-foreground"
                            >
                              R:R / Đòn bẩy{sortArrow("rr")}
                            </th>
                            <th
                              onClick={() => toggleForecastSort("state")}
                              className="cursor-pointer select-none py-2 pr-3 hover:text-foreground"
                            >
                              Trạng thái Thời điểm Vàng{sortArrow("state")}
                            </th>
                            <th className="py-2 text-right">Duyệt 1-Click</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedItems.map((it) => {
                            const isRunning = openOrderSymbols.has(it.symbol);
                          const tierColor =
                            it.tier === "S-TIER"
                              ? "text-primary"
                              : it.tier === "A-TIER"
                              ? "text-emerald-400"
                              : it.tier === "WATCH"
                              ? "text-sky-400"
                              : "text-muted-foreground";

                          const stateColor =
                            it.triggerState === "GOLDEN_TRIGGER"
                              ? "text-emerald-400"
                              : it.triggerState === "WAITING_PULLBACK"
                              ? "text-amber-400"
                              : it.triggerState === "CHASE_BLOCKED"
                              ? "text-rose-400"
                              : "text-muted-foreground";

                          return (
                            <tr
                              key={it.symbol}
                              onClick={() => setSelectedSymbol(it.symbol)}
                              className={`cursor-pointer border-b border-border/40 bg-transparent transition hover:bg-muted/20 ${
                                selectedSymbol === it.symbol ? "bg-primary/10" : ""
                              }`}
                            >
                              <td className="py-2.5 pr-3">
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setActiveTab("analysis");
                                      if (window.desktopApi) {
                                        void window.desktopApi
                                          .setFocusedAsset(it.symbol, singleAnalysis?.interval ?? "1h")
                                          .then((res) => {
                                            if (res.ok && res.bundle) setSingleAnalysis(res.bundle);
                                          });
                                      }
                                    }}
                                    title="Bấm để mở Phân tích Mã đơn"
                                    className="font-mono font-bold text-primary underline-offset-2 hover:underline"
                                  >
                                    {it.symbol}
                                  </button>
                                  {it.isSuper && (
                                    <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-bold text-amber-300 border border-amber-500/40">
                                      SIÊU KÈO x1.5
                                    </span>
                                  )}
                                  {isRunning && (
                                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                                      ĐANG CHẠY
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10px] text-muted-foreground">{it.sector}</div>
                              </td>
                              <td className="py-2.5 pr-3 text-center">
                                <div className={`font-bold ${tierColor}`}>{it.tier}</div>
                                <div className="font-mono text-[11px] text-foreground">{it.score}đ</div>
                              </td>
                              <td className="py-2.5 pr-3 text-center font-mono text-[11px]">
                                <span
                                  className={
                                    it.tf1d.bias === "LONG"
                                      ? "text-emerald-400"
                                      : it.tf1d.bias === "SHORT"
                                      ? "text-rose-400"
                                      : "text-muted-foreground"
                                  }
                                >
                                  {it.tf1d.bias[0]}({it.tf1d.probability}%)
                                </span>
                                {" / "}
                                <span
                                  className={
                                    it.tf1h.bias === "LONG"
                                      ? "text-emerald-400"
                                      : it.tf1h.bias === "SHORT"
                                      ? "text-rose-400"
                                      : "text-muted-foreground"
                                  }
                                >
                                  {it.tf1h.bias[0]}({it.tf1h.probability}%)
                                </span>
                                {" / "}
                                <span
                                  className={
                                    !it.tf5m
                                      ? "text-muted-foreground"
                                      : it.tf5m.bias === "LONG"
                                      ? "text-emerald-400"
                                      : it.tf5m.bias === "SHORT"
                                      ? "text-rose-400"
                                      : "text-muted-foreground"
                                  }
                                >
                                  {it.tf5m ? `${it.tf5m.bias[0]}(${it.tf5m.probability}%)` : "—"}
                                </span>
                              </td>
                              <td className="py-2.5 pr-3 text-right font-mono">
                                <div className="text-foreground">
                                  {livePrices[it.symbol]?.p ?? it.lastPrice}
                                </div>
                                <div className="text-[11px] text-sky-400">
                                  E: {it.suggestedEntry} ({it.entryDriftPct}%)
                                </div>
                              </td>
                              <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                                <div className="text-rose-400">
                                  SL: {formatMicroPrice(it.stopLoss, it.lastPrice)}
                                </div>
                                <div className="text-emerald-400">
                                  TP: {formatMicroPrice(it.takeProfit1, it.lastPrice)} →{" "}
                                  {formatMicroPrice(it.takeProfit3, it.lastPrice)}
                                </div>
                              </td>
                              <td className="py-2.5 pr-3 text-right font-mono">
                                <div className="text-primary">1 : {it.riskRewardRatio}</div>
                                <div className="text-[11px] text-muted-foreground">
                                  {it.optimalLeverage}x{" "}
                                  {it.slDistancePct ? `(SL ${it.slDistancePct}%)` : ""}
                                </div>
                              </td>
                              <td className="py-2.5 pr-3">
                                <div className={`font-bold ${stateColor}`}>{it.triggerState}</div>
                                <div className="text-[10px] text-muted-foreground">{it.triggerReason}</div>
                              </td>
                              <td className="py-2.5 text-right">
                                {(it.triggerState === "GOLDEN_TRIGGER" ||
                                  it.triggerState === "WAITING_PULLBACK") &&
                                it.direction !== "NEUTRAL" ? (
                                  isRunning ? (
                                    <button
                                      type="button"
                                      disabled
                                      onClick={(e) => e.stopPropagation()}
                                      className="cursor-not-allowed rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-bold text-emerald-300 opacity-80"
                                    >
                                      Đang giữ
                                    </button>
                                  ) : (
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleQuickOrder(it);
                                      }}
                                      className="rounded border border-primary/50 bg-transparent px-2.5 py-1 text-[11px] font-bold text-primary transition hover:border-primary hover:bg-primary/10"
                                    >
                                      {it.triggerState === "GOLDEN_TRIGGER" ? "Vào Ngay" : "Đặt Limit"}
                                    </button>
                                  )
                                ) : (
                                  <span className="text-[10px] text-muted-foreground">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
                  );
                })()}
              </div>
            </div>
          )}

          {activeTab === "analysis" && (
            <SingleAssetTerminal
              bundle={singleAnalysis}
              tradableSymbols={tradableSymbols}
              livePrice={
                singleAnalysis
                  ? livePrices[singleAnalysis.symbol]?.p ?? singleAnalysis.marketInfo.lastPrice
                  : livePrices["BTCUSDT"]?.p
              }
              availableBalanceUsdt={
                executionSnap ? executionSnap.availableBalanceUsdt : 10000
              }
              effectiveRiskCapitalUsdt={
                executionSnap ? executionSnap.effectiveRiskCapitalUsdt : 10000
              }
              riskPct={config?.riskPct ?? 2}
              executionMode={executionSnap?.mode ?? config?.executionMode ?? "PAPER"}
              autoTradeEnabled={Boolean(config?.autoTradeEnabled)}
              metaLabelingEnabled={config?.metaLabelingEnabled !== false}
              metaAdvisory={
                singleAnalysis ? executionSnap?.metaAdvisoryBySymbol?.[singleAnalysis.symbol] : undefined
              }
              oiStats={(() => {
                if (!singleAnalysis) return null;
                const fcItem = forecast?.items.find((i) => i.symbol === singleAnalysis.symbol);
                const mktItem = market?.filterResult?.cleanAssets.find((a) => a.symbol === singleAnalysis.symbol);
                const cov = market?.candleCoverage?.[singleAnalysis.symbol];
                return {
                  openInterestUsd: fcItem?.openInterestUsd ?? mktItem?.openInterestUsd ?? null,
                  rOi1h: fcItem?.rOi1h ?? cov?.rOi1h ?? mktItem?.rOi1h ?? null,
                  oiChange1hPct: fcItem?.oiChange1hPct ?? cov?.oiChange1hPct ?? mktItem?.oiChange1hPct ?? null,
                  oiRegime: fcItem?.oiRegime ?? cov?.oiRegime ?? mktItem?.oiRegime ?? null,
                  oiReady: fcItem?.oiReady ?? cov?.oiReady ?? mktItem?.oiReady ?? false,
                };
              })()}
              leverageMap={accountVerify?.ok ? accountVerify.leverageMap : undefined}
              activePositions={
                executionSnap && singleAnalysis
                  ? executionSnap.openOrders
                      .filter((o) => o.symbol === singleAnalysis.symbol)
                      .map((o) => ({
                        side: o.side,
                        status: o.status,
                        entryPrice: o.entryPrice,
                        slPrice: o.slPrice,
                        tpPrice: o.tpPrice,
                        qty: o.qty,
                        leverage: o.leverage,
                        pnl: o.pnl,
                      }))
                  : []
              }
              loading={singleLoading}
              onChangeFocus={async (symbol, interval) => {
                const api = window.desktopApi;
                if (!api) return;
                setSingleLoading(true);
                try {
                  const res = await api.setFocusedAsset(symbol, interval);
                  if (res?.ok && res.bundle) {
                    setSingleAnalysis(res.bundle);
                  } else if (res?.error) {
                    setNotice({ type: "err", text: `Lỗi phân tích ${symbol}: ${res.error}` });
                  }
                } finally {
                  setSingleLoading(false);
                }
              }}
              onPlaceManualOrder={async (payload) => {
                const api = window.desktopApi;
                if (!api) return;
                const res = await api.placeOrder(payload);
                if (res?.ok) {
                  if (res.snapshot) setExecutionSnap(res.snapshot);
                  setNotice({
                    type: "ok",
                    text: `Đã đẩy lệnh ${payload.side} ${payload.symbol} (${payload.orderType}) vào Lệnh & Quản trị Rủi ro.`,
                  });
                } else {
                  setNotice({
                    type: "err",
                    text: `Không thể đặt lệnh ${payload.symbol}: ${res?.error ?? "Lỗi không xác định"}`,
                  });
                }
              }}
            />
          )}

          {tvMounted && (
            <div className={activeTab === "tradingview" ? "block" : "hidden"}>
              <TradingViewChartPage
                tradableSymbols={tradableSymbols}
                openSymbols={
                  executionSnap
                    ? Array.from(new Set(executionSnap.openOrders.map((o) => o.symbol)))
                    : []
                }
                defaultSymbol={singleAnalysis?.symbol ?? "BTCUSDT"}
              />
            </div>
          )}

          {activeTab === "execution" && (
            <div className="space-y-6">
              {executionSnap?.capitalBelowCapWarning && (
                <div className="rounded-xl border border-amber-500/40 bg-transparent px-4 py-2.5 text-xs font-semibold text-amber-400">
                  {executionSnap.capitalBelowCapWarning}
                </div>
              )}
              {/* 4 Thẻ KPI Quản trị Rủi ro (nền trong suốt, đổi màu chữ động) */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Số dư khả dụng ({executionSnap?.mode ?? "PAPER"})</span>
                    {executionSnap?.mode === "PAPER" && (
                      <button
                        onClick={() => setPaperResetOpen((v) => !v)}
                        className="text-[10px] text-sky-400 hover:underline"
                      >
                        {paperResetOpen ? "Đóng" : "Đặt vốn Paper"}
                      </button>
                    )}
                  </div>
                  {paperResetOpen && executionSnap?.mode === "PAPER" && (
                    <div className="mt-2 space-y-1.5 rounded-lg border border-border bg-muted/20 p-2 text-[10px]">
                      <div className="flex flex-wrap gap-1">
                        {[200, 500, 1000, 10000].map((amt) => (
                          <button
                            key={amt}
                            onClick={() => void handleResetPaper(amt)}
                            className="rounded border border-border px-1.5 py-0.5 font-mono text-sky-400 hover:border-primary"
                          >
                            ${amt}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={50}
                          value={paperCapInput}
                          onChange={(e) => setPaperCapInput(e.target.value)}
                          className="w-full rounded border border-border bg-input px-2 py-0.5 font-mono text-[11px] text-foreground focus:outline-none"
                          placeholder="Nhập USDT..."
                        />
                        <button
                          onClick={() => void handleResetPaper(Number(paperCapInput) || 10000)}
                          className="shrink-0 rounded border border-primary/50 px-2 py-0.5 font-bold text-primary hover:bg-primary/15"
                        >
                          Đặt
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="mt-1 text-xl font-bold text-primary">
                    ${(executionSnap?.availableBalanceUsdt ?? 10000).toLocaleString("en-US")}
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                    Tổng ví: ${(executionSnap?.walletBalanceUsdt ?? executionSnap?.availableBalanceUsdt ?? 10000).toLocaleString("en-US")} • Đang ký quỹ: ${(executionSnap?.lockedMarginUsdt ?? 0).toLocaleString("en-US")}
                  </div>
                  {(config?.maxRiskCapitalUsdt ?? 0) > 0 && (
                    <div className="mt-0.5 font-mono text-[10px] text-sky-400">
                      Vốn tính Risk: ${(executionSnap?.effectiveRiskCapitalUsdt ?? 0).toLocaleString("en-US")} (Khóa trần ${(config?.maxRiskCapitalUsdt ?? 0).toLocaleString("en-US")})
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="text-xs text-muted-foreground">Đang đánh (Net PnL & Quy đổi VNĐ)</div>
                  <div
                    className={`mt-1 text-xl font-bold ${
                      (executionSnap?.unrealizedPnlUsd ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    {(executionSnap?.unrealizedPnlUsd ?? 0) >= 0 ? "+" : ""}$
                    {(executionSnap?.unrealizedPnlUsd ?? 0).toFixed(2)}
                  </div>
                  <div
                    className={`mt-1 font-mono text-[11px] font-semibold ${
                      (executionSnap?.unrealizedPnlVnd ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    {(executionSnap?.unrealizedPnlVnd ?? 0) >= 0 ? "+" : ""}
                    {(executionSnap?.unrealizedPnlVnd ?? 0).toLocaleString("vi-VN")} ₫{" "}
                    <span className="text-[10px] font-normal text-muted-foreground">
                      (1 USDT = {(executionSnap?.usdtVndRate ?? 25500).toLocaleString("vi-VN")}₫)
                    </span>
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="text-xs text-muted-foreground">Đã chốt ngày & Kill-Switch</div>
                  <div
                    className={`mt-1 text-xl font-bold ${
                      executionSnap?.killSwitchActive
                        ? "text-rose-400"
                        : (executionSnap?.dailyRealizedPnlUsd ?? 0) >= 0
                        ? "text-emerald-400"
                        : "text-amber-400"
                    }`}
                  >
                    {(executionSnap?.dailyRealizedPnlUsd ?? 0) >= 0 ? "+" : ""}$
                    {executionSnap?.dailyRealizedPnlUsd ?? 0}
                  </div>
                  <div
                    className={`mt-1 font-mono text-[11px] font-semibold ${
                      (executionSnap?.dailyRealizedPnlUsd ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    {(executionSnap?.dailyRealizedPnlUsd ?? 0) >= 0 ? "+" : ""}
                    {(
                      executionSnap?.dailyRealizedPnlVnd ??
                      Math.round((executionSnap?.dailyRealizedPnlUsd ?? 0) * (executionSnap?.usdtVndRate ?? 25500))
                    ).toLocaleString("vi-VN")}{" "}
                    ₫
                  </div>
                  <div className="mt-0.5 text-[10px] text-muted-foreground">
                    {executionSnap?.killSwitchActive
                      ? "KILL-SWITCH ĐANG KHÓA LỆNH MỚI"
                      : `Drawdown ngày: ${executionSnap?.dailyDrawdownPct ?? 0}% / ${config?.dailyMaxDrawdownPct ?? 6}%`}
                  </div>
                </div>

                <div className="rounded-xl border border-border bg-transparent p-4">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Vị thế & Winrate</span>
                    <button
                      onClick={() => void handleToggleAutoTrade()}
                      disabled={togglingAuto}
                      className={`text-[10px] font-bold disabled:opacity-60 ${
                        config?.autoTradeEnabled ? "text-emerald-400" : "text-amber-400"
                      }`}
                    >
                      {togglingAuto ? "..." : config?.autoTradeEnabled ? "AUTO: ON" : "AUTO: OFF"}
                    </button>
                  </div>
                  <div className="mt-1 text-xl font-bold text-sky-400">
                    {(executionSnap?.activeCount ?? 0) + (executionSnap?.pendingCount ?? 0)} /{" "}
                    {(executionSnap?.maxOpenPositions ?? 4) +
                      (executionSnap?.scalpEnabled === false ? 0 : (executionSnap?.scalpMaxOpenPositions ?? 6))}{" "}
                    <span className="text-sm text-emerald-400">({executionSnap?.winRatePct ?? 0}% Win)</span>
                  </div>
                  <div className="mt-1 text-[10px] text-muted-foreground">
                    Trend {executionSnap?.trendOpenCount ?? 0}/{executionSnap?.maxOpenPositions ?? 4} • Scalp{" "}
                    {executionSnap?.scalpOpenCount ?? 0}/
                    {executionSnap?.scalpEnabled === false ? 0 : (executionSnap?.scalpMaxOpenPositions ?? 6)} • Đã chốt:{" "}
                    {executionSnap?.totalClosedTrades ?? 0}
                  </div>
                  {(executionSnap?.openOrders ?? []).length > 0 && (() => {
                    const orders = executionSnap?.openOrders ?? [];
                    const longs = orders.filter((o) => o.side === "LONG").length;
                    const shorts = orders.filter((o) => o.side === "SHORT").length;
                    const oneSided = (longs === 0 || shorts === 0) && longs + shorts >= 3;
                    const openRiskPct = orders.reduce((acc, o) => {
                      let isBe = false;
                      try {
                        isBe = Boolean((JSON.parse(o.metaJson) as { breakevenMoved?: boolean }).breakevenMoved);
                      } catch {
                        // ignore
                      }
                      return acc + (isBe ? 0 : o.riskPct || 0);
                    }, 0);
                    return (
                      <>
                        <div className={`mt-0.5 font-mono text-[10px] ${oneSided ? "text-amber-400" : "text-muted-foreground"}`}>
                          Hướng: {longs} LONG • {shorts} SHORT {oneSided ? "(Dồn 1 chiều)" : ""}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-rose-400">
                          Rủi ro đang treo (SL): {openRiskPct > 0 ? `-${openRiskPct.toFixed(1)}%` : "0% (Đã dời BE)"}
                        </div>
                      </>
                    );
                  })()}
                </div>
              </div>

              {/* Bảng Vị thế Đang mở & Lệnh chờ */}
              <div className="rounded-xl border border-border bg-transparent p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-primary">
                    Vị thế Đang mở & Lệnh chờ (ACTIVE / PENDING) — Nhấn vào lệnh để theo dõi 3 biểu đồ dự phóng
                  </h3>
                  {(executionSnap?.openOrders ?? []).length > 0 && (
                    <button
                      disabled={closingAll}
                      onClick={() => void handleCloseAllOrders()}
                      className={`rounded border px-3 py-1 text-[11px] font-bold transition disabled:opacity-50 ${
                        confirmCloseAll
                          ? "border-rose-400 bg-rose-500/20 text-rose-300"
                          : "border-rose-500/50 bg-transparent text-rose-400 hover:border-rose-400"
                      }`}
                    >
                      {closingAll
                        ? "Đang đóng toàn bộ..."
                        : confirmCloseAll
                        ? `Xác nhận đóng hết ${executionSnap?.openOrders.length ?? 0} lệnh?`
                        : `Đóng tất cả (${executionSnap?.openOrders.length ?? 0})`}
                    </button>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-[11px] uppercase text-muted-foreground">
                        <th className="py-2 pr-3">Mã / Hướng</th>
                        <th className="py-2 pr-3">Trạng thái</th>
                        <th className="py-2 pr-3 text-right">Entry / SL / TP & R:R</th>
                        <th className="py-2 pr-3 text-right">Quy mô / Ký quỹ</th>
                        <th className="py-2 pr-3 text-right">PnL (USDT)</th>
                        <th className="py-2 text-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(executionSnap?.openOrders ?? []).length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-6 text-center text-muted-foreground">
                            Chưa có vị thế đang mở. Bạn có thể bấm "Vào Ngay" / "Đặt Limit" ở tab Kèo Vàng Dự phóng hoặc bật Full-Auto trong Cấu hình.
                          </td>
                        </tr>
                      ) : (
                        (executionSnap?.openOrders ?? []).map((o, idx) => {
                          let liqPriceVal = 0;
                          let entryFeeText = "";
                          let isBeMoved = false;
                          let orderStrategy: "TREND" | "SCALP" = "TREND";
                          let orderMetaScale: number | null = null;
                          let orderOiScale: number | null = null;
                          let orderEntryFeeRate = 0.0005;
                          try {
                            const m = JSON.parse(o.metaJson) as {
                              liqPrice?: number;
                              entryFeeUsd?: number;
                              entryFeeRate?: number;
                              breakevenMoved?: boolean;
                              strategyType?: string;
                              metaScale?: number;
                              oiScale?: number;
                            };
                            if (m.liqPrice) liqPriceVal = m.liqPrice;
                            if (m.entryFeeUsd !== undefined) entryFeeText = `Phí mở: $${m.entryFeeUsd.toFixed(2)}`;
                            if (typeof m.entryFeeRate === "number" && m.entryFeeRate > 0) orderEntryFeeRate = m.entryFeeRate;
                            isBeMoved = Boolean(m.breakevenMoved);
                            if (m.strategyType === "SCALP") orderStrategy = "SCALP";
                            if (typeof m.metaScale === "number" && m.metaScale !== 1) orderMetaScale = m.metaScale;
                            if (typeof m.oiScale === "number" && m.oiScale !== 1) orderOiScale = m.oiScale;
                          } catch {
                            // ignore
                          }
                          const projectedSlUsdt = estimateTargetNetPnlUsdt(
                            o.side,
                            o.entryPrice,
                            o.slPrice,
                            o.qty,
                            orderEntryFeeRate,
                            0.0005
                          );
                          const projectedTpUsdt = estimateTargetNetPnlUsdt(
                            o.side,
                            o.entryPrice,
                            o.tpPrice,
                            o.qty,
                            orderEntryFeeRate,
                            0.0002
                          );
                          if (!liqPriceVal && o.entryPrice > 0 && o.leverage > 0) {
                            const rawLiq =
                              o.side === "LONG"
                                ? o.entryPrice * (1 - 1 / o.leverage + 0.005)
                                : o.entryPrice * (1 + 1 / o.leverage - 0.005);
                            liqPriceVal = o.entryPrice >= 10 ? Math.round(rawLiq * 1000) / 1000 : Number(rawLiq.toPrecision(5));
                          }
                          const notionalUsd = Math.round(o.qty * o.entryPrice * 100) / 100;
                          const marginUsd = Math.round((notionalUsd / Math.max(1, o.leverage)) * 100) / 100;
                          const curLivePrice = livePrices[o.symbol]?.p ?? 0;
                          const riskDist = Math.abs(o.entryPrice - o.slPrice);
                          const rewardDist = Math.abs(o.tpPrice - o.entryPrice);
                          const plannedRR = riskDist > 0 && rewardDist > 0 ? Math.round((rewardDist / riskDist) * 100) / 100 : 0;
                          const currentR =
                            curLivePrice > 0 && riskDist > 0
                              ? Math.round(
                                  (((o.side === "LONG" ? curLivePrice - o.entryPrice : o.entryPrice - curLivePrice) /
                                    riskDist) *
                                    100)
                                ) / 100
                              : null;
                          const isConfirming = confirmCloseOrderId === o.clientOrderId;
                          const isClosing = closingOrderId === o.clientOrderId;
                          return (
                          <tr
                            key={o.clientOrderId}
                            onClick={() => setSelectedOrderSymbol(o.symbol)}
                            className={`cursor-pointer border-b border-border/40 bg-transparent transition hover:bg-muted/20 ${
                              selectedOrderSymbol === o.symbol ? "bg-primary/10" : ""
                            }`}
                          >
                            <td className="py-2 pr-3">
                              <div>
                                <span className="mr-1.5 font-mono text-[10px] text-muted-foreground">
                                  #{idx + 1}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveTab("analysis");
                                    if (window.desktopApi) {
                                      void window.desktopApi
                                        .setFocusedAsset(o.symbol, singleAnalysis?.interval ?? "1h")
                                        .then((res) => {
                                          if (res.ok && res.bundle) setSingleAnalysis(res.bundle);
                                        });
                                    }
                                  }}
                                  title="Bấm để mở Phân tích Mã đơn"
                                  className="font-mono font-bold text-primary underline-offset-2 hover:underline"
                                >
                                  {o.symbol}
                                </button>{" "}
                                <span
                                  className={`font-bold ${
                                    o.side === "LONG" ? "text-emerald-400" : "text-rose-400"
                                  }`}
                                >
                                  {o.side}
                                </span>{" "}
                                <span
                                  className={`rounded border px-1 py-0.5 font-mono text-[9px] font-bold bg-transparent ${
                                    orderStrategy === "SCALP"
                                      ? "border-sky-400/60 text-sky-400"
                                      : "border-amber-400/60 text-amber-400"
                                  }`}
                                >
                                  {orderStrategy === "SCALP" ? "SCALP" : "TREND"}
                                </span>
                                {orderMetaScale !== null && (
                                  <span className="ml-1 rounded border border-emerald-400/50 bg-transparent px-1 py-0.5 font-mono text-[9px] font-bold text-emerald-400">
                                    x{orderMetaScale.toFixed(2)}
                                  </span>
                                )}
                                {orderOiScale !== null && (
                                  <span
                                    className={`ml-1 rounded border bg-transparent px-1 py-0.5 font-mono text-[9px] font-bold ${
                                      orderOiScale > 1
                                        ? "border-amber-400/60 text-amber-400"
                                        : "border-rose-400/60 text-rose-400"
                                    }`}
                                  >
                                    OI x{orderOiScale.toFixed(2)}
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-muted-foreground">
                                Mở lúc: {formatTime(o.createdAt)}{" "}
                                {liqPriceVal > 0 ? `• Liq: ${formatMicroPrice(liqPriceVal, o.entryPrice)}` : ""}{" "}
                                {entryFeeText ? `• ${entryFeeText}` : ""}
                                {liqPriceVal > 0 &&
                                  o.slPrice > 0 &&
                                  !isBeMoved &&
                                  (o.side === "SHORT"
                                    ? liqPriceVal <= o.slPrice * 1.002
                                    : liqPriceVal >= o.slPrice * 0.998) && (
                                    <span className="ml-1.5 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-bold text-rose-400">
                                      SL SÁT/NGOÀI LIQ
                                    </span>
                                  )}
                              </div>
                            </td>
                            <td className="py-2 pr-3 font-mono text-[11px] text-sky-400">
                              <div>{o.status} ({o.mode})</div>
                              {curLivePrice > 0 && (
                                <div className="text-[10px] text-foreground">
                                  Live: {formatMicroPrice(curLivePrice, o.entryPrice)}
                                </div>
                              )}
                            </td>
                            <td className="py-2 pr-3 text-right font-mono text-[11px]">
                              <div>E: {formatMicroPrice(o.entryPrice, o.entryPrice)}</div>
                              <div
                                className={
                                  projectedSlUsdt !== null
                                    ? projectedSlUsdt >= 0
                                      ? "text-emerald-400"
                                      : "text-rose-400"
                                    : isBeMoved
                                    ? "text-emerald-400"
                                    : "text-rose-400"
                                }
                              >
                                SL: {o.slPrice > 0 ? formatMicroPrice(o.slPrice, o.entryPrice) : "—"}{" "}
                                {isBeMoved ? "(BE)" : ""}
                                {projectedSlUsdt !== null && (
                                  <span className="ml-1 text-[10px] opacity-90">
                                    ({projectedSlUsdt >= 0 ? "+" : ""}
                                    {projectedSlUsdt.toFixed(2)} USDT)
                                  </span>
                                )}
                              </div>
                              <div
                                className={
                                  projectedTpUsdt !== null && projectedTpUsdt < 0
                                    ? "text-rose-400"
                                    : "text-emerald-400"
                                }
                              >
                                TP: {o.tpPrice > 0 ? formatMicroPrice(o.tpPrice, o.entryPrice) : "—"}
                                {projectedTpUsdt !== null && (
                                  <span className="ml-1 text-[10px] opacity-90">
                                    ({projectedTpUsdt >= 0 ? "+" : ""}
                                    {projectedTpUsdt.toFixed(2)} USDT)
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-sky-400">
                                {isBeMoved ? "BE (0 Risk)" : plannedRR > 0 ? `R:R 1:${plannedRR}` : "R:R —"}
                                {currentR !== null ? (
                                  <span className={currentR >= 0 ? "text-emerald-400" : "text-rose-400"}>
                                    {" "}• {currentR >= 0 ? "+" : ""}{currentR}R
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            <td className="py-2 pr-3 text-right font-mono">
                              <div className="text-[11px] font-semibold text-foreground">
                                ${notionalUsd.toLocaleString("en-US")} <span className="text-muted-foreground">({o.qty})</span>
                              </div>
                              <div className="text-[10px] text-muted-foreground">
                                Ký quỹ: ${marginUsd.toLocaleString("en-US")} • {o.leverage}x (Risk {Number((o.riskPct ?? 0).toFixed(2))}%)
                              </div>
                            </td>
                            <td
                              className={`py-2 pr-3 text-right font-mono font-bold ${
                                o.pnl >= 0 ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              <div>
                                {o.pnl >= 0 ? "+" : ""}${o.pnl.toFixed(2)}
                              </div>
                              <div className="text-[10px] font-normal text-muted-foreground">
                                ROE: {marginUsd > 0 ? `${o.pnl >= 0 ? "+" : ""}${((o.pnl / marginUsd) * 100).toFixed(1)}%` : "0%"}
                              </div>
                            </td>
                            <td className="py-2 text-right">
                              <button
                                disabled={isClosing}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleCloseOrder(o.clientOrderId);
                                }}
                                className={`rounded border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${
                                  isConfirming
                                    ? "border-rose-400 bg-rose-500/20 text-rose-300"
                                    : "border-rose-500/50 bg-transparent text-rose-400 hover:border-rose-400"
                                }`}
                              >
                                {isClosing
                                  ? "Đang đóng..."
                                  : isConfirming
                                  ? "Xác nhận?"
                                  : o.status === "PENDING"
                                  ? "Hủy lệnh"
                                  : "Đóng lệnh"}
                              </button>
                            </td>
                          </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* 3 Biểu đồ Dự phóng realtime + Dòng nhận định AI Local cho Lệnh đang giữ */}
              {(executionSnap?.openOrders ?? []).length > 0 && (
                <ForecastChartRow
                  bundle={orderChartBundle}
                  livePrice={orderChartBundle ? livePrices[orderChartBundle.symbol]?.p : undefined}
                  aiVerdict={orderAiVerdict}
                />
              )}

              {/* Trạng thái AI Tự Học (Meta-Labeler) — Chỉ hiển thị khi bật chế độ máy học */}
              {config?.metaLabelingEnabled !== false &&
                executionSnap?.metaLabelingEnabled !== false &&
                executionSnap?.metaLearningStatus && (() => {
                  const ml = executionSnap.metaLearningStatus;
                  const pctToMin = Math.min(100, Math.round((ml.sampleCount / ml.minSamples) * 100));
                  return (
                    <div className="rounded-xl border border-emerald-500/30 bg-transparent p-4 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="rounded border border-emerald-400/50 bg-transparent px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-400">
                            AI META-LABELER
                          </span>
                          <span className={`font-bold ${ml.trained ? "text-emerald-400" : "text-amber-400"}`}>
                            {ml.trained
                              ? `Đang tự học Trực tuyến (Rolling ${ml.sampleCount}/${ml.rollingCap} lệnh)`
                              : `Đang thu thập mẫu Cold-Start (${ml.sampleCount}/${ml.minSamples} lệnh mới)`}
                          </span>
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          Bet Size động: 0.50x – 1.35x
                        </span>
                      </div>
                      {!ml.trained ? (
                        <div className="mt-2 space-y-1.5 text-[11px]">
                          <div className="h-1.5 w-full overflow-hidden rounded-full border border-border/60 bg-transparent">
                            <div
                              className="h-full bg-amber-400 transition-all"
                              style={{ width: `${pctToMin}%` }}
                            />
                          </div>
                          <div className="text-muted-foreground">
                            Chưa đủ {ml.minSamples} lệnh mới có dữ liệu đặc trưng (lệnh cũ trước nâng cấp được bỏ qua). Đang dùng quy tắc tiên nghiệm:{" "}
                            <span className="text-emerald-400">Siêu Kèo +8%</span> •{" "}
                            <span className="text-sky-400">RS vượt BTC &gt;3% +3%</span> •{" "}
                            <span className="text-rose-400">BTC đi ngang -5%</span>.
                          </div>
                        </div>
                      ) : (
                        <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                          {ml.featureWeights.map((fw) => (
                            <div
                              key={fw.key}
                              className="rounded-lg border border-border/50 bg-transparent px-2.5 py-1.5"
                            >
                              <div className="truncate text-[10px] text-muted-foreground" title={fw.label}>
                                {fw.label}
                              </div>
                              <div
                                className={`font-mono text-xs font-bold ${
                                  fw.weight > 0.02
                                    ? "text-emerald-400"
                                    : fw.weight < -0.02
                                    ? "text-rose-400"
                                    : "text-muted-foreground"
                                }`}
                              >
                                {fw.weight >= 0 ? "+" : ""}
                                {fw.weight.toFixed(3)}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

              {/* Lịch sử Lệnh Đã đóng */}
              <div className="rounded-xl border border-border bg-transparent p-5">
                <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-primary">
                  Nhật ký Lịch sử Giao dịch (CLOSED / CANCELLED)
                </h3>
                <div className="max-h-64 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-[11px] uppercase text-muted-foreground">
                        <th className="py-2 pr-3">Thời gian</th>
                        <th className="py-2 pr-3">Mã / Hướng</th>
                        <th className="py-2 pr-3">Trạng thái / Lý do</th>
                        <th className="py-2 pr-3 text-right">Entry → Exit</th>
                        <th className="py-2 text-right">PnL (USDT)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(executionSnap?.closedOrders ?? []).map((o) => {
                        let exitPrice: number | undefined;
                        let closeReasonText = "";
                        let closedStrategy: "TREND" | "SCALP" = "TREND";
                        let closedMetaScale: number | null = null;
                        let closedOiScale: number | null = null;
                        let isLearnedSample = false;
                        try {
                          const m = JSON.parse(o.metaJson) as {
                            exitPrice?: number;
                            closeReason?: string;
                            strategyType?: string;
                            metaScale?: number;
                            oiScale?: number;
                            metaFeatures?: unknown;
                          };
                          exitPrice = m.exitPrice;
                          closeReasonText = m.closeReason ?? "";
                          if (m.strategyType === "SCALP") closedStrategy = "SCALP";
                          if (typeof m.metaScale === "number" && m.metaScale !== 1) closedMetaScale = m.metaScale;
                          if (typeof m.oiScale === "number" && m.oiScale !== 1) closedOiScale = m.oiScale;
                          isLearnedSample =
                            o.status === "CLOSED" &&
                            closeReasonText !== "EMERGENCY_CLOSE_SL_TP_FAILED" &&
                            Array.isArray(m.metaFeatures) &&
                            m.metaFeatures.length === 7;
                        } catch {
                          // ignore
                        }
                        const reasonLabel =
                          closeReasonText === "TAKE_PROFIT"
                            ? "Chạm TP"
                            : closeReasonText === "STOP_LOSS"
                            ? "Chạm SL"
                            : closeReasonText === "EXCHANGE_SL_TP_OR_MANUAL"
                            ? "Khớp SL/TP hoặc đóng trên sàn"
                            : closeReasonText === "CANCELLED_ON_EXCHANGE"
                            ? "Hủy trên sàn"
                            : closeReasonText === "EMERGENCY_CLOSE_SL_TP_FAILED"
                            ? "Đóng khẩn cấp (lỗi SL/TP)"
                            : closeReasonText;
                        return (
                        <tr key={o.clientOrderId} className="border-b border-border/40 bg-transparent">
                          <td className="py-2 pr-3 font-mono text-[11px] text-muted-foreground">
                            {formatTime(o.updatedAt)}
                          </td>
                          <td className="py-2 pr-3 font-mono">
                            <button
                              type="button"
                              onClick={() => {
                                setActiveTab("analysis");
                                if (window.desktopApi) {
                                  void window.desktopApi
                                    .setFocusedAsset(o.symbol, singleAnalysis?.interval ?? "1h")
                                    .then((res) => {
                                      if (res.ok && res.bundle) setSingleAnalysis(res.bundle);
                                    });
                                }
                              }}
                              title="Bấm để mở Phân tích Mã đơn"
                              className="font-bold text-primary underline-offset-2 hover:underline"
                            >
                              {o.symbol}
                            </button>{" "}
                            <span className={o.side === "LONG" ? "text-emerald-400" : "text-rose-400"}>
                              {o.side}
                            </span>{" "}
                            <span
                              className={`rounded border px-1 py-0.5 font-mono text-[9px] font-bold bg-transparent ${
                                closedStrategy === "SCALP"
                                  ? "border-sky-400/60 text-sky-400"
                                  : "border-amber-400/60 text-amber-400"
                              }`}
                            >
                              {closedStrategy === "SCALP" ? "SCALP" : "TREND"}
                            </span>
                            {config?.metaLabelingEnabled !== false && closedMetaScale !== null && (
                              <span className="ml-1 rounded border border-emerald-400/50 bg-transparent px-1 py-0.5 font-mono text-[9px] font-bold text-emerald-400">
                                x{closedMetaScale.toFixed(2)}
                              </span>
                            )}
                            {closedOiScale !== null && (
                              <span
                                className={`ml-1 rounded border bg-transparent px-1 py-0.5 font-mono text-[9px] font-bold ${
                                  closedOiScale > 1
                                    ? "border-amber-400/60 text-amber-400"
                                    : "border-rose-400/60 text-rose-400"
                                }`}
                              >
                                OI x{closedOiScale.toFixed(2)}
                              </span>
                            )}
                            {config?.metaLabelingEnabled !== false && isLearnedSample && (
                              <span className="ml-1 rounded border border-sky-400/40 bg-transparent px-1 py-0.5 font-mono text-[9px] text-sky-400">
                                Mẫu học
                              </span>
                            )}
                          </td>
                          <td className="py-2 pr-3 text-[11px] text-muted-foreground">
                            <div>{o.status} ({o.mode})</div>
                            {reasonLabel && <div className="text-[10px] text-sky-400">{reasonLabel}</div>}
                          </td>
                          <td className="py-2 pr-3 text-right font-mono text-[11px]">
                            {formatMicroPrice(o.entryPrice, o.entryPrice)}
                            {exitPrice ? ` → ${formatMicroPrice(exitPrice, o.entryPrice)}` : ""}
                          </td>
                          <td
                            className={`py-2 text-right font-mono font-bold ${
                              o.pnl > 0
                                ? "text-emerald-400"
                                : o.pnl < 0
                                ? "text-rose-400"
                                : "text-muted-foreground"
                            }`}
                          >
                            <div>
                              {o.pnl >= 0 ? "+" : ""}${o.pnl.toFixed(2)}
                            </div>
                            <div className="text-[10px] font-normal text-muted-foreground">
                              {o.pnl >= 0 ? "+" : ""}
                              {Math.round(o.pnl * (executionSnap?.usdtVndRate ?? 25500)).toLocaleString("vi-VN")} ₫
                            </div>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Khung Chat Trợ lý AI Local MrTung Brain */}
      <MrTungBrainDrawer
        open={brainOpen}
        onClose={() => setBrainOpen(false)}
        context={{
          forecastItems: forecast?.items ?? [],
          market: market?.filterResult ?? null,
          execution: executionSnap,
          livePrices,
          selectedSymbol: activeTab === "execution" ? selectedOrderSymbol : selectedSymbol,
        }}
      />
    </div>
  );
}
