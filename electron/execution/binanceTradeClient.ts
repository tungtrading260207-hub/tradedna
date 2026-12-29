import crypto from "node:crypto";
import { CircuitBreaker } from "../core/circuitBreaker";

export interface BinanceTradeCredentials {
  apiKey: string;
  apiSecret: string;
  testnet: boolean;
}

export interface ExchangePositionRisk {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  liquidationPrice: number;
  leverage: number;
}

export interface ExchangeOpenOrder {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  type: string;
  side: string;
  price?: number;
  stopPrice?: number;
  origQty?: number;
  isAlgo?: boolean;
}

export interface AccountVerifyResult {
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

export class EmergencyClosedOrderError extends Error {
  readonly exchangeOrderId: string;
  readonly filledPrice: number;
  readonly filledQty: number;

  constructor(message: string, meta: { exchangeOrderId: string; filledPrice: number; filledQty: number }) {
    super(message);
    this.name = "EmergencyClosedOrderError";
    this.exchangeOrderId = meta.exchangeOrderId;
    this.filledPrice = meta.filledPrice;
    this.filledQty = meta.filledQty;
  }
}

export class BinanceTradeClient {
  private readonly orderBreaker: CircuitBreaker;
  private readonly readBreaker: CircuitBreaker;
  private readonly testnetBaseUrlByKey = new Map<string, string>();
  private readonly timeOffsetByHost = new Map<string, { offsetMs: number; syncedAt: number }>();

  constructor(breaker: CircuitBreaker, readBreaker?: CircuitBreaker) {
    this.orderBreaker = breaker;
    this.readBreaker =
      readBreaker ?? new CircuitBreaker({ name: "BINANCE_READ", failureThreshold: 5, cooldownMs: 10_000 });
  }

  private getBaseUrl(creds: BinanceTradeCredentials): string {
    if (!creds.testnet) return "https://fapi.binance.com";
    return this.testnetBaseUrlByKey.get(creds.apiKey) ?? "https://demo-fapi.binance.com";
  }

  private sign(query: string, secret: string): string {
    return crypto.createHmac("sha256", secret).update(query).digest("hex");
  }

  private async syncServerTime(baseUrl: string, force = false): Promise<number> {
    const cached = this.timeOffsetByHost.get(baseUrl);
    const now = Date.now();
    if (!force && cached && now - cached.syncedAt < 10 * 60 * 1000) {
      return cached.offsetMs;
    }
    try {
      const t0 = Date.now();
      const res = await fetch(`${baseUrl}/fapi/v1/time`, {
        method: "GET",
        signal: AbortSignal.timeout(5_000),
      });
      const t1 = Date.now();
      if (res.ok) {
        const data = (await res.json()) as { serverTime?: number };
        if (typeof data.serverTime === "number" && Number.isFinite(data.serverTime)) {
          const offsetMs = data.serverTime - Math.round((t0 + t1) / 2);
          this.timeOffsetByHost.set(baseUrl, { offsetMs, syncedAt: t1 });
          return offsetMs;
        }
      }
    } catch {
      // Giữ offset cũ nếu endpoint /time tạm thời không phản hồi
    }
    return cached?.offsetMs ?? 0;
  }

  private async signedRequest<T>(
    creds: BinanceTradeCredentials,
    method: "GET" | "POST" | "DELETE",
    path: string,
    params: Record<string, string | number | boolean> = {}
  ): Promise<T> {
    const activeBreaker = method === "GET" ? this.readBreaker : this.orderBreaker;
    const baseUrl = this.getBaseUrl(creds);

    return activeBreaker.execute(async () => {
      const executeOnce = async (offsetMs: number): Promise<{ ok: boolean; status: number; text: string }> => {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined && v !== null) qs.append(k, String(v));
        }
        qs.append("recvWindow", "10000");
        qs.append("timestamp", String(Date.now() + offsetMs));

        const queryString = qs.toString();
        const signature = this.sign(queryString, creds.apiSecret);
        const url = `${baseUrl}${path}?${queryString}&signature=${signature}`;

        const res = await fetch(url, {
          method,
          signal: AbortSignal.timeout(10_000),
          headers: {
            "X-MBX-APIKEY": creds.apiKey,
            Accept: "application/json",
          },
        });
        return { ok: res.ok, status: res.status, text: await res.text() };
      };

      const offsetMs = await this.syncServerTime(baseUrl, false);
      let resp = await executeOnce(offsetMs);
      if (!resp.ok && resp.text.includes("-1021")) {
        const resyncedOffset = await this.syncServerTime(baseUrl, true);
        resp = await executeOnce(resyncedOffset);
      }

      if (!resp.ok) {
        throw new Error(`Binance Trade HTTP ${resp.status}: ${resp.text}`);
      }
      return JSON.parse(resp.text) as T;
    });
  }

  async fetchUsdtBalanceDetails(
    creds: BinanceTradeCredentials
  ): Promise<{ walletBalance: number; availableBalance: number }> {
    const balances = await this.signedRequest<
      Array<{ asset: string; balance?: string; availableBalance?: string }>
    >(creds, "GET", "/fapi/v2/balance");
    const usdt = balances.find((b) => b.asset === "USDT");
    return {
      walletBalance: usdt ? Number(usdt.balance ?? usdt.availableBalance ?? 0) : 0,
      availableBalance: usdt ? Number(usdt.availableBalance ?? 0) : 0,
    };
  }

  async fetchUsdtAvailableBalance(creds: BinanceTradeCredentials): Promise<number> {
    const details = await this.fetchUsdtBalanceDetails(creds);
    return details.availableBalance;
  }

  async fetchIsHedgeMode(creds: BinanceTradeCredentials): Promise<boolean> {
    const res = await this.signedRequest<{ dualSidePosition?: boolean }>(
      creds,
      "GET",
      "/fapi/v1/positionSide/dual"
    );
    return Boolean(res.dualSidePosition);
  }

  async fetchLeverageBrackets(creds: BinanceTradeCredentials): Promise<Record<string, number>> {
    const rows = await this.signedRequest<
      Array<{ symbol?: string; brackets?: Array<{ initialLeverage?: number }> }>
    >(creds, "GET", "/fapi/v1/leverageBracket");
    const map: Record<string, number> = {};
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const sym = String(row?.symbol ?? "").toUpperCase();
        const maxLev = Number(row?.brackets?.[0]?.initialLeverage ?? 0);
        if (sym && Number.isFinite(maxLev) && maxLev > 0) {
          map[sym] = maxLev;
        }
      }
    }
    return map;
  }

  async fetchIsMultiAssetMode(creds: BinanceTradeCredentials): Promise<boolean> {
    try {
      const data = await this.signedRequest<{ multiAssetsMargin?: boolean }>(
        creds,
        "GET",
        "/fapi/v1/multiAssetsMargin"
      );
      return Boolean(data?.multiAssetsMargin);
    } catch {
      return false;
    }
  }

  async verifyAccountConnection(creds: BinanceTradeCredentials): Promise<AccountVerifyResult> {
    const checkedAt = Date.now();
    const candidates = creds.testnet
      ? ["https://demo-fapi.binance.com", "https://testnet.binancefuture.com"]
      : ["https://fapi.binance.com"];

    let lastErr: unknown = null;
    for (const baseUrl of candidates) {
      if (creds.testnet) {
        this.testnetBaseUrlByKey.set(creds.apiKey, baseUrl);
      }
      try {
        const [bal, isHedgeMode, isMultiAssetMode, leverageMap] = await Promise.all([
          this.fetchUsdtBalanceDetails(creds),
          this.fetchIsHedgeMode(creds),
          this.fetchIsMultiAssetMode(creds),
          this.fetchLeverageBrackets(creds),
        ]);
        return {
          ok: true,
          testnet: creds.testnet,
          walletBalance: Math.round(bal.walletBalance * 100) / 100,
          availableBalance: Math.round(bal.availableBalance * 100) / 100,
          isHedgeMode,
          isMultiAssetMode,
          bracketsCount: Object.keys(leverageMap).length,
          leverageMap,
          checkedAt,
        };
      } catch (err) {
        lastErr = err;
      }
    }

    const raw = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "Không kết nối được Binance.");
    let friendly = raw;
    if (raw.includes("-2008")) {
      friendly = "Lỗi -2008: API Key không hợp lệ cho máy chủ này (kiểm tra lại Key hoặc tích đúng ô Testnet/Live).";
    } else if (raw.includes("-2015")) {
      friendly = "Lỗi -2015: Sai API Key, sai IP Whitelist hoặc chưa bật quyền đọc Futures trên Binance.";
    } else if (raw.includes("-1022")) {
      friendly = "Lỗi -1022: Sai chữ ký API Secret (vui lòng kiểm tra lại API Secret).";
    } else if (raw.includes("-1021")) {
      friendly = "Lỗi -1021: Đồng hồ Windows bị lệch giờ so với máy chủ Binance (hãy bật Sync Time).";
    }
    return {
      ok: false,
      testnet: creds.testnet,
      walletBalance: 0,
      availableBalance: 0,
      isHedgeMode: false,
      bracketsCount: 0,
      leverageMap: {},
      checkedAt,
      error: friendly,
    };
  }

  async fetchOpenPositionsRisk(creds: BinanceTradeCredentials): Promise<ExchangePositionRisk[]> {
    const rows = await this.signedRequest<Array<Record<string, string>>>(
      creds,
      "GET",
      "/fapi/v2/positionRisk"
    );
    return rows
      .map((r) => ({
        symbol: String(r.symbol ?? ""),
        positionAmt: Number(r.positionAmt ?? 0),
        entryPrice: Number(r.entryPrice ?? 0),
        markPrice: Number(r.markPrice ?? 0),
        unRealizedProfit: Number(r.unRealizedProfit ?? 0),
        liquidationPrice: Number(r.liquidationPrice ?? 0),
        leverage: Number(r.leverage ?? 1),
      }))
      .filter((p) => p.symbol && Math.abs(p.positionAmt) > 0);
  }

  async fetchOpenOrders(creds: BinanceTradeCredentials, symbol?: string): Promise<ExchangeOpenOrder[]> {
    const params: Record<string, string> = {};
    if (symbol) params.symbol = symbol;

    const [stdRows, algoRows] = await Promise.all([
      this.signedRequest<Array<Record<string, unknown>>>(creds, "GET", "/fapi/v1/openOrders", params),
      this.signedRequest<Array<Record<string, unknown>>>(creds, "GET", "/fapi/v1/openAlgoOrders", params).catch(
        () => [] as Array<Record<string, unknown>>
      ),
    ]);

    const stdOrders: ExchangeOpenOrder[] = stdRows.map((r) => ({
      orderId: String(r.orderId ?? ""),
      clientOrderId: String(r.clientOrderId ?? ""),
      symbol: String(r.symbol ?? ""),
      type: String(r.type ?? ""),
      side: String(r.side ?? ""),
      price: Number(r.price ?? 0),
      stopPrice: Number(r.stopPrice ?? 0),
      origQty: Number(r.origQty ?? 0),
      isAlgo: false,
    }));

    const algoOrders: ExchangeOpenOrder[] = (Array.isArray(algoRows) ? algoRows : []).map((r) => ({
      orderId: String(r.algoId ?? r.orderId ?? ""),
      clientOrderId: String(r.clientAlgoId ?? r.clientOrderId ?? ""),
      symbol: String(r.symbol ?? ""),
      type: String(r.orderType ?? r.type ?? ""),
      side: String(r.side ?? ""),
      price: Number(r.price ?? 0),
      stopPrice: Number(r.triggerPrice ?? r.stopPrice ?? 0),
      origQty: Number(r.quantity ?? r.origQty ?? 0),
      isAlgo: true,
    }));

    return [...stdOrders, ...algoOrders];
  }

  async fetchRecentNetIncome(
    creds: BinanceTradeCredentials,
    symbol: string,
    startTimeMs: number
  ): Promise<number | null> {
    try {
      const rows = await this.signedRequest<Array<{ symbol?: string; incomeType?: string; income?: string }>>(
        creds,
        "GET",
        "/fapi/v1/income",
        { symbol, startTime: startTimeMs, limit: 50 }
      );
      let net = 0;
      let found = false;
      for (const r of rows) {
        if (
          r.symbol === symbol &&
          (r.incomeType === "REALIZED_PNL" || r.incomeType === "COMMISSION" || r.incomeType === "FUNDING_FEE")
        ) {
          net += Number(r.income ?? 0);
          found = true;
        }
      }
      return found ? Math.round(net * 100) / 100 : null;
    } catch {
      return null;
    }
  }

  async ensureIsolatedAndLeverage(
    creds: BinanceTradeCredentials,
    symbol: string,
    leverage: number
  ): Promise<void> {
    try {
      await this.signedRequest(creds, "POST", "/fapi/v1/marginType", {
        symbol,
        marginType: "ISOLATED",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("-4048")) {
        throw new Error(
          `Mã ${symbol} hiện đang có vị thế hoặc lệnh chờ ở chế độ Cross trên sàn Binance nên không thể chuyển sang ISOLATED (Lỗi -4048). Vui lòng đóng vị thế/lệnh cũ đó trên sàn trước.`
        );
      }
      if (!msg.includes("-4046")) {
        throw err;
      }
    }

    try {
      await this.signedRequest(creds, "POST", "/fapi/v1/leverage", {
        symbol,
        leverage,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("-4028")) {
        throw new Error(
          `Sàn Binance không hỗ trợ đòn bẩy ${leverage}x cho ${symbol} (Lỗi -4028). Vui lòng hạ đòn bẩy xuống mức hợp lệ của mã này.`
        );
      }
      throw err;
    }
  }

  private async placeConditionalOrder(
    creds: BinanceTradeCredentials,
    params: { symbol: string; side: "BUY" | "SELL"; type: "STOP_MARKET" | "TAKE_PROFIT_MARKET"; triggerPrice: number }
  ): Promise<void> {
    try {
      await this.signedRequest(creds, "POST", "/fapi/v1/algoOrder", {
        symbol: params.symbol,
        side: params.side,
        algoType: "CONDITIONAL",
        type: params.type,
        triggerPrice: params.triggerPrice,
        closePosition: "true",
        workingType: "MARK_PRICE",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("HTTP 404") || msg.includes("Unknown path")) {
        await this.signedRequest(creds, "POST", "/fapi/v1/order", {
          symbol: params.symbol,
          side: params.side,
          type: params.type,
          stopPrice: params.triggerPrice,
          closePosition: "true",
          workingType: "MARK_PRICE",
        });
        return;
      }
      throw err;
    }
  }

  async placeSlTpProtection(
    creds: BinanceTradeCredentials,
    params: { symbol: string; side: "LONG" | "SHORT"; slPrice: number; tpPrice: number }
  ): Promise<void> {
    const closeSide = params.side === "LONG" ? "SELL" : "BUY";
    if (params.slPrice > 0) {
      await this.placeConditionalOrder(creds, {
        symbol: params.symbol,
        side: closeSide,
        type: "STOP_MARKET",
        triggerPrice: params.slPrice,
      });
    }
    if (params.tpPrice > 0) {
      await this.placeConditionalOrder(creds, {
        symbol: params.symbol,
        side: closeSide,
        type: "TAKE_PROFIT_MARKET",
        triggerPrice: params.tpPrice,
      });
    }
  }

  async placeOrderWithSlTp(
    creds: BinanceTradeCredentials,
    params: {
      clientOrderId: string;
      symbol: string;
      side: "LONG" | "SHORT";
      orderType: "MARKET" | "LIMIT";
      qty: number;
      entryPrice: number;
      slPrice: number;
      tpPrice: number;
    }
  ): Promise<{ exchangeOrderId: string; filledPrice: number; filledQty: number }> {
    const entrySide = params.side === "LONG" ? "BUY" : "SELL";
    const closeSide = params.side === "LONG" ? "SELL" : "BUY";

    const entryPayload: Record<string, string | number | boolean> = {
      symbol: params.symbol,
      side: entrySide,
      type: params.orderType,
      quantity: params.qty,
      newClientOrderId: params.clientOrderId,
    };
    if (params.orderType === "LIMIT") {
      entryPayload.price = params.entryPrice;
      entryPayload.timeInForce = "GTC";
    }

    const res = await this.signedRequest<{ orderId: number; avgPrice?: string; executedQty?: string }>(
      creds,
      "POST",
      "/fapi/v1/order",
      entryPayload
    );

    let filledPrice = Number(res.avgPrice ?? 0);
    let filledQty = Number(res.executedQty ?? 0);

    if (params.orderType === "MARKET" && (filledPrice <= 0 || filledQty <= 0)) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const check = await this.signedRequest<{ avgPrice?: string; executedQty?: string }>(
          creds,
          "GET",
          "/fapi/v1/order",
          { symbol: params.symbol, orderId: res.orderId }
        );
        if (Number(check.avgPrice ?? 0) > 0) filledPrice = Number(check.avgPrice);
        if (Number(check.executedQty ?? 0) > 0) filledQty = Number(check.executedQty);
      } catch {
        // Giữ nguyên giá dự kiến nếu truy vấn kiểm tra bị trễ
      }
    }

    const actualQty = filledQty > 0 ? filledQty : params.qty;

    // LÁ CHẮN SINH TỬ CHO TIỀN THẬT:
    // - Với MARKET: gắn ngay SL & TP cứng; nếu thất bại -> đóng thoát vị thế ngay, không để chạy trần!
    // - Với LIMIT (chưa khớp): không đặt trước closePosition SL/TP để tránh lỗi hoặc lệnh mồ côi;
    //   reconcileLiveState sẽ tự động gắn SL/TP bảo vệ ngay khoảnh khắc LIMIT khớp thành vị thế!
    if (params.orderType === "MARKET") {
      try {
        await this.placeSlTpProtection(creds, {
          symbol: params.symbol,
          side: params.side,
          slPrice: params.slPrice,
          tpPrice: params.tpPrice,
        });
      } catch (slTpErr) {
        try {
          await this.closePositionMarket(creds, params.symbol, params.side, actualQty);
          await this.cancelAllOpenOrders(creds, params.symbol);
        } catch {
          // Ghi nhận lỗi khẩn cấp
        }
        throw new EmergencyClosedOrderError(
          `Đặt SL/TP trên Binance thất bại nên đã tự động hủy/đóng bảo vệ vị thế: ${
            slTpErr instanceof Error ? slTpErr.message : String(slTpErr)
          }`,
          {
            exchangeOrderId: String(res.orderId),
            filledPrice: filledPrice > 0 ? filledPrice : params.entryPrice,
            filledQty: actualQty,
          }
        );
      }
    }

    return {
      exchangeOrderId: String(res.orderId),
      filledPrice: filledPrice > 0 ? filledPrice : params.entryPrice,
      filledQty: actualQty,
    };
  }

  async closePositionMarket(
    creds: BinanceTradeCredentials,
    symbol: string,
    side: "LONG" | "SHORT",
    qty: number
  ): Promise<void> {
    const closeSide = side === "LONG" ? "SELL" : "BUY";
    await this.signedRequest(creds, "POST", "/fapi/v1/order", {
      symbol,
      side: closeSide,
      type: "MARKET",
      quantity: qty,
      reduceOnly: "true",
    });
  }

  async cancelOrder(creds: BinanceTradeCredentials, symbol: string, clientOrderId: string): Promise<void> {
    await this.signedRequest(creds, "DELETE", "/fapi/v1/order", {
      symbol,
      origClientOrderId: clientOrderId,
    });
  }

  async cancelAllOpenOrders(creds: BinanceTradeCredentials, symbol: string): Promise<void> {
    await Promise.all([
      this.signedRequest(creds, "DELETE", "/fapi/v1/allOpenOrders", { symbol }),
      this.signedRequest(creds, "DELETE", "/fapi/v1/algoOpenOrders", { symbol }).catch(() => undefined),
    ]);
  }

  /**
   * Dời Stop Loss trên sàn Binance (chỉ hủy lệnh STOP_MARKET cũ và đặt STOP_MARKET mới ở mức hòa vốn).
   */
  async replaceStopLossOrder(
    creds: BinanceTradeCredentials,
    params: { symbol: string; side: "LONG" | "SHORT"; newSlPrice: number }
  ): Promise<void> {
    const closeSide = params.side === "LONG" ? "SELL" : "BUY";
    const openOrders = await this.fetchOpenOrders(creds, params.symbol);
    for (const o of openOrders) {
      if (o.type === "STOP_MARKET" && o.orderId) {
        if (o.isAlgo) {
          await this.signedRequest(creds, "DELETE", "/fapi/v1/algoOrder", {
            symbol: params.symbol,
            algoId: o.orderId,
          });
        } else {
          await this.signedRequest(creds, "DELETE", "/fapi/v1/order", {
            symbol: params.symbol,
            orderId: o.orderId,
          });
        }
      }
    }

    await this.placeConditionalOrder(creds, {
      symbol: params.symbol,
      side: closeSide,
      type: "STOP_MARKET",
      triggerPrice: params.newSlPrice,
    });
  }

  /**
   * Lấy giới hạn maxQty (LOT_SIZE & MARKET_LOT_SIZE) theo đúng môi trường (Testnet hoặc Mainnet).
   */
  async fetchExchangeLotLimits(
    creds: BinanceTradeCredentials
  ): Promise<Record<string, { maxQty: number; marketMaxQty: number }>> {
    const res = await fetch(`${this.getBaseUrl(creds)}/fapi/v1/exchangeInfo`, {
      signal: AbortSignal.timeout(8_000),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`exchangeInfo HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      symbols?: Array<{
        symbol: string;
        status: string;
        filters?: Array<{ filterType: string; maxQty?: string }>;
      }>;
    };
    const out: Record<string, { maxQty: number; marketMaxQty: number }> = {};
    for (const s of data.symbols ?? []) {
      if (s.status !== "TRADING") continue;
      const lot = s.filters?.find((f) => f.filterType === "LOT_SIZE");
      const mkt = s.filters?.find((f) => f.filterType === "MARKET_LOT_SIZE");
      const maxQty = Number(lot?.maxQty ?? 0);
      const marketMaxQty = Number(mkt?.maxQty ?? 0);
      if ((Number.isFinite(maxQty) && maxQty > 0) || (Number.isFinite(marketMaxQty) && marketMaxQty > 0)) {
        out[s.symbol] = {
          maxQty: Number.isFinite(maxQty) && maxQty > 0 ? maxQty : 0,
          marketMaxQty: Number.isFinite(marketMaxQty) && marketMaxQty > 0 ? marketMaxQty : 0,
        };
      }
    }
    return out;
  }
}
