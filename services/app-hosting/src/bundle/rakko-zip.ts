import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  APP_ALLOWED_STATIC_MIMES,
  RakkoAppManifestSchema,
  RakkoError,
  type RakkoAppManifest,
} from '@rakko/contracts';

export const DEFAULT_MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_BUNDLE_FILES = 500;

export interface ZipEntryInput {
  name: string;
  data: Buffer;
  /** Optional Unix mode (e.g. 0o120777 for symlink test fixtures). Defaults to regular file 0o100644. */
  unixMode?: number;
}

export interface DecodedZipEntry {
  name: string;
  data: Buffer;
  unixMode: number;
}

export interface BundleLimits {
  maxTotalBytes?: number;
  maxFileCount?: number;
}

export interface PackedRakkoBundle {
  manifest: RakkoAppManifest;
  archiveBytes: Buffer;
  packageSha256: string;
  checksumsText: string;
  files: Map<string, Buffer>;
  totalBytes: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Validates an archive-internal relative POSIX path, blocking traversal, drive letters, and nulls (APP-01). */
export function assertSafeBundlePath(rawName: string): string {
  if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw new RakkoError('INVALID_PARAMS', `Unsafe bundle path "${rawName}"`);
  }
  if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    throw new RakkoError('INVALID_PARAMS', `Absolute bundle path "${rawName}" is forbidden`);
  }
  const segments = rawName.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new RakkoError('INVALID_PARAMS', `Path traversal or empty segment in "${rawName}" is forbidden`);
    }
  }
  return segments.join('/');
}

export function assertAllowedDistMime(relDistPath: string): string {
  const ext = path.posix.extname(relDistPath).toLowerCase();
  const mime = APP_ALLOWED_STATIC_MIMES[ext];
  if (!mime) {
    throw new RakkoError('INVALID_PARAMS', `Disallowed static file extension "${ext || '(none)'}" for "${relDistPath}"`);
  }
  return mime;
}

/** Encodes a deterministic, standard ZIP archive using Node built-in deflateRaw. */
export function encodeZip(entries: ZipEntryInput[]): Buffer {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed);
    const useDeflate = compressed.length < uncompressed.length;
    const body = useDeflate ? compressed : uncompressed;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(uncompressed);
    const externalAttrs = ((entry.unixMode ?? 0o100644) & 0xffff) << 16;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(externalAttrs >>> 0, 38);
    centralHeader.writeUInt32LE(offset >>> 0, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD sig
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/** Decodes a ZIP archive with strict ZIP-bomb, symlink, and traversal enforcement (APP-01). */
export function decodeZip(archive: Buffer, limits: BundleLimits = {}): DecodedZipEntry[] {
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const maxFileCount = limits.maxFileCount ?? DEFAULT_MAX_BUNDLE_FILES;

  if (archive.length < 22) {
    throw new RakkoError('INVALID_PARAMS', 'Archive is too small to be a valid .rakko ZIP');
  }

  // Locate EOCD scanning backwards (max comment 65535)
  let eocdOffset = -1;
  const minOffset = Math.max(0, archive.length - 22 - 65535);
  for (let i = archive.length - 22; i >= minOffset; i--) {
    if (archive.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new RakkoError('INVALID_PARAMS', 'Missing ZIP End-of-Central-Directory record');
  }

  const entryCount = archive.readUInt16LE(eocdOffset + 10);
  const cdSize = archive.readUInt32LE(eocdOffset + 12);
  const cdOffset = archive.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxFileCount) {
    throw new RakkoError('INVALID_PARAMS', `Bundle exceeds max file count (${entryCount} > ${maxFileCount})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new RakkoError('INVALID_PARAMS', 'Corrupted ZIP central directory bounds');
  }

  const entries: DecodedZipEntry[] = [];
  let ptr = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > cdOffset + cdSize || archive.readUInt32LE(ptr) !== 0x02014b50) {
      throw new RakkoError('INVALID_PARAMS', 'Invalid ZIP central directory header');
    }
    const method = archive.readUInt16LE(ptr + 10);
    const expectedCrc = archive.readUInt32LE(ptr + 16);
    const compSize = archive.readUInt32LE(ptr + 20);
    const uncompSize = archive.readUInt32LE(ptr + 24);
    const nameLen = archive.readUInt16LE(ptr + 28);
    const extraLen = archive.readUInt16LE(ptr + 30);
    const commentLen = archive.readUInt16LE(ptr + 32);
    const externalAttrs = archive.readUInt32LE(ptr + 38);
    const localOffset = archive.readUInt32LE(ptr + 42);

    const rawName = archive.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const unixMode = (externalAttrs >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new RakkoError('INVALID_PARAMS', `Symlink entry "${rawName}" is forbidden in .rakko bundles`);
    }

    // Skip explicit directory entries
    if (rawName.endsWith('/')) continue;

    const safeName = assertSafeBundlePath(rawName);
    totalUncompressed += uncompSize;
    if (totalUncompressed > maxTotalBytes) {
      throw new RakkoError(
        'INVALID_PARAMS',
        `Bundle uncompressed size exceeds limit (${totalUncompressed} > ${maxTotalBytes} bytes)`,
      );
    }

    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new RakkoError('INVALID_PARAMS', `Corrupted local file header for "${safeName}"`);
    }
    const lNameLen = archive.readUInt16LE(localOffset + 26);
    const lExtraLen = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > archive.length) {
      throw new RakkoError('INVALID_PARAMS', `Truncated entry payload for "${safeName}"`);
    }
    const compressedSlice = archive.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      const remainingAllowance = Math.max(0, maxTotalBytes - (totalUncompressed - uncompSize));
      try {
        data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: remainingAllowance });
      } catch {
        throw new RakkoError('INVALID_PARAMS', `Failed to inflate "${safeName}" (corrupted or exceeds size limit)`);
      }
      // Re-check real inflated byte count against ZIP bomb spoofed header sizes
      totalUncompressed = totalUncompressed - uncompSize + data.length;
      if (totalUncompressed > maxTotalBytes) {
        throw new RakkoError('INVALID_PARAMS', `Inflated bundle size exceeds limit (${maxTotalBytes} bytes)`);
      }
    } else {
      throw new RakkoError('INVALID_PARAMS', `Unsupported ZIP compression method ${method} for "${safeName}"`);
    }

    if (crc32(data) !== expectedCrc) {
      throw new RakkoError('INVALID_PARAMS', `CRC32 mismatch for "${safeName}"`);
    }

    entries.push({ name: safeName, data, unixMode });
  }

  return entries;
}

/** Collects files from a local project directory safely (rejecting symlinks & traversal). */
export function collectLocalAppFiles(sourceDir: string, limits: BundleLimits = {}): {
  manifestRaw: unknown;
  distFiles: Map<string, Buffer>;
  totalBytes: number;
} {
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const maxFileCount = limits.maxFileCount ?? DEFAULT_MAX_BUNDLE_FILES;
  const absRoot = path.resolve(sourceDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    throw new RakkoError('NOT_FOUND', `Source directory "${sourceDir}" does not exist`);
  }

  const manifestPath = path.join(absRoot, 'rakko.app.json');
  if (!fs.existsSync(manifestPath)) {
    throw new RakkoError('INVALID_PARAMS', `Missing rakko.app.json in "${sourceDir}"`);
  }
  if (fs.lstatSync(manifestPath).isSymbolicLink()) {
    throw new RakkoError('INVALID_PARAMS', 'Symlink rakko.app.json is forbidden');
  }

  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new RakkoError('INVALID_PARAMS', `Invalid JSON in rakko.app.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Support either `<dir>/dist/` or files directly alongside `rakko.app.json` (zero-build single HTML friendly)
  const distCandidate = path.join(absRoot, 'dist');
  const distRoot =
    fs.existsSync(distCandidate) && !fs.lstatSync(distCandidate).isSymbolicLink() && fs.statSync(distCandidate).isDirectory()
      ? distCandidate
      : absRoot;

  const distFiles = new Map<string, Buffer>();
  let totalBytes = 0;

  const walk = (dir: string) => {
    const items = fs.readdirSync(dir);
    for (const name of items) {
      if (
        dir === absRoot &&
        (name === 'rakko.app.json' ||
          name === 'CHECKSUMS.sha256' ||
          name === '.git' ||
          name === '.gitignore' ||
          name === '.gitattributes' ||
          name === 'README.md' ||
          name === 'LICENSE' ||
          name === 'node_modules')
      ) {
        continue;
      }
      const full = path.join(dir, name);
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) {
        throw new RakkoError('INVALID_PARAMS', `Symlink "${name}" is forbidden inside hosted app directory`);
      }
      if (lstat.isDirectory()) {
        walk(full);
      } else if (lstat.isFile()) {
        const rel = path.relative(distRoot, full).replaceAll('\\', '/');
        const safeRel = assertSafeBundlePath(rel);
        assertAllowedDistMime(safeRel);
        if (distFiles.size + 1 > maxFileCount) {
          throw new RakkoError('INVALID_PARAMS', `App exceeds max file count (${maxFileCount})`);
        }
        const buf = fs.readFileSync(full);
        totalBytes += buf.byteLength;
        if (totalBytes > maxTotalBytes) {
          throw new RakkoError('INVALID_PARAMS', `App exceeds max bundle size (${maxTotalBytes} bytes)`);
        }
        distFiles.set(safeRel, buf);
      }
    }
  };
  walk(distRoot);

  return { manifestRaw, distFiles, totalBytes };
}

/** Packs manifest + dist files into a canonical .rakko ZIP bundle with CHECKSUMS.sha256 (APP-01). */
export function packFilesToRakko(
  manifestRaw: unknown,
  distFiles: Map<string, Buffer>,
  limits: BundleLimits = {},
): PackedRakkoBundle {
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const maxFileCount = limits.maxFileCount ?? DEFAULT_MAX_BUNDLE_FILES;

  const parsed = RakkoAppManifestSchema.safeParse(manifestRaw);
  if (!parsed.success) {
    throw new RakkoError('INVALID_PARAMS', `Invalid rakko.app.json: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const manifest = parsed.data;
  const safeEntry = assertSafeBundlePath(manifest.entry);

  if (distFiles.size > maxFileCount) {
    throw new RakkoError('INVALID_PARAMS', `App exceeds max file count (${maxFileCount})`);
  }

  const normalizedFiles = new Map<string, Buffer>();
  let totalBytes = 0;

  for (const [rawRel, buf] of distFiles.entries()) {
    const safeRel = assertSafeBundlePath(rawRel);
    assertAllowedDistMime(safeRel);
    totalBytes += buf.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new RakkoError('INVALID_PARAMS', `App exceeds max bundle size (${maxTotalBytes} bytes)`);
    }
    normalizedFiles.set(safeRel, buf);
  }

  if (!normalizedFiles.has(safeEntry)) {
    throw new RakkoError('INVALID_PARAMS', `Declared entry "${safeEntry}" not found in app dist files`);
  }
  if (manifest.icon) {
    const safeIcon = assertSafeBundlePath(manifest.icon);
    if (!normalizedFiles.has(safeIcon)) {
      throw new RakkoError('INVALID_PARAMS', `Declared icon "${safeIcon}" not found in app dist files`);
    }
  }

  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const allEntries: ZipEntryInput[] = [{ name: 'rakko.app.json', data: manifestBuf }];

  const checksumLines: string[] = [`${sha256Hex(manifestBuf)}  rakko.app.json`];
  const sortedDistPaths = [...normalizedFiles.keys()].sort();
  for (const rel of sortedDistPaths) {
    const data = normalizedFiles.get(rel)!;
    const bundlePath = `dist/${rel}`;
    allEntries.push({ name: bundlePath, data });
    checksumLines.push(`${sha256Hex(data)}  ${bundlePath}`);
  }

  const checksumsText = `${checksumLines.join('\n')}\n`;
  allEntries.push({ name: 'CHECKSUMS.sha256', data: Buffer.from(checksumsText, 'utf8') });

  const archiveBytes = encodeZip(allEntries);
  const packageSha256 = sha256Hex(archiveBytes);

  return {
    manifest,
    archiveBytes,
    packageSha256,
    checksumsText,
    files: normalizedFiles,
    totalBytes,
  };
}

export function packDirectoryToRakko(sourceDir: string, limits: BundleLimits = {}): PackedRakkoBundle {
  const { manifestRaw, distFiles } = collectLocalAppFiles(sourceDir, limits);
  return packFilesToRakko(manifestRaw, distFiles, limits);
}

/** Unpacks and verifies a .rakko archive strictly (traversal, symlink, MIME, CHECKSUMS.sha256) (APP-01). */
export function unpackAndVerifyRakko(archiveBytes: Buffer, limits: BundleLimits = {}): PackedRakkoBundle {
  const decoded = decodeZip(archiveBytes, limits);
  const entryMap = new Map<string, Buffer>();
  for (const e of decoded) {
    if (entryMap.has(e.name)) {
      throw new RakkoError('INVALID_PARAMS', `Duplicate archive entry "${e.name}"`);
    }
    entryMap.set(e.name, e.data);
  }

  const manifestBuf = entryMap.get('rakko.app.json');
  const checksumsBuf = entryMap.get('CHECKSUMS.sha256');
  if (!manifestBuf) throw new RakkoError('INVALID_PARAMS', 'Archive is missing rakko.app.json');
  if (!checksumsBuf) throw new RakkoError('INVALID_PARAMS', 'Archive is missing CHECKSUMS.sha256');

  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw new RakkoError('INVALID_PARAMS', 'Archive rakko.app.json is not valid JSON');
  }
  const parsed = RakkoAppManifestSchema.safeParse(manifestJson);
  if (!parsed.success) {
    throw new RakkoError('INVALID_PARAMS', `Invalid archive manifest: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const manifest = parsed.data;

  // Verify CHECKSUMS.sha256 covers every non-checksum entry and matches byte-for-byte
  const checksumsText = checksumsBuf.toString('utf8');
  const expectedHashes = new Map<string, string>();
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/i);
    if (!match) {
      throw new RakkoError('INVALID_PARAMS', `Malformed CHECKSUMS.sha256 line: "${line}"`);
    }
    expectedHashes.set(assertSafeBundlePath(match[2]!), match[1]!.toLowerCase());
  }

  const distFiles = new Map<string, Buffer>();
  let totalBytes = 0;

  for (const [name, buf] of entryMap.entries()) {
    if (name === 'CHECKSUMS.sha256') continue;
    const expected = expectedHashes.get(name);
    if (!expected) {
      throw new RakkoError('INVALID_PARAMS', `Unlisted file "${name}" not covered by CHECKSUMS.sha256`);
    }
    const actual = sha256Hex(buf);
    if (actual !== expected) {
      throw new RakkoError('INVALID_PARAMS', `CHECKSUMS.sha256 mismatch for "${name}" (bundle tampered)`);
    }
    expectedHashes.delete(name);

    if (name.startsWith('dist/')) {
      const rel = assertSafeBundlePath(name.slice('dist/'.length));
      assertAllowedDistMime(rel);
      distFiles.set(rel, buf);
      totalBytes += buf.byteLength;
    } else if (name !== 'rakko.app.json') {
      throw new RakkoError('INVALID_PARAMS', `Unexpected top-level file "${name}" outside dist/`);
    }
  }

  if (expectedHashes.size > 0) {
    throw new RakkoError(
      'INVALID_PARAMS',
      `Files listed in CHECKSUMS.sha256 are missing from archive: ${[...expectedHashes.keys()].join(', ')}`,
    );
  }

  const safeEntry = assertSafeBundlePath(manifest.entry);
  if (!distFiles.has(safeEntry)) {
    throw new RakkoError('INVALID_PARAMS', `Manifest entry "${safeEntry}" is missing under dist/`);
  }

  return {
    manifest,
    archiveBytes,
    packageSha256: sha256Hex(archiveBytes),
    checksumsText,
    files: distFiles,
    totalBytes,
  };
}
