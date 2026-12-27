import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

declare global {
  interface Window {
    TradingView?: {
      widget: new (config: Record<string, unknown>) => unknown;
    };
  }
}

interface TradingViewChartPageProps {
  tradableSymbols: string[];
  openSymbols: string[];
  defaultSymbol?: string;
}

type TvInterval = "5" | "15" | "60" | "240" | "D";

const TV_INTERVALS: Array<{ value: TvInterval; label: string }> = [
  { value: "5", label: "5M" },
  { value: "15", label: "15M" },
  { value: "60", label: "1H" },
  { value: "240", label: "4H" },
  { value: "D", label: "1D" },
];

let tvScriptPromise: Promise<void> | null = null;

function loadTradingViewScript(timeoutMs = 10_000): Promise<void> {
  if (typeof window !== "undefined" && window.TradingView?.widget) {
    return Promise.resolve();
  }
  if (tvScriptPromise) return tvScriptPromise;

  tvScriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-tv-widget="true"]');
    const timer = window.setTimeout(() => {
      tvScriptPromise = null;
      reject(new Error("Quá thời gian kết nối máy chủ TradingView (10s)."));
    }, timeoutMs);

    const onReady = () => {
      window.clearTimeout(timer);
      if (window.TradingView?.widget) {
        resolve();
      } else {
        tvScriptPromise = null;
        reject(new Error("Không khởi tạo được TradingView.widget."));
      }
    };

    const onError = () => {
      window.clearTimeout(timer);
      tvScriptPromise = null;
      reject(new Error("Không thể tải script TradingView (kiểm tra kết nối Internet)."));
    };

    if (existing) {
      existing.addEventListener("load", onReady, { once: true });
      existing.addEventListener("error", onError, { once: true });
      return;
    }

    const script = document.createElement("script");
    script.src = "https://s3.tradingview.com/tv.js";
    script.type = "text/javascript";
    script.async = true;
    script.dataset.tvWidget = "true";
    script.onload = onReady;
    script.onerror = onError;
    document.head.appendChild(script);
  });

  return tvScriptPromise;
}

export const TradingViewChartPage: React.FC<TradingViewChartPageProps> = ({
  tradableSymbols,
  openSymbols,
  defaultSymbol = "BTCUSDT",
}) => {
  const containerId = useId().replace(/:/g, "_");
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [symbolInput, setSymbolInput] = useState<string>(defaultSymbol);
  const [activeSymbol, setActiveSymbol] = useState<string>(defaultSymbol);
  const [marketType, setMarketType] = useState<"PERP" | "SPOT">("PERP");
  const [interval, setInterval] = useState<TvInterval>("60");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const tvSymbol = useMemo(() => {
    const clean = activeSymbol.trim().toUpperCase() || "BTCUSDT";
    return marketType === "PERP" ? `BINANCE:${clean}.P` : `BINANCE:${clean}`;
  }, [activeSymbol, marketType]);

  const applySymbol = (raw: string) => {
    let sym = raw.trim().toUpperCase();
    if (!sym) return;
    if (!sym.endsWith("USDT") && tradableSymbols.includes(`${sym}USDT`)) {
      sym = `${sym}USDT`;
    } else if (!sym.endsWith("USDT") && tradableSymbols.length === 0) {
      sym = `${sym}USDT`;
    }
    setSymbolInput(sym);
    setActiveSymbol(sym);
  };

  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    setErrorMsg(null);

    const mountWidget = async () => {
      try {
        await loadTradingViewScript(10_000);
        if (cancelled) return;
        const el = containerRef.current;
        if (!el || !window.TradingView?.widget) {
          throw new Error("Container TradingView chưa sẵn sàng.");
        }
        el.innerHTML = "";
        new window.TradingView.widget({
          autosize: true,
          symbol: tvSymbol,
          interval,
          timezone: "Asia/Ho_Chi_Minh",
          theme: "dark",
          style: "1",
          locale: "vi_VN",
          toolbar_bg: "#090d16",
          backgroundColor: "#090d16",
          gridColor: "rgba(148, 163, 184, 0.08)",
          enable_publishing: false,
          allow_symbol_change: true,
          hide_top_toolbar: false,
          hide_side_toolbar: false,
          hide_legend: false,
          hide_volume: false,
          save_image: true,
          withdateranges: true,
          details: false,
          hotlist: false,
          calendar: false,
          studies: [
            "BB@tv-basicstudies",
            "Volume@tv-basicstudies",
            "RSI@tv-basicstudies",
          ],
          container_id: containerId,
        });
        if (!cancelled) setStatus("ready");
      } catch (err) {
        if (!cancelled) {
          setStatus("error");
          setErrorMsg(err instanceof Error ? err.message : "Lỗi tải TradingView.");
        }
      }
    };

    void mountWidget();

    return () => {
      cancelled = true;
      if (containerRef.current) {
        containerRef.current.innerHTML = "";
      }
    };
  }, [tvSymbol, interval, reloadNonce, containerId]);

  return (
    <div className="flex h-[calc(100vh-118px)] min-h-[620px] flex-col gap-3">
      {/* Thanh điều khiển TradingView gọn phía trên */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-transparent px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              applySymbol(symbolInput);
            }}
            className="flex items-center gap-1.5"
          >
            <input
              list="tv-all-symbols"
              value={symbolInput}
              onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
              placeholder="Gõ mã (VD: BTCUSDT)..."
              className="w-36 rounded-lg border border-border bg-input px-3 py-1.5 font-mono text-xs font-bold text-primary focus:border-primary focus:outline-none"
            />
            <datalist id="tv-all-symbols">
              {tradableSymbols.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <button
              type="submit"
              className="rounded-lg bg-gradient-gold px-3 py-1.5 text-xs font-bold text-primary-foreground transition hover:opacity-90"
            >
              Mở Biểu đồ
            </button>
          </form>

          {/* Chế độ Hợp đồng Perpetual (.P) hoặc Spot */}
          <div className="flex items-center gap-1 rounded-lg border border-border p-0.5 font-mono text-[11px]">
            <button
              type="button"
              onClick={() => setMarketType("PERP")}
              className={`rounded px-2 py-1 font-bold transition ${
                marketType === "PERP" ? "bg-primary/20 text-primary" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Perp (.P)
            </button>
            <button
              type="button"
              onClick={() => setMarketType("SPOT")}
              className={`rounded px-2 py-1 font-bold transition ${
                marketType === "SPOT" ? "bg-primary/20 text-primary" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Spot
            </button>
          </div>

          {/* Khung thời gian nhanh */}
          <div className="flex items-center gap-1 rounded-lg border border-border p-0.5 font-mono text-[11px]">
            {TV_INTERVALS.map((tf) => (
              <button
                key={tf.value}
                type="button"
                onClick={() => setInterval(tf.value)}
                className={`rounded px-2 py-1 font-bold transition ${
                  interval === tf.value
                    ? "bg-primary/20 text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>

          {/* Chọn nhanh mã đang có lệnh mở */}
          {openSymbols.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-[10px]">
              <span className="text-muted-foreground">Đang đánh:</span>
              {openSymbols.slice(0, 6).map((sym) => (
                <button
                  key={`tv-open-${sym}`}
                  type="button"
                  onClick={() => applySymbol(sym)}
                  className={`rounded border px-2 py-0.5 font-mono font-bold transition ${
                    activeSymbol === sym
                      ? "border-primary text-primary"
                      : "border-border text-sky-400 hover:border-primary/60"
                  }`}
                >
                  {sym.replace("USDT", "")}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 font-mono text-[11px]">
          <span className="text-muted-foreground">
            Chỉ báo sẵn: <span className="text-sky-400">BB</span> • <span className="text-emerald-400">VOL</span> •{" "}
            <span className="text-amber-400">RSI</span>
          </span>
          <span className="text-muted-foreground">{tvSymbol}</span>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-foreground transition hover:border-primary hover:text-primary"
          >
            <RefreshCw className="h-3 w-3" />
            <span>Làm mới</span>
          </button>
        </div>
      </div>

      {/* Khung TradingView Full-Height */}
      <div className="relative flex-1 overflow-hidden rounded-xl border border-border bg-[#090d16]">
        {status === "loading" && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[#090d16]/80 text-xs text-primary">
            Đang tải biểu đồ TradingView ({tvSymbol})...
          </div>
        )}
        {status === "error" && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#090d16] p-6 text-center text-xs">
            <div className="font-bold text-rose-400">{errorMsg ?? "Không tải được TradingView Widget."}</div>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="rounded-lg border border-primary/60 px-4 py-1.5 font-bold text-primary hover:bg-primary/15"
            >
              Thử tải lại TradingView
            </button>
          </div>
        )}
        <div id={containerId} ref={containerRef} className="h-full w-full" />
      </div>
    </div>
  );
};
