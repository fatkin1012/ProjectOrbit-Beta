import { useEffect, useRef, useState } from 'react';
import type { IAppContext, IPlugin } from '@toolbox/sdk';
import { createAppContext, setContextVisibility } from '../core/contextFactory';
import { getGrant } from '../core/grants';
import { installAndLoadPlugin } from '../core/pluginLoader';
import { ensureStorageReady } from '../core/storageManager';

interface PluginContainerProps {
  pluginId: string;
  sourceUrl: string;
  styleMode?: 'shadow' | 'legacy';
  preferStoredCode?: boolean;
  visible?: boolean;
  mode?: 'embedded' | 'fullpage';
  onReady?: (plugin: IPlugin) => void;
}

const MOUNT_WARN_TIMEOUT_MS = 6000;
const CONTAINER_LOG_PREFIX = '[PluginContainer:debug]';

function removePluginStylesheets(pluginId: string): number {
  const links = document.querySelectorAll('link[rel="stylesheet"][data-orbit-plugin-style]');
  let removed = 0;

  links.forEach((link) => {
    const element = link as HTMLLinkElement;
    if (element.dataset.orbitPluginStyle === pluginId) {
      element.remove();
      removed += 1;
    }
  });

  return removed;
}

function getStylesheetCount(): number {
  try {
    return document.styleSheets.length;
  } catch {
    return -1;
  }
}

async function waitForMountReady(node: HTMLElement, timeoutMs = 1200): Promise<void> {
  const start = performance.now();

  await new Promise<void>((resolve) => {
    const check = () => {
      if (node.clientWidth > 0 && node.clientHeight > 0) {
        resolve();
        return;
      }

      if (performance.now() - start >= timeoutMs) {
        resolve();
        return;
      }

      window.requestAnimationFrame(check);
    };

    check();
  });
}

export function PluginContainer({
  pluginId,
  sourceUrl,
  styleMode = 'shadow',
  preferStoredCode = false,
  visible = true,
  mode = 'embedded',
  onReady
}: PluginContainerProps) {
  const mountRootRef = useRef<HTMLDivElement | null>(null);
  const activePluginRef = useRef<IPlugin | null>(null);
  const activeContextRef = useRef<IAppContext | null>(null);
  const onReadyRef = useRef(onReady);

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState('');
  const [notice, setNotice] = useState('');
  const visibleRef = useRef(visible);

  useEffect(() => {
    visibleRef.current = visible;
    const context = activeContextRef.current;
    if (context) {
      setContextVisibility(context, visible);
    }
  }, [visible]);

  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;

    setStatus('loading');
    setErrorMessage('');
    setNotice('');

    const removedStylesBeforeMount = removePluginStylesheets(pluginId);

    console.info(`${CONTAINER_LOG_PREFIX} load cycle start`, {
      pluginId,
      sourceUrl,
      mode,
      stylesheetCount: getStylesheetCount(),
      removedStylesBeforeMount
    });

    void (async () => {
      try {
        const plugin = await installAndLoadPlugin(sourceUrl, pluginId, controller.signal, {
          styleMode,
          preferStoredCode,
          onRollback: ({ previousFetchedAt }) => {
            const when = new Date(previousFetchedAt).toLocaleString('zh-HK');
            setNotice(`新版本載入失敗，已自動回滾到上一版（${when}）。`);
          }
        });
        const mountPoint = mountRootRef.current;

        console.info(`${CONTAINER_LOG_PREFIX} plugin loaded`, {
          requestedPluginId: pluginId,
          resolvedPluginId: plugin.id,
          pluginName: plugin.name,
          pluginVersion: plugin.version
        });

        if (!mountPoint) {
          throw new Error('Plugin mount point does not exist.');
        }

        await waitForMountReady(mountPoint);

        // Ensure storage is ready before mounting plugin
        const storageReady = await ensureStorageReady();
        if (!storageReady) {
          console.warn(`${CONTAINER_LOG_PREFIX} storage initialization failed, continuing with degraded storage support`);
        }

        const beforeMountStylesheetCount = getStylesheetCount();
        console.info(`${CONTAINER_LOG_PREFIX} mount start`, {
          pluginId,
          beforeMountStylesheetCount,
          mountWidth: mountPoint.clientWidth,
          mountHeight: mountPoint.clientHeight,
          storageReady
        });

        const grant = await getGrant(pluginId);
        console.info(`${CONTAINER_LOG_PREFIX} grant lookup`, {
          pluginId,
          hasGrant: Boolean(grant),
          revoked: Boolean(grant?.revokedAt),
          storage: grant?.permissions?.storage ?? false
        });

        const context = createAppContext(pluginId, grant);
        activeContextRef.current = context;
        setContextVisibility(context, visibleRef.current);
        const mountResult = plugin.mount(mountPoint, context);

        activePluginRef.current = plugin;

        window.setTimeout(() => {
          if (disposed) {
            return;
          }

          console.info(`${CONTAINER_LOG_PREFIX} post-mount snapshot`, {
            pluginId,
            afterMountStylesheetCount: getStylesheetCount(),
            childElementCount: mountPoint.childElementCount,
            firstChildTagName: mountPoint.firstElementChild?.tagName ?? null
          });
        }, 0);

        if (!disposed) {
          setStatus('ready');
          onReadyRef.current?.(plugin);
        }

        // Some plugins return a long-running Promise from mount (or never resolve).
        // Do not block UI readiness on that Promise.
        if (mountResult && typeof (mountResult as Promise<unknown>).then === 'function') {
          const warnTimer = window.setTimeout(() => {
            console.warn(
              `[PluginContainer] mount Promise for "${pluginId}" is still pending after ${MOUNT_WARN_TIMEOUT_MS}ms.`
            );
          }, MOUNT_WARN_TIMEOUT_MS);

          void Promise.resolve(mountResult)
            .catch((error) => {
              if (disposed) {
                return;
              }

              console.error(`${CONTAINER_LOG_PREFIX} mount promise rejected`, {
                pluginId,
                error
              });
              const message = error instanceof Error ? error.message : 'Plugin mount failed.';
              setErrorMessage(message);
              setStatus('error');
            })
            .finally(() => {
              window.clearTimeout(warnTimer);
            });
        }
      } catch (error) {
        if (disposed || (error instanceof DOMException && error.name === 'AbortError')) {
          return;
        }

        console.error(`${CONTAINER_LOG_PREFIX} load cycle failed`, {
          pluginId,
          sourceUrl,
          error
        });
        const message = error instanceof Error ? error.message : 'Unknown plugin load error.';
        setErrorMessage(message);
        setStatus('error');
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
      const plugin = activePluginRef.current;
      const context = activeContextRef.current;
      const mountPoint = mountRootRef.current;

      activePluginRef.current = null;
      activeContextRef.current = null;

      if (plugin && mountPoint) {
        console.info(`${CONTAINER_LOG_PREFIX} unmount start`, {
          pluginId,
          childElementCount: mountPoint.childElementCount,
          stylesheetCount: getStylesheetCount()
        });

        void Promise.resolve(plugin.unmount(mountPoint)).catch((error) => {
          console.error(`[PluginContainer] unmount failed for ${pluginId}`, error);
        });
      }

      try {
        context?.dispose();
      } catch (error) {
        console.error(`[PluginContainer] context dispose failed for ${pluginId}`, error);
      }

      const removedStylesOnUnmount = removePluginStylesheets(pluginId);
      if (removedStylesOnUnmount > 0) {
        console.info(`${CONTAINER_LOG_PREFIX} removed plugin styles on unmount`, {
          pluginId,
          removedStylesOnUnmount
        });
      }
    };
  }, [pluginId, sourceUrl, styleMode, preferStoredCode]);

  return (
    <section className={`plugin-shell ${mode === 'fullpage' ? 'plugin-shell-fullpage' : ''}`} aria-live="polite">
      {status === 'loading' && (
        <div className="plugin-feedback loading-state" role="status">
          <div className="loader" />
          <p>Installing and mounting plugin...</p>
        </div>
      )}

      {status === 'error' && (
        <div className="plugin-feedback error-state" role="alert">
          <h3>Plugin failed to load</h3>
          <p>{errorMessage}</p>
        </div>
      )}

      {notice && (
        <p className="plugin-rollback-notice" role="status">
          {notice}
        </p>
      )}

      <div
        ref={mountRootRef}
        className={`plugin-root ${mode === 'fullpage' ? 'plugin-root-fullpage' : ''} ${status === 'error' ? 'is-hidden' : 'is-ready'}`}
      />
    </section>
  );
}
