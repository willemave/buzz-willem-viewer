import { createByteLruCache } from "./composer-bridge.js";
import { loadBatchFilePatches, loadFilePatch, MAX_PATCH_BYTES } from "./git.js";

const DEFAULT_MAX_CONCURRENT = 3;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_FILES = 16;
const MAX_BATCH_PATCH_BYTES = 4 * MAX_PATCH_BYTES;

const FULL_HEX_RE = /^[0-9a-f]{40,64}$/i;

/** Only commit-to-commit SHA ranges (branch/range/commit) are immutable and safe to cache across file switches. */
export function isImmutableComparison(comparison) {
  const args = comparison?.refArgs;
  if (!Array.isArray(args)) return false;
  if (args.length === 1) return /^[0-9a-f]{40,64}\.\.\.?[0-9a-f]{40,64}$/i.test(args[0]);
  if (args.length === 2) return FULL_HEX_RE.test(args[0]) && FULL_HEX_RE.test(args[1]);
  return false;
}

function isBatchableFile(file) {
  return Boolean(
    file &&
      !file.untracked &&
      !file.binary &&
      !file.from &&
      (file.status === "modified" || file.status === "added" || file.status === "deleted"),
  );
}

function isBatchableJob(job) {
  return Boolean(job && job.batchEligible && !job.full && !job.priority && isBatchableFile(job.file));
}

function toPatchState(res) {
  if (res.binary) return { kind: "binary", patch: "", error: "" };
  if (res.truncated) {
    return {
      kind: "truncated",
      patch: res.patch || "",
      limitBytes: res.limitBytes,
      full: Boolean(res.full),
      error: "",
    };
  }
  const state = { kind: "ready", patch: res.patch || "", error: "" };
  if (typeof res.additions === "number") state.additions = res.additions;
  return state;
}

/**
 * Bounded per-comparison patch loader with microtask-coalesced batch git diffs,
 * AbortController cancellation, priority promotion, and immutable-range LRU caching.
 */
export function createPatchQueue({
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  onState,
  onBatchState,
  loadPatch = loadFilePatch,
} = {}) {
  const cache = createByteLruCache({
    maxEntries: MAX_CACHE_ENTRIES,
    maxTotalBytes: MAX_CACHE_BYTES,
  });

  const canBatchGit = loadPatch === loadFilePatch;
  let generation = 0;
  let activeComparison = null;
  let queue = [];
  const inFlight = new Map(); // path -> { abort() } | null (while queued)
  const loaded = new Set();
  const runningControllers = new Set();
  let runningCount = 0;
  let pumpScheduled = false;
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
    pumpScheduled = false;
  };

  const dispose = () => {
    disposed = true;
    reset(null);
  };

  const schedulePump = () => {
    if (pumpScheduled || disposed) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      pump();
    });
  };

  const emitUpdates = (updates) => {
    if (updates.length === 0) return;
    if (onBatchState) onBatchState(updates);
    else if (onState) for (const [filePath, nextState] of updates) onState(filePath, nextState);
  };

  const finishJob = (job, nextState, cacheable, updates) => {
    if (cacheable && nextState.kind === "ready") {
      cache.put(`${job.comparison.dir}|${job.comparison.refArgs[0]}|${job.file.path}`, nextState);
    }
    inFlight.delete(job.file.path);
    loaded.add(job.file.path);
    if (updates) updates.push([job.file.path, nextState]);
    else emitUpdates([[job.file.path, nextState]]);
  };

  // Single unified execution lifecycle for both 1-file and batched multi-file git diff jobs.
  const runJobs = (jobs) => {
    const first = jobs[0];
    const comparison = first.comparison;
    const jobGen = first.gen;
    const controller = new AbortController();
    const cancelledPaths = new Set();
    runningControllers.add(controller);
    runningCount++;

    for (const job of jobs) {
      inFlight.set(job.file.path, {
        abort: () => {
          cancelledPaths.add(job.file.path);
          if (cancelledPaths.size === jobs.length) controller.abort();
        },
      });
    }

    const cacheable = isImmutableComparison(comparison);
    const work =
      jobs.length === 1
        ? loadPatch(runtime.git, runtime.host, comparison, first.file, {
            full: Boolean(first.full),
            signal: controller.signal,
          }).then((res) => ({ patches: new Map([[first.file.path, res]]), fallbackPaths: new Set() }))
        : loadBatchFilePatches(
            runtime.git,
            comparison,
            jobs.map((job) => job.file),
            {
              limitBytes: Math.min(MAX_BATCH_PATCH_BYTES, MAX_PATCH_BYTES * jobs.length),
              signal: controller.signal,
            },
          );

    work
      .then(({ patches, fallbackPaths }) => {
        if (disposed || jobGen !== generation || controller.signal.aborted) return;
        const retryJobs = [];
        const updates = [];
        for (const job of jobs) {
          if (cancelledPaths.has(job.file.path)) continue;
          const res = patches.get(job.file.path);
          if (res) {
            finishJob(job, toPatchState(res), cacheable && !res.truncated, updates);
          } else if (fallbackPaths.has(job.file.path)) {
            // Route unresolved/truncated files once through the single-file loader (never re-batched).
            inFlight.set(job.file.path, null);
            retryJobs.push({ ...job, batchEligible: false });
          }
        }
        emitUpdates(updates);
        if (retryJobs.length > 0) queue.unshift(...retryJobs);
      })
      .catch((err) => {
        if (disposed || jobGen !== generation || controller.signal.aborted || err?.name === "AbortError") {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const updates = [];
        for (const job of jobs) {
          if (cancelledPaths.has(job.file.path)) continue;
          finishJob(job, { kind: "error", patch: "", error: message }, false, updates);
        }
        emitUpdates(updates);
      })
      .finally(() => {
        runningControllers.delete(controller);
        if (jobGen === generation) {
          runningCount = Math.max(0, runningCount - 1);
          if (!disposed) pump();
        }
      });
  };

  const pump = () => {
    if (disposed || !runtime.git || !activeComparison) return;
    while (runningCount < maxConcurrent && queue.length > 0) {
      const first = queue.shift();
      if (first.gen !== generation || first.comparison !== activeComparison) continue;

      const jobs = [first];
      if (canBatchGit && typeof runtime.git === "function" && isBatchableJob(first)) {
        while (jobs.length < MAX_BATCH_FILES && queue.length > 0) {
          const next = queue[0];
          if (next.gen !== generation || next.comparison !== activeComparison) {
            queue.shift();
            continue;
          }
          if (!isBatchableJob(next)) break;
          jobs.push(queue.shift());
        }
      }
      runJobs(jobs);
    }
  };

  const request = (file, { force = false, priority = false, full = false } = {}) => {
    if (disposed || !activeComparison || !runtime.git || !file?.path || file.binary) return;

    if (inFlight.has(file.path)) {
      if (priority) {
        const idx = queue.findIndex((job) => job.file.path === file.path && job.gen === generation);
        if (idx >= 0) {
          const [job] = queue.splice(idx, 1);
          job.priority = true;
          job.batchEligible = false;
          if (full) job.full = true;
          queue.unshift(job);
          pump();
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
        emitUpdates([[file.path, cached]]);
        return;
      }
    }

    inFlight.set(file.path, null);
    loaded.delete(file.path);
    emitUpdates([[file.path, { kind: "loading", patch: "", error: "" }]]);

    const job = {
      file,
      comparison: activeComparison,
      gen: generation,
      full: Boolean(full),
      priority: Boolean(priority),
      batchEligible: !priority && !full && isBatchableFile(file),
    };
    if (priority) queue.unshift(job);
    else queue.push(job);

    if (canBatchGit && job.batchEligible) schedulePump();
    else pump();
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
