import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  CUA_MAX_OBSERVE_ELEMENTS,
  RakkoError,
  type CuaPoint,
  type CuaViewport,
} from '@rakko/contracts';
import type {
  CuaBrowserDriver,
  CuaBrowserLaunchOptions,
  CuaBrowserSession,
  DriverRawElement,
  DriverSnapshot,
  DriverSnapshotOptions,
} from './domain/browser-driver.js';

export interface PlaywrightBrowserDriverOptions {
  executablePath?: string;
  headless?: boolean;
  defaultViewport?: CuaViewport;
}

interface PlaywrightLikePage {
  goto(url: string, opts?: { waitUntil?: 'load' | 'networkidle'; timeout?: number }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  evaluate<T, A = unknown>(fn: (arg: A) => T, arg: A): Promise<T>;
  screenshot(opts?: { type?: 'png' | 'jpeg'; quality?: number }): Promise<Buffer>;
  mouse: {
    click(x: number, y: number, opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number }): Promise<void>;
    move(x: number, y: number): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  };
  keyboard: {
    type(text: string): Promise<void>;
    press(key: string): Promise<void>;
  };
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

interface PlaywrightLikeContext {
  newPage(): Promise<PlaywrightLikePage>;
  close(): Promise<void>;
}

interface PlaywrightLikeBrowser {
  newContext(opts: { viewport: { width: number; height: number }; deviceScaleFactor: number }): Promise<PlaywrightLikeContext>;
  close(): Promise<void>;
}

interface PlaywrightCoreModule {
  chromium?: {
    launch(opts: { headless?: boolean; executablePath?: string }): Promise<PlaywrightLikeBrowser>;
  };
}

const DEFAULT_VIEWPORT: CuaViewport = { width: 1280, height: 800, deviceScaleFactor: 1 };

function findSystemChromiumExecutable(explicit?: string): string | undefined {
  const envPath = explicit ?? process.env.RAKKO_CHROMIUM_EXECUTABLE;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge'];
  return candidates.find((p) => fs.existsSync(p));
}

function hashToHex64(material: string | Buffer): string {
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}

async function loadPlaywrightCore(): Promise<PlaywrightCoreModule | null> {
  // shortcut: 真实浏览器验收需运行环境自带 playwright-core + Chromium, Stage D 做受管分发
  try {
    const modName = 'playwright-core';
    return (await import(modName)) as PlaywrightCoreModule;
  } catch {
    return null;
  }
}

/**
 * Lightweight browser_cdp driver backed by dynamically imported `playwright-core`.
 * Keeps CI zero-browser and zero extra dependency footprint when playwright-core is absent.
 */
export class PlaywrightBrowserDriver implements CuaBrowserDriver {
  readonly targetKind = 'browser_cdp' as const;
  private readonly opts: PlaywrightBrowserDriverOptions;

  constructor(opts: PlaywrightBrowserDriverOptions = {}) {
    this.opts = opts;
  }

  async isAvailable(): Promise<boolean> {
    const mod = await loadPlaywrightCore();
    return Boolean(mod?.chromium);
  }

  async launch(launchOpts: CuaBrowserLaunchOptions = {}): Promise<CuaBrowserSession> {
    const mod = await loadPlaywrightCore();
    if (!mod?.chromium) {
      throw new RakkoError(
        'NODE_OFFLINE',
        'Playwright browser_cdp driver is unavailable: install optional "playwright-core" and Chromium (or set RAKKO_CHROMIUM_EXECUTABLE).',
      );
    }

    const viewport = launchOpts.viewport ?? this.opts.defaultViewport ?? DEFAULT_VIEWPORT;
    const executablePath = findSystemChromiumExecutable(this.opts.executablePath);
    const headless = launchOpts.headless ?? this.opts.headless ?? true;
    const browser = await mod.chromium.launch({
      headless,
      ...(executablePath ? { executablePath } : {}),
    });
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.deviceScaleFactor,
    });
    const page = await context.newPage();

    if (launchOpts.url) {
      await page.goto(launchOpts.url, { waitUntil: 'load', timeout: 20_000 });
    }

    const sessionId = `pw_${crypto.randomBytes(6).toString('hex')}`;
    let closed = false;

    return {
      id: sessionId,
      viewport,
      async snapshot(snapOpts?: DriverSnapshotOptions): Promise<DriverSnapshot> {
        const includeDom = snapOpts?.includeDomTree !== false;
        const maxElements = CUA_MAX_OBSERVE_ELEMENTS;

        let elements: DriverRawElement[] = [];
        let domText = '';
        if (includeDom) {
          const domSnap = await page.evaluate(
            (limit: number) => {
              const doc = (globalThis as unknown as { document?: Record<string, unknown> }).document as
                | {
                    querySelectorAll(sel: string): Iterable<{
                      tagName: string;
                      getAttribute(name: string): string | null;
                      innerText?: string;
                      textContent?: string;
                      value?: string;
                      getBoundingClientRect(): { x: number; y: number; width: number; height: number };
                    }>;
                    body?: { innerText?: string };
                  }
                | undefined;
              if (!doc) return { elements: [] as DriverRawElement[], domText: '' };
              const nodes = doc.querySelectorAll(
                'a,button,input,textarea,select,[role],[tabindex],[contenteditable="true"],h1,h2,h3',
              );
              const collected: DriverRawElement[] = [];
              for (const el of nodes) {
                if (collected.length >= limit) break;
                const rect = el.getBoundingClientRect();
                if (rect.width <= 0 && rect.height <= 0) continue;
                const tag = el.tagName.toLowerCase();
                const role = el.getAttribute('role') ?? undefined;
                const ariaLabel = el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? undefined;
                const rawText = (typeof el.value === 'string' && el.value ? el.value : el.innerText || el.textContent || '').trim().slice(0, 160);
                collected.push({
                  tag,
                  ...(role ? { role } : {}),
                  ...(ariaLabel ? { name: ariaLabel.slice(0, 120) } : rawText ? { name: rawText.slice(0, 120) } : {}),
                  ...(rawText ? { text: rawText } : {}),
                  bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                });
              }
              return {
                elements: collected,
                domText: (doc.body?.innerText ?? '').trim().slice(0, 8000),
              };
            },
            maxElements,
          );
          elements = domSnap.elements;
          domText = domSnap.domText;
        }

        const url = page.url();
        const title = await page.title().catch(() => '');
        const format = snapOpts?.screenshotFormat ?? 'png';
        let screenshot: DriverSnapshot['screenshot'];
        let screenHash: string;

        if (snapOpts?.includeScreenshot) {
          const buf = await page.screenshot(format === 'jpeg' ? { type: 'jpeg', quality: 80 } : { type: 'png' });
          screenshot = {
            mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
            dataBase64: buf.toString('base64'),
            width: Math.round(viewport.width * viewport.deviceScaleFactor),
            height: Math.round(viewport.height * viewport.deviceScaleFactor),
          };
          screenHash = hashToHex64(buf);
        } else {
          screenHash = hashToHex64(JSON.stringify({ url, title, domText, elements }));
        }

        return {
          url,
          title,
          viewport,
          elements,
          ...(includeDom ? { domText } : {}),
          screenHash,
          ...(screenshot ? { screenshot } : {}),
        };
      },
      async click(pt: CuaPoint, clickOpts) {
        await page.mouse.click(pt.x, pt.y, {
          button: clickOpts?.button ?? 'left',
          clickCount: clickOpts?.count ?? 1,
        });
      },
      async type(text: string, typeOpts) {
        if (typeOpts?.clearFirst) {
          const selectAll = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
          await page.keyboard.press(selectAll);
          await page.keyboard.press('Backspace');
        }
        await page.keyboard.type(text);
        if (typeOpts?.pressEnter) {
          await page.keyboard.press('Enter');
        }
      },
      async hotkey(keys: string[]) {
        await page.keyboard.press(keys.join('+'));
      },
      async scroll(pt: CuaPoint, deltaX: number, deltaY: number) {
        await page.mouse.move(pt.x, pt.y);
        await page.mouse.wheel(deltaX, deltaY);
      },
      async drag(from: CuaPoint, to: CuaPoint) {
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y);
        await page.mouse.up();
      },
      async openUrl(url: string, waitUntil) {
        await page.goto(url, { waitUntil: waitUntil ?? 'load', timeout: 20_000 });
      },
      async wait(ms: number) {
        await page.waitForTimeout(ms);
      },
      async close() {
        if (closed) return;
        closed = true;
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
      },
    };
  }
}
