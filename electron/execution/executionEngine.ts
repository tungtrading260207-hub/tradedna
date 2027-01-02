import type { CircuitBreaker } from "../core/circuitBreaker";
import type { ForecastRankingItem, ForecastSnapshot } from "../forecast/multiTimeframeEngine";
import type { OiFlowRegime } from "../market/junkFilter";
import type { SymbolExchangeSpec } from "../market/binanceFapi";
import type { LocalDatabase, OrderRecord, RiskAndEngineConfig } from "../storage/sqlite";
import {
  BinanceTradeClient,
  EmergencyClosedOrderError,
  type AccountVerifyResult,
  type BinanceTradeCredentials,
} from "./binanceTradeClient";
import {
  buildCoreMetaFeatures,
  computeMetaBetScale,
  META_FEATURE_COUNT,
  OnlineMetaLabeler,
  type MetaLabeledSample,
} from "./metaLabeler";

export interface ExecutionSnapshot {
  mode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
  walletBalanceUsdt: number;
  lockedMarginUsdt: number;
  availableBalanceUsdt: number;
  effectiveRiskCapitalUsdt: number;
  capitalBelowCapWarning: string | null;
  unrealizedPnlUsd: number;
  unrealizedPnlVnd: number;
  usdtVndRate: number;
  dailyRealizedPnlUsd: number;
  dailyRealizedPnlVnd: number;
  dailyDrawdownPct: number;
  killSwitchActive: boolean;
  activeCount: number;
  pendingCount: number;
  maxOpenPositions: number;
  trendOpenCount: number;
  scalpOpenCount: number;
  scalpMaxOpenPositions: number;
  scalpEnabled: boolean;
  winRatePct: number;
  totalClosedTrades: number;
  metaLabelingEnabled: boolean;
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

export interface PlaceOrderInput {
  symbol: string;
  sector?: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  tp1Price?: number;
  leverage: number;
  orderType: "MARKET" | "LIMIT";
  customQty?: number;
  isManualTerminal?: boolean;
  isSuper?: boolean;
  strategyType?: "TREND" | "SCALP";
  metaScale?: number;
  metaProb?: number;
  metaFeatures?: number[];
  oiScale?: number;
  oiRegime?: OiFlowRegime | null;
  rOi1h?: number | null;
  reason?: string;
}

export interface OiRegimeAdjustment {
  oiScale: number;
  isStealth: boolean;
  isOiBreakScalp: boolean;
  regimeLabel: string | null;
}

export function formatOiRegimeLabel(regime: OiFlowRegime | null | undefined): string | null {
  if (!regime || regime === "FLAT") return null;
  if (regime === "GOM_LONG") return "Gom Long";
  if (regime === "GOM_SHORT") return "Gom Short";
  if (regime === "SHORT_COVER") return "Đóng Short";
  return "Xả Long";
}

/**
 * Bộ điều chỉnh vị thế theo OI Regime-Adaptive (07_ALL_COMBO_STEALTH+ALW_BRK):
 * - Mặc định 1.0x nếu OI chưa sẵn sàng (không chặn lệnh).
 * - LONG_LIQ -> 0.55x; GOM_LONG/GOM_SHORT thuận chiều -> 1.25x; Stealth (R-Vol < 1.5, R-OI >= 1.8, OI +0.5%) -> *1.10x (trần 1.30x).
 * - Nhánh OI-Break cho SCALP: oiReady && P(1H) >= 82 && R-OI >= 2.0 && ΔOI >= 2.0% && Taker Imbalance thuận >= 0.04.
 */
export function computeOiRegimeExecutionAdjustments(item: Pick<
  ForecastRankingItem,
  "direction" | "oiReady" | "oiRegime" | "rOi1h" | "oiChange1hPct" | "rVol1h" | "takerBuyPct1h" | "tf1h"
>): OiRegimeAdjustment {
  const regimeLabel = formatOiRegimeLabel(item.oiRegime);
  if (!item.oiReady || item.direction === "NEUTRAL") {
    return { oiScale: 1.0, isStealth: false, isOiBreakScalp: false, regimeLabel };
  }

  let oiScale = 1.0;
  if (item.oiRegime === "LONG_LIQ") {
    oiScale = 0.55;
  } else if (
    (item.direction === "LONG" && item.oiRegime === "GOM_LONG") ||
    (item.direction === "SHORT" && item.oiRegime === "GOM_SHORT")
  ) {
    oiScale = 1.25;
  }

  const isStealth =
    (item.oiRegime === "GOM_LONG" || item.oiRegime === "GOM_SHORT") &&
    item.rVol1h !== null &&
    item.rVol1h !== undefined &&
    item.rVol1h < 1.5 &&
    (item.rOi1h ?? 0) >= 1.8 &&
    (item.oiChange1hPct ?? 0) > 0.5;

  if (isStealth) {
    oiScale = Math.min(1.3, Math.round(oiScale * 1.1 * 100) / 100);
  }

  const takerImb1h =
    item.takerBuyPct1h !== null && item.takerBuyPct1h !== undefined ? (item.takerBuyPct1h - 50) / 50 : 0;
  const p1h = item.tf1h?.probability ?? 0;
  const isOiBreakScalp =
    p1h >= 82 &&
    (item.rOi1h ?? 0) >= 2.0 &&
    (item.oiChange1hPct ?? 0) >= 2.0 &&
    (item.direction === "LONG" ? takerImb1h >= 0.04 : takerImb1h <= -0.04);

  return {
    oiScale,
    isStealth,
    isOiBreakScalp,
    regimeLabel,
  };
}

/**
 * Động cơ Thực thi Lệnh & Lá chắn Rủi ro:
 * - Chế độ kép: PAPER / LIVE và Bán tự động (1-Click) / Tự động hoàn toàn (Full-Auto)
 * - Quản trị vốn: 2% rủi ro/lệnh, tối đa 5 vị thế mở, Kill-Switch lỗ ngày
 * - Quản trị vị thế động: Tự hủy lệnh chờ nếu dự phóng đổi; thoát chủ động nếu đảo chiều 3 chu kỳ liên tiếp
 */
export class ExecutionEngine {
  private readonly db: LocalDatabase;
  private readonly tradeClient: BinanceTradeClient;
  private credentials: BinanceTradeCredentials | null = null;
  private liveBalanceCache = 0;
  private liveWalletBalanceCache: number | null = null;
  private leverageBracketsCache: Record<string, number> = {};
  private lotLimitsCache: Record<string, { maxQty: number; marketMaxQty: number }> = {};
  private lotLimitsLoadedTestnet: boolean | null = null;
  private lastAccountVerify: AccountVerifyResult | null = null;
  private usdtVndRate = 25_500;
  private symbolSpecs = new Map<string, SymbolExchangeSpec>();
  private readonly livePnlCache = new Map<string, number>();
  private readonly placingSymbols = new Set<string>();
  private lastRegimeLogAt = 0;
  private readonly lastAutoSkipLogAt = new Map<string, number>();
  private latestMetaBySymbol: Record<string, { prob: number; scale: number; trained: boolean; samples: number }> = {};
  private latestMetaStatus: {
    trained: boolean;
    sampleCount: number;
    minSamples: number;
    rollingCap: number;
    featureWeights: Array<{ key: string; label: string; weight: number }>;
    updatedAt: number;
  } | null = null;

  constructor(db: LocalDatabase, tradeBreaker: CircuitBreaker, customTradeClient?: BinanceTradeClient) {
    this.db = db;
    this.tradeClient = customTradeClient ?? new BinanceTradeClient(tradeBreaker);
  }

  setUsdtVndRate(rate: number): void {
    if (Number.isFinite(rate) && rate > 20_000) {
      this.usdtVndRate = Math.round(rate);
    }
  }

  setCredentials(creds: BinanceTradeCredentials | null): void {
    this.credentials = creds;
    if (!creds) {
      this.leverageBracketsCache = {};
      this.lotLimitsCache = {};
      this.lotLimitsLoadedTestnet = null;
      this.lastAccountVerify = null;
    }
  }

  getLeverageBrackets(): Record<string, number> {
    return this.leverageBracketsCache;
  }

  getLastAccountVerify(): AccountVerifyResult | null {
    return this.lastAccountVerify;
  }

  async verifyCredentials(credsOverride?: BinanceTradeCredentials | null): Promise<AccountVerifyResult> {
    const target = credsOverride ?? this.credentials;
    if (!target) {
      return {
        ok: false,
        testnet: false,
        walletBalance: 0,
        availableBalance: 0,
        isHedgeMode: false,
        bracketsCount: 0,
        leverageMap: {},
        checkedAt: Date.now(),
        error: "Chưa nạp API Key vào Két sắt.",
      };
    }
    const res = await this.tradeClient.verifyAccountConnection(target);
    this.lastAccountVerify = res;
    if (res.ok) {
      this.liveBalanceCache = res.availableBalance;
      this.liveWalletBalanceCache = res.walletBalance;
      if (Object.keys(res.leverageMap).length > 0) {
        this.leverageBracketsCache = res.leverageMap;
      }
      await this.ensureLotLimitsLoaded(target);
      this.db.appendLog(
        "INFO",
        "execution",
        `[Binance] Xác thực API Key thành công (${res.testnet ? "Testnet" : "Live"}): Tổng ví $${res.walletBalance} | Khả dụng $${res.availableBalance} | ${res.bracketsCount} cặp đòn bẩy.`
      );
    } else {
      this.db.appendLog("WARN", "execution", `[Binance] Xác thực API Key thất bại: ${res.error ?? "Không rõ"}`);
    }
    return res;
  }

  setSymbolSpecs(specs: Map<string, SymbolExchangeSpec>): void {
    this.symbolSpecs = specs;
  }

  private async ensureLotLimitsLoaded(creds: BinanceTradeCredentials, force = false): Promise<void> {
    if (!force && this.lotLimitsLoadedTestnet === creds.testnet && Object.keys(this.lotLimitsCache).length > 0) {
      return;
    }
    if (typeof this.tradeClient.fetchExchangeLotLimits !== "function") return;
    try {
      const limits = await this.tradeClient.fetchExchangeLotLimits(creds);
      if (Object.keys(limits).length > 0) {
        this.lotLimitsCache = limits;
        this.lotLimitsLoadedTestnet = creds.testnet;
      }
    } catch {
      // Giữ cache cũ nếu mạng tạm nghẽn
    }
  }

  private getEffectiveMaxQty(symbol: string, orderType: "MARKET" | "LIMIT"): number {
    const spec = this.symbolSpecs.get(symbol);
    const liveLimit = this.lotLimitsCache[symbol];
    const lotMax = liveLimit?.maxQty || spec?.maxQty || 0;
    const mktMax = liveLimit?.marketMaxQty || spec?.marketMaxQty || 0;
    if (orderType === "MARKET") {
      if (lotMax > 0 && mktMax > 0) return Math.min(lotMax, mktMax);
      return mktMax > 0 ? mktMax : lotMax;
    }
    return lotMax;
  }

  async refreshLiveBalanceIfNeeded(config: RiskAndEngineConfig): Promise<void> {
    if (config.executionMode === "LIVE" && this.credentials) {
      await this.ensureLotLimitsLoaded(this.credentials);
      try {
        if (typeof this.tradeClient.fetchUsdtBalanceDetails === "function") {
          const details = await this.tradeClient.fetchUsdtBalanceDetails(this.credentials);
          this.liveBalanceCache = details.availableBalance;
          this.liveWalletBalanceCache = details.walletBalance;
        } else {
          this.liveBalanceCache = await this.tradeClient.fetchUsdtAvailableBalance(this.credentials);
        }
      } catch (err) {
        this.db.appendLog(
          "WARN",
          "execution",
          `Không lấy được số dư Binance LIVE: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  /**
   * Đối soát 2 chiều tuyệt đối với sàn Binance Futures (LIVE):
   * 1. Đồng bộ lệnh PENDING -> ACTIVE nếu sàn đã khớp Limit, hoặc CANCELLED nếu bị hủy ngoài sàn.
   * 2. Đồng bộ unRealizedProfit, entryPrice, liqPrice thực tế từ sàn cho lệnh ACTIVE.
   * 3. Nếu vị thế trên sàn đã đóng (chạm SL/TP hoặc đóng tay trên điện thoại), hủy lệnh chờ thừa, lấy Net Income thực tế và đóng trong SQLite.
   * 4. Tự động nhập (Adopt) vị thế mở ngoài App vào để quản lý và tính đúng trần số lệnh.
   */
  async reconcileLiveState(config: RiskAndEngineConfig): Promise<ExecutionSnapshot | null> {
    if (config.executionMode !== "LIVE" || !this.credentials) return null;
    const creds = this.credentials;

    try {
      const [positions, openOrdersOnExchange, balInfo] = await Promise.all([
        this.tradeClient.fetchOpenPositionsRisk(creds),
        this.tradeClient.fetchOpenOrders(creds),
        typeof this.tradeClient.fetchUsdtBalanceDetails === "function"
          ? this.tradeClient.fetchUsdtBalanceDetails(creds)
          : this.tradeClient
              .fetchUsdtAvailableBalance(creds)
              .then((a) => ({ walletBalance: -1, availableBalance: a })),
      ]);
      this.liveBalanceCache = balInfo.availableBalance;
      if (balInfo.walletBalance >= 0) {
        this.liveWalletBalanceCache = balInfo.walletBalance;
      }

      const posMap = new Map(positions.map((p) => [p.symbol, p]));
      const exOrderByClient = new Set(openOrdersOnExchange.map((o) => o.clientOrderId));
      const exOrderSymbols = new Set(openOrdersOnExchange.map((o) => o.symbol));
      const exSlSymbols = new Set(
        openOrdersOnExchange
          .filter((o) => o.type === "STOP_MARKET" || o.type === "STOP")
          .map((o) => o.symbol)
      );
      const exSlPriceBySymbol = new Map<string, number>();
      const exTpPriceBySymbol = new Map<string, number>();
      for (const o of openOrdersOnExchange) {
        const sp = Number(o.stopPrice ?? 0);
        if (sp <= 0) continue;
        if ((o.type === "STOP_MARKET" || o.type === "STOP") && !exSlPriceBySymbol.has(o.symbol)) {
          exSlPriceBySymbol.set(o.symbol, sp);
        } else if (
          (o.type === "TAKE_PROFIT_MARKET" || o.type === "TAKE_PROFIT") &&
          !exTpPriceBySymbol.has(o.symbol)
        ) {
          exTpPriceBySymbol.set(o.symbol, sp);
        }
      }

      const dbOpenOrders = this.db
        .getOrders(100)
        .filter((o) => o.mode === "LIVE" && (o.status === "ACTIVE" || o.status === "PENDING"));
      const now = Date.now();

      // Tự động dọn bản ghi ACTIVE trùng symbol ở chế độ LIVE (do One-Way Mode sàn chỉ có 1 vị thế/mã)
      const seenActiveSymbols = new Map<string, OrderRecord>();
      for (const ord of dbOpenOrders) {
        if (ord.status !== "ACTIVE") continue;
        const prev = seenActiveSymbols.get(ord.symbol);
        if (!prev) {
          seenActiveSymbols.set(ord.symbol, ord);
          continue;
        }
        const keepCurrent = prev.clientOrderId.startsWith("TDNA_EX_") && !ord.clientOrderId.startsWith("TDNA_EX_");
        const dup = keepCurrent ? prev : ord;
        if (keepCurrent) seenActiveSymbols.set(ord.symbol, ord);
        dup.status = "CANCELLED";
        dup.pnl = 0;
        dup.updatedAt = now;
        dup.metaJson = JSON.stringify({
          ...safeParseJson(dup.metaJson),
          closeReason: "DUPLICATE_RECONCILE_CLEANUP",
        });
        this.db.upsertOrder(dup);
        this.livePnlCache.delete(dup.clientOrderId);
        this.db.appendLog("INFO", "reconcile", `[LIVE] Đã tự động dọn bản ghi trùng lặp ${dup.symbol} (${dup.clientOrderId}).`);
      }

      const activeCleanOrders = dbOpenOrders.filter((o) => o.status === "ACTIVE" || o.status === "PENDING");
      const dbSymbols = new Set(activeCleanOrders.map((o) => o.symbol));

      for (const ord of activeCleanOrders) {
        const exPos = posMap.get(ord.symbol);

        if (ord.status === "PENDING") {
          if (exPos && Math.abs(exPos.positionAmt) > 0) {
            ord.status = "ACTIVE";
            ord.entryPrice = exPos.entryPrice > 0 ? exPos.entryPrice : ord.entryPrice;
            ord.qty = Math.abs(exPos.positionAmt);
            if (ord.slPrice <= 0 && exSlPriceBySymbol.has(ord.symbol)) {
            ord.slPrice = exSlPriceBySymbol.get(ord.symbol)!;
          }
          if (ord.tpPrice <= 0 && exTpPriceBySymbol.has(ord.symbol)) {
            ord.tpPrice = exTpPriceBySymbol.get(ord.symbol)!;
          }
          ord.updatedAt = now;
            const pnl = Math.round(exPos.unRealizedProfit * 100) / 100;
            this.livePnlCache.set(ord.clientOrderId, pnl);
            ord.pnl = pnl;
            this.db.upsertOrder(ord);
            this.db.appendLog("INFO", "reconcile", `[LIVE] Sàn đã khớp lệnh Limit ${ord.symbol} @ ${ord.entryPrice}.`);
            if ((ord.slPrice > 0 || ord.tpPrice > 0) && typeof this.tradeClient.placeSlTpProtection === "function") {
              try {
                await this.tradeClient.placeSlTpProtection(creds, {
                  symbol: ord.symbol,
                  side: ord.side,
                  slPrice: exSlSymbols.has(ord.symbol) ? 0 : ord.slPrice,
                  tpPrice: ord.tpPrice,
                });
                this.db.appendLog("INFO", "reconcile", `[LIVE] Đã gắn SL/TP bảo vệ cho lệnh Limit vừa khớp ${ord.symbol}.`);
              } catch (slErr) {
                this.db.appendLog(
                  "WARN",
                  "reconcile",
                  `[LIVE] Không thể gắn SL/TP tự động cho ${ord.symbol}: ${slErr instanceof Error ? slErr.message : String(slErr)}`
                );
              }
            }
          } else if (!exOrderByClient.has(ord.clientOrderId) && !exOrderSymbols.has(ord.symbol)) {
            ord.status = "CANCELLED";
            if (ord.slPrice <= 0 && exSlPriceBySymbol.has(ord.symbol)) {
            ord.slPrice = exSlPriceBySymbol.get(ord.symbol)!;
          }
          if (ord.tpPrice <= 0 && exTpPriceBySymbol.has(ord.symbol)) {
            ord.tpPrice = exTpPriceBySymbol.get(ord.symbol)!;
          }
          ord.updatedAt = now;
            ord.metaJson = JSON.stringify({
              ...safeParseJson(ord.metaJson),
              closeReason: "CANCELLED_ON_EXCHANGE",
            });
            this.db.upsertOrder(ord);
            this.db.appendLog("INFO", "reconcile", `[LIVE] Lệnh chờ ${ord.symbol} đã bị hủy trên sàn.`);
          }
          continue;
        }

        // Trạng thái ACTIVE trong SQLite
        if (exPos && Math.abs(exPos.positionAmt) > 0) {
          const pnl = Math.round(exPos.unRealizedProfit * 100) / 100;
          this.livePnlCache.set(ord.clientOrderId, pnl);
          ord.pnl = pnl;
          if (exPos.entryPrice > 0) ord.entryPrice = exPos.entryPrice;
          ord.qty = Math.abs(exPos.positionAmt);
          if (exPos.liquidationPrice > 0) {
            ord.metaJson = JSON.stringify({
              ...safeParseJson(ord.metaJson),
              liqPrice: exPos.liquidationPrice,
            });
          }
          if (ord.slPrice <= 0 && exSlPriceBySymbol.has(ord.symbol)) {
            ord.slPrice = exSlPriceBySymbol.get(ord.symbol)!;
          }
          if (ord.tpPrice <= 0 && exTpPriceBySymbol.has(ord.symbol)) {
            ord.tpPrice = exTpPriceBySymbol.get(ord.symbol)!;
          }
          ord.updatedAt = now;
          this.db.upsertOrder(ord);
          if (ord.slPrice > 0 && !exSlSymbols.has(ord.symbol) && typeof this.tradeClient.placeSlTpProtection === "function") {
            try {
              await this.tradeClient.placeSlTpProtection(creds, {
                symbol: ord.symbol,
                side: ord.side,
                slPrice: ord.slPrice,
                tpPrice: 0,
              });
              this.db.appendLog("INFO", "reconcile", `[LIVE] Đã gắn bù STOP_MARKET bảo vệ cho vị thế ${ord.symbol}.`);
            } catch {
              // Sẽ thử lại ở chu kỳ đối soát kế tiếp nếu sàn tạm từ chối
            }
          }
        } else {
          // Vị thế đã đóng trên sàn (chạm SL/TP hoặc đóng tay trên điện thoại)
          try {
            await this.tradeClient.cancelAllOpenOrders(creds, ord.symbol);
          } catch {
            // Bỏ qua nếu không còn lệnh mở
          }
          const realized = await this.tradeClient.fetchRecentNetIncome(creds, ord.symbol, ord.createdAt - 5000);
          ord.status = "CLOSED";
          ord.pnl = realized !== null ? realized : ord.pnl;
          if (ord.slPrice <= 0 && exSlPriceBySymbol.has(ord.symbol)) {
            ord.slPrice = exSlPriceBySymbol.get(ord.symbol)!;
          }
          if (ord.tpPrice <= 0 && exTpPriceBySymbol.has(ord.symbol)) {
            ord.tpPrice = exTpPriceBySymbol.get(ord.symbol)!;
          }
          ord.updatedAt = now;
          ord.metaJson = JSON.stringify({
            ...safeParseJson(ord.metaJson),
            closeReason: "EXCHANGE_SL_TP_OR_MANUAL",
          });
          this.db.upsertOrder(ord);
          this.livePnlCache.delete(ord.clientOrderId);
          this.db.appendLog(
            ord.pnl >= 0 ? "INFO" : "WARN",
            "reconcile",
            `[LIVE] Đồng bộ vị thế ${ord.symbol} đã đóng trên sàn | Net PnL: ${ord.pnl >= 0 ? "+" : ""}$${ord.pnl}`
          );
        }
      }

      // Nhập các vị thế mở trực tiếp trên Binance chưa có trong SQLite (kèm SL/TP nếu đã đặt trên sàn)
      for (const pos of positions) {
        if (dbSymbols.has(pos.symbol) || this.placingSymbols.has(pos.symbol)) continue;
        const side: "LONG" | "SHORT" = pos.positionAmt > 0 ? "LONG" : "SHORT";
        const pnl = Math.round(pos.unRealizedProfit * 100) / 100;
        const adoptedId = `TDNA_EX_${pos.symbol}_${now}`;
        const adoptedSl = exSlPriceBySymbol.get(pos.symbol) ?? 0;
        const adoptedTp = exTpPriceBySymbol.get(pos.symbol) ?? 0;
        const adopted: OrderRecord = {
          clientOrderId: adoptedId,
          exchangeOrderId: null,
          symbol: pos.symbol,
          side,
          mode: "LIVE",
          status: "ACTIVE",
          entryPrice: pos.entryPrice,
          slPrice: adoptedSl,
          tpPrice: adoptedTp,
          qty: Math.abs(pos.positionAmt),
          leverage: pos.leverage,
          riskPct: config.riskPct,
          pnl,
          createdAt: now,
          updatedAt: now,
          metaJson: JSON.stringify({
            reason: "Nhập tự động từ vị thế đang mở trên Binance",
            liqPrice: pos.liquidationPrice,
          }),
        };
        this.livePnlCache.set(adoptedId, pnl);
        this.db.upsertOrder(adopted);
        dbSymbols.add(pos.symbol);
        this.db.appendLog(
          "INFO",
          "reconcile",
          `[LIVE] Đã đồng bộ vị thế có sẵn trên sàn: ${side} ${pos.symbol} (SL=${adoptedSl}, TP=${adoptedTp}).`
        );
      }

      // Nhập các lệnh LIMIT đang chờ khớp mở trực tiếp trên Binance chưa có trong SQLite
      for (const exOrd of openOrdersOnExchange) {
        if (exOrd.type !== "LIMIT") continue;
        if (!exOrd.symbol || dbSymbols.has(exOrd.symbol) || posMap.has(exOrd.symbol)) continue;
        const limPrice = Number(exOrd.price ?? 0);
        const limQty = Number(exOrd.origQty ?? 0);
        if (limPrice <= 0 || limQty <= 0) continue;
        const limSide: "LONG" | "SHORT" = exOrd.side === "BUY" ? "LONG" : "SHORT";
        const adoptedLimId = exOrd.clientOrderId || `TDNA_EX_LIM_${exOrd.symbol}_${now}`;
        const adoptedLimit: OrderRecord = {
          clientOrderId: adoptedLimId,
          exchangeOrderId: exOrd.orderId || null,
          symbol: exOrd.symbol,
          side: limSide,
          mode: "LIVE",
          status: "PENDING",
          entryPrice: limPrice,
          slPrice: exSlPriceBySymbol.get(exOrd.symbol) ?? 0,
          tpPrice: exTpPriceBySymbol.get(exOrd.symbol) ?? 0,
          qty: limQty,
          leverage: 10,
          riskPct: config.riskPct,
          pnl: 0,
          createdAt: now,
          updatedAt: now,
          metaJson: JSON.stringify({
            orderType: "LIMIT",
            reason: "Nhập tự động từ lệnh LIMIT chờ trên Binance",
          }),
        };
        this.db.upsertOrder(adoptedLimit);
        dbSymbols.add(exOrd.symbol);
        this.db.appendLog(
          "INFO",
          "reconcile",
          `[LIVE] Đã đồng bộ lệnh LIMIT chờ ngoài sàn: ${limSide} ${exOrd.symbol} @ ${limPrice}.`
        );
      }

      return this.getSnapshot(config);
    } catch (err) {
      this.db.appendLog(
        "WARN",
        "reconcile",
        `Lỗi đối soát Binance LIVE: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  private getStartOfDayMs(): number {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  private getAvailableBalance(config: RiskAndEngineConfig): number {
    return config.executionMode === "LIVE" ? this.liveBalanceCache : this.db.getPaperBalance();
  }

  getSnapshot(config: RiskAndEngineConfig): ExecutionSnapshot {
    const allOrders = this.db.getOrders(150);
    const modeOrders = allOrders.filter((o) => o.mode === config.executionMode);
    const openOrders = modeOrders
      .filter((o) => o.status === "ACTIVE" || o.status === "PENDING")
      .map((o) => {
        const cachedPnl = this.livePnlCache.get(o.clientOrderId);
        return cachedPnl !== undefined && o.status === "ACTIVE" ? { ...o, pnl: cachedPnl } : o;
      })
      // Cố định thứ tự theo thời gian mở lệnh (mở trước đứng trên, mở sau đứng dưới)
      .sort((a, b) => a.createdAt - b.createdAt);
    const closedOrders = modeOrders.filter((o) => o.status === "CLOSED" || o.status === "CANCELLED");

    const rawBalance = this.getAvailableBalance(config);
    const lockedMarginUsdt = Math.round(
      openOrders.reduce((sum, o) => sum + (o.qty * o.entryPrice) / Math.max(1, o.leverage), 0) * 100
    ) / 100;
    const walletBalanceUsdt =
      config.executionMode === "PAPER"
        ? rawBalance
        : this.liveWalletBalanceCache !== null && this.liveWalletBalanceCache > 0
        ? this.liveWalletBalanceCache
        : rawBalance + lockedMarginUsdt;
    const availableBalanceUsdt =
      config.executionMode === "PAPER" ? Math.max(0, rawBalance - lockedMarginUsdt) : rawBalance;
    const capCapital = config.maxRiskCapitalUsdt && config.maxRiskCapitalUsdt > 0 ? config.maxRiskCapitalUsdt : walletBalanceUsdt;
    const effectiveRiskCapitalUsdt = Math.round(Math.min(walletBalanceUsdt, capCapital) * 100) / 100;
    const capitalBelowCapWarning =
      config.maxRiskCapitalUsdt &&
      config.maxRiskCapitalUsdt > 0 &&
      walletBalanceUsdt < config.maxRiskCapitalUsdt
        ? `Cảnh báo: Tổng ví thực ($${walletBalanceUsdt.toLocaleString("en-US")}) đang thấp hơn mốc khóa trần ($${config.maxRiskCapitalUsdt.toLocaleString("en-US")}). Hệ thống đã tự hạ Risk theo số dư thực.`
        : null;

    const unrealizedPnlUsd = Math.round(
      openOrders
        .filter((o) => o.status === "ACTIVE")
        .reduce((sum, o) => sum + o.pnl, 0) * 100
    ) / 100;
    const unrealizedPnlVnd = Math.round(unrealizedPnlUsd * this.usdtVndRate);
    const dailyPnl = this.db.getDailyRealizedPnl(this.getStartOfDayMs(), config.executionMode);
    const dailyRealizedPnlVnd = Math.round(dailyPnl * this.usdtVndRate);
    const baseCapital = Math.max(100, walletBalanceUsdt - Math.min(0, dailyPnl));
    const dailyDrawdownPct = dailyPnl < 0 ? Math.round((Math.abs(dailyPnl) / baseCapital) * 10000) / 100 : 0;
    const killSwitchActive = dailyDrawdownPct >= config.dailyMaxDrawdownPct;

    const settled = closedOrders.filter((o) => o.status === "CLOSED");
    const wins = settled.filter((o) => o.pnl > 0).length;
    const winRatePct = settled.length > 0 ? Math.round((wins / settled.length) * 1000) / 10 : 0;

    const scalpOpenCount = openOrders.filter((o) => safeParseJson(o.metaJson).strategyType === "SCALP").length;
    const trendOpenCount = openOrders.length - scalpOpenCount;
    const scalpMaxOpenPositions = Math.max(0, Math.min(10, Math.round(config.scalpMaxOpenPositions ?? 6)));

    const metaEnabled = config.metaLabelingEnabled !== false;
    if (metaEnabled && !this.latestMetaStatus) {
      this.syncMetaFromDb();
    }

    return {
      mode: config.executionMode,
      autoTradeEnabled: config.autoTradeEnabled,
      walletBalanceUsdt: Math.round(walletBalanceUsdt * 100) / 100,
      lockedMarginUsdt,
      availableBalanceUsdt: Math.round(availableBalanceUsdt * 100) / 100,
      effectiveRiskCapitalUsdt,
      capitalBelowCapWarning,
      unrealizedPnlUsd,
      unrealizedPnlVnd,
      usdtVndRate: this.usdtVndRate,
      dailyRealizedPnlUsd: Math.round(dailyPnl * 100) / 100,
      dailyRealizedPnlVnd,
      dailyDrawdownPct,
      killSwitchActive,
      activeCount: openOrders.filter((o) => o.status === "ACTIVE").length,
      pendingCount: openOrders.filter((o) => o.status === "PENDING").length,
      maxOpenPositions: config.maxOpenPositions,
      trendOpenCount,
      scalpOpenCount,
      scalpMaxOpenPositions,
      scalpEnabled: config.scalpEnabled !== false,
      winRatePct,
      totalClosedTrades: settled.length,
      metaLabelingEnabled: metaEnabled,
      metaAdvisoryBySymbol: metaEnabled ? this.latestMetaBySymbol : {},
      metaLearningStatus: metaEnabled ? (this.latestMetaStatus ?? undefined) : undefined,
      openOrders,
      closedOrders: closedOrders.slice(0, 50),
    };
  }

  private syncMetaFromDb(): { labeler: OnlineMetaLabeler; sampleCount: number; trained: boolean } {
    const labeler = new OnlineMetaLabeler();
    const closedPool = this.db.getOrders(150).filter((o) => o.status === "CLOSED");
    const samples: MetaLabeledSample[] = [];
    for (const co of closedPool) {
      const meta = safeParseJson(co.metaJson) as { metaFeatures?: unknown; closeReason?: string };
      if (meta.closeReason === "EMERGENCY_CLOSE_SL_TP_FAILED") continue;
      if (
        Array.isArray(meta.metaFeatures) &&
        meta.metaFeatures.length === META_FEATURE_COUNT &&
        meta.metaFeatures.every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        samples.push({ x: meta.metaFeatures as number[], y: co.pnl > 0 ? 1 : 0 });
        if (samples.length >= 100) break;
      }
    }
    const sampleCount = samples.length;
    const trained = sampleCount >= 30 ? labeler.fit(samples.reverse()) : false;
    this.latestMetaStatus = {
      trained,
      sampleCount,
      minSamples: 30,
      rollingCap: 100,
      featureWeights: labeler.getFeatureWeights(),
      updatedAt: Date.now(),
    };
    return { labeler, sampleCount, trained };
  }

  async placeOrder(input: PlaceOrderInput, config: RiskAndEngineConfig): Promise<OrderRecord> {
    if (this.placingSymbols.has(input.symbol)) {
      throw new Error(`Mã ${input.symbol} đang có lệnh chờ xử lý lên sàn, vui lòng đợi.`);
    }
    this.placingSymbols.add(input.symbol);
    try {
      return await this.placeOrderInternal(input, config);
    } finally {
      this.placingSymbols.delete(input.symbol);
    }
  }

  private async placeOrderInternal(input: PlaceOrderInput, config: RiskAndEngineConfig): Promise<OrderRecord> {
    const snap = this.getSnapshot(config);

    // 0. Nếu đang chạy LIVE Testnet và đã tải được danh sách symbol Testnet -> chặn sớm mã không được Testnet hỗ trợ (-1121)
    if (
      config.executionMode === "LIVE" &&
      this.credentials?.testnet &&
      Object.keys(this.lotLimitsCache).length > 0 &&
      !this.lotLimitsCache[input.symbol]
    ) {
      throw new Error(`Mã ${input.symbol} không được hỗ trợ trên Binance Futures Testnet (Demo).`);
    }

    // 1. Lá chắn Kill-Switch lỗ ngày
    if (snap.killSwitchActive) {
      throw new Error(
        `Kill-Switch đã kích hoạt (Lỗ ngày ${snap.dailyDrawdownPct}% >= ${config.dailyMaxDrawdownPct}%). Cấm mở lệnh mới!`
      );
    }

    const strategyType: "TREND" | "SCALP" = input.strategyType === "SCALP" ? "SCALP" : "TREND";

    // 2. Lá chắn số vị thế tối đa (Tách quota độc lập giữa nhánh Trend và nhánh Scalp 1H·5M)
    if (strategyType === "SCALP") {
      if (snap.scalpMaxOpenPositions <= 0) {
        throw new Error("Nhánh Scalp 1H·5M đang giới hạn 0 lệnh.");
      }
      if (snap.scalpOpenCount >= snap.scalpMaxOpenPositions) {
        throw new Error(`Đã đạt giới hạn ${snap.scalpMaxOpenPositions} lệnh nhánh Scalp 1H·5M.`);
      }
    } else if (snap.trendOpenCount >= config.maxOpenPositions) {
      throw new Error(`Đã đạt giới hạn ${config.maxOpenPositions} lệnh mở/chờ đồng thời (Nhánh Trend).`);
    }

    // 3. Chống trùng mã
    if (snap.openOrders.some((o) => o.symbol === input.symbol)) {
      throw new Error(`Mã ${input.symbol} hiện đã có vị thế hoặc lệnh chờ đang hoạt động.`);
    }

    // 4. Tính khối lượng theo % Rủi ro trên Tổng ví & kiểm tra ký quỹ khả dụng còn lại
    const availBalance = snap.availableBalanceUsdt;
    if (availBalance <= 10) {
      throw new Error("Số dư USDT khả dụng (sau ký quỹ) quá thấp để mở thêm vị thế.");
    }

    // Tự động giảm nửa rủi ro (2% -> 1%) nếu chuỗi thua liên tiếp >= 3 lệnh gần nhất
    let lossStreak = 0;
    for (const co of snap.closedOrders) {
      if (co.status !== "CLOSED") continue;
      if (co.pnl <= 0) lossStreak++;
      else break;
    }
    const configuredRiskPct =
      strategyType === "SCALP"
        ? Math.max(0.5, Math.min(5, config.scalpRiskPct ?? 2.0))
        : input.isSuper
        ? Math.min(5, config.riskPct * 1.5)
        : config.riskPct;
    const metaScale =
      typeof input.metaScale === "number" && Number.isFinite(input.metaScale) && input.metaScale > 0
        ? Math.max(0.5, Math.min(1.5, input.metaScale))
        : 1.0;
    const oiScale =
      typeof input.oiScale === "number" && Number.isFinite(input.oiScale) && input.oiScale > 0
        ? Math.max(0.5, Math.min(1.35, input.oiScale))
        : 1.0;
    const baseAfterStreak = lossStreak >= 3 ? configuredRiskPct * 0.5 : configuredRiskPct;
    const effectiveRiskPct =
      Math.round(Math.min(configuredRiskPct * 1.5, baseAfterStreak * metaScale * oiScale) * 100) / 100;
    const riskUsd = snap.effectiveRiskCapitalUsdt * (effectiveRiskPct / 100);
    if (input.entryPrice <= 0) {
      throw new Error("Giá vào lệnh không hợp lệ.");
    }
    const slDist = input.slPrice > 0 ? Math.abs(input.entryPrice - input.slPrice) : 0;
    const usingCustomQty = typeof input.customQty === "number" && input.customQty > 0;
    if (!usingCustomQty && slDist <= 0) {
      throw new Error("Entry và Stop Loss không hợp lệ khi tính khối lượng theo Risk %.");
    }

    const maxLevAllowed = input.isManualTerminal ? 150 : 20;
    let lev = Math.max(1, Math.min(maxLevAllowed, Math.round(input.leverage)));
    if (input.slPrice > 0 && input.entryPrice > 0) {
      const slPct = (Math.abs(input.entryPrice - input.slPrice) / input.entryPrice) * 100;
      // Đệm 2.0% (MMR thực tế ~1.5% + phí + 0.5% an toàn) để Liq bám sát ngay ngoài SL mà không phình ký quỹ thừa
      const safeMaxLevBySl = Math.max(1, Math.floor(100 / (slPct + 2.0)));
      if (lev > safeMaxLevBySl) {
        this.db.appendLog(
          "INFO",
          "execution",
          `[${input.symbol}] Tự điều chỉnh đòn bẩy ${lev}x -> ${safeMaxLevBySl}x theo SL ${slPct.toFixed(2)}% để Liq nằm sát ngoài SL (tối ưu vốn).`
        );
        lev = safeMaxLevBySl;
      }
    }
    const spec = this.symbolSpecs.get(input.symbol);
    let qty = usingCustomQty ? input.customQty! : riskUsd / slDist;
    // Giới hạn ký quỹ tối đa 95% số dư khả dụng còn lại cho lệnh mới
    const maxNotional = availBalance * 0.95 * lev;
    if (qty * input.entryPrice > maxNotional) {
      qty = maxNotional / input.entryPrice;
    }
    // Kẹp trần maxQty của sàn (LOT_SIZE & MARKET_LOT_SIZE) để tránh lỗi -4005
    const maxAllowedQty = this.getEffectiveMaxQty(input.symbol, input.orderType);
    if (maxAllowedQty > 0 && qty > maxAllowedQty) {
      qty = maxAllowedQty;
    }
    qty = spec ? quantizeByStep(qty, spec.stepSize, spec.minQty) : quantizeQty(qty, input.entryPrice);
    if (qty <= 0) {
      throw new Error("Khối lượng tính toán nhỏ hơn mức tối thiểu (minQty) của sàn.");
    }

    const minNotional = spec?.minNotional ?? 5;
    const orderNotional = qty * input.entryPrice;
    if (orderNotional < minNotional) {
      throw new Error(
        `Giá trị lệnh $${orderNotional.toFixed(2)} nhỏ hơn mức tối thiểu của sàn ($${minNotional}) cho ${input.symbol}.`
      );
    }
    if (!usingCustomQty) {
      const quantizedRiskUsd = qty * slDist;
      if (quantizedRiskUsd > riskUsd * 1.25) {
        throw new Error(
          `Sai số làm tròn stepSize khiến rủi ro thực tế ($${quantizedRiskUsd.toFixed(2)}) vượt 1.25x mức cho phép.`
        );
      }
    }

    const entryPriceNorm = spec ? quantizeByStep(input.entryPrice, spec.tickSize, 0) : input.entryPrice;
    const slPriceNorm =
      input.slPrice > 0 ? (spec ? quantizeByStep(input.slPrice, spec.tickSize, 0) : input.slPrice) : 0;
    const tpPriceNorm =
      input.tpPrice > 0 ? (spec ? quantizeByStep(input.tpPrice, spec.tickSize, 0) : input.tpPrice) : 0;

    // Kiểm tra logic SL/TP hợp lệ (nếu có đặt) so với giá vào lệnh thực tế ngay lúc bấm
    if (input.side === "LONG") {
      if (slPriceNorm > 0 && slPriceNorm >= entryPriceNorm) {
        throw new Error(`Stop Loss (${slPriceNorm}) phải thấp hơn giá vào LONG (${entryPriceNorm}).`);
      }
      if (tpPriceNorm > 0 && tpPriceNorm <= entryPriceNorm) {
        throw new Error(`Take Profit (${tpPriceNorm}) phải cao hơn giá vào LONG (${entryPriceNorm}).`);
      }
    }
    if (input.side === "SHORT") {
      if (slPriceNorm > 0 && slPriceNorm <= entryPriceNorm) {
        throw new Error(`Stop Loss (${slPriceNorm}) phải cao hơn giá vào SHORT (${entryPriceNorm}).`);
      }
      if (tpPriceNorm > 0 && tpPriceNorm >= entryPriceNorm) {
        throw new Error(`Take Profit (${tpPriceNorm}) phải thấp hơn giá vào SHORT (${entryPriceNorm}).`);
      }
    }

    const now = Date.now();
    const clientOrderId = `TDNA_${input.symbol}_${now}`;
    let exchangeOrderId: string | null = null;
    let actualEntryPrice = entryPriceNorm;
    let actualQty = qty;

    if (config.executionMode === "LIVE") {
      if (!this.credentials) {
        throw new Error("Chế độ LIVE yêu cầu nạp API Key trong Két sắt API trước.");
      }
      if (typeof this.tradeClient.fetchIsHedgeMode === "function") {
        const isHedge = await this.tradeClient.fetchIsHedgeMode(this.credentials);
        if (isHedge) {
          throw new Error(
            "Tài khoản Binance Futures đang bật Hedge Mode (Vị thế 2 chiều). Vui lòng chuyển sang One-Way Mode (1 chiều) trên Binance để giao dịch an toàn."
          );
        }
      }
      await this.tradeClient.ensureIsolatedAndLeverage(this.credentials, input.symbol, lev);
      await this.ensureLotLimitsLoaded(this.credentials);
      const recheckMax = this.getEffectiveMaxQty(input.symbol, input.orderType);
      if (recheckMax > 0 && qty > recheckMax) {
        qty = spec ? quantizeByStep(recheckMax, spec.stepSize, spec.minQty) : quantizeQty(recheckMax, input.entryPrice);
      }
      let res: { exchangeOrderId: string; filledPrice: number; filledQty: number };
      try {
        try {
          res = await this.tradeClient.placeOrderWithSlTp(this.credentials, {
            clientOrderId,
            symbol: input.symbol,
            side: input.side,
            orderType: input.orderType,
            qty,
            entryPrice: entryPriceNorm,
            slPrice: slPriceNorm,
            tpPrice: tpPriceNorm,
          });
        } catch (orderErr) {
          const errMsg = orderErr instanceof Error ? orderErr.message : String(orderErr);
          if (errMsg.includes("-4005") || errMsg.toLowerCase().includes("max quantity")) {
            await this.ensureLotLimitsLoaded(this.credentials, true);
            const refreshedMax = this.getEffectiveMaxQty(input.symbol, input.orderType);
            const fallbackRaw = refreshedMax > 0 && refreshedMax < qty ? refreshedMax : qty * 0.5;
            const retryQty = spec
              ? quantizeByStep(fallbackRaw, spec.stepSize, spec.minQty)
              : quantizeQty(fallbackRaw, input.entryPrice);
            if (retryQty > 0 && retryQty < qty && retryQty * entryPriceNorm >= minNotional) {
              this.db.appendLog(
                "INFO",
                "execution",
                `[LIVE] ${input.symbol} chạm trần maxQty (-4005) với qty=${qty}. Tự động hạ khối lượng xuống ${retryQty} và đặt lại ngay.`
              );
              res = await this.tradeClient.placeOrderWithSlTp(this.credentials, {
                clientOrderId: `${clientOrderId}_R1`,
                symbol: input.symbol,
                side: input.side,
                orderType: input.orderType,
                qty: retryQty,
                entryPrice: entryPriceNorm,
                slPrice: slPriceNorm,
                tpPrice: tpPriceNorm,
              });
            } else {
              throw orderErr;
            }
          } else {
            throw orderErr;
          }
        }
      } catch (liveErr) {
        if (liveErr instanceof EmergencyClosedOrderError) {
          let realizedPnl: number | null = null;
          if (typeof this.tradeClient.fetchRecentNetIncome === "function") {
            await new Promise((r) => setTimeout(r, 350));
            realizedPnl = await this.tradeClient.fetchRecentNetIncome(
              this.credentials,
              input.symbol,
              now - 10_000
            );
          }
          const estTwoWayFee = Math.round(liveErr.filledPrice * liveErr.filledQty * 0.001 * 100) / 100;
          const recordedPnl = realizedPnl !== null ? realizedPnl : -estTwoWayFee;
          const closedAt = Date.now();
          this.db.upsertOrder({
            clientOrderId,
            exchangeOrderId: liveErr.exchangeOrderId,
            symbol: input.symbol,
            side: input.side,
            mode: "LIVE",
            status: "CLOSED",
            entryPrice: liveErr.filledPrice,
            slPrice: slPriceNorm,
            tpPrice: tpPriceNorm,
            qty: liveErr.filledQty,
            leverage: lev,
            riskPct: effectiveRiskPct,
            pnl: recordedPnl,
            createdAt: now,
            updatedAt: closedAt,
            metaJson: JSON.stringify({
              orderType: input.orderType,
              isManualTerminal: Boolean(input.isManualTerminal),
              reason: input.reason ?? "Thủ công 1-Click",
              closeReason: "EMERGENCY_CLOSE_SL_TP_FAILED",
              error: liveErr.message,
            }),
          });
          this.db.appendLog(
            "ERROR",
            "execution",
            `[LIVE] Đã ghi nhận Nhật ký lệnh đóng khẩn cấp ${input.symbol} (SL/TP lỗi): Net PnL $${recordedPnl}`
          );
        }
        throw liveErr;
      }
      exchangeOrderId = res.exchangeOrderId;
      actualEntryPrice = res.filledPrice;
      actualQty = res.filledQty;
    }

    const mmr = 0.005; // 0.5% Maintenance Margin Rate chuẩn Binance USDT-M Tier 1
    const liqPriceRaw =
      input.side === "LONG"
        ? actualEntryPrice * (1 - 1 / lev + mmr)
        : actualEntryPrice * (1 + 1 / lev - mmr);
    const liqPrice = spec ? quantizeByStep(liqPriceRaw, spec.tickSize, 0) : liqPriceRaw;
    const entryFeeRate = input.orderType === "MARKET" ? 0.0005 : 0.0002;
    const entryFeeUsd = Math.round(actualEntryPrice * actualQty * entryFeeRate * 1000) / 1000;

    const tp1PriceNorm =
      input.tp1Price && input.tp1Price > 0
        ? spec
          ? quantizeByStep(input.tp1Price, spec.tickSize, 0)
          : input.tp1Price
        : input.side === "LONG"
        ? actualEntryPrice + (tpPriceNorm - actualEntryPrice) * 0.382
        : actualEntryPrice - (actualEntryPrice - tpPriceNorm) * 0.382;

    const order: OrderRecord = {
      clientOrderId,
      exchangeOrderId,
      symbol: input.symbol,
      side: input.side,
      mode: config.executionMode,
      status: input.orderType === "MARKET" ? "ACTIVE" : "PENDING",
      entryPrice: actualEntryPrice,
      slPrice: slPriceNorm,
      tpPrice: tpPriceNorm,
      qty: actualQty,
      leverage: lev,
      riskPct: effectiveRiskPct,
      pnl: 0,
      createdAt: now,
      updatedAt: now,
      metaJson: JSON.stringify({
        orderType: input.orderType,
        sector: input.sector,
        strategyType,
        metaScale,
        metaProb: typeof input.metaProb === "number" ? Math.round(input.metaProb * 1000) / 1000 : undefined,
        metaFeatures: Array.isArray(input.metaFeatures) ? input.metaFeatures : undefined,
        oiScale,
        oiRegime: input.oiRegime ?? undefined,
        rOi1h: typeof input.rOi1h === "number" ? Math.round(input.rOi1h * 100) / 100 : undefined,
        isManualTerminal: Boolean(input.isManualTerminal),
        reason: input.reason ?? "Thủ công 1-Click",
        liqPrice,
        entryFeeUsd,
        entryFeeRate,
        tp1Price: tp1PriceNorm,
        breakevenMoved: false,
      }),
    };

    this.db.upsertOrder(order);
    this.db.appendLog(
      "INFO",
      "execution",
      `[${order.mode}] Mở lệnh ${order.side} ${order.symbol} (${input.orderType}) Qty=${order.qty} @ ${order.entryPrice} | SL=${order.slPrice} | TP=${order.tpPrice} (${lev}x)`
    );
    return order;
  }

  async closeOrCancelOrder(
    clientOrderId: string,
    closePrice: number,
    reason: string,
    config: RiskAndEngineConfig
  ): Promise<void> {
    const order = this.db.getOrders(200).find((o) => o.clientOrderId === clientOrderId);
    if (!order || order.status === "CLOSED" || order.status === "CANCELLED") return;

    const now = Date.now();
    if (order.status === "PENDING") {
      if (order.mode === "LIVE" && this.credentials) {
        try {
          await this.tradeClient.cancelOrder(this.credentials, order.symbol, order.clientOrderId);
        } catch {
          // Tiếp tục dọn allOpenOrders bên dưới
        }
        try {
          await this.tradeClient.cancelAllOpenOrders(this.credentials, order.symbol);
        } catch {
          // Bỏ qua nếu không còn lệnh chờ
        }
      }
      order.status = "CANCELLED";
      order.pnl = 0;
      order.updatedAt = now;
      order.metaJson = JSON.stringify({ ...safeParseJson(order.metaJson), closeReason: reason });
      this.db.upsertOrder(order);
      this.db.appendLog("INFO", "execution", `[${order.mode}] Đã hủy lệnh chờ ${order.symbol}: ${reason}`);
      return;
    }

    // Đóng vị thế ACTIVE
    let exchangeRealized: number | null = null;
    if (order.mode === "LIVE" && this.credentials) {
      await this.tradeClient.closePositionMarket(this.credentials, order.symbol, order.side, order.qty);
      // Hủy sạch toàn bộ lệnh SL/TP chờ còn sót của mã này trên Binance
      try {
        await this.tradeClient.cancelAllOpenOrders(this.credentials, order.symbol);
      } catch {
        // Bỏ qua nếu không còn lệnh chờ
      }
      await new Promise((r) => setTimeout(r, 250));
      if (typeof this.tradeClient.fetchOpenPositionsRisk === "function") {
        const checkPos = await this.tradeClient.fetchOpenPositionsRisk(this.credentials);
        const rem = checkPos.find((p) => p.symbol === order.symbol && Math.abs(p.positionAmt) > 0);
        if (rem) {
          const remSide: "LONG" | "SHORT" = rem.positionAmt > 0 ? "LONG" : "SHORT";
          await this.tradeClient.closePositionMarket(this.credentials, order.symbol, remSide, Math.abs(rem.positionAmt));
          await new Promise((r) => setTimeout(r, 250));
          const verifyAgain = await this.tradeClient.fetchOpenPositionsRisk(this.credentials);
          const stillOpen = verifyAgain.find((p) => p.symbol === order.symbol && Math.abs(p.positionAmt) > 0);
          if (stillOpen) {
            throw new Error(
              `Sàn Binance vẫn còn vị thế ${order.symbol} (${stillOpen.positionAmt}) sau khi gửi lệnh đóng. Giữ nguyên trạng thái ACTIVE để bảo vệ đồng bộ!`
            );
          }
        }
      }
      exchangeRealized = await this.tradeClient.fetchRecentNetIncome(
        this.credentials,
        order.symbol,
        order.createdAt - 5000
      );
    }

    const exitPrice = closePrice > 0 ? closePrice : order.entryPrice;
    const meta = safeParseJson(order.metaJson);
    const entryFeeRate = typeof meta.entryFeeRate === "number" ? meta.entryFeeRate : 0.0005;
    const exitFeeRate = reason === "TAKE_PROFIT" ? 0.0002 : 0.0005;
    const rawPnl =
      order.side === "LONG"
        ? (exitPrice - order.entryPrice) * order.qty
        : (order.entryPrice - exitPrice) * order.qty;
    const totalFee = order.entryPrice * order.qty * entryFeeRate + exitPrice * order.qty * exitFeeRate;
    const netPnl = exchangeRealized !== null ? exchangeRealized : Math.round((rawPnl - totalFee) * 100) / 100;

    order.status = "CLOSED";
    order.pnl = netPnl;
    order.updatedAt = now;
    order.metaJson = JSON.stringify({
      ...safeParseJson(order.metaJson),
      exitPrice,
      closeReason: reason,
    });
    this.db.upsertOrder(order);
    this.livePnlCache.delete(order.clientOrderId);

    if (order.mode === "PAPER") {
      const curBal = this.db.getPaperBalance();
      this.db.setPaperBalance(curBal + netPnl);
    }

    this.db.appendLog(
      netPnl >= 0 ? "INFO" : "WARN",
      "execution",
      `[${order.mode}] Đóng ${order.side} ${order.symbol} @ ${exitPrice} | PnL: ${netPnl >= 0 ? "+" : ""}${netPnl}$ (${reason})`
    );
  }

  async closeAllOrders(
    priceMap: Map<string, number>,
    reason: string,
    config: RiskAndEngineConfig
  ): Promise<ExecutionSnapshot> {
    const openOrders = this.db
      .getOrders(200)
      .filter((o) => o.mode === config.executionMode && (o.status === "ACTIVE" || o.status === "PENDING"));

    let closedCount = 0;
    const failedDetails: string[] = [];

    for (const ord of openOrders) {
      const curPrice = priceMap.get(ord.symbol) ?? ord.entryPrice;
      try {
        await this.closeOrCancelOrder(ord.clientOrderId, curPrice, reason, config);
        closedCount++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failedDetails.push(`${ord.symbol}: ${msg}`);
      }
    }

    if (config.executionMode === "LIVE" && this.credentials) {
      await this.reconcileLiveState(config);
      await this.refreshLiveBalanceIfNeeded(config);
    }

    if (failedDetails.length > 0) {
      const errSummary = `[${config.executionMode}] Đã đóng ${closedCount}/${openOrders.length} lệnh. Chưa đóng được: ${failedDetails.join(" | ")}`;
      this.db.appendLog("ERROR", "execution", errSummary);
      throw new Error(errSummary);
    }

    this.db.appendLog(
      "WARN",
      "execution",
      `[${config.executionMode}] Đã thực thi Đóng tất cả (${closedCount} lệnh): ${reason}`
    );
    return this.getSnapshot(config);
  }

  /**
   * Chạy mỗi chu kỳ 1 phút:
   * 1. Cập nhật PnL & khớp/đóng lệnh PAPER theo giá thị trường
   * 2. Bảo vệ vị thế khi dự phóng thay đổi (Dynamic Re-Forecasting Guard)
   * 3. Tự động vào lệnh (Full-Auto) nếu bật config.autoTradeEnabled
   */
  async processCycle(params: {
    priceMap: Map<string, number>;
    forecast: ForecastSnapshot | null;
    config: RiskAndEngineConfig;
    persistActivePnl?: boolean;
  }): Promise<ExecutionSnapshot> {
    const { priceMap, forecast, config, persistActivePnl = true } = params;
    const openOrders = this.db
      .getOrders(100)
      .filter((o) => o.mode === config.executionMode && (o.status === "ACTIVE" || o.status === "PENDING"));

    const forecastMap = new Map<string, ForecastRankingItem>();
    for (const item of forecast?.items ?? []) {
      forecastMap.set(item.symbol, item);
    }

    // 1. Cập nhật lệnh đang mở / chờ
    for (const order of openOrders) {
      const curPrice = priceMap.get(order.symbol);
      if (!curPrice || curPrice <= 0) continue;
      const fc = forecastMap.get(order.symbol);
      const orderMeta = safeParseJson(order.metaJson);
      const isManualNoAuto = Boolean(orderMeta.isManualTerminal) && !config.autoTradeEnabled;

      if (order.status === "PENDING") {
        // Kiểm tra khớp Limit giả lập ở chế độ PAPER
        const limitHit =
          order.side === "LONG" ? curPrice <= order.entryPrice : curPrice >= order.entryPrice;
        if (order.mode === "PAPER" && limitHit) {
          order.status = "ACTIVE";
          order.updatedAt = Date.now();
          this.db.upsertOrder(order);
          this.db.appendLog("INFO", "execution", `[PAPER] Khớp lệnh Limit ${order.side} ${order.symbol} @ ${order.entryPrice}`);
          continue;
        }

        // Hủy lệnh chờ nếu dự phóng đảo chiều hoặc trôi Entry (không tự hủy lệnh Limit thủ công khi đang tắt Auto)
        if (
          !isManualNoAuto &&
          fc &&
          (fc.direction !== order.side ||
            fc.triggerState === "CHASE_BLOCKED" ||
            (fc.tf1d.bias !== "NEUTRAL" && fc.tf1d.bias !== order.side))
        ) {
          await this.closeOrCancelOrder(
            order.clientOrderId,
            curPrice,
            "Dự phóng thay đổi / Hết điểm tối ưu",
            config
          );
        }
        continue;
      }

      // Vị thế ACTIVE: tính Unrealized PnL khớp 100% công thức Mark Price của Binance Futures
      const unrealizedGross =
        order.side === "LONG"
          ? (curPrice - order.entryPrice) * order.qty
          : (order.entryPrice - curPrice) * order.qty;
      const roundedPnl = Math.round(unrealizedGross * 100) / 100;
      this.livePnlCache.set(order.clientOrderId, roundedPnl);

      if (persistActivePnl) {
        order.pnl = roundedPnl;
        order.updatedAt = Date.now();
        this.db.upsertOrder(order);
      }

      // Chạm SL hoặc TP ở chế độ PAPER (giữ nguyên SL cấu trúc 1H, chỉ quét khi SL/TP > 0)
      if (order.mode === "PAPER") {
        const hitSl =
          order.slPrice > 0 &&
          (order.side === "LONG" ? curPrice <= order.slPrice : curPrice >= order.slPrice);
        const hitTp =
          order.tpPrice > 0 &&
          (order.side === "LONG" ? curPrice >= order.tpPrice : curPrice <= order.tpPrice);
        if (hitSl) {
          await this.closeOrCancelOrder(order.clientOrderId, order.slPrice, "STOP_LOSS", config);
          continue;
        }
        if (hitTp) {
          await this.closeOrCancelOrder(order.clientOrderId, order.tpPrice, "TAKE_PROFIT", config);
          continue;
        }
      }

      // 1B. QUẢN TRỊ LỆNH THEO DỰ PHÓNG ĐA KHUNG (Nếu là lệnh thủ công từ trang Mã đơn và đang tắt Auto thì giữ nguyên theo ý người dùng)
      if (fc && !isManualNoAuto) {
        const slDistOrder = order.slPrice > 0 ? Math.abs(order.entryPrice - order.slPrice) : 0;
        const rMultiple =
          slDistOrder > 0
            ? (order.side === "LONG" ? curPrice - order.entryPrice : order.entryPrice - curPrice) / slDistOrder
            : 0;
        const remainingRoomPct =
          fc.projectedTarget1H > 0 && curPrice > 0
            ? ((order.side === "LONG" ? fc.projectedTarget1H - curPrice : curPrice - fc.projectedTarget1H) /
                curPrice) *
              100
            : 99;
        const is5mNotSupporting = fc.tf5m !== null && fc.tf5m.bias !== order.side;
        const is1hFlatOrExhausted = fc.direction === "NEUTRAL" || (remainingRoomPct < 0.5 && is5mNotSupporting);

        const isOpposite1h = fc.direction !== "NEUTRAL" && fc.direction !== order.side && fc.tf1h.probability >= 58;
        const isOpposite5m = fc.tf5m !== null && fc.tf5m.bias !== "NEUTRAL" && fc.tf5m.bias !== order.side;
        const smartBias = typeof fc.smartBias === "number" ? fc.smartBias : 0;
        const isSmartAgainst =
          (order.side === "LONG" && smartBias <= -0.4) || (order.side === "SHORT" && smartBias >= 0.4);

        // Kịch bản 1: Đảo chiều thực sự hoặc Cá mập xả ngược -> Đóng NGAY bất kể đang lãi ít hay đang lỗ!
        if ((isOpposite1h && isOpposite5m) || (isSmartAgainst && is5mNotSupporting)) {
          const reason =
            roundedPnl > 0
              ? "FORECAST_PROFIT_PROTECT_EXIT (Chốt bảo toàn do dự phóng/Cá mập đảo chiều)"
              : "FORECAST_FLIP_EXIT (Cắt lỗ sớm do dự phóng/Cá mập đảo chiều)";
          await this.closeOrCancelOrder(order.clientOrderId, curPrice, reason, config);
          continue;
        }

        // Kịch bản 1B: Đang âm >= 0.30R KÈM 5M gãy ngược -> Cắt lỗ sớm ngay tránh trượt sâu tới SL -1R
        if (rMultiple <= -0.3 && isOpposite5m) {
          await this.closeOrCancelOrder(
            order.clientOrderId,
            curPrice,
            "FORECAST_EARLY_CUT_EXIT (Cắt lỗ sớm -0.30R do 5M gãy ngược hướng)",
            config
          );
          continue;
        }

        // Kịch bản 2: Dự phóng đi ngang / hết sóng (NEUTRAL) -> Chốt lời bảo toàn khi đạt >= 0.40R
        if (rMultiple >= 0.4 && is1hFlatOrExhausted) {
          await this.closeOrCancelOrder(
            order.clientOrderId,
            curPrice,
            "FORECAST_FLAT_PROFIT_EXIT (Chốt lời >= 0.40R do dự phóng đi ngang/hết sóng)",
            config
          );
          continue;
        }
      }
    }

    // 1.9. Cập nhật gợi ý AI Meta-Labeling cho cả tab Phân tích Mã đơn lẫn Full-Auto (chỉ chạy khi bật)
    const metaEnabled = config.metaLabelingEnabled !== false;
    let metaLabeler = new OnlineMetaLabeler();
    if (metaEnabled && forecast) {
      const synced = this.syncMetaFromDb();
      metaLabeler = synced.labeler;
      const btcSidewayMeta = Boolean(forecast.btcSideway || forecast.marketRegimeBlocked);
      const openCountNow = this.db
        .getOrders(50)
        .filter((o) => o.mode === config.executionMode && (o.status === "ACTIVE" || o.status === "PENDING")).length;
      const nextAdvisory: Record<string, { prob: number; scale: number; trained: boolean; samples: number }> = {};
      for (const item of forecast.items) {
        if (item.direction === "NEUTRAL") continue;
        const f = buildCoreMetaFeatures({ item, btcSideway: btcSidewayMeta, openOrdersCount: openCountNow });
        const prob = metaLabeler.predictProb(f);
        const scale = computeMetaBetScale(prob, 0.5, 1.35);
        nextAdvisory[item.symbol] = {
          prob: Math.round(prob * 1000) / 1000,
          scale,
          trained: synced.trained,
          samples: synced.sampleCount,
        };
      }
      this.latestMetaBySymbol = nextAdvisory;
    } else if (!metaEnabled) {
      this.latestMetaBySymbol = {};
      this.latestMetaStatus = null;
    }

    // 2. Chế độ Tự động hoàn toàn (Full-Auto) — Cách ly tuyệt đối PAPER/LIVE, Chống dồn ngành (Max 1/ngành), Cooldown 6h sau lệnh lỗ & Regime Shield thông minh
    if (config.autoTradeEnabled && forecast) {
      const nowMs = Date.now();
      const btcSideway = Boolean(forecast.btcSideway || forecast.marketRegimeBlocked);
      if (btcSideway && nowMs - this.lastRegimeLogAt >= 15 * 60_000) {
        this.lastRegimeLogAt = nowMs;
        this.db.appendLog(
          "INFO",
          "execution",
          `[${config.executionMode}] Khóa linh hoạt K3: BTC đi ngang — chỉ đánh Siêu Kèo (S-TIER) hoặc Tách đàn |RS| >= 2.5%.`
        );
      }

      const recentAll = this.db.getOrders(100).filter((o) => o.mode === config.executionMode);
      const activeOrders = recentAll.filter((o) => o.status === "ACTIVE" || o.status === "PENDING");
      const maxPerSector = Math.max(1, Math.min(3, Math.round(config.maxOrdersPerSector ?? 1)));
      const trendSectorCounts = new Map<string, number>();
      const scalpSectorCounts = new Map<string, number>();
      const activeSymbols = new Set<string>();
      for (const o of activeOrders) {
        activeSymbols.add(o.symbol);
        const meta = safeParseJson(o.metaJson);
        const sec = String(meta.sector ?? "");
        if (sec.length > 0) {
          if (meta.strategyType === "SCALP") {
            scalpSectorCounts.set(sec, (scalpSectorCounts.get(sec) ?? 0) + 1);
          } else {
            trendSectorCounts.set(sec, (trendSectorCounts.get(sec) ?? 0) + 1);
          }
        }
      }
      const trendActive = activeOrders.filter((o) => safeParseJson(o.metaJson).strategyType !== "SCALP");
      let activeLongs = trendActive.filter((o) => o.side === "LONG").length;
      let activeShorts = trendActive.filter((o) => o.side === "SHORT").length;
      const maxPerDirection = Math.max(2, Math.ceil(config.maxOpenPositions * 0.75));
      const cooldownMs = 6 * 3600_000;

      // PASS 1: Nhánh Trend Cốt lõi (GOLDEN_TRIGGER 1D -> 1H -> 5M)
      for (const item of forecast.items) {
        if (item.triggerState !== "GOLDEN_TRIGGER") continue;
        if (item.tier !== "S-TIER" && item.tier !== "A-TIER") continue;
        if (item.direction === "NEUTRAL") continue;
        if (activeSymbols.has(item.symbol)) continue;
        // Khóa linh hoạt K3: khi BTC đi ngang, chỉ giữ Siêu Kèo hoặc kèo tách đàn mạnh |RS vs BTC| >= 2.5%
        if (btcSideway && !item.isSuper && Math.abs(item.rsVsBtc24h) < 2.5) {
          continue;
        }
        if (
          config.executionMode === "LIVE" &&
          this.credentials?.testnet &&
          Object.keys(this.lotLimitsCache).length > 0 &&
          !this.lotLimitsCache[item.symbol]
        ) {
          continue;
        }

        // Chống dồn 100% lệnh về một hướng
        if (item.direction === "LONG" && activeLongs >= maxPerDirection) continue;
        if (item.direction === "SHORT" && activeShorts >= maxPerDirection) continue;

        // Chống dồn ngành: tối đa theo cấu hình người dùng (1..3 lệnh mỗi ngành)
        if (item.sector && (trendSectorCounts.get(item.sector) ?? 0) >= maxPerSector) {
          continue;
        }

        // Cooldown 6 giờ nếu mã vừa đóng lỗ
        const recentLoss = recentAll.find(
          (o) => o.symbol === item.symbol && o.status === "CLOSED" && o.pnl < 0 && nowMs - o.updatedAt < cooldownMs
        );
        if (recentLoss) {
          continue;
        }

        const livePrice = priceMap.get(item.symbol) ?? item.lastPrice;
        const liveDriftPct =
          item.suggestedEntry > 0
            ? (Math.abs(livePrice - item.suggestedEntry) / item.suggestedEntry) * 100
            : 0;
        if (liveDriftPct > config.maxEntryDriftPct) {
          continue;
        }

        const metaFeatures = buildCoreMetaFeatures({
          item,
          btcSideway,
          openOrdersCount: activeSymbols.size,
        });
        const metaProb = metaEnabled ? metaLabeler.predictProb(metaFeatures) : undefined;
        const metaScale = metaEnabled && metaProb !== undefined ? computeMetaBetScale(metaProb, 0.5, 1.35) : 1.0;
        const oiAdj = computeOiRegimeExecutionAdjustments(item);
        const oiSuffix =
          oiAdj.oiScale !== 1.0
            ? ` · OI ${oiAdj.isStealth ? "Gom Ngầm" : oiAdj.regimeLabel ?? ""} x${oiAdj.oiScale.toFixed(2)}`
            : "";
        const metaSuffix =
          metaEnabled && metaProb !== undefined
            ? ` · AI ${Math.round(metaProb * 100)}% (x${metaScale.toFixed(2)})`
            : "";

        try {
          await this.placeOrder(
            {
              symbol: item.symbol,
              sector: item.sector,
              side: item.direction,
              entryPrice: livePrice,
              slPrice: item.stopLoss,
              tpPrice: item.takeProfit3,
              tp1Price: item.takeProfit1,
              leverage: item.optimalLeverage,
              orderType: "MARKET",
              isSuper: Boolean(item.isSuper),
              strategyType: "TREND",
              metaScale,
              metaProb,
              metaFeatures,
              oiScale: oiAdj.oiScale,
              oiRegime: item.oiRegime ?? null,
              rOi1h: item.rOi1h ?? null,
              reason: `Full-Auto TREND (${item.tier} ${item.score}đ${item.isSuper ? " · Siêu Kèo" : ""}${metaSuffix}${oiSuffix})`,
            },
            config
          );
          activeSymbols.add(item.symbol);
          if (item.sector) {
            trendSectorCounts.set(item.sector, (trendSectorCounts.get(item.sector) ?? 0) + 1);
          }
          if (item.direction === "LONG") activeLongs++;
          else activeShorts++;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isGlobalAccountBlock =
            msg.includes("Kill-Switch") ||
            msg.includes("Đã đạt giới hạn") ||
            msg.includes("quá thấp") ||
            msg.includes("nạp API Key") ||
            msg.includes("Hedge Mode");
          const logKey = isGlobalAccountBlock ? "__GLOBAL__" : item.symbol;
          const prevLogAt = this.lastAutoSkipLogAt.get(logKey) ?? 0;
          if (nowMs - prevLogAt >= 15 * 60_000) {
            if (this.lastAutoSkipLogAt.size > 200) {
              this.lastAutoSkipLogAt.clear();
            }
            this.lastAutoSkipLogAt.set(logKey, nowMs);
            this.db.appendLog(
              "WARN",
              "execution",
              `[${config.executionMode}] Full-Auto bỏ qua ${isGlobalAccountBlock ? "chu kỳ" : item.symbol}: ${msg}`
            );
          }
          if (isGlobalAccountBlock) {
            break;
          }
        }
      }

      // PASS 2: Nhánh Momentum Scalp 1H+5M (Slot riêng, TP 1.8R, 1/ngành)
      const scalpMax = Math.max(0, Math.min(10, Math.round(config.scalpMaxOpenPositions ?? 6)));
      if (config.scalpEnabled !== false && scalpMax > 0) {
        const scalpActive = activeOrders.filter((o) => safeParseJson(o.metaJson).strategyType === "SCALP");
        let scalpOpenCnt = scalpActive.length;
        let scalpLongs = scalpActive.filter((o) => o.side === "LONG").length;
        let scalpShorts = scalpActive.filter((o) => o.side === "SHORT").length;
        const maxScalpPerDir = Math.max(2, Math.ceil(scalpMax * 0.75));

        for (const item of forecast.items) {
          if (scalpOpenCnt >= scalpMax) break;
          if (item.triggerState !== "WATCHING" && item.triggerState !== "WAITING_PULLBACK") continue;
          if (item.tier !== "S-TIER" && item.tier !== "A-TIER") continue;
          if (item.direction === "NEUTRAL") continue;
          if (activeSymbols.has(item.symbol)) continue;
          if (
            config.executionMode === "LIVE" &&
            this.credentials?.testnet &&
            Object.keys(this.lotLimitsCache).length > 0 &&
            !this.lotLimitsCache[item.symbol]
          ) {
            continue;
          }
          if (item.direction === "LONG" && scalpLongs >= maxScalpPerDir) continue;
          if (item.direction === "SHORT" && scalpShorts >= maxScalpPerDir) continue;
          if (item.sector && (scalpSectorCounts.get(item.sector) ?? 0) >= 1) continue;

          const recentLoss = recentAll.find(
            (o) => o.symbol === item.symbol && o.status === "CLOSED" && o.pnl < 0 && nowMs - o.updatedAt < cooldownMs
          );
          if (recentLoss) continue;

          const livePrice = priceMap.get(item.symbol) ?? item.lastPrice;
          const slDist = Math.abs(livePrice - item.stopLoss);
          const tpDist = Math.abs(item.takeProfit3 - livePrice);
          if (slDist <= 0 || tpDist <= 0) continue;
          const effRR = tpDist / slDist;
          const liveDriftPct =
            item.suggestedEntry > 0
              ? (Math.abs(livePrice - item.suggestedEntry) / item.suggestedEntry) * 100
              : 0;
          if (liveDriftPct > config.maxEntryDriftPct || effRR < 1.1) continue;
          if (!item.tf5m || item.tf5m.bias !== item.direction) continue;

          const p1h = item.tf1h?.probability ?? 0;
          const sb = item.smartBias ?? 0;
          const rs = item.rsVsBtc24h ?? 0;
          const oiAdj = computeOiRegimeExecutionAdjustments(item);
          const isStdScalp =
            p1h >= 88 &&
            (item.direction === "LONG" ? sb >= 0.35 && rs >= 2.0 : sb <= -0.35 && rs <= -2.0);
          const isRsBreakScalp =
            p1h >= 85 &&
            (item.direction === "LONG" ? rs >= 3.0 && sb >= 0.25 : rs <= -3.0 && sb <= -0.25);
          if (!isStdScalp && !isRsBreakScalp && !oiAdj.isOiBreakScalp) continue;

          const scalpTp =
            item.direction === "LONG" ? livePrice + slDist * 1.8 : livePrice - slDist * 1.8;
          const tag =
            isRsBreakScalp && !isStdScalp
              ? "RS-Break"
              : oiAdj.isOiBreakScalp && !isStdScalp
              ? "OI-Break"
              : "Chuẩn 1H·5M";
          const metaFeatures = buildCoreMetaFeatures({
            item,
            btcSideway,
            openOrdersCount: activeSymbols.size,
          });
          const metaProb = metaEnabled ? metaLabeler.predictProb(metaFeatures) : undefined;
          const metaScale = metaEnabled && metaProb !== undefined ? computeMetaBetScale(metaProb, 0.5, 1.35) : 1.0;
          const oiSuffix =
            oiAdj.oiScale !== 1.0
              ? ` · OI ${oiAdj.isStealth ? "Gom Ngầm" : oiAdj.regimeLabel ?? ""} x${oiAdj.oiScale.toFixed(2)}`
              : "";
          const metaSuffix =
            metaEnabled && metaProb !== undefined
              ? ` · AI ${Math.round(metaProb * 100)}% (x${metaScale.toFixed(2)})`
              : "";

          try {
            await this.placeOrder(
              {
                symbol: item.symbol,
                sector: item.sector,
                side: item.direction,
                entryPrice: livePrice,
                slPrice: item.stopLoss,
                tpPrice: scalpTp,
                leverage: item.optimalLeverage,
                orderType: "MARKET",
                strategyType: "SCALP",
                metaScale,
                metaProb,
                metaFeatures,
                oiScale: oiAdj.oiScale,
                oiRegime: item.oiRegime ?? null,
                rOi1h: item.rOi1h ?? null,
                reason: `Full-Auto SCALP (${tag} · 1H ${Math.round(p1h)}% · TP 1.8R${metaSuffix}${oiSuffix})`,
              },
              config
            );
            activeSymbols.add(item.symbol);
            scalpOpenCnt++;
            if (item.sector) {
              scalpSectorCounts.set(item.sector, (scalpSectorCounts.get(item.sector) ?? 0) + 1);
            }
            if (item.direction === "LONG") scalpLongs++;
            else scalpShorts++;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isGlobalAccountBlock =
              msg.includes("Kill-Switch") ||
              msg.includes("Đã đạt giới hạn") ||
              msg.includes("quá thấp") ||
              msg.includes("nạp API Key") ||
              msg.includes("Hedge Mode");
            const logKey = isGlobalAccountBlock ? "__GLOBAL_SCALP__" : `SCALP_${item.symbol}`;
            const prevLogAt = this.lastAutoSkipLogAt.get(logKey) ?? 0;
            if (nowMs - prevLogAt >= 15 * 60_000) {
              if (this.lastAutoSkipLogAt.size > 200) {
                this.lastAutoSkipLogAt.clear();
              }
              this.lastAutoSkipLogAt.set(logKey, nowMs);
              this.db.appendLog(
                "WARN",
                "execution",
                `[${config.executionMode}] Full-Auto SCALP bỏ qua ${isGlobalAccountBlock ? "chu kỳ" : item.symbol}: ${msg}`
              );
            }
            if (isGlobalAccountBlock) {
              break;
            }
          }
        }
      }
    }

    return this.getSnapshot(config);
  }
}

export function quantizeByStep(raw: number, step: number, minVal = 0): number {
  if (!Number.isFinite(raw) || raw <= 0 || !Number.isFinite(step) || step <= 0) return 0;
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  const floored = Math.floor((raw + 1e-12) / step) * step;
  const rounded = Number(floored.toFixed(decimals));
  return rounded >= minVal ? rounded : 0;
}

function quantizeQty(raw: number, price: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (price >= 1000) return Math.floor(raw * 1000) / 1000;
  if (price >= 10) return Math.floor(raw * 100) / 100;
  if (price >= 0.5) return Math.floor(raw * 10) / 10;
  return Math.floor(raw);
}

function safeParseJson(str: string): Record<string, unknown> {
  try {
    return JSON.parse(str) as Record<string, unknown>;
  } catch {
    return {};
  }
}
