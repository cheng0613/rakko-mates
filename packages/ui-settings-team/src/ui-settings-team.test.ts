import { describe, expect, it } from 'vitest';
import {
  UI_SETTINGS_TEAM_MANIFEST,
  computeDbThresholdDisplay,
  formatBytes,
  formatCompactBreadcrumb,
} from './index.js';

describe('@rakko/ui-settings-team manifest & helpers', () => {
  it('exports a valid standalone ModuleUiManifest (SVC-08)', () => {
    expect(UI_SETTINGS_TEAM_MANIFEST.moduleId).toBe('ui-settings-team');
    expect(UI_SETTINGS_TEAM_MANIFEST.navEntries?.[0]?.path).toBe('/settings');
    expect(UI_SETTINGS_TEAM_MANIFEST.routes.length).toBeGreaterThan(0);
  });

  it('formats byte counts cleanly across B, KB, MB, GB, and invalid inputs', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-50)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');
  });

  it('compacts long paths to last two segments with chevron separator', () => {
    expect(formatCompactBreadcrumb('C:\\Users\\chiaki\\AppData\\Roaming\\Rakko\\owners\\ws1\\dialogues')).toBe(
      'ws1 › dialogues',
    );
    expect(formatCompactBreadcrumb('/tmp/foo')).toBe('/tmp/foo');
  });

  it('computes DB alert threshold percentages and severity levels accurately', () => {
    const tenGb = 10 * 1024 * 1024 * 1024;
    expect(computeDbThresholdDisplay(0, tenGb)).toEqual({ pctLabel: '0%', thresholdGb: 10, alertLevel: 'normal' });
    expect(computeDbThresholdDisplay(1024 * 1024, tenGb)).toEqual({
      pctLabel: '<1%',
      thresholdGb: 10,
      alertLevel: 'normal',
    });
    expect(computeDbThresholdDisplay(8.5 * 1024 * 1024 * 1024, tenGb)).toEqual({
      pctLabel: '85%',
      thresholdGb: 10,
      alertLevel: 'warning',
    });
    expect(computeDbThresholdDisplay(12 * 1024 * 1024 * 1024, tenGb)).toEqual({
      pctLabel: '100%',
      thresholdGb: 10,
      alertLevel: 'danger',
    });
  });
});
