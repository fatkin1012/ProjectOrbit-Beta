import type { IEventBus, PluginEventEnvelope } from '@toolbox/sdk';

type Handler = (payload: unknown) => void;

interface Listener {
  handler: Handler;
  pluginId?: string;
}

export interface EventAuditRecord {
  at: number;
  eventName: string;
  sourcePluginId: string;
  targetPluginId?: string;
  size: number;
  outcome:
    | 'delivered'
    | 'dropped:invalid'
    | 'dropped:expired'
    | 'dropped:duplicate'
    | 'dropped:spoofed'
    | 'dropped:size';
  detail?: string;
}

export interface EnvelopeValidationResult {
  ok: boolean;
  errors: string[];
  envelope?: PluginEventEnvelope<unknown>;
}

export const EVENT_NAME_PATTERN =
  /^orbit\.[a-z0-9-]+\.[a-z0-9-]+\.(draft|final|request|result|error)$/;
export const DEFAULT_TTL_MS = 30_000;
export const DEDUPE_WINDOW_MS = 60_000;
export const MAX_PAYLOAD_BYTES = 32 * 1024;
const AUDIT_MAX = 200;

function generateEventId(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }

  return `evt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function payloadByteSize(payload: unknown): number {
  try {
    return JSON.stringify(payload)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function validateEventEnvelope(raw: unknown): EnvelopeValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['envelope 必須是物件'] };
  }

  const value = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (value.specVersion !== '1.0') {
    errors.push('specVersion 必須是 "1.0"');
  }

  if (typeof value.eventId !== 'string' || !value.eventId.trim()) {
    errors.push('eventId 不可為空');
  }

  if (typeof value.eventName !== 'string' || !EVENT_NAME_PATTERN.test(value.eventName)) {
    errors.push('eventName 必須符合 orbit.<domain>.<action>.<phase>');
  }

  if (typeof value.sourcePluginId !== 'string' || !value.sourcePluginId.trim()) {
    errors.push('sourcePluginId 不可為空');
  }

  if (typeof value.timestamp !== 'number' || Number.isNaN(value.timestamp)) {
    errors.push('timestamp 必須是數字');
  }

  if (value.ttlMs !== undefined && (typeof value.ttlMs !== 'number' || value.ttlMs <= 0)) {
    errors.push('ttlMs 必須是正數');
  }

  if (value.targetPluginId !== undefined && typeof value.targetPluginId !== 'string') {
    errors.push('targetPluginId 必須是字串');
  }

  if (value.dedupeKey !== undefined && typeof value.dedupeKey !== 'string') {
    errors.push('dedupeKey 必須是字串');
  }

  if (value.correlationId !== undefined && typeof value.correlationId !== 'string') {
    errors.push('correlationId 必須是字串');
  }

  if (!('payload' in value)) {
    errors.push('payload 不可缺失');
  }

  const size = payloadByteSize(value.payload);
  if (size > MAX_PAYLOAD_BYTES) {
    errors.push(`payload 超過 ${MAX_PAYLOAD_BYTES} bytes（實際 ${size}）`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, errors: [], envelope: value as unknown as PluginEventEnvelope<unknown> };
}

export class EventBus implements IEventBus {
  private listeners = new Map<string, Set<Listener>>();
  private dedupe = new Map<string, number>();
  private audit: EventAuditRecord[] = [];

  emit<T = unknown>(eventName: string, payload: T): void {
    this.publish({
      specVersion: '1.0',
      eventId: generateEventId(),
      eventName,
      sourcePluginId: 'host',
      timestamp: Date.now(),
      payload
    });
  }

  emitEvent<T = unknown>(envelope: PluginEventEnvelope<T>): void {
    this.publish(envelope as unknown);
  }

  on<T = unknown>(eventName: string, handler: (payload: T) => void): void {
    this.onAs(eventName, handler as Handler, undefined);
  }

  /**
   * Host-only subscription that attaches the subscriber's plugin id so
   * targetPluginId filtering can work. Not exposed to plugins.
   */
  onAs(eventName: string, handler: Handler, pluginId?: string): void {
    const bucket = this.listeners.get(eventName) ?? new Set<Listener>();
    bucket.add({ handler, pluginId });
    this.listeners.set(eventName, bucket);
  }

  off<T = unknown>(eventName: string, handler: (payload: T) => void): void {
    const bucket = this.listeners.get(eventName);
    if (!bucket) {
      return;
    }

    for (const listener of bucket) {
      if (listener.handler === (handler as Handler)) {
        bucket.delete(listener);
      }
    }

    if (bucket.size === 0) {
      this.listeners.delete(eventName);
    }
  }

  /** Host-only emit that stamps the envelope with the calling plugin's id. */
  emitFromPlugin<T = unknown>(pluginId: string, eventName: string, payload: T): void {
    this.publish({
      specVersion: '1.0',
      eventId: generateEventId(),
      eventName,
      sourcePluginId: pluginId,
      timestamp: Date.now(),
      payload
    });
  }

  /**
   * Host-only v1 emit. Rejects envelopes whose sourcePluginId does not match
   * the calling plugin (prevents impersonation).
   */
  emitEventFromPlugin(pluginId: string, raw: unknown): void {
    const result = validateEventEnvelope(raw);
    if (!result.ok || !result.envelope) {
      this.recordAudit({
        at: Date.now(),
        eventName: typeof (raw as { eventName?: unknown })?.eventName === 'string'
          ? String((raw as { eventName?: unknown }).eventName)
          : '(missing)',
        sourcePluginId: pluginId,
        size: 0,
        outcome: 'dropped:invalid',
        detail: result.errors.join('；')
      });
      return;
    }

    if (result.envelope.sourcePluginId !== pluginId) {
      this.recordAudit({
        at: Date.now(),
        eventName: result.envelope.eventName,
        sourcePluginId: result.envelope.sourcePluginId,
        targetPluginId: result.envelope.targetPluginId,
        size: payloadByteSize(result.envelope.payload),
        outcome: 'dropped:spoofed',
        detail: `expected source ${pluginId}`
      });
      return;
    }

    this.route(result.envelope);
  }

  private publish(raw: unknown): void {
    const result = validateEventEnvelope(raw);
    if (!result.ok || !result.envelope) {
      this.recordAudit({
        at: Date.now(),
        eventName: '(invalid)',
        sourcePluginId: '(unknown)',
        size: 0,
        outcome: 'dropped:invalid',
        detail: result.errors.join('；')
      });
      return;
    }

    this.route(result.envelope);
  }

  private route(envelope: PluginEventEnvelope<unknown>): void {
    const now = Date.now();
    const ttl = typeof envelope.ttlMs === 'number' ? envelope.ttlMs : DEFAULT_TTL_MS;
    const size = payloadByteSize(envelope.payload);

    if (size > MAX_PAYLOAD_BYTES) {
      this.recordAudit({
        at: now,
        eventName: envelope.eventName,
        sourcePluginId: envelope.sourcePluginId,
        targetPluginId: envelope.targetPluginId,
        size,
        outcome: 'dropped:size'
      });
      return;
    }

    if (now > envelope.timestamp + ttl) {
      this.recordAudit({
        at: now,
        eventName: envelope.eventName,
        sourcePluginId: envelope.sourcePluginId,
        targetPluginId: envelope.targetPluginId,
        size,
        outcome: 'dropped:expired'
      });
      return;
    }

    const dedupeKey = envelope.dedupeKey ?? envelope.eventId;
    const existingExpiry = this.dedupe.get(dedupeKey);
    if (existingExpiry !== undefined && existingExpiry > now) {
      this.recordAudit({
        at: now,
        eventName: envelope.eventName,
        sourcePluginId: envelope.sourcePluginId,
        targetPluginId: envelope.targetPluginId,
        size,
        outcome: 'dropped:duplicate'
      });
      return;
    }

    this.dedupe.set(dedupeKey, now + DEDUPE_WINDOW_MS);
    this.pruneDedupe(now);

    const bucket = this.listeners.get(envelope.eventName);
    let delivered = 0;

    if (bucket) {
      for (const listener of bucket) {
        if (envelope.targetPluginId && listener.pluginId !== envelope.targetPluginId) {
          continue;
        }

        try {
          listener.handler(envelope.payload);
          delivered += 1;
        } catch (error) {
          console.error(`[EventBus] Handler for "${envelope.eventName}" failed`, error);
        }
      }
    }

    this.recordAudit({
      at: now,
      eventName: envelope.eventName,
      sourcePluginId: envelope.sourcePluginId,
      targetPluginId: envelope.targetPluginId,
      size,
      outcome: 'delivered',
      detail: `${delivered} listener(s)`
    });
  }

  private pruneDedupe(now: number): void {
    for (const [key, expiry] of this.dedupe) {
      if (expiry <= now) {
        this.dedupe.delete(key);
      }
    }
  }

  private recordAudit(record: EventAuditRecord): void {
    this.audit.unshift(record);
    if (this.audit.length > AUDIT_MAX) {
      this.audit.length = AUDIT_MAX;
    }
  }

  getAuditRecords(): EventAuditRecord[] {
    return [...this.audit];
  }

  clearAuditRecords(): void {
    this.audit = [];
  }

  listenerCount(eventName?: string): number {
    if (eventName) {
      return this.listeners.get(eventName)?.size ?? 0;
    }

    let total = 0;
    for (const bucket of this.listeners.values()) {
      total += bucket.size;
    }

    return total;
  }
}

export const sharedEventBus = new EventBus();

export function getSharedEventBusListenerCount(eventName?: string): number {
  return sharedEventBus.listenerCount(eventName);
}

export function getEventAuditRecords(): EventAuditRecord[] {
  return sharedEventBus.getAuditRecords();
}
