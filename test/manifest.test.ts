import { describe, expect, it, vi } from 'vitest';
import {
  compareSemver,
  fetchManifest,
  manifestUrlFor,
  satisfiesMinHost,
  validateManifest
} from '../src/core/manifest';

const validManifest = {
  schemaVersion: 1,
  id: 'com.example.notes',
  name: 'Notes',
  version: '1.2.0',
  minHostVersion: '0.4.0',
  entry: 'plugin.js',
  permissions: {
    storage: true,
    events: { emit: ['orbit.notes.*'], on: ['orbit.*'] },
    network: ['api.example.com']
  }
};

describe('manifestUrlFor', () => {
  it('places orbit.plugin.json beside the entry file', () => {
    expect(manifestUrlFor('https://cdn.example.com/demo/plugin.js')).toBe(
      'https://cdn.example.com/demo/orbit.plugin.json'
    );
  });
});

describe('validateManifest', () => {
  it('accepts a valid manifest', () => {
    const result = validateManifest(validManifest);
    expect(result.ok).toBe(true);
  });

  it('rejects a non-object', () => {
    expect(validateManifest(null).ok).toBe(false);
    expect(validateManifest([]).ok).toBe(false);
  });

  it('rejects an invalid id', () => {
    const result = validateManifest({ ...validManifest, id: 'Com.Example' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(' ')).toMatch(/id/);
  });

  it('rejects a missing name', () => {
    const result = validateManifest({ ...validManifest, name: '  ' });
    expect(result.ok).toBe(false);
  });

  it('rejects an unsafe entry path', () => {
    const result = validateManifest({ ...validManifest, entry: '../plugin.js' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(' ')).toMatch(/entry/);
  });

  it('rejects a non-semver version', () => {
    const result = validateManifest({ ...validManifest, version: 'v1' });
    expect(result.ok).toBe(false);
  });

  it('rejects malformed permissions', () => {
    const result = validateManifest({
      ...validManifest,
      permissions: { storage: 'yes', events: { emit: 'orbit.x' } }
    });
    expect(result.ok).toBe(false);
  });
});

describe('compareSemver', () => {
  it('orders releases correctly', () => {
    expect(compareSemver('1.2.0', '1.1.9')).toBe(1);
    expect(compareSemver('1.2.0', '1.2.0')).toBe(0);
    expect(compareSemver('1.2.0', '1.3.0')).toBe(-1);
  });

  it('treats a prerelease as lower than the release', () => {
    expect(compareSemver('0.4.0', '0.4.0-beta.1')).toBe(1);
    expect(compareSemver('0.4.0-beta.1', '0.4.0')).toBe(-1);
  });
});

describe('satisfiesMinHost', () => {
  it('accepts when the host is new enough', () => {
    expect(satisfiesMinHost('0.4.0', '0.4.0')).toBe(true);
    expect(satisfiesMinHost('0.5.0', '0.4.0')).toBe(true);
  });

  it('rejects when the host is too old', () => {
    expect(satisfiesMinHost('0.3.3', '0.4.0')).toBe(false);
  });

  it('accepts when no minimum is declared', () => {
    expect(satisfiesMinHost('0.3.3', undefined)).toBe(true);
  });
});

describe('fetchManifest', () => {
  it('returns the manifest on success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(validManifest), { status: 200 }))
    );

    const result = await fetchManifest('https://example.com/plugin.js');
    expect(result.manifest?.id).toBe('com.example.notes');
    expect(result.error).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it('returns null when the sidecar is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));

    const result = await fetchManifest('https://example.com/plugin.js');
    expect(result.manifest).toBeNull();
    expect(result.error).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it('returns an error for an invalid manifest', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ...validManifest, id: 'BAD' }), { status: 200 }))
    );

    const result = await fetchManifest('https://example.com/plugin.js');
    expect(result.manifest).toBeNull();
    expect(result.error).toMatch(/id/);

    vi.unstubAllGlobals();
  });

  it('returns an error on HTTP failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));

    const result = await fetchManifest('https://example.com/plugin.js');
    expect(result.manifest).toBeNull();
    expect(result.error).toMatch(/500/);

    vi.unstubAllGlobals();
  });
});
