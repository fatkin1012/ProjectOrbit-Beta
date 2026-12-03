import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  LEGACY_FULL_PERMISSIONS,
  checkPluginIdConflict,
  ensureGrantForInstalled,
  getGrant,
  isGrantActive,
  listGrants,
  resolveManifestPermissions,
  revokeGrant,
  saveGrant
} from '../src/core/grants';
import { clearPluginGrantRecords } from '../src/core/storageManager';
import type { PluginManifest } from '../src/core/manifest';

const manifest: PluginManifest = {
  schemaVersion: 1,
  id: 'com.example.notes',
  name: 'Notes',
  version: '1.0.0',
  entry: 'plugin.js',
  permissions: {
    storage: true,
    events: { emit: ['orbit.notes.*'], on: ['orbit.*'] },
    network: ['api.example.com']
  }
};

beforeEach(async () => {
  await clearPluginGrantRecords();
});

describe('checkPluginIdConflict', () => {
  const installed = [
    { id: 'com.example.notes', url: 'https://raw.githubusercontent.com/acme/notes/main/dist/plugin.js' }
  ];

  it('allows a brand new id', () => {
    expect(
      checkPluginIdConflict(installed, { id: 'com.example.other', url: 'https://example.com/plugin.js' })
    ).toEqual({ conflict: false });
  });

  it('blocks the same id from a different URL', () => {
    const result = checkPluginIdConflict(installed, {
      id: 'com.example.notes',
      url: 'https://evil.example.com/plugin.js'
    });

    expect(result.conflict).toBe(true);
    expect(result.existingUrl).toBe(installed[0].url);
  });

  it('allows the same id from the same URL (update)', () => {
    expect(
      checkPluginIdConflict(installed, {
        id: 'com.example.notes',
        url: 'https://raw.githubusercontent.com/acme/notes/main/dist/plugin.js'
      })
    ).toEqual({ conflict: false });
  });

  it('treats equivalent GitHub URLs as the same source', () => {
    expect(
      checkPluginIdConflict(
        [{ id: 'com.example.notes', url: 'https://github.com/acme/notes' }],
        {
          id: 'com.example.notes',
          url: 'https://raw.githubusercontent.com/acme/notes/main/dist/plugin.js'
        }
      )
    ).toEqual({ conflict: false });
  });
});

describe('resolveManifestPermissions', () => {
  it('defaults storage to true for manifest plugins', () => {
    const resolved = resolveManifestPermissions({ ...manifest, permissions: undefined });
    expect(resolved.storage).toBe(true);
    expect(resolved.events).toEqual({ emit: [], on: [] });
  });

  it('honours an explicit storage opt-out', () => {
    const resolved = resolveManifestPermissions({
      ...manifest,
      permissions: { storage: false }
    });
    expect(resolved.storage).toBe(false);
  });

  it('returns full access for legacy plugins', () => {
    expect(resolveManifestPermissions(null)).toEqual(LEGACY_FULL_PERMISSIONS);
  });
});

describe('grants persistence', () => {
  it('saves and reads a grant', async () => {
    await saveGrant({
      pluginId: manifest.id,
      url: 'https://cdn.example.com/notes/plugin.js',
      legacy: false,
      permissions: resolveManifestPermissions(manifest)
    });

    const grant = await getGrant(manifest.id);
    expect(grant).not.toBeNull();
    expect(grant?.pluginId).toBe(manifest.id);
    expect(grant?.permissions.storage).toBe(true);
    expect(grant?.permissions.events.emit).toEqual(['orbit.notes.*']);
    expect(isGrantActive(grant)).toBe(true);
  });

  it('revokes a grant without losing the record', async () => {
    await saveGrant({
      pluginId: manifest.id,
      url: 'https://cdn.example.com/plugin.js',
      legacy: false,
      permissions: resolveManifestPermissions(manifest)
    });

    await revokeGrant(manifest.id);

    const grant = await getGrant(manifest.id);
    expect(grant).not.toBeNull();
    expect(typeof grant?.revokedAt).toBe('number');
    expect(isGrantActive(grant)).toBe(false);
  });

  it('lists stored grants', async () => {
    await saveGrant({
      pluginId: 'com.example.a',
      url: 'https://cdn.example.com/a/plugin.js',
      legacy: true,
      permissions: LEGACY_FULL_PERMISSIONS
    });
    await saveGrant({
      pluginId: 'com.example.b',
      url: 'https://cdn.example.com/b/plugin.js',
      legacy: false,
      permissions: resolveManifestPermissions(manifest)
    });

    const records = await listGrants();
    expect(records.map((record) => record.pluginId).sort()).toEqual([
      'com.example.a',
      'com.example.b'
    ]);
  });

  it('backfills only when no record exists', async () => {
    const created = await ensureGrantForInstalled(
      'com.example.legacy',
      'https://cdn.example.com/legacy/plugin.js',
      true
    );
    expect(created.legacy).toBe(true);
    expect(created.permissions.storage).toBe(true);

    await revokeGrant('com.example.legacy');

    const again = await ensureGrantForInstalled(
      'com.example.legacy',
      'https://cdn.example.com/legacy/plugin.js',
      true
    );
    expect(isGrantActive(again)).toBe(false);
  });
});
