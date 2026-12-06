import { extractMessageFileHints } from "./composer-bridge.js";
import { discoverChannelRoots, getWorkspaceFolders } from "./git.js";
import { resolveGitHubNumber } from "./inline-links.js";
import { existingDirectory, openFolderInFinder, resolveDirCached } from "./safe-fs.js";
import {
  buildFileTarget,
  isAbsoluteLocalPath,
  isBrowsableWebUrl,
  isPathInsideRoot,
  parseViewerTarget,
  resolveInsideRoot,
} from "./targets.js";

/**
 * Enriches a relative file target using clues from the same message:
 * - upgrades an ambiguous bare filename (e.g. `service.pb.go`) when the same message
 *   contains a unique longer path ending with `/service.pb.go`;
 * - attaches a soft `hintRef` when the message contains a known `viewer://...?ref=wt_...` link.
 */
export function enrichFileTargetFromMessage(target, parsed, messageContent, repoRegistry) {
  if (!parsed || (parsed.kind !== "file" && parsed.kind !== "diff-file")) return target;
  if (!messageContent || parsed.ref || parsed.root || isAbsoluteLocalPath(parsed.path)) return target;
  const { refs, paths } = extractMessageFileHints(messageContent);
  let nextPath = parsed.path;
  if (!nextPath.includes("/") && paths.length > 0) {
    const suffix = "/" + nextPath;
    const matches = paths.filter((p) => p.endsWith(suffix));
    if (matches.length === 1) nextPath = matches[0];
  }
  let hintRef = parsed.hintRef || "";
  if (!hintRef && refs.length > 0 && repoRegistry?.lookup) {
    hintRef = refs.find((ref) => Boolean(repoRegistry.lookup(ref))) || "";
  }
  if (nextPath === parsed.path && !hintRef) return target;
  return buildFileTarget({
    path: nextPath,
    hintRef: hintRef || undefined,
    line: parsed.line,
    endLine: parsed.endLine,
  });
}

export function externalLinkProps(href) {
  return { href, target: "_blank", rel: "noopener noreferrer", "data-bwv-external": "" };
}

function openExternal(url) {
  // Buzz's desktop opener handles an ordinary _blank click on a connected anchor.
  const link = document.createElement("a");
  Object.assign(link, { href: url, target: "_blank", rel: "noopener noreferrer" });
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function matchingFolders(host, relativePath, roots) {
  const matches = new Set();
  for (const root of new Set(roots)) {
    const canonical = await resolveDirCached(host, root, { allowMissing: true });
    const path = canonical && resolveInsideRoot(canonical, relativePath);
    const dir = path && await existingDirectory(host, path);
    if (dir && isPathInsideRoot(dir, canonical)) matches.add(dir);
    if (matches.size > 1) break;
  }
  return [...matches];
}

async function linkedFolder(parsed, options) {
  const { host, ctx, repoRegistry, repoIndex, channelId, channelFolders, extraRoots } = options;
  if (!host?.resolveDirectory || !host.spawn) return "";
  if (isAbsoluteLocalPath(parsed.path)) return existingDirectory(host, parsed.path);

  // Explicit checkout links must never fall through to another checkout.
  if (parsed.ref || parsed.root) {
    const root = parsed.ref
      ? repoRegistry.lookup(parsed.ref) || (await discoverChannelRoots({ ...options, requestedRef: parsed.ref })).matchedRefDir
      : parsed.root;
    return root && (await matchingFolders(host, parsed.path, [root]))[0];
  }
  const canvas = await getWorkspaceFolders(ctx, channelId, extraRoots);
  const remembered = channelFolders.entries(channelId).filter(entry => entry.trusted).map(entry => entry.path);
  const direct = [...canvas, ...remembered];
  const matches = await matchingFolders(host, parsed.path, direct);
  if (matches.length) return matches.length === 1 ? matches[0] : "";
  if (repoIndex.lookup(channelId)?.hasFile(parsed.path)) return "";

  const { roots } = await discoverChannelRoots(options);
  const remaining = roots.map(root => root.dir).filter(dir => !direct.includes(dir));
  const others = await matchingFolders(host, parsed.path, remaining);
  return others.length === 1 ? others[0] : "";
}

export function linkTitle(kind, label, external = false) {
  if (kind === "commit") {
    return external || isBrowsableWebUrl(label)
      ? `View commit ${label} · ⌘-click to open on GitHub`
      : `View commit ${label}`;
  }
  if (kind === "browser") return `Open ${label} · ⌘-click to open in your browser`;
  if (kind === "file" || kind === "diff-file") return `Open ${label} · ⌘-click a folder to open it in Finder`;
  return `Open ${label}`;
}

const ENHANCED = "code.bwv-inline-code-link, a.bwv-inline-path";
const HOST_ANCHORS = "a.bwv-local-link, a[data-bwv-external]";

/** Buzz owns Markdown, panel selection and ordinary anchor clicks. Intercept only viewer gestures. */
export function installViewerLinkActivation({ bindings, runtime, github, settingsStore, ...workspace }) {
  let activation = 0;
  function supersede(event) {
    if (event.key === "Escape" || ((!event.key || event.key === "Enter" || event.key === " ") &&
        event.target?.closest?.('a, button, [role="button"], [role="tab"], [role="link"]'))) activation++;
  }

  async function activate(event, keyboard = false) {
    if (event.defaultPrevented || (!keyboard && event.button !== 0)) return;
    const command = !keyboard && event.metaKey;
    const element = event.target?.closest?.(keyboard ? "code.bwv-inline-code-link" : ENHANCED + ", " + HOST_ANCHORS);
    if (!element || element.closest('[inert], [hidden], [aria-hidden="true"], [aria-disabled="true"]')) return;
    if (!keyboard && element.ownerDocument.getSelection()?.isCollapsed === false) return;
    const binding = bindings.get(element);
    const target = binding?.target || element.getAttribute("href");
    if (!target) return;
    const row = bindings.get(element.closest("[data-message-id]"));
    const channelId = binding?.channelId || row?.channelId;
    const parsed = parseViewerTarget(target);
    const enrichedTarget =
      row?.messageContent
        ? enrichFileTargetFromMessage(target, parsed, row.messageContent, workspace.repoRegistry)
        : target;
    const hostEnriched = !binding && !command && enrichedTarget !== target && Boolean(row?.open);
    if (!binding && !command && !hostEnriched) return;

    const externalUrl = parsed?.kind === "browser" || parsed?.kind === "commit" ? parsed.url : "";
    const web = Boolean(externalUrl && isBrowsableWebUrl(externalUrl));
    const folder = command && !parsed?.line && (parsed?.kind === "file" || parsed?.kind === "diff-file");
    if (!binding && !hostEnriched && !web && !folder) return;
    if (web && !keyboard && !command && event.altKey) return;
    const external = web && !keyboard && (command || event.shiftKey || event.ctrlKey);
    event.preventDefault();
    event.stopPropagation();

    const ticket = activation;
    const session = runtime();
    const active = () => ticket === activation && session === runtime() && element.isConnected &&
      !element.closest('[inert], [hidden], [aria-hidden="true"]') &&
      (binding ? bindings.get(element)?.target === binding.target && bindings.get(element)?.channelId === channelId
        : element.getAttribute("href") === target && bindings.get(element.closest("[data-message-id]")) === row);

    if (external) return openExternal(externalUrl);
    let destination = enrichedTarget;
    if (binding?.numberedReference && binding.canOpen?.(target) !== false) {
      destination = await resolveGitHubNumber(target, github(), session.host);
      if (!active()) return;
    }
    if (folder) {
      try {
        const directory = await linkedFolder(parsed, {
          ...workspace, ...session, ...settingsStore.snapshot(), channelId,
        });
        if (!active()) return;
        if (directory) {
          await openFolderInFinder(session.host, directory);
          return;
        }
      } catch {
        // Missing directory, unavailable Finder or declined grant: use the ordinary file route.
      }
      if (!active()) return;
    }
    // A host Markdown file link owns its unavailable notice and ordinary click fallback.
    if (!binding && !hostEnriched) return element.click();
    const open = binding?.open || row?.open;
    if ((!open || open(destination) === false) && isBrowsableWebUrl(destination)) openExternal(destination);
  }

  const click = event => { supersede(event); void activate(event); };
  const keydown = event => {
    supersede(event);
    if (event.key === "Enter" || event.key === " ") void activate(event, true);
  };
  document.addEventListener("click", click, true);
  document.addEventListener("keydown", keydown, true);
  return () => {
    activation++;
    document.removeEventListener("click", click, true);
    document.removeEventListener("keydown", keydown, true);
  };
}
