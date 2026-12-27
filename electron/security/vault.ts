import crypto from "node:crypto";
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
  private readonly usbAesKey: Buffer | null;

  constructor(userDataDir: string, usbHardwareKey?: string | null) {
    fs.mkdirSync(userDataDir, { recursive: true });
    this.vaultFilePath = path.join(userDataDir, "binance-vault.enc");
    this.usbAesKey = usbHardwareKey
      ? crypto.scryptSync(usbHardwareKey, "TRADEDNA_USB_VAULT_SALT_V1", 32)
      : null;
  }

  isEncryptionAvailable(): boolean {
    return this.usbAesKey ? true : safeStorage.isEncryptionAvailable();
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
    const json = JSON.stringify(payload);
    if (this.usbAesKey) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", this.usbAesKey, iv);
      const enc = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      fs.writeFileSync(this.vaultFilePath, Buffer.concat([Buffer.from("TDNAUSB1"), iv, tag, enc]));
    } else {
      const encrypted = safeStorage.encryptString(json);
      fs.writeFileSync(this.vaultFilePath, encrypted);
    }
    return this.getPublicStatus();
  }

  loadCredentials(): ExchangeCredentials | null {
    if (!fs.existsSync(this.vaultFilePath) || !this.isEncryptionAvailable()) {
      return null;
    }
    try {
      const buf = fs.readFileSync(this.vaultFilePath);
      let decrypted = "";
      if (this.usbAesKey) {
        if (buf.length < 36 || buf.subarray(0, 8).toString("utf8") !== "TDNAUSB1") {
          return null;
        }
        const iv = buf.subarray(8, 20);
        const tag = buf.subarray(20, 36);
        const enc = buf.subarray(36);
        const decipher = crypto.createDecipheriv("aes-256-gcm", this.usbAesKey, iv);
        decipher.setAuthTag(tag);
        decrypted = Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
      } else {
        decrypted = safeStorage.decryptString(buf);
      }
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
