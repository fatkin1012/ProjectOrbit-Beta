export const MAX_MOUNTED_TABS = 6;

export interface TabCandidate {
  id: string;
  lastOpenedAt: number;
}

export function normalizeOpenTabs(raw: string | null): string[] {
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }

    return result;
  } catch {
    return [];
  }
}

export interface AddTabResult {
  tabs: string[];
  evictedId?: string;
}

/**
 * Add a tab while keeping at most `limit` mounted. When full, the least
 * recently opened tab is evicted (LRU).
 */
export function addTab(
  openTabs: ReadonlyArray<string>,
  id: string,
  installed: ReadonlyArray<TabCandidate>,
  limit = MAX_MOUNTED_TABS
): AddTabResult {
  if (openTabs.includes(id)) {
    return { tabs: [...openTabs] };
  }

  const next = [...openTabs];
  let evictedId: string | undefined;

  if (next.length >= limit) {
    const ranked = next
      .map((tabId) => ({
        id: tabId,
        lastOpenedAt: installed.find((plugin) => plugin.id === tabId)?.lastOpenedAt ?? 0
      }))
      .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt);

    evictedId = ranked[0]?.id;
    if (evictedId) {
      const index = next.indexOf(evictedId);
      if (index >= 0) {
        next.splice(index, 1);
      }
    }
  }

  next.push(id);
  return { tabs: next, evictedId };
}

export function removeTab(openTabs: ReadonlyArray<string>, id: string): string[] {
  return openTabs.filter((tabId) => tabId !== id);
}

/** Drop tabs for plugins that are no longer installed. */
export function pruneTabs(
  openTabs: ReadonlyArray<string>,
  installed: ReadonlyArray<{ id: string }>
): string[] {
  const installedIds = new Set(installed.map((plugin) => plugin.id));
  return openTabs.filter((id) => installedIds.has(id));
}
