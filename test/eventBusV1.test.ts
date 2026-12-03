import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginEventEnvelope } from '@toolbox/sdk';
import { createAppContext } from '../src/core/contextFactory';
import {
  DEFAULT_TTL_MS,
  EVENT_NAME_PATTERN,
  getEventAuditRecords,
  sharedEventBus,
  validateEventEnvelope
} from '../src/core/eventBus';
import { LEGACY_FULL_PERMISSIONS, type PluginGrant } from '../src/core/grants';

function grantFor(pluginId: string): PluginGrant {
  return {
    pluginId,
    url: 'https://cdn.example.com/plugin.js',
    grantedAt: Date.now(),
    legacy: true,
    permissions: LEGACY_FULL_PERMISSIONS
  };
}

function makeEnvelope(overrides: Partial<PluginEventEnvelope<unknown>> = {}): PluginEventEnvelope<unknown> {
  return {
    specVersion: '1.0',
    eventId: `evt-${Math.random().toString(36).slice(2)}`,
    eventName: 'orbit.test.topic.final',
    sourcePluginId: 'com.example.source',
    timestamp: Date.now(),
    payload: { value: 1 },
    ...overrides
  };
}

beforeEach(() => {
  sharedEventBus.clearAuditRecords();
  document.head.innerHTML = '';
});

describe('EVENT_NAME_PATTERN', () => {
  it('accepts spec-compliant names and rejects malformed ones', () => {
    expect(EVENT_NAME_PATTERN.test('orbit.notes.created.final')).toBe(true);
    expect(EVENT_NAME_PATTERN.test('orbit.task-board.updated.draft')).toBe(true);
    expect(EVENT_NAME_PATTERN.test('task.changed')).toBe(false);
    expect(EVENT_NAME_PATTERN.test('orbit.notes.created')).toBe(false);
    expect(EVENT_NAME_PATTERN.test('orbit.Notes.Created.final')).toBe(false);
  });
});

describe('validateEventEnvelope', () => {
  it('accepts a valid envelope', () => {
    const result = validateEventEnvelope(makeEnvelope());
    expect(result.ok).toBe(true);
    expect(result.envelope?.eventName).toBe('orbit.test.topic.final');
  });

  it('rejects an illegal event name', () => {
    const result = validateEventEnvelope(makeEnvelope({ eventName: 'nope' }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/eventName/);
  });

  it('rejects a missing source plugin id', () => {
    const result = validateEventEnvelope(makeEnvelope({ sourcePluginId: '' }));
    expect(result.ok).toBe(false);
  });

  it('rejects an oversized payload', () => {
    const result = validateEventEnvelope(
      makeEnvelope({ payload: { big: 'x'.repeat(40 * 1024) } })
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/payload/);
  });

  it('defaults the TTL to 30 seconds when omitted', () => {
    expect(DEFAULT_TTL_MS).toBe(30_000);
  });
});

describe('EventBus v1 routing', () => {
  it('keeps the legacy emit(name, payload) API working', () => {
    const handler = vi.fn();
    sharedEventBus.on('orbit.test.legacy.final', handler);

    sharedEventBus.emit('orbit.test.legacy.final', { hello: 'world' });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toEqual({ hello: 'world' });
    sharedEventBus.off('orbit.test.legacy.final', handler);
  });

  it('only delivers to targetPluginId', () => {
    const source = createAppContext('com.example.source', grantFor('com.example.source'));
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    const b = createAppContext('com.example.b', grantFor('com.example.b'));

    const onA = vi.fn();
    const onB = vi.fn();
    a.eventBus.on('orbit.test.target.final', onA);
    b.eventBus.on('orbit.test.target.final', onB);

    source.eventBus.emitEvent(
      makeEnvelope({ eventName: 'orbit.test.target.final', targetPluginId: 'com.example.a' })
    );

    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();

    a.dispose();
    b.dispose();
    source.dispose();
  });

  it('broadcasts when no target is set', () => {
    const source = createAppContext('com.example.source', grantFor('com.example.source'));
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    const b = createAppContext('com.example.b', grantFor('com.example.b'));

    const onA = vi.fn();
    const onB = vi.fn();
    a.eventBus.on('orbit.test.broadcast.final', onA);
    b.eventBus.on('orbit.test.broadcast.final', onB);

    source.eventBus.emitEvent(makeEnvelope({ eventName: 'orbit.test.broadcast.final' }));

    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).toHaveBeenCalledTimes(1);

    a.dispose();
    b.dispose();
    source.dispose();
  });

  it('drops expired envelopes based on timestamp + ttlMs', () => {
    const source = createAppContext('com.example.source', grantFor('com.example.source'));
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    const handler = vi.fn();
    a.eventBus.on('orbit.test.ttl.final', handler);

    source.eventBus.emitEvent(
      makeEnvelope({
        eventName: 'orbit.test.ttl.final',
        timestamp: Date.now() - 60_000,
        ttlMs: 10_000
      })
    );

    expect(handler).not.toHaveBeenCalled();
    expect(getEventAuditRecords()[0]?.outcome).toBe('dropped:expired');

    a.dispose();
    source.dispose();
  });

  it('deduplicates the same eventId within the window', () => {
    const source = createAppContext('com.example.source', grantFor('com.example.source'));
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    const handler = vi.fn();
    a.eventBus.on('orbit.test.dedupe.final', handler);

    const envelope = makeEnvelope({ eventName: 'orbit.test.dedupe.final', eventId: 'fixed-id' });
    source.eventBus.emitEvent(envelope);
    source.eventBus.emitEvent(envelope);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(
      getEventAuditRecords().some((record) => record.outcome === 'dropped:duplicate')
    ).toBe(true);

    a.dispose();
    source.dispose();
  });

  it('deduplicates by dedupeKey even with different eventIds', () => {
    const source = createAppContext('com.example.source', grantFor('com.example.source'));
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    const handler = vi.fn();
    a.eventBus.on('orbit.test.dedupe-key.final', handler);

    source.eventBus.emitEvent(
      makeEnvelope({ eventName: 'orbit.test.dedupe-key.final', eventId: 'a1', dedupeKey: 'same' })
    );
    source.eventBus.emitEvent(
      makeEnvelope({ eventName: 'orbit.test.dedupe-key.final', eventId: 'a2', dedupeKey: 'same' })
    );

    expect(handler).toHaveBeenCalledTimes(1);

    a.dispose();
    source.dispose();
  });

  it('rejects spoofed sourcePluginId and audits it', () => {
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    const handler = vi.fn();
    a.eventBus.on('orbit.test.spoof.final', handler);

    a.eventBus.emitEvent(
      makeEnvelope({
        eventName: 'orbit.test.spoof.final',
        sourcePluginId: 'com.example.other'
      })
    );

    expect(handler).not.toHaveBeenCalled();
    expect(getEventAuditRecords()[0]?.outcome).toBe('dropped:spoofed');

    a.dispose();
  });

  it('records audit entries for invalid legacy emits', () => {
    const a = createAppContext('com.example.a', grantFor('com.example.a'));
    a.eventBus.emit('orbit.bad', {});

    const record = getEventAuditRecords()[0];
    expect(record?.outcome).toBe('dropped:invalid');

    a.dispose();
  });
});
