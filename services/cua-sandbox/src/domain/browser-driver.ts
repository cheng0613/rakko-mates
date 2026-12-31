import type { CuaBounds, CuaDesktopTargetKind, CuaPoint, CuaScreenshot, CuaViewport } from '@rakko/contracts';

export interface DriverRawElement {
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  /** Bounds in CSS viewport coordinates (before logical scaling). */
  bounds: CuaBounds;
}

export interface DriverSnapshotOptions {
  includeDomTree?: boolean;
  includeScreenshot?: boolean;
  screenshotFormat?: 'png' | 'jpeg';
}

export interface DriverSnapshot {
  url: string;
  title: string;
  viewport: CuaViewport;
  elements: DriverRawElement[];
  domText?: string;
  /** Deterministic 16-hex-char 64-bit perceptual screen hash (dHash). */
  screenHash: string;
  screenshot?: CuaScreenshot;
}

export interface CuaBrowserLaunchOptions {
  url?: string;
  viewport?: CuaViewport;
  headless?: boolean;
}

export interface CuaBrowserSession {
  readonly id: string;
  readonly viewport: CuaViewport;
  snapshot(opts?: DriverSnapshotOptions): Promise<DriverSnapshot>;
  click(viewportPoint: CuaPoint, opts?: { button?: 'left' | 'right' | 'middle'; count?: number; physicalPoint?: { x: number; y: number } }): Promise<void>;
  type(text: string, opts?: { clearFirst?: boolean; pressEnter?: boolean }): Promise<void>;
  hotkey(keys: string[]): Promise<void>;
  scroll(viewportPoint: CuaPoint, deltaX: number, deltaY: number): Promise<void>;
  drag(fromViewport: CuaPoint, toViewport: CuaPoint): Promise<void>;
  openUrl(url: string, waitUntil?: 'load' | 'networkidle'): Promise<void>;
  wait(ms: number): Promise<void>;
  close(): Promise<void>;
}

export interface CuaBrowserDriver {
  readonly targetKind: CuaDesktopTargetKind;
  isAvailable(): Promise<boolean>;
  launch(opts?: CuaBrowserLaunchOptions): Promise<CuaBrowserSession>;
}
