import { recommendCapitalConfig } from "./capitalAdvisor";
import { evaluateLocalAiMatrix } from "./localAiMatrix";

export interface BrainForecastItem {
  symbol: string;
  sector: string;
  tier: "S-TIER" | "A-TIER" | "WATCH" | "AVOID";
  score: number;
  direction: "LONG" | "SHORT" | "NEUTRAL";
  triggerState: "GOLDEN_TRIGGER" | "WAITING_PULLBACK" | "CHASE_BLOCKED" | "WATCHING";
  triggerReason: string;
  lastPrice: number;
  suggestedEntry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit3: number;
  riskRewardRatio: number;
  effectiveRRAtCurrentPrice: number;
  entryDriftPct: number;
  slDistancePct?: number;
  optimalLeverage: number;
  tf1d: { bias: "LONG" | "SHORT" | "NEUTRAL"; probability: number; expectedReturnPct: number };
  tf1h: { bias: "LONG" | "SHORT" | "NEUTRAL"; probability: number; expectedReturnPct: number };
  tf5m: { bias: "LONG" | "SHORT" | "NEUTRAL"; probability: number; expectedReturnPct: number } | null;
  fundingRatePct: number | null;
  openInterestUsd?: number | null;
  takerBuyPct1h: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
  oiReady?: boolean;
  rsVsBtc24h: number;
  smartBias?: number;
}

export interface BrainMarketContext {
  totalScanned: number;
  passedCount: number;
  rejectedCount: number;
  sectors: Array<{
    sector: string;
    assetCount: number;
    totalQuoteVolume24h: number;
    weightedChange24hPct: number;
    leaderSymbol: string;
    leaderChange24hPct: number;
  }>;
  cleanAssets: Array<{
    symbol: string;
    sector: string;
    lastPrice: number;
    priceChangePercent: number;
    rsVsBtc24h: number;
    quoteVolume24h: number;
    volatility24hPct?: number;
    fundingRatePct: number | null;
    takerBuyPct1h: number | null;
  }>;
}

export interface BrainExecutionContext {
  mode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
  availableBalanceUsdt: number;
  dailyRealizedPnlUsd: number;
  dailyDrawdownPct: number;
  killSwitchActive: boolean;
  maxOpenPositions: number;
  winRatePct: number;
  openOrders: Array<{
    symbol: string;
    side: "LONG" | "SHORT";
    status: "PENDING" | "ACTIVE" | "CLOSED" | "CANCELLED";
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    qty: number;
    leverage: number;
    pnl: number;
  }>;
}

export interface BrainFullContext {
  forecastItems: BrainForecastItem[];
  market: BrainMarketContext | null;
  execution: BrainExecutionContext | null;
  livePrices: Record<string, { p: number; c: number }>;
  selectedSymbol: string | null;
  lastDiscussedSymbol: string | null;
  lastDiscussedSector?: string | null;
  lastIntent?: string | null;
}

export interface BrainReply {
  text: string;
  intent: string;
  resolvedSymbol: string | null;
  resolvedSector: string | null;
  followUpSuggestions: string[];
}

function normalizeVi(input: string): string {
  return (input || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatUsd(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  return `$${n.toFixed(0)}`;
}

function detectMentionedSymbol(normQuery: string, ctx: BrainFullContext): string | null {
  const tokens = normQuery.split(" ").filter((t) => t.length >= 2);
  const allSymbols = new Set<string>();
  for (const it of ctx.forecastItems) allSymbols.add(it.symbol);
  for (const a of ctx.market?.cleanAssets ?? []) allSymbols.add(a.symbol);
  for (const o of ctx.execution?.openOrders ?? []) allSymbols.add(o.symbol);

  // 1. Khớp chính xác mã có USDT hoặc tên base coin
  for (const sym of allSymbols) {
    const lowerSym = sym.toLowerCase();
    const base = lowerSym.endsWith("usdt") ? lowerSym.slice(0, -4) : lowerSym;
    const cleanBase = base.startsWith("1000") ? base.slice(4) : base;
    if (tokens.includes(lowerSym) || tokens.includes(base) || tokens.includes(cleanBase)) {
      return sym;
    }
  }
  return null;
}

/**
 * Trợ lý AI Local MrTung Brain:
 * - Xưng hô thân thiện, sắc bén theo phong cách Lyly (Em / Anh).
 * - Đọc trực tiếp dữ liệu live của TradeDNA để giải đáp tức thì trong 0ms.
 */
interface GlossaryEntry {
  keys: string[];
  term: string;
  category: "Chỉ báo & Dự phóng" | "Quản trị Rủi ro & Lệnh" | "Sàn Binance & Kỹ thuật" | "Vận hành Hệ thống";
  meaning: string;
  usage: string;
}

const GLOSSARY_ENTRIES: GlossaryEntry[] = [
  {
    keys: ["chronofractal", "du phong 30 nen", "may du phong"],
    term: "ChronoFractal (Mây Dự phóng 30 nến)",
    category: "Chỉ báo & Dự phóng",
    meaning: "Thuật toán tìm các mẫu hình giá giống nhau trong lịch sử để vẽ trước đường đi xác suất cao nhất cho 30 nến tiếp theo.",
    usage: "Vùng mây vàng bên phải biểu đồ giúp anh biết giá sắp hướng lên hay xuống và đâu là đỉnh/đáy mục tiêu.",
  },
  {
    keys: ["poc", "point of control"],
    term: "POC (Point of Control)",
    category: "Chỉ báo & Dự phóng",
    meaning: "Mức giá có khối lượng giao dịch lớn nhất (nơi 'cá mập' và đám đông khớp lệnh nhiều nhất) trong vùng quan sát.",
    usage: "POC hoạt động như nam châm hút giá hoặc tường cản cực mạnh. Giá nằm dưới POC dễ bị đè xuống, vượt trên POC dễ bứt phá.",
  },
  {
    keys: ["basis26", "basis 26", "mtf144", "mtf 144", "mtf"],
    term: "Basis 26 & MTF 144",
    category: "Chỉ báo & Dự phóng",
    meaning: "Basis 26 là trục xu hướng trung bình 26 nến hiện tại; MTF 144 (Multi-Timeframe) là trục xu hướng lớn khung 144 nến.",
    usage: "Khi giá và Basis 26 nằm cùng phía với MTF 144 thì xu hướng rất bền, tránh đánh ngược trục MTF 144.",
  },
  {
    keys: ["vwap", "do lech chuan", "2 sigma"],
    term: "VWAP & Dải ±2σ",
    category: "Chỉ báo & Dự phóng",
    meaning: "VWAP là giá trung bình có trọng số theo khối lượng; ±2σ là hai biên co giãn trên/dưới quanh VWAP.",
    usage: "Giá đi quá xa khỏi biên ±2σ thường có nhịp hồi kỹ thuật quay lại trục VWAP.",
  },
  {
    keys: ["cvd", "true cvd", "phan ky cvd", "ca voi", "dau chan"],
    term: "True CVD & Phân kỳ CVD",
    category: "Chỉ báo & Dự phóng",
    meaning: "Đo chênh lệch ròng giữa phe Mua chủ động và Bán chủ động (ai đang thực sự xuống tiền đẩy lệnh Market).",
    usage: "Nếu giá tạo đỉnh cao mới nhưng CVD cắm xuống (Phân kỳ âm ▲▼) → dấu hiệu cá mập đang âm thầm xả hàng.",
  },
  {
    keys: ["tachyon", "signal", "ema9", "radar"],
    term: "Lực nén Tachyon, Signal (EMA9) & Radar",
    category: "Chỉ báo & Dự phóng",
    meaning: "Đo xung lực nén tích lũy của nến và khối lượng; Signal EMA9 là đường trung bình mượt hóa lực nén; Radar là vùng giá mục tiêu lực nén hướng tới.",
    usage: "Cột Tachyon vượt lên trên đường Signal vàng báo hiệu lực đẩy mới đang bùng nổ.",
  },
  {
    keys: ["golden_trigger", "waiting_pullback", "chase_blocked", "s-tier", "a-tier"],
    term: "GOLDEN_TRIGGER / WAITING_PULLBACK / S-TIER",
    category: "Chỉ báo & Dự phóng",
    meaning: "GOLDEN_TRIGGER: Đủ 3 khung 1D-1H-5M + đúng điểm bóp cò (Vào Ngay). WAITING_PULLBACK: 1D/1H đẹp nhưng 5M chưa hồi về (Đặt Limit). S-TIER: Điểm >= 80.",
    usage: "Full-Auto chỉ tự vào lệnh khi đạt GOLDEN_TRIGGER hạng S-TIER hoặc A-TIER.",
  },
  {
    keys: ["regime shield", "regime", "k3", "khoa linh hoat"],
    term: "Regime Shield (Lá chắn Chế độ Thị trường K3)",
    category: "Chỉ báo & Dự phóng",
    meaning: "Bộ lọc K3 phân tầng: khi BTC đi ngang (hiệu suất < 0.15) chỉ khóa mã thường chạy theo BTC, vẫn mở cửa cho Siêu Kèo (x1.5 vốn) và mã tách đàn mạnh (|RS vs BTC| >= 2.5%). Chỉ khóa toàn sàn khi >75% mã nhiễu cực đoan.",
    usage: "Giúp bảo vệ vốn khi thị trường sideway mà không bỏ lỡ các Siêu Kèo hoặc mã tách đàn chạy riêng.",
  },
  {
    keys: ["funding", "funding rate", "short squeeze", "bull trap", "bear trap"],
    term: "Funding Rate & Bẫy Thanh khoản (Bull/Bear Trap)",
    category: "Chỉ báo & Dự phóng",
    meaning: "Funding là phí trả định kỳ mỗi 8h giữa phe Long và Short. Khi Funding quá âm/dương nghĩa là đám đông đang dồn 1 phía, dễ bị quét râu (Trap / Squeeze).",
    usage: "AI cảnh báo FUNDING_TRAP_RISK để anh biết không FOMO quá lớn khi đám đông đang nghiêng 1 chiều.",
  },
  {
    keys: ["rs", "relative strength"],
    term: "RS (Relative Strength vs BTC)",
    category: "Chỉ báo & Dự phóng",
    meaning: "Đo xem đồng coin đó đang khỏe hơn hay yếu hơn Bitcoin trong 24h qua.",
    usage: "Đánh Long ưu tiên mã có RS dương (khỏe hơn BTC); đánh Short ưu tiên mã có RS âm (yếu hơn BTC).",
  },
  {
    keys: ["entry", "sl", "stop loss", "tp", "tp1", "tp2", "tp3", "take profit"],
    term: "Entry / SL (Stop Loss) / TP (Take Profit)",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "Entry: Giá vào lệnh. SL: Mức giá cắt lỗ bắt buộc để khóa rủi ro. TP1/TP2/TP3: Các mốc giá chốt lời mục tiêu.",
    usage: "Mọi lệnh của TradeDNA đều tính khối lượng dựa trên khoảng cách từ Entry tới SL.",
  },
  {
    keys: ["r:r", "rr", "risk reward", "ty le rr"],
    term: "R:R (Risk : Reward)",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "Tỷ lệ giữa số tiền chấp nhận mất nếu sai (1R) và số tiền dự kiến lãi nếu đúng (VD: 1:2 nghĩa là rủi ro 1 đồng để kiếm 2 đồng).",
    usage: "Hệ thống mặc định chỉ lọc các kèo có R:R >= 1:1.5.",
  },
  {
    keys: ["liq", "liquidation", "thanh ly", "liq shield", "ne liq", "sl sat"],
    term: "Liq (Giá Thanh lý) & Lá chắn Liq Shield (+ Né Liq)",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "Liq là mức giá sàn Binance đóng cưỡng bức và mất hết ký quỹ lệnh Isolated. Liq Shield là lá chắn tự động dò vùng quét râu Pivot 1H (±0.5%–1.5%) để nới SL ra sau mép tường thanh khoản (+0.25%), tránh bị quét Stop Hunt.",
    usage: "Hệ thống căn đòn bẩy theo công thức bám sát Entry → SL (đệm 2.0% dự phòng MMR thực tế ~1.5% + phí) để Liq luôn nằm ngay ngoài SL mà không phình ký quỹ. Nếu sàn báo Liq sát SL, bảng Lệnh sẽ gắn badge đỏ SL SÁT/NGOÀI LIQ.",
  },
  {
    keys: ["5 kenh", "kenh", "whale trap", "sweep", "sweep liq", "rs breakout", "sector poc"],
    term: "Kiến trúc Phân tầng 5 Kênh Kèo Vàng",
    category: "Chỉ báo & Dự phóng",
    meaning: "Thay vì ép mọi kèo phải trùng chéo cứng tại 1 điểm, hệ thống phân thành 5 kênh độc lập: (1) Whale Trap (bẫy cá mập/phân kỳ CVD), (2) Sweep Liq (vừa quét râu Pivot 1H + CVD đồng thuận), (3) RS Breakout (tách đàn R-Vol >= 1.25x), (4) Sector POC (ngành dẫn sóng hồi sát POC), (5) Trend (đồng pha 1D + 1H).",
    usage: "Mỗi Kèo Vàng đều hiển thị rõ tên kênh kích hoạt ngay ở cột Trạng thái Thời điểm Vàng để anh biết chính xác bản chất dòng tiền của kèo đó.",
  },
  {
    keys: ["pheu", "60 ma", "5 nguon", "r-vol", "r vol", "open risk", "rui ro treo"],
    term: "Phễu 5 nguồn 60 mã & Rủi ro đang treo (Open Risk)",
    category: "Chỉ báo & Dự phóng",
    meaning: "Phễu chọn Top 60 mã sạch từ 5 nguồn (Đang giữ lệnh + Top Volume + Leader Ngành + RS tách đàn + Funding Extreme/Trades Intensity), đồng thời đôn Top 10 mã xung lực CVD/Tachyon 1H lên luồng 5M. Open Risk là tổng % vốn có thể mất nếu các lệnh chưa dời BE đồng loạt chạm SL.",
    usage: "Giúp tập trung đúng dòng tiền nóng (loại bỏ vùng sideway) và kiểm soát tức thì tổng rủi ro thực tế đang treo trên bảng Lệnh & Quản trị Rủi ro.",
  },
  {
    keys: ["margin", "ky quy", "notional", "quy mo", "leverage", "don bay"],
    term: "Quy mô lệnh (Notional) / Ký quỹ (Margin) / Đòn bẩy (Leverage)",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "Quy mô = Số lượng × Giá (VD: $1,000). Đòn bẩy 10x nghĩa là anh chỉ cần bỏ ra Ký quỹ = $1,000 / 10 = $100 để đánh vị thế $1,000.",
    usage: "Đòn bẩy càng cao thì Ký quỹ bỏ ra càng ít nhưng giá Thanh lý (Liq) càng gần.",
  },
  {
    keys: ["market", "limit"],
    term: "Lệnh MARKET vs LIMIT",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "MARKET là khớp ngay lập tức ở giá thị trường (phí Taker ~0.05%). LIMIT là đặt chờ sẵn tại mức giá đẹp hơn (phí Maker ~0.02%).",
    usage: "Full-Auto dùng MARKET khi chạm GOLDEN_TRIGGER; đặt tay hoặc WAITING_PULLBACK dùng LIMIT.",
  },
  {
    keys: ["isolated", "cross"],
    term: "ISOLATED vs CROSS",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "ISOLATED (Cô lập): Lệnh nào chỉ chịu trách nhiệm trên tiền ký quỹ của lệnh đó. CROSS (Chéo): Dùng toàn bộ ví gồng lỗ cho 1 lệnh.",
    usage: "TradeDNA bắt buộc ép sang ISOLATED trước mọi lệnh LIVE để không bao giờ bị cháy lan cả ví.",
  },
  {
    keys: ["one-way", "one way", "hedge mode", "hedge", "single-asset", "single asset", "multi-assets", "multi asset"],
    term: "One-Way Mode & Single-Asset Mode",
    category: "Sàn Binance & Kỹ thuật",
    meaning: "One-Way (1 chiều): Mỗi mã chỉ giữ Long hoặc Short tại 1 thời điểm (ngược với Hedge Mode 2 chiều). Single-Asset Mode: Chỉ dùng USDT làm ký quỹ độc lập (Multi-Assets Mode sẽ cấm chuyển sang ISOLATED).",
    usage: "TradeDNA yêu cầu bật cả One-Way Mode + Single-Asset Mode và đóng sạch lệnh Cross cũ trên Binance trước khi chạy LIVE.",
  },
  {
    keys: ["kill-switch", "kill switch", "drawdown"],
    term: "Kill-Switch & Drawdown ngày",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "Drawdown là % sụt giảm tài khoản trong ngày. Kill-Switch là cầu dao tự ngắt: nếu lỗ ngày chạm trần (VD: 6%), hệ thống khóa toàn bộ lệnh mới đến hết ngày.",
    usage: "Giúp nhà đầu tư giữ kỷ luật thép, tránh tâm lý 'gỡ gạc' khi gặp ngày thị trường xấu.",
  },
  {
    keys: ["cooldown", "entry drift", "drift"],
    term: "Cooldown 6h & Entry Drift",
    category: "Quản trị Rủi ro & Lệnh",
    meaning: "Cooldown 6h: Sau khi 1 mã vừa cắt lỗ, nghỉ 6 giờ không vào lại chính mã đó. Entry Drift: Độ lệch % giữa giá hiện tại và điểm Entry dự phóng.",
    usage: "Tránh 'trả thù' thị trường trên cùng 1 mã vừa thua và tránh đuổi giá (FOMO) khi giá đã chạy quá xa.",
  },
  {
    keys: ["min_notional", "min notional", "maxqty", "stepsize", "ticksize"],
    term: "MIN_NOTIONAL / maxQty / stepSize",
    category: "Sàn Binance & Kỹ thuật",
    meaning: "Quy chuẩn bắt buộc của sàn Binance cho từng mã: Giá trị tối thiểu ($5–$100), trần khối lượng tối đa (maxQty) và bước nhảy làm tròn (stepSize).",
    usage: "TradeDNA tự động đọc toàn bộ thông số này từ sàn đang kết nối để kẹp khối lượng hợp lệ, tránh lỗi từ chối lệnh.",
  },
  {
    keys: ["paper", "live", "testnet", "dpapi", "algo order", "algo"],
    term: "PAPER / LIVE / Testnet / DPAPI / Algo Order",
    category: "Sàn Binance & Kỹ thuật",
    meaning: "PAPER: Giả lập an toàn trên máy. Testnet/Demo: Đánh tiền ảo lên máy chủ Binance Demo. LIVE: Tiền thật. DPAPI: Két sắt mã hóa API Key theo phần cứng Windows. Algo Order: Chuẩn API mới của Binance cho lệnh SL/TP.",
    usage: "Luôn thử PAPER → Binance Demo trước khi bật LIVE tiền thật.",
  },
  {
    keys: ["full auto", "full-auto", "semi auto", "semi-auto", "tu dong", "ban tu dong"],
    term: "Full-Auto vs Semi-Auto",
    category: "Vận hành Hệ thống",
    meaning: "Full-Auto: Bot tự động quét 24/7, tự bóp cò vào lệnh khi gặp GOLDEN_TRIGGER và tự quản trị đóng/chốt lời. Semi-Auto: Bot chỉ báo kèo để anh tự bấm tay, nhưng vẫn canh SL/TP cho lệnh đã mở.",
    usage: "Người mới nên bật Full-Auto ở PAPER/Demo trước; khi quen rồi mới bật Full-Auto ở LIVE.",
  },
  {
    keys: ["active", "pending", "closed", "cancelled", "trang thai lenh"],
    term: "ACTIVE / PENDING / CLOSED / CANCELLED",
    category: "Vận hành Hệ thống",
    meaning: "ACTIVE: Lệnh đã khớp và đang chạy. PENDING: Lệnh LIMIT đang chờ khớp giá. CLOSED: Lệnh đã đóng và chốt lãi/lỗ. CANCELLED: Lệnh chờ đã hủy trước khi khớp (không mất tiền).",
    usage: "Theo dõi ACTIVE/PENDING ở bảng trên và kiểm tra lịch sử CLOSED/CANCELLED ở bảng dưới tab Lệnh & Quản trị Rủi ro.",
  },
  {
    keys: ["roe", "pnl", "net pnl", "unrealized", "realized"],
    term: "Net PnL & ROE (%)",
    category: "Vận hành Hệ thống",
    meaning: "PnL là số tiền lãi/lỗ tính bằng USD (Net PnL đã trừ phí sàn). ROE (%) là tỷ suất lợi nhuận tính trên số tiền Ký quỹ (Margin) bỏ ra cho lệnh đó.",
    usage: "VD: Bỏ $100 ký quỹ, lãi $25 thì Net PnL = +$25 và ROE = +25%.",
  },
  {
    keys: ["perp", "spot", "perpetual"],
    term: "Perp (.P) vs Spot",
    category: "Vận hành Hệ thống",
    meaning: "Perp (Perpetual Futures): Hợp đồng tương lai vĩnh cửu, cho phép đánh 2 chiều Long/Short và dùng đòn bẩy. Spot: Giao ngay, chỉ mua giá lên 1 chiều.",
    usage: "Động cơ TradeDNA giao dịch chuẩn Perp USDT-M; trang TradingView có nút chuyển nhanh giữa Perp (.P) và Spot.",
  },
  {
    keys: ["reconcile", "reconcilelivestate", "adopt", "doi soat"],
    term: "Reconcile & Adopt (Đối soát 2 chiều)",
    category: "Vận hành Hệ thống",
    meaning: "Cơ chế tự động quét sàn Binance mỗi vài giây để đồng bộ 2 chiều: nếu anh đặt/đóng lệnh từ điện thoại, App tự 'nhận nuôi' (Adopt) hoặc cập nhật trạng thái khớp 100% với sàn.",
    usage: "Đảm bảo App và sàn Binance luôn khớp nhau tuyệt đối kể cả khi tắt app đột ngột hoặc mất điện.",
  },
  {
    keys: ["forecast_flip_exit", "forecast_flat_profit_exit", "earlycut", "thoat som", "het song", "q8"],
    term: "FORECAST_FLIP_EXIT & FORECAST_FLAT_PROFIT_EXIT (Chuẩn Q8)",
    category: "Vận hành Hệ thống",
    meaning: "Cơ chế quản trị lệnh Q8: FLAT_PROFIT_EXIT chốt bảo toàn lãi khi đạt >= 0.35R và dự phóng đi ngang hết sóng; FLIP_EXIT / EarlyCut (-0.45R) cắt sớm trước khi chạm SL cứng nếu dự phóng đảo chiều ngược pha liên tiếp.",
    usage: "Bảo toàn lợi nhuận tới TP3, nâng tỷ lệ vốn 1.5x cho Siêu Kèo và giảm thiểu tổn thất khi thị trường gãy cấu trúc.",
  },
  {
    keys: ["circuit breaker", "cau dao", "system tray", "khay he thong", "uptime"],
    term: "Circuit Breaker & System Tray (Chạy ngầm 24/7)",
    category: "Vận hành Hệ thống",
    meaning: "Circuit Breaker: Cầu dao tự ngắt tạm thời khi API sàn lỗi liên tiếp để bảo vệ máy. System Tray: Bấm dấu X chỉ thu nhỏ app xuống khay hệ thống góc phải Windows để bot tiếp tục chạy 24/7.",
    usage: "Muốn thoát hẳn app, chuột phải icon TradeDNA ở góc dưới phải Windows → chọn Thoát.",
  },
  {
    keys: ["sqlite", "wal", "ringbuffer", "bo nho dem"],
    term: "SQLite WAL & RingBuffer",
    category: "Vận hành Hệ thống",
    meaning: "SQLite WAL: Kho lưu trữ cục bộ an toàn giúp không mất lịch sử lệnh khi mất điện đột ngột. RingBuffer: Bộ nhớ đệm vòng tròn trên RAM giúp tính chỉ báo siêu nhanh mà không bị phình RAM.",
    usage: "Giữ máy chạy mượt 24/7 với mức RAM thấp (~150–250 MB) và bảo toàn dữ liệu tuyệt đối.",
  },
];

function buildLiveDiagnosticSummary(ctx: BrainFullContext): string {
  const ex = ctx.execution;
  const goldenCount = ctx.forecastItems.filter((i) => i.triggerState === "GOLDEN_TRIGGER").length;
  if (!ex) {
    return `• **Trạng thái hệ thống:** Đang đồng bộ dữ liệu thực thi (hiện có ${goldenCount} Kèo Vàng \`GOLDEN_TRIGGER\`).`;
  }
  const issues: string[] = [];
  if (ex.killSwitchActive) {
    issues.push(`🔴 **Kill-Switch đang KHÓA** (lỗ ngày ${ex.dailyDrawdownPct}%), hệ thống cấm mở lệnh mới hôm nay.`);
  }
  if (!ex.autoTradeEnabled) {
    issues.push("🟡 **Full-Auto đang TẮT** (`SEMI-AUTO`), nên app sẽ chỉ báo Kèo Vàng mà không tự bóp cò.");
  }
  if (ex.openOrders.length >= ex.maxOpenPositions) {
    issues.push(`🟡 Đã đầy trần vị thế (**${ex.openOrders.length}/${ex.maxOpenPositions} lệnh**).`);
  }
  if (ex.availableBalanceUsdt < 15) {
    issues.push(`🟡 Số dư khả dụng thấp (**$${ex.availableBalanceUsdt.toFixed(2)}**), có thể bị chặn bởi \`MIN_NOTIONAL\`.`);
  }
  if (ex.autoTradeEnabled && !ex.killSwitchActive && goldenCount > 0 && ex.openOrders.length === 0) {
    issues.push(
      `🟠 Đang bật **${ex.mode} Full-Auto**, có **${goldenCount} Kèo Vàng** nhưng chưa có lệnh mở — khả năng do: \`Regime Shield\` (K3 khóa mã thường khi BTC đi ngang, chỉ mở Siêu Kèo/tách đàn >= 2.5%), Cooldown 6h sau lệnh lỗ, \`Entry Drift\`, hoặc vướng \`maxQty\`/API sàn (xem Nhật ký tại Trung tâm Điều khiển).`
    );
  }
  const header = `• **Chẩn đoán trực tiếp máy anh:** Chế độ **\`${ex.mode}\`** | Full-Auto: **${ex.autoTradeEnabled ? "BẬT" : "TẮT"}** | Khả dụng: **$${ex.availableBalanceUsdt.toFixed(2)}** | Vị thế: **${ex.openOrders.length}/${ex.maxOpenPositions}** | Kèo Vàng: **${goldenCount}**.`;
  return issues.length > 0 ? `${header}\n${issues.map((s) => `• ${s}`).join("\n")}` : header;
}

function formatOiBrainSummary(fc: {
  openInterestUsd?: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
  oiReady?: boolean;
}): string | null {
  const oiUsdText =
    fc.openInterestUsd && fc.openInterestUsd > 0 ? `Tổng OI ${formatUsd(fc.openInterestUsd)}` : null;
  const regimeMap: Record<string, string> = {
    GOM_LONG: "Gom Long",
    GOM_SHORT: "Gom Short",
    SHORT_COVER: "Đóng Short",
    LONG_LIQ: "Xả Long",
    FLAT: "Đi ngang",
  };
  const regimeText = fc.oiRegime ? regimeMap[fc.oiRegime] ?? fc.oiRegime : null;
  const chgText =
    fc.oiChange1hPct !== null && fc.oiChange1hPct !== undefined
      ? `${fc.oiChange1hPct >= 0 ? "+" : ""}${fc.oiChange1hPct.toFixed(1)}%`
      : null;
  const rText =
    fc.rOi1h !== null && fc.rOi1h !== undefined ? `R-OI ${fc.rOi1h.toFixed(2)}x` : null;

  const parts = [
    oiUsdText,
    regimeText ? `Trạng thái **${regimeText}**${chgText ? ` (${chgText})` : ""}` : null,
    rText,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return `${parts.join(" · ")}${fc.oiReady === false ? " *(đang nạp thêm mẫu 15m)*" : ""}`;
}

export function askMrTungBrain(query: string, ctx: BrainFullContext): BrainReply {
  const norm = normalizeVi(query);
  if (!norm) {
    return {
      intent: "EMPTY",
      resolvedSymbol: ctx.lastDiscussedSymbol,
      resolvedSector: ctx.lastDiscussedSector ?? null,
      followUpSuggestions: ["Kèo nào ngon nhất lúc này?", "Kiểm tra các lệnh đang mở"],
      text: "Anh cứ gõ câu hỏi về thị trường, mã coin, hoặc các lệnh đang mở, em sẽ kiểm tra dữ liệu live và báo anh ngay ạ.",
    };
  }

  // 1. Chào hỏi / Danh tính
  if (/^(chao|hi|hello|alo|xin chao|hey)\b/.test(norm) || /(ban la ai|ten gi|mrtung brain)/.test(norm)) {
    return {
      intent: "GREETING",
      resolvedSymbol: ctx.lastDiscussedSymbol,
      resolvedSector: ctx.lastDiscussedSector ?? null,
      followUpSuggestions: [
        "Kèo nào ngon nhất lúc này?",
        "Kiểm tra các lệnh đang mở",
        "Ngành nào đang hút tiền mạnh?",
      ],
      text:
        "Dạ chào anh! Em là **MrTung Brain** — trợ lý phân tích định lượng chạy cục bộ ngay trên máy của anh.\n" +
        "Em theo dõi trực tiếp 3 khung **1D → 1H → 5M**, dòng tiền ngành và trạng thái các lệnh đang mở. Anh muốn em soi kèo nào, kiểm tra lệnh đang giữ hay xem dòng tiền ngành ạ?",
    };
  }

  const explicitSymbol = detectMentionedSymbol(norm, ctx);
  const isGlossaryQuery =
    !explicitSymbol &&
    /(tu dien|thuat ngu|tieng anh|giai nghia|la gi|la sao|nghia la|co nghia|khai niem)/.test(norm);
  const isWhySystemQuestion =
    !explicitSymbol &&
    /(tai sao|vi sao|ly do|sao lai|tu dung|tu nhien|bi lam sao|khong hieu sao)/.test(norm) &&
    !/(con nay|ma nay|no |dong nay|gia tang|gia giam|\bsap\b|bay thanh khoan|can bay)/.test(norm);
  const isSystemOrTroubleshoot =
    !explicitSymbol &&
    (isGlossaryQuery ||
      isWhySystemQuestion ||
      /(khong (tu dong )?(vao|dat|mo|khop) lenh|mat tien|(bi |vi |so du |tien )hut tien|lech so du|treo 35s|websocket|ws-fapi|-4005|-4120|-2015|-2008|-4048|-4061|bao tri|sua loi|tat cuong buc|mat dien|tat app|lay key|tao key|tao api|api key|huong dan|phan tich ma|tradingview|bat dau|nguoi moi|toi uu nhat|van hanh|van khong duoc|van loi|truong hop [1-4]|so [1-4]|buoc [1-5]|networkmenu|chot non|cat non|tu dong dong|tu huy)/.test(
        norm
      ));
  const isDeepDive =
    !explicitSymbol &&
    !isSystemOrTroubleshoot &&
    /(chi tiet|sau hon|tai sao|vi sao|giai thich|cu the|vi du|co bay|thanh khoan|funding|taker|rs )/.test(
      norm
    );
  const isLevel3Tactical =
    !explicitSymbol &&
    !isSystemOrTroubleshoot &&
    /(diem vao|cat lo|chot loi|doi sl|tranh bay|ne bay|quan tri lenh|tp1|tp2|tp3)/.test(norm);
  const isFollowUp =
    !explicitSymbol &&
    (isDeepDive ||
      isLevel3Tactical ||
      /(con nay|ma nay|no |vao duoc|giu hay|nen dong|the nao|sao roi)/.test(norm));
  const targetSymbol = explicitSymbol ?? (isFollowUp ? ctx.lastDiscussedSymbol ?? ctx.selectedSymbol : null);

  // 1.5 Đào sâu chiến thuật Level 2/3 cho mã đang bàn (giống LOCAL_DEEP_DIVE & LOCAL_LEVEL3 của Lyly)
  if (!explicitSymbol && targetSymbol && (isDeepDive || isLevel3Tactical)) {
    const fc = ctx.forecastItems.find((i) => i.symbol === targetSymbol);
    const asset = ctx.market?.cleanAssets.find((a) => a.symbol === targetSymbol);
    const openOrd = ctx.execution?.openOrders.find((o) => o.symbol === targetSymbol);

    if (fc && isLevel3Tactical) {
      const tp2 =
        fc.direction === "LONG"
          ? fc.suggestedEntry + (fc.takeProfit3 - fc.suggestedEntry) * 0.618
          : fc.suggestedEntry - (fc.suggestedEntry - fc.takeProfit3) * 0.618;
      return {
        intent: "SYMBOL_TACTICAL_LEVEL3",
        resolvedSymbol: targetSymbol,
        resolvedSector: fc.sector,
        followUpSuggestions: [
          `Giải thích sâu dòng tiền ${targetSymbol}`,
          "Kiểm tra các lệnh đang mở",
        ],
        text:
          `🎯 **Chiến thuật vào/ra chi tiết cho ${targetSymbol} (${fc.direction} • ${fc.optimalLeverage}x):**\n` +
          `• **Điểm vào tối ưu:** \`${fc.suggestedEntry}\` (đang lệch \`${fc.entryDriftPct}%\` so với giá hiện tại).\n` +
          `• **Cắt lỗ chuẩn (SL):** \`${fc.stopLoss}\` (cách Entry \`${fc.slDistancePct ?? "—"}%\`, đã chừa đệm ATR và cách giá thanh lý tối thiểu \`1.5%\`).\n` +
          `• **Chia tầng chốt lời:** Chốt 40% tại **TP1** \`${fc.takeProfit1}\` và **dời SL về hòa vốn**; chốt 30% tại **TP2** \`${tp2.toPrecision(5)}\`; gồng 30% còn lại tới **TP3** \`${fc.takeProfit3}\` (R:R **1:${fc.riskRewardRatio}**).` +
          (openOrd ? `\n• *Lưu ý vị thế đang giữ:* PnL hiện tại **${openOrd.pnl >= 0 ? "+" : ""}$${openOrd.pnl.toFixed(2)}**.` : ""),
      };
    }

    if (fc && isDeepDive) {
      const fundingNote =
        fc.fundingRatePct === null
          ? "Chưa có"
          : fc.fundingRatePct >= 0.03
          ? `**+${fc.fundingRatePct.toFixed(4)}%** (hơi nóng phía Long, đề phòng quét râu)`
          : fc.fundingRatePct <= -0.03
          ? `**${fc.fundingRatePct.toFixed(4)}%** (nghiêng Short, cẩn thận Short Squeeze)`
          : `**${fc.fundingRatePct.toFixed(4)}%** (cân bằng tốt)`;
      const takerNote =
        fc.takerBuyPct1h === null
          ? "Chưa có"
          : `Mua chủ động **${fc.takerBuyPct1h.toFixed(1)}%** / Bán **${(100 - fc.takerBuyPct1h).toFixed(1)}%**`;

      const oiLine = formatOiBrainSummary(fc);
      return {
        intent: "SYMBOL_DEEP_DIVE_LEVEL2",
        resolvedSymbol: targetSymbol,
        resolvedSector: fc.sector,
        followUpSuggestions: [
          `Cách chốt lời & dời SL ${targetSymbol}?`,
          "Kèo nào ngon nhất lúc này?",
        ],
        text:
          `🔬 **Đào sâu Vi cấu trúc & Dòng tiền ${targetSymbol}:**\n` +
          `• **Bức tranh 3 khung:** 1D \`${fc.tf1d.bias} ${fc.tf1d.probability}%\` (${fc.tf1d.expectedReturnPct}%) | 1H \`${fc.tf1h.bias} ${fc.tf1h.probability}%\` (${fc.tf1h.expectedReturnPct}%) | 5M \`${fc.tf5m ? `${fc.tf5m.bias} ${fc.tf5m.probability}%` : "Đang nạp"}\`.\n` +
          `• **Áp lực khớp lệnh 1H:** ${takerNote}.\n` +
          (oiLine ? `• **Hợp đồng mở (OI 15m):** ${oiLine}.\n` : "") +
          `• **Funding Rate:** ${fundingNote}.\n` +
          `• **Sức mạnh so với BTC (RS 24h):** **${fc.rsVsBtc24h >= 0 ? "+" : ""}${fc.rsVsBtc24h}%** — ${fc.rsVsBtc24h > 0 ? "đang khỏe hơn Bitcoin" : "đang yếu hơn Bitcoin"}.\n` +
          (asset ? `• **Thanh khoản 24h:** ${formatUsd(asset.quoteVolume24h)} (Biến động 24h: ${asset.volatility24hPct}%).` : ""),
      };
    }
  }

  // 2. Hỏi về các lệnh đang mở / vị thế / tài khoản / rủi ro
  if (
    !explicitSymbol &&
    !isSystemOrTroubleshoot &&
    /(lenh dang mo|vi the|pnl|loi lo|tai khoan|rui ro|kill switch|so du|giu lenh|dong lenh)/.test(norm)
  ) {
    const ex = ctx.execution;
    if (!ex) {
      return {
        intent: "EXECUTION_STATUS",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: ["Kèo nào ngon nhất lúc này?"],
        text: "Hiện hệ thống chưa tải xong dữ liệu tài khoản và vị thế. Anh đợi vài giây rồi hỏi lại em nhé.",
      };
    }

    const lines: string[] = [
      `📊 **Tình hình Tài khoản (${ex.mode} • ${ex.autoTradeEnabled ? "Full-Auto" : "Semi-Auto"}):**`,
      `• Số dư khả dụng: **$${ex.availableBalanceUsdt.toLocaleString("en-US")}** | Vị thế mở: **${ex.openOrders.length}/${ex.maxOpenPositions}**`,
      `• PnL đã chốt hôm nay: **${ex.dailyRealizedPnlUsd >= 0 ? "+" : ""}$${ex.dailyRealizedPnlUsd}** (Drawdown: ${ex.dailyDrawdownPct}% | Kill-Switch: ${ex.killSwitchActive ? "ĐANG KHÓA" : "An toàn"})`,
    ];

    if (ex.openOrders.length === 0) {
      lines.push("\nHiện tại chưa có lệnh nào đang mở. Anh có thể hỏi em *\"Kèo nào ngon nhất lúc này?\"* để xem các điểm vào đạt chuẩn ạ.");
    } else {
      lines.push("\n**Chi tiết các vị thế đang giữ:**");
      for (const o of ex.openOrders) {
        const fc = ctx.forecastItems.find((i) => i.symbol === o.symbol);
        const liveP = ctx.livePrices[o.symbol]?.p ?? o.entryPrice;
        const verdict = evaluateLocalAiMatrix({
          symbol: o.symbol,
          lastPrice: liveP,
          direction: o.side,
          tf1d: fc?.tf1d ?? null,
          tf1h: fc?.tf1h ?? null,
          tf5m: fc?.tf5m ?? null,
          fundingRatePct: fc?.fundingRatePct,
          takerBuyPct1h: fc?.takerBuyPct1h,
          rOi1h: fc?.rOi1h,
          oiChange1hPct: fc?.oiChange1hPct,
          oiRegime: fc?.oiRegime,
          oiReady: fc?.oiReady,
          rsVsBtc24h: fc?.rsVsBtc24h,
          activeOrder: {
            side: o.side,
            status: o.status === "PENDING" ? "PENDING" : "ACTIVE",
            entryPrice: o.entryPrice,
            slPrice: o.slPrice,
            tpPrice: o.tpPrice,
            pnl: o.pnl,
          },
        });
        lines.push(
          `• **${o.symbol} (${o.side} ${o.leverage}x)** | PnL: **${o.pnl >= 0 ? "+" : ""}$${o.pnl.toFixed(2)}** — ${verdict.headline} → *${verdict.actionPlan}*`
        );
      }
    }

    const firstOpen = ex.openOrders[0]?.symbol ?? null;
    return {
      intent: "EXECUTION_STATUS",
      resolvedSymbol: firstOpen,
      resolvedSector: null,
      followUpSuggestions: firstOpen
        ? [
            `Giải thích sâu dòng tiền ${firstOpen}`,
            `Cách chốt lời & dời SL ${firstOpen}?`,
            "Kèo nào ngon nhất lúc này?",
          ]
        : ["Kèo nào ngon nhất lúc này?", "Ngành nào đang hút tiền mạnh?"],
      text: lines.join("\n"),
    };
  }

  // 3. Hỏi Kèo Vàng / Kèo ngon nhất lúc này
  if (
    !explicitSymbol &&
    !isSystemOrTroubleshoot &&
    /(keo nao|keo ngon|keo vang|nen vao|mua con nao|short con nao|long con nao|top keo|goi y)/.test(norm)
  ) {
    const golden = ctx.forecastItems.filter(
      (i) => i.triggerState === "GOLDEN_TRIGGER" || i.triggerState === "WAITING_PULLBACK"
    );
    const scalpCandidates = ctx.forecastItems.filter((i) => {
      if (i.triggerState !== "WATCHING" && i.triggerState !== "WAITING_PULLBACK") return false;
      if (i.tier !== "S-TIER" && i.tier !== "A-TIER") return false;
      if (i.direction === "NEUTRAL" || !i.tf5m || i.tf5m.bias !== i.direction) return false;
      if (i.entryDriftPct > 1.2 || i.effectiveRRAtCurrentPrice < 1.1) return false;
      const p1h = i.tf1h?.probability ?? 0;
      const sb = i.smartBias ?? (i.takerBuyPct1h !== null ? (i.takerBuyPct1h - 50) / 25 : 0);
      const rs = i.rsVsBtc24h ?? 0;
      const stdOk = p1h >= 88 && (i.direction === "LONG" ? sb >= 0.35 && rs >= 2.0 : sb <= -0.35 && rs <= -2.0);
      const rsOk = p1h >= 85 && (i.direction === "LONG" ? rs >= 3.0 && sb >= 0.25 : rs <= -3.0 && sb <= -0.25);
      return stdOk || rsOk;
    });

    if (golden.length === 0 && scalpCandidates.length === 0) {
      const topWatch = ctx.forecastItems.slice(0, 3);
      const watchStr =
        topWatch.length > 0
          ? topWatch.map((w) => `**${w.symbol}** (${w.score}đ • ${w.triggerReason})`).join("\n• ")
          : "Hệ thống đang đồng bộ nến 3 khung...";
      return {
        intent: "TOP_GOLDEN",
        resolvedSymbol: topWatch[0]?.symbol ?? null,
        resolvedSector: topWatch[0]?.sector ?? null,
        followUpSuggestions: topWatch[0]
          ? [`Phân tích ${topWatch[0].symbol}`, "Ngành nào đang hút tiền mạnh?"]
          : ["Ngành nào đang hút tiền mạnh?"],
        text:
          "Hiện tại **chưa có mã nào đạt chuẩn Kèo Vàng 3 khung (`TREND`) lẫn xung lực `SCALP 1H·5M`** anh ạ. Em không khuyến khích vào bừa khi chưa đủ xác nhận.\n\n**Top mã đang theo dõi sát:**\n• " +
          watchStr,
      };
    }

    const parts: string[] = [];
    if (golden.length > 0) {
      const topList = golden.slice(0, 4).map((g) => {
        const liveP = ctx.livePrices[g.symbol]?.p ?? g.lastPrice;
        const stateLabel = g.triggerState === "GOLDEN_TRIGGER" ? "🟢 VÀO NGAY" : "🟡 CHỜ HỒI";
        return `• **${g.symbol}** [${g.tier} ${g.score}đ] — **${g.direction}** (${stateLabel})\n  Giá: \`${liveP}\` | Entry: \`${g.suggestedEntry}\` | SL: \`${g.stopLoss}\` | TP3: \`${g.takeProfit3}\` (R:R 1:${g.riskRewardRatio} • ${g.optimalLeverage}x)\n  *Lý do:* ${g.triggerReason}`;
      });
      parts.push(`**Top Kèo Vàng 3 khung (Nhánh TREND):**\n\n${topList.join("\n\n")}`);
    }
    if (scalpCandidates.length > 0) {
      const scalpList = scalpCandidates.slice(0, 4).map((s) => {
        const liveP = ctx.livePrices[s.symbol]?.p ?? s.lastPrice;
        const slDist = Math.abs(liveP - s.stopLoss);
        const tp18 = s.direction === "LONG" ? liveP + slDist * 1.8 : liveP - slDist * 1.8;
        const tp18Str = tp18 >= 10 ? tp18.toFixed(3) : Number(tp18.toPrecision(5));
        return `• **${s.symbol}** [${s.tier} ${s.score}đ] — **${s.direction}** (⚡ SCALP 1H·5M)\n  Giá: \`${liveP}\` | SL: \`${s.stopLoss}\` | TP 1.8R: \`${tp18Str}\` (1H ${Math.round(s.tf1h.probability)}% • RS ${s.rsVsBtc24h >= 0 ? "+" : ""}${s.rsVsBtc24h.toFixed(1)}%)`;
      });
      parts.push(
        golden.length === 0
          ? `Hiện chưa có Kèo Vàng 3 khung (\`TREND\`), nhưng nhánh song hành **\`SCALP 1H·5M\`** đang có kèo đạt chuẩn xung lực:\n\n${scalpList.join("\n\n")}`
          : `**Kèo Xung Lực (Nhánh SCALP 1H·5M — TP 1.8R):**\n\n${scalpList.join("\n\n")}`
      );
    }

    const primary = golden[0] ?? scalpCandidates[0]!;
    return {
      intent: "TOP_GOLDEN",
      resolvedSymbol: primary.symbol,
      resolvedSector: primary.sector,
      followUpSuggestions: [
        `Giải thích sâu dòng tiền ${primary.symbol}`,
        `Cách chốt lời & dời SL ${primary.symbol}?`,
        "Kiểm tra các lệnh đang mở",
      ],
      text: parts.join("\n\n"),
    };
  }

  // 4. Hỏi về Dòng tiền Ngành & Thị trường chung
  if (
    !explicitSymbol &&
    !isSystemOrTroubleshoot &&
    /(nganh nao|dong tien|thi truong|leader|dan song|xu huong chung|sector)/.test(norm)
  ) {
    const m = ctx.market;
    if (!m || m.sectors.length === 0) {
      return {
        intent: "MARKET_SECTORS",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: ["Kèo nào ngon nhất lúc này?"],
        text: "Dữ liệu dòng tiền ngành đang được quét từ Binance Futures, anh đợi vài giây nhé.",
      };
    }

    const topSectors = m.sectors
      .slice(0, 4)
      .map(
        (s, idx) =>
          `${idx + 1}. **${s.sector}** (${s.assetCount} mã) — Vol: **${formatUsd(s.totalQuoteVolume24h)}** | Biến động: **${s.weightedChange24hPct >= 0 ? "+" : ""}${s.weightedChange24hPct}%** | Leader: **${s.leaderSymbol}**`
      );

    const leaderSym = m.sectors[0]?.leaderSymbol ?? null;
    return {
      intent: "MARKET_SECTORS",
      resolvedSymbol: leaderSym,
      resolvedSector: m.sectors[0]?.sector ?? null,
      followUpSuggestions: leaderSym
        ? [`Phân tích ${leaderSym}`, "Kèo nào ngon nhất lúc này?"]
        : ["Kèo nào ngon nhất lúc này?"],
      text:
        `🌐 **Bức tranh Dòng tiền Toàn thị trường:**\n` +
        `Đã siết lọc **${m.passedCount}/${m.totalScanned}** mã sạch đạt chuẩn thanh khoản (loại ${m.rejectedCount} mã rác/vol thấp).\n\n` +
        `**Top Ngành dẫn dắt dòng tiền 24h:**\n${topSectors.join("\n")}`,
    };
  }

  // 2B. Hỏi tư vấn chia vốn / cấu hình cho vốn nhỏ (200 - 500 USDT hoặc vốn bất kỳ)
  if (
    !explicitSymbol &&
    /(chia von|von nho|von it|cau hinh|min notional|200|300|500|1000|bao nhieu lenh|rui ro bao nhieu)/.test(norm)
  ) {
    const numMatch = norm.match(/\b(\d{2,6})\b/);
    const targetBal = numMatch
      ? Number(numMatch[1])
      : ctx.execution?.availableBalanceUsdt ?? 10_000;
    const rec = recommendCapitalConfig(targetBal);
    return {
      intent: "CAPITAL_ADVISOR",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: ["Kiểm tra các lệnh đang mở", "Hướng dẫn chuyển sang LIVE & Khóa trần"],
      text:
        `💡 **Tư vấn Cấu hình & Đi lệnh cho ${rec.tierLabel}:**\n` +
        `• **Đề xuất:** ${rec.headline}\n` +
        `• **Ký quỹ ước tính:** ${rec.estimatedTotalMarginPct} (chừa lại phần lớn tiền mặt dự phòng, không bị khóa cứng tài khoản).\n` +
        `• **Thanh khoản tối thiểu:** Vol 24h >= **$${(rec.minQuoteVolume24hUsdt / 1_000_000).toFixed(0)}M**.\n\n` +
        `**Giải thích lý do tối ưu cho mức vốn này:**\n` +
        rec.whyBullets.map((b) => `• ${b}`).join("\n") +
        `\n\nAnh có thể bấm nút **"Áp dụng cho vốn $${targetBal.toLocaleString("en-US")}"** ngay trong tab **Cấu hình & Két sắt API** để cài đặt 1-Click ạ.`,
    };
  }

  // 2C. Hướng dẫn về Tắt cưỡng bức App, Mất điện & Đồng bộ lệnh từ sàn Binance
  if (
    !explicitSymbol &&
    !isGlossaryQuery &&
    !isWhySystemQuestion &&
    /(tat cuong buc|tat dot ngot|mat dien|tat app|dong bo lenh|lenh ngoai san|dien thoai|adopt|reconcile)/.test(norm)
  ) {
    return {
      intent: "SYNC_AND_CRASH_RECOVERY_GUIDE",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "Cách tạo API Key & Test Demo?",
        "Hướng dẫn dùng Phân tích Mã đơn",
        "Kiểm tra các lệnh đang mở",
      ],
      text:
        "🛡️ **Đồng bộ Lệnh Sàn ↔ App & An toàn khi Tắt Cưỡng Bức App:**\n" +
        "1. **Khi đang có lệnh chạy mà tắt app / mất điện:**\n" +
        "   • Toàn bộ lệnh cứng **`STOP_MARKET` (Cắt lỗ)** và **`TAKE_PROFIT_MARKET` (Chốt lời)** đã được gửi lên máy chủ Binance, nên **sàn vẫn tự động bảo vệ tài khoản 100%**. Dữ liệu trong SQLite WAL cũng được giữ nguyên.\n" +
        "   • Chỉ phần theo dõi thoát sớm theo dự phóng (`FORECAST_FLIP_EXIT`) tạm ngưng cho đến khi anh mở lại app.\n" +
        "2. **Khi bật lại app hoặc mới liên kết API Key:**\n" +
        "   • Hệ thống tự động đối soát 2 chiều (`reconcileLiveState`): **tự động nhập (Adopt) mọi vị thế đang mở sẵn trên sàn** (kèm `SL/TP` gắn sẵn trên sàn) và **cả các lệnh `LIMIT` đang chờ khớp** mở từ điện thoại.\n" +
        "   • Nếu trong lúc tắt app, lệnh trên sàn đã chạm SL/TP hoặc đóng bằng tay trên điện thoại, khi bật app lại hệ thống tự kéo **Net PnL thực tế** và chuyển lệnh vào Nhật ký lịch sử.",
    };
  }

  // 2D. Hướng dẫn tạo & lấy API Key Binance Futures an toàn & Testnet / Demo Trading (Cầm tay chỉ việc)
  if (
    !explicitSymbol &&
    !isGlossaryQuery &&
    !isWhySystemQuestion &&
    /(lay key|tao key|tao api|lay api|api key|api secret|ket sat|one-way|one way|hedge mode|testnet|demo|thu nghiem|lien ket san|-2008|-2015|-1022|-1021|-4048|-4061)/.test(
      norm
    )
  ) {
    return {
      intent: "BINANCE_API_KEY_GUIDE",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "Tắt app đột ngột lệnh có sao không?",
        "Vốn 500 đô thì cấu hình sao?",
        "Hướng dẫn dùng Phân tích Mã đơn",
      ],
      text:
        "🔑 **Hướng dẫn Cầm Tay Chỉ Việc — Tạo API Key & Test Tiền Ảo Trên Binance Demo:**\n" +
        "**A. Phân biệt 3 chế độ trong TradeDNA:**\n" +
        "• `PAPER`: Giả lập cục bộ trên máy tính (không cần API Key).\n" +
        "• `LIVE + Tích Testnet/Demo`: Đánh giả lập **trực tiếp lên sàn Binance Demo bằng tiền ảo** để test độ khớp lệnh & SL/TP trước khi vào tiền thật.\n" +
        "• `LIVE (Bỏ tích Testnet)`: Đánh tiền thật trên `binance.com`.\n\n" +
        "**B. Cách lấy Key & Tiền ảo trên Binance Demo (`demo.binance.com`):**\n" +
        "1. Mở `demo.binance.com/en/futures/BTCUSDT` → đăng nhập bằng tài khoản Binance *(nếu thấy lỗi `networkMenu went wrong` ở góc dưới trái thì bấm **F5** tải lại trang)*.\n" +
        "2. **Nhận tiền ảo:** Bấm biểu tượng **Cái Ví** (góc trên bên phải cạnh nút *Back to Live*) hoặc mục **Assets** bên dưới để nhận USDT ảo miễn phí.\n" +
        "3. **Tạo API Key Demo:** Bấm biểu tượng **Hình người** (góc trên phải) → **API Management** *(hoặc mở thẳng `demo.binance.com/en/my/settings/api-management`)* → **Create API** → chọn **System generated (HMAC)** → bật **Enable Reading + Enable Futures** *(tuyệt đối TẮT Withdrawals)*.\n" +
        "4. **Chuẩn hóa tài khoản Futures:** Ở màn hình Futures bấm `...` → **Preferences** → đặt **Position Mode = One-Way Mode**, **Asset Mode = Single-Asset Mode**, và **không giữ vị thế/lệnh chờ CROSS cũ** trên sàn (tránh lỗi -4048).\n" +
        "5. **Nạp vào TradeDNA:** Dán Key/Secret vào Két sắt API → **TÍCH ô `Sử dụng Binance Futures Testnet / Demo Trading`** → bấm **Mã hóa & Lưu Khóa** → chuyển `Chế độ` bên trái sang **LIVE** để chạy thử.\n\n" +
        "**C. Xử lý nhanh các mã lỗi thường gặp:**\n" +
        "• `-2008`: Sai môi trường Key (nhầm giữa Demo/Testnet và sàn Thật) • `-2015`: Sai API Key, sai IP Whitelist hoặc thiếu quyền Futures • `-1022`: Sai API Secret • `-1021`: Đồng hồ Windows lệch giờ (bấm Sync Time) • `-4048`: Mã đang kẹt vị thế Cross cũ trên sàn • `-4061`: Chưa chuyển sang One-Way Mode.",
    };
  }

  // 2E. Hướng dẫn riêng trang Phân tích Mã đơn & Biểu đồ TradingView
  if (
    !explicitSymbol &&
    !isGlossaryQuery &&
    !isWhySystemQuestion &&
    /(ma don|phan tich ma|4 bieu do|chronof|tachyon|cvd|phan ky|signal|tradingview|trading view|bollinger|rsi|net ve|giu net ve|perp|spot|hieu nang|quy trinh|tan dung)/.test(
      norm
    )
  ) {
    return {
      intent: "TERMINAL_AND_TV_GUIDE",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "Cách tạo API Key & Test Demo?",
        "Vốn 500 đô thì cấu hình sao?",
        "Kèo nào ngon nhất lúc này?",
      ],
      text:
        "🎯 **Hướng dẫn Tận dụng Tối đa Hiệu năng 2 Trang Mới (Mã đơn & TradingView):**\n" +
        "1. **Trang `Phân tích Mã đơn` (Soi sâu từng mã & Bóp cò chuẩn Quant):**\n" +
        "   • Gõ **bất kỳ mã nào** trên Binance Futures (không cần `USDT` như `BTC` hay `SKYAI`), hệ thống kéo 500 nến mới nhất và **tự cập nhật mỗi phút**.\n" +
        "   • **Biểu đồ 1 (ChronoFractal 30 nến):** Soi mây dự phóng, `POC`, `Basis 26`, `MTF 144`, `VOL MA26` và vạch `Entry/SL/TP` vị thế đang mở.\n" +
        "   • **Biểu đồ 2 (Cấu trúc Sóng & VWAP):** Đường tím **`MTF 144`** tạo các vùng mặt phẳng ngang cân bằng; giá vượt `±2σ` VWAP báo hiệu quá mua/quá bán.\n" +
        "   • **Biểu đồ 3 (Cá voi & True CVD):** `●` là Cá voi Gom/Xả, `◆` là Bẫy Thanh Khoản, **`▲▼` trên đường giá** là Phân kỳ CVD.\n" +
        "   • **Biểu đồ 4 (Tachyon & Signal EMA 9):** Cột vượt trên đường vàng `Signal` là lực nén tăng tốc; tụt dưới `Signal` là dấu hiệu cạn lực/tạo đỉnh.\n" +
        "   • **Đặt lệnh & Auto:** Bấm **Điền thông số AI** để nạp nhanh `Entry/SL/TP/Đòn bẩy`, kiểm tra kỹ `Liq` và `R:R`. Khi **tắt Full-Auto**, lệnh đặt từ đây được bảo vệ nguyên theo ý anh; khi **bật Full-Auto**, bot sẽ tự quản trị chốt/thoát lệnh cùng hệ thống.\n" +
        "2. **Trang `Biểu đồ TradingView` (Kẻ vẽ & Chỉ báo miễn phí):**\n" +
        "   • Nạp sẵn **Bollinger Bands + Volume + RSI**, hỗ trợ chuyển nhanh `Perp (.P)` / `Spot` và toàn bộ công cụ vẽ gốc TradingView.\n" +
        "   • Đã bật **Keep-Alive**: anh chuyển qua lại giữa các tab trong app sẽ **không bị tải lại hay mất nét vẽ**.\n" +
        "3. **Quy trình phối hợp tối ưu hiệu năng:**\n" +
        "   • Bước 1: Xem `Xếp hạng Ngành` tìm ngành hút tiền → Bước 2: Lọc `Kèo Vàng Dự phóng` → Bước 3: Kiểm chứng lại 4 tầng ở `Phân tích Mã đơn` & soi thêm cản trên `Biểu đồ TradingView` → Bước 4: Quản lý tập trung tại `Lệnh & Quản trị Rủi ro`.",
    };
  }

  // 2F-0. Nối mạch đào sâu đa tầng qua lastIntent (khi người dùng trả lời số 1/2/3/bước/vẫn lỗi...)
  if (
    !explicitSymbol &&
    ctx.lastIntent &&
    /(van khong duoc|van loi|cu the hon|chi tiet hon|buoc [1-5]|truong hop [1-4]|^(so )?[1-4]$|tiep theo|lam sao nua)/.test(
      norm
    )
  ) {
    if (ctx.lastIntent === "TROUBLESHOOTING_MATRIX_GUIDE" || ctx.lastIntent === "TROUBLESHOOT_FOLLOWUP") {
      const diag = buildLiveDiagnosticSummary(ctx);
      if (/(1|so du|mat tien|(bi |vi |so du |tien )hut tien|dong khan cap)/.test(norm)) {
        return {
          intent: "TROUBLESHOOT_FOLLOWUP",
          resolvedSymbol: null,
          resolvedSector: null,
          followUpSuggestions: [
            "Trường hợp 2: Có Kèo Vàng không vào Auto",
            "Kiểm tra các lệnh đang mở",
            "Cách tạo API Key & Test Demo?",
          ],
          text:
            `🔎 **Đào sâu Nhánh 1 — Tiền ví giảm / Lệch số dư:**\n${diag}\n\n` +
            "**Các bước kiểm tra dứt điểm ngay:**\n" +
            "1. Mở tab **Lệnh & Quản trị Rủi ro → Nhật ký lịch sử giao dịch**: tìm các dòng `CLOSED` có ghi `EMERGENCY_CLOSE_SL_TP_FAILED` (lệch do đóng khẩn cấp khi sàn từ chối SL/TP).\n" +
            "2. Nếu anh đang mở web `demo.binance.com` hoặc `binance.com`: bấm **F5 tải lại trang**, rồi mở tab **Lịch sử giao dịch (Trade History)** để đối chiếu phí + PnL từng lệnh.\n" +
            "3. Nếu số dư App và Binance khớp nhưng vẫn thấy lỗ bất thường: vào **Trung tâm Điều khiển → Nhật ký hệ thống** chụp lại các dòng `ERROR` màu đỏ gửi bộ phận kỹ thuật.",
        };
      }
      if (/(2|khong vao|khong dat|keo vang|auto)/.test(norm)) {
        return {
          intent: "TROUBLESHOOT_FOLLOWUP",
          resolvedSymbol: null,
          resolvedSector: null,
          followUpSuggestions: [
            "Trường hợp 3: Mã lỗi API / WebSocket",
            "Vốn 500 đô thì cấu hình sao?",
            "Kiểm tra các lệnh đang mở",
          ],
          text:
            `🔎 **Đào sâu Nhánh 2 — Có Kèo Vàng nhưng Full-Auto không vào lệnh:**\n${diag}\n\n` +
            "**Anh kiểm tra lần lượt 4 điểm sau:**\n" +
            "1. Đảm bảo đã bật nút **Khởi động 24/7** (góc trên phải) VÀ tích **Full-Auto** trong tab Cấu hình.\n" +
            "2. Kiểm tra **Trung tâm Điều khiển → Nhật ký hệ thống**: hệ thống luôn ghi rõ `[LIVE] Full-Auto bỏ qua <MÃ>: <Lý do>` hoặc `Lá chắn Regime Shield (K3) đang tạm khóa...`.\n" +
            "3. Lưu ý `PAPER` và `LIVE` độc lập hoàn toàn: lệnh đang chạy bên `PAPER` không chặn bên `LIVE`.\n" +
            "4. Nếu muốn tự test 1 lệnh ngay: sang tab **Kèo Vàng Dự phóng** bấm nút **Vào Ngay** hoặc sang **Phân tích Mã đơn** đặt lệnh tay.",
        };
      }
      return {
        intent: "TROUBLESHOOT_FOLLOWUP",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: [
          "Trường hợp 1: Tiền ví giảm / lệch số dư",
          "Trường hợp 2: Có Kèo Vàng không vào Auto",
          "Cách tạo API Key & Test Demo?",
        ],
        text:
          `🔎 **Đào sâu Chẩn đoán Kỹ thuật & Bảo trì:**\n${diag}\n\n` +
          "• Nếu trong **Trung tâm Điều khiển → Nhật ký** có mã lỗi `-2015 / -2008 / -4048 / -4061` → nhắn em đúng mã lỗi đó để em hướng dẫn sửa 1 phát ăn ngay.\n" +
          "• Nếu Nhật ký báo **`Luồng WebSocket bị treo quá 35s`** → đây là cơ chế tự phục hồi bình thường của app, không cần bảo trì.\n" +
          "• Nếu lỗi lặp lại liên tục dù Key & One-Way Mode đã chuẩn → hãy chụp màn hình **Nhật ký hệ thống** và liên hệ đội ngũ kỹ thuật để kiểm tra bản cập nhật API sàn.",
      };
    }

    if (ctx.lastIntent === "BINANCE_API_KEY_GUIDE") {
      return {
        intent: "BINANCE_API_KEY_GUIDE",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: [
          "Tắt app đột ngột lệnh có sao không?",
          "Vốn 500 đô thì cấu hình sao?",
        ],
        text:
          "🔑 **Chi tiết thêm khi gặp vướng lúc tạo/nạp API Key:**\n" +
          "• **Không thấy mục Futures trên `demo.binance.com`:** Bấm thẳng vào link `demo.binance.com/en/futures/BTCUSDT` hoặc bấm F5 nếu thấy `networkMenu went wrong`.\n" +
          "• **Nạp Key xong nhưng báo lỗi `-2015` / `-2008`:** Kiểm tra lại xem **ô tích `Testnet / Demo Trading`** có khớp với loại Key không (Key từ `demo.binance.com` BẮT BUỘC phải TÍCH ô đó; Key sàn thật `binance.com` phải BỎ TÍCH).\n" +
          "• **Nạp đúng rồi muốn kiểm tra:** Bấm nút **Kiểm tra kết nối** ngay cạnh nút Lưu để xem tổng ví & trần đòn bẩy thật hiện lên màu xanh là thành công 100%.",
      };
    }
  }

  // 2F-2. Từ điển Thuật ngữ Kỹ thuật & Tài chính (Giải thích dễ hiểu cho người mới)
  if (!explicitSymbol && isGlossaryQuery) {
    const matched = GLOSSARY_ENTRIES.filter((entry) => entry.keys.some((k) => norm.includes(k)));
    if (matched.length > 0 && matched.length <= 4) {
      const blocks = matched.map(
        (m) =>
          `• **${m.term}** *(${m.category})*\n` +
          `  - *Nghĩa đơn giản:* ${m.meaning}\n` +
          `  - *Ứng dụng trong TradeDNA:* ${m.usage}`
      );
      return {
        intent: "GLOSSARY_GUIDE",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: [
          "Xem toàn bộ Từ điển Thuật ngữ",
          "Bắt đầu từ đâu cho người mới?",
          "Cách tạo API Key & Test Demo?",
        ],
        text:
          `📖 **Giải thích Thuật ngữ cho anh:**\n\n${blocks.join("\n\n")}\n\n` +
          "*Còn từ tiếng Anh nào trên màn hình anh chưa rõ, cứ gõ thẳng tên từ đó (VD: 'POC là gì', 'Tachyon là gì', 'Liq là gì') để em giải thích ngay ạ!*",
      };
    }

    const byCat = (cat: GlossaryEntry["category"]) =>
      GLOSSARY_ENTRIES.filter((e) => e.category === cat)
        .map((e) => `  • **${e.term}**: ${e.meaning}`)
        .join("\n");

    return {
      intent: "GLOSSARY_GUIDE",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "POC và CVD là gì?",
        "Kill-Switch và Liq là gì?",
        "Bắt đầu từ đâu cho người mới?",
      ],
      text:
        "📖 **Từ Điển Thuật Ngữ TradeDNA (Giải thích bằng Tiếng Việt dễ hiểu):**\n\n" +
        "**1. Chỉ báo & Dự phóng:**\n" +
        byCat("Chỉ báo & Dự phóng") +
        "\n\n**2. Quản trị Rủi ro & Đặt lệnh:**\n" +
        byCat("Quản trị Rủi ro & Lệnh") +
        "\n\n**3. Sàn Binance & Kỹ thuật:**\n" +
        byCat("Sàn Binance & Kỹ thuật") +
        "\n\n**4. Vận hành Hệ thống:**\n" +
        byCat("Vận hành Hệ thống") +
        "\n\n*Anh muốn hiểu sâu và cách dùng thực tế từ nào, chỉ cần gõ: \"<Tên từ> là gì?\" (VD: \"Funding là gì?\" hoặc \"Reconcile là gì?\").*",
    };
  }

  // 2F-1. Lộ trình cho Người mới & Cách vận hành hệ thống tối ưu nhất
  if (
    !explicitSymbol &&
    /(bat dau|nguoi moi|moi dung|van hanh toi uu|toi uu nhat|cach dung chuan|lo trinh)/.test(norm)
  ) {
    const diag = buildLiveDiagnosticSummary(ctx);
    return {
      intent: "ONBOARDING_AND_OPTIMAL_WORKFLOW",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "Cách tạo API Key & Test Demo?",
        "Vốn 500 đô thì cấu hình sao?",
        "Hướng dẫn dùng Phân tích Mã đơn",
      ],
      text:
        `🧭 **Lộ Trình 4 Bước Vận Hành TradeDNA Tối Ưu Nhất Cho Nhà Đầu Tư:**\n${diag}\n\n` +
        "**Bước 1 — Chạy thử `PAPER` (1–2 ngày):**\n" +
        "• Dùng tab **Lệnh & Quản trị Rủi ro → Đặt vốn Paper** đúng bằng số vốn thật anh dự định đánh, bật **Full-Auto** để quan sát cách bot lọc 3 khung `1D → 1H → 5M` và đóng sớm khi hết sóng.\n\n" +
        "**Bước 2 — Test liên kết thật trên `Binance Demo` (`demo.binance.com`):**\n" +
        "• Tạo API Key trên `demo.binance.com`, tích ô **Testnet / Demo Trading** trong Két sắt DPAPI, chuyển chế độ sang **LIVE** để kiểm chứng độ khớp lệnh Market/SL/TP chuẩn Algo API trên máy mình.\n\n" +
        "**Bước 3 — Tối ưu Cấu hình & Khóa trần bảo toàn lãi:**\n" +
        "• Vào **Cấu hình & Két sắt API**, bấm nút đề xuất của **AI Cố vấn Cấu hình** theo đúng số vốn và cài **Trần vốn tính Risk** (VD: `500` hoặc `5000`) để khi có lãi không bị phình size quá mức.\n\n" +
        "**Bước 4 — Đánh LIVE tiền thật & Kết hợp Phân tích Mã đơn:**\n" +
        "• Để bot **Full-Auto** tự săn `GOLDEN_TRIGGER` (tối đa 1 mã/ngành), kết hợp mở tab **Phân tích Mã đơn** + **Biểu đồ TradingView** khi muốn tự soi sâu hoặc bóp cò thủ công.\n\n" +
        "*Anh đang ở Bước mấy rồi ạ? Nhắn em (VD: 'Bước 2', 'Vốn 500 đô', hoặc 'Cách tạo API Key') để em cầm tay chỉ việc tiếp nhé!*",
    };
  }

  // 2F. Ma trận Tình huống Thực chiến & Xử lý Sự cố cho Nhà đầu tư (Troubleshoot Matrix)
  if (
    !explicitSymbol &&
    (isWhySystemQuestion ||
      /(mat tien|(bi |vi |so du |tien )hut tien|bi tru|lech so du|khong khop|hoang mang|khong thay lenh|khong (tu dong )?(vao|dat|mo|khop) lenh|dung im|treo 35s|websocket|ws-fapi|-4005|-4120|bao tri|sua loi|co phai loi|networkmenu|chot non|cat non|tu dong dong|tu huy)/.test(
        norm
      ))
  ) {
    const diag = buildLiveDiagnosticSummary(ctx);

    // Nhánh tình huống A: Tự động đóng lệnh đang lãi / Tự hủy lệnh LIMIT
    if (/(tu dong dong|tu dong chot|tu dong cat|chot non|cat non|tu huy|bi huy|cancelled|huy lenh)/.test(norm)) {
      return {
        intent: "TROUBLESHOOTING_MATRIX_GUIDE",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: [
          "FORECAST_FLIP_EXIT là gì?",
          "Kiểm tra các lệnh đang mở",
          "Tắt app đột ngột lệnh có sao không?",
        ],
        text:
          `🛡️ **Giải đáp Tình huống — Tại sao hệ thống Tự đóng lệnh / Tự hủy LIMIT:**\n${diag}\n\n` +
          "1. **Lệnh đang lãi/lỗ nhưng tự đóng (`FORECAST_FLAT_PROFIT_EXIT` / `FORECAST_FLIP_EXIT` / `EarlyCut -0.45R`):**\n" +
          "   • **Chốt bảo toàn lãi (`Q8`):** Khi lệnh đã lãi từ **>= 0.35R** và dự phóng 30 nến chuyển sang đi ngang hết sóng, bot chủ động chốt bảo toàn lãi thay vì chờ hồi về hòa vốn (còn sóng chạy khỏe sẽ gồng tới `TP3`, riêng **Siêu Kèo** được nâng **1.5x vốn**).\n" +
          "   • **Cắt lỗ sớm (`EarlyCut -0.45R`):** Nếu lệnh đang âm từ `-0.45R` trở đi mà dự phóng đảo chiều ngược pha liên tiếp, bot cắt sớm để né chạm SL cứng `-1R`.\n" +
          "   • *Ngoại lệ:* Lệnh thủ công đặt từ **Phòng Phân tích Mã đơn** khi **tắt Full-Auto** sẽ không bị đóng sớm tự động.\n\n" +
          "2. **Lệnh chờ `LIMIT` tự dưng bị hủy (`CANCELLED`):**\n" +
          "   • Khi đang bật `Full-Auto`, nếu dự phóng đổi hướng hoặc giá trôi xa quá vùng Entry tối ưu trước khi khớp, bot tự hủy lệnh chờ `LIMIT` (hoàn toàn **không mất phí**).",
      };
    }

    // Nhánh tình huống B: Đòn bẩy (20x vs 125x), Khóa trần vốn, MIN_NOTIONAL, mới mở đã âm nhẹ / lệch PnL
    if (/(don bay|20x|125x|150x|khoa tran|thap hon|am nhe|moi mo|khac binance|pnl khac|phi mo)/.test(norm)) {
      return {
        intent: "TROUBLESHOOTING_MATRIX_GUIDE",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: [
          "Vốn 500 đô thì cấu hình sao?",
          "Liq và Margin là gì?",
          "Kiểm tra các lệnh đang mở",
        ],
        text:
          `⚖️ **Giải đáp Tình huống — Đòn bẩy, Khóa trần vốn & PnL lúc mới mở:**\n${diag}\n\n` +
          "1. **Tại sao Kèo Vàng giới hạn tối đa 20x và hay tự điều chỉnh đòn bẩy (VD 18x thay vì 20x)?**\n" +
          "   • Hệ thống căn đòn bẩy **bám sát khoảng cách Entry → SL (đệm 2.0%)**: `safeMaxLev = floor(100 / (SL% + 2.0))`. Với kèo SL `<= 3.0%` vẫn giữ nguyên `20x` tối ưu vốn; nếu SL rộng hơn (VD `3.3%`), hệ thống tự hạ sát về `18x` để `Liq` nằm ngay ngoài `SL` mà không làm phình ký quỹ thừa. Bên **Phân tích Mã đơn** hỗ trợ lệnh thủ công theo trần sàn (`leverageBracket`), và cũng đồng bộ chốt chặn an toàn theo SL nếu có gắn SL.\n\n" +
          "2. **Tại sao có cảnh báo 'Tổng ví thấp hơn mốc khóa trần'?**\n" +
          "   • Khi vốn thực đang thấp hơn `Trần vốn tính Risk` (VD trần $5,000 nhưng ví còn $4,850), hệ thống **tự động hạ Risk theo số dư thực ($4,850)** để tránh đánh quá sức chịu đựng của tài khoản.\n\n" +
          "3. **Tại sao PnL trên App có thể lệch nhẹ với web Binance?**\n" +
          "   • App tính theo giá Realtime/Last Price, còn sàn Binance tính thanh lý theo **Mark Price** và trừ thêm phí giao dịch 2 chiều + Funding Rate 8h.",
      };
    }

    // Nhánh tình huống C: USB cắm sang máy khác, Làm mới, TradingView mất nét vẽ, networkMenu went wrong
    if (/(usb|may khac|nhap lai key|lam moi|net ve|tradingview|networkmenu|f5)/.test(norm)) {
      return {
        intent: "TROUBLESHOOTING_MATRIX_GUIDE",
        resolvedSymbol: null,
        resolvedSector: null,
        followUpSuggestions: [
          "Cách tạo API Key & Test Demo?",
          "Bắt đầu từ đâu cho người mới?",
        ],
        text:
          `💻 **Giải đáp Tình huống — USB, Két sắt DPAPI, TradingView & Binance Demo:**\n${diag}\n\n` +
          "1. **Bản USB (`TradeDNA.exe` & thư mục ẩn `.tradedna`) khi cắm sang máy tính khác:**\n" +
          "   • Mở USB chỉ hiện duy nhất `TradeDNA.exe` có logo (đã bật `Read-only` + khóa xóa NTFS), toàn bộ App V8 Bytecode và dữ liệu `TradeDNA-Data` nằm gọn trong thư mục ẩn cấp hệ thống `.tradedna`. Khi cắm sang máy PC khác, anh chỉ cần nhấp `TradeDNA.exe` là chạy ngay; riêng **API Key** cần nhập lại 1 lần ở máy mới vì được mã hóa phần cứng DPAPI theo từng máy để chống trộm key.\n\n" +
          "2. **Web `demo.binance.com` báo `networkMenu went wrong`:**\n" +
          "   • Đây là lỗi cache trình duyệt của phía web Binance Demo, anh chỉ cần bấm **F5 tải lại trang** là hết.\n\n" +
          "3. **Nút `Làm mới` ở góc trên App & Nét vẽ TradingView:**\n" +
          "   • Nút `Làm mới` kéo lại toàn bộ trạng thái SQLite + số dư mới nhất ngay lập tức mà không làm gián đoạn chu kỳ chạy ngầm. Nét vẽ TradingView được lưu riêng theo từng mã và giữ nguyên khi chuyển tab.",
      };
    }

    return {
      intent: "TROUBLESHOOTING_MATRIX_GUIDE",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "1. Tiền ví giảm / lệch số dư",
        "2. Có Kèo Vàng không vào Auto",
        "3. Mã lỗi API / WebSocket",
      ],
      text:
        `🛠️ **Ma Trận Chẩn Đoán & Xử Lý Sự Cố Nhà Đầu Tư:**\n${diag}\n\n` +
        "**1. Tiền ví giảm / Lệch số dư nhưng không thấy lệnh đang chạy:**\n" +
        "• *Đóng khẩn cấp bảo vệ vốn:* Nếu lệnh Market vừa khớp trên sàn nhưng bước gắn SL/TP bị sàn từ chối, lá chắn an toàn tự đóng vị thế ngay lập tức để tránh chạy trần không bảo vệ. Giao dịch này được ghi là `CLOSED` (`EMERGENCY_CLOSE_SL_TP_FAILED`) kèm phí 2 chiều trong Nhật ký.\n" +
        "• *Web Binance chưa F5:* Trình duyệt `demo.binance.com` hoặc Binance đôi khi giữ cache số cũ — hãy bấm **F5** và mở tab **Lịch sử giao dịch** để đối chiếu.\n" +
        "• *Phí giao dịch & Funding 8h:* Lệnh `CANCELLED` không mất phí; chỉ lệnh đã khớp (`ACTIVE`/`CLOSED`) mới trừ phí sàn + Funding.\n\n" +
        "**2. Thấy Kèo Vàng (`GOLDEN_TRIGGER`) nhưng Full-Auto không vào lệnh:**\n" +
        "• *Đây là cơ chế bảo vệ bình thường nếu:* (a) Đã có lệnh cùng mã hoặc **cùng ngành** đang mở ở chế độ hiện tại (Max 1 mã/ngành); (b) Mã đó vừa cắt lỗ trong vòng **6 giờ** (Cooldown); (c) Giá thực tế đã chạy lệch khỏi Entry dự phóng quá `maxEntryDriftPct`; (d) Lá chắn `Regime Shield` (K3) tạm khóa mã thường khi BTC đi ngang (chỉ cho phép **Siêu Kèo** hoặc mã tách đàn `|RS vs BTC| >= 2.5%`); (e) Đạt trần `maxOpenPositions` hoặc `Kill-Switch` lỗ ngày đã kích hoạt.\n" +
        "• *Cách kiểm tra ngay:* Vào **Trung tâm Điều khiển → Nhật ký hệ thống (SQLite)** để xem dòng log `[LIVE] Full-Auto bỏ qua ...` ghi rõ lý do từng mã.\n\n" +
        "**3. Các cảnh báo kỹ thuật & Mã lỗi sàn thường gặp:**\n" +
        "• `Luồng WebSocket bị treo quá 35s`: **Bình thường** (do mạng hoặc sàn ngắt nhịp), động cơ tự động nối lại sau 2s, dữ liệu nến & lệnh không bị mất.\n" +
        "• `-4005 (Quantity greater than max quantity)`: Khối lượng vượt trần `maxQty` của sàn — hệ thống tự kẹp trần và thử đặt lại 1 lần ngay lập tức.\n" +
        "• `-4120`: Sàn yêu cầu Algo Order API cho SL/TP (hệ thống đã dùng chuẩn `/fapi/v1/algoOrder`).\n" +
        "• `-2015 / -2008 / -4048 / -4061`: Lỗi cấu hình API Key / IP / Cross / Hedge Mode trên Binance.\n\n" +
        "**4. Khi nào cần liên hệ Kỹ thuật / Bảo trì:**\n" +
        "• Khi Nhật ký hệ thống báo lỗi `ERROR` lặp lại liên tục dù đã kiểm tra API Key, One-Way Mode và mạng Internet ổn định, hoặc xuất hiện mã lỗi HTTP 400/500 mới từ sàn Binance.\n\n" +
        "*👉 Để em đào sâu đúng vấn đề anh đang gặp, anh nhắn em số **1**, **2**, **3** hoặc mô tả cụ thể hơn (VD: 'vẫn không vào lệnh', 'báo lỗi -2015') nhé!*",
    };
  }

  // 4. Hỏi hướng dẫn sử dụng tổng quan (LIVE, PAPER, Khóa trần, Khôi phục mặc định, ISOLATED, Tắt app)
  if (
    !explicitSymbol &&
    /(huong dan|su dung|cach dung|ket noi|live|paper|may khac|khoa tran|lam moi|dong tat ca|bieu do|duong net dut|tat han|khay he thong|khoi phuc|mac dinh|reset cau hinh|isolated|cross)/.test(
      norm
    )
  ) {
    return {
      intent: "USER_GUIDE",
      resolvedSymbol: null,
      resolvedSector: null,
      followUpSuggestions: [
        "Hướng dẫn dùng Phân tích Mã đơn",
        "Vốn 500 đô thì cấu hình sao?",
        "Kiểm tra các lệnh đang mở",
      ],
      text:
        "📘 **Hướng dẫn Vận hành TradeDNA đầy đủ cho anh:**\n" +
        "1. **Nạp vốn thực (LIVE) & Mang sang máy khác:** Sang tab **Cấu hình & Két sắt API** → nhập `API Key` & `API Secret` vào Két sắt DPAPI bên phải → bấm **Mã hóa & Lưu Khóa** → bật **One-Way Mode** trên Binance Futures → đổi Chế độ sang **LIVE** → Lưu. Hệ thống **tự đọc tổng ví & số dư khả dụng thật trên sàn Binance**, không cần nhập tay vốn. *(Khi sang máy mới cần nhập lại API Key vì khóa mã hóa theo phần cứng).* \n" +
        "2. **Đổi vốn giả lập (PAPER):** Ở tab **Lệnh & Quản trị Rủi ro**, bấm nút **Đặt vốn Paper** trên thẻ Số dư để chọn `$200`, `$500`, `$1,000` hoặc nhập số bất kỳ.\n" +
        "3. **Khóa trần Vốn tính Risk (`Trần vốn tính Risk`):** Nhập mức vốn trần (VD: `500`) để khi tài khoản lãi lên `$1,000`, bot vẫn chỉ tính Risk trên `$500`, bảo toàn phần lãi dư ra.\n" +
        "4. **Tự động ép `ISOLATED` & Khôi phục Mặc định:** Trước mọi lệnh `LIVE`, hệ thống tự động chuyển mã đó sang **`ISOLATED`** (an toàn từng lệnh, không cháy lan ví). Nếu lỡ chỉnh sai thông số, vào tab **Cấu hình & Két sắt API** bấm nút **Khôi phục Mặc định** để đưa toàn bộ về chuẩn ban đầu.\n" +
        "5. **Soi chuyên sâu & Kẻ vẽ:** Dùng tab **Phân tích Mã đơn** để soi 4 biểu đồ Quant + đặt lệnh tay chuẩn xác (tới `150x` cho BTC), hoặc tab **Biểu đồ TradingView** (`BB + VOL + RSI`, giữ nguyên nét vẽ khi chuyển tab).\n" +
        "6. **Thoát hẳn app 24/7:** Bấm dấu `X` chỉ thu nhỏ app xuống khay hệ thống để bot tiếp tục chạy ngầm; muốn tắt hẳn hãy chuột phải vào icon TradeDNA ở góc dưới bên phải Windows → chọn **Thoát**.",
    };
  }

  // 5. Hỏi về quy tắc hệ thống (Đòn bẩy, Kill-Switch, Đa khung)
  if (!explicitSymbol && /(don bay|cong thuc|tai sao|cach tinh|nguyen ly|bo loc)/.test(norm)) {
    return {
      intent: "SYSTEM_RULE",
      resolvedSymbol: ctx.lastDiscussedSymbol,
      resolvedSector: ctx.lastDiscussedSector ?? null,
      followUpSuggestions: ["Kèo nào ngon nhất lúc này?", "Vốn 300 đô thì cấu hình sao?"],
      text:
        "Dạ, **TradeDNA** vận hành theo các nguyên tắc thép anh đã chốt:\n" +
        "1. **Đa khung Top-Down (1D → 1H → 5M):** Khung `1D` quyết định hướng chính (bắt buộc đồng pha), `1H` tính cấu trúc `SL/TP`, và `5M` tìm điểm bóp cò `Entry`.\n" +
        "2. **Đòn bẩy khớp ký quỹ (`SL% + 0.6%`):** Giữ giá thanh lý luôn nằm ngoài `SL` nhưng không khóa thừa vốn ký quỹ.\n" +
        "3. **Chống dồn ngành & Quản trị vốn:** Tối đa **1 mã / 1 ngành**, kiểm tra `MIN_NOTIONAL` thật của sàn, tự động giảm nửa Risk nếu thua 3 lệnh liên tiếp và khóa **Cooldown 6h** sau lệnh lỗ.",
    };
  }

  // 6. Phân tích chuyên sâu 1 mã cụ thể (khi có tên mã hoặc follow-up)
  if (targetSymbol) {
    const fc = ctx.forecastItems.find((i) => i.symbol === targetSymbol);
    const asset = ctx.market?.cleanAssets.find((a) => a.symbol === targetSymbol);
    const openOrd = ctx.execution?.openOrders.find((o) => o.symbol === targetSymbol);
    const liveP = ctx.livePrices[targetSymbol]?.p ?? fc?.lastPrice ?? asset?.lastPrice ?? 0;

    if (!fc && !asset) {
      return {
        intent: "SYMBOL_NOT_READY",
        resolvedSymbol: targetSymbol,
        resolvedSector: null,
        followUpSuggestions: ["Hướng dẫn dùng Phân tích Mã đơn", "Kèo nào ngon nhất lúc này?"],
        text: `Mã **${targetSymbol}** hiện chưa nằm trong danh sách Top 40 quét tự động do thanh khoản thấp hơn ngưỡng lọc. Tuy nhiên anh có thể gõ thẳng **${targetSymbol}** vào tab **Phân tích Mã đơn** hoặc **Biểu đồ TradingView** để kéo 500 nến mới nhất về soi 4 tầng Quant ngay lập tức ạ.`,
      };
    }

    if (!fc && asset) {
      return {
        intent: "SYMBOL_BASIC",
        resolvedSymbol: targetSymbol,
        resolvedSector: asset.sector,
        followUpSuggestions: ["Kèo nào ngon nhất lúc này?", "Ngành nào đang hút tiền mạnh?"],
        text:
          `📌 **${targetSymbol}** (${asset.sector}):\n` +
          `• Giá hiện tại: \`${liveP}\` (${asset.priceChangePercent >= 0 ? "+" : ""}${asset.priceChangePercent.toFixed(2)}% | RS vs BTC: ${asset.rsVsBtc24h >= 0 ? "+" : ""}${asset.rsVsBtc24h}%)\n` +
          `• Vol 24h: **${formatUsd(asset.quoteVolume24h)}** | Funding: ${asset.fundingRatePct !== null ? `${asset.fundingRatePct}%` : "—"}\n` +
          `• Mã này nằm ngoài Top 40 dự phóng đa khung nên chưa chạy ChronoFractal chi tiết ạ.`,
      };
    }

    const verdict = evaluateLocalAiMatrix({
      symbol: targetSymbol,
      lastPrice: liveP,
      direction: fc!.direction,
      triggerState: fc!.triggerState,
      score: fc!.score,
      entryDriftPct: fc!.entryDriftPct,
      riskRewardRatio: fc!.riskRewardRatio,
      effectiveRR: fc!.effectiveRRAtCurrentPrice,
      tf1d: fc!.tf1d,
      tf1h: fc!.tf1h,
      tf5m: fc!.tf5m,
      fundingRatePct: fc!.fundingRatePct,
      takerBuyPct1h: fc!.takerBuyPct1h,
      rOi1h: fc!.rOi1h,
      oiChange1hPct: fc!.oiChange1hPct,
      oiRegime: fc!.oiRegime,
      oiReady: fc!.oiReady,
      rsVsBtc24h: fc!.rsVsBtc24h,
      activeOrder: openOrd
        ? {
            side: openOrd.side,
            status: openOrd.status === "PENDING" ? "PENDING" : "ACTIVE",
            entryPrice: openOrd.entryPrice,
            slPrice: openOrd.slPrice,
            tpPrice: openOrd.tpPrice,
            pnl: openOrd.pnl,
          }
        : null,
    });

    const tfLine = `1D: **${fc!.tf1d.bias} (${fc!.tf1d.probability}%)** • 1H: **${fc!.tf1h.bias} (${fc!.tf1h.probability}%)** • 5M: **${fc!.tf5m ? `${fc!.tf5m.bias} (${fc!.tf5m.probability}%)` : "Đang nạp"}**`;
    const planLine = `Entry: \`${fc!.suggestedEntry}\` | SL: \`${fc!.stopLoss}\` (${fc!.slDistancePct ?? "—"}%) | TP1: \`${fc!.takeProfit1}\` → TP3: \`${fc!.takeProfit3}\` | R:R **1:${fc!.riskRewardRatio}** (${fc!.optimalLeverage}x)`;
    const oiLine = formatOiBrainSummary(fc!);

    return {
      intent: "SYMBOL_DEEP_ANALYSIS",
      resolvedSymbol: targetSymbol,
      resolvedSector: fc!.sector,
      followUpSuggestions: [
        "Giải thích sâu dòng tiền & bẫy?",
        "Cách chốt lời & dời SL?",
        "Kiểm tra các lệnh đang mở",
      ],
      text:
        `🔍 **Phân tích ${targetSymbol}** [${fc!.tier} • ${fc!.score}/100] — Giá live: \`${liveP}\`\n` +
        `• **Đa khung:** ${tfLine}\n` +
        `• **Kế hoạch:** ${planLine}\n` +
        (oiLine ? `• **Dòng tiền OI:** ${oiLine}\n` : "") +
        `• **Nhận định:** ${verdict.headline}\n` +
        `• **Hành động đề xuất:** ${verdict.actionPlan}`,
    };
  }

  // 7. Fallback gợi mở & hỏi ngược thông minh để nắm đúng nhu cầu
  return {
    intent: "FALLBACK",
    resolvedSymbol: ctx.lastDiscussedSymbol,
    resolvedSector: ctx.lastDiscussedSector ?? null,
    followUpSuggestions: [
      "Kèo nào ngon nhất lúc này?",
      "Bắt đầu từ đâu cho người mới?",
      "Tại sao không vào lệnh / lệch số dư?",
    ],
    text:
      "Em muốn hỗ trợ đúng trọng tâm nhất cho anh — hiện anh đang cần em giúp về **nhóm nào** ạ?\n" +
      "1. **Soi kèo & Thị trường:** *\"Kèo nào ngon nhất lúc này?\"*, *\"Phân tích giúp em BTCUSDT\"*\n" +
      "2. **Quản trị Vốn & Lệnh mở:** *\"Kiểm tra các lệnh đang mở\"*, *\"Vốn 500 đô thì cấu hình sao?\"*\n" +
      "3. **Người mới & Kết nối Sàn:** *\"Bắt đầu từ đâu cho người mới?\"*, *\"Cách tạo API Key & Test Demo?\"*\n" +
      "4. **Xử lý Sự cố / Hỏi tại sao:** *\"Tại sao có kèo vàng mà Auto không vào?\"*, *\"Tại sao tiền ví giảm?\"*",
  };
}
