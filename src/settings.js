export const SETTINGS_KEY = "buzz-willem-viewer.settings.v1";
export const MAX_EXTRA_ROOTS = 40;
export const MAX_APPROVED_ROOTS = 200;

export const DEFAULT_SETTINGS = Object.freeze({
  openWebLinksInViewer: true,
  systemBrowserHosts: ["blockcell.sqprod.co"],
  openLocalLinksInViewer: true,
  openBacktickTargets: true,
  addAgentDiffInstructions: true,
  showChatPatchButtons: true,
  defaultDiffStyle: "auto", // "auto" | "unified" | "split"
  extraRoots: [],
  approvedRoots: [],
});

function sameStringArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function cleanRoots(value, maxCount) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes("\0") || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxCount) break;
  }
  return out;
}

function normalizeBrowserHost(entry) {
  if (typeof entry !== "string") return "";
  const pattern = entry.trim().replace(/\.$/, "");
  const wildcard = pattern.startsWith("*.");
  const name = wildcard ? pattern.slice(2) : pattern;
  if (!name || /[\s/\\@?#%*]/.test(name)) return "";
  if (name.includes(":") && !(name.startsWith("[") && name.endsWith("]"))) return "";
  try {
    const { hostname } = new URL(`https://${name}`);
    return wildcard ? `*.${hostname}` : hostname;
  } catch {
    return "";
  }
}

export function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const style =
    input.defaultDiffStyle === "unified" || input.defaultDiffStyle === "split"
      ? input.defaultDiffStyle
      : "auto";
  const extraRoots = cleanRoots(input.extraRoots, MAX_EXTRA_ROOTS);
  const approvedRoots = cleanRoots(input.approvedRoots, MAX_APPROVED_ROOTS);
  const hosts = Array.isArray(input.systemBrowserHosts) ? input.systemBrowserHosts : DEFAULT_SETTINGS.systemBrowserHosts;
  const systemBrowserHosts = [...new Set(hosts.map(normalizeBrowserHost).filter(Boolean))];
  return {
    systemBrowserHosts,
    openWebLinksInViewer:
      typeof input.openWebLinksInViewer === "boolean"
        ? input.openWebLinksInViewer
        : DEFAULT_SETTINGS.openWebLinksInViewer,
    openLocalLinksInViewer:
      typeof input.openLocalLinksInViewer === "boolean"
        ? input.openLocalLinksInViewer
        : DEFAULT_SETTINGS.openLocalLinksInViewer,
    openBacktickTargets:
      typeof input.openBacktickTargets === "boolean"
        ? input.openBacktickTargets
        : DEFAULT_SETTINGS.openBacktickTargets,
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
    const normalized = normalizeSettings(next);
    // Preserve array references when unchanged so open panels don't reload on unrelated settings changes.
    if (sameStringArray(normalized.systemBrowserHosts, current.systemBrowserHosts)) {
      normalized.systemBrowserHosts = current.systemBrowserHosts;
    }
    if (sameStringArray(normalized.extraRoots, current.extraRoots)) {
      normalized.extraRoots = current.extraRoots;
    }
    if (sameStringArray(normalized.approvedRoots, current.approvedRoots)) {
      normalized.approvedRoots = current.approvedRoots;
    }
    current = normalized;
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
    /** Approves a folder the person opened a link into; false when it can't be added. */
    autoApprove(root) {
      const trimmed = typeof root === "string" ? root.trim() : "";
      if (!trimmed || current.approvedRoots.includes(trimmed)) return false;
      return this.approveRoot(trimmed).ok === true;
    },
    approveRoot(root) {
      const trimmed = typeof root === "string" ? root.trim() : "";
      if (!trimmed || trimmed.includes("\0")) {
        return { ok: false, error: "Invalid folder path." };
      }
      if (current.approvedRoots.includes(trimmed)) {
        return { ok: true, settings: current };
      }
      if (current.approvedRoots.length >= MAX_APPROVED_ROOTS) {
        return {
          ok: false,
          error: `Approved folder limit (${MAX_APPROVED_ROOTS}) reached. Revoke unused folders under Settings → Plugins → Willem Viewer before adding another.`,
        };
      }
      return { ok: true, settings: save({ ...current, approvedRoots: [...current.approvedRoots, trimmed] }) };
    },
    reset() {
      return save(DEFAULT_SETTINGS);
    },
  };
}
