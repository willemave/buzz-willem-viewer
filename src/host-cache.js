/** Share an in-flight host lookup and briefly reuse successful results on the same host. */
export function createHostLookupCache(ttlMs, maxEntries) {
  const byHost = new WeakMap();
  return (host, key, load) => {
    let cache = byHost.get(host);
    if (!cache) {
      cache = new Map();
      byHost.set(host, cache);
    }
    const hit = cache.get(key);
    if (hit && Date.now() < hit.expires) return hit.promise;

    const entry = { expires: Infinity };
    entry.promise = Promise.resolve().then(load).then((value) => {
      // An empty directory resolution can become valid as soon as the file is created.
      entry.expires = value ? Date.now() + ttlMs : 0;
      return value;
    }, (error) => {
      entry.expires = 0;
      throw error;
    });
    cache.set(key, entry);
    if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return entry.promise;
  };
}
