import type { CuaPoint, CuaViewport } from '@rakko/contracts';
import type {
  CuaBrowserDriver,
  CuaBrowserLaunchOptions,
  CuaBrowserSession,
  DriverRawElement,
  DriverSnapshot,
  DriverSnapshotOptions,
} from '../domain/browser-driver.js';

export interface FakeDriverCall {
  sessionId: string;
  method: 'snapshot' | 'click' | 'type' | 'hotkey' | 'scroll' | 'drag' | 'openUrl' | 'wait' | 'close';
  args: Record<string, unknown>;
}

export interface FakeScreenState {
  url: string;
  title: string;
  screenHash: string;
  elements: DriverRawElement[];
  domText?: string;
  screenshotBase64?: string;
}

export interface FakeBrowserDriverOptions {
  available?: boolean;
  initialScreen?: Partial<FakeScreenState>;
  defaultViewport?: CuaViewport;
  onAction?: (call: FakeDriverCall, state: FakeScreenState) => void;
  failOn?: Partial<Record<FakeDriverCall['method'] | 'launch', string>>;
}

export interface FakeBrowserDriverHandle extends CuaBrowserDriver {
  readonly calls: FakeDriverCall[];
  readonly launchInputs: CuaBrowserLaunchOptions[];
  readonly openSessions: Set<string>;
  setScreen(patch: Partial<FakeScreenState>): void;
  getScreen(): FakeScreenState;
}

const DEFAULT_SCREEN: FakeScreenState = {
  url: 'http://127.0.0.1:3742/app/rel_demo/',
  title: 'Rakko Demo App',
  screenHash: '0123456789abcdef',
  elements: [
    {
      tag: 'button',
      role: 'button',
      name: 'Submit',
      text: 'Submit',
      bounds: { x: 100, y: 80, width: 120, height: 40 },
    },
    {
      tag: 'input',
      role: 'textbox',
      name: 'Email',
      text: '',
      bounds: { x: 100, y: 20, width: 240, height: 32 },
    },
  ],
  domText: 'Welcome to Rakko Demo App. Click Submit to continue.',
  screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

/** Deterministic zero-browser CUA driver for L2 CI contract tests (CUA-01 ~ CUA-08). */
export function createFakeBrowserDriver(opts: FakeBrowserDriverOptions = {}): FakeBrowserDriverHandle {
  const calls: FakeDriverCall[] = [];
  const launchInputs: CuaBrowserLaunchOptions[] = [];
  const openSessions = new Set<string>();
  const screen: FakeScreenState = {
    ...DEFAULT_SCREEN,
    ...opts.initialScreen,
    elements: opts.initialScreen?.elements ? [...opts.initialScreen.elements] : [...DEFAULT_SCREEN.elements],
  };
  let seq = 0;

  return {
    targetKind: 'browser_cdp',
    calls,
    launchInputs,
    openSessions,
    setScreen(patch) {
      Object.assign(screen, patch);
      if (patch.elements) screen.elements = [...patch.elements];
    },
    getScreen() {
      return screen;
    },
    async isAvailable() {
      return opts.available !== false;
    },
    async launch(launchOpts = {}): Promise<CuaBrowserSession> {
      launchInputs.push(launchOpts);
      if (opts.failOn?.launch) {
        throw new Error(opts.failOn.launch);
      }
      if (opts.available === false) {
        throw new Error('Fake browser driver marked unavailable');
      }
      seq += 1;
      const sessionId = `fake_br_${seq}`;
      const viewport: CuaViewport = launchOpts.viewport ?? opts.defaultViewport ?? {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
      };
      if (launchOpts.url) {
        screen.url = launchOpts.url;
      }
      openSessions.add(sessionId);

      const record = (method: FakeDriverCall['method'], args: Record<string, unknown>) => {
        const call: FakeDriverCall = { sessionId, method, args };
        calls.push(call);
        if (opts.failOn?.[method]) {
          throw new Error(opts.failOn[method]);
        }
        opts.onAction?.(call, screen);
      };

      return {
        id: sessionId,
        viewport,
        async snapshot(snapOpts?: DriverSnapshotOptions): Promise<DriverSnapshot> {
          record('snapshot', { ...(snapOpts ?? {}) });
          const mimeType = snapOpts?.screenshotFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
          return {
            url: screen.url,
            title: screen.title,
            viewport,
            elements: screen.elements.map((e) => ({ ...e, bounds: { ...e.bounds } })),
            ...(snapOpts?.includeDomTree !== false && screen.domText !== undefined ? { domText: screen.domText } : {}),
            screenHash: screen.screenHash,
            ...(snapOpts?.includeScreenshot
              ? {
                  screenshot: {
                    mimeType,
                    dataBase64: screen.screenshotBase64 ?? DEFAULT_SCREEN.screenshotBase64!,
                    width: Math.round(viewport.width * viewport.deviceScaleFactor),
                    height: Math.round(viewport.height * viewport.deviceScaleFactor),
                  },
                }
              : {}),
          };
        },
        async click(pt: CuaPoint, clickOpts) {
          record('click', { x: pt.x, y: pt.y, ...(clickOpts ?? {}) });
        },
        async type(text: string, typeOpts) {
          record('type', { text, ...(typeOpts ?? {}) });
        },
        async hotkey(keys: string[]) {
          record('hotkey', { keys });
        },
        async scroll(pt: CuaPoint, deltaX: number, deltaY: number) {
          record('scroll', { x: pt.x, y: pt.y, deltaX, deltaY });
        },
        async drag(from: CuaPoint, to: CuaPoint) {
          record('drag', { from, to });
        },
        async openUrl(url: string, waitUntil) {
          screen.url = url;
          record('openUrl', { url, ...(waitUntil ? { waitUntil } : {}) });
        },
        async wait(ms: number) {
          record('wait', { ms });
        },
        async close() {
          openSessions.delete(sessionId);
          record('close', {});
        },
      };
    },
  };
}
