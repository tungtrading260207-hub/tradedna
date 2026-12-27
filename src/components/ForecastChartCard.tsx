import React from "react";
import type { LocalAiVerdict } from "../core/localAiMatrix";

export interface ChartBar {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  highBand?: number;
  lowBand?: number;
}

export interface TimeframeSeries {
  interval: "1d" | "1h" | "5m";
  summary: {
    bias: "LONG" | "SHORT" | "NEUTRAL";
    probability: number;
    expectedReturnPct: number;
    regime: string;
  } | null;
  pocPrice?: number;
  waveBasisMtf?: number;
  basis26?: number[];
  volMa26?: number[];
  historyBars: ChartBar[];
  projectedBars: ChartBar[];
}

export interface SymbolChartsBundle {
  symbol: string;
  lastPrice: number;
  direction: "LONG" | "SHORT" | "NEUTRAL";
  suggestedEntry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit3: number;
  timeframes: {
    d1: TimeframeSeries;
    h1: TimeframeSeries;
    m5: TimeframeSeries;
  };
}

interface SingleChartProps {
  title: string;
  series: TimeframeSeries;
  livePrice?: number;
  levels: {
    entry: number;
    sl: number;
    tp1: number;
    tp3: number;
    showLevels: boolean;
  };
}

function formatCompactVol(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toFixed(0);
}

function SingleTimeframeChart({ title, series, livePrice, levels }: SingleChartProps) {
  const [hover, setHover] = React.useState<{ x: number; y: number; barIdx: number } | null>(null);
  const allBars = [...series.historyBars, ...series.projectedBars];
  const width = 460;
  const height = 192;
  const padTop = 8;
  const padBottom = 6;
  const padLeft = 8;
  const padRight = 64;
  const plotW = width - padLeft - padRight;
  const priceH = 122;
  const volGap = 10;
  const volTop = padTop + priceH + volGap;
  const volH = height - volTop - padBottom;
  const plotH = priceH;

  const summary = series.summary;
  const biasColor =
    summary?.bias === "LONG"
      ? "text-emerald-400"
      : summary?.bias === "SHORT"
      ? "text-rose-400"
      : "text-muted-foreground";

  if (allBars.length === 0) {
    return (
      <div className="flex h-48 flex-col rounded-xl border border-border bg-transparent p-2.5">
        <div className="mb-2 flex items-center justify-between text-xs">
          <span className="font-bold text-primary">{title}</span>
          <span className="text-[11px] text-amber-400">Đang đồng bộ nến...</span>
        </div>
        <div className="flex flex-1 items-center justify-center text-center text-[11px] text-muted-foreground">
          Đang tải nến khung này từ Binance Futures...
        </div>
      </div>
    );
  }

  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of allBars) {
    const lo = b.lowBand !== undefined ? Math.min(b.low, b.lowBand) : b.low;
    const hi = b.highBand !== undefined ? Math.max(b.high, b.highBand) : b.high;
    if (lo < minP) minP = lo;
    if (hi > maxP) maxP = hi;
  }

  for (const bVal of series.basis26 ?? []) {
    if (bVal > 0 && Number.isFinite(bVal)) {
      if (bVal < minP) minP = bVal;
      if (bVal > maxP) maxP = bVal;
    }
  }

  if (levels.showLevels) {
    for (const lv of [levels.entry, levels.sl, levels.tp1, levels.tp3]) {
      if (lv > 0 && Number.isFinite(lv)) {
        if (lv < minP) minP = lv;
        if (lv > maxP) maxP = lv;
      }
    }
  }

  const range = maxP - minP || maxP * 0.02 || 1;
  minP -= range * 0.06;
  maxP += range * 0.06;
  const totalRange = maxP - minP;

  const yOf = (p: number) => padTop + ((maxP - p) / totalRange) * plotH;
  const stepX = plotW / Math.max(1, allBars.length);
  const candleW = Math.max(2, Math.min(6.5, stepX * 0.62));
  const splitIndex = series.historyBars.length;
  const splitX = padLeft + splitIndex * stepX;

  // Vùng mây HighBand / LowBand của ChronoFractal (Polygon)
  let bandPolygonPoints = "";
  if (series.projectedBars.length > 1) {
    const upperPts = series.projectedBars.map((b, idx) => {
      const x = padLeft + (splitIndex + idx + 0.5) * stepX;
      const y = yOf(b.highBand ?? b.high);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const lowerPts = [...series.projectedBars].reverse().map((b, revIdx) => {
      const idx = series.projectedBars.length - 1 - revIdx;
      const x = padLeft + (splitIndex + idx + 0.5) * stepX;
      const y = yOf(b.lowBand ?? b.low);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    bandPolygonPoints = [...upperPts, ...lowerPts].join(" ");
  }

  // Đường Trục Sóng Basis 26 (Donchian Midpoint chuẩn mrtungdna)
  const basisPath = (series.basis26 ?? [])
    .map((val, idx) => {
      if (!val || !Number.isFinite(val)) return "";
      const x = padLeft + (idx + 0.5) * stepX;
      const y = yOf(val);
      return `${idx === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .filter(Boolean)
    .join(" ");

  const projPath = series.projectedBars
    .map((b, idx) => {
      const x = padLeft + (splitIndex + idx + 0.5) * stepX;
      const y = yOf(b.close);
      return `${idx === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");

  // Tính thang đo cho Sub-chart Volume + Đường chỉ vàng MA26
  let maxVol = 0;
  for (const b of allBars) {
    if ((b.volume ?? 0) > maxVol) maxVol = b.volume ?? 0;
  }
  for (const m of series.volMa26 ?? []) {
    if (m > maxVol) maxVol = m;
  }
  if (maxVol <= 0) maxVol = 1;
  const yVol = (v: number) => volTop + volH - (Math.max(0, v) / maxVol) * volH;

  const volMa26Path = (series.volMa26 ?? [])
    .map((val, idx) => {
      if (!Number.isFinite(val)) return "";
      const x = padLeft + (idx + 0.5) * stepX;
      const y = yVol(val);
      return `${idx === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .filter(Boolean)
    .join(" ");

  const formatP = (v: number) => {
    if (v >= 1000) return v.toFixed(1);
    if (v >= 10) return v.toFixed(2);
    if (v >= 0.1) return v.toFixed(4);
    return v.toPrecision(4);
  };

  const mtf144InView =
    series.waveBasisMtf !== undefined &&
    series.waveBasisMtf >= minP &&
    series.waveBasisMtf <= maxP;

  const lastHistBar = series.historyBars[series.historyBars.length - 1];
  const lastHistVol = lastHistBar?.volume ?? 0;
  const lastHistMa26 = series.volMa26?.[series.historyBars.length - 1] ?? 0;
  const volRatio = lastHistMa26 > 0 ? lastHistVol / lastHistMa26 : 0;
  const refLivePrice =
    livePrice && livePrice > 0 ? livePrice : lastHistBar?.close ?? 0;
  const liveInView = refLivePrice >= minP && refLivePrice <= maxP;

  const hoverBar = hover ? allBars[hover.barIdx] : null;
  const hoverPrice = hover ? maxP - ((hover.y - padTop) / plotH) * totalRange : 0;
  const hoverIsProjected = hover ? hover.barIdx >= series.historyBars.length : false;
  const formatBarTime = (ts: number) => {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    return `${hh}:${mm} ${dd}/${mo}`;
  };

  return (
    <div className="flex flex-col rounded-xl border border-border bg-transparent p-2.5">
      <div className="mb-1 flex items-center justify-between text-[11px]">
        <span className="font-bold tracking-wide text-primary">{title}</span>
        {summary ? (
          <span className={`font-mono text-[10px] font-bold ${biasColor}`}>
            {summary.bias} • {summary.probability}% ({summary.expectedReturnPct >= 0 ? "+" : ""}
            {summary.expectedReturnPct}%)
          </span>
        ) : (
          <span className="text-[10px] text-muted-foreground">Đang tính...</span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-40 w-full cursor-crosshair select-none"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          const sx = ((e.clientX - rect.left) / rect.width) * width;
          const sy = ((e.clientY - rect.top) / rect.height) * height;
          if (sx < padLeft || sx > width - padRight || sy < padTop || sy > padTop + plotH) {
            setHover(null);
            return;
          }
          const idx = Math.max(
            0,
            Math.min(allBars.length - 1, Math.floor((sx - padLeft) / stepX))
          );
          setHover({ x: padLeft + (idx + 0.5) * stepX, y: sy, barIdx: idx });
        }}
        onMouseLeave={() => setHover(null)}
      >
        {/* Đường lưới ngang */}
        {[0.2, 0.5, 0.8].map((r) => {
          const y = padTop + plotH * r;
          const p = maxP - totalRange * r;
          return (
            <g key={r}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="hsl(222 20% 15%)"
                strokeDasharray="3 4"
                strokeWidth="1"
              />
              <text x={width - padRight + 5} y={y + 3} fill="hsl(220 15% 58%)" fontSize="9" fontFamily="monospace">
                {formatP(p)}
              </text>
            </g>
          );
        })}

        {/* Vùng nền & Mây High/Low Band Dự phóng */}
        {series.projectedBars.length > 0 && (
          <>
            <rect
              x={splitX}
              y={padTop}
              width={Math.max(0, width - padRight - splitX)}
              height={plotH}
              fill="hsl(51 100% 50% / 0.035)"
            />
            {bandPolygonPoints && (
              <polygon points={bandPolygonPoints} fill="hsl(51 100% 50% / 0.14)" />
            )}
            <line
              x1={splitX}
              y1={padTop}
              x2={splitX}
              y2={padTop + plotH}
              stroke="hsl(51 100% 50% / 0.45)"
              strokeDasharray="4 4"
              strokeWidth="1"
            />
          </>
        )}

        {/* Đường Tím Trục MTF 144 */}
        {mtf144InView && series.waveBasisMtf && (
          <line
            x1={padLeft}
            y1={yOf(series.waveBasisMtf)}
            x2={width - padRight}
            y2={yOf(series.waveBasisMtf)}
            stroke="#c084fc"
            strokeDasharray="5 3"
            strokeWidth="1.1"
            opacity="0.75"
          />
        )}

        {/* Các đường Entry / SL / TP */}
        {levels.showLevels && (
          <>
            <line
              x1={padLeft}
              y1={yOf(levels.tp3)}
              x2={width - padRight}
              y2={yOf(levels.tp3)}
              stroke="#34d399"
              strokeDasharray="4 3"
              strokeWidth="1"
              opacity="0.8"
            />
            <line
              x1={padLeft}
              y1={yOf(levels.entry)}
              x2={width - padRight}
              y2={yOf(levels.entry)}
              stroke="#38bdf8"
              strokeDasharray="2 2"
              strokeWidth="1"
              opacity="0.85"
            />
            <line
              x1={padLeft}
              y1={yOf(levels.sl)}
              x2={width - padRight}
              y2={yOf(levels.sl)}
              stroke="#f43f5e"
              strokeDasharray="4 3"
              strokeWidth="1"
              opacity="0.85"
            />
          </>
        )}

        {/* Nến lịch sử */}
        {series.historyBars.map((b, i) => {
          const cx = padLeft + (i + 0.5) * stepX;
          const up = b.close >= b.open;
          const color = up ? "#22c55e" : "#ef4444";
          const top = yOf(Math.max(b.open, b.close));
          const bot = yOf(Math.min(b.open, b.close));
          return (
            <g key={`h-${b.openTime}-${i}`}>
              <line x1={cx} y1={yOf(b.high)} x2={cx} y2={yOf(b.low)} stroke={color} strokeWidth="1" />
              <rect
                x={cx - candleW / 2}
                y={top}
                width={candleW}
                height={Math.max(1.5, bot - top)}
                fill={color}
                rx="0.5"
              />
            </g>
          );
        })}

        {/* Nến Ghost dự phóng tương lai (Vàng Kim chuẩn ChronoFractal) */}
        {series.projectedBars.map((b, i) => {
          const cx = padLeft + (splitIndex + i + 0.5) * stepX;
          const up = b.close >= b.open;
          const strokeColor = "#fbbf24";
          const fillColor = up ? "rgba(250, 204, 21, 0.55)" : "rgba(245, 158, 11, 0.18)";
          const top = yOf(Math.max(b.open, b.close));
          const bot = yOf(Math.min(b.open, b.close));
          return (
            <g key={`p-${b.openTime}-${i}`}>
              <line x1={cx} y1={yOf(b.high)} x2={cx} y2={yOf(b.low)} stroke={strokeColor} strokeWidth="1" />
              <rect
                x={cx - candleW / 2}
                y={top}
                width={candleW}
                height={Math.max(1.5, bot - top)}
                fill={fillColor}
                stroke={strokeColor}
                strokeWidth="0.9"
                rx="0.5"
              />
            </g>
          );
        })}

        {/* Đường Trục Sóng Basis 26 */}
        {basisPath && (
          <path d={basisPath} fill="none" stroke="#fb923c" strokeWidth="1.25" opacity="0.8" />
        )}

        {/* Đường dự phóng nối tâm */}
        {projPath && (
          <path d={projPath} fill="none" stroke="#fef08a" strokeWidth="1.15" strokeDasharray="3 2" opacity="0.9" />
        )}

        {/* Đường ngang mốc Giá hiện tại */}
        {liveInView && (
          <g>
            <line
              x1={padLeft}
              y1={yOf(refLivePrice)}
              x2={width - padRight}
              y2={yOf(refLivePrice)}
              stroke="#e2e8f0"
              strokeDasharray="2 2"
              strokeWidth="0.9"
              opacity="0.7"
            />
            <rect
              x={width - padRight + 2}
              y={yOf(refLivePrice) - 6}
              width={58}
              height={12}
              rx={2}
              fill="rgba(226, 232, 240, 0.16)"
              stroke="rgba(226, 232, 240, 0.5)"
              strokeWidth="0.6"
            />
            <text
              x={width - padRight + 5}
              y={yOf(refLivePrice) + 3}
              fill="#f8fafc"
              fontSize="8.5"
              fontFamily="monospace"
              fontWeight="bold"
            >
              {formatP(refLivePrice)}
            </text>
          </g>
        )}

        {/* Sub-chart Volume & Chỉ vàng MA26 */}
        <line x1={padLeft} y1={volTop - 4} x2={width - padRight} y2={volTop - 4} stroke="hsl(222 20% 15%)" strokeWidth="1" />
        <text x={width - padRight + 5} y={volTop + 8} fill="#facc15" fontSize="8.5" fontFamily="monospace">
          VOL MA26
        </text>
        <text x={width - padRight + 5} y={volTop + 19} fill="hsl(220 15% 78%)" fontSize="8" fontFamily="monospace">
          V: {formatCompactVol(lastHistVol)}
        </text>
        <text x={width - padRight + 5} y={volTop + 29} fill="hsl(220 15% 58%)" fontSize="7.8" fontFamily="monospace">
          M: {formatCompactVol(lastHistMa26)}
        </text>
        {volRatio > 0 && (
          <text x={width - padRight + 5} y={volTop + 39} fill="#facc15" fontSize="7.8" fontFamily="monospace">
            R: {volRatio.toFixed(1)}x
          </text>
        )}
        {series.historyBars.map((b, i) => {
          const v = b.volume ?? 0;
          const cx = padLeft + (i + 0.5) * stepX;
          const up = b.close >= b.open;
          const barTop = yVol(v);
          return (
            <rect
              key={`vh-${b.openTime}-${i}`}
              x={cx - candleW / 2}
              y={barTop}
              width={candleW}
              height={Math.max(1, volTop + volH - barTop)}
              fill={up ? "rgba(34, 197, 94, 0.45)" : "rgba(239, 68, 68, 0.45)"}
            />
          );
        })}
        {series.projectedBars.map((b, i) => {
          const v = b.volume ?? 0;
          const cx = padLeft + (splitIndex + i + 0.5) * stepX;
          const barTop = yVol(v);
          return (
            <rect
              key={`vp-${b.openTime}-${i}`}
              x={cx - candleW / 2}
              y={barTop}
              width={candleW}
              height={Math.max(1, volTop + volH - barTop)}
              fill="rgba(250, 204, 21, 0.25)"
            />
          );
        })}
        {volMa26Path && (
          <path d={volMa26Path} fill="none" stroke="#facc15" strokeWidth="0.65" opacity="0.85" />
        )}

        {/* Trục chữ thập tương tác (Crosshair) */}
        {hover && hoverBar && (
          <g pointerEvents="none">
            <line
              x1={hover.x}
              y1={padTop}
              x2={hover.x}
              y2={volTop + volH}
              stroke="rgba(148, 163, 184, 0.55)"
              strokeDasharray="3 3"
              strokeWidth="0.9"
            />
            <line
              x1={padLeft}
              y1={hover.y}
              x2={width - padRight}
              y2={hover.y}
              stroke="rgba(148, 163, 184, 0.55)"
              strokeDasharray="3 3"
              strokeWidth="0.9"
            />
            <rect
              x={width - padRight + 2}
              y={hover.y - 6}
              width={58}
              height={12}
              rx={2}
              fill="rgba(250, 204, 21, 0.9)"
            />
            <text
              x={width - padRight + 5}
              y={hover.y + 3}
              fill="#090d16"
              fontSize="8.5"
              fontFamily="monospace"
              fontWeight="bold"
            >
              {formatP(hoverPrice)}
            </text>
            <rect
              x={padLeft + 2}
              y={padTop + 1}
              width={hoverIsProjected ? 136 : 90}
              height={13}
              rx={2}
              fill="rgba(15, 23, 42, 0.85)"
              stroke="rgba(148, 163, 184, 0.4)"
              strokeWidth="0.6"
            />
            <text
              x={padLeft + 6}
              y={padTop + 10}
              fill="#f8fafc"
              fontSize="8"
              fontFamily="monospace"
            >
              {formatBarTime(hoverBar.openTime)}
              {hoverIsProjected ? " (Dự phóng)" : ""}
            </text>
          </g>
        )}
      </svg>

      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-1.5 font-mono text-[10px]">
        {levels.showLevels ? (
          <>
            <span className="text-sky-400">E: {formatP(levels.entry)}</span>
            <span className="text-rose-400">SL: {formatP(levels.sl)}</span>
            <span className="text-emerald-400">TP1: {formatP(levels.tp1)}</span>
            <span className="text-primary">TP3: {formatP(levels.tp3)}</span>
          </>
        ) : (
          <span className="text-muted-foreground">
            Basis 26 (Cam) {mtf144InView ? "• MTF 144 (Tím)" : ""} • Mây Dự phóng (Vàng)
          </span>
        )}
      </div>
    </div>
  );
}

export const ForecastChartRow: React.FC<{
  bundle: SymbolChartsBundle | null;
  livePrice?: number;
  aiVerdict?: LocalAiVerdict | null;
}> = ({ bundle, livePrice, aiVerdict }) => {
  if (!bundle) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-transparent p-6 text-center text-xs text-muted-foreground">
        Nhấn vào bất kỳ mã nào trong bảng bên dưới để xem trực quan 3 biểu đồ dự phóng (1D | 1H | 5M).
      </div>
    );
  }

  const displayPrice = livePrice && livePrice > 0 ? livePrice : bundle.lastPrice;
  const levels = {
    entry: bundle.suggestedEntry,
    sl: bundle.stopLoss,
    tp1: bundle.takeProfit1,
    tp3: bundle.takeProfit3,
    showLevels: bundle.direction !== "NEUTRAL",
  };

  const toneColor =
    aiVerdict?.tone === "BULLISH"
      ? "text-emerald-400"
      : aiVerdict?.tone === "BEARISH"
      ? "text-rose-400"
      : aiVerdict?.tone === "DANGER"
      ? "text-rose-400"
      : aiVerdict?.tone === "CAUTION"
      ? "text-amber-400"
      : "text-sky-400";

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2.5">
          <span className="font-mono text-sm font-extrabold text-primary">{bundle.symbol}</span>
          <span className="font-mono text-foreground">• Giá: {displayPrice}</span>
          <span
            className={`font-bold ${
              bundle.direction === "LONG"
                ? "text-emerald-400"
                : bundle.direction === "SHORT"
                ? "text-rose-400"
                : "text-muted-foreground"
            }`}
          >
            ({bundle.direction})
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-muted-foreground">
          <span>
            <span className="text-orange-400">― Basis26</span>
          </span>
          <span>
            <span className="text-purple-400">┄ MTF144</span>
          </span>
          <span>
            <span className="text-sky-400">┄ Entry</span>
          </span>
          <span>
            <span className="text-rose-400">┄ SL</span>
          </span>
          <span>
            <span className="text-emerald-400">┄ TP3</span>
          </span>
          <span>
            <span className="text-slate-200">⋯ Giá live</span>
          </span>
          <span>
            <span className="text-primary">┆ Hiện tại / Mây Dự phóng</span>
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <SingleTimeframeChart
          title="KHUNG 1D — XU HƯỚNG GỐC"
          series={bundle.timeframes.d1}
          livePrice={displayPrice}
          levels={{ ...levels, showLevels: false }}
        />
        <SingleTimeframeChart
          title="KHUNG 1H — CẤU TRÚC KÈO"
          series={bundle.timeframes.h1}
          livePrice={displayPrice}
          levels={levels}
        />
        <SingleTimeframeChart
          title="KHUNG 5M — ĐIỂM BÓP CÒ"
          series={bundle.timeframes.m5}
          livePrice={displayPrice}
          levels={levels}
        />
      </div>

      {/* Dòng nhận định AI Local + Ma trận Tình huống (nền trong suốt, đổi màu chữ động) */}
      {aiVerdict && (
        <div className="rounded-xl border border-primary/30 bg-transparent px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="rounded border border-primary/40 bg-transparent px-1.5 py-0.5 font-mono text-[10px] font-bold text-primary">
                AI LOCAL • {aiVerdict.code}
              </span>
              <span className={`font-bold ${toneColor}`}>{aiVerdict.headline}</span>
            </div>
            {aiVerdict.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 font-mono text-[10px] text-sky-400">
                {aiVerdict.tags.map((t) => (
                  <span key={t} className="rounded border border-border px-1.5 py-0.5">
                    {t}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="text-muted-foreground">{aiVerdict.detail}</span>
            <span className="font-semibold text-primary">Hành động: {aiVerdict.actionPlan}</span>
          </div>
        </div>
      )}
    </div>
  );
};
