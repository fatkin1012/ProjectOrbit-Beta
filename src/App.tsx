import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { IPlugin } from '@toolbox/sdk';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PluginContainer } from './components/PluginContainer';
import {
  fetchManifest,
  satisfiesMinHost,
  type PluginManifest
} from './core/manifest';
import {
  checkPluginIdConflict,
  deleteGrant,
  ensureGrantForInstalled,
  isGrantActive,
  listGrants,
  resolveManifestPermissions,
  revokeGrant,
  saveGrant,
  type PluginGrant
} from './core/grants';
import {
  MAX_MOUNTED_TABS,
  addTab,
  normalizeOpenTabs,
  pruneTabs,
  removeTab
} from './core/tabManager';
import {
  clampSplitRatio,
  normalizeSplitPrefs,
  pickSecondaryPlugin,
  type SplitPrefs
} from './core/splitView';
import {
  installAndLoadPlugin,
  normalizePluginSourceUrl,
  pluginCodeCacheKey
} from './core/pluginLoader';
import { HOST_VERSION } from './core/version';
import {
  clearPluginCodeCache,
  clearStorageAuditRecords,
  exportIndexedDbBackup,
  getPluginCodeVersions,
  getStorageAuditRecords,
  importIndexedDbBackup,
  rollbackPluginCode,
  runStorageProbe,
  summarizeIndexedDbBackup,
  type BackupSummary,
  type PluginCodeVersions,
  type StorageAuditRecord
} from './core/storageManager';

interface InstalledPlugin {
  id: string;
  name: string;
  runtimeName: string;
  customName: boolean;
  version: string;
  url: string;
  styleMode: 'shadow' | 'legacy';
  lastOpenedAt: number;
  revision: number;
}

const DEFAULT_PLUGIN_URL =
  'https://github.com/fatkin1012/Orbit-Shudoku';

type StaticHubPane = 'workspace' | 'installed' | 'operations';
type PluginHubPane = `plugin:${string}`;
type HubPane = StaticHubPane | PluginHubPane;
type UrlConversionMode = 'none' | 'raw' | 'jsdelivr';

const INSTALLED_PLUGINS_STORAGE_KEY = 'orbit-hub.installed-plugins';
const URL_CONVERSION_MODE_STORAGE_KEY = 'orbit-hub.url-conversion-mode';
const OPEN_TABS_STORAGE_KEY = 'orbit-hub.open-tabs';
const SPLIT_VIEW_STORAGE_KEY = 'orbit-hub.split-view';

const URL_CONVERSION_OPTIONS: Array<{ value: UrlConversionMode; label: string }> = [
  { value: 'none', label: 'Keep input URL as-is' },
  { value: 'raw', label: 'Convert to raw.githubusercontent' },
  { value: 'jsdelivr', label: 'Convert to jsDelivr (cdn.jsdelivr.net)' }
];

function pluginPaneId(id: string): PluginHubPane {
  return `plugin:${id}`;
}

function toPluginIdFromPane(pane: HubPane): string | null {
  if (!pane.startsWith('plugin:')) {
    return null;
  }

  return pane.slice('plugin:'.length);
}

function normalizeInstalledPlugins(raw: string | null): InstalledPlugin[] {
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter(
        (item): item is InstalledPlugin =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as InstalledPlugin).id === 'string' &&
          typeof (item as InstalledPlugin).name === 'string' &&
          typeof (item as InstalledPlugin).version === 'string' &&
          typeof (item as InstalledPlugin).url === 'string' &&
          typeof (item as InstalledPlugin).lastOpenedAt === 'number'
      )
      .map((item) => ({
        ...item,
        runtimeName:
          typeof (item as Partial<InstalledPlugin>).runtimeName === 'string' &&
          (item as InstalledPlugin).runtimeName.trim()
            ? (item as InstalledPlugin).runtimeName
            : (item as InstalledPlugin).name,
        customName:
          typeof (item as Partial<InstalledPlugin>).customName === 'boolean'
            ? (item as InstalledPlugin).customName
            : false,
        styleMode:
          (item as Partial<InstalledPlugin>).styleMode === 'shadow' ||
          (item as Partial<InstalledPlugin>).styleMode === 'legacy'
            ? ((item as InstalledPlugin).styleMode as 'shadow' | 'legacy')
            : 'legacy',
        revision:
          typeof (item as Partial<InstalledPlugin>).revision === 'number'
            ? (item as InstalledPlugin).revision
            : (item as InstalledPlugin).lastOpenedAt
      }))
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  } catch {
    return [];
  }
}

function loadInstalledPluginsFromLocalStorage(): InstalledPlugin[] {
  return normalizeInstalledPlugins(localStorage.getItem(INSTALLED_PLUGINS_STORAGE_KEY));
}

function loadUrlConversionModeFromLocalStorage(): UrlConversionMode {
  const raw = localStorage.getItem(URL_CONVERSION_MODE_STORAGE_KEY);
  if (raw === 'none' || raw === 'raw' || raw === 'jsdelivr') {
    return raw;
  }

  return 'none';
}

async function loadInstalledPluginsFromDesktopBridge(): Promise<InstalledPlugin[] | null> {
  const desktopBridge = window.__ORBIT_DESKTOP__;
  if (!desktopBridge) {
    return null;
  }

  try {
    const raw = await desktopBridge.installedPlugins.get();
    return normalizeInstalledPlugins(raw);
  } catch (error) {
    console.warn('[Orbit Hub] Failed to read installed plugins from desktop storage.', error);
    return null;
  }
}

async function persistInstalledPlugins(installedPlugins: InstalledPlugin[]): Promise<void> {
  const payload = JSON.stringify(installedPlugins);
  const desktopBridge = window.__ORBIT_DESKTOP__;

  if (desktopBridge) {
    try {
      await desktopBridge.installedPlugins.set(payload);
      return;
    } catch (error) {
      console.warn('[Orbit Hub] Failed to write installed plugins to desktop storage.', error);
    }
  }

  localStorage.setItem(INSTALLED_PLUGINS_STORAGE_KEY, payload);
}

const HUB_PANES: Array<{ id: StaticHubPane; title: string; tagline: string }> = [
  {
    id: 'workspace',
    title: 'Plugin Workspace',
    tagline: 'Install, mount, and iterate on a single plugin runtime.'
  },
  {
    id: 'installed',
    title: 'Installed Plugins',
    tagline: 'Browse and open installed plugin cards quickly.'
  },
  {
    id: 'operations',
    title: 'Host Operations',
    tagline: 'Observe runtime posture and local-first storage health.'
  }
];

function formatLastActive(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-HK', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(timestamp));
}

function formatGrantSummary(grant: PluginGrant | undefined): string {
  if (!grant) {
    return 'No grant record';
  }

  if (!isGrantActive(grant)) {
    return '授權已撤銷 · storage / events 已封鎖';
  }

  const parts: string[] = [grant.permissions.storage ? 'storage' : 'no storage'];
  const emit = grant.permissions.events?.emit ?? [];
  const on = grant.permissions.events?.on ?? [];
  if (emit.length > 0 || on.length > 0) {
    parts.push(`events (${emit.length} emit / ${on.length} on)`);
  }

  const network = grant.permissions.network ?? [];
  if (network.length > 0) {
    parts.push(`network: ${network.join(', ')}`);
  }

  if (grant.legacy) {
    parts.push('legacy full access');
  }

  return parts.join(' · ');
}

function formatCodeVersions(versions: PluginCodeVersions | undefined): string {
  if (!versions?.current) {
    return '程式碼：未快取';
  }

  const currentAt = new Date(versions.current.fetchedAt).toLocaleString('zh-HK');
  if (!versions.previous) {
    return `程式碼：目前版 ${currentAt}`;
  }

  const previousAt = new Date(versions.previous.fetchedAt).toLocaleString('zh-HK');
  return `程式碼：目前版 ${currentAt} · 上一版 ${previousAt}`;
}

function toRawGithubFromJsDelivr(url: string): string | null {
  const jsDelivrMatch = url.match(/^https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^@/]+)@([^/]+)\/(.+)$/i);
  if (!jsDelivrMatch) {
    return null;
  }

  const [, owner, repo, ref, filePath] = jsDelivrMatch;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
}

function toJsDelivrFromRawGithub(url: string): string | null {
  const rawMatch = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i);
  if (!rawMatch) {
    return null;
  }

  const [, owner, repo, ref, filePath] = rawMatch;
  return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${ref}/${filePath}`;
}

function convertPluginUrlByMode(inputUrl: string, mode: UrlConversionMode): string {
  const trimmed = inputUrl.trim();
  if (!trimmed) {
    return trimmed;
  }

  const githubNormalized = normalizePluginSourceUrl(trimmed);

  if (mode === 'none') {
    return githubNormalized;
  }

  if (mode === 'raw') {
    return toRawGithubFromJsDelivr(githubNormalized) ?? githubNormalized;
  }

  const rawCandidate = toRawGithubFromJsDelivr(githubNormalized) ?? githubNormalized;
  return toJsDelivrFromRawGithub(rawCandidate) ?? rawCandidate;
}

export default function App() {
  const [activePane, setActivePane] = useState<HubPane>('workspace');
  const [openTabs, setOpenTabs] = useState<string[]>(() =>
    normalizeOpenTabs(localStorage.getItem(OPEN_TABS_STORAGE_KEY))
  );
  const [attentionPluginId, setAttentionPluginId] = useState<string | null>(null);
  const [splitPrefs, setSplitPrefs] = useState<SplitPrefs>(() =>
    normalizeSplitPrefs(localStorage.getItem(SPLIT_VIEW_STORAGE_KEY))
  );
  const [isNarrowViewport, setIsNarrowViewport] = useState(false);
  const [sourceUrl, setSourceUrl] = useState(DEFAULT_PLUGIN_URL);
  const [urlConversionMode, setUrlConversionMode] = useState<UrlConversionMode>(() =>
    loadUrlConversionModeFromLocalStorage()
  );
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPlugin[]>([]);
  const [isInstalledPluginsHydrated, setIsInstalledPluginsHydrated] = useState(false);
  const [grants, setGrants] = useState<PluginGrant[]>([]);
  const [codeVersions, setCodeVersions] = useState<Record<string, PluginCodeVersions>>({});
  const [storedCodePluginIds, setStoredCodePluginIds] = useState<string[]>([]);
  const [validationError, setValidationError] = useState('');
  const [isInstalling, setIsInstalling] = useState(false);
  const [pendingInstall, setPendingInstall] = useState<{
    url: string;
    manifest: PluginManifest | null;
  } | null>(null);
  const [probeMessage, setProbeMessage] = useState('');
  const [isProbing, setIsProbing] = useState(false);
  const [isClearingPluginCache, setIsClearingPluginCache] = useState(false);
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isImportingBackup, setIsImportingBackup] = useState(false);
  const [importBackupMode, setImportBackupMode] = useState<'replace' | 'merge'>('replace');
  const [pendingBackupImport, setPendingBackupImport] = useState<{
    fileName: string;
    raw: unknown;
    summary: BackupSummary;
  } | null>(null);
  const [auditRecords, setAuditRecords] = useState<StorageAuditRecord[]>([]);
  const [updatingPluginId, setUpdatingPluginId] = useState<string | null>(null);
  const [revokingPluginId, setRevokingPluginId] = useState<string | null>(null);
  const [editingPluginId, setEditingPluginId] = useState<string | null>(null);
  const [editingPluginNameDraft, setEditingPluginNameDraft] = useState('');
  const importBackupInputRef = useRef<HTMLInputElement | null>(null);
  const paneStackRef = useRef<HTMLDivElement | null>(null);

  const grantsById = useMemo(() => {
    const map = new Map<string, PluginGrant>();
    for (const grant of grants) {
      map.set(grant.pluginId, grant);
    }
    return map;
  }, [grants]);

  const activeInstalledPlugin = useMemo(() => {
    const pluginIdFromPane = toPluginIdFromPane(activePane);
    if (!pluginIdFromPane) {
      return null;
    }

    return installedPlugins.find((plugin) => plugin.id === pluginIdFromPane) ?? null;
  }, [activePane, installedPlugins]);

  const isPluginPaneActive = activeInstalledPlugin !== null;
  const activePluginId = toPluginIdFromPane(activePane);
  const effectiveSecondaryId =
    splitPrefs.enabled && !isNarrowViewport && splitPrefs.secondaryId
      ? splitPrefs.secondaryId !== activePluginId && openTabs.includes(splitPrefs.secondaryId)
        ? splitPrefs.secondaryId
        : null
      : null;
  const isSplitView = Boolean(effectiveSecondaryId);
  const convertedSourceUrlPreview = useMemo(
    () => convertPluginUrlByMode(sourceUrl, urlConversionMode),
    [sourceUrl, urlConversionMode]
  );

  useEffect(() => {
    if (isPluginPaneActive) {
      document.body.style.removeProperty('background-color');
      document.body.classList.remove('orbit-hub-view');
      return;
    }

    document.body.style.setProperty('background-color', '#ececeb', 'important');
    document.body.classList.add('orbit-hub-view');

    return () => {
      document.body.style.removeProperty('background-color');
      document.body.classList.remove('orbit-hub-view');
    };
  }, [isPluginPaneActive]);

  useEffect(() => {
    let isCancelled = false;

    void (async () => {
      const desktopPlugins = await loadInstalledPluginsFromDesktopBridge();
      const nextPlugins = desktopPlugins ?? loadInstalledPluginsFromLocalStorage();

      if (isCancelled) {
        return;
      }

      setInstalledPlugins(nextPlugins);
      setIsInstalledPluginsHydrated(true);

      // Backfill grants for plugins installed before grants existed (all legacy).
      try {
        await Promise.all(
          nextPlugins.map((plugin) => ensureGrantForInstalled(plugin.id, plugin.url, true))
        );
      } catch (error) {
        console.warn('[Orbit Hub] Failed to backfill plugin grants.', error);
      }

      if (!isCancelled) {
        await refreshGrants();
      }
    })();

    return () => {
      isCancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isInstalledPluginsHydrated) {
      return;
    }

    void persistInstalledPlugins(installedPlugins);
  }, [installedPlugins, isInstalledPluginsHydrated]);

  useEffect(() => {
    localStorage.setItem(URL_CONVERSION_MODE_STORAGE_KEY, urlConversionMode);
  }, [urlConversionMode]);

  useEffect(() => {
    localStorage.setItem(OPEN_TABS_STORAGE_KEY, JSON.stringify(openTabs));
  }, [openTabs]);

  useEffect(() => {
    if (!isInstalledPluginsHydrated) {
      return;
    }

    setOpenTabs((previous) => {
      const pruned = pruneTabs(previous, installedPlugins);
      return pruned.length === previous.length ? previous : pruned;
    });
  }, [isInstalledPluginsHydrated, installedPlugins]);

  useEffect(() => {
    const onAttention = (event: Event) => {
      const detail = (event as CustomEvent<{ pluginId?: string }>).detail;
      if (!detail?.pluginId) {
        return;
      }

      setAttentionPluginId(detail.pluginId);
      window.setTimeout(() => {
        setAttentionPluginId((current) => (current === detail.pluginId ? null : current));
      }, 4000);
    };

    window.addEventListener('orbit:attention', onAttention);
    return () => {
      window.removeEventListener('orbit:attention', onAttention);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(SPLIT_VIEW_STORAGE_KEY, JSON.stringify(splitPrefs));
  }, [splitPrefs]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return;
    }

    const query = window.matchMedia('(max-width: 900px)');
    const update = () => setIsNarrowViewport(query.matches);
    update();
    query.addEventListener('change', update);

    return () => {
      query.removeEventListener('change', update);
    };
  }, []);

  useEffect(() => {
    if (!splitPrefs.enabled) {
      return;
    }

    setSplitPrefs((previous) => {
      const primaryId = toPluginIdFromPane(activePane);
      const secondary = pickSecondaryPlugin(openTabs, primaryId, previous.secondaryId);
      return secondary === previous.secondaryId ? previous : { ...previous, secondaryId: secondary };
    });
  }, [openTabs, activePane, splitPrefs.enabled]);

  useEffect(() => {
    if (!isInstalledPluginsHydrated) {
      return;
    }

    let isCancelled = false;

    void (async () => {
      const entries = await Promise.all(
        installedPlugins.map(async (plugin) => {
          try {
            const versions = await getPluginCodeVersions(
              pluginCodeCacheKey(plugin.id, plugin.url)
            );
            return [plugin.id, versions] as const;
          } catch {
            return [plugin.id, { current: null, previous: null }] as const;
          }
        })
      );

      if (!isCancelled) {
        setCodeVersions(Object.fromEntries(entries));
      }
    })();

    return () => {
      isCancelled = true;
    };
  }, [installedPlugins, isInstalledPluginsHydrated]);

  useEffect(() => {
    const activeId = activeInstalledPlugin?.id;
    setAuditRecords(getStorageAuditRecords(activeId));
  }, [activeInstalledPlugin?.id, installedPlugins]);

  // Debug helper: initialize input blocker detector when ?orbitDebug=1 is present in the URL
  useEffect(() => {
    // debug loader removed
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }

      setActivePane('workspace');
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  async function refreshGrants(): Promise<void> {
    try {
      setGrants(await listGrants());
    } catch (error) {
      console.warn('[Orbit Hub] Failed to load plugin grants.', error);
    }
  }

  async function handleRevokeGrant(plugin: InstalledPlugin): Promise<void> {
    const confirmed = window.confirm(
      `撤銷「${plugin.name}」(${plugin.id}) 的授權？撤銷後此插件將無法存取 storage 或 events。`
    );
    if (!confirmed) {
      return;
    }

    setRevokingPluginId(plugin.id);

    try {
      await revokeGrant(plugin.id);
      await refreshGrants();

      if (toPluginIdFromPane(activePane) === plugin.id) {
        setActivePane('workspace');
      }
    } catch (error) {
      setProbeMessage(
        `Failed to revoke grant: ${error instanceof Error ? error.message : 'Unknown error.'}`
      );
    } finally {
      setRevokingPluginId(null);
    }
  }

  async function handleRunProbe(): Promise<void> {
    const targetPluginId = activeInstalledPlugin?.id ?? installedPlugins[0]?.id ?? '';

    if (!targetPluginId) {
      setProbeMessage('No plugin selected for probe.');
      return;
    }

    setIsProbing(true);
    const result = await runStorageProbe(targetPluginId);
    setIsProbing(false);
    setProbeMessage(result.message);
    setAuditRecords(getStorageAuditRecords(targetPluginId));
  }

  function handleClearAudit(): void {
    clearStorageAuditRecords();
    setAuditRecords([]);
  }

  async function handleClearPluginCache(): Promise<void> {
    setIsClearingPluginCache(true);

    try {
      const removed = await clearPluginCodeCache();
      setProbeMessage(
        removed > 0
          ? `Cleared plugin cache entries: ${removed}.`
          : 'Plugin cache is already empty.'
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown cache clear error.';
      setProbeMessage(`Failed to clear plugin cache: ${message}`);
    } finally {
      setIsClearingPluginCache(false);
    }
  }

  async function handleExportIndexedDbBackup(): Promise<void> {
    setIsExportingBackup(true);

    try {
      const backup = await exportIndexedDbBackup();
      const payload = JSON.stringify(backup, null, 2);
      const blob = new Blob([payload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const timestamp = new Date().toISOString().replace(/[.:]/g, '-');

      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `orbit-indexeddb-backup-${timestamp}.json`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);

      setProbeMessage(
        `Backup exported: ${backup.stores.kv.length} kv entries and ${backup.stores.pluginCode.length} plugin code entries.`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown backup export error.';
      setProbeMessage(`Backup export failed: ${message}`);
    } finally {
      setIsExportingBackup(false);
    }
  }

  function handleOpenImportBackupPicker(): void {
    importBackupInputRef.current?.click();
  }

  async function handleImportIndexedDbBackup(event: React.ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const summary = summarizeIndexedDbBackup(parsed);
      setPendingBackupImport({ fileName: file.name, raw: parsed, summary });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown backup import error.';
      setProbeMessage(`Backup import failed: ${message}`);
    } finally {
      event.target.value = '';
    }
  }

  async function confirmBackupImport(): Promise<void> {
    if (!pendingBackupImport) {
      return;
    }

    setIsImportingBackup(true);

    try {
      const result = await importIndexedDbBackup(pendingBackupImport.raw, {
        mode: importBackupMode
      });
      setProbeMessage(
        `Backup imported from ${pendingBackupImport.fileName} (${result.mode}): ` +
          `${result.kvCount} kv entries and ${result.codeCount} plugin code entries written.`
      );

      const activeId = activeInstalledPlugin?.id;
      setAuditRecords(getStorageAuditRecords(activeId));
      setPendingBackupImport(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown backup import error.';
      setProbeMessage(`Backup import failed: ${message}`);
    } finally {
      setIsImportingBackup(false);
    }
  }

  function upsertInstalledPluginFromRuntime(
    plugin: IPlugin,
    url: string,
    options?: { forceReload?: boolean; styleMode?: 'shadow' | 'legacy' }
  ): void {
    setInstalledPlugins((previous) => {
      const normalizedUrl = normalizePluginSourceUrl(url);
      const existing =
        previous.find((item) => item.id === plugin.id) ??
        previous.find((item) => normalizePluginSourceUrl(item.url) === normalizedUrl);
      const now = Date.now();
      const hasCustomName = Boolean(existing?.customName && existing.name.trim());
      const nextRecord: InstalledPlugin = {
        id: plugin.id,
        name: hasCustomName ? existing!.name : plugin.name,
        runtimeName: plugin.name,
        customName: existing?.customName ?? false,
        version: plugin.version,
        url,
        styleMode: options?.styleMode ?? existing?.styleMode ?? 'legacy',
        lastOpenedAt: now,
        revision: options?.forceReload ? now : existing?.revision ?? now
      };

      const withoutCurrent = previous.filter(
        (item) =>
          item.id !== plugin.id &&
          normalizePluginSourceUrl(item.url) !== normalizedUrl
      );
      return [nextRecord, ...withoutCurrent];
    });
    setActivePane(pluginPaneId(plugin.id));
  }

  function openPluginPane(targetPluginId: string): void {
    if (editingPluginId) {
      commitEditingPluginName(editingPluginId);
    }

    if (!openTabs.includes(targetPluginId)) {
      const { tabs, evictedId } = addTab(
        openTabs,
        targetPluginId,
        installedPlugins,
        MAX_MOUNTED_TABS
      );

      if (evictedId) {
        const evictedName = installedPlugins.find((plugin) => plugin.id === evictedId)?.name ?? evictedId;
        setProbeMessage(
          `同時最多掛載 ${MAX_MOUNTED_TABS} 個插件，已關閉最久未用的「${evictedName}」以騰出位置。`
        );
      }

      setOpenTabs(tabs);
    }

    setActivePane(pluginPaneId(targetPluginId));
  }

  function closePluginTab(targetPluginId: string): void {
    const nextTabs = removeTab(openTabs, targetPluginId);
    setOpenTabs(nextTabs);

    if (toPluginIdFromPane(activePane) === targetPluginId) {
      const fallback = nextTabs[nextTabs.length - 1];
      setActivePane(fallback ? pluginPaneId(fallback) : 'workspace');
    }
  }

  function toggleSplitView(): void {
    if (splitPrefs.enabled) {
      setSplitPrefs((previous) => ({ ...previous, enabled: false }));
      return;
    }

    const primaryId = toPluginIdFromPane(activePane) ?? openTabs[0] ?? null;
    const secondary = pickSecondaryPlugin(openTabs, primaryId, splitPrefs.secondaryId);

    if (!primaryId || !secondary) {
      setProbeMessage('需要至少兩個開啟中的插件才能使用分割檢視。');
      return;
    }

    setSplitPrefs((previous) => ({ ...previous, enabled: true, secondaryId: secondary }));
  }

  function selectSplitPrimary(pluginId: string): void {
    setActivePane(pluginPaneId(pluginId));
    setSplitPrefs((previous) => ({
      ...previous,
      secondaryId:
        previous.secondaryId === pluginId
          ? pickSecondaryPlugin(openTabs, pluginId, null)
          : previous.secondaryId
    }));
  }

  function selectSplitSecondary(pluginId: string): void {
    if (pluginId === toPluginIdFromPane(activePane)) {
      return;
    }

    setSplitPrefs((previous) => ({ ...previous, secondaryId: pluginId }));
  }

  function handleSplitPointerDown(event: React.PointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    const stack = paneStackRef.current;
    if (!stack) {
      return;
    }

    const rect = stack.getBoundingClientRect();
    const onMove = (moveEvent: PointerEvent) => {
      const ratio = clampSplitRatio((moveEvent.clientX - rect.left) / rect.width);
      setSplitPrefs((previous) => ({ ...previous, ratio }));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  async function removeInstalledPlugin(targetPluginId: string): Promise<void> {
    const target = installedPlugins.find((plugin) => plugin.id === targetPluginId);
    if (!target) {
      return;
    }

    const confirmed = window.confirm(`Remove plugin "${target.name}" (${target.id}) from Orbit Hub?`);
    if (!confirmed) {
      return;
    }

    try {
      await deleteGrant(targetPluginId);
      await refreshGrants();
    } catch (error) {
      console.warn('[Orbit Hub] Failed to delete plugin grant.', error);
    }

    setInstalledPlugins((previous) => previous.filter((plugin) => plugin.id !== targetPluginId));
    setOpenTabs((previous) => removeTab(previous, targetPluginId));

    if (toPluginIdFromPane(activePane) === targetPluginId) {
      setActivePane('workspace');
    }
  }

  function bumpPluginRevision(targetPluginId: string): void {
    setUpdatingPluginId(targetPluginId);

    const now = Date.now();

    setInstalledPlugins((previous) => {
      const target = previous.find((plugin) => plugin.id === targetPluginId);
      if (!target) {
        return previous;
      }

      const refreshed: InstalledPlugin = {
        ...target,
        lastOpenedAt: now,
        revision: now
      };

      const withoutTarget = previous.filter((plugin) => plugin.id !== targetPluginId);
      return [refreshed, ...withoutTarget];
    });

    setActivePane(pluginPaneId(targetPluginId));

    window.setTimeout(() => {
      setUpdatingPluginId((current) => (current === targetPluginId ? null : current));
    }, 600);
  }

  function updateInstalledPlugin(targetPluginId: string): void {
    // A manual update means "fetch the latest remote code" again.
    setStoredCodePluginIds((previous) =>
      previous.filter((pluginId) => pluginId !== targetPluginId)
    );
    bumpPluginRevision(targetPluginId);
  }

  async function handleRollbackPlugin(plugin: InstalledPlugin): Promise<void> {
    const cacheKey = pluginCodeCacheKey(plugin.id, plugin.url);

    try {
      const rolledBack = await rollbackPluginCode(cacheKey);
      if (!rolledBack) {
        setProbeMessage(`「${plugin.name}」沒有上一版可回滾。`);
        return;
      }

      setStoredCodePluginIds((previous) =>
        previous.includes(plugin.id) ? previous : [...previous, plugin.id]
      );

      const versions = await getPluginCodeVersions(cacheKey);
      setCodeVersions((previous) => ({ ...previous, [plugin.id]: versions }));
      setProbeMessage(`「${plugin.name}」已切換到上一版程式碼。`);
      bumpPluginRevision(plugin.id);
    } catch (error) {
      setProbeMessage(
        `Rollback failed: ${error instanceof Error ? error.message : 'Unknown error.'}`
      );
    }
  }

  function startEditingPluginName(plugin: InstalledPlugin): void {
    setEditingPluginId(plugin.id);
    setEditingPluginNameDraft(plugin.name);
  }

  function cancelEditingPluginName(): void {
    setEditingPluginId(null);
    setEditingPluginNameDraft('');
  }

  function commitEditingPluginName(pluginId: string): void {
    const nextName = editingPluginNameDraft.trim();
    const target = installedPlugins.find((plugin) => plugin.id === pluginId);
    if (!target) {
      cancelEditingPluginName();
      return;
    }

    if (!nextName || nextName === target.name) {
      cancelEditingPluginName();
      return;
    }

    setInstalledPlugins((previous) =>
      previous.map((plugin) =>
        plugin.id === pluginId
          ? {
              ...plugin,
              name: nextName,
              customName: nextName !== plugin.runtimeName
            }
          : plugin
      )
    );

    cancelEditingPluginName();
  }

  async function onInstall(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const convertedUrl = convertPluginUrlByMode(sourceUrl, urlConversionMode);
    const normalizedUrl = normalizePluginSourceUrl(convertedUrl);

    if (!/^https?:\/\//i.test(normalizedUrl)) {
      setValidationError('Source URL must start with http:// or https://');
      return;
    }

    setValidationError('');
    setSourceUrl(normalizedUrl);
    setIsInstalling(true);

    try {
      const { manifest, error } = await fetchManifest(normalizedUrl);

      if (error) {
        setValidationError(`Manifest 驗證失敗：${error}`);
        return;
      }

      if (manifest && !satisfiesMinHost(HOST_VERSION, manifest.minHostVersion)) {
        setValidationError(
          `此插件需要 Host ${manifest.minHostVersion} 或以上（目前 ${HOST_VERSION}）。`
        );
        return;
      }

      if (manifest) {
        const conflict = checkPluginIdConflict(installedPlugins, {
          id: manifest.id,
          url: normalizedUrl
        });

        if (conflict.conflict) {
          setValidationError(
            `插件 ID「${manifest.id}」已被其他來源佔用（${conflict.existingUrl}）。如需改用此來源，請先移除舊插件。`
          );
          return;
        }
      }

      setPendingInstall({ url: normalizedUrl, manifest });
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Plugin install failed.');
    } finally {
      setIsInstalling(false);
    }
  }

  async function confirmInstall() {
    if (!pendingInstall) return;

    const { url, manifest } = pendingInstall;
    setPendingInstall(null);
    setValidationError('');
    setIsInstalling(true);

    try {
      const installId =
        manifest?.id ?? `plugin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const discoveredPlugin = await installAndLoadPlugin(url, installId);

      if (manifest && discoveredPlugin.id !== manifest.id) {
        throw new Error(
          `manifest id（${manifest.id}）與插件 export id（${discoveredPlugin.id}）不一致`
        );
      }

      const conflict = checkPluginIdConflict(installedPlugins, {
        id: discoveredPlugin.id,
        url
      });

      if (conflict.conflict) {
        throw new Error(
          `插件 ID「${discoveredPlugin.id}」已被其他來源佔用（${conflict.existingUrl}）。如需改用此來源，請先移除舊插件。`
        );
      }

      await saveGrant({
        pluginId: discoveredPlugin.id,
        url,
        legacy: !manifest,
        permissions: resolveManifestPermissions(manifest)
      });
      await refreshGrants();

      upsertInstalledPluginFromRuntime(discoveredPlugin, url, {
        forceReload: true,
        styleMode: manifest ? manifest.styleMode ?? 'shadow' : 'legacy'
      });
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Plugin install failed.');
    } finally {
      setIsInstalling(false);
    }
  }

  return (
    <main className={`page-shell ${isPluginPaneActive ? 'page-shell-plugin-active' : ''}`}>
      {!isPluginPaneActive && (
        <>
          <section className="hero">
            <p className="eyebrow">Orbit Hub</p>
            <h1>Project Orbit Toolbox Runtime</h1>
            <p className="hero-copy">
              One host, multiple capabilities. Choose a function lane below to jump between plugin
              workspace actions, installed plugin access, and runtime operations.
            </p>
          </section>

          <section className="hub-shell">
            <aside className="hub-nav-rail" aria-label="Hub navigation">
              <p className="rail-title">Navigation</p>
              <section className="hub-nav" role="tablist" aria-label="Hub function selector">
                {HUB_PANES.map((pane) => {
                  const isActive = pane.id === activePane;

                  return (
                    <button
                      key={pane.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      aria-controls={`pane-${pane.id}`}
                      id={`tab-${pane.id}`}
                      className={`host-btn hub-chip ${isActive ? 'is-active' : ''}`}
                      onClick={() => setActivePane(pane.id)}
                    >
                      <span className="chip-title">{pane.title}</span>
                      <span className="chip-tagline">{pane.tagline}</span>
                    </button>
                  );
                })}
              </section>
            </aside>

            <section className="hub-content">
              {!isPluginPaneActive && activePane === 'workspace' && (
                <section
                  className="workspace-grid"
                  role="tabpanel"
                  id="pane-workspace"
                  aria-labelledby="tab-workspace"
                >
                  <section className="card pane-card workspace-quickstart">
                    <h2>Quick Start</h2>
                    <p className="muted">Get a plugin mounted in under two minutes and verify runtime health.</p>
                    <ol className="quickstart-list">
                      <li>Paste a plugin source URL.</li>
                      <li>Click Install and Mount to launch into runtime.</li>
                      <li>Open Host Operations to run DB Probe and confirm storage health.</li>
                    </ol>
                    <div className="status-grid">
                      <article className="status-tile">
                        <p className="status-label">Installed Plugins</p>
                        <p className="status-value">{installedPlugins.length}</p>
                      </article>
                      <article className="status-tile">
                        <p className="status-label">Storage Events</p>
                        <p className="status-value">{auditRecords.length}</p>
                      </article>
                    </div>
                  </section>

                  <section className="card workspace-install">
                    <h2>Install Plugin</h2>
                    <form className="plugin-form" onSubmit={onInstall} noValidate>
                      <label htmlFor="plugin-url">Plugin Source URL</label>
                      <input
                        id="plugin-url"
                        name="plugin-url"
                        type="url"
                        value={sourceUrl}
                        onChange={(event) => setSourceUrl(event.target.value)}
                        placeholder="https://github.com/owner/repo or https://.../plugin.js"
                        autoComplete="off"
                      />
                      <p className="muted plugin-url-preview">
                        Repo URL will auto-resolve to /main/dist/plugin.js.
                      </p>

                      <div className="plugin-url-tools">
                        <label htmlFor="plugin-url-conversion">URL conversion</label>
                        <select
                          id="plugin-url-conversion"
                          name="plugin-url-conversion"
                          value={urlConversionMode}
                          onChange={(event) =>
                            setUrlConversionMode(event.target.value as UrlConversionMode)
                          }
                        >
                          {URL_CONVERSION_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      {sourceUrl.trim() && (
                        <p className="muted plugin-url-preview" aria-live="polite">
                          Effective install URL: {convertedSourceUrlPreview}
                        </p>
                      )}

                      {validationError && (
                        <p className="inline-error" role="alert">
                          {validationError}
                        </p>
                      )}

                      <button type="submit" className="host-btn" disabled={isInstalling}>
                        {isInstalling ? 'Installing...' : 'Install Plugin'}
                      </button>
                    </form>
                  </section>

                  {installedPlugins.length > 0 && (
                    <section className="card pane-card workspace-installed">
                      <h2>Recent Activity</h2>
                      <p className="muted">最近使用的 3 個插件。</p>
                      <ul className="ops-list installed-list recent-activity-list">
                        {installedPlugins.slice(0, 3).map((plugin) => (
                          <li key={`recent-${plugin.id}`}>
                            <div className="installed-plugin-meta">
                              <strong>{plugin.name}</strong>
                              <small>({plugin.id})</small>
                              <small>Last active: {formatLastActive(plugin.lastOpenedAt)}</small>
                            </div>
                            <div className="installed-actions">
                              <button
                                type="button"
                                className="host-btn inline-open-btn"
                                onClick={() => openPluginPane(plugin.id)}
                              >
                                Open
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </section>
              )}

              {!isPluginPaneActive && activePane === 'installed' && (
                <section
                  className="card pane-card"
                  role="tabpanel"
                  id="pane-installed"
                  aria-labelledby="tab-installed"
                >
                  <h2>Installed Plugins</h2>
                  <p className="muted">點擊卡片即可開啟對應插件。</p>

                  {installedPlugins.length === 0 && (
                    <p className="muted">目前還沒有已安裝插件，先到 Workspace 安裝一個吧。</p>
                  )}

                  {installedPlugins.length > 0 && (
                    <ul className="ops-list installed-list">
                      {installedPlugins.map((plugin) => {
                        const grant = grantsById.get(plugin.id);
                        const grantActive = isGrantActive(grant);

                        return (
                        <li key={`installed-pane-${plugin.id}`}>
                          <div className="installed-plugin-meta">
                            {editingPluginId === plugin.id ? (
                              <input
                                className="plugin-name-input"
                                value={editingPluginNameDraft}
                                onChange={(event) => setEditingPluginNameDraft(event.target.value)}
                                onBlur={() => commitEditingPluginName(plugin.id)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    event.preventDefault();
                                    commitEditingPluginName(plugin.id);
                                  }

                                  if (event.key === 'Escape') {
                                    event.preventDefault();
                                    cancelEditingPluginName();
                                  }
                                }}
                                aria-label={`Rename ${plugin.name}`}
                                autoFocus
                              />
                            ) : (
                              <div className="installed-plugin-name-row">
                                <strong>{plugin.name}</strong>
                                <button
                                  type="button"
                                  className="plugin-name-edit-btn"
                                  onClick={() => startEditingPluginName(plugin)}
                                  aria-label={`Edit name for ${plugin.name}`}
                                  title="Edit plugin name"
                                >
                                  <svg
                                    viewBox="0 0 24 24"
                                    aria-hidden="true"
                                    focusable="false"
                                    className="plugin-name-edit-icon"
                                  >
                                    <path
                                      d="M4 20h4l10.5-10.5a1.9 1.9 0 0 0 0-2.7L17.2 5.5a1.9 1.9 0 0 0-2.7 0L4 16v4z"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                    />
                                    <path
                                      d="M13 7l4 4"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                    />
                                  </svg>
                                </button>
                              </div>
                            )}
                            <small>({plugin.id})</small>
                            <small>Last active: {formatLastActive(plugin.lastOpenedAt)}</small>
                            <small className={`grant-summary ${grantActive ? '' : 'grant-revoked'}`}>
                              {formatGrantSummary(grant)}
                            </small>
                            <small className="code-version-summary">
                              {formatCodeVersions(codeVersions[plugin.id])}
                            </small>
                          </div>
                          <div className="installed-actions">
                            <button
                              type="button"
                              className="host-btn inline-open-btn"
                              onClick={() => openPluginPane(plugin.id)}
                            >
                              Open
                            </button>
                            <button
                              type="button"
                              className="host-btn inline-update-btn"
                              onClick={() => updateInstalledPlugin(plugin.id)}
                              disabled={updatingPluginId === plugin.id}
                            >
                              {updatingPluginId === plugin.id ? 'Updating...' : 'Update'}
                            </button>
                            {grantActive && (
                              <button
                                type="button"
                                className="host-btn inline-revoke-btn"
                                onClick={() => void handleRevokeGrant(plugin)}
                                disabled={revokingPluginId === plugin.id}
                              >
                                {revokingPluginId === plugin.id ? 'Revoking...' : 'Revoke'}
                              </button>
                            )}
                            {codeVersions[plugin.id]?.previous && (
                              <button
                                type="button"
                                className="host-btn inline-rollback-btn"
                                onClick={() => void handleRollbackPlugin(plugin)}
                              >
                                Rollback
                              </button>
                            )}
                            <button
                              type="button"
                              className="host-btn inline-delete-btn"
                              onClick={() => removeInstalledPlugin(plugin.id)}
                            >
                              Delete
                            </button>
                          </div>
                        </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}

              {!isPluginPaneActive && activePane === 'operations' && (
                <section
                  className="card pane-card"
                  role="tabpanel"
                  id="pane-operations"
                  aria-labelledby="tab-operations"
                >
                  <h2>Host Operations</h2>
                  <p className="muted">
                    Monitor runtime lifecycle, event bus pressure, and storage envelope health in one place.
                  </p>
                  <ul className="ops-list">
                    <li>
                      <span>Event Bus Drift</span>
                      <strong>Stable</strong>
                    </li>
                    <li>
                      <span>IndexedDB Envelope Writes</span>
                      <strong>Healthy</strong>
                    </li>
                  </ul>

                  <div className="ops-actions">
                    <button type="button" className="host-btn" onClick={handleRunProbe} disabled={isProbing}>
                      {isProbing ? 'Running Probe...' : 'Run DB Probe'}
                    </button>
                    <button
                      type="button"
                      className="host-btn"
                      onClick={handleClearPluginCache}
                      disabled={isClearingPluginCache}
                    >
                      {isClearingPluginCache ? 'Clearing Plugin Cache...' : 'Clear Plugin Cache'}
                    </button>
                    <button
                      type="button"
                      className="host-btn"
                      onClick={handleExportIndexedDbBackup}
                      disabled={isExportingBackup || isImportingBackup}
                    >
                      {isExportingBackup ? 'Exporting Backup...' : 'Export IndexedDB Backup'}
                    </button>
                    <label className="backup-mode-field">
                      <span>Import mode</span>
                      <select
                        value={importBackupMode}
                        onChange={(event) =>
                          setImportBackupMode(event.target.value as 'replace' | 'merge')
                        }
                        disabled={isImportingBackup}
                      >
                        <option value="replace">Replace（清空後還原）</option>
                        <option value="merge">Merge（只覆蓋重複 key）</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="host-btn"
                      onClick={handleOpenImportBackupPicker}
                      disabled={isImportingBackup || isExportingBackup}
                    >
                      {isImportingBackup ? 'Importing Backup...' : 'Import IndexedDB Backup'}
                    </button>
                    <button type="button" className="host-btn inline-delete-btn" onClick={handleClearAudit}>
                      Clear Audit
                    </button>
                    <input
                      ref={importBackupInputRef}
                      type="file"
                      accept="application/json,.json"
                      onChange={handleImportIndexedDbBackup}
                      hidden
                    />
                  </div>

                  {probeMessage && <p className="muted probe-message">{probeMessage}</p>}

                  <section className="audit-panel" aria-live="polite">
                    <h3>Storage Audit (Recent)</h3>
                    {auditRecords.length === 0 && <p className="muted">No storage activity captured yet.</p>}
                    {auditRecords.length > 0 && (
                      <ul className="audit-list">
                        {auditRecords.slice(0, 8).map((record, index) => (
                          <li key={`${record.ts}-${record.op}-${record.key}-${index}`}>
                            <span>
                              [{record.op.toUpperCase()}] {record.pluginId}/{record.key}
                              {record.detail ? ` · ${record.detail}` : ''}
                            </span>
                            <strong>{record.ok ? 'OK' : 'FAIL'}</strong>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </section>
              )}
            </section>
          </section>
        </>
      )}

      {isPluginPaneActive && (
        <section className="plugin-workspace">
          <nav className="plugin-tabbar" aria-label="Open plugins">
            {openTabs.map((tabId) => {
              const tabPlugin = installedPlugins.find((plugin) => plugin.id === tabId);
              if (!tabPlugin) {
                return null;
              }

              const isActive = activePane === pluginPaneId(tabId);
              const hasAttention = attentionPluginId === tabId;

              return (
                <div
                  key={`tab-${tabId}`}
                  className={`plugin-tab ${isActive ? 'is-active' : ''} ${hasAttention ? 'has-attention' : ''}`}
                >
                  <button
                    type="button"
                    className="plugin-tab-activate"
                    onClick={() => setActivePane(pluginPaneId(tabId))}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    {hasAttention && <span className="plugin-tab-dot" aria-hidden="true" />}
                    {tabPlugin.name}
                  </button>
                  <button
                    type="button"
                    className="plugin-tab-close"
                    onClick={() => closePluginTab(tabId)}
                    aria-label={`Close ${tabPlugin.name}`}
                    title={`Close ${tabPlugin.name}`}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className={`host-btn plugin-split-toggle ${splitPrefs.enabled ? 'is-active' : ''}`}
              onClick={toggleSplitView}
              title="Toggle split view"
            >
              {splitPrefs.enabled ? 'Exit Split' : 'Split'}
            </button>
          </nav>

          {isSplitView && (
            <div className="plugin-split-toolbar">
              <label>
                左
                <select
                  value={activePluginId ?? ''}
                  onChange={(event) => selectSplitPrimary(event.target.value)}
                >
                  {openTabs.map((tabId) => {
                    const tabPlugin = installedPlugins.find((plugin) => plugin.id === tabId);
                    return (
                      <option key={`split-left-${tabId}`} value={tabId}>
                        {tabPlugin?.name ?? tabId}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label>
                右
                <select
                  value={effectiveSecondaryId ?? ''}
                  onChange={(event) => selectSplitSecondary(event.target.value)}
                >
                  {openTabs
                    .filter((tabId) => tabId !== activePluginId)
                    .map((tabId) => {
                      const tabPlugin = installedPlugins.find((plugin) => plugin.id === tabId);
                      return (
                        <option key={`split-right-${tabId}`} value={tabId}>
                          {tabPlugin?.name ?? tabId}
                        </option>
                      );
                    })}
                </select>
              </label>
            </div>
          )}

          <div
            className={`plugin-pane-stack ${isSplitView ? 'is-split' : ''}`}
            ref={paneStackRef}
          >
            {openTabs.map((tabId) => {
              const plugin = installedPlugins.find((item) => item.id === tabId);
              if (!plugin) {
                return null;
              }

              const paneId = pluginPaneId(plugin.id);
              const isActive = activePane === paneId;
              const isSecondary = isSplitView && effectiveSecondaryId === plugin.id;
              const isVisiblePane = isActive || isSecondary;
              const paneStyle: React.CSSProperties | undefined = isSplitView
                ? isActive
                  ? { left: 0, width: `${splitPrefs.ratio * 100}%`, right: 'auto' }
                  : isSecondary
                    ? {
                        left: `${splitPrefs.ratio * 100}%`,
                        width: `${(1 - splitPrefs.ratio) * 100}%`,
                        right: 'auto'
                      }
                    : undefined
                : undefined;

              return (
                <ErrorBoundary key={`persisted-pane-${plugin.id}`}>
                  <section
                    className={`plugin-page ${isVisiblePane ? '' : 'pane-hidden'}`}
                    role="tabpanel"
                    aria-hidden={!isVisiblePane}
                    style={paneStyle}
                  >
                    {isActive &&
                      createPortal(
                        <button
                          type="button"
                          className="host-btn plugin-back-btn"
                          onClick={() => setActivePane('workspace')}
                          aria-label="Back to hub"
                          title="Back to hub"
                        >
                          <svg
                            className="plugin-back-icon"
                            viewBox="0 0 24 24"
                            aria-hidden="true"
                            focusable="false"
                          >
                            <path
                              d="M3 11.5L12 4l9 7.5"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                            <path
                              d="M6.5 10.5V20h11V10.5"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </button>,
                        document.body
                      )}
                    <PluginContainer
                      key={`persisted-${plugin.id}-${plugin.url}-${plugin.revision}`}
                      pluginId={plugin.id}
                      sourceUrl={plugin.url}
                      styleMode={plugin.styleMode}
                      preferStoredCode={storedCodePluginIds.includes(plugin.id)}
                      visible={isVisiblePane}
                      mode="fullpage"
                      onReady={(loadedPlugin) =>
                        upsertInstalledPluginFromRuntime(loadedPlugin, plugin.url)
                      }
                    />
                  </section>
                </ErrorBoundary>
              );
            })}

            {isSplitView && (
              <div
                className="plugin-split-divider"
                style={{ left: `${splitPrefs.ratio * 100}%` }}
                onPointerDown={handleSplitPointerDown}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize split view"
              />
            )}
          </div>
        </section>
      )}

      {pendingInstall && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="install-consent-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPendingInstall(null);
          }}
        >
          <div className="modal-card">
            <h2 id="install-consent-title">安裝插件</h2>

            {pendingInstall.manifest ? (
              <>
                <p className="modal-meta">
                  <strong>{pendingInstall.manifest.name}</strong> · v
                  {pendingInstall.manifest.version}
                  <br />
                  <code>{pendingInstall.manifest.id}</code>
                </p>
                <p className="modal-meta">來源：{pendingInstall.url}</p>

                <h3>權限</h3>
                <ul className="modal-perms">
                  <li>
                    Storage：
                    {pendingInstall.manifest.permissions?.storage === false ? '不使用' : '使用'}
                  </li>
                  <li>
                    Events 發送：
                    {pendingInstall.manifest.permissions?.events?.emit?.join(', ') || '（無）'}
                  </li>
                  <li>
                    Events 接收：
                    {pendingInstall.manifest.permissions?.events?.on?.join(', ') || '（無）'}
                  </li>
                  <li>
                    Network：
                    {pendingInstall.manifest.permissions?.network?.join(', ') || '（無）'}
                  </li>
                </ul>
              </>
            ) : (
              <>
                <p className="modal-meta">{pendingInstall.url}</p>
                <div className="modal-warning">
                  此插件沒有提供 <code>orbit.plugin.json</code>，無法顯示權限。安裝後它將獲得完整存取權限。
                </div>
              </>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="host-btn"
                onClick={() => setPendingInstall(null)}
                disabled={isInstalling}
              >
                取消
              </button>
              <button
                type="button"
                className="host-btn modal-primary"
                onClick={() => void confirmInstall()}
                disabled={isInstalling}
              >
                {isInstalling ? '安裝中…' : '確認安裝'}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingBackupImport && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="backup-import-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !isImportingBackup) {
              setPendingBackupImport(null);
            }
          }}
        >
          <div className="modal-card">
            <h2 id="backup-import-title">匯入 IndexedDB 備份</h2>
            <p className="modal-meta">檔案：{pendingBackupImport.fileName}</p>

            <ul className="modal-perms">
              <li>Schema 版本：v{pendingBackupImport.summary.schemaVersion}</li>
              <li>Plugin 資料（kv）：{pendingBackupImport.summary.kvCount} 筆</li>
              <li>Plugin 程式碼：{pendingBackupImport.summary.pluginCodeCount} 筆</li>
              <li>
                檔案大小：{(pendingBackupImport.summary.sizeBytes / 1024).toFixed(1)} KB
              </li>
              <li>
                匯入模式：{importBackupMode === 'replace' ? 'Replace（清空後還原）' : 'Merge（只覆蓋重複 key）'}
              </li>
            </ul>

            {importBackupMode === 'replace' && (
              <div className="modal-warning">
                Replace 模式會先清空現有 IndexedDB 資料，再寫入備份內容。
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="host-btn"
                onClick={() => setPendingBackupImport(null)}
                disabled={isImportingBackup}
              >
                取消
              </button>
              <button
                type="button"
                className="host-btn modal-primary"
                onClick={() => void confirmBackupImport()}
                disabled={isImportingBackup}
              >
                {isImportingBackup ? '匯入中…' : '確認匯入'}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
