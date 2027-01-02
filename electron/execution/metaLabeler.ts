import type { ForecastRankingItem } from "../forecast/multiTimeframeEngine";

/**
 * 7 đặc trưng cốt lõi đã kiểm chứng Out-of-Sample trên 8,640 nến 5M (0.12% & 0.20%):
 * [isSuper, btcSideway, dirSmartBias, dirRsBtc, volSpike5m, ret1hMomentum, openSaturation]
 */
export const META_FEATURE_COUNT = 7;

export interface MetaLabeledSample {
  x: number[];
  y: 0 | 1;
}

export function buildCoreMetaFeatures(params: {
  item: ForecastRankingItem;
  btcSideway: boolean;
  openOrdersCount: number;
}): number[] {
  const { item, btcSideway, openOrdersCount } = params;
  const dirSign = item.direction === "SHORT" ? -1 : 1;
  const isSuper = item.isSuper ? 1 : 0;
  const btcSide = btcSideway ? 1 : 0;
  const dirSmartBias = Math.max(-1, Math.min(1, (item.smartBias ?? 0) * dirSign));
  const dirRsBtc = Math.max(-3, Math.min(3, ((item.rsVsBtc24h ?? 0) * dirSign) / 5));
  const volSpike5m = Math.max(0, Math.min(3, item.volSpike5m ?? 1.0));
  const ret1hMomentum = Math.max(-2, Math.min(2, ((item.ret1hPct5m ?? 0) * dirSign) / 5));
  const openSaturation = Math.min(1, Math.max(0, openOrdersCount / 10));

  return [isSuper, btcSide, dirSmartBias, dirRsBtc, volSpike5m, ret1hMomentum, openSaturation];
}

export class OnlineMetaLabeler {
  private weights: number[] = new Array(META_FEATURE_COUNT).fill(0);
  private bias = 0;
  private means: number[] = new Array(META_FEATURE_COUNT).fill(0);
  private stds: number[] = new Array(META_FEATURE_COUNT).fill(1);
  private trained = false;

  private static sigmoid(z: number): number {
    if (z > 20) return 1 - 1e-9;
    if (z < -20) return 1e-9;
    return 1 / (1 + Math.exp(-z));
  }

  /**
   * Huấn luyện Online L2-Logistic Regression với Exponential Time-Decay (mặc định 0.975).
   * Lưu ý: `samples` phải sắp xếp theo thứ tự thời gian tăng dần (phần tử cuối `n - 1` là lệnh mới nhất).
   */
  fit(samples: MetaLabeledSample[], epochs = 250, lr = 0.05, l2Lambda = 0.25, timeDecay = 0.975): boolean {
    const n = samples.length;
    if (n < 30) {
      this.trained = false;
      return false;
    }

    const decay = timeDecay > 0 && timeDecay <= 1 ? timeDecay : 1.0;
    const sampleW = new Array<number>(n);
    let sumW = 0;
    for (let i = 0; i < n; i++) {
      const w = decay < 1.0 ? Math.pow(decay, n - 1 - i) : 1.0;
      sampleW[i] = w;
      sumW += w;
    }
    if (sumW <= 0) sumW = n;

    const means = new Array(META_FEATURE_COUNT).fill(0);
    const stds = new Array(META_FEATURE_COUNT).fill(0);
    for (let i = 0; i < n; i++) {
      const sw = sampleW[i]!;
      for (let j = 0; j < META_FEATURE_COUNT; j++) means[j] += samples[i]!.x[j]! * sw;
    }
    for (let j = 0; j < META_FEATURE_COUNT; j++) means[j] /= sumW;

    for (let i = 0; i < n; i++) {
      const sw = sampleW[i]!;
      for (let j = 0; j < META_FEATURE_COUNT; j++) {
        const d = samples[i]!.x[j]! - means[j]!;
        stds[j] += d * d * sw;
      }
    }
    for (let j = 0; j < META_FEATURE_COUNT; j++) {
      stds[j] = Math.sqrt(stds[j]! / sumW);
      if (stds[j]! < 1e-6) stds[j] = 1;
    }
    this.means = means;
    this.stds = stds;

    const w = new Array(META_FEATURE_COUNT).fill(0);
    let b = 0;
    for (let ep = 0; ep < epochs; ep++) {
      const gw = new Array(META_FEATURE_COUNT).fill(0);
      let gb = 0;
      for (let i = 0; i < n; i++) {
        const s = samples[i]!;
        const sw = sampleW[i]!;
        let z = b;
        for (let j = 0; j < META_FEATURE_COUNT; j++) {
          z += w[j]! * ((s.x[j]! - means[j]!) / stds[j]!);
        }
        const err = (OnlineMetaLabeler.sigmoid(z) - s.y) * sw;
        gb += err;
        for (let j = 0; j < META_FEATURE_COUNT; j++) {
          gw[j] += err * ((s.x[j]! - means[j]!) / stds[j]!);
        }
      }
      b -= lr * (gb / sumW);
      for (let j = 0; j < META_FEATURE_COUNT; j++) {
        w[j] -= lr * (gw[j]! / sumW + l2Lambda * w[j]!);
      }
    }
    this.weights = w;
    this.bias = b;
    this.trained = true;
    return true;
  }

  predictProb(x: number[]): number {
    if (!this.trained) {
      // Cold-start prior khi chưa đủ 30 lệnh lịch sử có đủ metaFeatures
      const isSuper = x[0] === 1;
      const btcSide = x[1] === 1;
      const dirRsBtc = x[3] ?? 0;
      return Math.max(0.35, Math.min(0.75, 0.55 + (isSuper ? 0.08 : 0) - (btcSide ? 0.05 : 0) + (dirRsBtc > 0.6 ? 0.03 : 0)));
    }
    let z = this.bias;
    for (let j = 0; j < META_FEATURE_COUNT; j++) {
      z += this.weights[j]! * ((x[j]! - this.means[j]!) / this.stds[j]!);
    }
    return OnlineMetaLabeler.sigmoid(z);
  }

  getFeatureWeights(): Array<{ key: string; label: string; weight: number }> {
    const defs: Array<{ key: string; label: string }> = [
      { key: "isSuper", label: "Siêu Kèo (S-TIER)" },
      { key: "btcSideway", label: "BTC Đi ngang" },
      { key: "dirSmartBias", label: "Dòng tiền Chủ động" },
      { key: "dirRsBtc", label: "Sức mạnh vượt BTC (RS)" },
      { key: "volSpike5m", label: "Volume đột biến 5M" },
      { key: "ret1hMomentum", label: "Đà tăng/giảm 1H" },
      { key: "openSaturation", label: "Mật độ vị thế mở" },
    ];
    if (!this.trained) return [];
    return defs.map((d, i) => ({
      key: d.key,
      label: d.label,
      weight: Math.round((this.weights[i] ?? 0) * 1000) / 1000,
    }));
  }
}

/**
 * Chuyển P(win) thành hệ số Bet Size động (0.50x .. 1.35x).
 * Không lọc bỏ lệnh (chỉ điều chỉnh tỷ trọng rủi ro từ 50% đến 135%) đúng theo kịch bản vô địch 02_GD2_META_0.50_1.35.
 */
export function computeMetaBetScale(prob: number, minScale = 0.5, maxScale = 1.35): number {
  const t = Math.max(0, Math.min(1, (prob - 0.35) / (0.72 - 0.35)));
  return Math.round((minScale + t * (maxScale - minScale)) * 100) / 100;
}
