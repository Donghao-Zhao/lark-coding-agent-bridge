import type { LarkChannelOptions } from '@larksuite/channel';

/** SDK 0.6.0 uses a process-global seen-message cache keyed only by message
 * ID, even across apps. Keep the SDK's token cache local to this channel and
 * let the post-policy ledger own IM deduplication. */
export function createOrcaSdkCache(): NonNullable<LarkChannelOptions['cache']> {
  const values = new Map<string, { value: unknown; expires?: number }>();
  const keyFor = (namespace: string | undefined, key: string | Symbol) => JSON.stringify([namespace, String(key)]);
  return {
    async get(key, options) {
      const id = keyFor(options?.namespace, key);
      const entry = values.get(id);
      if (!entry?.expires || entry.expires > Date.now()) return entry?.value;
      values.delete(id);
    },
    async set(key, value, expires, options) {
      if (options?.namespace !== 'channel:seen') values.set(keyFor(options?.namespace, key), { value, expires });
      return true;
    },
  };
}
