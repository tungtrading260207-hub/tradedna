import fs from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";

export interface ExchangeCredentials {
  apiKey: string;
  apiSecret: string;
  testnet: boolean;
  updatedAt: number;
}

export interface VaultPublicStatus {
  hasKeys: boolean;
  encryptionAvailable: boolean;
  maskedApiKey: string | null;
  testnet: boolean;
  updatedAt: number | null;
}

/**
 * Két sắt cục bộ (Local Vault) mã hóa API Key/Secret bằng Windows DPAPI (Electron safeStorage).
 * Tuyệt đối không lưu văn bản thuần và không trả apiSecret ra Renderer UI.
 */
export class LocalVault {
  private readonly vaultFilePath: string;

  constructor(userDataDir: string) {
    fs.mkdirSync(userDataDir, { recursive: true });
    this.vaultFilePath = path.join(userDataDir, "binance-vault.enc");
  }

  isEncryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable();
  }

  saveCredentials(input: { apiKey: string; apiSecret: string; testnet?: boolean }): VaultPublicStatus {
    const apiKey = input.apiKey.trim();
    const apiSecret = input.apiSecret.trim();
    if (!apiKey || !apiSecret) {
      throw new Error("API Key và API Secret không được để trống.");
    }
    if (!this.isEncryptionAvailable()) {
      throw new Error("Hệ điều hành không hỗ trợ safeStorage mã hóa cục bộ.");
    }

    const payload: ExchangeCredentials = {
      apiKey,
      apiSecret,
      testnet: Boolean(input.testnet),
      updatedAt: Date.now(),
    };
    const encrypted = safeStorage.encryptString(JSON.stringify(payload));
    fs.writeFileSync(this.vaultFilePath, encrypted);
    return this.getPublicStatus();
  }

  loadCredentials(): ExchangeCredentials | null {
    if (!fs.existsSync(this.vaultFilePath) || !this.isEncryptionAvailable()) {
      return null;
    }
    try {
      const buf = fs.readFileSync(this.vaultFilePath);
      const decrypted = safeStorage.decryptString(buf);
      const parsed = JSON.parse(decrypted) as ExchangeCredentials;
      if (!parsed.apiKey || !parsed.apiSecret) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  clearCredentials(): VaultPublicStatus {
    if (fs.existsSync(this.vaultFilePath)) {
      fs.unlinkSync(this.vaultFilePath);
    }
    return this.getPublicStatus();
  }

  getPublicStatus(): VaultPublicStatus {
    const creds = this.loadCredentials();
    if (!creds) {
      return {
        hasKeys: false,
        encryptionAvailable: this.isEncryptionAvailable(),
        maskedApiKey: null,
        testnet: false,
        updatedAt: null,
      };
    }

    return {
      hasKeys: true,
      encryptionAvailable: this.isEncryptionAvailable(),
      maskedApiKey: maskKey(creds.apiKey),
      testnet: creds.testnet,
      updatedAt: creds.updatedAt,
    };
  }
}

function maskKey(key: string): string {
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}
