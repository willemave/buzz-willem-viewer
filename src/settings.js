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
  return Array.isArray(value)
    ? value
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter((item) => item.length > 0 && !item.includes("\0"))
        .slice(0, 40)
    : [];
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
    reset() {
      return save(DEFAULT_SETTINGS);
    },
  };
}
