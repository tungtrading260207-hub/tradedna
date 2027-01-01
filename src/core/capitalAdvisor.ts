export interface CapitalRecommendation {
  tierId: "MICRO" | "SMALL" | "STANDARD" | "PRO";
  tierLabel: string;
  balanceUsdt: number;
  riskPct: number;
  maxOpenPositions: number;
  maxOrdersPerSector: number;
  dailyMaxDrawdownPct: number;
  minQuoteVolume24hUsdt: number;
  estimatedRiskUsdPerOrder: number;
  estimatedTotalMarginPct: string;
  headline: string;
  whyBullets: string[];
}

/**
 * Ma trận Cố vấn Quản trị Vốn Thực chiến 4 tầng (đã kiểm chứng trên 8,640 cây nến 5M toàn sàn):
 * - Cố định kỷ luật 1 lệnh/ngành (người dùng có thể tự nới tối đa 3 lệnh/ngành khi muốn).
 * - Kill-Switch ngày >= 3x Risk để chịu được chuỗi SL ngắn hạn trước khi tự ngắt bảo vệ.
 */
export function recommendCapitalConfig(balanceUsdt: number): CapitalRecommendation {
  const bal = Number.isFinite(balanceUsdt) && balanceUsdt > 0 ? balanceUsdt : 10_000;

  if (bal < 300) {
    const riskPct = 3;
    return {
      tierId: "MICRO",
      tierLabel: "Tầng Siêu Nhỏ ($100 – $300)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 4,
      maxOrdersPerSector: 1,
      dailyMaxDrawdownPct: 9,
      minQuoteVolume24hUsdt: 3_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~20% – 28% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 3% (~$${(bal * 0.03).toFixed(1)}/lệnh), tối đa 4 lệnh (1/ngành), Vol >= $3M, Kill-Switch 9%.`,
      whyBullets: [
        "Tại sao Risk 3% & tối đa 4 lệnh (1/ngành): Quy mô lệnh đủ vượt chuẩn MIN_NOTIONAL sàn thật, kiểm soát rủi ro và tránh sập chùm cùng ngành.",
        "Tại sao Vol 24h >= $3M: Phễu V13 đã chứng minh nhóm $3M–$15M mang lại biên độ sóng khỏe nhất mà vẫn đủ thanh khoản khớp lệnh.",
        "Tại sao Kill-Switch 9%: Tương đương 3 lệnh SL chuẩn trong ngày — bảo vệ tài khoản nhỏ trước các phiên biến động bất thường.",
      ],
    };
  }

  if (bal < 1000) {
    const riskPct = 2.5;
    return {
      tierId: "SMALL",
      tierLabel: "Tầng Vốn Nhỏ ($300 – $1,000)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 4,
      maxOrdersPerSector: 1,
      dailyMaxDrawdownPct: 8,
      minQuoteVolume24hUsdt: 3_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~18% – 24% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 2.5% (~$${(bal * 0.025).toFixed(1)}/lệnh), tối đa 4 lệnh (1/ngành), Vol >= $3M, Kill-Switch 8%.`,
      whyBullets: [
        "Tại sao Risk 2.5% & 4 lệnh (1/ngành): Điểm cân bằng tối ưu nhất đã kiểm chứng trên 8,640 nến 5M — tăng trưởng mạnh nhưng giữ MaxDD thấp.",
        "Tại sao Vol 24h >= $3M: Tận dụng trọn vẹn Phễu V13 (120 mã), không bỏ sót các đồng Mid-cap bùng nổ sớm.",
        "Tại sao Kill-Switch 8%: Tự ngắt sau ~3 lệnh thua liên tiếp trong ngày để bảo vệ vốn gốc.",
      ],
    };
  }

  if (bal <= 5000) {
    const riskPct = 2.5;
    return {
      tierId: "STANDARD",
      tierLabel: "Tầng Tiêu Chuẩn ($1,000 – $5,000)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 4,
      maxOrdersPerSector: 1,
      dailyMaxDrawdownPct: 8,
      minQuoteVolume24hUsdt: 3_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~18% – 24% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 2.5% (~$${(bal * 0.025).toFixed(1)}/lệnh), tối đa 4 lệnh (1/ngành), Vol >= $3M, Kill-Switch 8%.`,
      whyBullets: [
        "Tại sao Risk 2.5% & 4 lệnh (1/ngành): Cấu hình tối ưu đã kiểm chứng toàn sàn 5M, tránh trùng sóng ngành và tối đa hóa lợi nhuận ròng.",
        "Tại sao Vol 24h >= $3M & Kill-Switch 8%: Phễu V13 lọc sạch đi ngang từ cửa vào, kết hợp cắt lỗ sớm -0.30R giúp đường cong vốn tăng ổn định.",
      ],
    };
  }

  const riskPct = 2.5;
  return {
    tierId: "PRO",
    tierLabel: "Tầng Vốn Lớn (> $5,000)",
    balanceUsdt: bal,
    riskPct,
    maxOpenPositions: 6,
    maxOrdersPerSector: 1,
    dailyMaxDrawdownPct: 8,
    minQuoteVolume24hUsdt: 5_000_000,
    estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
    estimatedTotalMarginPct: "~20% – 26% ví",
    headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 2.5% (~$${(bal * 0.025).toFixed(1)}/lệnh), tối đa 6 lệnh (1/ngành), Vol 24h >= $5M, Kill-Switch 8%.`,
    whyBullets: [
      "Tại sao Risk 2.5% & 6 lệnh (1/ngành): Tối ưu hiệu suất vốn lớn mà vẫn giữ kỷ luật mỗi ngành chỉ giữ 1 vị thế dẫn dắt.",
      "Tại sao Vol 24h >= $5M (thay vì $25M): Đủ thanh khoản dày cho lệnh lớn hạn chế trượt giá, đồng thời vẫn bắt được nhóm Mid-cap mạnh trong Phễu V13.",
    ],
  };
}
