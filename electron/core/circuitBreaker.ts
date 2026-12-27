export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold?: number;
  cooldownMs?: number;
  halfOpenMaxSuccess?: number;
}

export class CircuitOpenError extends Error {
  readonly retryAfterMs: number;
  constructor(name: string, retryAfterMs: number) {
    super(`Cầu dao [${name}] đang NGẮT để bảo vệ hệ thống. Thử lại sau ${Math.ceil(retryAfterMs / 1000)}s.`);
    this.name = "CircuitOpenError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Cầu dao tự ngắt (Circuit Breaker) bảo vệ các kết nối API sàn ngoại vi.
 * Hỗ trợ ép thời gian hồi phục khi gặp HTTP 429 / 418 (Rate Limit / IP Ban Warning).
 */
export class CircuitBreaker {
  readonly name: string;
  private readonly failureThreshold: number;
  private readonly defaultCooldownMs: number;
  private readonly halfOpenMaxSuccess: number;

  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private halfOpenSuccessCount = 0;
  private openedUntil = 0;
  private lastErrorMessage = "";

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.defaultCooldownMs = options.cooldownMs ?? 30_000;
    this.halfOpenMaxSuccess = options.halfOpenMaxSuccess ?? 2;
  }

  getSnapshot() {
    const now = Date.now();
    return {
      name: this.name,
      state: this.getEffectiveState(now),
      failureCount: this.failureCount,
      remainingCooldownMs: Math.max(0, this.openedUntil - now),
      lastErrorMessage: this.lastErrorMessage,
    };
  }

  private getEffectiveState(now: number): CircuitState {
    if (this.state === "OPEN" && now >= this.openedUntil) {
      this.state = "HALF_OPEN";
      this.halfOpenSuccessCount = 0;
    }
    return this.state;
  }

  canExecute(): boolean {
    return this.getEffectiveState(Date.now()) !== "OPEN";
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const current = this.getEffectiveState(now);
    if (current === "OPEN") {
      throw new CircuitOpenError(this.name, Math.max(0, this.openedUntil - now));
    }

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const retryMs = this.extractRateLimitCooldown(msg);
      this.recordFailure(msg, retryMs);
      throw err;
    }
  }

  recordSuccess(): void {
    if (this.state === "HALF_OPEN") {
      this.halfOpenSuccessCount++;
      if (this.halfOpenSuccessCount >= this.halfOpenMaxSuccess) {
        this.state = "CLOSED";
        this.failureCount = 0;
        this.halfOpenSuccessCount = 0;
        this.lastErrorMessage = "";
      }
      return;
    }
    this.state = "CLOSED";
    this.failureCount = 0;
    this.lastErrorMessage = "";
  }

  recordFailure(reason: string, customCooldownMs?: number): void {
    this.lastErrorMessage = reason;
    this.failureCount++;

    if (customCooldownMs && customCooldownMs > 0) {
      this.trip(customCooldownMs);
      return;
    }

    if (this.state === "HALF_OPEN" || this.failureCount >= this.failureThreshold) {
      this.trip(this.defaultCooldownMs);
    }
  }

  private trip(cooldownMs: number): void {
    this.state = "OPEN";
    this.openedUntil = Date.now() + cooldownMs;
    this.halfOpenSuccessCount = 0;
  }

  private extractRateLimitCooldown(message: string): number | undefined {
    if (message.includes("418")) return 120_000;
    if (message.includes("429")) return 60_000;
    return undefined;
  }
}
