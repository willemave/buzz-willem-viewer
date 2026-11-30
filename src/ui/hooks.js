import { writeClipboard } from "../composer-bridge.js";

/** Uses React 19 useDeferredValue so typing stays responsive without timer lag. */
export function useDeferredFilter(React, value) {
  const trimmed = String(value || "").trim();
  return typeof React.useDeferredValue === "function" ? React.useDeferredValue(trimmed) : trimmed;
}

const NOOP_SUBSCRIBE = () => () => {};

/** Subscribes a panel to viewer settings with a single hook instead of repeating store boilerplate. */
export function useViewerSettings(React, settingsStore) {
  return React.useSyncExternalStore(
    settingsStore.subscribe,
    settingsStore.snapshot,
    settingsStore.snapshot,
  );
}

/** Subscribes a panel to channel-folder updates for one channel. */
export function useChannelFoldersVersion(React, channelFolders, channelId) {
  return React.useSyncExternalStore(
    channelFolders ? channelFolders.subscribe : NOOP_SUBSCRIBE,
    () => (channelFolders ? channelFolders.versionFor(channelId) : 0),
    () => 0,
  );
}

/** Shared clipboard write with temporary "copied" feedback and unmount-safe timer cleanup. */
export function useCopyFeedback(React, timeoutMs = 1600) {
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = React.useCallback(
    async (host, text) => {
      if (!text) return false;
      const ok = await writeClipboard(host, text);
      if (!ok || !mountedRef.current) return false;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, timeoutMs);
      return true;
    },
    [timeoutMs],
  );

  const reset = React.useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(false);
  }, []);

  return [copied, copy, reset];
}
