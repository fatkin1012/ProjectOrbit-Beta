import { describe, expect, it, vi } from 'vitest';
import { sharedEventBus } from '../src/core/eventBus';

describe('sharedEventBus', () => {
  it('delivers a payload to a subscriber', () => {
    const handler = vi.fn();
    sharedEventBus.on('orbit.test.deliver.final', handler);

    sharedEventBus.emit('orbit.test.deliver.final', { value: 42 });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toEqual({ value: 42 });
    sharedEventBus.off('orbit.test.deliver.final', handler);
  });

  it('stops delivering after off', () => {
    const handler = vi.fn();
    sharedEventBus.on('orbit.test.off.final', handler);
    sharedEventBus.off('orbit.test.off.final', handler);

    sharedEventBus.emit('orbit.test.off.final', {});

    expect(handler).not.toHaveBeenCalled();
  });

  it('does not throw when a handler fails', () => {
    const broken = vi.fn(() => {
      throw new Error('boom');
    });
    const healthy = vi.fn();

    sharedEventBus.on('orbit.test.error.final', broken);
    sharedEventBus.on('orbit.test.error.final', healthy);

    expect(() => sharedEventBus.emit('orbit.test.error.final', {})).not.toThrow();
    expect(healthy).toHaveBeenCalledTimes(1);

    sharedEventBus.off('orbit.test.error.final', broken);
    sharedEventBus.off('orbit.test.error.final', healthy);
  });

  it('is a no-op when nobody is listening', () => {
    expect(() => sharedEventBus.emit('orbit.test.nobody.final', {})).not.toThrow();
  });
});
