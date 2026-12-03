export interface IDataEnvelope<T> {
  pluginId: string;
  version: string;
  timestamp: number;
  type: 'PERSIST';
  payload: T;
}

export interface IStorageRecord<T> {
  payload: T;
  version: string;
  updatedAt: number;
}

export interface IStorageMigration<T> {
  from: string;
  to: string;
  fn: (payload: T) => T | Promise<T>;
}

export interface IStorageProxy {
  get<T>(key: string): Promise<T | null>;
  save<T>(key: string, payload: T, version: string): Promise<void>;
  /** Like `get`, but also returns the stored version and last-write time. */
  getRecord<T>(key: string): Promise<IStorageRecord<T> | null>;
  /**
   * Run a migration only when the stored version equals `from`, then write the
   * result at version `to`. Resolves true when a migration ran.
   */
  migrate<T>(key: string, migration: IStorageMigration<T>): Promise<boolean>;
}

export interface PluginEventEnvelope<T = unknown> {
  specVersion: '1.0';
  eventId: string;
  eventName: string;
  sourcePluginId: string;
  targetPluginId?: string;
  correlationId?: string;
  timestamp: number;
  ttlMs?: number;
  dedupeKey?: string;
  payload: T;
  meta?: {
    schemaVersion?: string;
    priority?: 'low' | 'normal' | 'high';
  };
}

export interface PluginEventMeta {
  eventId: string;
  eventName: string;
  sourcePluginId: string;
  correlationId?: string;
  timestamp: number;
}

export interface PluginRequestOptions {
  /** Milliseconds before the request rejects. Defaults to 10000. */
  timeoutMs?: number;
  targetPluginId?: string;
}

export interface IEventBus {
  /**
   * Legacy API. Wraps the payload in a v1 envelope using the caller's plugin id.
   */
  emit<T = unknown>(eventName: string, payload: T): void;
  /**
   * v1 API. The envelope is validated (name, source, TTL, size) before routing.
   */
  emitEvent<T = unknown>(envelope: PluginEventEnvelope<T>): void;
  on<T = unknown>(
    eventName: string,
    handler: (payload: T, meta: PluginEventMeta) => void
  ): void;
  off<T = unknown>(eventName: string, handler: (payload: T) => void): void;
  /**
   * Emit a `<name>.request` envelope and resolve with the payload of the first
   * matching `<name>.result` envelope (same correlationId). Rejects on
   * `<name>.error`, timeout, or when the context is disposed.
   */
  request<TResult = unknown>(
    eventName: string,
    payload: unknown,
    options?: PluginRequestOptions
  ): Promise<TResult>;
}

export interface IPluginStyles {
  /**
   * Attach a CSS fragment scoped to this plugin's container (the shadow root
   * for shadow-mode plugins). Prefer this over appending <style> to
   * document.head so styles cannot leak into the host or other plugins.
   */
  attach(cssText: string): void;
}

export interface IAppContext {
  storage: IStorageProxy;
  eventBus: IEventBus;
  styles: IPluginStyles;
  theme: 'light' | 'dark' | 'system';
  initialConfig: Record<string, unknown>;
  /** Whether this plugin's pane is currently visible to the user. */
  isVisible(): boolean;
  /** Subscribe to visibility changes; returns an unsubscribe function. */
  onVisibilityChange(listener: (visible: boolean) => void): () => void;
  /** Ask the host to draw attention to this plugin's tab. */
  requestAttention(): void;
  /**
   * Release everything the host created for this plugin (event handlers,
   * pending requests, injected styles). Calling it more than once is safe.
   */
  dispose(): void;
}

export interface IPlugin {
  id: string;
  name: string;
  version: string;
  mount(container: HTMLElement, context: IAppContext): void | Promise<void>;
  unmount(container: HTMLElement): void | Promise<void>;
}
