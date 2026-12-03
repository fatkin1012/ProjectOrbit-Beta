import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { IDataEnvelope, IStorageMigration, IStorageProxy, IStorageRecord } from '@toolbox/sdk';
import type { PluginPermissions } from './manifest';

interface ToolboxDBSchema extends DBSchema {
  kv: {
    key: string;
    value: IDataEnvelope<unknown>;
  };
  pluginCode: {
    key: string;
    value: PluginCodeRecord;
  };
  grants: {
    key: string;
    value: PluginGrantRecord;
  };
}

interface BackupStoreEntry<K, V> {
  key: K;
  value: V;
}

export interface IndexedDbBackupV1 {
  format: 'orbit-indexeddb-backup';
  schemaVersion: 1;
  dbName: string;
  dbVersion: number;
  exportedAt: number;
  stores: {
    kv: Array<BackupStoreEntry<string, IDataEnvelope<unknown>>>;
    pluginCode: Array<BackupStoreEntry<string, { code: string; updatedAt: number }>>;
  };
}

export interface IndexedDbBackupV2 {
  format: 'orbit-indexeddb-backup';
  schemaVersion: 2;
  dbName: string;
  dbVersion: number;
  exportedAt: number;
  stores: {
    kv: Array<BackupStoreEntry<string, IDataEnvelope<unknown>>>;
    pluginCode: Array<BackupStoreEntry<string, { code: string; updatedAt: number }>>;
  };
}

export type IndexedDbBackup = IndexedDbBackupV1 | IndexedDbBackupV2;

export interface BackupSummary {
  schemaVersion: number;
  kvCount: number;
  pluginCodeCount: number;
  sizeBytes: number;
}

export const BACKUP_MAX_BYTES = 200 * 1024 * 1024;

export interface PluginCodeVersion {
  code: string;
  fetchedAt: number;
  hash: string;
}

export interface PluginCodeRecord {
  code: string;
  updatedAt: number;
  current?: PluginCodeVersion;
  previous?: PluginCodeVersion;
}

export interface PluginCodeVersions {
  current: PluginCodeVersion | null;
  previous: PluginCodeVersion | null;
}

function hashPluginCode(code: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < code.length; index += 1) {
    hash ^= code.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16);
}

/** Normalise legacy { code, updatedAt } records into versioned form. */
function normalizeCodeRecord(record: PluginCodeRecord): PluginCodeVersions {
  const current =
    record.current ??
    (record.code
      ? { code: record.code, fetchedAt: record.updatedAt, hash: hashPluginCode(record.code) }
      : null);

  return {
    current,
    previous: record.previous ?? null
  };
}

export interface StorageAuditRecord {
  ts: number;
  pluginId: string;
  op: 'get' | 'save';
  key: string;
  ok: boolean;
  detail?: string;
}

const DB_NAME = 'toolbox-host-db';
const DB_VERSION = 2;
const KV_STORE = 'kv';
const CODE_STORE = 'pluginCode';
const GRANTS_STORE = 'grants';
const STORAGE_AUDIT_LOG_KEY = 'orbit-hub.storage-audit';
const STORAGE_AUDIT_MAX = 200;
const KEY_SIZE_WARN_BYTES = 2 * 1024 * 1024;
const PLUGIN_SIZE_WARN_BYTES = 50 * 1024 * 1024;

function estimateEnvelopeBytes(envelope: IDataEnvelope<unknown>): number {
  try {
    return JSON.stringify(envelope)?.length ?? 0;
  } catch {
    return 0;
  }
}

async function warnIfQuotaExceeded(
  pluginId: string,
  key: string,
  keyBytes: number
): Promise<void> {
  if (keyBytes > KEY_SIZE_WARN_BYTES) {
    console.warn(
      `[Storage] Plugin ${pluginId} key "${key}" is ${keyBytes} bytes, above the 2MB advisory limit.`
    );
  }

  try {
    const db = await getDb();
    const keys = await db.getAllKeys(KV_STORE);
    const prefix = `plugin:${pluginId}:`;
    let total = 0;

    for (const storageKey of keys) {
      if (!String(storageKey).startsWith(prefix)) {
        continue;
      }

      const envelope = await db.get(KV_STORE, storageKey as string);
      if (envelope) {
        total += estimateEnvelopeBytes(envelope);
      }
    }

    if (total > PLUGIN_SIZE_WARN_BYTES) {
      console.warn(
        `[Storage] Plugin ${pluginId} uses ~${total} bytes across its keys, above the 50MB advisory limit.`
      );
    }
  } catch (error) {
    console.warn(`[Storage] Failed to estimate usage for ${pluginId}`, error);
  }
}

export interface PluginGrantRecord {
  pluginId: string;
  url: string;
  grantedAt: number;
  legacy: boolean;
  permissions: PluginPermissions;
  revokedAt?: number;
}

let dbPromise: Promise<IDBPDatabase<ToolboxDBSchema>> | null = null;
let dbInitialized = false;

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB<ToolboxDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(KV_STORE)) {
          db.createObjectStore(KV_STORE);
        }

        if (!db.objectStoreNames.contains(CODE_STORE)) {
          db.createObjectStore(CODE_STORE);
        }

        if (!db.objectStoreNames.contains(GRANTS_STORE)) {
          db.createObjectStore(GRANTS_STORE);
        }
      }
    });
  }

  return dbPromise;
}

// Ensure database is initialized and ready before plugins use storage
export async function ensureStorageReady(): Promise<boolean> {
  try {
    const db = await getDb();
    // Test the DB is working by checking object store names
    if (!db.objectStoreNames.contains(KV_STORE)) {
      throw new Error('KV_STORE object store not found');
    }
    dbInitialized = true;
    console.info('[Storage] Database initialization successful');
    return true;
  } catch (error) {
    console.error('[Storage] Database initialization failed', error);
    dbInitialized = false;
    return false;
  }
}

function buildStorageKey(pluginId: string, key: string): string {
  return `plugin:${pluginId}:${key}`;
}

function assertValidKey(key: string): void {
  if (!key.trim()) {
    throw new Error('Storage key cannot be empty.');
  }
}

function assertValidVersion(version: string): void {
  if (typeof version !== 'string' || !version.trim()) {
    throw new Error('Version cannot be empty.');
  }
}

function normalizeVersion(version: unknown): string {
  if (typeof version === 'string' && version.trim()) {
    return version;
  }

  return '0.0.0';
}

function assertSerializable(payload: unknown): void {
  try {
    JSON.stringify(payload);
  } catch {
    throw new Error('Payload must be JSON-serializable.');
  }
}

function assertEnvelope<T>(envelope: IDataEnvelope<T>, expectedPluginId: string): void {
  if (envelope.type !== 'PERSIST') {
    throw new Error('Envelope type must be PERSIST.');
  }

  if (envelope.pluginId !== expectedPluginId) {
    throw new Error('Envelope pluginId mismatch.');
  }

  if (typeof envelope.timestamp !== 'number' || Number.isNaN(envelope.timestamp)) {
    throw new Error('Envelope timestamp is invalid.');
  }

  assertValidVersion(envelope.version);
}

function extractEnvelopePayload<T>(envelope: IDataEnvelope<unknown>): {
  ok: boolean;
  payload: T | null;
  migratedFromLegacyData: boolean;
} {
  if ('payload' in envelope) {
    const payload = (envelope as IDataEnvelope<T>).payload;

    if (payload === undefined) {
      return { ok: false, payload: null, migratedFromLegacyData: false };
    }

    return { ok: true, payload, migratedFromLegacyData: false };
  }

  const legacyEnvelope = envelope as IDataEnvelope<unknown> & { data?: unknown };
  if ('data' in legacyEnvelope) {
    return {
      ok: true,
      payload: legacyEnvelope.data as T,
      migratedFromLegacyData: true
    };
  }

  return { ok: false, payload: null, migratedFromLegacyData: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function assertIndexedDbBackup(raw: unknown): asserts raw is IndexedDbBackup {
  if (!isRecord(raw)) {
    throw new Error('Backup payload must be a JSON object.');
  }

  if (
    raw.format !== 'orbit-indexeddb-backup' ||
    (raw.schemaVersion !== 1 && raw.schemaVersion !== 2)
  ) {
    throw new Error('Unsupported backup format or schema version.');
  }

  if (!isRecord(raw.stores)) {
    throw new Error('Backup stores are missing.');
  }

  if (!Array.isArray(raw.stores.kv) || !Array.isArray(raw.stores.pluginCode)) {
    throw new Error('Backup store data is invalid.');
  }

  for (const entry of raw.stores.kv) {
    if (!isRecord(entry) || typeof entry.key !== 'string' || !isRecord(entry.value)) {
      throw new Error('Backup kv store entries are invalid.');
    }
  }

  for (const entry of raw.stores.pluginCode) {
    if (
      !isRecord(entry) ||
      typeof entry.key !== 'string' ||
      !isRecord(entry.value) ||
      typeof entry.value.code !== 'string' ||
      typeof entry.value.updatedAt !== 'number'
    ) {
      throw new Error('Backup pluginCode store entries are invalid.');
    }
  }
}

function appendStorageAudit(record: StorageAuditRecord): void {
  try {
    const raw = localStorage.getItem(STORAGE_AUDIT_LOG_KEY);
    const current = raw ? (JSON.parse(raw) as StorageAuditRecord[]) : [];
    const next = [record, ...current].slice(0, STORAGE_AUDIT_MAX);
    localStorage.setItem(STORAGE_AUDIT_LOG_KEY, JSON.stringify(next));
  } catch {
    // swallow audit failures to avoid breaking storage operations
  }
}

export function getStorageAuditRecords(pluginId?: string): StorageAuditRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_AUDIT_LOG_KEY);
    if (!raw) {
      return [];
    }

    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    const filtered = parsed.filter(
      (item): item is StorageAuditRecord =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as StorageAuditRecord).ts === 'number' &&
        typeof (item as StorageAuditRecord).pluginId === 'string' &&
        ((item as StorageAuditRecord).op === 'get' || (item as StorageAuditRecord).op === 'save') &&
        typeof (item as StorageAuditRecord).key === 'string' &&
        typeof (item as StorageAuditRecord).ok === 'boolean'
    );

    if (!pluginId) {
      return filtered;
    }

    return filtered.filter((item) => item.pluginId === pluginId);
  } catch {
    return [];
  }
}

export function clearStorageAuditRecords(): void {
  localStorage.removeItem(STORAGE_AUDIT_LOG_KEY);
}

export async function runStorageProbe(pluginId: string): Promise<{ ok: boolean; message: string }> {
  if (!pluginId.trim()) {
    return { ok: false, message: 'Plugin id is empty.' };
  }

  try {
    const proxy = createStorageProxy(pluginId);
    const probeKey = '__host_probe__';
    const payload = { at: Date.now(), source: 'orbit-hub-probe' };

    await proxy.save(probeKey, payload, '0.0.0');
    const result = await proxy.get<typeof payload>(probeKey);
    const ok = Boolean(result && result.source === payload.source);

    return {
      ok,
      message: ok
        ? 'Probe succeeded. IndexedDB write/read is working.'
        : 'Probe write/read mismatch. Check plugin key usage and payload shape.'
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown probe error.';
    return { ok: false, message: `Probe failed: ${message}` };
  }
}

export function createStorageProxy(pluginId: string): IStorageProxy {
  if (!pluginId.trim()) {
    throw new Error('pluginId cannot be empty when creating a storage proxy.');
  }

  return {
    async get<T>(key: string): Promise<T | null> {
      assertValidKey(key);

      try {
        const db = await getDb();
        const storageKey = buildStorageKey(pluginId, key);
        const envelope = await db.get(KV_STORE, storageKey);

        if (!envelope) {
          appendStorageAudit({ ts: Date.now(), pluginId, op: 'get', key, ok: true, detail: 'MISS' });
          return null;
        }

        try {
          assertEnvelope(envelope, pluginId);
        } catch (error) {
          console.warn(`[Storage] Invalid envelope for ${storageKey}`, error);
          appendStorageAudit({
            ts: Date.now(),
            pluginId,
            op: 'get',
            key,
            ok: false,
            detail: 'Invalid envelope'
          });
          return null;
        }

        const payloadResult = extractEnvelopePayload<T>(envelope);
        if (!payloadResult.ok) {
          appendStorageAudit({
            ts: Date.now(),
            pluginId,
            op: 'get',
            key,
            ok: false,
            detail: 'Envelope has no payload'
          });
          return null;
        }

        if (payloadResult.migratedFromLegacyData) {
          // Normalize old envelope shape that used "data" instead of "payload".
          const migratedEnvelope: IDataEnvelope<T> = {
            pluginId,
            version: normalizeVersion(envelope.version),
            timestamp: typeof envelope.timestamp === 'number' ? envelope.timestamp : Date.now(),
            type: 'PERSIST',
            payload: payloadResult.payload as T
          };

          void db.put(KV_STORE, migratedEnvelope as IDataEnvelope<unknown>, storageKey);
        }

        appendStorageAudit({
          ts: Date.now(),
          pluginId,
          op: 'get',
          key,
          ok: true,
          detail: payloadResult.migratedFromLegacyData ? 'HIT (migrated legacy)' : 'HIT'
        });

        console.info(`[Storage] Get successful for ${pluginId}/${key}`, { 
          dataSize: JSON.stringify(payloadResult.payload).length,
          storageKey 
        });

        return payloadResult.payload;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error(`[Storage] Get failed for ${pluginId}/${key}`, { error: errorMsg });
        appendStorageAudit({
          ts: Date.now(),
          pluginId,
          op: 'get',
          key,
          ok: false,
          detail: `Error: ${errorMsg.slice(0, 100)}`
        });
        return null;
      }
    },

    async save<T>(key: string, payload: T, version: string): Promise<void> {
      assertValidKey(key);
      assertSerializable(payload);

      const normalizedVersion = normalizeVersion(version);

      if (normalizedVersion !== version) {
        console.warn(
          `[Storage] Plugin ${pluginId} did not provide a valid version while saving key "${key}". ` +
            'Falling back to "0.0.0".'
        );
      }

      assertValidVersion(normalizedVersion);

      const envelope: IDataEnvelope<T> = {
        pluginId,
        version: normalizedVersion,
        timestamp: Date.now(),
        type: 'PERSIST',
        payload
      };

      const storageKey = buildStorageKey(pluginId, key);
      try {
        const db = await getDb();
        await db.put(KV_STORE, envelope as IDataEnvelope<unknown>, storageKey);
        appendStorageAudit({ ts: Date.now(), pluginId, op: 'save', key, ok: true });
        console.info(`[Storage] Save successful for ${pluginId}/${key}`, { 
          dataSize: JSON.stringify(envelope).length,
          storageKey
        });
        void warnIfQuotaExceeded(pluginId, key, estimateEnvelopeBytes(envelope));
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        console.error(`[Storage] Save failed for ${pluginId}/${key}`, { error: errorMsg, storageKey });
        appendStorageAudit({ 
          ts: Date.now(), 
          pluginId, 
          op: 'save', 
          key, 
          ok: false,
          detail: `Error: ${errorMsg.slice(0, 100)}`
        });
        throw error;
      }
    },

    async getRecord<T>(key: string): Promise<IStorageRecord<T> | null> {
      assertValidKey(key);

      try {
        const db = await getDb();
        const storageKey = buildStorageKey(pluginId, key);
        const envelope = await db.get(KV_STORE, storageKey);

        if (!envelope) {
          appendStorageAudit({
            ts: Date.now(),
            pluginId,
            op: 'get',
            key,
            ok: true,
            detail: 'MISS (record)'
          });
          return null;
        }

        try {
          assertEnvelope(envelope, pluginId);
        } catch (error) {
          console.warn(`[Storage] Invalid envelope for ${storageKey}`, error);
          return null;
        }

        const payloadResult = extractEnvelopePayload<T>(envelope);
        if (!payloadResult.ok) {
          return null;
        }

        if (payloadResult.migratedFromLegacyData) {
          const migratedEnvelope: IDataEnvelope<T> = {
            pluginId,
            version: normalizeVersion(envelope.version),
            timestamp: typeof envelope.timestamp === 'number' ? envelope.timestamp : Date.now(),
            type: 'PERSIST',
            payload: payloadResult.payload as T
          };
          void db.put(KV_STORE, migratedEnvelope as IDataEnvelope<unknown>, storageKey);
        }

        return {
          payload: payloadResult.payload as T,
          version: normalizeVersion(envelope.version),
          updatedAt:
            typeof envelope.timestamp === 'number' ? envelope.timestamp : Date.now()
        };
      } catch (error) {
        console.error(`[Storage] GetRecord failed for ${pluginId}/${key}`, error);
        return null;
      }
    },

    async migrate<T>(key: string, migration: IStorageMigration<T>): Promise<boolean> {
      assertValidKey(key);

      if (!migration || typeof migration.fn !== 'function') {
        throw new Error('Migration function is required.');
      }

      assertValidVersion(migration.from);
      assertValidVersion(migration.to);

      const current = await this.getRecord<T>(key);
      if (!current) {
        return false;
      }

      if (current.version !== migration.from) {
        return false;
      }

      const nextPayload = await migration.fn(current.payload);
      await this.save(key, nextPayload, migration.to);
      appendStorageAudit({
        ts: Date.now(),
        pluginId,
        op: 'save',
        key,
        ok: true,
        detail: `MIGRATED ${migration.from} -> ${migration.to}`
      });

      return true;
    }
  };
}

export async function savePluginCode(id: string, jsCodeString: string): Promise<void> {
  if (!id.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  if (!jsCodeString.trim()) {
    throw new Error('Plugin code cannot be empty.');
  }

  const db = await getDb();
  const existing = await db.get(CODE_STORE, id);
  const versions = existing ? normalizeCodeRecord(existing) : { current: null, previous: null };
  const nextHash = hashPluginCode(jsCodeString);

  // Re-loading identical code must not push the good version out of `previous`.
  if (versions.current?.hash === nextHash) {
    if (existing && existing.code !== jsCodeString) {
      await db.put(CODE_STORE, { ...existing, code: jsCodeString }, id);
    }
    return;
  }

  const record: PluginCodeRecord = {
    code: jsCodeString,
    updatedAt: Date.now(),
    current: { code: jsCodeString, fetchedAt: Date.now(), hash: nextHash },
    previous: versions.current ?? undefined
  };

  await db.put(CODE_STORE, record, id);
}

export async function getPluginCode(id: string): Promise<string | null> {
  if (!id.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  const db = await getDb();
  const record = await db.get(CODE_STORE, id);
  return record?.code ?? null;
}

export async function getPluginCodeVersions(id: string): Promise<PluginCodeVersions> {
  if (!id.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  const db = await getDb();
  const record = await db.get(CODE_STORE, id);
  if (!record) {
    return { current: null, previous: null };
  }

  return normalizeCodeRecord(record);
}

/**
 * Swap current and previous code. Returns false when there is no previous
 * version to fall back to.
 */
export async function rollbackPluginCode(id: string): Promise<boolean> {
  if (!id.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  const db = await getDb();
  const record = await db.get(CODE_STORE, id);
  if (!record) {
    return false;
  }

  const versions = normalizeCodeRecord(record);
  if (!versions.current || !versions.previous) {
    return false;
  }

  const next: PluginCodeRecord = {
    code: versions.previous.code,
    updatedAt: Date.now(),
    current: versions.previous,
    previous: versions.current
  };

  await db.put(CODE_STORE, next, id);
  return true;
}

export async function clearPluginCodeCache(): Promise<number> {
  const db = await getDb();
  const keys = await db.getAllKeys(CODE_STORE);

  if (keys.length === 0) {
    return 0;
  }

  const tx = db.transaction(CODE_STORE, 'readwrite');
  for (const key of keys) {
    await tx.store.delete(key);
  }

  await tx.done;
  return keys.length;
}

export async function getPluginGrantRecord(pluginId: string): Promise<PluginGrantRecord | null> {
  if (!pluginId.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  const db = await getDb();
  return (await db.get(GRANTS_STORE, pluginId)) ?? null;
}

export async function putPluginGrantRecord(record: PluginGrantRecord): Promise<void> {
  if (!record.pluginId.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  const db = await getDb();
  await db.put(GRANTS_STORE, record, record.pluginId);
}

export async function deletePluginGrantRecord(pluginId: string): Promise<void> {
  if (!pluginId.trim()) {
    throw new Error('Plugin id cannot be empty.');
  }

  const db = await getDb();
  await db.delete(GRANTS_STORE, pluginId);
}

export async function listPluginGrantRecords(): Promise<PluginGrantRecord[]> {
  const db = await getDb();
  return await db.getAll(GRANTS_STORE);
}

export async function clearPluginGrantRecords(): Promise<number> {
  const db = await getDb();
  const keys = await db.getAllKeys(GRANTS_STORE);

  if (keys.length === 0) {
    return 0;
  }

  const tx = db.transaction(GRANTS_STORE, 'readwrite');
  for (const key of keys) {
    await tx.store.delete(key);
  }

  await tx.done;
  return keys.length;
}

export async function exportIndexedDbBackup(): Promise<IndexedDbBackupV2> {
  const db = await getDb();
  const tx = db.transaction([KV_STORE, CODE_STORE], 'readonly');

  const kvStore = tx.objectStore(KV_STORE);
  const [kvKeys, kvValues] = await Promise.all([kvStore.getAllKeys(), kvStore.getAll()]);

  const codeStore = tx.objectStore(CODE_STORE);
  const [codeKeys, codeValues] = await Promise.all([codeStore.getAllKeys(), codeStore.getAll()]);

  await tx.done;

  const kv = kvKeys.map((key, index) => ({
    key: String(key),
    value: kvValues[index]
  }));

  const pluginCode = codeKeys.map((key, index) => ({
    key: String(key),
    value: codeValues[index]
  }));

  return {
    format: 'orbit-indexeddb-backup',
    schemaVersion: 2,
    dbName: DB_NAME,
    dbVersion: DB_VERSION,
    exportedAt: Date.now(),
    stores: {
      kv,
      pluginCode
    }
  };
}

function estimateBackupBytes(raw: unknown): number {
  try {
    return JSON.stringify(raw)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function summarizeIndexedDbBackup(raw: unknown): BackupSummary {
  assertIndexedDbBackup(raw);

  return {
    schemaVersion: raw.schemaVersion,
    kvCount: raw.stores.kv.length,
    pluginCodeCount: raw.stores.pluginCode.length,
    sizeBytes: estimateBackupBytes(raw)
  };
}

export interface ImportBackupOptions {
  mode?: 'replace' | 'merge';
  /** Test/embedding override for the 200MB guard. */
  maxBytes?: number;
}

export async function importIndexedDbBackup(
  raw: unknown,
  options?: ImportBackupOptions
): Promise<{ kvCount: number; codeCount: number; mode: 'replace' | 'merge' }> {
  assertIndexedDbBackup(raw);

  const mode = options?.mode ?? 'replace';
  const maxBytes = options?.maxBytes ?? BACKUP_MAX_BYTES;
  const sizeBytes = estimateBackupBytes(raw);

  if (sizeBytes > maxBytes) {
    throw new Error(
      `Backup is too large (${sizeBytes} bytes; limit ${maxBytes} bytes). Import rejected.`
    );
  }

  const db = await getDb();
  const tx = db.transaction([KV_STORE, CODE_STORE], 'readwrite');

  if (mode === 'replace') {
    await tx.objectStore(KV_STORE).clear();
    await tx.objectStore(CODE_STORE).clear();
  }

  for (const entry of raw.stores.kv) {
    await tx.objectStore(KV_STORE).put(entry.value, entry.key);
  }

  for (const entry of raw.stores.pluginCode) {
    await tx.objectStore(CODE_STORE).put(entry.value, entry.key);
  }

  await tx.done;

  return {
    kvCount: raw.stores.kv.length,
    codeCount: raw.stores.pluginCode.length,
    mode
  };
}
