import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginEventEnvelope } from '@toolbox/sdk';
import { createAppContext } from '../src/core/contextFactory';
import {
  getEventAuditRecords,
  matchesEventGlob,
  sharedEventBus
} from '../src/core/eventBus';
import { LEGACY_FULL_PERMISSIONS, type PluginGrant, type ResolvedPermissions } from '../src/core/grants';

function grantFor(
  pluginId: string,
  permissions: ResolvedPermissions = LEGACY_FULL_PERMISSIONS
): PluginGrant {
  return {
    pluginId,
    url: 'https://cdn.example.com/plugin.js',
    grantedAt: Date.now(),
    legacy: true,
    permissions
  };
}

function resultEnvelope(
  correlationId: string,
  eventName: string,
  sourcePluginId: string,
  payload: unknown
): PluginEventEnvelope<unknown> {
  return {
    specVersion: '1.0',
    eventId: `res-${Math.random().toString(36).slice(2)}`,
    eventName,
    sourcePluginId,
    correlationId,
    timestamp: Date.now(),
    payload
  };
}

beforeEach(() => {
  sharedEventBus.clearAuditRecords();
});

describe('matchesEventGlob', () => {
  it('matches exact names and wildcards', () => {
    expect(matchesEventGlob('orbit.notes.*', 'orbit.notes.created.final')).toBe(true);
    expect(matchesEventGlob('orbit.*', 'orbit.anything.here.final')).toBe(true);
    expect(matchesEventGlob('orbit.notes.*', 'orbit.tasks.created.final')).toBe(false);
    expect(matchesEventGlob('orbit.notes.created.final', 'orbit.notes.created.final')).toBe(true);
  });
});

describe('request/result', () => {
  it('pairs a request with a correlated result', async () => {
    const requester = createAppContext('com.example.requester', grantFor('com.example.requester'));
    const responder = createAppContext('com.example.responder', grantFor('com.example.responder'));

    responder.eventBus.on('orbit.notes.get.request', (payload, meta) => {
      responder.eventBus.emitEvent(
        resultEnvelope(meta.correlationId ?? '', 'orbit.notes.get.result', 'com.example.responder', {
          echoed: (payload as { value: number }).value
        })
      );
    });

    const result = await requester.eventBus.request<{ echoed: number }>(
      'orbit.notes.get.request',
      { value: 42 },
      { timeoutMs: 1000 }
    );

    expect(result).toEqual({ echoed: 42 });

    requester.dispose();
    responder.dispose();
  });

  it('rejects on a correlated error result', async () => {
    const requester = createAppContext('com.example.requester', grantFor('com.example.requester'));
    const responder = createAppContext('com.example.responder', grantFor('com.example.responder'));

    responder.eventBus.on('orbit.notes.bad.request', (_payload, meta) => {
      responder.eventBus.emitEvent(
        resultEnvelope(meta.correlationId ?? '', 'orbit.notes.bad.error', 'com.example.responder', {
          message: 'boom'
        })
      );
    });

    await expect(
      requester.eventBus.request('orbit.notes.bad.request', {}, { timeoutMs: 1000 })
    ).rejects.toThrow('boom');

    requester.dispose();
    responder.dispose();
  });

  it('rejects on timeout and records an audit entry', async () => {
    const requester = createAppContext('com.example.requester', grantFor('com.example.requester'));

    await expect(
      requester.eventBus.request('orbit.notes.missing.request', {}, { timeoutMs: 20 })
    ).rejects.toThrow(/timed out/);

    expect(
      getEventAuditRecords().some(
        (record) =>
          record.outcome === 'dropped:expired' && record.eventName === 'orbit.notes.missing.request'
      )
    ).toBe(true);

    requester.dispose();
  });

  it('rejects pending requests when the context is disposed', async () => {
    const requester = createAppContext('com.example.requester', grantFor('com.example.requester'));

    const pending = requester.eventBus.request('orbit.notes.slow.request', {}, { timeoutMs: 60_000 });
    requester.dispose();

    await expect(pending).rejects.toThrow(/Context disposed/);
  });
});

describe('permission filtering', () => {
  const limited: ResolvedPermissions = {
    storage: true,
    events: { emit: ['orbit.allowed.*'], on: ['orbit.allowed.*'] },
    network: []
  };

  it('blocks emit for non-granted event names and audits it', () => {
    const limitedCtx = createAppContext('com.example.limited', grantFor('com.example.limited', limited));
    const listener = createAppContext('com.example.listener', grantFor('com.example.listener'));
    const handler = vi.fn();

    listener.eventBus.on('orbit.denied.topic.final', handler);
    limitedCtx.eventBus.emit('orbit.denied.topic.final', { secret: true });

    expect(handler).not.toHaveBeenCalled();
    expect(
      getEventAuditRecords().some(
        (record) => record.outcome === 'dropped:forbidden' && record.detail === 'emit not granted'
      )
    ).toBe(true);

    limitedCtx.dispose();
    listener.dispose();
  });

  it('allows emit for granted event names', () => {
    const limitedCtx = createAppContext('com.example.limited', grantFor('com.example.limited', limited));
    const listener = createAppContext('com.example.listener', grantFor('com.example.listener'));
    const handler = vi.fn();

    listener.eventBus.on('orbit.allowed.topic.final', handler);
    limitedCtx.eventBus.emit('orbit.allowed.topic.final', { ok: true });

    expect(handler).toHaveBeenCalledTimes(1);

    limitedCtx.dispose();
    listener.dispose();
  });

  it('blocks subscribing to non-granted event names', () => {
    const limitedCtx = createAppContext('com.example.limited', grantFor('com.example.limited', limited));
    const emitter = createAppContext('com.example.emitter', grantFor('com.example.emitter'));
    const handler = vi.fn();

    limitedCtx.eventBus.on('orbit.denied.incoming.final', handler);
    emitter.eventBus.emit('orbit.denied.incoming.final', {});

    expect(handler).not.toHaveBeenCalled();
    expect(
      getEventAuditRecords().some(
        (record) => record.outcome === 'dropped:forbidden' && record.detail === 'on not granted'
      )
    ).toBe(true);

    limitedCtx.dispose();
    emitter.dispose();
  });

  it('rejects request for a non-granted event name', async () => {
    const limitedCtx = createAppContext('com.example.limited', grantFor('com.example.limited', limited));

    await expect(
      limitedCtx.eventBus.request('orbit.denied.request.request', {}, { timeoutMs: 100 })
    ).rejects.toThrow(/not granted/);

    limitedCtx.dispose();
  });
});
