import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  getPluginCode,
  getPluginCodeVersions,
  rollbackPluginCode,
  savePluginCode
} from '../src/core/storageManager';

describe('plugin code versions', () => {
  it('keeps the old code as previous when the code changes', async () => {
    const id = 'com.example.code-change::https://cdn.example.com/plugin.js';

    await savePluginCode(id, 'export default "v1";');
    await savePluginCode(id, 'export default "v2";');

    const versions = await getPluginCodeVersions(id);
    expect(versions.current?.code).toContain('v2');
    expect(versions.previous?.code).toContain('v1');
    expect(await getPluginCode(id)).toContain('v2');
  });

  it('does not rotate previous when the same code is saved again', async () => {
    const id = 'com.example.code-same::https://cdn.example.com/plugin.js';

    await savePluginCode(id, 'export default "v1";');
    await savePluginCode(id, 'export default "v2";');
    await savePluginCode(id, 'export default "v2";');

    const versions = await getPluginCodeVersions(id);
    expect(versions.current?.code).toContain('v2');
    expect(versions.previous?.code).toContain('v1');
  });

  it('rolls back to the previous version', async () => {
    const id = 'com.example.code-rollback::https://cdn.example.com/plugin.js';

    await savePluginCode(id, 'export default "v1";');
    await savePluginCode(id, 'export default "v2";');

    expect(await rollbackPluginCode(id)).toBe(true);
    const versions = await getPluginCodeVersions(id);
    expect(versions.current?.code).toContain('v1');
    expect(versions.previous?.code).toContain('v2');
    expect(await getPluginCode(id)).toContain('v1');
  });

  it('returns false when there is no previous version', async () => {
    const id = 'com.example.code-single::https://cdn.example.com/plugin.js';

    await savePluginCode(id, 'export default "only";');

    expect(await rollbackPluginCode(id)).toBe(false);
    expect((await getPluginCodeVersions(id)).current?.code).toContain('only');
  });

  it('returns empty versions for an unknown cache key', async () => {
    const versions = await getPluginCodeVersions('com.example.code-missing::url');
    expect(versions.current).toBeNull();
    expect(versions.previous).toBeNull();
  });
});
