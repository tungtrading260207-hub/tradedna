import React, { useEffect, useMemo, useState } from "react";
import type { SingleAssetAnalysisBundle, SingleAssetInterval } from "../../electron/forecast/singleAssetAnalyzer";

interface ActivePositionPreview {
  side: "LONG" | "SHORT";
  status: "PENDING" | "ACTIVE" | "CLOSED" | "CANCELLED";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  qty: number;
  leverage: number;
  pnl: number;
}

interface SingleAssetTerminalProps {
  bundle: SingleAssetAnalysisBundle | null;
  tradableSymbols: string[];
  livePrice?: number;
  availableBalanceUsdt: number;
  effectiveRiskCapitalUsdt: number;
  riskPct: number;
  executionMode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
  metaLabelingEnabled?: boolean;
  metaAdvisory?: { prob: number; scale: number; trained: boolean; samples: number };
  oiStats?: {
    openInterestUsd: number | null;
    rOi1h?: number | null;
    oiChange1hPct?: number | null;
    oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
    oiReady?: boolean;
  } | null;
  leverageMap?: Record<string, number>;
  activePositions?: ActivePositionPreview[];
  loading: boolean;
  onChangeFocus: (symbol: string, interval: SingleAssetInterval) => void;
  onPlaceManualOrder: (payload: {
    symbol: string;
    side: "LONG" | "SHORT";
    orderType: "MARKET" | "LIMIT";
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    leverage: number;
    customQty?: number;
    isManualTerminal: true;
    reason: string;
  }) => Promise<void>;
}

function formatPrice(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1000) return v.toFixed(1);
  if (v >= 10) return v.toFixed(2);
  if (v >= 0.1) return v.toFixed(4);
  return v.toPrecision(4);
}

function formatCompact(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const abs = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K`;
  return v.toFixed(1);
}

function getMaxLeverageForSymbol(symbol: string, leverageMap?: Record<string, number>): { max: number; fromExchange: boolean } {
  const s = symbol.toUpperCase();
  const exchangeMax = leverageMap?.[s];
  if (typeof exchangeMax === "number" && Number.isFinite(exchangeMax) && exchangeMax >= 1) {
    return { max: Math.round(exchangeMax), fromExchange: true };
  }
  if (s === "BTCUSDT") return { max: 150, fromExchange: false };
  if (s === "ETHUSDT") return { max: 125, fromExchange: false };
  if (
    s === "SOLUSDT" ||
    s === "BNBUSDT" ||
    s === "XRPUSDT" ||
    s === "DOGEUSDT" ||
    s === "ADAUSDT" ||
    s === "AVAXUSDT" ||
    s === "LINKUSDT" ||
    s === "SUIUSDT"
  ) {
    return { max: 75, fromExchange: false };
  }
  return { max: 50, fromExchange: false };
}

function toneTextClass(tone: "BULLISH" | "BEARISH" | "NEUTRAL" | "CAUTION"): string {
  if (tone === "BULLISH") return "text-emerald-400";
  if (tone === "BEARISH") return "text-rose-400";
  if (tone === "CAUTION") return "text-amber-400";
  return "text-sky-400";
}

function formatTs(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} ${String(
    d.getDate()
  ).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export const SingleAssetTerminal: React.FC<SingleAssetTerminalProps> = ({
  bundle,
  tradableSymbols,
  livePrice,
  availableBalanceUsdt,
  effectiveRiskCapitalUsdt,
  riskPct,
  executionMode,
  autoTradeEnabled,
  metaLabelingEnabled = true,
  metaAdvisory,
  oiStats,
  leverageMap,
  activePositions = [],
  loading,
  onChangeFocus,
  onPlaceManualOrder,
}) => {
  const [symbolInput, setSymbolInput] = useState(bundle?.symbol ?? "BTCUSDT");
  const [interval, setInterval] = useState<SingleAssetInterval>(bundle?.interval ?? "1h");

  // Trạng thái khung đặt lệnh chuẩn Binance
  const [orderType, setOrderType] = useState<"MARKET" | "LIMIT">("MARKET");
  const [leverage, setLeverage] = useState<number>(10);
  const [limitPriceInput, setLimitPriceInput] = useState<string>("");
  const [qtyInput, setQtyInput] = useState<string>("");
  const [useSl, setUseSl] = useState<boolean>(true);
  const [useTp, setUseTp] = useState<boolean>(true);
  const [slInput, setSlInput] = useState<string>("");
  const [tpInput, setTpInput] = useState<string>("");
  const [formHint, setFormHint] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Crosshair đồng bộ theo openTime xuyên suốt cả 4 biểu đồ
  const [syncedHover, setSyncedHover] = useState<{
    source: 1 | 2 | 3 | 4;
    openTime: number;
    y: number;
  } | null>(null);

  const findBarIndexByTime = (bars: Array<{ openTime: number }>, targetTime: number): number => {
    if (bars.length === 0) return -1;
    if (targetTime < bars[0].openTime || targetTime > bars[bars.length - 1].openTime) return -1;
    for (let i = 0; i < bars.length; i++) {
      if (bars[i].openTime === targetTime) return i;
    }
    return -1;
  };

  const levMeta = useMemo(
    () => getMaxLeverageForSymbol(bundle?.symbol ?? symbolInput, leverageMap),
    [bundle?.symbol, symbolInput, leverageMap]
  );
  const maxLeverage = levMeta.max;

  useEffect(() => {
    setLeverage((prev) => Math.min(prev, maxLeverage));
  }, [maxLeverage]);

  useEffect(() => {
    if (bundle?.symbol) {
      setSymbolInput(bundle.symbol);
      setInterval(bundle.interval);
    }
  }, [bundle?.symbol, bundle?.interval]);

  const currentPrice = livePrice && livePrice > 0 ? livePrice : bundle?.marketInfo.lastPrice ?? 0;
  const effectiveEntry =
    orderType === "MARKET" ? currentPrice : Number(limitPriceInput) > 0 ? Number(limitPriceInput) : currentPrice;
  const slVal = useSl && Number(slInput) > 0 ? Number(slInput) : 0;
  const tpVal = useTp && Number(tpInput) > 0 ? Number(tpInput) : 0;
  const qtyVal = Number(qtyInput) > 0 ? Number(qtyInput) : 0;

  const preTrade = useMemo(() => {
    const notional = qtyVal * effectiveEntry;
    const margin = leverage > 0 ? notional / leverage : notional;
    const estFee = notional * (orderType === "MARKET" ? 0.0005 : 0.0002);
    const minNotional = bundle?.marketInfo.minNotional ?? 5;
    const slLossUsd = slVal > 0 && qtyVal > 0 ? Math.abs(effectiveEntry - slVal) * qtyVal : 0;
    const tpProfitUsd = tpVal > 0 && qtyVal > 0 ? Math.abs(tpVal - effectiveEntry) * qtyVal : 0;
    const rr = slLossUsd > 0 && tpProfitUsd > 0 ? tpProfitUsd / slLossUsd : 0;
    const liqLong =
      effectiveEntry > 0 && leverage > 0 ? effectiveEntry * (1 - 1 / leverage + 0.005) : 0;
    const liqShort =
      effectiveEntry > 0 && leverage > 0 ? effectiveEntry * (1 + 1 / leverage - 0.005) : 0;

    // Xác định hướng suy diễn từ SL/TP nếu người dùng đã nhập
    const inferredSide: "LONG" | "SHORT" | null =
      slVal > 0
        ? slVal < effectiveEntry
          ? "LONG"
          : "SHORT"
        : tpVal > 0
        ? tpVal > effectiveEntry
          ? "LONG"
          : "SHORT"
        : null;

    // Kiểm tra hợp lệ logic SL/TP cho từng chiều riêng biệt
    const longInvalid =
      (slVal > 0 && slVal >= effectiveEntry) || (tpVal > 0 && tpVal <= effectiveEntry);
    const shortInvalid =
      (slVal > 0 && slVal <= effectiveEntry) || (tpVal > 0 && tpVal >= effectiveEntry);

    const liqInsideSlLong = slVal > 0 && !longInvalid && liqLong >= slVal;
    const liqInsideSlShort = slVal > 0 && !shortInvalid && liqShort <= slVal;

    // Cảnh báo LIMIT khớp ngay thành MARKET (Immediate Taker Fill)
    const limitCrossLong =
      orderType === "LIMIT" && currentPrice > 0 && effectiveEntry > currentPrice * 1.0005;
    const limitCrossShort =
      orderType === "LIMIT" && currentPrice > 0 && effectiveEntry < currentPrice * 0.9995;

    return {
      notional,
      margin,
      estFee,
      minNotional,
      slLossUsd,
      tpProfitUsd,
      rr,
      liqLong,
      liqShort,
      inferredSide,
      longInvalid,
      shortInvalid,
      liqInsideSlLong,
      liqInsideSlShort,
      limitCrossLong,
      limitCrossShort,
      belowMin: qtyVal > 0 && notional < minNotional,
      overMargin: margin > availableBalanceUsdt,
    };
  }, [qtyVal, effectiveEntry, currentPrice, leverage, orderType, bundle?.marketInfo.minNotional, slVal, tpVal, availableBalanceUsdt]);

  const handleApplyAiSuggestion = () => {
    if (!bundle) return;
    const plan = bundle.chiefVerdict.suggestedPlan;
    const driftPct = currentPrice > 0 ? Math.abs(plan.entryPrice - currentPrice) / currentPrice : 0;
    const nextOrderType = driftPct > 0.001 ? "LIMIT" : "MARKET";
    setOrderType(nextOrderType);
    setLimitPriceInput(String(plan.entryPrice));
    setUseSl(true);
    setUseTp(true);
    setSlInput(String(plan.stopLoss));
    setTpInput(String(plan.takeProfit3));
    setLeverage(plan.safeLeverage);
    const targetEntry = nextOrderType === "MARKET" && currentPrice > 0 ? currentPrice : plan.entryPrice;
    const slDist = Math.abs(targetEntry - plan.stopLoss);
    if (slDist > 0) {
      const riskUsd = effectiveRiskCapitalUsdt * (riskPct / 100);
      const q = riskUsd / slDist;
      const step = bundle.marketInfo.stepSize || 0.001;
      const dec = Math.max(0, Math.round(-Math.log10(step)));
      const floored = Math.floor(q / step) * step;
      setQtyInput(floored.toFixed(dec));
    }
    setFormHint(`Đã điền kịch bản ${plan.side} (${nextOrderType}) theo AI Tổng hợp.`);
  };

  const handleCalcByRisk = () => {
    if (effectiveEntry <= 0) return;
    if (slVal <= 0) {
      setFormHint("Vui lòng bật và nhập giá SL (Cắt lỗ) trước khi tính khối lượng theo Risk.");
      return;
    }
    const slDist = Math.abs(effectiveEntry - slVal);
    if (slDist <= 0) {
      setFormHint("Giá SL phải khác giá Entry để tính khoảng cách cắt lỗ.");
      return;
    }
    const riskUsd = effectiveRiskCapitalUsdt * (riskPct / 100);
    const q = riskUsd / slDist;
    const step = bundle?.marketInfo.stepSize || 0.001;
    const dec = Math.max(0, Math.round(-Math.log10(step)));
    setQtyInput((Math.floor(q / step) * step).toFixed(dec));
    setFormHint(null);
  };

  const handlePercentQty = (pct: number) => {
    if (effectiveEntry <= 0) return;
    const targetMargin = availableBalanceUsdt * 0.95 * (pct / 100);
    const q = (targetMargin * leverage) / effectiveEntry;
    const step = bundle?.marketInfo.stepSize || 0.001;
    const dec = Math.max(0, Math.round(-Math.log10(step)));
    setQtyInput((Math.floor(q / step) * step).toFixed(dec));
    setFormHint(null);
  };

  const submitManual = async (side: "LONG" | "SHORT") => {
    if (!bundle || qtyVal <= 0 || submitting) return;
    if (side === "LONG" && preTrade.longInvalid) {
      setFormHint("Lệnh LONG yêu cầu SL < Entry và TP > Entry.");
      return;
    }
    if (side === "SHORT" && preTrade.shortInvalid) {
      setFormHint("Lệnh SHORT yêu cầu SL > Entry và TP < Entry.");
      return;
    }
    if ((side === "LONG" && preTrade.liqInsideSlLong) || (side === "SHORT" && preTrade.liqInsideSlShort)) {
      setFormHint("Đòn bẩy quá cao khiến giá thanh lý (Liq) nằm trong vùng SL! Hãy giảm đòn bẩy.");
      return;
    }
    if (executionMode === "LIVE" && (slVal <= 0 || leverage >= 20)) {
      const warnParts: string[] = [];
      if (slVal <= 0) warnParts.push("CHƯA ĐẶT STOP LOSS (SL = 0)");
      if (leverage >= 20) warnParts.push(`Đòn bẩy cao ${leverage}x`);
      const ok = window.confirm(
        `XÁC NHẬN LỆNH TIỀN THẬT (LIVE):\n` +
          `• ${side} ${qtyVal} ${bundle.symbol} (${orderType}) @ ${effectiveEntry}\n` +
          `• Lưu ý rủi ro: ${warnParts.join(" + ")}\n\n` +
          `Bạn chắc chắn muốn đẩy lệnh thật lên sàn Binance Futures?`
      );
      if (!ok) return;
    }
    setFormHint(null);
    setSubmitting(true);
    try {
      await onPlaceManualOrder({
        symbol: bundle.symbol,
        side,
        orderType,
        entryPrice: effectiveEntry,
        slPrice: slVal,
        tpPrice: tpVal,
        leverage,
        customQty: qtyVal,
        isManualTerminal: true,
        reason: `Phòng Phân tích Mã đơn (${orderType})`,
      });
    } finally {
      setSubmitting(false);
    }
  };

  // Helper vẽ SVG chung (đồng bộ chuẩn ForecastChartCard)
  const W = 460;
  const H = 192;
  const padL = 8;
  const padR = 72;
  const padT = 8;
  const padB = 6;
  const plotW = W - padL - padR;

  return (
    <div className="space-y-4">
      {/* Header Tìm kiếm mã & thông số tức thời */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-transparent p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onChangeFocus(symbolInput.trim().toUpperCase(), interval);
            }}
            className="flex items-center gap-1.5"
          >
            <input
              list="tradedna-all-symbols"
              value={symbolInput}
              onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
              placeholder="Gõ mã (VD: BTCUSDT)..."
              className="w-36 rounded-lg border border-border bg-input px-3 py-1.5 font-mono text-xs font-bold text-primary focus:border-primary focus:outline-none"
            />
            <datalist id="tradedna-all-symbols">
              {tradableSymbols.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <button
              type="submit"
              disabled={loading}
              className="rounded-lg bg-gradient-gold px-3 py-1.5 text-xs font-bold text-primary-foreground transition hover:opacity-90 disabled:opacity-60"
            >
              {loading ? "Đang tải..." : "Phân tích"}
            </button>
          </form>

          <div className="flex items-center gap-1 rounded-lg border border-border p-0.5 text-[11px]">
            {(["15m", "1h", "4h", "1d"] as SingleAssetInterval[]).map((tf) => (
              <button
                key={tf}
                onClick={() => {
                  setInterval(tf);
                  onChangeFocus(symbolInput.trim().toUpperCase() || "BTCUSDT", tf);
                }}
                className={`rounded px-2.5 py-1 font-mono font-bold transition ${
                  interval === tf
                    ? "bg-primary/20 text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {tf.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        {bundle && (
          <div className="flex flex-wrap items-center gap-4 font-mono text-xs">
            <div>
              <span className="text-muted-foreground">Giá Live: </span>
              <span className="text-sm font-bold text-primary">{formatPrice(currentPrice)}</span>
            </div>
            <div className={bundle.marketInfo.change24hPct >= 0 ? "text-emerald-400" : "text-rose-400"}>
              {bundle.marketInfo.change24hPct >= 0 ? "+" : ""}
              {bundle.marketInfo.change24hPct.toFixed(2)}%
            </div>
            <div className="text-[11px] text-muted-foreground">
              Vol 24h: <span className="text-foreground">${formatCompact(bundle.marketInfo.quoteVolume24h)}</span>
            </div>
            {(() => {
              const hist = bundle.chart1Chrono.historyBars;
              const lastV = hist[hist.length - 1]?.volume ?? 0;
              const ma26V = bundle.chart1Chrono.volMa26[hist.length - 1] ?? 0;
              const ratio = ma26V > 0 ? lastV / ma26V : 0;
              const ratioCol =
                ratio >= 1.5 ? "text-amber-400" : ratio >= 1.0 ? "text-emerald-400" : "text-muted-foreground";
              return (
                <div className="text-[11px] text-muted-foreground">
                  Vol/MA26:{" "}
                  <span className={`font-bold ${ratioCol}`}>
                    {ratio > 0 ? `${ratio.toFixed(2)}x` : "—"}
                  </span>{" "}
                  <span className="text-[10px]">
                    ({formatCompact(lastV)} / {formatCompact(ma26V)})
                  </span>
                </div>
              );
            })()}
            <div className="text-[11px] text-muted-foreground">
              Funding:{" "}
              <span className="text-foreground">
                {bundle.marketInfo.fundingRatePct !== null
                  ? `${bundle.marketInfo.fundingRatePct.toFixed(4)}%`
                  : "—"}
              </span>
            </div>
            {oiStats && (oiStats.openInterestUsd || oiStats.rOi1h !== null) && (
              <div className="text-[11px] text-muted-foreground bg-transparent">
                OI:{" "}
                <span className="text-foreground">
                  {oiStats.openInterestUsd ? `$${formatCompact(oiStats.openInterestUsd)}` : "—"}
                </span>
                {oiStats.rOi1h !== null && oiStats.rOi1h !== undefined && (
                  <>
                    {" "}
                    · R-OI:{" "}
                    <span
                      className={`font-semibold ${
                        oiStats.rOi1h >= 2.0 ? "text-amber-400" : "text-foreground"
                      }`}
                    >
                      {oiStats.rOi1h.toFixed(2)}x
                    </span>
                    {oiStats.oiRegime && oiStats.oiRegime !== "FLAT" && (
                      <span
                        className={`ml-1 font-semibold ${
                          oiStats.oiRegime === "GOM_LONG"
                            ? "text-emerald-400"
                            : oiStats.oiRegime === "GOM_SHORT"
                            ? "text-rose-400"
                            : oiStats.oiRegime === "SHORT_COVER"
                            ? "text-sky-400"
                            : "text-amber-400"
                        }`}
                      >
                        (
                        {oiStats.oiRegime === "GOM_LONG"
                          ? "Gom Long"
                          : oiStats.oiRegime === "GOM_SHORT"
                          ? "Gom Short"
                          : oiStats.oiRegime === "SHORT_COVER"
                          ? "Đóng Short"
                          : "Xả Long"}
                        )
                      </span>
                    )}
                  </>
                )}
              </div>
            )}
            <div className="text-[11px] text-muted-foreground">
              Min: <span className="text-sky-400">${bundle.marketInfo.minNotional}</span>
            </div>
          </div>
        )}
      </div>

      {!bundle ? (
        <div className="rounded-xl border border-dashed border-border bg-transparent p-10 text-center text-xs text-muted-foreground">
          Đang đồng bộ nến lịch sử cho {symbolInput}...
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {/* CỘT TRÁI (8/12): 4 BIỂU ĐỒ CHUYÊN SÂU + AI TỔNG HỢP CHUNG */}
          <div className="space-y-4 xl:col-span-8">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* BIỂU ĐỒ 1: ChronoFractal 30 Nến + POC + Basis26 + MTF144 + VOL MA26 */}
              {(() => {
                const c = bundle.chart1Chrono;
                const all = [...c.historyBars, ...c.projectedBars];
                let minP = Infinity;
                let maxP = -Infinity;
                for (const b of all) {
                  const lb = "lowBand" in b && typeof b.lowBand === "number" ? b.lowBand : undefined;
                  const hb = "highBand" in b && typeof b.highBand === "number" ? b.highBand : undefined;
                  const lo = lb !== undefined ? Math.min(b.low, lb) : b.low;
                  const hi = hb !== undefined ? Math.max(b.high, hb) : b.high;
                  if (lo < minP) minP = lo;
                  if (hi > maxP) maxP = hi;
                }
                for (const bv of c.basis26) {
                  if (bv > 0 && Number.isFinite(bv)) {
                    if (bv < minP) minP = bv;
                    if (bv > maxP) maxP = bv;
                  }
                }
                const range = maxP - minP || 1;
                minP -= range * 0.06;
                maxP += range * 0.06;
                const totR = maxP - minP;
                const priceH = 122;
                const volTop = padT + priceH + 10;
                const volH = H - volTop - padB;
                const yOf = (p: number) => padT + ((maxP - p) / totR) * priceH;
                const stepX = plotW / Math.max(1, all.length);
                const cw = Math.max(2, Math.min(6, stepX * 0.62));
                let maxVol = 1;
                for (const b of all) if (b.volume > maxVol) maxVol = b.volume;
                for (const mv of c.volMa26) if (mv > maxVol) maxVol = mv;
                const yVol = (v: number) => volTop + volH - (Math.max(0, v) / maxVol) * volH;
                const splitIdx = c.historyBars.length;
                const splitX = padL + splitIdx * stepX;

                // Mây High/Low Band dự phóng
                let bandPoly = "";
                if (c.projectedBars.length > 1) {
                  const up = c.projectedBars.map((b, i) => {
                    const x = padL + (splitIdx + i + 0.5) * stepX;
                    const y = yOf(b.highBand ?? b.high);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  });
                  const lo = [...c.projectedBars].reverse().map((b, ri) => {
                    const i = c.projectedBars.length - 1 - ri;
                    const x = padL + (splitIdx + i + 0.5) * stepX;
                    const y = yOf(b.lowBand ?? b.low);
                    return `${x.toFixed(1)},${y.toFixed(1)}`;
                  });
                  bandPoly = [...up, ...lo].join(" ");
                }

                const basisPath1 = c.basis26
                  .map((v, i) => (!v || !Number.isFinite(v) ? "" : `${i === 0 ? "M" : "L"} ${(padL + (i + 0.5) * stepX).toFixed(1)} ${yOf(v).toFixed(1)}`))
                  .filter(Boolean)
                  .join(" ");

                const volMa26Path = c.volMa26
                  .map((v, i) => (!Number.isFinite(v) ? "" : `${i === 0 ? "M" : "L"} ${(padL + (i + 0.5) * stepX).toFixed(1)} ${yVol(v).toFixed(1)}`))
                  .filter(Boolean)
                  .join(" ");

                const lastHistVol = c.historyBars[c.historyBars.length - 1]?.volume ?? 0;
                const lastHistMa26 = c.volMa26[c.historyBars.length - 1] ?? 0;
                const volRatio = lastHistMa26 > 0 ? lastHistVol / lastHistMa26 : 0;
                const mtfInView = c.waveBasisMtf !== undefined && c.waveBasisMtf >= minP && c.waveBasisMtf <= maxP;
                const plan = bundle.chiefVerdict.suggestedPlan;
                const hover1Idx = syncedHover ? findBarIndexByTime(all, syncedHover.openTime) : -1;
                const hover1 =
                  hover1Idx >= 0
                    ? {
                        idx: hover1Idx,
                        x: padL + (hover1Idx + 0.5) * stepX,
                        y: syncedHover?.source === 1 ? syncedHover.y : null,
                      }
                    : null;

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[11px]">
                      <span className="font-bold text-primary">1. DỰ PHÓNG CHRONOFRACTAL 30 NẾN & POC</span>
                      <span className="font-mono text-[9.5px] text-muted-foreground">
                        <span className="text-orange-400">Basis26</span> • <span className="text-purple-400">MTF144</span> • <span className="text-yellow-400">POC</span>
                      </span>
                      <span className={`font-mono font-bold ${toneTextClass(c.aiVerdict.tone)}`}>
                        {c.bias} • {c.probability}% ({c.expectedReturnPct >= 0 ? "+" : ""}{c.expectedReturnPct}%)
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${W} ${H}`}
                      className="h-44 w-full cursor-crosshair select-none"
                      onMouseMove={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        const sx = ((e.clientX - r.left) / r.width) * W;
                        const sy = ((e.clientY - r.top) / r.height) * H;
                        if (sx < padL || sx > W - padR || sy < padT || sy > padT + priceH) return setSyncedHover(null);
                        const idx = Math.max(0, Math.min(all.length - 1, Math.floor((sx - padL) / stepX)));
                        const bar = all[idx];
                        if (!bar) return setSyncedHover(null);
                        setSyncedHover({ source: 1, openTime: bar.openTime, y: sy });
                      }}
                      onMouseLeave={() => setSyncedHover(null)}
                    >
                      {[0.2, 0.5, 0.8].map((r) => {
                        const y = padT + priceH * r;
                        const p = maxP - totR * r;
                        return (
                          <g key={`g1-${r}`}>
                            <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="hsl(222 20% 15%)" strokeDasharray="3 4" strokeWidth="1" />
                            <text x={W - padR + 4} y={y + 3} fill="hsl(220 15% 58%)" fontSize="8.5" fontFamily="monospace">
                              {formatPrice(p)}
                            </text>
                          </g>
                        );
                      })}
                      {c.projectedBars.length > 0 && (
                        <>
                          <rect x={splitX} y={padT} width={Math.max(0, W - padR - splitX)} height={priceH} fill="hsl(51 100% 50% / 0.035)" />
                          {bandPoly && <polygon points={bandPoly} fill="hsl(51 100% 50% / 0.14)" />}
                          <line x1={splitX} y1={padT} x2={splitX} y2={padT + priceH} stroke="hsl(51 100% 50% / 0.45)" strokeDasharray="4 4" strokeWidth="1" />
                        </>
                      )}
                      {mtfInView && c.waveBasisMtf && (
                        <line x1={padL} y1={yOf(c.waveBasisMtf)} x2={W - padR} y2={yOf(c.waveBasisMtf)} stroke="#c084fc" strokeDasharray="5 3" strokeWidth="1" />
                      )}
                      {basisPath1 && <path d={basisPath1} fill="none" stroke="#fb923c" strokeWidth="1.15" opacity="0.9" />}
                      {c.pocPrice >= minP && c.pocPrice <= maxP && (
                        <g>
                          <line x1={padL} y1={yOf(c.pocPrice)} x2={W - padR} y2={yOf(c.pocPrice)} stroke="#facc15" strokeDasharray="4 3" strokeWidth="1" opacity="0.75" />
                          <text x={padL + 3} y={yOf(c.pocPrice) - 3} fill="#facc15" fontSize="7.5" fontFamily="monospace">
                            POC {formatPrice(c.pocPrice)}
                          </text>
                        </g>
                      )}
                      {[
                        { p: plan.entryPrice, col: "#38bdf8", dash: "2 3" },
                        { p: plan.stopLoss, col: "#f43f5e", dash: "3 3" },
                        { p: plan.takeProfit3, col: "#22c55e", dash: "3 3" },
                      ].map(
                        (lv, li) =>
                          lv.p >= minP &&
                          lv.p <= maxP && (
                            <line key={`ai-${li}`} x1={padL} y1={yOf(lv.p)} x2={W - padR} y2={yOf(lv.p)} stroke={lv.col} strokeDasharray={lv.dash} strokeWidth="0.9" opacity="0.65" />
                          )
                      )}
                      {activePositions.map((pos, idx) => (
                        <g key={`act-${idx}`} opacity="0.95">
                          {pos.entryPrice >= minP && pos.entryPrice <= maxP && (
                            <line x1={padL} y1={yOf(pos.entryPrice)} x2={W - padR} y2={yOf(pos.entryPrice)} stroke="#38bdf8" strokeWidth="1.2" />
                          )}
                          {pos.slPrice > 0 && pos.slPrice >= minP && pos.slPrice <= maxP && (
                            <line x1={padL} y1={yOf(pos.slPrice)} x2={W - padR} y2={yOf(pos.slPrice)} stroke="#f43f5e" strokeWidth="1.2" />
                          )}
                          {pos.tpPrice > 0 && pos.tpPrice >= minP && pos.tpPrice <= maxP && (
                            <line x1={padL} y1={yOf(pos.tpPrice)} x2={W - padR} y2={yOf(pos.tpPrice)} stroke="#22c55e" strokeWidth="1.2" />
                          )}
                        </g>
                      ))}
                      {c.historyBars.map((b, i) => {
                        const cx = padL + (i + 0.5) * stepX;
                        const col = b.close >= b.open ? "#22c55e" : "#ef4444";
                        return (
                          <g key={`c1h-${i}`}>
                            <line x1={cx} y1={yOf(b.high)} x2={cx} y2={yOf(b.low)} stroke={col} strokeWidth="1" />
                            <rect x={cx - cw / 2} y={yOf(Math.max(b.open, b.close))} width={cw} height={Math.max(1.5, yOf(Math.min(b.open, b.close)) - yOf(Math.max(b.open, b.close)))} fill={col} />
                            <rect x={cx - cw / 2} y={yVol(b.volume)} width={cw} height={Math.max(1, volTop + volH - yVol(b.volume))} fill={col} opacity="0.4" />
                          </g>
                        );
                      })}
                      {c.projectedBars.map((b, i) => {
                        const cx = padL + (splitIdx + i + 0.5) * stepX;
                        return (
                          <g key={`c1p-${i}`}>
                            <line x1={cx} y1={yOf(b.high)} x2={cx} y2={yOf(b.low)} stroke="#fbbf24" strokeWidth="1" />
                            <rect x={cx - cw / 2} y={yOf(Math.max(b.open, b.close))} width={cw} height={Math.max(1.5, yOf(Math.min(b.open, b.close)) - yOf(Math.max(b.open, b.close)))} fill="rgba(250,204,21,0.35)" stroke="#fbbf24" strokeWidth="0.7" />
                          </g>
                        );
                      })}
                      {volMa26Path && <path d={volMa26Path} fill="none" stroke="#facc15" strokeWidth="0.7" opacity="0.9" />}
                      <text x={W - padR + 4} y={volTop + 7} fill="#facc15" fontSize="7.2" fontFamily="monospace">
                        VOL MA26
                      </text>
                      <text x={W - padR + 4} y={volTop + 17} fill="hsl(220 15% 78%)" fontSize="7" fontFamily="monospace">
                        V: {formatCompact(lastHistVol)}
                      </text>
                      <text x={W - padR + 4} y={volTop + 26} fill={volRatio >= 1.5 ? "#facc15" : "hsl(220 15% 65%)"} fontSize="6.4" fontFamily="monospace">
                        MA:{formatCompact(lastHistMa26)} ({volRatio.toFixed(1)}x)
                      </text>
                      {currentPrice >= minP && currentPrice <= maxP && (
                        <g>
                          <line x1={padL} y1={yOf(currentPrice)} x2={W - padR} y2={yOf(currentPrice)} stroke="#e2e8f0" strokeDasharray="2 2" strokeWidth="0.85" />
                          <rect x={W - padR + 2} y={yOf(currentPrice) - 6} width={padR - 4} height={12} rx={2} fill="#090d16" stroke="#94a3b8" strokeWidth="0.6" />
                          <text x={W - padR + 5} y={yOf(currentPrice) + 3} fill="#f8fafc" fontSize="8" fontFamily="monospace" fontWeight="bold">
                            {formatPrice(currentPrice)}
                          </text>
                        </g>
                      )}
                      {hover1 && all[hover1.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover1.x} y1={padT} x2={hover1.x} y2={H - padB} stroke="rgba(250,204,21,0.6)" strokeDasharray="3 3" />
                          {hover1.y !== null && (
                            <>
                              <line x1={padL} y1={hover1.y} x2={W - padR} y2={hover1.y} stroke="rgba(148,163,184,0.55)" strokeDasharray="3 3" />
                              <rect x={W - padR + 2} y={hover1.y - 6} width={padR - 4} height={12} rx={2} fill="#1e293b" stroke="#facc15" strokeWidth="0.6" />
                              <text x={W - padR + 5} y={hover1.y + 3} fill="#facc15" fontSize="8" fontFamily="monospace" fontWeight="bold">
                                {formatPrice(maxP - ((hover1.y - padT) / priceH) * totR)}
                              </text>
                            </>
                          )}
                          <rect x={padL + 2} y={padT + 1} width={Math.min(350, plotW - 4)} height={13} rx={2} fill="rgba(9,13,22,0.88)" />
                          <text x={padL + 5} y={padT + 10} fill="#f8fafc" fontSize="7.6" fontFamily="monospace">
                            {formatTs(all[hover1.idx].openTime)} • O:{formatPrice(all[hover1.idx].open)} H:{formatPrice(all[hover1.idx].high)} L:{formatPrice(all[hover1.idx].low)} C:{formatPrice(all[hover1.idx].close)}
                          </text>
                        </g>
                      )}
                    </svg>
                    <div className="mt-1.5 border-t border-border/50 pt-1.5 text-[11px]">
                      <div className={`font-bold ${toneTextClass(c.aiVerdict.tone)}`}>{c.aiVerdict.headline}</div>
                      <div className="text-muted-foreground">{c.aiVerdict.detail}</div>
                    </div>
                  </div>
                );
              })()}

              {/* BIỂU ĐỒ 2: Cấu trúc Sóng 13/26/144 & Dải VWAP */}
              {(() => {
                const c = bundle.chart2WaveVwap;
                const bars = c.bars;
                const mtfSeries = c.mtf144 ?? [];
                let minP = Infinity;
                let maxP = -Infinity;
                bars.forEach((b, i) => {
                  const mtfV = mtfSeries[i];
                  const lo = Math.min(b.low, c.lower2[i] || b.low, mtfV > 0 ? mtfV : b.low);
                  const hi = Math.max(b.high, c.upper2[i] || b.high, mtfV > 0 ? mtfV : b.high);
                  if (lo < minP) minP = lo;
                  if (hi > maxP) maxP = hi;
                });
                const r = maxP - minP || 1;
                minP -= r * 0.04;
                maxP += r * 0.04;
                const totR = maxP - minP;
                const plotH = H - padT - padB;
                const yOf = (p: number) => padT + ((maxP - p) / totR) * plotH;
                const stepX = plotW / Math.max(1, bars.length);
                const cw = Math.max(2, Math.min(5, stepX * 0.62));
                const pathOf = (arr: number[]) =>
                  arr.map((v, i) => `${i === 0 ? "M" : "L"} ${(padL + (i + 0.5) * stepX).toFixed(1)} ${yOf(v).toFixed(1)}`).join(" ");
                const hover2Idx = syncedHover ? findBarIndexByTime(bars, syncedHover.openTime) : -1;
                const hover2 =
                  hover2Idx >= 0
                    ? {
                        idx: hover2Idx,
                        x: padL + (hover2Idx + 0.5) * stepX,
                        y: syncedHover?.source === 2 ? syncedHover.y : null,
                      }
                    : null;

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[11px]">
                      <span className="font-bold text-primary">2. CẤU TRÚC SÓNG (13/26/144) & VWAP</span>
                      <span className="font-mono text-[9.5px] text-muted-foreground">
                        <span className="text-purple-400">MTF144</span> • <span className="text-sky-400">VWAP</span> • <span className="text-orange-400">Basis26</span> • <span className="text-purple-400/70">±2σ</span>
                      </span>
                      <span className="font-mono text-[10px] text-sky-400">
                        Master {c.masterIndex} điểm ({c.waveStatus})
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${W} ${H}`}
                      className="h-44 w-full cursor-crosshair select-none"
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const sx = ((e.clientX - rect.left) / rect.width) * W;
                        const sy = ((e.clientY - rect.top) / rect.height) * H;
                        if (sx < padL || sx > W - padR || sy < padT || sy > H - padB) return setSyncedHover(null);
                        const idx = Math.max(0, Math.min(bars.length - 1, Math.floor((sx - padL) / stepX)));
                        const bar = bars[idx];
                        if (!bar) return setSyncedHover(null);
                        setSyncedHover({ source: 2, openTime: bar.openTime, y: sy });
                      }}
                      onMouseLeave={() => setSyncedHover(null)}
                    >
                      {[0.2, 0.5, 0.8].map((r) => {
                        const y = padT + plotH * r;
                        const p = maxP - totR * r;
                        return (
                          <g key={`g2-${r}`}>
                            <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="hsl(222 20% 15%)" strokeDasharray="3 4" strokeWidth="1" />
                            <text x={W - padR + 4} y={y + 3} fill="hsl(220 15% 58%)" fontSize="8.5" fontFamily="monospace">
                              {formatPrice(p)}
                            </text>
                          </g>
                        );
                      })}
                      <path d={pathOf(c.upper2)} fill="none" stroke="#a855f7" strokeDasharray="3 3" strokeWidth="0.9" opacity="0.65" />
                      <path d={pathOf(c.lower2)} fill="none" stroke="#a855f7" strokeDasharray="3 3" strokeWidth="0.9" opacity="0.65" />
                      <path d={pathOf(c.upper1)} fill="none" stroke="#38bdf8" strokeDasharray="2 3" strokeWidth="0.7" opacity="0.4" />
                      <path d={pathOf(c.lower1)} fill="none" stroke="#38bdf8" strokeDasharray="2 3" strokeWidth="0.7" opacity="0.4" />
                      <path d={pathOf(c.vwap)} fill="none" stroke="#38bdf8" strokeWidth="1.3" opacity="0.9" />
                      <path d={pathOf(c.basis26)} fill="none" stroke="#fb923c" strokeWidth="1.1" opacity="0.85" />
                      {mtfSeries.length > 0 && (
                        <path d={pathOf(mtfSeries)} fill="none" stroke="#c084fc" strokeWidth="1.35" opacity="0.92" />
                      )}
                      {bars.map((b, i) => {
                        const cx = padL + (i + 0.5) * stepX;
                        const col = b.close >= b.open ? "#22c55e" : "#ef4444";
                        return (
                          <g key={`c2-${i}`}>
                            <line x1={cx} y1={yOf(b.high)} x2={cx} y2={yOf(b.low)} stroke={col} strokeWidth="1" />
                            <rect x={cx - cw / 2} y={yOf(Math.max(b.open, b.close))} width={cw} height={Math.max(1.5, yOf(Math.min(b.open, b.close)) - yOf(Math.max(b.open, b.close)))} fill={col} opacity="0.85" />
                          </g>
                        );
                      })}
                      <text x={W - padR + 4} y={yOf(c.vwap[c.vwap.length - 1] || currentPrice) + 3} fill="#38bdf8" fontSize="8" fontFamily="monospace">
                        VWAP
                      </text>
                      {mtfSeries.length > 0 && mtfSeries[mtfSeries.length - 1] >= minP && mtfSeries[mtfSeries.length - 1] <= maxP && (
                        <text x={W - padR + 4} y={yOf(mtfSeries[mtfSeries.length - 1]) + 3} fill="#c084fc" fontSize="8" fontFamily="monospace">
                          MTF
                        </text>
                      )}
                      {hover2 && bars[hover2.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover2.x} y1={padT} x2={hover2.x} y2={H - padB} stroke="rgba(250,204,21,0.6)" strokeDasharray="3 3" />
                          {hover2.y !== null && (
                            <>
                              <line x1={padL} y1={hover2.y} x2={W - padR} y2={hover2.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                              <text x={W - padR + 4} y={hover2.y + 3} fill="#facc15" fontSize="8.5" fontFamily="monospace" fontWeight="bold">
                                {formatPrice(maxP - ((hover2.y - padT) / plotH) * totR)}
                              </text>
                            </>
                          )}
                          <rect x={padL + 2} y={padT + 1} width={Math.min(300, plotW - 4)} height={13} rx={2} fill="rgba(9,13,22,0.85)" />
                          <text x={padL + 5} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(bars[hover2.idx].openTime)} • C:{formatPrice(bars[hover2.idx].close)} • VWAP:{formatPrice(c.vwap[hover2.idx] ?? 0)}
                          </text>
                        </g>
                      )}
                    </svg>
                    <div className="mt-1.5 border-t border-border/50 pt-1.5 text-[11px]">
                      <div className={`font-bold ${toneTextClass(c.aiVerdict.tone)}`}>{c.aiVerdict.headline}</div>
                      <div className="text-muted-foreground">{c.aiVerdict.detail}</div>
                    </div>
                  </div>
                );
              })()}

              {/* BIỂU ĐỒ 3: True CVD & Dấu chân Cá mập */}
              {(() => {
                const c = bundle.chart3CvdWhale;
                const vals = c.cvdSeries;
                let minV = Math.min(...vals, 0);
                let maxV = Math.max(...vals, 0);
                const r = maxV - minV || 1;
                minV -= r * 0.1;
                maxV += r * 0.1;
                const totR = maxV - minV;
                const plotH = H - padT - padB;
                const yOf = (v: number) => padT + ((maxV - v) / totR) * plotH;
                const stepX = plotW / Math.max(1, vals.length);
                const cvdPath = vals
                  .map((v, i) => `${i === 0 ? "M" : "L"} ${(padL + (i + 0.5) * stepX).toFixed(1)} ${yOf(v).toFixed(1)}`)
                  .join(" ");

                // Đường giá đóng cửa mờ để đối chiếu phân kỳ Giá vs CVD
                const closes = c.bars.map((b) => b.close);
                const minP3 = Math.min(...closes);
                const maxP3 = Math.max(...closes);
                const rP3 = maxP3 - minP3 || 1;
                const yPrice3 = (p: number) => padT + ((maxP3 - p) / rP3) * plotH;
                const pricePath3 = closes
                  .map((p, i) => `${i === 0 ? "M" : "L"} ${(padL + (i + 0.5) * stepX).toFixed(1)} ${yPrice3(p).toFixed(1)}`)
                  .join(" ");

                const hover3Idx = syncedHover ? findBarIndexByTime(c.bars, syncedHover.openTime) : -1;
                const hover3 =
                  hover3Idx >= 0
                    ? {
                        idx: hover3Idx,
                        x: padL + (hover3Idx + 0.5) * stepX,
                        y: syncedHover?.source === 3 ? syncedHover.y : null,
                      }
                    : null;

                const hoverMarker = hover3
                  ? c.markers.find((m) => m.barIndex === hover3.idx)
                  : undefined;

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[11px]">
                      <span className="font-bold text-primary">3. DÒNG TIỀN CÁ MẬP & TRUE CVD</span>
                      <span className="font-mono text-[9.5px] text-muted-foreground">
                        <span className="text-emerald-400">● Cá voi</span> • <span className="text-amber-300">◆ Bẫy</span> • <span className="text-sky-400">▲▼ Phân kỳ CVD</span>
                      </span>
                      <span className={`font-mono font-bold ${toneTextClass(c.aiVerdict.tone)}`}>
                        {c.markers.length} dấu chân
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${W} ${H}`}
                      className="h-44 w-full cursor-crosshair select-none"
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const sx = ((e.clientX - rect.left) / rect.width) * W;
                        const sy = ((e.clientY - rect.top) / rect.height) * H;
                        if (sx < padL || sx > W - padR || sy < padT || sy > H - padB) return setSyncedHover(null);
                        const idx = Math.max(0, Math.min(vals.length - 1, Math.floor((sx - padL) / stepX)));
                        const bar = c.bars[idx];
                        if (!bar) return setSyncedHover(null);
                        setSyncedHover({ source: 3, openTime: bar.openTime, y: sy });
                      }}
                      onMouseLeave={() => setSyncedHover(null)}
                    >
                      {[0.2, 0.5, 0.8].map((r) => {
                        const y = padT + plotH * r;
                        const v = maxV - totR * r;
                        return (
                          <g key={`g3-${r}`}>
                            <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="hsl(222 20% 15%)" strokeDasharray="3 4" strokeWidth="1" />
                            <text x={W - padR + 4} y={y + 3} fill="hsl(220 15% 58%)" fontSize="8" fontFamily="monospace">
                              {formatCompact(v)}
                            </text>
                          </g>
                        );
                      })}
                      <line x1={padL} y1={yOf(0)} x2={W - padR} y2={yOf(0)} stroke="hsl(222 20% 25%)" strokeDasharray="3 3" />
                      <path d={pricePath3} fill="none" stroke="rgba(148,163,184,0.3)" strokeDasharray="2 2" strokeWidth="1" />
                      <path d={cvdPath} fill="none" stroke="#34d399" strokeWidth="1.5" />
                      {c.markers.map((m, idx) => {
                        const cx = padL + (m.barIndex + 0.5) * stepX;
                        const cyCvd = yOf(vals[m.barIndex] ?? 0);
                        const cyPrice = yPrice3(closes[m.barIndex] ?? closes[0] ?? 0);
                        if (m.kind === "CVD_DIV_BULL" || m.kind === "CVD_DIV_BEAR") {
                          const isBullDiv = m.kind === "CVD_DIV_BULL";
                          const col = isBullDiv ? "#22c55e" : "#f43f5e";
                          const pts = isBullDiv
                            ? `${cx},${cyPrice - 4.2} ${cx - 3.2},${cyPrice + 2.2} ${cx + 3.2},${cyPrice + 2.2}`
                            : `${cx},${cyPrice + 4.2} ${cx - 3.2},${cyPrice - 2.2} ${cx + 3.2},${cyPrice - 2.2}`;
                          return (
                            <g key={`mk-${idx}`}>
                              <line x1={cx} y1={cyPrice} x2={cx} y2={cyCvd} stroke={col} strokeDasharray="1.5 2" strokeWidth="0.7" opacity="0.55" />
                              <polygon points={pts} fill={col} stroke="#090d16" strokeWidth="0.6" />
                            </g>
                          );
                        }
                        if (m.kind === "BEAR_TRAP" || m.kind === "BULL_TRAP") {
                          const col = m.kind === "BEAR_TRAP" ? "#22c55e" : "#f43f5e";
                          return (
                            <polygon
                              key={`mk-${idx}`}
                              points={`${cx},${cyCvd - 3.5} ${cx + 3.5},${cyCvd} ${cx},${cyCvd + 3.5} ${cx - 3.5},${cyCvd}`}
                              fill={col}
                              stroke="#090d16"
                              strokeWidth="0.8"
                            />
                          );
                        }
                        const isBull = m.kind === "WHALE_BUY";
                        const isHovered = hover3?.idx === m.barIndex;
                        return (
                          <circle
                            key={`mk-${idx}`}
                            cx={cx}
                            cy={cyCvd}
                            r={isHovered ? 4.8 : 3}
                            fill={isBull ? "#22c55e" : "#f43f5e"}
                            stroke={isHovered ? "#facc15" : "#090d16"}
                            strokeWidth={isHovered ? 1.4 : 1}
                          />
                        );
                      })}
                      <text x={W - padR + 4} y={yOf(vals[vals.length - 1] ?? 0) + 3} fill="#34d399" fontSize="8" fontFamily="monospace">
                        {formatCompact(vals[vals.length - 1] ?? 0)}
                      </text>
                      {hover3 && c.bars[hover3.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover3.x} y1={padT} x2={hover3.x} y2={H - padB} stroke="rgba(250,204,21,0.6)" strokeDasharray="3 3" />
                          {hover3.y !== null && (
                            <>
                              <line x1={padL} y1={hover3.y} x2={W - padR} y2={hover3.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                              <text x={W - padR + 4} y={hover3.y + 3} fill="#facc15" fontSize="8" fontFamily="monospace" fontWeight="bold">
                                {formatCompact(maxV - ((hover3.y - padT) / plotH) * totR)}
                              </text>
                            </>
                          )}
                          <rect x={padL + 2} y={padT + 1} width={Math.min(340, plotW - 4)} height={13} rx={2} fill="rgba(9,13,22,0.85)" />
                          <text x={padL + 5} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(c.bars[hover3.idx].openTime)} • CVD:{formatCompact(vals[hover3.idx] ?? 0)} • Giá:{formatPrice(c.bars[hover3.idx].close)}
                            {hoverMarker ? ` • ${hoverMarker.label}` : ""}
                          </text>
                        </g>
                      )}
                    </svg>
                    <div className="mt-1.5 border-t border-border/50 pt-1.5 text-[11px]">
                      <div className={`font-bold ${toneTextClass(c.aiVerdict.tone)}`}>{c.aiVerdict.headline}</div>
                      <div className="text-muted-foreground">{c.aiVerdict.detail}</div>
                    </div>
                  </div>
                );
              })()}

              {/* BIỂU ĐỒ 4: Lực nén Động lượng Tachyon & Radar */}
              {(() => {
                const c = bundle.chart4Tachyon;
                const vals = c.cumForceSeries;
                let minV = Math.min(...vals, 0);
                let maxV = Math.max(...vals, 0);
                const r = maxV - minV || 1;
                minV -= r * 0.1;
                maxV += r * 0.1;
                const totR = maxV - minV;
                const plotH = H - padT - padB;
                const yOf = (v: number) => padT + ((maxV - v) / totR) * plotH;
                const stepX = plotW / Math.max(1, vals.length);
                const zeroY = yOf(0);

                // Đường Signal EMA 9 của chính chuỗi CumForce để nhận diện gia tốc / hụt hơi
                const signalEma9: number[] = [];
                const alpha9 = 2 / (9 + 1);
                for (let i = 0; i < vals.length; i++) {
                  signalEma9.push(i === 0 ? vals[0] : (vals[i] - signalEma9[i - 1]) * alpha9 + signalEma9[i - 1]);
                }
                const signalPath = signalEma9
                  .map((v, i) => `${i === 0 ? "M" : "L"} ${(padL + (i + 0.5) * stepX).toFixed(1)} ${yOf(v).toFixed(1)}`)
                  .join(" ");
                const hover4Idx = syncedHover ? findBarIndexByTime(c.bars, syncedHover.openTime) : -1;
                const hover4 =
                  hover4Idx >= 0
                    ? {
                        idx: hover4Idx,
                        x: padL + (hover4Idx + 0.5) * stepX,
                        y: syncedHover?.source === 4 ? syncedHover.y : null,
                      }
                    : null;

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-[11px]">
                      <span className="font-bold text-primary">4. LỰC NÉN TACHYON & RADAR</span>
                      <span className="font-mono text-[9.5px] text-sky-400">
                        Radar: {formatPrice(c.targetPrice)} ({c.targetUpside >= 0 ? "+" : ""}{c.targetUpside.toFixed(1)}%) • <span className="text-yellow-400">Signal(EMA9)</span>
                      </span>
                      <span className={`font-mono font-bold ${c.cumForceNow >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                        Force: {c.cumForceNow >= 0 ? "+" : ""}{c.cumForceNow}
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${W} ${H}`}
                      className="h-44 w-full cursor-crosshair select-none"
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const sx = ((e.clientX - rect.left) / rect.width) * W;
                        const sy = ((e.clientY - rect.top) / rect.height) * H;
                        if (sx < padL || sx > W - padR || sy < padT || sy > H - padB) return setSyncedHover(null);
                        const idx = Math.max(0, Math.min(vals.length - 1, Math.floor((sx - padL) / stepX)));
                        const bar = c.bars[idx];
                        if (!bar) return setSyncedHover(null);
                        setSyncedHover({ source: 4, openTime: bar.openTime, y: sy });
                      }}
                      onMouseLeave={() => setSyncedHover(null)}
                    >
                      {[0.2, 0.5, 0.8].map((r) => {
                        const y = padT + plotH * r;
                        const v = maxV - totR * r;
                        return (
                          <g key={`g4-${r}`}>
                            <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="hsl(222 20% 15%)" strokeDasharray="3 4" strokeWidth="1" />
                            <text x={W - padR + 4} y={y + 3} fill="hsl(220 15% 58%)" fontSize="8" fontFamily="monospace">
                              {Math.abs(v) < 10 ? v.toFixed(2) : Math.abs(v) < 100 ? v.toFixed(1) : v.toFixed(0)}
                            </text>
                          </g>
                        );
                      })}
                      <line x1={padL} y1={zeroY} x2={W - padR} y2={zeroY} stroke="hsl(222 20% 25%)" strokeDasharray="3 3" />
                      {vals.map((v, i) => {
                        const cx = padL + (i + 0.5) * stepX;
                        const bw = Math.max(2, stepX * 0.6);
                        const top = Math.min(zeroY, yOf(v));
                        const bh = Math.max(1.5, Math.abs(yOf(v) - zeroY));
                        return (
                          <rect
                            key={`tc-${i}`}
                            x={cx - bw / 2}
                            y={top}
                            width={bw}
                            height={bh}
                            fill={v >= 0 ? "rgba(34,197,94,0.65)" : "rgba(244,63,94,0.65)"}
                          />
                        );
                      })}
                      {signalPath && <path d={signalPath} fill="none" stroke="#facc15" strokeWidth="1.2" opacity="0.95" />}
                      <text x={W - padR + 4} y={yOf(c.cumForceNow) + 3} fill="#facc15" fontSize="8.5" fontFamily="monospace">
                        {Math.abs(c.cumForceNow) < 10 ? c.cumForceNow.toFixed(2) : c.cumForceNow.toFixed(1)}
                      </text>
                      {hover4 && c.bars[hover4.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover4.x} y1={padT} x2={hover4.x} y2={H - padB} stroke="rgba(250,204,21,0.6)" strokeDasharray="3 3" />
                          {hover4.y !== null && (
                            <line x1={padL} y1={hover4.y} x2={W - padR} y2={hover4.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          )}
                          <rect x={padL + 2} y={padT + 1} width={Math.min(260, plotW - 4)} height={13} rx={2} fill="rgba(9,13,22,0.85)" />
                          <text x={padL + 5} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(c.bars[hover4.idx].openTime)} • F: {(vals[hover4.idx] ?? 0).toFixed(2)} • Sig: {(signalEma9[hover4.idx] ?? 0).toFixed(2)}
                          </text>
                        </g>
                      )}
                    </svg>
                    <div className="mt-1.5 border-t border-border/50 pt-1.5 text-[11px]">
                      <div className={`font-bold ${toneTextClass(c.aiVerdict.tone)}`}>{c.aiVerdict.headline}</div>
                      <div className="text-muted-foreground">{c.aiVerdict.detail}</div>
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* AI TỔNG HỢP CHUNG (CHIEF STRATEGIST) */}
            <div className="rounded-xl border border-primary/40 bg-transparent p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded border border-primary/50 px-2 py-0.5 font-mono text-[10px] font-bold text-primary">
                    AI TỔNG HỢP ĐA KHUNG
                  </span>
                  <span
                    className={`font-bold ${
                      bundle.chiefVerdict.direction === "LONG"
                        ? "text-emerald-400"
                        : bundle.chiefVerdict.direction === "SHORT"
                        ? "text-rose-400"
                        : "text-amber-400"
                    }`}
                  >
                    {bundle.chiefVerdict.headline}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleApplyAiSuggestion}
                  className="rounded-lg border border-primary/60 bg-transparent px-3 py-1 text-[11px] font-bold text-primary transition hover:bg-primary/15"
                >
                  Điền thông số AI sang khung Đặt lệnh (Tham khảo)
                </button>
              </div>
              <div className="mt-1.5 text-[11px] text-muted-foreground">{bundle.chiefVerdict.summary}</div>
              <div className="mt-2 flex flex-wrap items-center gap-4 font-mono text-[11px]">
                <span>
                  Đề xuất:{" "}
                  <strong className={bundle.chiefVerdict.suggestedPlan.side === "LONG" ? "text-emerald-400" : "text-rose-400"}>
                    {bundle.chiefVerdict.suggestedPlan.side}
                  </strong>
                </span>
                <span className="text-sky-400">Entry: {bundle.chiefVerdict.suggestedPlan.entryPrice}</span>
                <span className="text-rose-400">SL: {bundle.chiefVerdict.suggestedPlan.stopLoss}</span>
                <span className="text-emerald-400">TP3: {bundle.chiefVerdict.suggestedPlan.takeProfit3}</span>
                <span className="text-primary">
                  R:R 1:{bundle.chiefVerdict.suggestedPlan.riskRewardRatio} • {bundle.chiefVerdict.suggestedPlan.safeLeverage}x
                </span>
              </div>
              {metaLabelingEnabled && (
                <div className="mt-1.5 border-t border-border/40 pt-1.5 font-mono text-[11px]">
                  {metaAdvisory ? (
                    <span
                      className={
                        metaAdvisory.prob >= 0.58
                          ? "text-emerald-400"
                          : metaAdvisory.prob >= 0.5
                          ? "text-sky-400"
                          : "text-amber-400"
                      }
                    >
                      AI Meta-Labeling (Tham khảo): Xác suất thắng{" "}
                      <strong>{Math.round(metaAdvisory.prob * 100)}%</strong> • Gợi ý Bet Size{" "}
                      <strong>x{metaAdvisory.scale.toFixed(2)}</strong>{" "}
                      <span className="text-muted-foreground">
                        ({metaAdvisory.trained ? `Đã học ${metaAdvisory.samples} lệnh` : `Cold-Start • ${metaAdvisory.samples}/30 lệnh`})
                      </span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      AI Meta-Labeling: Mã ngoài Phễu V13 hoặc đang trung lập/chờ đồng bộ đa khung.
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* CỘT PHẢI (4/12): KHUNG ĐẶT LỆNH THỦ CÔNG CHUẨN BINANCE */}
          <div className="xl:col-span-4">
            <div className="sticky top-4 space-y-3 rounded-xl border border-border bg-gradient-card p-4 text-xs shadow-card">
              <div className="flex items-center justify-between border-b border-border pb-2.5">
                <div>
                  <div className="font-bold text-primary">ĐẶT LỆNH THỦ CÔNG ({bundle.symbol})</div>
                  <div className="text-[10px] text-muted-foreground">
                    {executionMode} • {autoTradeEnabled ? "Auto Đang Bật (Chịu quản trị tự động)" : "Thủ công (Giữ nguyên ý người dùng)"}
                  </div>
                </div>
                <span className="rounded border border-border px-2 py-0.5 font-mono text-[10px] text-sky-400">
                  ISOLATED
                </span>
              </div>

              {activePositions.length > 0 && (
                <div className="space-y-1 rounded-lg border border-sky-500/40 bg-transparent px-2.5 py-2 font-mono text-[10px]">
                  {activePositions.map((pos, idx) => (
                    <div key={`ap-${idx}`} className="flex items-center justify-between">
                      <span className={pos.side === "LONG" ? "font-bold text-emerald-400" : "font-bold text-rose-400"}>
                        Đang {pos.status === "PENDING" ? "chờ" : "mở"}: {pos.side} {pos.qty} ({pos.leverage}x)
                      </span>
                      <span className={pos.pnl >= 0 ? "text-emerald-400" : "text-rose-400"}>
                        {pos.pnl >= 0 ? "+" : ""}${pos.pnl.toFixed(2)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Chọn MARKET / LIMIT */}
              <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border p-1">
                {(["MARKET", "LIMIT"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => {
                      setOrderType(t);
                      if (t === "LIMIT" && !limitPriceInput && currentPrice > 0) {
                        setLimitPriceInput(String(currentPrice));
                      }
                    }}
                    className={`rounded py-1.5 font-bold transition ${
                      orderType === t ? "bg-primary/20 text-primary" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t === "MARKET" ? "MARKET (Khớp ngay)" : "LIMIT (Chờ khớp)"}
                  </button>
                ))}
              </div>

              {/* Đòn bẩy */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">
                    Đòn bẩy (Tối đa {maxLeverage}x{" "}
                    {levMeta.fromExchange ? (
                      <span className="text-emerald-400">• Sàn thật</span>
                    ) : (
                      <span>• Ước lượng</span>
                    )}
                    )
                  </span>
                  <span className="font-mono font-bold text-primary">{leverage}x</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={maxLeverage}
                  value={Math.min(leverage, maxLeverage)}
                  onChange={(e) => setLeverage(Number(e.target.value))}
                  className="w-full accent-primary"
                />
                <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                  {[10, 20, 50, 100, maxLeverage]
                    .filter((v, idx, arr) => v <= maxLeverage && arr.indexOf(v) === idx)
                    .map((lv) => (
                      <button
                        key={`lv-${lv}`}
                        type="button"
                        onClick={() => setLeverage(lv)}
                        className={`rounded border px-2 py-0.5 transition ${
                          leverage === lv
                            ? "border-primary text-primary"
                            : "border-border text-muted-foreground hover:border-primary/60 hover:text-foreground"
                        }`}
                      >
                        {lv === maxLeverage ? `Max ${lv}x` : `${lv}x`}
                      </button>
                    ))}
                </div>
              </div>

              {/* Giá vào lệnh */}
              <label className="block space-y-1">
                <span className="text-[11px] text-muted-foreground">Giá vào lệnh (USDT)</span>
                {orderType === "MARKET" ? (
                  <div className="rounded-lg border border-border bg-input/50 px-3 py-2 font-mono font-bold text-primary">
                    {formatPrice(currentPrice)} (Giá thị trường)
                  </div>
                ) : (
                  <input
                    type="number"
                    step="any"
                    value={limitPriceInput}
                    onChange={(e) => setLimitPriceInput(e.target.value)}
                    placeholder="Nhập giá Limit..."
                    className="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-foreground focus:border-primary focus:outline-none"
                  />
                )}
              </label>

              {/* Khối lượng & Chia % nhanh */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">Số lượng ({bundle.symbol.replace("USDT", "")})</span>
                  <button
                    type="button"
                    onClick={handleCalcByRisk}
                    className="font-semibold text-sky-400 hover:underline"
                  >
                    Tính theo Risk {riskPct}%
                  </button>
                </div>
                <input
                  type="number"
                  step="any"
                  value={qtyInput}
                  onChange={(e) => setQtyInput(e.target.value)}
                  placeholder="Nhập số lượng coin..."
                  className="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-foreground focus:border-primary focus:outline-none"
                />
                <div className="grid grid-cols-4 gap-1.5 font-mono text-[10px]">
                  {[10, 25, 50, 100].map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => handlePercentQty(p)}
                      className="rounded border border-border py-1 text-muted-foreground hover:border-primary hover:text-primary"
                    >
                      {p}%
                    </button>
                  ))}
                </div>
              </div>

              {/* SL / TP tùy chọn */}
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="flex items-center gap-1.5 text-[11px] text-rose-400">
                    <input type="checkbox" checked={useSl} onChange={(e) => setUseSl(e.target.checked)} className="accent-rose-500" />
                    <span>SL (Cắt lỗ)</span>
                  </label>
                  <input
                    type="number"
                    step="any"
                    disabled={!useSl}
                    value={slInput}
                    onChange={(e) => setSlInput(e.target.value)}
                    placeholder="Giá SL..."
                    className="w-full rounded-lg border border-border bg-input px-2.5 py-1.5 font-mono text-foreground disabled:opacity-40"
                  />
                </div>
                <div className="space-y-1">
                  <label className="flex items-center gap-1.5 text-[11px] text-emerald-400">
                    <input type="checkbox" checked={useTp} onChange={(e) => setUseTp(e.target.checked)} className="accent-emerald-500" />
                    <span>TP (Chốt lời)</span>
                  </label>
                  <input
                    type="number"
                    step="any"
                    disabled={!useTp}
                    value={tpInput}
                    onChange={(e) => setTpInput(e.target.value)}
                    placeholder="Giá TP..."
                    className="w-full rounded-lg border border-border bg-input px-2.5 py-1.5 font-mono text-foreground disabled:opacity-40"
                  />
                </div>
              </div>

              {/* Bảng tính trước rủi ro thời gian thực */}
              <div className="space-y-1 rounded-lg border border-border/80 bg-transparent p-2.5 font-mono text-[11px]">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Khả dụng:</span>
                  <span className="text-foreground">${availableBalanceUsdt.toLocaleString("en-US")}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Quy mô / Ký quỹ:</span>
                  <span className="text-primary">
                    ${preTrade.notional.toFixed(1)} / ${preTrade.margin.toFixed(1)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Liq ước tính / Phí mở:</span>
                  <span>
                    {preTrade.inferredSide === "LONG"
                      ? `L: ${formatPrice(preTrade.liqLong)}`
                      : preTrade.inferredSide === "SHORT"
                      ? `S: ${formatPrice(preTrade.liqShort)}`
                      : `L:${formatPrice(preTrade.liqLong)} | S:${formatPrice(preTrade.liqShort)}`}{" "}
                    / ${preTrade.estFee.toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Lỗ SL / Lãi TP (R:R):</span>
                  <span>
                    <span className="text-rose-400">-${preTrade.slLossUsd.toFixed(1)}</span> /{" "}
                    <span className="text-emerald-400">+${preTrade.tpProfitUsd.toFixed(1)}</span>{" "}
                    {preTrade.rr > 0 ? `(1:${preTrade.rr.toFixed(2)})` : ""}
                  </span>
                </div>
                {preTrade.belowMin && (
                  <div className="text-[10px] text-rose-400">
                    Cảnh báo: Giá trị lệnh nhỏ hơn MIN_NOTIONAL (${preTrade.minNotional}) của sàn!
                  </div>
                )}
                {preTrade.overMargin && (
                  <div className="text-[10px] text-rose-400">Cảnh báo: Ký quỹ vượt quá số dư khả dụng!</div>
                )}
                {(preTrade.liqInsideSlLong || preTrade.liqInsideSlShort) && (
                  <div className="text-[10px] text-rose-400">
                    Nguy hiểm: Đòn bẩy cao khiến giá thanh lý nằm trong vùng SL — hãy hạ đòn bẩy!
                  </div>
                )}
                {preTrade.limitCrossLong && preTrade.inferredSide !== "SHORT" && (
                  <div className="text-[10px] text-amber-400">
                    Lưu ý LIMIT LONG: Giá đặt cao hơn giá thị trường, lệnh sẽ khớp ngay thành MARKET (phí Taker).
                  </div>
                )}
                {preTrade.limitCrossShort && preTrade.inferredSide !== "LONG" && (
                  <div className="text-[10px] text-amber-400">
                    Lưu ý LIMIT SHORT: Giá đặt thấp hơn giá thị trường, lệnh sẽ khớp ngay thành MARKET (phí Taker).
                  </div>
                )}
                {formHint && <div className="text-[10px] text-amber-400">{formHint}</div>}
              </div>

              {/* 2 Nút MUA / LONG và BÁN / SHORT */}
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  disabled={
                    submitting ||
                    qtyVal <= 0 ||
                    preTrade.belowMin ||
                    preTrade.overMargin ||
                    preTrade.longInvalid ||
                    preTrade.liqInsideSlLong
                  }
                  onClick={() => void submitManual("LONG")}
                  className="rounded-lg border border-emerald-500/60 bg-emerald-500/15 py-2.5 text-xs font-extrabold text-emerald-400 transition hover:bg-emerald-500/25 disabled:opacity-40"
                >
                  MUA / LONG
                </button>
                <button
                  type="button"
                  disabled={
                    submitting ||
                    qtyVal <= 0 ||
                    preTrade.belowMin ||
                    preTrade.overMargin ||
                    preTrade.shortInvalid ||
                    preTrade.liqInsideSlShort
                  }
                  onClick={() => void submitManual("SHORT")}
                  className="rounded-lg border border-rose-500/60 bg-rose-500/15 py-2.5 text-xs font-extrabold text-rose-400 transition hover:bg-rose-500/25 disabled:opacity-40"
                >
                  BÁN / SHORT
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
