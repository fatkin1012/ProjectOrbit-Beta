import type { IAppContext, IPlugin, IPluginStyles } from '@toolbox/sdk';
import {
  getPluginCode,
  getPluginCodeVersions,
  savePluginCode
} from './storageManager';

const LOADER_LOG_PREFIX = '[PluginLoader:debug]';

function debugLog(message: string, data?: unknown): void {
  if (data === undefined) {
    console.info(`${LOADER_LOG_PREFIX} ${message}`);
    return;
  }

  console.info(`${LOADER_LOG_PREFIX} ${message}`, data);
}

type PluginLike = Partial<IPlugin> & Record<string, unknown>;

function isPluginCore(value: unknown): value is PluginLike {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as PluginLike;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.mount === 'function' &&
    typeof candidate.unmount === 'function'
  );
}

function isPlugin(value: unknown): value is IPlugin {
  if (!isPluginCore(value)) {
    return false;
  }

  const candidate = value as PluginLike;
  return typeof candidate.name === 'string' && typeof candidate.version === 'string';
}

function normalizePlugin(value: unknown, fallbackId: string): IPlugin | null {
  if (!isPluginCore(value)) {
    return null;
  }

  const candidate = value as PluginLike;

  return {
    id: candidate.id as string,
    name: typeof candidate.name === 'string' ? candidate.name : candidate.id ?? fallbackId,
    version: typeof candidate.version === 'string' ? candidate.version : '0.0.0',
    mount: candidate.mount as IPlugin['mount'],
    unmount: candidate.unmount as IPlugin['unmount']
  };
}

function getMissingContractFields(value: unknown): string[] {
  if (!value || typeof value !== 'object') {
    return ['id', 'name', 'version', 'mount', 'unmount'];
  }

  const candidate = value as PluginLike;
  const missing: string[] = [];

  if (typeof candidate.id !== 'string') {
    missing.push('id:string');
  }

  if (typeof candidate.name !== 'string') {
    missing.push('name:string');
  }

  if (typeof candidate.version !== 'string') {
    missing.push('version:string');
  }

  if (typeof candidate.mount !== 'function') {
    missing.push('mount:function');
  }

  if (typeof candidate.unmount !== 'function') {
    missing.push('unmount:function');
  }

  return missing;
}

function getObjectKeys(value: unknown): string {
  if (!value || typeof value !== 'object') {
    return '(not an object)';
  }

  const keys = Object.keys(value as Record<string, unknown>);
  return keys.length ? keys.join(', ') : '(no enumerable keys)';
}

function resolvePluginExport(moduleExports: Record<string, unknown>): unknown {
  const candidates: unknown[] = [
    moduleExports.default,
    moduleExports.plugin,
    moduleExports,
    (moduleExports.default as Record<string, unknown> | undefined)?.default,
    (moduleExports.default as Record<string, unknown> | undefined)?.plugin,
    (moduleExports.plugin as Record<string, unknown> | undefined)?.default,
    (moduleExports.plugin as Record<string, unknown> | undefined)?.plugin
  ];

  return candidates.find((candidate) => isPluginCore(candidate)) ?? candidates[0];
}

async function importFromCode(code: string): Promise<Record<string, unknown>> {
  const blob = new Blob([code], { type: 'text/javascript' });
  const objectUrl = URL.createObjectURL(blob);

  try {
    return (await import(/* @vite-ignore */ objectUrl)) as Record<string, unknown>;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function importFromUrl(url: string): Promise<Record<string, unknown>> {
  const resolved = new URL(url, window.location.href);
  // Force a fresh module evaluation so plugin updates with the same URL can remount immediately.
  resolved.searchParams.set('__orbit_host_ts', String(Date.now()));
  debugLog('importing plugin module from URL', { inputUrl: url, resolvedUrl: resolved.toString() });
  return (await import(/* @vite-ignore */ resolved.toString())) as Record<string, unknown>;
}

function toJsDelivrUrl(url: string): string | null {
  const rawMatch = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i);
  if (!rawMatch) {
    return null;
  }

  const [, owner, repo, ref, filePath] = rawMatch;
  return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${filePath}`;
}

function toRawGithubUrlFromJsDelivr(url: string): string | null {
  const jsDelivrMatch = url.match(/^https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^@/]+)@([^/]+)\/(.+)$/i);
  if (!jsDelivrMatch) {
    return null;
  }

  const [, owner, repo, ref, filePath] = jsDelivrMatch;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
}

function getImportUrlCandidates(url: string, includeCdnFallback = true): string[] {
  const candidates = includeCdnFallback
    ? [url, toRawGithubUrlFromJsDelivr(url), toJsDelivrUrl(url)]
    : [url, toRawGithubUrlFromJsDelivr(url)];

  const normalized = candidates.filter((value): value is string => Boolean(value));
  return Array.from(new Set(normalized));
}

function getPreferredImportCandidates(url: string): string[] {
  const candidates = getImportUrlCandidates(url, true);
  if (isRawGithubUrl(url)) {
    const jsDelivrCandidate = toJsDelivrUrl(url);
    if (jsDelivrCandidate) {
      return Array.from(new Set([jsDelivrCandidate, ...candidates.filter((candidate) => candidate !== jsDelivrCandidate)]));
    }
  }

  return candidates;
}

function getPreferredFetchCandidates(url: string): string[] {
  const rawMirror = toRawGithubUrlFromJsDelivr(url);
  if (rawMirror) {
    // Prefer raw GitHub when source is jsDelivr to avoid stale edge caches.
    return Array.from(new Set([rawMirror, url]));
  }

  return getImportUrlCandidates(url, true);
}

function summarizeSourceForDebug(source: string): string {
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) {
    hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
  }

  return `${source.length}:${hash.toString(16)}`;
}

function withCacheBust(url: string, key = '__orbit_fetch_ts'): string {
  const resolved = new URL(url, window.location.href);
  resolved.searchParams.set(key, String(Date.now()));
  return resolved.toString();
}

function isRawGithubUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === 'raw.githubusercontent.com';
  } catch {
    return false;
  }
}

function toCompanionCssCandidates(moduleUrl: string): string[] {
  const parsed = new URL(moduleUrl, window.location.href);
  const parts = parsed.pathname.split('/');
  const fileName = parts[parts.length - 1] ?? 'plugin.js';
  const baseName = fileName.replace(/\.[^.]+$/, '');

  const cssNames = [
    `${baseName}.css`,
    'plugin.css',
    'style.css',
    'styles.css',
    'orbit-task-board.css'
  ];

  const baseHref = parsed.toString().replace(/[^/]*([?#].*)?$/, '');
  return cssNames.map((name) => new URL(name, baseHref).toString());
}

function hasStylesheetLinkInRoot(root: ParentNode, url: string): boolean {
  const links = root.querySelectorAll('link[rel="stylesheet"]');
  return Array.from(links).some((link) => {
    const href = (link as HTMLLinkElement).href;
    return href === url || href.startsWith(`${url}?`);
  });
}

// --- Plugin sandboxing helpers -------------------------------------------------
// Map host mount elements to their shadow roots and owning plugin id so we
// can redirect plugin DOM and style insertions into an isolated shadow root
// to avoid leaking global CSS (many third-party plugins inject global
// `body`, `*` or heading styles).
const __orbitSandboxRegistry = new Map<HTMLElement, { shadow: ShadowRoot; pluginId: string }>();
let __orbitSandboxPatchCount = 0;
let __orbitOrigAppendChild: typeof Node.prototype.appendChild = Node.prototype.appendChild;
// Head observer for dynamically added <style> / <link rel="stylesheet"> nodes.
let __orbitHeadObserver: MutationObserver | null = null;
let __orbitHeadObserverRefCount = 0;
// Cache plugin stylesheet fragments and extracted variables so they can be
// reapplied when a plugin mount is recreated after unmount.
const __orbitPluginStyleCache = new Map<string, { cssFragments: string[]; vars: Record<string, string> }>();

function __orbitExtractCssVars(styleText: string): Record<string, string> {
  const varBlocksRegex = /(?:^|})\s*(?:body|:root)\s*\{([\s\S]*?)\}/gi;
  const declRegex = /(--[a-zA-Z0-9-_]+)\s*:\s*([^;]+)\s*;/g;
  let match: RegExpExecArray | null = null;
  const vars: Record<string, string> = {};

  while ((match = varBlocksRegex.exec(styleText)) !== null) {
    const block = match[1];
    let declMatch: RegExpExecArray | null = null;
    while ((declMatch = declRegex.exec(block)) !== null) {
      vars[declMatch[1]] = declMatch[2].trim();
    }
  }

  return vars;
}

function __orbitApplyVarsToWrappers(vars: Record<string, string>): void {
  if (!vars || Object.keys(vars).length === 0) return;
  const wrappers = document.querySelectorAll('.orbit-plugin-sandbox');
  wrappers.forEach((w) => {
    try {
      const el = w as HTMLElement;
      for (const [k, v] of Object.entries(vars)) {
        el.style.setProperty(k, v);
      }
    } catch {
      // ignore
    }
  });
}

async function __orbitProcessLinkHref(href: string, pluginId?: string): Promise<void> {
  try {
    const resp = await fetch(href, { cache: 'no-store' });
    if (!resp.ok) return;
    const text = await resp.text();
    const vars = __orbitExtractCssVars(text);
    __orbitApplyVarsToWrappers(vars);

    if (pluginId) {
      const cached = __orbitPluginStyleCache.get(pluginId) ?? { cssFragments: [], vars: {} };
      // store entire linked stylesheet as a fragment
      cached.cssFragments.push(text);
      for (const [k, v] of Object.entries(vars)) {
        cached.vars[k] = v;
      }
      __orbitPluginStyleCache.set(pluginId, cached);
    }
  } catch {
    // network/CORS may block — ignore
  }
}

function __orbitStartHeadObserver(): void {
  __orbitHeadObserverRefCount += 1;
  if (__orbitHeadObserver) return;

  __orbitHeadObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'childList') {
        m.addedNodes.forEach((n) => {
          if (!(n instanceof Element)) return;
          const el = n as Element;
          if (el.tagName === 'STYLE') {
            const text = (el as HTMLStyleElement).textContent ?? '';
            const vars = __orbitExtractCssVars(text);
            __orbitApplyVarsToWrappers(vars);
          } else if (el.tagName === 'LINK' && (el as HTMLLinkElement).rel === 'stylesheet') {
            const linkEl = el as HTMLLinkElement;
            const href = linkEl.href;
            const pluginId = (linkEl.dataset as DOMStringMap)?.orbitPluginStyle;
            if (href) void __orbitProcessLinkHref(href, pluginId);
          }
        });
      } else if (m.type === 'attributes' && m.target instanceof Element) {
        const t = m.target as Element;
        if (t.tagName === 'STYLE') {
          const text = (t as HTMLStyleElement).textContent ?? '';
          const vars = __orbitExtractCssVars(text);
          __orbitApplyVarsToWrappers(vars);
        } else if (t.tagName === 'LINK' && (t as HTMLLinkElement).rel === 'stylesheet') {
          const linkEl = t as HTMLLinkElement;
          const href = linkEl.href;
          const pluginId = (linkEl.dataset as DOMStringMap)?.orbitPluginStyle;
          if (href) void __orbitProcessLinkHref(href, pluginId);
        }
      }
    }
  });

  __orbitHeadObserver.observe(document.head, { childList: true, subtree: false, attributes: true, attributeFilter: ['href', 'rel'] });
}

function __orbitStopHeadObserver(): void {
  __orbitHeadObserverRefCount = Math.max(0, __orbitHeadObserverRefCount - 1);
  if (__orbitHeadObserverRefCount > 0) return;
  if (!__orbitHeadObserver) return;
  try {
    __orbitHeadObserver.disconnect();
  } catch {
    // ignore
  }
  __orbitHeadObserver = null;
}
let __orbitOrigInsertBefore: typeof Node.prototype.insertBefore = Node.prototype.insertBefore;
let __orbitOrigAppend: any = (Node.prototype as any).append;

function __orbitApplyAppendPatch(): void {
  if (__orbitSandboxPatchCount > 0) {
    __orbitSandboxPatchCount += 1;
    return;
  }

  __orbitOrigAppendChild = Node.prototype.appendChild;

  // Helper to handle <style> nodes appended to document.head
  function __orbitProcessHeadStyle<T extends Node>(node: HTMLStyleElement): T {
    const styleText = node.textContent ?? '';
    const hosts = Array.from(__orbitSandboxRegistry.keys());

    if (hosts.length === 0) {
      return node as unknown as T;
    }

    const lastHost = hosts[hosts.length - 1];
    const entry = __orbitSandboxRegistry.get(lastHost);
    if (!entry) return node as unknown as T;
    const wrapper = lastHost.querySelector('.orbit-plugin-sandbox') as HTMLElement | null;
    const shadow = entry.shadow;
    const pluginId = (wrapper?.dataset.orbitPluginId as string) ?? entry.pluginId;

    const varBlocksRegex = /(?:^|})\s*(?:body|:root)\s*\{([\s\S]*?)\}/gi;
    const declRegex = /(--[a-zA-Z0-9-_]+)\s*:\s*([^;]+)\s*;/g;
    let match: RegExpExecArray | null = null;
    const vars: Record<string, string> = {};

    while ((match = varBlocksRegex.exec(styleText)) !== null) {
      const block = match[1];
      let declMatch: RegExpExecArray | null = null;
      while ((declMatch = declRegex.exec(block)) !== null) {
        vars[declMatch[1]] = declMatch[2].trim();
      }
    }

    // Cache the original or remainder CSS for this plugin so we can reapply
    // it when the plugin is remounted.
    if (pluginId) {
      const cached = __orbitPluginStyleCache.get(pluginId) ?? { cssFragments: [], vars: {} };
      // merge vars
      for (const [k, v] of Object.entries(vars)) {
        cached.vars[k] = v;
      }
      __orbitPluginStyleCache.set(pluginId, cached);
    }

    if (Object.keys(vars).length > 0 && wrapper) {
      for (const [k, v] of Object.entries(vars)) {
        try {
          wrapper.style.setProperty(k, v);
        } catch {
          // ignore invalid values
        }
      }

      const remainder = styleText.replace(varBlocksRegex, '');
      if (remainder.trim().length > 0) {
        const remainderStyle = document.createElement('style');
        remainderStyle.textContent = remainder;
        shadow.appendChild(remainderStyle as unknown as Node);

        // cache remainder
        if (pluginId) {
          const cached = __orbitPluginStyleCache.get(pluginId) ?? { cssFragments: [], vars: {} };
          cached.cssFragments.push(remainder);
          __orbitPluginStyleCache.set(pluginId, cached);
        }

        try {
          const placeholder = document.createElement('style');
          if (node.id) placeholder.id = node.id;
          if (pluginId) placeholder.dataset.orbitPluginStyle = pluginId;
          placeholder.textContent = `/* plugin styles moved to shadow DOM; vars applied to wrapper */`;
          __orbitOrigAppendChild.call(document.head, placeholder as any);
          return placeholder as unknown as T;
        } catch {
          return __orbitOrigAppendChild.call(document.head, node as any) as T;
        }
      } else {
        try {
          const placeholder = document.createElement('style');
          if (node.id) placeholder.id = node.id;
          if (pluginId) placeholder.dataset.orbitPluginStyle = pluginId;
          placeholder.textContent = `/* plugin vars moved to wrapper; no remainder css */`;
          __orbitOrigAppendChild.call(document.head, placeholder as any);
          if (pluginId) {
            const cached = __orbitPluginStyleCache.get(pluginId) ?? { cssFragments: [], vars: {} };
            __orbitPluginStyleCache.set(pluginId, cached);
          }
          return placeholder as unknown as T;
        } catch {
          return __orbitOrigAppendChild.call(document.head, node as any) as T;
        }
      }
    }

    // No CSS vars found; append whole style into shadow as normal and cache it.
    if (pluginId) {
      const cached = __orbitPluginStyleCache.get(pluginId) ?? { cssFragments: [], vars: {} };
      cached.cssFragments.push(styleText);
      __orbitPluginStyleCache.set(pluginId, cached);
    }

    return shadow.appendChild(node) as unknown as T;
  }

  Node.prototype.appendChild = function <T extends Node>(this: Node, node: T): T {
    try {
      if (this instanceof HTMLElement) {
        const el = this as HTMLElement;
        const entry = __orbitSandboxRegistry.get(el);
        if (entry) {
          return entry.shadow.appendChild(node) as unknown as T;
        }
      }

      if (this === document.head && node instanceof HTMLStyleElement) {
        return __orbitProcessHeadStyle(node as HTMLStyleElement);
      }
    } catch {
      // Fall through to default behavior on any error
    }

    return __orbitOrigAppendChild.call(this, node as any) as T;
  };

  // Also patch insertBefore and append to catch alternate insertion paths
  __orbitOrigInsertBefore = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, referenceNode: Node | null): T {
    try {
      if (this instanceof HTMLElement) {
        const el = this as HTMLElement;
        const entry = __orbitSandboxRegistry.get(el);
        if (entry) {
          return entry.shadow.appendChild(node) as unknown as T;
        }
      }

      if (this === document.head && node instanceof HTMLStyleElement) {
        return __orbitProcessHeadStyle(node as HTMLStyleElement);
      }
    } catch {
      // fall through
    }

    return __orbitOrigInsertBefore.call(this, node as any, referenceNode) as T;
  };

  __orbitOrigAppend = (Node.prototype as any).append;
  (Node.prototype as any).append = function (...nodes: any[]): void {
    try {
      for (const nd of nodes) {
        if (nd instanceof HTMLStyleElement && this === document.head) {
          __orbitProcessHeadStyle(nd);
          continue;
        }

        if (this instanceof HTMLElement) {
          const entry = __orbitSandboxRegistry.get(this as HTMLElement);
          if (entry) {
            entry.shadow.appendChild(nd instanceof Node ? nd : document.createTextNode(String(nd)));
            continue;
          }
        }

        __orbitOrigAppend.call(this, nd);
      }
      return;
    } catch {
      // fallback
    }

    return __orbitOrigAppend.call(this, ...nodes);
  };

  __orbitSandboxPatchCount = 1;
  // Start observing head changes so dynamic stylesheet additions are processed
  __orbitStartHeadObserver();
}

function __orbitRemoveAppendPatch(): void {
  __orbitSandboxPatchCount = Math.max(0, __orbitSandboxPatchCount - 1);
  if (__orbitSandboxPatchCount === 0) {
    try {
      Node.prototype.appendChild = __orbitOrigAppendChild;
      // restore other patched functions
      try {
        Node.prototype.insertBefore = __orbitOrigInsertBefore;
      } catch {
        /* ignore */
      }

      try {
        (Node.prototype as any).append = __orbitOrigAppend;
      } catch {
        /* ignore */
      }
      // Stop head observer when no longer needed
      __orbitStopHeadObserver();
    } catch {
      // ignore
    }
  }
}

// ------------------------------------------------------------------------------

async function loadCompanionStylesheetIntoRoot(
  root: ParentNode,
  url: string,
  pluginId: string
): Promise<boolean> {
  if (hasStylesheetLinkInRoot(root, url)) {
    debugLog('stylesheet already loaded in target root, skipping', { pluginId, url });
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `${url}${url.includes('?') ? '&' : '?'}__orbit_style_ts=${Date.now()}`;
    link.dataset.orbitPluginStyle = pluginId;

    link.onload = () => {
      debugLog('companion stylesheet loaded', { pluginId, url });
      resolve(true);
    };

    link.onerror = () => {
      link.remove();
      debugLog('companion stylesheet failed', { pluginId, url });
      resolve(false);
    };

    root.appendChild(link);
  });
}

async function ensurePluginStylesInShadow(
  shadow: ShadowRoot,
  pluginId: string,
  moduleUrl: string
): Promise<void> {
  const candidates = toCompanionCssCandidates(moduleUrl);
  debugLog('probing companion stylesheet candidates', { pluginId, candidates });

  for (const candidate of candidates) {
    const ok = await loadCompanionStylesheetIntoRoot(shadow, candidate, pluginId);
    if (ok) {
      return;
    }
  }

  debugLog('no companion stylesheet could be loaded', { pluginId, moduleUrl });
}

function createShadowStylesApi(shadow: ShadowRoot, pluginId: string): IPluginStyles {
  return {
    attach(cssText: string): void {
      if (!cssText.trim()) {
        return;
      }

      const style = document.createElement('style');
      style.dataset.orbitPluginStyle = pluginId;
      style.textContent = cssText;
      shadow.appendChild(style);
    }
  };
}

function removeSandboxWrapper(host: HTMLElement, pluginId: string): void {
  try {
    const wrapper =
      (host.querySelector(
        `.orbit-plugin-sandbox[data-orbit-plugin-id="${pluginId}"]`
      ) as HTMLElement | null) ?? (host.querySelector('.orbit-plugin-sandbox') as HTMLElement | null);

    wrapper?.remove();
  } catch {
    // ignore DOM removal failures
  }
}

/**
 * Wrap a plugin so its DOM lives in an isolated shadow root.
 *
 * - `shadow` (default): mount() receives the inner root inside the shadow.
 *   No global prototype patch is installed, so styles only affect this plugin.
 * - `legacy`: pre-v0.4 behaviour. mount() receives the host element and the
 *   global Node.prototype patch redirects head styles into the shadow. Kept
 *   for one release so old plugins keep working.
 */
export function createSandboxedPlugin(
  plugin: IPlugin,
  companionStyleSourceUrl: string,
  styleMode: 'shadow' | 'legacy' = 'shadow'
): IPlugin {
  let mountedContainer: HTMLElement | null = null;

  return {
    ...plugin,
    mount(host: HTMLElement, context: IAppContext): void | Promise<void> {
      const wrapper = document.createElement('div');
      wrapper.className = 'orbit-plugin-sandbox';
      wrapper.dataset.orbitPluginId = plugin.id;

      const shadow = wrapper.attachShadow({ mode: 'open' });
      const root = document.createElement('div');
      root.className = 'orbit-plugin-root';
      shadow.appendChild(root);
      host.appendChild(wrapper);

      void ensurePluginStylesInShadow(shadow, plugin.id, companionStyleSourceUrl);

      const prevPointer = wrapper.style.pointerEvents;
      wrapper.style.pointerEvents = 'none';

      const restorePointer = () => {
        try {
          wrapper.style.pointerEvents = prevPointer || '';
        } catch {
          // ignore style set errors
        }
      };

      if (styleMode === 'legacy') {
        // Register the host -> shadow mapping and enable the global appendChild
        // patch so subsequent DOM/style appends are redirected into the shadow.
        __orbitSandboxRegistry.set(host, { shadow, pluginId: plugin.id });
        __orbitApplyAppendPatch();

        // Reapply cached styles/vars from a previous mount so legacy plugins
        // keep their look on remount.
        try {
          const cached = __orbitPluginStyleCache.get(plugin.id);
          if (cached) {
            for (const [key, value] of Object.entries(cached.vars)) {
              wrapper.style.setProperty(key, value);
            }

            for (const fragment of cached.cssFragments) {
              const style = document.createElement('style');
              style.textContent = fragment;
              shadow.appendChild(style);
            }
          }
        } catch {
          // ignore cache reapply errors
        }

        mountedContainer = host;

        try {
          const result = plugin.mount(host, context);
          restorePointer();
          return result;
        } catch (error) {
          __orbitSandboxRegistry.delete(host);
          __orbitRemoveAppendPatch();
          restorePointer();
          throw error;
        }
      }

      mountedContainer = root;
      const scopedContext: IAppContext = {
        ...context,
        styles: createShadowStylesApi(shadow, plugin.id)
      };

      try {
        const result = plugin.mount(root, scopedContext);
        restorePointer();
        return result;
      } catch (error) {
        restorePointer();
        removeSandboxWrapper(host, plugin.id);
        throw error;
      }
    },
    async unmount(host: HTMLElement): Promise<void> {
      const container = mountedContainer ?? host;
      mountedContainer = null;

      try {
        await Promise.resolve(plugin.unmount(container));
      } finally {
        removeSandboxWrapper(host, plugin.id);

        if (styleMode === 'legacy') {
          __orbitSandboxRegistry.delete(host);
          __orbitRemoveAppendPatch();
        }
      }
    }
  };
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return 'Unknown error';
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function buildPluginCacheKey(pluginId: string, normalizedUrl: string): string {
  return `${pluginId}::${normalizedUrl}`;
}

/** Public helper so the host can inspect/rollback a plugin's stored code. */
export function pluginCodeCacheKey(pluginId: string, url: string): string {
  return buildPluginCacheKey(pluginId, normalizePluginSourceUrl(url));
}

type BundleProfile = 'kanban-modern' | 'task-board-legacy' | 'unknown';

export function normalizePluginSourceUrl(inputUrl: string): string {
  const trimmed = inputUrl.trim();
  if (!trimmed) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    return trimmed;
  }

  const pathParts = parsed.pathname.split('/').filter(Boolean);

  // Convert GitHub file views to raw content URLs that can be fetched/imported directly.
  if (pathParts.length >= 5 && (pathParts[2] === 'blob' || pathParts[2] === 'raw')) {
    const owner = pathParts[0];
    const repo = pathParts[1];
    const ref = pathParts[3];
    const filePath = pathParts.slice(4).join('/');

    if (owner && repo && ref && filePath) {
      return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
    }
  }

  // Allow users to paste a repository URL and assume the default plugin artifact path.
  if (pathParts.length === 2) {
    const owner = pathParts[0];
    const repo = pathParts[1];

    if (owner && repo) {
      return `https://raw.githubusercontent.com/${owner}/${repo}/main/dist/plugin.js`;
    }
  }

  return trimmed;
}

function detectBundleProfile(jsCode: string): BundleProfile {
  if (/kanban-shell|board-sidebar|workspace-header/.test(jsCode)) {
    return 'kanban-modern';
  }

  if (/task-board__|task-column|TASK_COUNT_CHANGED/.test(jsCode)) {
    return 'task-board-legacy';
  }

  return 'unknown';
}

export async function installAndLoadPlugin(
  url: string,
  pluginId: string,
  signal?: AbortSignal,
  options?: {
    styleMode?: 'shadow' | 'legacy';
    /** Load the stored code copy instead of fetching (used after a rollback). */
    preferStoredCode?: boolean;
    /** Called when the freshly fetched code failed to load and we fell back. */
    onRollback?: (info: { previousFetchedAt: number }) => void;
  }
): Promise<IPlugin> {
  const normalizedUrl = normalizePluginSourceUrl(url);
  const cacheKey = buildPluginCacheKey(pluginId, normalizedUrl);

  if (!normalizedUrl.trim()) {
    throw new Error('Plugin URL cannot be empty.');
  }

  if (!pluginId.trim()) {
    throw new Error('pluginId cannot be empty.');
  }

  let jsCode = '';
  let moduleExports: Record<string, unknown> | null = null;
  let importedFromUrl: string | null = null;
  let fetchedFromUrl: string | null = null;
  let rawImportError: unknown = null;
  const styleMode = options?.styleMode ?? 'shadow';

  debugLog('installAndLoadPlugin start', { pluginId, url, normalizedUrl });

  if (options?.preferStoredCode) {
    const storedCode = await getPluginCode(cacheKey);
    if (storedCode) {
      try {
        const storedExports = await importFromCode(storedCode);
        const storedPlugin = normalizePlugin(resolvePluginExport(storedExports), pluginId);
        if (storedPlugin) {
          return createSandboxedPlugin(storedPlugin, normalizedUrl, styleMode);
        }
        debugLog('stored plugin code does not match the contract, falling back to fetch', {
          pluginId,
          cacheKey
        });
      } catch (error) {
        debugLog('stored plugin code failed to load, falling back to fetch', {
          pluginId,
          cacheKey,
          error: toErrorMessage(error)
        });
      }
    } else {
      debugLog('no stored plugin code, falling back to fetch', { pluginId, cacheKey });
    }
  }

  try {
    const fetchCandidates = getPreferredFetchCandidates(normalizedUrl);
    let response: Response | null = null;
    let lastFetchError: unknown = null;

    debugLog('trying fetch candidates', { pluginId, fetchCandidates });

    for (const candidate of fetchCandidates) {
      const fetchUrl = withCacheBust(candidate);

      try {
        const candidateResponse = await fetch(fetchUrl, {
          signal,
          cache: 'no-store'
        });

        debugLog('fetch candidate completed', {
          pluginId,
          fetchUrl,
          ok: candidateResponse.ok,
          status: candidateResponse.status,
          statusText: candidateResponse.statusText,
          contentType: candidateResponse.headers.get('content-type'),
          contentLength: candidateResponse.headers.get('content-length'),
          etag: candidateResponse.headers.get('etag'),
          lastModified: candidateResponse.headers.get('last-modified')
        });

        if (!candidateResponse.ok) {
          lastFetchError = new Error(
            `Failed to fetch plugin from ${candidate}: ${candidateResponse.status} ${candidateResponse.statusText}`
          );
          continue;
        }

        response = candidateResponse;
        fetchedFromUrl = candidate;
        break;
      } catch (candidateError) {
        if (signal?.aborted || isAbortError(candidateError)) {
          throw new DOMException('Plugin fetch aborted.', 'AbortError');
        }

        lastFetchError = candidateError;
        debugLog('fetch candidate failed', {
          pluginId,
          candidate,
          error: toErrorMessage(candidateError)
        });
      }
    }

    if (!response) {
      throw new Error(
        `Failed to fetch plugin from all candidates. Last error: ${toErrorMessage(lastFetchError)}`
      );
    }

    jsCode = await response.text();
    const bundleProfile = detectBundleProfile(jsCode);
    debugLog('plugin source downloaded', {
      fetchedFromUrl,
      chars: jsCode.length,
      sourceSignature: summarizeSourceForDebug(jsCode),
      preview: jsCode.slice(0, 180),
      bundleProfile
    });

    if (bundleProfile === 'task-board-legacy') {
      console.warn(
        '[PluginLoader] Loaded plugin bundle looks like legacy task-board UI. ' +
          'If you expect the full kanban UI, the remote dist/plugin.js is likely outdated and should be rebuilt/published.'
      );
    }

    const containsInvalidLegacySelector = /#plugin-1\.0\.0/.test(jsCode);
    const containsDavinciSelector = /#plugin-davinci/.test(jsCode);
    const importCandidates = getPreferredImportCandidates(normalizedUrl);

    debugLog('import strategy decision', {
      pluginId,
      containsInvalidLegacySelector,
      containsDavinciSelector,
      importCandidates
    });

    let blobImportError: unknown = null;
    let urlImportError: unknown = null;
    let cdnImportError: unknown = null;

    // Import the freshly downloaded source first. Importing from a CDN URL can
    // silently serve a stale cached copy (e.g. jsDelivr's @main cache), which
    // makes an update look like it was never applied.
    try {
      moduleExports = await importFromCode(jsCode);
      debugLog('blob import succeeded', {
        pluginId,
        exportKeys: Object.keys(moduleExports)
      });
    } catch (error) {
      blobImportError = error;
      debugLog('blob import failed, falling back to URL import', {
        pluginId,
        error: toErrorMessage(error)
      });
    }

    if (!moduleExports) {
      debugLog('trying URL import candidates', { pluginId, importCandidates });

      for (const candidate of importCandidates) {
        try {
          moduleExports = await importFromUrl(candidate);
          importedFromUrl = candidate;
          debugLog('URL import succeeded', {
            pluginId,
            importedFromUrl,
            exportKeys: Object.keys(moduleExports)
          });
          break;
        } catch (error) {
          urlImportError = error;
          rawImportError = error;
          debugLog('URL import candidate failed', {
            pluginId,
            candidate,
            error: toErrorMessage(error)
          });
        }
      }
    }

    if (!moduleExports) {
      const cdnCandidates = getImportUrlCandidates(normalizedUrl, true).filter(
        (candidate) => candidate !== normalizedUrl && !importCandidates.includes(candidate)
      );

      for (const candidate of cdnCandidates) {
        try {
          moduleExports = await importFromUrl(candidate);
          importedFromUrl = candidate;
          debugLog('CDN URL import succeeded', {
            pluginId,
            importedFromUrl,
            exportKeys: Object.keys(moduleExports)
          });
          break;
        } catch (error) {
          cdnImportError = error;
          debugLog('CDN URL import failed', {
            pluginId,
            candidate,
            error: toErrorMessage(error)
          });
        }
      }
    }

    if (!moduleExports) {
      const importFailure = new Error(
        `Plugin import failed across blob, URL, and CDN fallbacks. ` +
          `blob error: ${toErrorMessage(blobImportError)}; ` +
          `URL error: ${toErrorMessage(urlImportError ?? rawImportError)}; ` +
          `CDN error: ${toErrorMessage(cdnImportError)}`
      );

      const versions = await getPluginCodeVersions(cacheKey);
      const fallbackCandidates = [versions.previous, versions.current].filter(
        (version): version is NonNullable<typeof version> => Boolean(version)
      );

      for (const candidate of fallbackCandidates) {
        try {
          moduleExports = await importFromCode(candidate.code);
          debugLog('rolled back to stored plugin code', {
            pluginId,
            fetchedAt: candidate.fetchedAt
          });
          options?.onRollback?.({ previousFetchedAt: candidate.fetchedAt });
          break;
        } catch (previousError) {
          debugLog('stored plugin code candidate failed to load', {
            pluginId,
            error: toErrorMessage(previousError)
          });
        }
      }

      if (!moduleExports) {
        throw importFailure;
      }
    } else {
      await savePluginCode(cacheKey, jsCode);
      debugLog('plugin source cached to storage', { pluginId, cacheKey, chars: jsCode.length });
    }

  } catch (fetchError) {
    if (isAbortError(fetchError)) {
      throw fetchError;
    }

    debugLog('fetch failed, trying cached plugin code', {
      pluginId,
      reason: toErrorMessage(fetchError)
    });

    // Some environments can fail `fetch` (CORS/proxy/offline policy) while URL import still works.
    // Try direct URL/CDN import before using local cache.
    const directImportCandidates = getPreferredImportCandidates(normalizedUrl);
    let directImportError: unknown = null;

    for (const candidate of directImportCandidates) {
      try {
        moduleExports = await importFromUrl(candidate);
        importedFromUrl = candidate;
        debugLog('direct URL import succeeded after fetch failure', {
          pluginId,
          importedFromUrl,
          exportKeys: Object.keys(moduleExports)
        });
        break;
      } catch (candidateError) {
        directImportError = candidateError;
        debugLog('direct URL import candidate failed after fetch failure', {
          pluginId,
          candidate,
          error: toErrorMessage(candidateError)
        });
      }
    }

    if (moduleExports) {
      return normalizePlugin(resolvePluginExport(moduleExports), pluginId) ?? (() => {
        throw new Error('Plugin module failed contract validation after direct URL import fallback.');
      })();
    }

    const cachedCode = await getPluginCode(cacheKey);
    if (!cachedCode) {
      throw new Error(
        `Unable to fetch plugin and no URL-scoped cache exists: ${toErrorMessage(fetchError)}. ` +
          `Direct URL import also failed: ${toErrorMessage(directImportError)}`
      );
    }

    jsCode = cachedCode;
    debugLog('loaded cached plugin source', { pluginId, cacheKey, chars: jsCode.length });
    moduleExports = await importFromCode(jsCode);
    debugLog('cached blob import succeeded', { exportKeys: Object.keys(moduleExports) });
  }

  if (!moduleExports) {
    throw new Error('Plugin module failed to load.');
  }

  const companionStyleSourceUrl = importedFromUrl ?? fetchedFromUrl ?? normalizedUrl;

  const pluginCandidate = resolvePluginExport(moduleExports);
  const plugin = normalizePlugin(pluginCandidate, pluginId);
  debugLog('resolved plugin export candidate', {
    moduleKeys: Object.keys(moduleExports),
    resolvedKeys: getObjectKeys(pluginCandidate)
  });

  if (!plugin) {
    const missingFields = getMissingContractFields(pluginCandidate).join(', ');
    const moduleKeys = getObjectKeys(moduleExports);
    const resolvedKeys = getObjectKeys(pluginCandidate);

    throw new Error(
      `Loaded module does not match IPlugin contract. Missing/invalid: ${missingFields}. ` +
        `module keys: [${moduleKeys}]. resolved export keys: [${resolvedKeys}]`
    );
  }

  if (!isPlugin(plugin)) {
    console.warn(
      `[PluginLoader] Plugin "${pluginId}" is missing optional metadata (name/version). ` +
        'Using fallback defaults.'
    );
  }

  debugLog('plugin contract validated', {
    pluginId: plugin.id,
    name: plugin.name,
    version: plugin.version
  });
  return createSandboxedPlugin(plugin, companionStyleSourceUrl, styleMode);
}
