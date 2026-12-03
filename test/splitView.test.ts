import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPLIT_PREFS,
  clampSplitRatio,
  normalizeSplitPrefs,
  pickSecondaryPlugin
} from '../src/core/splitView';

describe('clampSplitRatio', () => {
  it('clamps to the supported range', () => {
    expect(clampSplitRatio(0.1)).toBe(0.2);
    expect(clampSplitRatio(0.9)).toBe(0.8);
    expect(clampSplitRatio(0.55)).toBe(0.55);
  });

  it('falls back for invalid values', () => {
    expect(clampSplitRatio(Number.NaN)).toBe(DEFAULT_SPLIT_PREFS.ratio);
  });
});

describe('normalizeSplitPrefs', () => {
  it('parses valid prefs', () => {
    const prefs = normalizeSplitPrefs('{"enabled":true,"secondaryId":"b","ratio":0.4}');
    expect(prefs).toEqual({ enabled: true, secondaryId: 'b', ratio: 0.4 });
  });

  it('returns defaults for corrupt data', () => {
    expect(normalizeSplitPrefs('nope')).toEqual(DEFAULT_SPLIT_PREFS);
    expect(normalizeSplitPrefs(null)).toEqual(DEFAULT_SPLIT_PREFS);
  });

  it('clamps an out-of-range ratio', () => {
    expect(normalizeSplitPrefs('{"enabled":true,"ratio":0.95}').ratio).toBe(0.8);
  });
});

describe('pickSecondaryPlugin', () => {
  const tabs = ['a', 'b', 'c'];

  it('keeps a valid existing secondary', () => {
    expect(pickSecondaryPlugin(tabs, 'a', 'c')).toBe('c');
  });

  it('picks another tab when the secondary equals the primary', () => {
    expect(pickSecondaryPlugin(tabs, 'a', 'a')).toBe('b');
  });

  it('returns null when only one tab is open', () => {
    expect(pickSecondaryPlugin(['a'], 'a', null)).toBeNull();
  });
});
