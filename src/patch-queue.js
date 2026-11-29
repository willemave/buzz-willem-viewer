import { createByteLruCache } from "./composer-bridge.js";
import { loadFilePatch } from "./git.js";

const DEFAULT_MAX_CONCURRENT = 3;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;

/** Only commit-to-commit SHA ranges (branch/range) are immutable and safe to cache across file switches. */
export function isImmutableComparison(comparison) {
  return (
    comparison?.refArgs?.length === 1 &&
    /^[0-9a-f]{40,64}\.\.\.?[0-9a-f]{40,64}$/i.test(comparison.refArgs[0])
  );
}

/**
 * Bounded per-comparison patch loader with AbortController cancellation, priority promotion,
 * and cross-refresh LRU caching for immutable commit ranges.
 */
export function createPatchQueue({ maxConcurrent = DEFAULT_MAX_CONCURRENT, onState, loadPatch = loadFilePatch } = {}) {
  const cache = createByteLruCache({
    maxEntries: MAX_CACHE_ENTRIES,
    maxTotalBytes: MAX_CACHE_BYTES,
  });

  let generation = 0;
  let activeComparison = null;
  let queue = [];
  const inFlight = new Map(); // path -> AbortController (only while running or queued)
  const loaded = new Set();
  const runningControllers = new Set();
  let runningCount = 0;
  let runtime = { git: null, host: null };
  let disposed = false;

  const setRuntime = (git, host) => {
    runtime = { git, host };
  };

  const reset = (nextComparison = null) => {
    generation++;
    activeComparison = nextComparison;
    queue = [];
    for (const ctrl of runningControllers) ctrl.abort();
    runningControllers.clear();
    inFlight.clear();
    loaded.clear();
    runningCount = 0;
  };

  const dispose = () => {
    disposed = true;
    reset(null);
  };

  const pump = () => {
    if (disposed || !runtime.git || !activeComparison) return;
    while (runningCount < maxConcurrent && queue.length > 0) {
      const job = queue.shift();
      if (job.gen !== generation || job.comparison !== activeComparison) continue;

      const controller = new AbortController();
      runningControllers.add(controller);
      inFlight.set(job.file.path, controller);
      runningCount++;

      const cacheable = isImmutableComparison(job.comparison);
      const cacheKey = cacheable ? `${job.comparison.dir}|${job.comparison.refArgs[0]}|${job.file.path}` : "";

      loadPatch(runtime.git, runtime.host, job.comparison, job.file, {
        full: Boolean(job.full),
        signal: controller.signal,
      })
        .then((res) => {
          if (disposed || job.gen !== generation || controller.signal.aborted) return;
          const nextState = res.binary
            ? { kind: "binary", patch: "", error: "" }
            : res.truncated
              ? {
                  kind: "truncated",
                  patch: res.patch || "",
                  limitBytes: res.limitBytes,
                  full: Boolean(res.full),
                  error: "",
                }
              : { kind: "ready", patch: res.patch || "", error: "" };
          if (cacheable && !res.truncated) cache.put(cacheKey, nextState);
          inFlight.delete(job.file.path);
          loaded.add(job.file.path);
          onState?.(job.file.path, nextState);
        })
        .catch((err) => {
          if (disposed || job.gen !== generation || controller.signal.aborted || err?.name === "AbortError") {
            return;
          }
          inFlight.delete(job.file.path);
          loaded.add(job.file.path);
          onState?.(job.file.path, {
            kind: "error",
            patch: "",
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          runningControllers.delete(controller);
          if (job.gen === generation) {
            runningCount = Math.max(0, runningCount - 1);
            if (!disposed) pump();
          }
        });
    }
  };

  const request = (file, { force = false, priority = false, full = false } = {}) => {
    if (disposed || !activeComparison || !runtime.git || !file?.path || file.binary) return;

    if (inFlight.has(file.path)) {
      if (priority) {
        const idx = queue.findIndex((job) => job.file.path === file.path && job.gen === generation);
        if (idx > 0) {
          const [job] = queue.splice(idx, 1);
          if (full) job.full = true;
          queue.unshift(job);
        }
      }
      return;
    }
    if (!force && loaded.has(file.path)) return;

    const cacheable = isImmutableComparison(activeComparison);
    const cacheKey = cacheable ? `${activeComparison.dir}|${activeComparison.refArgs[0]}|${file.path}` : "";
    if (!force && cacheable) {
      const cached = cache.get(cacheKey);
      if (cached) {
        loaded.add(file.path);
        onState?.(file.path, cached);
        return;
      }
    }

    inFlight.set(file.path, null);
    loaded.delete(file.path);
    onState?.(file.path, { kind: "loading", patch: "", error: "" });

    const job = { file, comparison: activeComparison, gen: generation, full: Boolean(full) };
    if (priority) queue.unshift(job);
    else queue.push(job);
    pump();
  };

  const cancel = (paths) => {
    if (!paths || paths.length === 0) return [];
    const drop = new Set(paths);
    const cancelledPaths = [];
    queue = queue.filter((job) => {
      if (!drop.has(job.file.path)) return true;
      inFlight.delete(job.file.path);
      cancelledPaths.push(job.file.path);
      return false;
    });
    for (const p of drop) {
      const ctrl = inFlight.get(p);
      if (ctrl) {
        ctrl.abort();
        inFlight.delete(p);
        cancelledPaths.push(p);
      }
    }
    return cancelledPaths;
  };

  return { setRuntime, reset, dispose, request, cancel };
}
