import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createStorageProxy } from '../src/core/storageManager';

describe('storage version metadata', () => {
  it('returns payload, version and updatedAt from getRecord', async () => {
    const proxy = createStorageProxy('com.example.storage.a');

    await proxy.save('notes', { count: 1 }, '1.2.0');
    const record = await proxy.getRecord<{ count: number }>('notes');

    expect(record?.payload).toEqual({ count: 1 });
    expect(record?.version).toBe('1.2.0');
    expect(typeof record?.updatedAt).toBe('number');
  });

  it('falls back to 0.0.0 for an empty version (legacy data)', async () => {
    const proxy = createStorageProxy('com.example.storage.b');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await proxy.save('legacy', { value: true }, '');
    const record = await proxy.getRecord('legacy');

    expect(record?.version).toBe('0.0.0');
    expect(record?.payload).toEqual({ value: true });
    warn.mockRestore();
  });

  it('runs migrate only when the stored version matches "from"', async () => {
    const proxy = createStorageProxy('com.example.storage.c');

    await proxy.save('schema', { count: 1 }, '1.0.0');

    const firstRun = await proxy.migrate<{ count: number }>('schema', {
      from: '1.0.0',
      to: '2.0.0',
      fn: (payload) => ({ count: payload.count + 1 })
    });

    expect(firstRun).toBe(true);
    const migrated = await proxy.getRecord<{ count: number }>('schema');
    expect(migrated?.version).toBe('2.0.0');
    expect(migrated?.payload).toEqual({ count: 2 });

    const secondRun = await proxy.migrate<{ count: number }>('schema', {
      from: '1.0.0',
      to: '2.0.0',
      fn: () => ({ count: 99 })
    });

    expect(secondRun).toBe(false);
    expect((await proxy.getRecord<{ count: number }>('schema'))?.payload).toEqual({ count: 2 });
  });

  it('returns false when migrating a missing key', async () => {
    const proxy = createStorageProxy('com.example.storage.d');

    const ran = await proxy.migrate('missing', {
      from: '1.0.0',
      to: '2.0.0',
      fn: (payload) => payload
    });

    expect(ran).toBe(false);
  });

  it('warns when a single key exceeds the 2MB advisory limit', async () => {
    const proxy = createStorageProxy('com.example.storage.e');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await proxy.save('big', { blob: 'x'.repeat(2 * 1024 * 1024 + 16) }, '1.0.0');
    // Quota estimation is fire-and-forget; let the microtasks settle.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warn.mock.calls.some(([message]) => String(message).includes('2MB'))).toBe(true);
    warn.mockRestore();
  });
});
