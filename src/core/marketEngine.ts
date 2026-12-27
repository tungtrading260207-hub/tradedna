export interface Kline {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  time?: number;
  openTime: number;
  closeTime?: number;
  quoteVolume?: number;
  tradesCount?: number;
  takerBuyVolume?: number;
  takerBuyQuoteVolume?: number;
  isLive?: boolean;
}
