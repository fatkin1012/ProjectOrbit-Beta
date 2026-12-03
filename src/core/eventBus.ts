import type { IEventBus } from '@toolbox/sdk';

type Handler = (payload: unknown) => void;

class EventBus implements IEventBus {
  private listeners = new Map<string, Set<Handler>>();

  emit<T = unknown>(eventName: string, payload: T): void {
    const bucket = this.listeners.get(eventName);
    if (!bucket) {
      return;
    }

    for (const handler of bucket) {
      try {
        handler(payload);
      } catch (error) {
        console.error(`[EventBus] Handler for "${eventName}" failed`, error);
      }
    }
  }

  on<T = unknown>(eventName: string, handler: (payload: T) => void): void {
    const bucket = this.listeners.get(eventName) ?? new Set<Handler>();
    bucket.add(handler as Handler);
    this.listeners.set(eventName, bucket);
  }

  off<T = unknown>(eventName: string, handler: (payload: T) => void): void {
    const bucket = this.listeners.get(eventName);
    if (!bucket) {
      return;
    }

    bucket.delete(handler as Handler);
    if (bucket.size === 0) {
      this.listeners.delete(eventName);
    }
  }

  /**
   * Diagnostic helper for tests and the Ops panel. Not part of the plugin SDK.
   */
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
