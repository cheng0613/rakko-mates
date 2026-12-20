import fs from 'node:fs';
import path from 'node:path';
import {
  ManagedRuntimeManifestSchema,
  RuntimeCurrentPointerSchema,
  type ManagedRuntimeManifest,
  type ResolvedPiRuntime,
  type RuntimeCurrentPointer,
} from '@rakko/contracts';

export interface PiRuntimeManagerOptions {
  /** Absolute path to tools/runtimes/pi/manifest.json (bundled version pin). */
  bundledManifestPath: string;
  /** Absolute path to bundled runtime cache directory (e.g. .runtime-cache/pi). */
  bundledVersionsRoot: string;
  /** Absolute path to mutable user/node runtime store (e.g. <rakkoDataDir>/runtimes/pi). */
  userRuntimeRoot: string;
}

export interface ResolvePiRuntimeOptions {
  /** Optional explicit version pinned by a session or Workflow blueprint. */
  sessionPinnedVersion?: string;
}

export interface InstalledPiVersionInfo {
  version: string;
  source: 'bundled' | 'managed';
  installRoot: string;
  cliPath: string;
  active: boolean;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeVersion(version: string): void {
  if (!SAFE_SEGMENT_RE.test(version) || version.includes('..')) {
    throw new Error(`Invalid Pi runtime version identifier: ${version}`);
  }
}

export class PiRuntimeVersionManager {
  private readonly bundledManifestPath: string;
  private readonly bundledVersionsRoot: string;
  private readonly userRuntimeRoot: string;

  constructor(options: PiRuntimeManagerOptions) {
    this.bundledManifestPath = path.resolve(options.bundledManifestPath);
    this.bundledVersionsRoot = path.resolve(options.bundledVersionsRoot);
    this.userRuntimeRoot = path.resolve(options.userRuntimeRoot);
  }

  public readBundledManifest(): ManagedRuntimeManifest {
    const raw = fs.readFileSync(this.bundledManifestPath, 'utf8');
    return ManagedRuntimeManifestSchema.parse(JSON.parse(raw));
  }

  public getCurrentPointerPath(): string {
    return path.join(this.userRuntimeRoot, 'current.json');
  }

  public readCurrentPointer(): RuntimeCurrentPointer | null {
    const pointerPath = this.getCurrentPointerPath();
    if (!fs.existsSync(pointerPath)) {
      return null;
    }
    const raw = fs.readFileSync(pointerPath, 'utf8');
    return RuntimeCurrentPointerSchema.parse(JSON.parse(raw));
  }

  public getAgentHomeDir(sessionId: string): string {
    if (!SAFE_SEGMENT_RE.test(sessionId) || sessionId.includes('..')) {
      throw new Error(`Invalid sessionId for agent home isolation: ${sessionId}`);
    }
    return path.join(this.userRuntimeRoot, 'agent-homes', sessionId);
  }

  public getManagedVersionRoot(version: string): string {
    assertSafeVersion(version);
    return path.join(this.userRuntimeRoot, 'versions', version);
  }

  public getBundledVersionRoot(version: string): string {
    assertSafeVersion(version);
    return path.join(this.bundledVersionsRoot, version);
  }

  private resolveCliInRoot(installRoot: string, manifest: ManagedRuntimeManifest): string | null {
    const cliPath = path.join(installRoot, 'node_modules', manifest.package, manifest.cliEntry);
    return fs.existsSync(cliPath) ? cliPath : null;
  }

  public listInstalledVersions(): InstalledPiVersionInfo[] {
    const manifest = this.readBundledManifest();
    const active = this.tryResolveActive();
    const results: InstalledPiVersionInfo[] = [];

    const bundledRoot = this.getBundledVersionRoot(manifest.version);
    const bundledCli = this.resolveCliInRoot(bundledRoot, manifest);
    if (bundledCli) {
      results.push({
        version: manifest.version,
        source: 'bundled',
        installRoot: bundledRoot,
        cliPath: bundledCli,
        active: active?.source === 'bundled' && active.version === manifest.version,
      });
    }

    const managedBase = path.join(this.userRuntimeRoot, 'versions');
    if (fs.existsSync(managedBase)) {
      for (const entry of fs.readdirSync(managedBase, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const ver = entry.name;
        if (!SAFE_SEGMENT_RE.test(ver)) continue;
        const root = path.join(managedBase, ver);
        const cli = this.resolveCliInRoot(root, manifest);
        if (cli) {
          results.push({
            version: ver,
            source: 'managed',
            installRoot: root,
            cliPath: cli,
            active: active?.source === 'managed' && active.version === ver,
          });
        }
      }
    }

    return results;
  }

  private tryResolveActive(): ResolvedPiRuntime | null {
    try {
      return this.resolve();
    } catch {
      return null;
    }
  }

  /**
   * 4-tier resolution precedence (Fail-Closed):
   * 1. Explicit session/blueprint pinned version
   * 2. User/node current.json override (managed version or custom CLI path)
   * 3. Bundled pinned version from tools/runtimes/pi/manifest.json
   */
  public resolve(options?: ResolvePiRuntimeOptions): ResolvedPiRuntime {
    const manifest = this.readBundledManifest();

    if (options?.sessionPinnedVersion) {
      const ver = options.sessionPinnedVersion;
      assertSafeVersion(ver);
      const managedRoot = this.getManagedVersionRoot(ver);
      const managedCli = this.resolveCliInRoot(managedRoot, manifest);
      if (managedCli) {
        return { runtime: 'pi', version: ver, source: 'session_pin', cliPath: managedCli, installRoot: managedRoot };
      }
      const bundledRoot = this.getBundledVersionRoot(ver);
      const bundledCli = this.resolveCliInRoot(bundledRoot, manifest);
      if (bundledCli) {
        return { runtime: 'pi', version: ver, source: 'session_pin', cliPath: bundledCli, installRoot: bundledRoot };
      }
      throw new Error(`Pinned Pi runtime version ${ver} is not installed on this node.`);
    }

    const pointer = this.readCurrentPointer();
    if (pointer) {
      if (pointer.mode === 'custom') {
        if (!pointer.customCliPath || !fs.existsSync(pointer.customCliPath)) {
          throw new Error(`Configured custom Pi CLI path does not exist: ${pointer.customCliPath ?? '(null)'}`);
        }
        return {
          runtime: 'pi',
          version: pointer.activeVersion ?? 'custom',
          source: 'custom',
          cliPath: pointer.customCliPath,
          installRoot: path.dirname(pointer.customCliPath),
        };
      }
      if (pointer.mode === 'managed' && pointer.activeVersion) {
        assertSafeVersion(pointer.activeVersion);
        const managedRoot = this.getManagedVersionRoot(pointer.activeVersion);
        const managedCli = this.resolveCliInRoot(managedRoot, manifest);
        if (managedCli) {
          return {
            runtime: 'pi',
            version: pointer.activeVersion,
            source: 'managed',
            cliPath: managedCli,
            installRoot: managedRoot,
          };
        }
        throw new Error(
          `Active managed Pi version ${pointer.activeVersion} is missing at ${managedRoot}. Run rollback or reinstall.`,
        );
      }
    }

    const bundledRoot = this.getBundledVersionRoot(manifest.version);
    const bundledCli = this.resolveCliInRoot(bundledRoot, manifest);
    if (!bundledCli) {
      throw new Error(
        `Bundled Pi runtime ${manifest.version} is not prepared at ${bundledRoot}. Run "pnpm runtimes:ensure".`,
      );
    }

    return {
      runtime: 'pi',
      version: manifest.version,
      source: 'bundled',
      cliPath: bundledCli,
      installRoot: bundledRoot,
    };
  }

  private writePointerAtomic(pointer: RuntimeCurrentPointer): void {
    const validated = RuntimeCurrentPointerSchema.parse(pointer);
    fs.mkdirSync(this.userRuntimeRoot, { recursive: true });
    const target = this.getCurrentPointerPath();
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
  }

  public setActiveManagedVersion(version: string): RuntimeCurrentPointer {
    assertSafeVersion(version);
    const manifest = this.readBundledManifest();
    const managedRoot = this.getManagedVersionRoot(version);
    const cli = this.resolveCliInRoot(managedRoot, manifest);
    if (!cli) {
      throw new Error(`Cannot activate Pi version ${version}: not installed under ${managedRoot}`);
    }

    const prev = this.readCurrentPointer();
    const previousVersion =
      prev?.mode === 'managed' ? prev.activeVersion : manifest.version;

    const next: RuntimeCurrentPointer = {
      runtime: 'pi',
      mode: 'managed',
      activeVersion: version,
      previousVersion: previousVersion === version ? prev?.previousVersion ?? null : previousVersion,
      customCliPath: null,
      updatedAt: new Date().toISOString(),
    };
    this.writePointerAtomic(next);
    return next;
  }

  public useBundledVersion(): RuntimeCurrentPointer {
    const manifest = this.readBundledManifest();
    const prev = this.readCurrentPointer();
    const next: RuntimeCurrentPointer = {
      runtime: 'pi',
      mode: 'bundled',
      activeVersion: manifest.version,
      previousVersion: prev?.activeVersion ?? null,
      customCliPath: null,
      updatedAt: new Date().toISOString(),
    };
    this.writePointerAtomic(next);
    return next;
  }

  public rollback(): RuntimeCurrentPointer {
    const manifest = this.readBundledManifest();
    const current = this.readCurrentPointer();
    if (!current || !current.previousVersion) {
      return this.useBundledVersion();
    }

    const targetVer = current.previousVersion;
    const managedRoot = this.getManagedVersionRoot(targetVer);
    if (this.resolveCliInRoot(managedRoot, manifest)) {
      const next: RuntimeCurrentPointer = {
        runtime: 'pi',
        mode: 'managed',
        activeVersion: targetVer,
        previousVersion: current.activeVersion,
        customCliPath: null,
        updatedAt: new Date().toISOString(),
      };
      this.writePointerAtomic(next);
      return next;
    }

    return this.useBundledVersion();
  }
}
