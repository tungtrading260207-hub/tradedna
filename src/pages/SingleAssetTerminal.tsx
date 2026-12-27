import React, { useEffect, useMemo, useState } from "react";
import type { SingleAssetAnalysisBundle, SingleAssetInterval } from "../../electron/forecast/singleAssetAnalyzer";

interface SingleAssetTerminalProps {
  bundle: SingleAssetAnalysisBundle | null;
  tradableSymbols: string[];
  livePrice?: number;
  availableBalanceUsdt: number;
  effectiveRiskCapitalUsdt: number;
  riskPct: number;
  executionMode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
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
  const [submitting, setSubmitting] = useState(false);

  // Crosshair state cho 4 biểu đồ
  const [hover1, setHover1] = useState<{ x: number; y: number; idx: number } | null>(null);
  const [hover2, setHover2] = useState<{ x: number; y: number; idx: number } | null>(null);
  const [hover3, setHover3] = useState<{ x: number; y: number; idx: number } | null>(null);
  const [hover4, setHover4] = useState<{ x: number; y: number; idx: number } | null>(null);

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
    const isLongSide = slVal > 0 ? effectiveEntry > slVal : tpVal > 0 ? tpVal > effectiveEntry : true;
    const liqEst =
      effectiveEntry > 0 && leverage > 0
        ? isLongSide
          ? effectiveEntry * (1 - 1 / leverage + 0.005)
          : effectiveEntry * (1 + 1 / leverage - 0.005)
        : 0;
    const liqInsideSl =
      slVal > 0 && liqEst > 0 && (isLongSide ? liqEst >= slVal : liqEst <= slVal);
    return {
      notional,
      margin,
      estFee,
      minNotional,
      slLossUsd,
      tpProfitUsd,
      rr,
      liqEst,
      liqInsideSl,
      belowMin: qtyVal > 0 && notional < minNotional,
      overMargin: margin > availableBalanceUsdt,
    };
  }, [qtyVal, effectiveEntry, leverage, orderType, bundle?.marketInfo.minNotional, slVal, tpVal, availableBalanceUsdt]);

  const handleApplyAiSuggestion = () => {
    if (!bundle) return;
    const plan = bundle.chiefVerdict.suggestedPlan;
    setLimitPriceInput(String(plan.entryPrice));
    setUseSl(true);
    setUseTp(true);
    setSlInput(String(plan.stopLoss));
    setTpInput(String(plan.takeProfit3));
    setLeverage(plan.safeLeverage);
    const slDist = Math.abs(plan.entryPrice - plan.stopLoss);
    if (slDist > 0) {
      const riskUsd = effectiveRiskCapitalUsdt * (riskPct / 100);
      const q = riskUsd / slDist;
      const step = bundle.marketInfo.stepSize || 0.001;
      const dec = Math.max(0, Math.round(-Math.log10(step)));
      const floored = Math.floor(q / step) * step;
      setQtyInput(floored.toFixed(dec));
    }
  };

  const handleCalcByRisk = () => {
    if (effectiveEntry <= 0 || slVal <= 0) return;
    const slDist = Math.abs(effectiveEntry - slVal);
    if (slDist <= 0) return;
    const riskUsd = effectiveRiskCapitalUsdt * (riskPct / 100);
    const q = riskUsd / slDist;
    const step = bundle?.marketInfo.stepSize || 0.001;
    const dec = Math.max(0, Math.round(-Math.log10(step)));
    setQtyInput((Math.floor(q / step) * step).toFixed(dec));
  };

  const handlePercentQty = (pct: number) => {
    if (effectiveEntry <= 0) return;
    const targetMargin = availableBalanceUsdt * 0.95 * (pct / 100);
    const q = (targetMargin * leverage) / effectiveEntry;
    const step = bundle?.marketInfo.stepSize || 0.001;
    const dec = Math.max(0, Math.round(-Math.log10(step)));
    setQtyInput((Math.floor(q / step) * step).toFixed(dec));
  };

  const submitManual = async (side: "LONG" | "SHORT") => {
    if (!bundle || qtyVal <= 0 || submitting) return;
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

  // Helper vẽ SVG chung
  const W = 440;
  const H = 180;
  const padL = 8;
  const padR = 58;
  const padT = 8;
  const padB = 8;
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
            <div className="text-[11px] text-muted-foreground">
              Funding:{" "}
              <span className="text-foreground">
                {bundle.marketInfo.fundingRatePct !== null ? `${bundle.marketInfo.fundingRatePct}%` : "—"}
              </span>
            </div>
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
              {/* BIỂU ĐỒ 1: ChronoFractal 30 Nến + POC */}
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
                const range = maxP - minP || 1;
                minP -= range * 0.05;
                maxP += range * 0.05;
                const totR = maxP - minP;
                const priceH = 114;
                const volTop = padT + priceH + 8;
                const volH = H - volTop - padB;
                const yOf = (p: number) => padT + ((maxP - p) / totR) * priceH;
                const stepX = plotW / Math.max(1, all.length);
                const cw = Math.max(2, Math.min(5, stepX * 0.62));
                let maxVol = 1;
                for (const b of all) if (b.volume > maxVol) maxVol = b.volume;
                const yVol = (v: number) => volTop + volH - (v / maxVol) * volH;
                const splitIdx = c.historyBars.length;
                const splitX = padL + splitIdx * stepX;

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="font-bold text-primary">1. DỰ PHÓNG CHRONOFRACTAL 30 NẾN & POC</span>
                      <span className={`font-mono font-bold ${toneTextClass(c.aiVerdict.tone)}`}>
                        {c.bias} • {c.probability}%
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${W} ${H}`}
                      className="h-44 w-full cursor-crosshair select-none"
                      onMouseMove={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        const sx = ((e.clientX - r.left) / r.width) * W;
                        const sy = ((e.clientY - r.top) / r.height) * H;
                        if (sx < padL || sx > W - padR || sy < padT || sy > padT + priceH) return setHover1(null);
                        const idx = Math.max(0, Math.min(all.length - 1, Math.floor((sx - padL) / stepX)));
                        setHover1({ x: padL + (idx + 0.5) * stepX, y: sy, idx });
                      }}
                      onMouseLeave={() => setHover1(null)}
                    >
                      {c.projectedBars.length > 0 && (
                        <>
                          <rect x={splitX} y={padT} width={Math.max(0, W - padR - splitX)} height={priceH} fill="hsl(51 100% 50% / 0.04)" />
                          <line x1={splitX} y1={padT} x2={splitX} y2={padT + priceH} stroke="hsl(51 100% 50% / 0.45)" strokeDasharray="3 3" />
                        </>
                      )}
                      {c.pocPrice >= minP && c.pocPrice <= maxP && (
                        <line x1={padL} y1={yOf(c.pocPrice)} x2={W - padR} y2={yOf(c.pocPrice)} stroke="#facc15" strokeDasharray="4 3" strokeWidth="1" opacity="0.75" />
                      )}
                      {c.historyBars.map((b, i) => {
                        const cx = padL + (i + 0.5) * stepX;
                        const col = b.close >= b.open ? "#22c55e" : "#ef4444";
                        return (
                          <g key={`c1h-${i}`}>
                            <line x1={cx} y1={yOf(b.high)} x2={cx} y2={yOf(b.low)} stroke={col} strokeWidth="1" />
                            <rect x={cx - cw / 2} y={yOf(Math.max(b.open, b.close))} width={cw} height={Math.max(1.5, yOf(Math.min(b.open, b.close)) - yOf(Math.max(b.open, b.close)))} fill={col} />
                            <rect x={cx - cw / 2} y={yVol(b.volume)} width={cw} height={Math.max(1, volTop + volH - yVol(b.volume))} fill={col} opacity="0.35" />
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
                      {currentPrice >= minP && currentPrice <= maxP && (
                        <g>
                          <line x1={padL} y1={yOf(currentPrice)} x2={W - padR} y2={yOf(currentPrice)} stroke="#e2e8f0" strokeDasharray="2 2" strokeWidth="0.8" />
                          <text x={W - padR + 4} y={yOf(currentPrice) + 3} fill="#f8fafc" fontSize="8.5" fontFamily="monospace">{formatPrice(currentPrice)}</text>
                        </g>
                      )}
                      {hover1 && all[hover1.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover1.x} y1={padT} x2={hover1.x} y2={H - padB} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <line x1={padL} y1={hover1.y} x2={W - padR} y2={hover1.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <text x={W - padR + 4} y={hover1.y + 3} fill="#facc15" fontSize="8.5" fontFamily="monospace" fontWeight="bold">
                            {formatPrice(maxP - ((hover1.y - padT) / priceH) * totR)}
                          </text>
                          <text x={padL + 4} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(all[hover1.idx].openTime)}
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
                let minP = Infinity;
                let maxP = -Infinity;
                bars.forEach((b, i) => {
                  const lo = Math.min(b.low, c.lower2[i] || b.low);
                  const hi = Math.max(b.high, c.upper2[i] || b.high);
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

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="font-bold text-primary">2. CẤU TRÚC SÓNG (13/26/144) & VWAP</span>
                      <span className="font-mono text-[10px] text-sky-400">
                        Master {c.masterIndex}đ ({c.waveStatus})
                      </span>
                    </div>
                    <svg
                      viewBox={`0 0 ${W} ${H}`}
                      className="h-44 w-full cursor-crosshair select-none"
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const sx = ((e.clientX - rect.left) / rect.width) * W;
                        const sy = ((e.clientY - rect.top) / rect.height) * H;
                        if (sx < padL || sx > W - padR || sy < padT || sy > H - padB) return setHover2(null);
                        const idx = Math.max(0, Math.min(bars.length - 1, Math.floor((sx - padL) / stepX)));
                        setHover2({ x: padL + (idx + 0.5) * stepX, y: sy, idx });
                      }}
                      onMouseLeave={() => setHover2(null)}
                    >
                      <path d={pathOf(c.upper2)} fill="none" stroke="#a855f7" strokeDasharray="3 3" strokeWidth="0.9" opacity="0.65" />
                      <path d={pathOf(c.lower2)} fill="none" stroke="#a855f7" strokeDasharray="3 3" strokeWidth="0.9" opacity="0.65" />
                      <path d={pathOf(c.vwap)} fill="none" stroke="#38bdf8" strokeWidth="1.3" opacity="0.9" />
                      <path d={pathOf(c.basis26)} fill="none" stroke="#fb923c" strokeWidth="1.1" opacity="0.85" />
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
                      {hover2 && bars[hover2.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover2.x} y1={padT} x2={hover2.x} y2={H - padB} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <line x1={padL} y1={hover2.y} x2={W - padR} y2={hover2.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <text x={W - padR + 4} y={hover2.y + 3} fill="#facc15" fontSize="8.5" fontFamily="monospace" fontWeight="bold">
                            {formatPrice(maxP - ((hover2.y - padT) / plotH) * totR)}
                          </text>
                          <text x={padL + 4} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(bars[hover2.idx].openTime)}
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

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="font-bold text-primary">3. DÒNG TIỀN CÁ MẬP & TRUE CVD</span>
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
                        if (sx < padL || sx > W - padR || sy < padT || sy > H - padB) return setHover3(null);
                        const idx = Math.max(0, Math.min(vals.length - 1, Math.floor((sx - padL) / stepX)));
                        setHover3({ x: padL + (idx + 0.5) * stepX, y: sy, idx });
                      }}
                      onMouseLeave={() => setHover3(null)}
                    >
                      <line x1={padL} y1={yOf(0)} x2={W - padR} y2={yOf(0)} stroke="hsl(222 20% 25%)" strokeDasharray="3 3" />
                      <path d={cvdPath} fill="none" stroke="#34d399" strokeWidth="1.5" />
                      {c.markers.map((m, idx) => {
                        const cx = padL + (m.barIndex + 0.5) * stepX;
                        const cy = yOf(vals[m.barIndex] ?? 0);
                        const isBull = m.kind === "WHALE_BUY" || m.kind === "BEAR_TRAP" || m.kind === "CVD_DIV_BULL";
                        return (
                          <circle
                            key={`mk-${idx}`}
                            cx={cx}
                            cy={cy}
                            r="3.2"
                            fill={isBull ? "#22c55e" : "#f43f5e"}
                            stroke="#090d16"
                            strokeWidth="1"
                          />
                        );
                      })}
                      <text x={W - padR + 4} y={yOf(vals[vals.length - 1] ?? 0) + 3} fill="#34d399" fontSize="8" fontFamily="monospace">
                        {formatCompact(vals[vals.length - 1] ?? 0)}
                      </text>
                      {hover3 && c.bars[hover3.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover3.x} y1={padT} x2={hover3.x} y2={H - padB} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <line x1={padL} y1={hover3.y} x2={W - padR} y2={hover3.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <text x={W - padR + 4} y={hover3.y + 3} fill="#facc15" fontSize="8" fontFamily="monospace" fontWeight="bold">
                            {formatCompact(maxV - ((hover3.y - padT) / plotH) * totR)}
                          </text>
                          <text x={padL + 4} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(c.bars[hover3.idx].openTime)}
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

                return (
                  <div className="flex flex-col rounded-xl border border-border bg-transparent p-3">
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="font-bold text-primary">4. LỰC NÉN TACHYON & RADAR</span>
                      <span className={`font-mono font-bold ${toneTextClass(c.aiVerdict.tone)}`}>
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
                        if (sx < padL || sx > W - padR || sy < padT || sy > H - padB) return setHover4(null);
                        const idx = Math.max(0, Math.min(vals.length - 1, Math.floor((sx - padL) / stepX)));
                        setHover4({ x: padL + (idx + 0.5) * stepX, y: sy, idx });
                      }}
                      onMouseLeave={() => setHover4(null)}
                    >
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
                      <text x={W - padR + 4} y={yOf(c.cumForceNow) + 3} fill="#facc15" fontSize="8.5" fontFamily="monospace">
                        {c.cumForceNow.toFixed(1)}
                      </text>
                      {hover4 && c.bars[hover4.idx] && (
                        <g pointerEvents="none">
                          <line x1={hover4.x} y1={padT} x2={hover4.x} y2={H - padB} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <line x1={padL} y1={hover4.y} x2={W - padR} y2={hover4.y} stroke="rgba(148,163,184,0.5)" strokeDasharray="3 3" />
                          <text x={padL + 4} y={padT + 10} fill="#f8fafc" fontSize="8" fontFamily="monospace">
                            {formatTs(c.bars[hover4.idx].openTime)} • F: {(vals[hover4.idx] ?? 0).toFixed(1)}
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
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">Đòn bẩy (Leverage)</span>
                  <span className="font-mono font-bold text-primary">{leverage}x</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={20}
                  value={leverage}
                  onChange={(e) => setLeverage(Number(e.target.value))}
                  className="w-full accent-primary"
                />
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
                    {formatPrice(preTrade.liqEst)} / ${preTrade.estFee.toFixed(2)}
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
                {preTrade.liqInsideSl && (
                  <div className="text-[10px] text-amber-400">
                    Cảnh báo: Đòn bẩy cao khiến giá thanh lý nằm trong vùng SL!
                  </div>
                )}
              </div>

              {/* 2 Nút MUA / LONG và BÁN / SHORT */}
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  disabled={submitting || qtyVal <= 0 || preTrade.belowMin || preTrade.overMargin}
                  onClick={() => void submitManual("LONG")}
                  className="rounded-lg border border-emerald-500/60 bg-emerald-500/15 py-2.5 text-xs font-extrabold text-emerald-400 transition hover:bg-emerald-500/25 disabled:opacity-40"
                >
                  MUA / LONG
                </button>
                <button
                  type="button"
                  disabled={submitting || qtyVal <= 0 || preTrade.belowMin || preTrade.overMargin}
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
