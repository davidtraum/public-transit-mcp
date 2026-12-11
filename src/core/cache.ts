import type { ProviderContext } from "./provider";

/**
 * Small caching helpers for Workers.
 *
 * - `layered`: memory (per isolate) → Workers KV (optional, global) → Cache API
 *   (per location) → loader. Used for large, slowly changing data such as the
 *   station index.
 * - `memo`: short-lived in-memory memoisation for cheap lookups.
 * - `cached`: `memo` plus the Cache API, for upstream responses (e.g. Transitous).
 */

interface MemoryEntry {
  expires: number;
  value: unknown;
}

const memory = new Map<string, MemoryEntry>();
const memoEntries = new Map<string, MemoryEntry>();
const inflight = new Map<string, Promise<unknown>>();
const MAX_MEMO_ENTRIES = 500;

export interface LayeredCacheOptions {
  key: string;
  ttlSeconds: number;
  kv?: KVNamespace;
  ctx: ProviderContext;
}

function edgeCache(): Cache | undefined {
  const storage = (globalThis as { caches?: CacheStorage & { default?: Cache } }).caches;
  return storage?.default;
}

function cacheRequest(key: string): Request {
  return new Request(`https://public-transit-mcp.internal/cache/${encodeURIComponent(key)}`);
}

export async function layered<TStored, TValue>(
  options: LayeredCacheOptions,
  load: () => Promise<TStored>,
  decode: (stored: TStored) => TValue,
): Promise<TValue> {
  const { key, ttlSeconds } = options;
  const hit = memory.get(key);
  if (hit && hit.expires > Date.now()) return hit.value as TValue;

  const pending = inflight.get(key);
  if (pending) return pending as Promise<TValue>;

  const promise = (async () => {
    const remember = (stored: TStored): TValue => {
      const value = decode(stored);
      memory.set(key, { expires: Date.now() + ttlSeconds * 1000, value });
      return value;
    };

    if (options.kv) {
      try {
        const stored = await options.kv.get<TStored>(key, "json");
        if (stored) return remember(stored);
      } catch {
        // KV unavailable – fall through
      }
    }

    const cache = edgeCache();
    const request = cacheRequest(key);
    if (cache) {
      try {
        const response = await cache.match(request);
        if (response) return remember((await response.json()) as TStored);
      } catch {
        // Cache API unavailable (e.g. some preview environments) – fall through
      }
    }

    const stored = await load();
    const value = remember(stored);
    const body = JSON.stringify(stored);
    options.ctx.waitUntil(
      Promise.allSettled([
        options.kv?.put(key, body, { expirationTtl: Math.max(60, ttlSeconds) }),
        cache?.put(
          request,
          new Response(body, {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": `public, max-age=${ttlSeconds}`,
            },
          }),
        ),
      ]),
    );
    return value;
  })().finally(() => inflight.delete(key));

  inflight.set(key, promise);
  return promise;
}

/** Returns a value from the in-memory layer without loading it. */
export function peek<T>(key: string): T | undefined {
  const hit = memory.get(key);
  return hit && hit.expires > Date.now() ? (hit.value as T) : undefined;
}

export async function memo<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  const hit = memoEntries.get(key);
  if (hit && hit.expires > Date.now()) return hit.value as T;
  const value = await load();
  if (memoEntries.size >= MAX_MEMO_ENTRIES) {
    // Drop the oldest entry (Map preserves insertion order).
    const oldest = memoEntries.keys().next().value;
    if (oldest !== undefined) memoEntries.delete(oldest);
  }
  memoEntries.set(key, { expires: Date.now() + ttlSeconds * 1000, value });
  return value;
}

/**
 * Memoises a JSON-serialisable value in memory (bounded, per isolate) and in
 * the Cache API (per location, shared by all isolates there). Meant for
 * upstream API responses that many requests may share, e.g. geocoding results.
 */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  ctx: ProviderContext,
  load: () => Promise<T>,
): Promise<T> {
  return memo(key, ttlSeconds, async () => {
    const cache = edgeCache();
    const request = cacheRequest(key);
    if (cache) {
      try {
        const response = await cache.match(request);
        if (response) return (await response.json()) as T;
      } catch {
        // Cache API unavailable – fall through
      }
    }
    const value = await load();
    if (cache) {
      ctx.waitUntil(
        cache
          .put(
            request,
            new Response(JSON.stringify(value), {
              headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttlSeconds}` },
            }),
          )
          .catch(() => undefined),
      );
    }
    return value;
  });
}

/** For tests. */
export function clearMemoryCache(): void {
  memory.clear();
  memoEntries.clear();
  inflight.clear();
}
