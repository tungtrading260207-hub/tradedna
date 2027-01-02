import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CandleRingBuffer } from "../core/ringBuffer";
import { CircuitBreaker, CircuitOpenError } from "../core/circuitBreaker";
import { LocalDatabase } from "../storage/sqlite";

describe("Bước 1 — Hạ tầng Electron PC (RingBuffer, CircuitBreaker, SQLite WAL)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CandleRingBuffer giữ dung lượng cố định, cập nhật nến đang chạy O(1) và chặn nến cũ", () => {
    const rb = new CandleRingBuffer(10);
    for (let i = 1; i <= 15; i++) {
      rb.push({
        openTime: i * 300_000,
        open: 100 + i,
        high: 105 + i,
        low: 95 + i,
        close: 102 + i,
        volume: 1000 * i,
        closeTime: i * 300_000 + 299_999,
      });
    }

    expect(rb.size).toBe(10);
    const arr = rb.toArray();
    expect(arr[0].openTime).toBe(6 * 300_000);
    expect(arr[9].openTime).toBe(15 * 300_000);

    // Cập nhật nến đang chạy (cùng openTime với nến cuối)
    rb.push({
      openTime: 15 * 300_000,
      open: 115,
      high: 130,
      low: 110,
      close: 128,
      volume: 99999,
      closeTime: 15 * 300_000 + 299_999,
    });
    expect(rb.size).toBe(10);
    expect(rb.latest()?.close).toBe(128);

    // Bỏ qua nến cũ hơn nến cuối
    rb.push({
      openTime: 14 * 300_000,
      open: 1,
      high: 1,
      low: 1,
      close: 1,
      volume: 1,
      closeTime: 14 * 300_000 + 299_999,
    });
    expect(rb.latest()?.openTime).toBe(15 * 300_000);
  });

  it("CircuitBreaker ngắt mạch khi lỗi liên tiếp hoặc gặp 429, và hồi phục qua HALF_OPEN", async () => {
    const cb = new CircuitBreaker({
      name: "TEST_FAPI",
      failureThreshold: 3,
      cooldownMs: 50,
      halfOpenMaxSuccess: 1,
    });

    for (let i = 0; i < 3; i++) {
      await expect(
        cb.execute(async () => {
          throw new Error("Network timeout");
        })
      ).rejects.toThrow("Network timeout");
    }

    expect(cb.getSnapshot().state).toBe("OPEN");
    await expect(cb.execute(async () => "ok")).rejects.toBeInstanceOf(CircuitOpenError);

    // Chờ hết cooldown để sang HALF_OPEN rồi hồi phục CLOSED
    await new Promise((r) => setTimeout(r, 70));
    const ok = await cb.execute(async () => "recovered");
    expect(ok).toBe("recovered");
    expect(cb.getSnapshot().state).toBe("CLOSED");

    // Gặp 429 phải ngắt ngay lập tức
    await expect(
      cb.execute(async () => {
        throw new Error("HTTP 429 Too Many Requests");
      })
    ).rejects.toThrow("429");
    expect(cb.getSnapshot().state).toBe("OPEN");
    expect(cb.getSnapshot().remainingCooldownMs).toBeGreaterThan(30_000);
  });

  it("LocalDatabase bật WAL, lưu cấu hình vốn mặc định (2% / 5 lệnh) và upsert nến theo lô", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mrtungdna-db-"));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, "test.sqlite");
    const db = new LocalDatabase(dbPath);

    try {
      const stats = db.getStats();
      expect(stats.journalMode).toBe("wal");

      const cfg = db.getConfig();
      expect(cfg.riskPct).toBe(2.5);
      expect(cfg.maxOpenPositions).toBe(4);
      expect(cfg.maxOrdersPerSector).toBe(1);
      expect(cfg.executionMode).toBe("PAPER");

      const updated = db.saveConfig({ riskPct: 1.5, maxOpenPositions: 7 });
      expect(updated.riskPct).toBe(1.5);
      expect(updated.maxOpenPositions).toBe(7);

      const inserted = db.upsertCandlesBatch([
        {
          symbol: "BTCUSDT",
          interval: "5m",
          openTime: 1000,
          open: 90000,
          high: 90500,
          low: 89800,
          close: 90200,
          volume: 120,
        },
        {
          symbol: "BTCUSDT",
          interval: "5m",
          openTime: 2000,
          open: 90200,
          high: 90800,
          low: 90100,
          close: 90600,
          volume: 150,
        },
      ]);
      expect(inserted).toBe(2);

      // Upsert lại nến 2000 không tạo bản ghi trùng
      db.upsertCandlesBatch([
        {
          symbol: "BTCUSDT",
          interval: "5m",
          openTime: 2000,
          open: 90200,
          high: 90900,
          low: 90100,
          close: 90750,
          volume: 200,
        },
      ]);

      const recent = db.getRecentCandles("BTCUSDT", "5m", 10);
      expect(recent).toHaveLength(2);
      expect(recent[1].close).toBe(90750);

      // Kiểm chứng pruneOldData: xóa nến 5m cũ (openTime 1000, 2000 là năm 1970) nhưng giữ nến 5m mới và lệnh ACTIVE
      const now = Date.now();
      db.upsertCandlesBatch([
        {
          symbol: "BTCUSDT",
          interval: "5m",
          openTime: now - 60_000,
          open: 91000,
          high: 91200,
          low: 90900,
          close: 91100,
          volume: 50,
        },
      ]);
      db.upsertOrder({
        clientOrderId: "OLD_CLOSED",
        exchangeOrderId: null,
        symbol: "ETHUSDT",
        side: "LONG",
        mode: "PAPER",
        status: "CLOSED",
        entryPrice: 2000,
        slPrice: 1900,
        tpPrice: 2200,
        qty: 1,
        leverage: 5,
        riskPct: 2,
        pnl: 50,
        createdAt: 1000,
        updatedAt: 1000,
        metaJson: "{}",
      });
      db.upsertOrder({
        clientOrderId: "KEEP_ACTIVE",
        exchangeOrderId: null,
        symbol: "BTCUSDT",
        side: "LONG",
        mode: "PAPER",
        status: "ACTIVE",
        entryPrice: 90000,
        slPrice: 88000,
        tpPrice: 95000,
        qty: 0.1,
        leverage: 5,
        riskPct: 2,
        pnl: 10,
        createdAt: 1000,
        updatedAt: 1000,
        metaJson: "{}",
      });

      const pruned = db.pruneOldData(3);
      expect(pruned.deletedCandles).toBe(2);
      expect(pruned.deletedOrders).toBe(1);
      expect(db.getRecentCandles("BTCUSDT", "5m", 10)).toHaveLength(1);
      expect(db.getOrders(10).map((o) => o.clientOrderId)).toEqual(["KEEP_ACTIVE"]);

      // Kiểm tra oi_history upsert, truy vấn theo thứ tự thời gian và dọn rác > 7 ngày
      const oldTs = Date.now() - 8 * 86_400_000;
      const freshTs1 = Date.now() - 30 * 60_000;
      const freshTs2 = Date.now() - 15 * 60_000;
      db.upsertOiHistory("BTCUSDT", "15m", [
        { timestamp: oldTs, oiCoin: 1000, oiUsd: 90_000_000 },
        { timestamp: freshTs2, oiCoin: 1050, oiUsd: 95_000_000 },
        { timestamp: freshTs1, oiCoin: 1020, oiUsd: 92_000_000 },
      ]);
      db.pruneOldData(3);
      const oiRows = db.getOiHistory("BTCUSDT", "15m", 10);
      expect(oiRows).toHaveLength(2);
      expect(oiRows[0]!.timestamp).toBe(freshTs1);
      expect(oiRows[1]!.timestamp).toBe(freshTs2);
    } finally {
      db.close();
    }
  });
});
