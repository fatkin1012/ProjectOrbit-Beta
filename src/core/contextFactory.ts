import type {
  IAppContext,
  IEventBus,
  IPluginStyles,
  IStorageProxy,
  PluginEventEnvelope,
  PluginEventMeta,
  PluginRequestOptions
} from '@toolbox/sdk';
import { isGrantActive, type PluginGrant } from './grants';
import { matchesEventGlob, sharedEventBus, type EventBus } from './eventBus';
import { createStorageProxy } from './storageManager';

interface ScopedEventBus {
  bus: IEventBus;
  dispose: () => void;
}

interface TrackedStyles {
  styles: IPluginStyles;
  dispose: () => void;
}

function createDefaultStyles(): TrackedStyles {
  const nodes: HTMLStyleElement[] = [];

  return {
    styles: {
      attach(cssText: string): void {
        if (!cssText.trim()) {
          return;
        }

        const style = document.createElement('style');
        style.textContent = cssText;
        nodes.push(style);
        document.head.appendChild(style);
      }
    },
    dispose(): void {
      for (const node of nodes) {
        node.remove();
      }
      nodes.length = 0;
    }
  };
}

/**
 * Wrap the shared bus so every handler registered through this plugin's context
 * can be removed in one call. Unsubscribes made with `off` are also untracked.
 */
interface EventPermissions {
  emit: string[];
  on: string[];
}

function createScopedEventBus(
  source: EventBus,
  pluginId: string,
  permissions: EventPermissions
): ScopedEventBus {
  const registrations: Array<{
    eventName: string;
    handler: (payload: unknown, meta: PluginEventMeta) => void;
  }> = [];
  let disposed = false;

  const canEmit = (eventName: string): boolean =>
    permissions.emit.some((pattern) => matchesEventGlob(pattern, eventName));
  const canOn = (eventName: string): boolean =>
    permissions.on.some((pattern) => matchesEventGlob(pattern, eventName));

  const bus: IEventBus = {
    emit<T = unknown>(eventName: string, payload: T): void {
      if (disposed) {
        return;
      }
      if (!canEmit(eventName)) {
        source.recordForbidden(pluginId, eventName, 'emit');
        return;
      }
      source.emitFromPlugin(pluginId, eventName, payload);
    },
    emitEvent<T = unknown>(envelope: PluginEventEnvelope<T>): void {
      if (disposed) {
        return;
      }
      if (!canEmit(envelope.eventName)) {
        source.recordForbidden(pluginId, envelope.eventName, 'emit');
        return;
      }
      source.emitEventFromPlugin(pluginId, envelope);
    },
    on<T = unknown>(
      eventName: string,
      handler: (payload: T, meta: PluginEventMeta) => void
    ): void {
      if (disposed) {
        return;
      }
      if (!canOn(eventName)) {
        source.recordForbidden(pluginId, eventName, 'on');
        return;
      }

      const wrapped = handler as unknown as (payload: unknown, meta: PluginEventMeta) => void;
      registrations.push({ eventName, handler: wrapped });
      source.onAs(eventName, wrapped, pluginId);
    },
    off<T = unknown>(eventName: string, handler: (payload: T) => void): void {
      source.off(eventName, handler);

      const index = registrations.findIndex(
        (entry) => entry.eventName === eventName && entry.handler === (handler as unknown)
      );
      if (index >= 0) {
        registrations.splice(index, 1);
      }
    },
    request<TResult = unknown>(
      eventName: string,
      payload: unknown,
      options?: PluginRequestOptions
    ): Promise<TResult> {
      if (disposed) {
        return Promise.reject(new Error('Context disposed.'));
      }
      if (!canEmit(eventName)) {
        source.recordForbidden(pluginId, eventName, 'emit');
        return Promise.reject(new Error(`Event "${eventName}" emit not granted.`));
      }
      return source.requestFromPlugin<TResult>(pluginId, eventName, payload, options);
    }
  };

  return {
    bus,
    dispose(): void {
      disposed = true;
      for (const entry of registrations) {
        source.off(entry.eventName, entry.handler as unknown as (payload: unknown) => void);
      }
      registrations.length = 0;
      source.cancelRequestsForPlugin(pluginId, 'Context disposed.');
    }
  };
}

function createDeniedStorageProxy(pluginId: string): IStorageProxy {
  const deny = (): never => {
    throw new Error(
      `Plugin "${pluginId}" 沒有 storage 權限（授權已撤銷或未授予），storage 存取已封鎖。`
    );
  };

  return {
    async get<T>(_key: string): Promise<T | null> {
      return deny();
    },
    async save<T>(_key: string, _payload: T, _version: string): Promise<void> {
      deny();
    },
    async getRecord<T>(_key: string): Promise<{ payload: T; version: string; updatedAt: number } | null> {
      return deny();
    },
    async migrate<T>(): Promise<boolean> {
      return deny();
    }
  };
}

function createDeniedEventBus(): IEventBus {
  return {
    emit<T = unknown>(_eventName: string, _payload: T): void {
      // Dropped: no event permission.
    },
    emitEvent<T = unknown>(_envelope: PluginEventEnvelope<T>): void {
      // Dropped: no event permission.
    },
    on<T = unknown>(
      _eventName: string,
      _handler: (payload: T, meta: PluginEventMeta) => void
    ): void {
      // Dropped: no event permission.
    },
    off<T = unknown>(_eventName: string, _handler: (payload: T) => void): void {
      // Nothing registered.
    },
    request<TResult = unknown>(
      _eventName: string,
      _payload: unknown,
      _options?: PluginRequestOptions
    ): Promise<TResult> {
      return Promise.reject(new Error('Event bus is not granted for this plugin.'));
    }
  };
}

/**
 * Build the per-plugin context. Access is decided by the stored grant:
 * - no grant or revoked grant  -> storage and events are blocked
 * - active grant               -> storage only if granted; events pass through
 *                                (glob filtering lands in ticket 07)
 *
 * The returned context owns everything created for the plugin: `dispose()`
 * unsubscribes every event handler registered through it, detaches fallback
 * head styles, and makes the context inert. Extra cleanup hooks can be added
 * with `registerDisposable` (used by request/result and style resources).
 */
export function createAppContext(pluginId: string, grant?: PluginGrant | null): IAppContext {
  const active = isGrantActive(grant) ? grant : null;
  const storageAllowed = Boolean(active?.permissions?.storage);
  const eventsAllowed = Boolean(
    active && (active.permissions?.events?.emit?.length || active.permissions?.events?.on?.length)
  );

  const scopedBus: ScopedEventBus = eventsAllowed
    ? createScopedEventBus(sharedEventBus, pluginId, {
        emit: active?.permissions?.events?.emit ?? [],
        on: active?.permissions?.events?.on ?? []
      })
    : { bus: createDeniedEventBus(), dispose: () => undefined };
  const trackedStyles = createDefaultStyles();

  const extraDisposers = new Set<() => void>();
  let disposed = false;

  const visibility = {
    visible: true,
    listeners: new Set<(visible: boolean) => void>()
  };
  visibilityChannels.set(pluginId, visibility);

  const context: IAppContext = {
    storage: storageAllowed ? createStorageProxy(pluginId) : createDeniedStorageProxy(pluginId),
    eventBus: scopedBus.bus,
    styles: trackedStyles.styles,
    theme: 'system',
    initialConfig: {
      pluginId,
      host: 'ProjectOrbit-Beta',
      grant: active
        ? { grantedAt: active.grantedAt, legacy: active.legacy, permissions: active.permissions }
        : null
    },
    isVisible(): boolean {
      return visibility.visible;
    },
    onVisibilityChange(listener: (visible: boolean) => void): () => void {
      visibility.listeners.add(listener);
      return () => {
        visibility.listeners.delete(listener);
      };
    },
    requestAttention(): void {
      try {
        window.dispatchEvent(new CustomEvent('orbit:attention', { detail: { pluginId } }));
      } catch {
        // ignore: attention is best-effort
      }
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;

      for (const disposer of extraDisposers) {
        try {
          disposer();
        } catch (error) {
          console.error('[Context] disposable failed', error);
        }
      }
      extraDisposers.clear();
      visibility.listeners.clear();
      visibilityChannels.delete(pluginId);

      scopedBus.dispose();
      trackedStyles.dispose();
    }
  };

  disposables.set(context, extraDisposers);

  return context;
}

const disposables = new WeakMap<IAppContext, Set<() => void>>();

interface VisibilityChannel {
  visible: boolean;
  listeners: Set<(visible: boolean) => void>;
}

const visibilityChannels = new Map<string, VisibilityChannel>();

/**
 * Host-only: update a plugin's visibility and notify its subscribers. The
 * plugin id is enough because one pane per plugin is mounted at a time.
 */
export function setContextVisibility(context: IAppContext, visible: boolean): void {
  const pluginId = (context.initialConfig as { pluginId?: unknown })?.pluginId;
  if (typeof pluginId !== 'string') {
    return;
  }

  const channel = visibilityChannels.get(pluginId);
  if (!channel || channel.visible === visible) {
    return;
  }

  channel.visible = visible;
  for (const listener of channel.listeners) {
    try {
      listener(visible);
    } catch (error) {
      console.error('[Context] visibility listener failed', error);
    }
  }
}


/**
 * Register a cleanup hook tied to a context's lifetime. Internal helper for
 * host features that allocate resources on the plugin's behalf.
 */
export function registerDisposable(context: IAppContext, disposer: () => void): void {
  disposables.get(context)?.add(disposer);
}
