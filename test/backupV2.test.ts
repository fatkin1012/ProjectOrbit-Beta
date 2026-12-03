import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  createStorageProxy,
  exportIndexedDbBackup,
  getPluginCode,
  importIndexedDbBackup,
  savePluginCode,
  summarizeIndexedDbBackup
} from '../src/core/storageManager';

function envelopeFor(pluginId: string, payload: unknown) {
  return {
    pluginId,
    version: '1.0.0',
    timestamp: Date.now(),
    type: 'PERSIST' as const,
    payload
  };
}

function makeBackup(
  schemaVersion: 1 | 2,
  stores: {
    kv?: Array<{ key: string; value: unknown }>;
    pluginCode?: Array<{ key: string; value: { code: string; updatedAt: number } }>;
  }
) {
  return {
    format: 'orbit-indexeddb-backup',
    schemaVersion,
    dbName: 'toolbox-host-db',
    dbVersion: schemaVersion,
    exportedAt: Date.now(),
    stores: {
      kv: stores.kv ?? [],
      pluginCode: stores.pluginCode ?? []
    }
  };
}

describe('backup v2', () => {
  it('exports schemaVersion 2', async () => {
    const backup = await exportIndexedDbBackup();
    expect(backup.schemaVersion).toBe(2);
    expect(backup.stores.kv).toBeInstanceOf(Array);
  });

  it('still imports a v1 backup', async () => {
    const backup = makeBackup(1, {
      kv: [
        {
          key: 'plugin:com.example.v1:note',
          value: envelopeFor('com.example.v1', { text: 'hello' })
        }
      ],
      pluginCode: [{ key: 'com.example.v1::url', value: { code: 'export default 1', updatedAt: 1 } }]
    });

    const result = await importIndexedDbBackup(backup, { mode: 'replace' });

    expect(result.kvCount).toBe(1);
    expect(result.codeCount).toBe(1);
    expect(await createStorageProxy('com.example.v1').get('note')).toEqual({ text: 'hello' });
    expect(await getPluginCode('com.example.v1::url')).toBe('export default 1');
  });

  it('merge keeps keys that are not present in the backup', async () => {
    const proxy = createStorageProxy('com.example.merge');
    await proxy.save('keep', { keep: true }, '1.0.0');
    await proxy.save('overwrite', { old: true }, '1.0.0');

    const backup = makeBackup(2, {
      kv: [
        {
          key: 'plugin:com.example.merge:overwrite',
          value: envelopeFor('com.example.merge', { old: false })
        },
        {
          key: 'plugin:com.example.merge:added',
          value: envelopeFor('com.example.merge', { added: true })
        }
      ]
    });

    await importIndexedDbBackup(backup, { mode: 'merge' });

    expect(await proxy.get('keep')).toEqual({ keep: true });
    expect(await proxy.get('overwrite')).toEqual({ old: false });
    expect(await proxy.get('added')).toEqual({ added: true });
  });

  it('replace clears keys missing from the backup', async () => {
    const proxy = createStorageProxy('com.example.replace');
    await proxy.save('gone', { gone: true }, '1.0.0');

    const backup = makeBackup(2, {
      kv: [
        {
          key: 'plugin:com.example.replace:fresh',
          value: envelopeFor('com.example.replace', { fresh: true })
        }
      ]
    });

    await importIndexedDbBackup(backup, { mode: 'replace' });

    expect(await proxy.get('gone')).toBeNull();
    expect(await proxy.get('fresh')).toEqual({ fresh: true });
  });

  it('rejects backups above the size limit', async () => {
    const backup = makeBackup(2, {
      kv: [
        {
          key: 'plugin:com.example.huge:a',
          value: envelopeFor('com.example.huge', { blob: 'x'.repeat(500) })
        }
      ]
    });

    await expect(importIndexedDbBackup(backup, { mode: 'replace', maxBytes: 50 })).rejects.toThrow(
      /too large/
    );
  });

  it('summarises a backup before import', async () => {
    await savePluginCode('com.example.summary::url', 'export default 1');

    const backup = makeBackup(2, {
      kv: [
        { key: 'plugin:com.example.summary:a', value: envelopeFor('com.example.summary', { a: 1 }) },
        { key: 'plugin:com.example.summary:b', value: envelopeFor('com.example.summary', { b: 2 }) }
      ],
      pluginCode: [{ key: 'com.example.summary::url', value: { code: 'x', updatedAt: 1 } }]
    });

    const summary = summarizeIndexedDbBackup(backup);
    expect(summary.schemaVersion).toBe(2);
    expect(summary.kvCount).toBe(2);
    expect(summary.pluginCodeCount).toBe(1);
    expect(summary.sizeBytes).toBeGreaterThan(0);
  });

  it('rejects an unsupported schema version', () => {
    const backup = makeBackup(2, {});
    const bad = { ...backup, schemaVersion: 99 };
    expect(() => summarizeIndexedDbBackup(bad)).toThrow(/Unsupported/);
  });
});
