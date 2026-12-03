import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createAppContext, setContextVisibility } from '../src/core/contextFactory';
import { LEGACY_FULL_PERMISSIONS, resolveManifestPermissions } from '../src/core/grants';
import type { PluginManifest } from '../src/core/manifest';

const manifest: PluginManifest = {
  schemaVersion: 1,
  id: 'com.example.notes',
  name: 'Notes',
  version: '1.0.0',
  entry: 'plugin.js',
  permissions: {
    storage: true,
    events: { emit: ['orbit.notes.*'], on: ['orbit.*'] }
  }
};

function activeGrant(permissions = resolveManifestPermissions(manifest)) {
  return {
    pluginId: manifest.id,
    url: 'https://cdn.example.com/plugin.js',
    grantedAt: Date.now(),
    legacy: false,
    permissions
  };
}

describe('createAppContext grant enforcement', () => {
  it('blocks storage and events when there is no grant', async () => {
    const context = createAppContext(manifest.id, null);

    await expect(context.storage.get('key')).rejects.toThrow(/storage 權限/);
    await expect(context.storage.save('key', { a: 1 }, '1.0.0')).rejects.toThrow(/storage 權限/);

    const handler = vi.fn();
    context.eventBus.on('orbit.notes.created.final', handler);
    context.eventBus.emit('orbit.notes.created.final', { a: 1 });
    expect(handler).not.toHaveBeenCalled();

    expect(context.initialConfig.grant).toBeNull();
  });

  it('blocks storage and events after revoke', async () => {
    const context = createAppContext(manifest.id, {
      ...activeGrant(),
      revokedAt: Date.now()
    });

    await expect(context.storage.get('key')).rejects.toThrow(/storage 權限/);

    const handler = vi.fn();
    context.eventBus.on('orbit.notes.created.final', handler);
    context.eventBus.emit('orbit.notes.created.final', {});
    expect(handler).not.toHaveBeenCalled();
  });

  it('allows storage but blocks events when events are not declared', async () => {
    const context = createAppContext(manifest.id, activeGrant(resolveManifestPermissions({
      ...manifest,
      permissions: { storage: true }
    })));

    const savePromise = context.storage.save('key', { a: 1 }, '1.0.0');
    await expect(savePromise).resolves.toBeUndefined();

    const handler = vi.fn();
    context.eventBus.on('orbit.any.event.final', handler);
    context.eventBus.emit('orbit.any.event.final', {});
    expect(handler).not.toHaveBeenCalled();
  });

  it('allows storage and events for a legacy full grant', async () => {
    const context = createAppContext(manifest.id, activeGrant(LEGACY_FULL_PERMISSIONS));

    await expect(context.storage.save('key', { a: 1 }, '1.0.0')).resolves.toBeUndefined();

    const handler = vi.fn();
    context.eventBus.on('orbit.legacy.event.final', handler);
    context.eventBus.emit('orbit.legacy.event.final', {});
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('reports visibility and notifies subscribers', () => {
    const context = createAppContext(manifest.id, activeGrant());
    const listener = vi.fn();

    expect(context.isVisible()).toBe(true);
    const unsubscribe = context.onVisibilityChange(listener);

    setContextVisibility(context, false);
    expect(context.isVisible()).toBe(false);
    expect(listener).toHaveBeenCalledWith(false);

    unsubscribe();
    setContextVisibility(context, true);
    expect(listener).toHaveBeenCalledTimes(1);

    context.dispose();
  });
});
