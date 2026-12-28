import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RakkoError } from '@rakko/contracts';

const ENVELOPE_PREFIX = 'v1';
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

export interface KeyRing {
  activeVersion: number;
  keys: Map<number, Buffer>;
}

export function parseMasterKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new RakkoError('INVALID_PARAMS', `Master key must decode to ${KEY_BYTES} bytes (256-bit)`);
  }
  return buf;
}

/**
 * Loads or generates a local 256-bit AES master key stored with 0600 permissions.
 * shortcut: file-backed 0600 KEK for cross-platform M1 Solo; upgrade to native Windows DPAPI / macOS Keychain / Linux libsecret wrapper before v0.2 GA.
 */
export function loadOrCreateLocalMasterKey(dataDir: string): Buffer {
  const envKey = process.env.RAKKO_MASTER_KEY;
  if (envKey) return parseMasterKeyMaterial(envKey);

  const keyPath = path.join(dataDir, 'master.key');
  if (fs.existsSync(keyPath)) {
    return parseMasterKeyMaterial(fs.readFileSync(keyPath, 'utf8'));
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const key = crypto.randomBytes(KEY_BYTES);
  fs.writeFileSync(keyPath, `${key.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 });
  return key;
}

/** AES-256-GCM envelope cipher with random 96-bit nonce and key_version rotation support (SEC-02). */
export class SecretCipher {
  private readonly ring: KeyRing;

  constructor(activeKey: Buffer, activeVersion = 1, legacyKeys?: Record<number, Buffer>) {
    if (activeKey.length !== KEY_BYTES) {
      throw new RakkoError('INVALID_PARAMS', `AES-256-GCM requires a ${KEY_BYTES}-byte key`);
    }
    const keys = new Map<number, Buffer>([[activeVersion, activeKey]]);
    if (legacyKeys) {
      for (const [verStr, keyBuf] of Object.entries(legacyKeys)) {
        keys.set(Number(verStr), keyBuf);
      }
    }
    this.ring = { activeVersion, keys };
  }

  encrypt(plaintext: string): string {
    const key = this.ring.keys.get(this.ring.activeVersion)!;
    const nonce = crypto.randomBytes(NONCE_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
      ENVELOPE_PREFIX,
      String(this.ring.activeVersion),
      nonce.toString('base64url'),
      tag.toString('base64url'),
      encrypted.toString('base64url'),
    ].join(':');
  }

  decrypt(envelope: string): string {
    const parts = envelope.split(':');
    if (parts.length !== 5 || parts[0] !== ENVELOPE_PREFIX) {
      throw new RakkoError('INVALID_PARAMS', 'Malformed encrypted secret envelope');
    }
    const version = Number(parts[1]);
    const key = this.ring.keys.get(version);
    if (!key) {
      throw new RakkoError('NOT_FOUND', `Encryption key version ${version} not found`);
    }
    try {
      const nonce = Buffer.from(parts[2]!, 'base64url');
      const tag = Buffer.from(parts[3]!, 'base64url');
      const ciphertext = Buffer.from(parts[4]!, 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (cause) {
      throw new RakkoError('UNAUTHORIZED', 'Secret decryption failed (tampered ciphertext or wrong key)', {
        cause,
      });
    }
  }
}
