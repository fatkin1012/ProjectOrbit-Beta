import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createAppContext, registerDisposable } from '../src/core/contextFactory';
import { getSharedEventBusListenerCount, sharedEventBus } from '../src/core/eventBus';
import { LEGACY_FULL_PERMISSIONS } from '../src/core/grants';

function legacyGrant() {
  return {
    pluginId: 'com.example.dispose',
    url: 'https://cdn.example.com/plugin.js',
    grantedAt: Date.now(),
    legacy: true,
    permissions: LEGACY_FULL_PERMISSIONS
  };
}

function headHasStyleWith(text: string): boolean {
  return Array.from(document.head.querySelectorAll('style')).some((style) =>
    (style.textContent ?? '').includes(text)
  );
}

describe('context dispose', () => {
  it('unsubscribes handlers the plugin forgot to off', () => {
    const context = createAppContext('com.example.dispose', legacyGrant());
    const handler = vi.fn();

    context.eventBus.on('orbit.test.dispose.final', handler);
    expect(getSharedEventBusListenerCount('orbit.test.dispose.final')).toBe(1);

    context.dispose();

    expect(getSharedEventBusListenerCount('orbit.test.dispose.final')).toBe(0);
    sharedEventBus.emit('orbit.test.dispose.final', {});
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not accumulate listeners across 10 mount/unmount cycles', () => {
    for (let index = 0; index < 10; index += 1) {
      const context = createAppContext('com.example.cycle', legacyGrant());
      context.eventBus.on('orbit.test.cycle.final', () => undefined);
      context.eventBus.on('orbit.test.cycle.final', () => undefined);

      // Deliberately forget to off before unmount.
      context.dispose();
    }

    expect(getSharedEventBusListenerCount('orbit.test.cycle.final')).toBe(0);
  });

  it('removes styles attached through the fallback styles API', () => {
    const context = createAppContext('com.example.styles', legacyGrant());
    context.styles.attach('.dispose-test-style { color: red; }');
    expect(headHasStyleWith('.dispose-test-style')).toBe(true);

    context.dispose();

    expect(headHasStyleWith('.dispose-test-style')).toBe(false);
  });

  it('runs extra disposables exactly once', () => {
    const context = createAppContext('com.example.extra', legacyGrant());
    const disposer = vi.fn();
    registerDisposable(context, disposer);

    context.dispose();
    context.dispose();

    expect(disposer).toHaveBeenCalledTimes(1);
  });

  it('drops emits after dispose', () => {
    const context = createAppContext('com.example.emit', legacyGrant());
    const external = vi.fn();
    sharedEventBus.on('orbit.test.after.final', external);

    context.dispose();
    context.eventBus.emit('orbit.test.after.final', {});

    expect(external).not.toHaveBeenCalled();
    sharedEventBus.off('orbit.test.after.final', external);
  });
});
