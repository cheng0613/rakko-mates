import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DesktopCredentialBackend } from '@rakko/contracts';

export interface VaultCryptoBackend {
  readonly kind: DesktopCredentialBackend;
  encrypt(plaintext: string): Buffer;
  decrypt(ciphertext: Buffer): string;
}

export interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

function detectOsBackendName(platform: NodeJS.Platform, selected?: string): DesktopCredentialBackend {
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return 'keychain';
  if (selected && /gnome|kwallet|secret/i.test(selected)) return 'libsecret';
  return 'safe_storage';
}

/**
 * Wraps Electron's safeStorage (Windows DPAPI / macOS Keychain / Linux Secret Service).
 * Falls back to local AES-256-GCM only when OS keyring is unavailable (e.g. headless CI/unit tests).
 */
export function createVaultCryptoBackend(
  dataDir: string,
  safeStorage?: ElectronSafeStorageLike | null,
  platform: NodeJS.Platform = process.platform,
): VaultCryptoBackend {
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    const selected = typeof safeStorage.getSelectedStorageBackend === 'function'
      ? safeStorage.getSelectedStorageBackend()
      : undefined;
    const kind = detectOsBackendName(platform, selected);
    return {
      kind,
      encrypt: (plaintext) => safeStorage.encryptString(plaintext),
      decrypt: (ciphertext) => safeStorage.decryptString(ciphertext),
    };
  }

  // shortcut: headless/CI fallback when OS keyring daemon is absent; Electron on Windows 11/macOS always uses DPAPI/Keychain
  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, '.vault_fallback.key');
  let key: Buffer;
  if (fs.existsSync(keyFile)) {
    key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  } else {
    key = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  }

  return {
    kind: 'fallback_aes',
    encrypt(plaintext: string): Buffer {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, enc]);
    },
    decrypt(ciphertext: Buffer): string {
      if (ciphertext.length < 28) throw new Error('Corrupted vault entry');
      const iv = ciphertext.subarray(0, 12);
      const tag = ciphertext.subarray(12, 28);
      const body = ciphertext.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    },
  };
}

interface VaultDiskPayload {
  version: 1;
  backend: DesktopCredentialBackend;
  entries: Record<string, string>;
}

const ENTRY_PREFIX = 'enc:v1:';

/**
 * OS-encrypted key-value credential store for local Solo access tokens and cloud team credentials.
 * Never persists plaintext secrets to disk.
 */
export class SecureVault {
  private readonly filePath: string;
  private readonly backend: VaultCryptoBackend;
  private entries: Record<string, string> = {};

  constructor(dataDir: string, backend: VaultCryptoBackend) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, 'vault.json');
    this.backend = backend;
    this.load();
  }

  get backendKind(): DesktopCredentialBackend {
    return this.backend.kind;
  }

  get vaultFilePath(): string {
    return this.filePath;
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<VaultDiskPayload>;
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        this.entries = { ...parsed.entries };
      }
    } catch {
      this.entries = {};
    }
  }

  private persist(): void {
    const payload: VaultDiskPayload = {
      version: 1,
      backend: this.backend.kind,
      entries: this.entries,
    };
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  has(key: string): boolean {
    const raw = this.entries[key];
    return typeof raw === 'string' && raw.startsWith(ENTRY_PREFIX);
  }

  set(key: string, plaintext: string): void {
    const buf = this.backend.encrypt(plaintext);
    this.entries[key] = `${ENTRY_PREFIX}${buf.toString('base64')}`;
    this.persist();
  }

  get(key: string): string | null {
    const raw = this.entries[key];
    if (!raw || !raw.startsWith(ENTRY_PREFIX)) return null;
    try {
      const buf = Buffer.from(raw.slice(ENTRY_PREFIX.length), 'base64');
      return this.backend.decrypt(buf);
    } catch {
      return null;
    }
  }

  delete(key: string): boolean {
    if (!(key in this.entries)) return false;
    delete this.entries[key];
    this.persist();
    return true;
  }

  getOrCreateLocalAccessToken(key = 'profile:local_solo'): string {
    const existing = this.get(key);
    if (existing && existing.startsWith('rk_local_')) return existing;
    const generated = `rk_local_${crypto.randomBytes(24).toString('hex')}`;
    this.set(key, generated);
    return generated;
  }
}
