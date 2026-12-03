import { describe, expect, it } from 'vitest';
import { normalizePluginSourceUrl } from '../src/core/pluginLoader';

describe('normalizePluginSourceUrl', () => {
  it('converts a GitHub blob URL to raw content', () => {
    expect(
      normalizePluginSourceUrl('https://github.com/fatkin1012/Orbit-Shudoku/blob/main/dist/plugin.js')
    ).toBe('https://raw.githubusercontent.com/fatkin1012/Orbit-Shudoku/main/dist/plugin.js');
  });

  it('converts a GitHub raw view URL to raw content', () => {
    expect(
      normalizePluginSourceUrl('https://github.com/fatkin1012/Orbit-Shudoku/raw/main/dist/plugin.js')
    ).toBe('https://raw.githubusercontent.com/fatkin1012/Orbit-Shudoku/main/dist/plugin.js');
  });

  it('expands a repository URL to the default artifact path', () => {
    expect(normalizePluginSourceUrl('https://github.com/fatkin1012/Orbit-Shudoku')).toBe(
      'https://raw.githubusercontent.com/fatkin1012/Orbit-Shudoku/main/dist/plugin.js'
    );
  });

  it('leaves non-GitHub URLs untouched', () => {
    const url = 'https://cdn.example.com/plugins/demo/plugin.js';
    expect(normalizePluginSourceUrl(url)).toBe(url);
  });

  it('trims surrounding whitespace', () => {
    expect(normalizePluginSourceUrl('  https://example.com/plugin.js  ')).toBe(
      'https://example.com/plugin.js'
    );
  });

  it('returns plain text unchanged when it is not a URL', () => {
    expect(normalizePluginSourceUrl('not-a-url')).toBe('not-a-url');
  });
});
