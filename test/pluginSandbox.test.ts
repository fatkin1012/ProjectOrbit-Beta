import { afterEach, describe, expect, it } from 'vitest';
import type { IAppContext, IPlugin } from '@toolbox/sdk';
import { createSandboxedPlugin } from '../src/core/pluginLoader';

const COMPANION_URL = 'https://cdn.example.com/fixture/plugin.js';

function createContext(): IAppContext {
  return {
    storage: {
      async get() {
        return null;
      },
      async save() {
        // no-op
      },
      async getRecord() {
        return null;
      },
      async migrate() {
        return false;
      }
    },
    eventBus: {
      emit() {},
      emitEvent() {},
      on() {},
      off() {},
      request() {
        return Promise.reject(new Error('not used in sandbox tests'));
      }
    },
    styles: {
      attach(cssText: string) {
        const style = document.createElement('style');
        style.dataset.orbitTestDefaultStyle = '1';
        style.textContent = cssText;
        document.head.appendChild(style);
      }
    },
    theme: 'system',
    initialConfig: {}
  };
}

interface FixtureState {
  mountContainer?: HTMLElement;
  unmountContainer?: HTMLElement;
}

function createStyleAttachPlugin(): { plugin: IPlugin; state: FixtureState } {
  const state: FixtureState = {};

  return {
    state,
    plugin: {
      id: 'com.example.fixture',
      name: 'Fixture',
      version: '1.0.0',
      mount(container, context) {
        state.mountContainer = container;
        const label = document.createElement('p');
        label.className = 'fixture-label';
        label.textContent = 'fixture';
        container.appendChild(label);
        context.styles.attach('.fixture-label { color: rgb(255, 0, 0); }');
      },
      unmount(container) {
        state.unmountContainer = container;
      }
    }
  };
}

function createHeadAppendPlugin(): { plugin: IPlugin; state: FixtureState } {
  const state: FixtureState = {};

  return {
    state,
    plugin: {
      id: 'com.example.legacy-fixture',
      name: 'Legacy Fixture',
      version: '1.0.0',
      mount(container) {
        state.mountContainer = container;
        const style = document.createElement('style');
        style.textContent = '.legacy-leak { color: rgb(0, 0, 255); }';
        document.head.appendChild(style);
      },
      unmount(container) {
        state.unmountContainer = container;
      }
    }
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  document.head
    .querySelectorAll('style')
    .forEach((node) => node.remove());
});

function headStylesContaining(text: string): HTMLStyleElement[] {
  return Array.from(document.head.querySelectorAll('style')).filter((style) =>
    (style.textContent ?? '').includes(text)
  );
}

describe('createSandboxedPlugin (shadow mode)', () => {
  it('mounts into the shadow root and scopes styles there', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const originalAppendChild = Node.prototype.appendChild;
    const { plugin, state } = createStyleAttachPlugin();
    const sandboxed = createSandboxedPlugin(plugin, COMPANION_URL, 'shadow');

    await sandboxed.mount(host, createContext());

    const wrapper = host.querySelector('.orbit-plugin-sandbox') as HTMLElement | null;
    expect(wrapper).not.toBeNull();
    const shadow = wrapper?.shadowRoot;
    expect(shadow).not.toBeNull();

    const container = state.mountContainer as HTMLElement;
    expect(container.className).toBe('orbit-plugin-root');
    expect(shadow?.contains(container)).toBe(true);
    expect(container.querySelector('.fixture-label')?.textContent).toBe('fixture');

    const scopedStyle = shadow?.querySelector('style[data-orbit-plugin-style]');
    expect(scopedStyle?.textContent).toContain('.fixture-label');
    expect(headStylesContaining('.fixture-label')).toHaveLength(0);

    // Shadow mode must not patch global prototypes.
    expect(Node.prototype.appendChild).toBe(originalAppendChild);

    await sandboxed.unmount(host);
    expect(state.unmountContainer).toBe(container);
    expect(host.childElementCount).toBe(0);
  });

  it('removes the shadow root and styles on unmount', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const { plugin } = createStyleAttachPlugin();
    const sandboxed = createSandboxedPlugin(plugin, COMPANION_URL, 'shadow');
    await sandboxed.mount(host, createContext());

    const wrapper = host.querySelector('.orbit-plugin-sandbox') as HTMLElement;
    expect(wrapper.shadowRoot?.querySelector('style')).not.toBeNull();

    await sandboxed.unmount(host);

    expect(host.querySelector('.orbit-plugin-sandbox')).toBeNull();
    expect(host.childElementCount).toBe(0);
  });
});

describe('createSandboxedPlugin (legacy mode)', () => {
  it('redirects document.head styles into the shadow and restores the patch', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const originalAppendChild = Node.prototype.appendChild;
    const { plugin, state } = createHeadAppendPlugin();
    const sandboxed = createSandboxedPlugin(plugin, COMPANION_URL, 'legacy');

    try {
      await sandboxed.mount(host, createContext());

      // Legacy plugins still receive the host element.
      expect(state.mountContainer).toBe(host);

      const wrapper = host.querySelector('.orbit-plugin-sandbox') as HTMLElement;
      const shadow = wrapper.shadowRoot;
      const shadowStyleText = Array.from(shadow?.querySelectorAll('style') ?? [])
        .map((style) => style.textContent ?? '')
        .join('\n');
      expect(shadowStyleText).toContain('.legacy-leak');
      expect(headStylesContaining('.legacy-leak')).toHaveLength(0);

      await sandboxed.unmount(host);
    } finally {
      await sandboxed.unmount(host).catch(() => undefined);
    }

    expect(Node.prototype.appendChild).toBe(originalAppendChild);
    expect(host.childElementCount).toBe(0);
  });
});
