export interface PluginPermissions {
  storage?: boolean;
  events?: {
    emit?: string[];
    on?: string[];
  };
  network?: string[];
}

export interface PluginManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  minHostVersion?: string;
  entry: string;
  permissions?: PluginPermissions;
  styleMode?: 'shadow' | 'legacy';
  ui?: {
    icon?: string;
    color?: string;
  };
}

export type ManifestValidation =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; errors: string[] };

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function manifestUrlFor(pluginUrl: string): string {
  return new URL('orbit.plugin.json', pluginUrl).toString();
}

export function validateManifest(raw: unknown): ManifestValidation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['manifest 必須是 JSON 物件'] };
  }

  const value = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (value.schemaVersion !== 1) {
    errors.push('schemaVersion 必須是 1');
  }

  if (typeof value.id !== 'string' || !ID_PATTERN.test(value.id)) {
    errors.push('id 必須符合 ^[a-z0-9][a-z0-9._-]{2,63}$');
  }

  if (typeof value.name !== 'string' || value.name.trim() === '') {
    errors.push('name 不可為空');
  }

  if (typeof value.version !== 'string' || !SEMVER_PATTERN.test(value.version)) {
    errors.push('version 必須是語意化版本（例如 1.0.0）');
  }

  if (
    value.minHostVersion !== undefined &&
    (typeof value.minHostVersion !== 'string' || !SEMVER_PATTERN.test(value.minHostVersion))
  ) {
    errors.push('minHostVersion 格式不正確');
  }

  if (typeof value.entry !== 'string' || !isSafeRelativePath(value.entry)) {
    errors.push('entry 必須是安全的相對檔名');
  }

  if (value.styleMode !== undefined && value.styleMode !== 'shadow' && value.styleMode !== 'legacy') {
    errors.push('styleMode 只能是 shadow 或 legacy');
  }

  if (value.permissions !== undefined) {
    errors.push(...validatePermissions(value.permissions));
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, manifest: value as unknown as PluginManifest };
}

export async function fetchManifest(
  pluginUrl: string,
  signal?: AbortSignal
): Promise<{ manifest: PluginManifest | null; error?: string }> {
  let url: string;
  try {
    url = manifestUrlFor(pluginUrl);
  } catch {
    return { manifest: null, error: '插件 URL 無效，無法定位 manifest' };
  }

  let response: Response;
  try {
    response = await fetch(url, { signal, cache: 'no-store' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return { manifest: null, error: `無法讀取 manifest：${toMessage(error)}` };
  }

  if (response.status === 404) {
    return { manifest: null };
  }

  if (!response.ok) {
    return { manifest: null, error: `無法讀取 manifest（HTTP ${response.status}）` };
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { manifest: null, error: 'manifest 不是有效 JSON' };
  }

  const result = validateManifest(raw);
  if (!result.ok) {
    return { manifest: null, error: result.errors.join('；') };
  }

  return { manifest: result.manifest };
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);

  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }

  // A prerelease version is lower than the release version.
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === '') return 1;
  if (right.prerelease === '') return -1;
  return left.prerelease > right.prerelease ? 1 : -1;
}

export function satisfiesMinHost(hostVersion: string, minHostVersion?: string): boolean {
  if (!minHostVersion) return true;
  return compareSemver(hostVersion, minHostVersion) >= 0;
}

function parseSemver(version: string) {
  const [core, prerelease = ''] = version.split('-', 2);
  const [major = 0, minor = 0, patch = 0] = core.split('.').map((part) => Number(part) || 0);
  return { major, minor, patch, prerelease };
}

function isSafeRelativePath(value: string): boolean {
  if (!value || value.trim() === '') return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (value.includes('://')) return false;
  if (value.includes('\\')) return false;
  return !value.split('/').includes('..');
}

function validatePermissions(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return ['permissions 必須是物件'];
  }

  const permissions = raw as Record<string, unknown>;
  const errors: string[] = [];

  if (permissions.storage !== undefined && typeof permissions.storage !== 'boolean') {
    errors.push('permissions.storage 必須是 boolean');
  }

  if (permissions.network !== undefined) {
    if (!Array.isArray(permissions.network) || !permissions.network.every((item) => typeof item === 'string')) {
      errors.push('permissions.network 必須是字串陣列');
    }
  }

  if (permissions.events !== undefined) {
    if (!permissions.events || typeof permissions.events !== 'object' || Array.isArray(permissions.events)) {
      errors.push('permissions.events 必須是物件');
    } else {
      const events = permissions.events as Record<string, unknown>;
      for (const key of ['emit', 'on'] as const) {
        if (
          events[key] !== undefined &&
          (!Array.isArray(events[key]) || !(events[key] as unknown[]).every((item) => typeof item === 'string'))
        ) {
          errors.push(`permissions.events.${key} 必須是字串陣列`);
        }
      }
    }
  }

  return errors;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
