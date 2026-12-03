import { describe, expect, it } from 'vitest';
import {
  MAX_MOUNTED_TABS,
  addTab,
  normalizeOpenTabs,
  pruneTabs,
  removeTab
} from '../src/core/tabManager';

const installed = [
  { id: 'a', lastOpenedAt: 100 },
  { id: 'b', lastOpenedAt: 200 },
  { id: 'c', lastOpenedAt: 300 }
];

describe('normalizeOpenTabs', () => {
  it('parses a string array and drops duplicates/invalid values', () => {
    expect(normalizeOpenTabs('["a","b","a",1,""]')).toEqual(['a', 'b']);
  });

  it('returns an empty list for corrupt data', () => {
    expect(normalizeOpenTabs('not json')).toEqual([]);
    expect(normalizeOpenTabs(null)).toEqual([]);
    expect(normalizeOpenTabs('{"a":1}')).toEqual([]);
  });
});

describe('addTab', () => {
  it('appends a new tab', () => {
    const result = addTab(['a'], 'b', installed);
    expect(result.tabs).toEqual(['a', 'b']);
    expect(result.evictedId).toBeUndefined();
  });

  it('does not duplicate an already open tab', () => {
    const result = addTab(['a', 'b'], 'a', installed);
    expect(result.tabs).toEqual(['a', 'b']);
  });

  it('evicts the least recently opened tab when full', () => {
    const full = ['a', 'b', 'c', 'd', 'e', 'f'];
    const result = addTab(full, 'g', [
      ...installed,
      { id: 'd', lastOpenedAt: 400 },
      { id: 'e', lastOpenedAt: 500 },
      { id: 'f', lastOpenedAt: 600 }
    ]);

    expect(result.tabs).toHaveLength(MAX_MOUNTED_TABS);
    expect(result.tabs).toContain('g');
    expect(result.evictedId).toBe('a');
    expect(result.tabs).not.toContain('a');
  });

  it('respects a custom limit', () => {
    const result = addTab(['a', 'b'], 'c', installed, 2);
    expect(result.tabs).toEqual(['b', 'c']);
    expect(result.evictedId).toBe('a');
  });
});

describe('removeTab / pruneTabs', () => {
  it('removes a tab', () => {
    expect(removeTab(['a', 'b', 'c'], 'b')).toEqual(['a', 'c']);
  });

  it('prunes tabs whose plugin was uninstalled', () => {
    expect(pruneTabs(['a', 'b', 'gone'], installed)).toEqual(['a', 'b']);
  });
});
