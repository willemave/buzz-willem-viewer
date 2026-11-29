export const SETTINGS_KEY = "buzz-willem-viewer.settings.v1";

export const DEFAULT_SETTINGS = Object.freeze({
  openWebLinksInViewer: true,
  openLocalLinksInViewer: true,
  addAgentDiffInstructions: true,
  showChatPatchButtons: true,
  defaultDiffStyle: "auto", // "auto" | "unified" | "split"
  extraRoots: [],
  approvedRoots: [],
});

function cleanRoots(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes("\0") || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 40) break;
  }
  return out;
}

export function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const style =
    input.defaultDiffStyle === "unified" || input.defaultDiffStyle === "split"
      ? input.defaultDiffStyle
      : "auto";
  const extraRoots = cleanRoots(input.extraRoots);
  const approvedRoots = cleanRoots(input.approvedRoots);
  return {
    openWebLinksInViewer:
      typeof input.openWebLinksInViewer === "boolean"
        ? input.openWebLinksInViewer
        : DEFAULT_SETTINGS.openWebLinksInViewer,
    openLocalLinksInViewer:
      typeof input.openLocalLinksInViewer === "boolean"
        ? input.openLocalLinksInViewer
        : DEFAULT_SETTINGS.openLocalLinksInViewer,
    addAgentDiffInstructions:
      typeof input.addAgentDiffInstructions === "boolean"
        ? input.addAgentDiffInstructions
        : DEFAULT_SETTINGS.addAgentDiffInstructions,
    showChatPatchButtons:
      typeof input.showChatPatchButtons === "boolean"
        ? input.showChatPatchButtons
        : DEFAULT_SETTINGS.showChatPatchButtons,
    defaultDiffStyle: style,
    extraRoots,
    approvedRoots,
  };
}

export function createSettingsStore(storage = typeof localStorage !== "undefined" ? localStorage : undefined) {
  let current = load();
  const listeners = new Set();

  function load() {
    if (!storage) return { ...DEFAULT_SETTINGS };
    try {
      const raw = storage.getItem(SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return normalizeSettings(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function save(next) {
    current = normalizeSettings(next);
    if (storage) {
      try {
        storage.setItem(SETTINGS_KEY, JSON.stringify(current));
      } catch {
        // Storage unavailable or full; keep in-memory state.
      }
    }
    for (const listener of listeners) listener();
    return current;
  }

  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(patch) {
      return save({ ...current, ...patch });
    },
    approveRoot(root) {
      if (!root) return current;
      return save({ ...current, approvedRoots: [...current.approvedRoots, root] });
    },
    reset() {
      return save(DEFAULT_SETTINGS);
    },
  };
}
