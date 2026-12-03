import type { IAppContext, IEventBus, IStorageProxy } from '@toolbox/sdk';
import { isGrantActive, type PluginGrant } from './grants';
import { sharedEventBus } from './eventBus';
import { createStorageProxy } from './storageManager';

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
    }
  };
}

function createDeniedEventBus(): IEventBus {
  return {
    emit<T = unknown>(_eventName: string, _payload: T): void {
      // Dropped: no event permission.
    },
    on<T = unknown>(_eventName: string, _handler: (payload: T) => void): void {
      // Dropped: no event permission.
    },
    off<T = unknown>(_eventName: string, _handler: (payload: T) => void): void {
      // Nothing registered.
    }
  };
}

/**
 * Build the per-plugin context. Access is decided by the stored grant:
 * - no grant or revoked grant  -> storage and events are blocked
 * - active grant               -> storage only if granted; events pass through
 *                                (glob filtering lands in ticket 07)
 */
export function createAppContext(pluginId: string, grant?: PluginGrant | null): IAppContext {
  const active = isGrantActive(grant) ? grant : null;
  const storageAllowed = Boolean(active?.permissions?.storage);
  const eventsAllowed = Boolean(
    active && (active.permissions?.events?.emit?.length || active.permissions?.events?.on?.length)
  );

  return {
    storage: storageAllowed ? createStorageProxy(pluginId) : createDeniedStorageProxy(pluginId),
    eventBus: eventsAllowed ? sharedEventBus : createDeniedEventBus(),
    theme: 'system',
    initialConfig: {
      pluginId,
      host: 'ProjectOrbit-Beta',
      grant: active
        ? { grantedAt: active.grantedAt, legacy: active.legacy, permissions: active.permissions }
        : null
    }
  };
}
