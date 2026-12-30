import type { DesktopUpdateStatus } from '@rakko/contracts';

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: string): ParsedSemver | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? '',
  };
}

/** Returns > 0 if a > b, < 0 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export interface ReleaseManifestPayload {
  version: string;
  notes?: string;
  downloads?: Record<string, string>;
  url?: string;
}

const MAX_MANIFEST_REDIRECTS = 3;

export function isAllowedUpdateUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid update manifest URL' };
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed };
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return { ok: true, url: parsed };
  }
  return { ok: false, error: 'Update manifest URL must use https:// (or http:// on localhost)' };
}

/**
 * Checks an optional signed release manifest JSON for newer versions.
 * Strictly validates protocol on initial URL and every redirect hop; never auto-executes binaries.
 */
export async function checkUpdateManifest(opts: {
  currentVersion: string;
  manifestUrl?: string;
  platform?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
}): Promise<DesktopUpdateStatus> {
  const checkedAtMs = Date.now();
  const url = opts.manifestUrl?.trim();
  if (!url) {
    return {
      currentVersion: opts.currentVersion,
      updateAvailable: false,
      checkedAtMs,
      error: '未配置更新清单 URL（可在设置 → 关于或构建环境变量 RAKKO_UPDATE_MANIFEST_URL 中配置）',
    };
  }
  try {
    const initialCheck = isAllowedUpdateUrl(url);
    if (!initialCheck.ok) {
      return {
        currentVersion: opts.currentVersion,
        updateAvailable: false,
        checkedAtMs,
        error: initialCheck.error,
      };
    }
    const doFetch = opts.fetchImpl ?? fetch;
    let currentUrl = initialCheck.url;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_MANIFEST_REDIRECTS; hop++) {
      const candidate = await doFetch(currentUrl.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (candidate.status >= 300 && candidate.status < 400) {
        const location = candidate.headers.get('location');
        if (!location || hop === MAX_MANIFEST_REDIRECTS) {
          return {
            currentVersion: opts.currentVersion,
            updateAvailable: false,
            checkedAtMs,
            error: 'Update manifest redirect limit exceeded or missing Location header',
          };
        }
        const resolvedNext = new URL(location, currentUrl).toString();
        const nextCheck = isAllowedUpdateUrl(resolvedNext);
        if (!nextCheck.ok) {
          return {
            currentVersion: opts.currentVersion,
            updateAvailable: false,
            checkedAtMs,
            error: `Blocked insecure redirect: ${nextCheck.error}`,
          };
        }
        currentUrl = nextCheck.url;
        continue;
      }
      res = candidate;
      break;
    }
    if (!res || !res.ok) {
      return {
        currentVersion: opts.currentVersion,
        updateAvailable: false,
        checkedAtMs,
        error: `HTTP ${res?.status ?? 0}`,
      };
    }
    const data = (await res.json()) as Partial<ReleaseManifestPayload>;
    if (typeof data.version !== 'string' || !data.version.trim()) {
      return {
        currentVersion: opts.currentVersion,
        updateAvailable: false,
        checkedAtMs,
        error: 'Release manifest missing version field',
      };
    }
    const latestVersion = data.version.trim();
    const updateAvailable = compareSemver(latestVersion, opts.currentVersion) > 0;
    const platKey = `${opts.platform ?? process.platform}-${opts.arch ?? process.arch}`;
    const rawDownloadUrl = data.downloads?.[platKey] ?? data.downloads?.[opts.platform ?? process.platform] ?? data.url;
    const safeDownloadUrl =
      typeof rawDownloadUrl === 'string' && isAllowedUpdateUrl(rawDownloadUrl).ok ? rawDownloadUrl : undefined;
    return {
      currentVersion: opts.currentVersion,
      latestVersion,
      updateAvailable,
      ...(typeof data.notes === 'string' ? { releaseNotes: data.notes } : {}),
      ...(safeDownloadUrl ? { downloadUrl: safeDownloadUrl } : {}),
      checkedAtMs,
    };
  } catch (err) {
    return {
      currentVersion: opts.currentVersion,
      updateAvailable: false,
      checkedAtMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
