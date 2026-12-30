import { describe, expect, it } from 'vitest';
import { computeTooltipPosition, findTooltipHost } from './TooltipLayer.js';

describe('computeTooltipPosition', () => {
  const viewport = { width: 1200, height: 800 };

  it('centers below trigger by default when there is space', () => {
    const pos = computeTooltipPosition({
      trigger: { left: 400, top: 20, right: 428, bottom: 48, width: 28, height: 28 },
      tip: { width: 80, height: 31 },
      viewport,
    });
    expect(pos).toEqual({ left: 374, top: 56, side: 'bottom' });
  });

  it('flips to top when trigger is near the bottom edge', () => {
    const pos = computeTooltipPosition({
      trigger: { left: 500, top: 760, right: 532, bottom: 792, width: 32, height: 32 },
      tip: { width: 100, height: 31 },
      viewport,
    });
    expect(pos).toEqual({ left: 466, top: 721, side: 'top' });
  });

  it('places to the right for sidebar triggers and clamps within viewport', () => {
    const pos = computeTooltipPosition({
      trigger: { left: 12, top: 80, right: 260, bottom: 112, width: 248, height: 32 },
      tip: { width: 240, height: 31 },
      viewport,
      preferredSide: 'right',
    });
    expect(pos).toEqual({ left: 268, top: 81, side: 'right' });
  });

  it('clamps horizontally inside viewport edge padding', () => {
    const pos = computeTooltipPosition({
      trigger: { left: 1164, top: 10, right: 1192, bottom: 38, width: 28, height: 28 },
      tip: { width: 160, height: 31 },
      viewport,
    });
    expect(pos.left).toBe(1032);
    expect(pos.side).toBe('bottom');
  });
});

describe('findTooltipHost', () => {
  it('keeps recognizing a button with stashed native title when pointer enters its child SVG/path', () => {
    class MockElement {
      tagName: string;
      parentElement: MockElement | null = null;
      private attrs = new Map<string, string>();
      constructor(tagName: string, attrs: Record<string, string> = {}) {
        this.tagName = tagName;
        for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
    }
    class MockHTMLElement extends MockElement {}

    const prevElement = globalThis.Element;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevDocument = globalThis.document;

    try {
      const body = new MockHTMLElement('BODY');
      const btn = new MockHTMLElement('BUTTON');
      const svg = new MockElement('SVG');
      const path = new MockElement('PATH');
      btn.parentElement = body;
      svg.parentElement = btn;
      path.parentElement = svg;

      Object.defineProperty(globalThis, 'Element', { value: MockElement, configurable: true });
      Object.defineProperty(globalThis, 'HTMLElement', { value: MockHTMLElement, configurable: true });
      Object.defineProperty(globalThis, 'document', {
        value: { body, documentElement: null },
        configurable: true,
      });

      const stashed = new WeakMap<HTMLElement, string>();
      stashed.set(btn as unknown as HTMLElement, '前往应用托管');

      // Moving from <button> to <path> inside <svg> after title was stashed must STILL resolve to <button>
      expect(findTooltipHost(path as unknown as EventTarget, stashed)).toBe(btn);
      // Without stashed map it would have returned null (causing native title restoration bug)
      expect(findTooltipHost(path as unknown as EventTarget)).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'Element', { value: prevElement, configurable: true });
      Object.defineProperty(globalThis, 'HTMLElement', { value: prevHTMLElement, configurable: true });
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
    }
  });
});
