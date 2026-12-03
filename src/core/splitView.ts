export interface SplitPrefs {
  enabled: boolean;
  secondaryId: string | null;
  ratio: number;
}

export const DEFAULT_SPLIT_PREFS: SplitPrefs = {
  enabled: false,
  secondaryId: null,
  ratio: 0.5
};

export const SPLIT_MIN_RATIO = 0.2;
export const SPLIT_MAX_RATIO = 0.8;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) {
    return DEFAULT_SPLIT_PREFS.ratio;
  }

  return Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, ratio));
}

export function normalizeSplitPrefs(raw: string | null): SplitPrefs {
  if (!raw) {
    return { ...DEFAULT_SPLIT_PREFS };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<SplitPrefs> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_SPLIT_PREFS };
    }

    return {
      enabled: parsed.enabled === true,
      secondaryId: typeof parsed.secondaryId === 'string' && parsed.secondaryId.trim()
        ? parsed.secondaryId
        : null,
      ratio: typeof parsed.ratio === 'number' ? clampSplitRatio(parsed.ratio) : DEFAULT_SPLIT_PREFS.ratio
    };
  } catch {
    return { ...DEFAULT_SPLIT_PREFS };
  }
}

/** Pick a secondary plugin that differs from the primary. */
export function pickSecondaryPlugin(
  openTabs: ReadonlyArray<string>,
  primaryId: string | null,
  currentSecondaryId: string | null
): string | null {
  if (currentSecondaryId && currentSecondaryId !== primaryId && openTabs.includes(currentSecondaryId)) {
    return currentSecondaryId;
  }

  return openTabs.find((id) => id !== primaryId) ?? null;
}
