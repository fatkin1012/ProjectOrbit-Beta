import type { PluginManifest, PluginPermissions } from './manifest';
import { normalizePluginSourceUrl } from './pluginLoader';
import {
  deletePluginGrantRecord,
  getPluginGrantRecord,
  listPluginGrantRecords,
  putPluginGrantRecord,
  type PluginGrantRecord
} from './storageManager';

export type PluginGrant = PluginGrantRecord;

export interface ResolvedPermissions {
  storage: boolean;
  events: {
    emit: string[];
    on: string[];
  };
  network: string[];
}

/**
 * Legacy plugins (no manifest) have no declared permissions, so they keep the
 * pre-v0.4 behaviour of full access. The install consent UI must warn about it.
 */
export const LEGACY_FULL_PERMISSIONS: ResolvedPermissions = {
  storage: true,
  events: { emit: ['orbit.*'], on: ['orbit.*'] },
  network: []
};

const DEFAULT_MANIFEST_PERMISSIONS: ResolvedPermissions = {
  storage: true,
  events: { emit: [], on: [] },
  network: []
};

/**
 * Manifest plugins default to storage access unless they explicitly opt out,
 * because v0.3 plugins relied on storage and most manifests omit the flag.
 */
export function resolveManifestPermissions(manifest: PluginManifest | null): ResolvedPermissions {
  if (!manifest) {
    return LEGACY_FULL_PERMISSIONS;
  }

  return {
    storage: manifest.permissions?.storage !== false,
    events: {
      emit: manifest.permissions?.events?.emit ?? [],
      on: manifest.permissions?.events?.on ?? []
    },
    network: manifest.permissions?.network ?? []
  };
}

function toRecordPermissions(permissions: ResolvedPermissions): PluginPermissions {
  return {
    storage: permissions.storage,
    events: {
      emit: [...permissions.events.emit],
      on: [...permissions.events.on]
    },
    network: [...permissions.network]
  };
}

export function isGrantActive(grant: PluginGrant | null | undefined): grant is PluginGrant {
  return Boolean(grant) && typeof grant?.revokedAt !== 'number';
}

export interface IdConflictResult {
  conflict: boolean;
  existingUrl?: string;
}

/**
 * A plugin id may only be reused by the same source URL. Re-installing from the
 * same URL is an update and is allowed; a different URL must not take over the
 * id's storage namespace.
 */
export function checkPluginIdConflict(
  installed: ReadonlyArray<{ id: string; url: string }>,
  candidate: { id: string; url: string }
): IdConflictResult {
  const existing = installed.find((plugin) => plugin.id === candidate.id);
  if (!existing) {
    return { conflict: false };
  }

  const candidateUrl = normalizePluginSourceUrl(candidate.url);
  const existingUrl = normalizePluginSourceUrl(existing.url);
  if (candidateUrl === existingUrl) {
    return { conflict: false };
  }

  return { conflict: true, existingUrl: existing.url };
}

export async function getGrant(pluginId: string): Promise<PluginGrant | null> {
  return await getPluginGrantRecord(pluginId);
}

export async function listGrants(): Promise<PluginGrant[]> {
  return await listPluginGrantRecords();
}

export interface GrantInput {
  pluginId: string;
  url: string;
  legacy: boolean;
  permissions: ResolvedPermissions;
}

export async function saveGrant(input: GrantInput): Promise<PluginGrant> {
  const record: PluginGrantRecord = {
    pluginId: input.pluginId,
    url: normalizePluginSourceUrl(input.url),
    grantedAt: Date.now(),
    legacy: input.legacy,
    permissions: toRecordPermissions(input.permissions)
  };

  await putPluginGrantRecord(record);
  return record;
}

/**
 * Revoking keeps the record (with revokedAt) so the host can tell "never
 * granted" from "explicitly revoked" and does not silently re-grant on restart.
 */
export async function revokeGrant(pluginId: string): Promise<PluginGrant | null> {
  const existing = await getPluginGrantRecord(pluginId);
  if (!existing) {
    return null;
  }

  const revoked: PluginGrantRecord = { ...existing, revokedAt: Date.now() };
  await putPluginGrantRecord(revoked);
  return revoked;
}

export async function deleteGrant(pluginId: string): Promise<void> {
  await deletePluginGrantRecord(pluginId);
}

/**
 * Backfill a grant for plugins installed before grants existed. If a record
 * already exists (active or revoked) it is left untouched so an explicit
 * revoke survives restarts.
 */
export async function ensureGrantForInstalled(
  pluginId: string,
  url: string,
  legacy: boolean
): Promise<PluginGrant> {
  const existing = await getPluginGrantRecord(pluginId);
  if (existing) {
    return existing;
  }

  return await saveGrant({
    pluginId,
    url,
    legacy,
    permissions: legacy ? LEGACY_FULL_PERMISSIONS : DEFAULT_MANIFEST_PERMISSIONS
  });
}
