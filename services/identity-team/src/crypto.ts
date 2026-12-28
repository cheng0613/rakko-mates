import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RakkoError } from '@rakko/contracts';

const ENVELOPE_PREFIX = 'v1';
const NONCE_BYTES = 12;
const KEY_BYTES = 32;
const DPAPI_PREFIX = 'dpapi:';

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

function dpapiProtectWindows(rawKey: Buffer): string {
  const psScript = [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String($env:RAKKO_DPAPI_PAYLOAD)',
    '$e = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($e))',
  ].join('; ');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: { ...process.env, RAKKO_DPAPI_PAYLOAD: rawKey.toString('base64') },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return `${DPAPI_PREFIX}${out}`;
}

function dpapiUnprotectWindows(blob: string): Buffer {
  const b64 = blob.startsWith(DPAPI_PREFIX) ? blob.slice(DPAPI_PREFIX.length) : blob;
  const psScript = [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String($env:RAKKO_DPAPI_PAYLOAD)',
    '$d = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($d))',
  ].join('; ');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: { ...process.env, RAKKO_DPAPI_PAYLOAD: b64.trim() },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return parseMasterKeyMaterial(out);
}

function tryLoadMacKeychain(account: string): Buffer | null {
  try {
    const out = execFileSync(
      'security',
      ['find-generic-password', '-s', 'rakko-mates-kek', '-a', account, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return out ? parseMasterKeyMaterial(out) : null;
  } catch {
    return null;
  }
}

function tryStoreMacKeychain(account: string, key: Buffer): boolean {
  try {
    execFileSync(
      'security',
      ['add-generic-password', '-U', '-s', 'rakko-mates-kek', '-a', account, '-w', key.toString('hex')],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    return true;
  } catch {
    return false;
  }
}

function tryLoadLinuxSecretTool(account: string): Buffer | null {
  try {
    const out = execFileSync('secret-tool', ['lookup', 'service', 'rakko-mates-kek', 'account', account], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? parseMasterKeyMaterial(out) : null;
  } catch {
    return null;
  }
}

function tryStoreLinuxSecretTool(account: string, key: Buffer): boolean {
  try {
    execFileSync(
      'secret-tool',
      ['store', '--label=rakko-mates local KEK', 'service', 'rakko-mates-kek', 'account', account],
      { input: key.toString('hex'), encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'] },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads or generates a local 256-bit AES master key protected by native OS key storage:
 * - Env override: RAKKO_MASTER_KEY (Team/KMS mode)
 * - Windows: DPAPI CurrentUser ciphertext (master.key.dpapi)
 * - macOS: Keychain (`security`)
 * - Linux: libsecret (`secret-tool`), falling back to 0600 file only on headless hosts without a keyring daemon
 */
export function loadOrCreateLocalMasterKey(dataDir: string): Buffer {
  const envKey = process.env.RAKKO_MASTER_KEY;
  if (envKey) return parseMasterKeyMaterial(envKey);

  const absDir = path.resolve(dataDir);
  const account = crypto.createHash('sha256').update(absDir).digest('hex').slice(0, 16);
  const dpapiPath = path.join(absDir, 'master.key.dpapi');
  const legacyFilePath = path.join(absDir, 'master.key');

  if (process.platform === 'win32') {
    if (fs.existsSync(dpapiPath)) {
      return dpapiUnprotectWindows(fs.readFileSync(dpapiPath, 'utf8'));
    }
    const key = fs.existsSync(legacyFilePath)
      ? parseMasterKeyMaterial(fs.readFileSync(legacyFilePath, 'utf8'))
      : crypto.randomBytes(KEY_BYTES);
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(dpapiPath, `${dpapiProtectWindows(key)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (fs.existsSync(legacyFilePath)) fs.rmSync(legacyFilePath, { force: true });
    return key;
  }

  if (process.platform === 'darwin') {
    const existing = tryLoadMacKeychain(account);
    if (existing) return existing;
    const key = crypto.randomBytes(KEY_BYTES);
    if (tryStoreMacKeychain(account, key)) return key;
  }

  if (process.platform === 'linux') {
    const existing = tryLoadLinuxSecretTool(account);
    if (existing) return existing;
    const key = crypto.randomBytes(KEY_BYTES);
    if (tryStoreLinuxSecretTool(account, key)) return key;
  }

  if (fs.existsSync(legacyFilePath)) {
    return parseMasterKeyMaterial(fs.readFileSync(legacyFilePath, 'utf8'));
  }
  fs.mkdirSync(absDir, { recursive: true });
  const key = crypto.randomBytes(KEY_BYTES);
  fs.writeFileSync(legacyFilePath, `${key.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 });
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
