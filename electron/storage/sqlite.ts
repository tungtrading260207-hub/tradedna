import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface RiskAndEngineConfig {
  riskPct: number;
  maxOpenPositions: number;
  dailyMaxDrawdownPct: number;
  executionMode: "PAPER" | "LIVE";
  autoTradeEnabled: boolean;
  minQuoteVolume24hUsdt: number;
  minForecastProbability: number;
  minRiskRewardRatio: number;
  maxEntryDriftPct: number;
  maxRiskCapitalUsdt?: number;
  maxOrdersPerSector?: number;
  scalpEnabled?: boolean;
  scalpMaxOpenPositions?: number;
  scalpRiskPct?: number;
  metaLabelingEnabled?: boolean;
}

export const DEFAULT_ENGINE_CONFIG: RiskAndEngineConfig = {
  riskPct: 2.5,
  maxOpenPositions: 4,
  dailyMaxDrawdownPct: 8,
  executionMode: "PAPER",
  autoTradeEnabled: false,
  minQuoteVolume24hUsdt: 3_000_000,
  minForecastProbability: 75,
  minRiskRewardRatio: 1.5,
  maxEntryDriftPct: 1.2,
  maxRiskCapitalUsdt: 0,
  maxOrdersPerSector: 1,
  scalpEnabled: true,
  scalpMaxOpenPositions: 6,
  scalpRiskPct: 2.0,
  metaLabelingEnabled: true,
};

export interface CandleRow {
  symbol: string;
  interval: string;
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume?: number;
  tradesCount?: number;
  takerBuyVolume?: number;
  takerBuyQuoteVolume?: number;
}

export interface OrderRecord {
  clientOrderId: string;
  exchangeOrderId: string | null;
  symbol: string;
  side: "LONG" | "SHORT";
  mode: "PAPER" | "LIVE";
  status: "PENDING" | "ACTIVE" | "CLOSED" | "CANCELLED";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  qty: number;
  leverage: number;
  riskPct: number;
  pnl: number;
  createdAt: number;
  updatedAt: number;
  metaJson: string;
}

export interface DbStats {
  dbPath: string;
  journalMode: string;
  candleCount: number;
  rankingCount: number;
  orderCount: number;
  logCount: number;
  fileSizeBytes: number;
}

/**
 * Kho lưu trữ SQLite cục bộ chạy chế độ WAL, hoàn toàn độc lập trên PC.
 */
export class LocalDatabase {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.configurePragmas();
    this.initSchema();
  }

  private configurePragmas(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
    `);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS candles (
        symbol TEXT NOT NULL,
        interval TEXT NOT NULL,
        open_time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        quote_volume REAL,
        trades_count INTEGER,
        taker_buy_volume REAL,
        taker_buy_quote_volume REAL,
        PRIMARY KEY (symbol, interval, open_time)
      );

      CREATE INDEX IF NOT EXISTS idx_candles_lookup
        ON candles(symbol, interval, open_time DESC);

      CREATE TABLE IF NOT EXISTS rankings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        sector TEXT NOT NULL,
        score REAL NOT NULL,
        bias TEXT NOT NULL,
        prob_1d REAL,
        prob_1h REAL,
        prob_5m REAL,
        entry REAL,
        sl REAL,
        tp1 REAL,
        tp2 REAL,
        tp3 REAL,
        rr REAL,
        state TEXT NOT NULL,
        quote_volume_24h REAL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_rankings_time
        ON rankings(updated_at DESC, sector, score DESC);

      CREATE TABLE IF NOT EXISTS orders (
        client_order_id TEXT PRIMARY KEY,
        exchange_order_id TEXT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        entry_price REAL NOT NULL,
        sl_price REAL NOT NULL,
        tp_price REAL,
        qty REAL NOT NULL,
        leverage INTEGER NOT NULL,
        risk_pct REAL NOT NULL,
        pnl REAL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        meta_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_orders_status
        ON orders(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_system_logs_time
        ON system_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS oi_history (
        symbol TEXT NOT NULL,
        interval TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        oi_coin REAL NOT NULL,
        oi_usd REAL NOT NULL,
        PRIMARY KEY (symbol, interval, timestamp)
      );

      CREATE INDEX IF NOT EXISTS idx_oi_history_sym_time
        ON oi_history(symbol, interval, timestamp DESC);
    `);
  }

  getConfig(): RiskAndEngineConfig {
    const stmt = this.db.prepare("SELECT value FROM app_config WHERE key = ?");
    const row = stmt.get("engine_config") as { value: string } | undefined;
    if (!row) {
      this.saveConfig(DEFAULT_ENGINE_CONFIG);
      return { ...DEFAULT_ENGINE_CONFIG };
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<RiskAndEngineConfig>;
      const merged = { ...DEFAULT_ENGINE_CONFIG, ...parsed };
      if (parsed.minForecastProbability === 65) {
        merged.minForecastProbability = 75;
        this.saveConfig({ minForecastProbability: 75 });
      }
      return merged;
    } catch {
      return { ...DEFAULT_ENGINE_CONFIG };
    }
  }

  saveConfig(partial: Partial<RiskAndEngineConfig>): RiskAndEngineConfig {
    const current = this.getConfigRaw() ?? DEFAULT_ENGINE_CONFIG;
    const merged: RiskAndEngineConfig = {
      ...current,
      ...partial,
      riskPct: clampNumber(partial.riskPct ?? current.riskPct, 0.25, 10),
      maxOpenPositions: Math.round(clampNumber(partial.maxOpenPositions ?? current.maxOpenPositions, 1, 20)),
      dailyMaxDrawdownPct: clampNumber(partial.dailyMaxDrawdownPct ?? current.dailyMaxDrawdownPct, 1, 30),
      minQuoteVolume24hUsdt: Math.max(1_000_000, partial.minQuoteVolume24hUsdt ?? current.minQuoteVolume24hUsdt),
      minForecastProbability: clampNumber(partial.minForecastProbability ?? current.minForecastProbability, 50, 95),
      minRiskRewardRatio: clampNumber(partial.minRiskRewardRatio ?? current.minRiskRewardRatio, 1.0, 10),
      maxEntryDriftPct: clampNumber(partial.maxEntryDriftPct ?? current.maxEntryDriftPct, 0.2, 5),
      maxOrdersPerSector: Math.round(clampNumber(partial.maxOrdersPerSector ?? current.maxOrdersPerSector ?? 1, 1, 3)),
      scalpEnabled: partial.scalpEnabled ?? current.scalpEnabled ?? true,
      scalpMaxOpenPositions: Math.round(clampNumber(partial.scalpMaxOpenPositions ?? current.scalpMaxOpenPositions ?? 6, 0, 10)),
      scalpRiskPct: clampNumber(partial.scalpRiskPct ?? current.scalpRiskPct ?? 2.0, 0.5, 5),
      metaLabelingEnabled: partial.metaLabelingEnabled ?? current.metaLabelingEnabled ?? true,
    };

    const stmt = this.db.prepare(`
      INSERT INTO app_config (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    stmt.run("engine_config", JSON.stringify(merged), Date.now());
    return merged;
  }

  private getConfigRaw(): RiskAndEngineConfig | null {
    const stmt = this.db.prepare("SELECT value FROM app_config WHERE key = ?");
    const row = stmt.get("engine_config") as { value: string } | undefined;
    if (!row) return null;
    try {
      return { ...DEFAULT_ENGINE_CONFIG, ...(JSON.parse(row.value) as Partial<RiskAndEngineConfig>) };
    } catch {
      return null;
    }
  }

  upsertCandlesBatch(rows: CandleRow[]): number {
    if (rows.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO candles (
        symbol, interval, open_time, open, high, low, close, volume,
        quote_volume, trades_count, taker_buy_volume, taker_buy_quote_volume
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, interval, open_time) DO UPDATE SET
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        quote_volume = excluded.quote_volume,
        trades_count = excluded.trades_count,
        taker_buy_volume = excluded.taker_buy_volume,
        taker_buy_quote_volume = excluded.taker_buy_quote_volume
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) {
        stmt.run(
          r.symbol,
          r.interval,
          r.openTime,
          r.open,
          r.high,
          r.low,
          r.close,
          r.volume,
          r.quoteVolume ?? null,
          r.tradesCount ?? null,
          r.takerBuyVolume ?? null,
          r.takerBuyQuoteVolume ?? null
        );
      }
      this.db.exec("COMMIT");
      return rows.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getPaperBalance(): number {
    const row = this.db.prepare("SELECT value FROM app_config WHERE key = ?").get("paper_balance") as
      | { value: string }
      | undefined;
    if (!row) {
      this.setPaperBalance(10_000);
      return 10_000;
    }
    const val = Number(row.value);
    return Number.isFinite(val) && val > 0 ? val : 10_000;
  }

  setPaperBalance(balance: number): number {
    const safe = Math.max(100, Math.round(balance * 100) / 100);
    this.db
      .prepare(
        `INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run("paper_balance", String(safe), Date.now());
    return safe;
  }

  upsertOrder(order: OrderRecord): void {
    this.db
      .prepare(
        `INSERT INTO orders (
          client_order_id, exchange_order_id, symbol, side, mode, status,
          entry_price, sl_price, tp_price, qty, leverage, risk_pct, pnl,
          created_at, updated_at, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(client_order_id) DO UPDATE SET
          exchange_order_id = excluded.exchange_order_id,
          status = excluded.status,
          entry_price = excluded.entry_price,
          sl_price = excluded.sl_price,
          tp_price = excluded.tp_price,
          qty = excluded.qty,
          leverage = excluded.leverage,
          pnl = excluded.pnl,
          updated_at = excluded.updated_at,
          meta_json = excluded.meta_json`
      )
      .run(
        order.clientOrderId,
        order.exchangeOrderId,
        order.symbol,
        order.side,
        order.mode,
        order.status,
        order.entryPrice,
        order.slPrice,
        order.tpPrice,
        order.qty,
        order.leverage,
        order.riskPct,
        order.pnl,
        order.createdAt,
        order.updatedAt,
        order.metaJson
      );
  }

  getOrders(limit = 100): OrderRecord[] {
    const rows = this.db
      .prepare(
        `SELECT
          client_order_id as clientOrderId,
          exchange_order_id as exchangeOrderId,
          symbol, side, mode, status,
          entry_price as entryPrice,
          sl_price as slPrice,
          tp_price as tpPrice,
          qty, leverage,
          risk_pct as riskPct,
          pnl,
          created_at as createdAt,
          updated_at as updatedAt,
          meta_json as metaJson
        FROM orders
        ORDER BY updated_at DESC
        LIMIT ?`
      )
      .all(limit) as unknown as OrderRecord[];
    return rows;
  }

  getDailyRealizedPnl(dayStartMs: number, mode: "PAPER" | "LIVE"): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(pnl), 0) as total
         FROM orders
         WHERE status = 'CLOSED' AND mode = ? AND updated_at >= ?`
      )
      .get(mode, dayStartMs) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  getRecentCandles(symbol: string, interval: string, limit = 500): CandleRow[] {
    const stmt = this.db.prepare(`
      SELECT
        symbol, interval, open_time as openTime, open, high, low, close, volume,
        quote_volume as quoteVolume, trades_count as tradesCount,
        taker_buy_volume as takerBuyVolume, taker_buy_quote_volume as takerBuyQuoteVolume
      FROM candles
      WHERE symbol = ? AND interval = ?
      ORDER BY open_time DESC
      LIMIT ?
    `);
    const rows = stmt.all(symbol, interval, limit) as unknown as CandleRow[];
    return rows.reverse();
  }

  appendLog(level: "INFO" | "WARN" | "ERROR", source: string, message: string): void {
    const stmt = this.db.prepare(
      "INSERT INTO system_logs (level, source, message, created_at) VALUES (?, ?, ?, ?)"
    );
    stmt.run(level, source, message, Date.now());
  }

  getRecentLogs(limit = 400, hoursWindow = 12): Array<{ id: number; level: string; source: string; message: string; created_at: number }> {
    const cutoff = Date.now() - Math.max(1, hoursWindow) * 3_600_000;
    const stmt = this.db.prepare(
      "SELECT id, level, source, message, created_at FROM system_logs WHERE created_at >= ? ORDER BY id DESC LIMIT ?"
    );
    return stmt.all(cutoff, limit) as unknown as Array<{
      id: number;
      level: string;
      source: string;
      message: string;
      created_at: number;
    }>;
  }

  insertRankingsBatch(
    rows: Array<{
      symbol: string;
      sector: string;
      score: number;
      bias: string;
      prob1d: number;
      prob1h: number;
      prob5m: number | null;
      entry: number;
      sl: number;
      tp1: number;
      tp2: number;
      tp3: number;
      rr: number;
      state: string;
      quoteVolume24h: number;
      updatedAt: number;
    }>
  ): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO rankings (
        symbol, sector, score, bias, prob_1d, prob_1h, prob_5m,
        entry, sl, tp1, tp2, tp3, rr, state, quote_volume_24h, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) {
        stmt.run(
          r.symbol,
          r.sector,
          r.score,
          r.bias,
          r.prob1d,
          r.prob1h,
          r.prob5m,
          r.entry,
          r.sl,
          r.tp1,
          r.tp2,
          r.tp3,
          r.rr,
          r.state,
          r.quoteVolume24h,
          r.updatedAt
        );
      }
      this.db.exec("COMMIT");
      return rows.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Tự động cắt tỉa dữ liệu cũ toàn diện để chống phình SQLite & ổ cứng khi chạy 24/7:
   * - rankings: giữ 3 ngày (dữ liệu từng phút)
   * - system_logs: giữ 24 giờ & tối đa 10,000 dòng mới nhất (chống phình SQLite)
   * - candles: 5m giữ 7 ngày (>2000 nến), 1h giữ 75 ngày (>1800 nến)
   * - orders: chỉ dọn lệnh đã CLOSED/CANCELLED quá 90 ngày (giữ nguyên ACTIVE/PENDING)
   */
  pruneOldData(retentionDays = 3): {
    deletedRankings: number;
    deletedLogs: number;
    deletedCandles: number;
    deletedOrders: number;
  } {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    const delRankings = this.db
      .prepare("DELETE FROM rankings WHERE updated_at < ?")
      .run(now - Math.max(1, retentionDays) * dayMs);

    const delLogsByAge = this.db
      .prepare("DELETE FROM system_logs WHERE created_at < ?")
      .run(now - dayMs);

    const delLogsByCap = this.db
      .prepare("DELETE FROM system_logs WHERE id NOT IN (SELECT id FROM system_logs ORDER BY id DESC LIMIT 10000)")
      .run();

    const delLogs = { changes: Number(delLogsByAge.changes) + Number(delLogsByCap.changes) };

    const delCandles5m = this.db
      .prepare("DELETE FROM candles WHERE interval = '5m' AND open_time < ?")
      .run(now - 7 * dayMs);

    const delCandles1h = this.db
      .prepare("DELETE FROM candles WHERE interval = '1h' AND open_time < ?")
      .run(now - 75 * dayMs);

    this.db.prepare("DELETE FROM oi_history WHERE timestamp < ?").run(now - 7 * dayMs);

    const delOrders = this.db
      .prepare("DELETE FROM orders WHERE status IN ('CLOSED', 'CANCELLED') AND updated_at < ?")
      .run(now - 90 * dayMs);

    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    return {
      deletedRankings: Number(delRankings.changes ?? 0),
      deletedLogs: Number(delLogs.changes ?? 0),
      deletedCandles: Number(delCandles5m.changes ?? 0) + Number(delCandles1h.changes ?? 0),
      deletedOrders: Number(delOrders.changes ?? 0),
    };
  }

  getStats(): DbStats {
    const modeRow = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string } | undefined;
    const candleRow = this.db.prepare("SELECT COUNT(*) as c FROM candles").get() as { c: number };
    const rankingRow = this.db.prepare("SELECT COUNT(*) as c FROM rankings").get() as { c: number };
    const orderRow = this.db.prepare("SELECT COUNT(*) as c FROM orders").get() as { c: number };
    const logRow = this.db.prepare("SELECT COUNT(*) as c FROM system_logs").get() as { c: number };

    let fileSizeBytes = 0;
    if (this.dbPath !== ":memory:" && fs.existsSync(this.dbPath)) {
      fileSizeBytes = fs.statSync(this.dbPath).size;
    }

    return {
      dbPath: this.dbPath,
      journalMode: modeRow?.journal_mode ?? "unknown",
      candleCount: Number(candleRow.c),
      rankingCount: Number(rankingRow.c),
      orderCount: Number(orderRow.c),
      logCount: Number(logRow.c),
      fileSizeBytes,
    };
  }

  upsertOiHistory(symbol: string, interval: string, points: Array<{ timestamp: number; oiCoin: number; oiUsd: number }>): void {
    if (points.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO oi_history (symbol, interval, timestamp, oi_coin, oi_usd)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(symbol, interval, timestamp) DO UPDATE SET
        oi_coin = excluded.oi_coin,
        oi_usd = excluded.oi_usd
    `);
    this.db.exec("BEGIN");
    try {
      for (const p of points) {
        stmt.run(symbol, interval, p.timestamp, p.oiCoin, p.oiUsd);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getOiHistory(symbol: string, interval = "15m", limit = 100): Array<{ timestamp: number; oiCoin: number; oiUsd: number }> {
    const stmt = this.db.prepare(`
      SELECT timestamp, oi_coin, oi_usd
      FROM oi_history
      WHERE symbol = ? AND interval = ?
      ORDER BY timestamp DESC
      LIMIT ?
    `);
    const rows = stmt.all(symbol, interval, limit) as Array<{ timestamp: number; oi_coin: number; oi_usd: number }>;
    return rows.reverse().map((r) => ({ timestamp: Number(r.timestamp), oiCoin: Number(r.oi_coin), oiUsd: Number(r.oi_usd) }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Bỏ qua nếu DB ở chế độ memory
    }
    this.db.close();
  }
}

function clampNumber(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}
