export interface IDataEnvelope<T> {
  pluginId: string;
  version: string;
  timestamp: number;
  type: 'PERSIST';
  payload: T;
}

export interface IStorageProxy {
  get<T>(key: string): Promise<T | null>;
  save<T>(key: string, payload: T, version: string): Promise<void>;
}

export interface IEventBus {
  emit<T = unknown>(eventName: string, payload: T): void;
  on<T = unknown>(eventName: string, handler: (payload: T) => void): void;
  off<T = unknown>(eventName: string, handler: (payload: T) => void): void;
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
