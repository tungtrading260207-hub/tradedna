export interface RingBufferCandle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
  quoteVolume?: number;
  tradesCount?: number;
  takerBuyVolume?: number;
  takerBuyQuoteVolume?: number;
}

/**
 * Bộ đệm vòng cố định dung lượng trong RAM cho từng cặp (symbol, interval).
 * Đảm bảo bộ nhớ không phình khi chạy 24/7 và cập nhật nến đang chạy trong O(1).
 */
export class CandleRingBuffer {
  private readonly capacity: number;
  private readonly buffer: Array<RingBufferCandle | undefined>;
  private head = 0; // Vị trí phần tử cũ nhất
  private count = 0;

  constructor(capacity = 500) {
    if (!Number.isInteger(capacity) || capacity < 10) {
      throw new Error(`Dung lượng CandleRingBuffer không hợp lệ: ${capacity}`);
    }
    this.capacity = capacity;
    this.buffer = new Array<RingBufferCandle | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  get maxCapacity(): number {
    return this.capacity;
  }

  /**
   * Nạp hoặc cập nhật nến theo openTime tăng dần.
   * Nếu openTime trùng với nến mới nhất, ghi đè tại chỗ (O(1)).
   * Nếu openTime cũ hơn nến mới nhất, bỏ qua để bảo vệ tính đơn điệu thời gian.
   */
  push(candle: RingBufferCandle): void {
    if (!Number.isFinite(candle.openTime) || !Number.isFinite(candle.close)) {
      return;
    }

    if (this.count > 0) {
      const lastIdx = (this.head + this.count - 1) % this.capacity;
      const last = this.buffer[lastIdx];
      if (last) {
        if (candle.openTime === last.openTime) {
          this.buffer[lastIdx] = candle;
          return;
        }
        if (candle.openTime < last.openTime) {
          return;
        }
      }
    }

    if (this.count < this.capacity) {
      const writeIdx = (this.head + this.count) % this.capacity;
      this.buffer[writeIdx] = candle;
      this.count++;
    } else {
      // Ghi đè phần tử cũ nhất và dịch chuyển head
      this.buffer[this.head] = candle;
      this.head = (this.head + 1) % this.capacity;
    }
  }

  pushBatch(candles: RingBufferCandle[]): void {
    const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
    for (const c of sorted) {
      this.push(c);
    }
  }

  latest(): RingBufferCandle | undefined {
    if (this.count === 0) return undefined;
    const lastIdx = (this.head + this.count - 1) % this.capacity;
    return this.buffer[lastIdx];
  }

  toArray(): RingBufferCandle[] {
    if (this.count === 0) return [];
    const result = new Array<RingBufferCandle>(this.count);
    for (let i = 0; i < this.count; i++) {
      const idx = (this.head + i) % this.capacity;
      result[i] = this.buffer[idx] as RingBufferCandle;
    }
    return result;
  }

  clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}
