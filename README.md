# Buzz Willem Viewer (`buzz-willem-viewer`)

One resizable side-panel viewer for Buzz that combines a **Pierre worktree diff viewer**, **native Wry browser**, **universal local file viewer**, **Markdown link decoration**, and **docked comment-to-chat**.

## Features

1. **Side-panel Diff Viewer (`@pierre/diffs` 1.6.4 + Shiki JS)**
   - Discovers every Git repository and linked worktree from the active chat's workspace Canvas (plus optional extra roots in Settings).
   - Compare **Working tree** (staged + unstaged + untracked), **Staged**, **Unstaged**, **Branch vs merge-base**, or **Compare refs**.
   - Opens diff sets shown in chat: both agent-emitted `[View diff](viewer://diff?...)` links and ```diff / ```patch fences in messages via a one-click **View diff** button.
   - Opens GitHub commit URLs (`https://github.com/<owner>/<repo>/commit/<sha>` and PR commit URLs), `owner/repo@<sha>`, and commit SHAs in chat in the same Pierre diff viewer (local Git first, GitHub API fallback).
   - Narrow-first layout: defaults to **Unified** below 760 px and **Split** at 760 px+, with a searchable file drawer below 880 px and an auto-docked file rail at 880 px+.
   - Click any diff line number or gutter `+` button to comment on those lines directly into chat.
   - Diff links identify a Git worktree. Opening a link uses the current chat’s workspace folders, configured repositories, or a folder the user selects in the viewer.
   - Adds optional `ctx.agents.addInstructions` prompting agents to emit clickable diff and file links.

2. **Built-in Wry Browser (`ctx.browser.View`)**
   - Reuses Buzz's native macOS Tauri `wry` (`WKWebView`) with private storage, address bar, and navigation controls.
   - Registered as a catch-all at `order: 100` so Docs, GitHub, and specialized Buzz panels keep winning.
   - External HTTP links open in the system browser. Loopback HTTP links can open beside chat. Under **Willem Viewer → Sites to open in your system browser**, you can add a hostname or a wildcard such as `*.example.com`.

3. **Markdown Link Decoration & Universal File Viewer**
   - Decorates relative/local Markdown links (`[file](./src/app.ts#L10-L25)`), `file://` URLs, bare prose file paths, diff links, and web URLs so they open in the side viewer.
   - Resolves relative paths safely against canonical workspace/worktree roots (blocking `..` traversal and symlink escapes).
   - Built-in renderers for **Diff/Patch**, **Markdown** (`ctx.conversation.ui.Markdown`), **PDF** (`pdfjs-dist` canvas + selectable text), **Local HTML** (sandboxed static `srcDoc`), **Code** (Shiki highlighting + `#L` jumps + line comments), **JSON** (collapsible tree), **CSV/TSV** (filterable table), **Images/SVG**, **Video/Audio**, and a clean metadata card for unknown binaries. Eligible HTTPS and loopback HTTP links in chat can open in the **Wry browser**.

   - A viewable file uploaded to Buzz is Buzz's file card in the message's preview rail, and clicking it opens the file in the viewer. An attachment that points to an external HTTPS URL follows Buzz's link-opening rules instead. Needs Buzz 1.0.16 or later.

4. **Docked Comment-to-Chat**
   - Normal flex sibling docked below the Wry browser, diff, or file view so expanding the draft resizes the live Wry webview without hiding it.
   - Inserts formatted context blocks (URL, file/line, optional quote, comment) straight into the originating chat's live composer draft (with automatic clipboard fallback when closed).

## Opening links on macOS

| Link | Click | ⌘-click |
| --- | --- | --- |
| Folder | Show the folder in Buzz with an **Open in Finder** button | Open the folder in Finder |
| Web URL or GitHub reference | Use the matching Buzz panel or your browser settings | Open in the default browser |
| Local file, diff or Buzz attachment | Open its viewer | Open its viewer |

Relative folder links use the chat’s workspace. If more than one checkout matches, you can select the checkout in the viewer. A file link with a line number opens at that line.

## Try it in Buzz

Use Buzz 1.0.16 or newer. Add the repository root in Settings → Plugins → Manage plugins. Disable other viewers that register the same agent tool. To rebuild and test, run `pnpm install --frozen-lockfile` and `pnpm check` with Node 24.

## Using Willem Viewer with other plugins

Willem Viewer handles link clicks and keyboard activation in chat and registers a fallback web panel. Choose one handler for each kind of content in **Settings → Plugins**.

| If you use | Where the plugins overlap |
| --- | --- |
| File viewer (`md-reader`) | Both open file attachments, including Markdown and patches. Disable Willem Viewer to use File viewer’s line gutter and attachment cards, or disable File viewer to use Willem Viewer’s cards. |
| Changesets | Both show diffs. Leave Changesets enabled for its per-turn snapshots. Turn off **Show View diff button on chat patch blocks** in Willem Viewer if you prefer one patch action. |
| Local paths | Both handle paths in chat. Turn off Willem Viewer’s local-link and backtick settings to use Local paths, or disable Local paths to use Willem Viewer. |
| Link previews, Artifacts | Link previews adds cards and Artifacts indexes shared links and files. These can run alongside Willem Viewer. Turn off **Open web links in side browser** if you prefer the usual destination when you activate an ordinary web link. |

PDF.js and its worker ship as plain minified code in the single plugin module. The host parses that module on load. The first PDF preview initializes PDF.js and uses the bundled worker offline.

The viewer previews files from Buzz’s media proxy or a local blob. External HTTPS attachments are not fetched by the viewer: activating one from the message card follows your normal link routing (side browser when enabled, or system browser), and the viewer header’s **Open** button visits the URL in the system browser.

## Permissions

Approving `host.files` at installation lets Willem Viewer list the community’s repository folders, resolve existing directories and read local files that Buzz can access on your device. This grant covers files outside the workspace. When you open an absolute file link, the viewer can read that file without asking for separate folder approval.

For relative links and untracked diffs, the viewer checks that the resolved parent directory is inside the selected root. Before reading file contents, it checks that the last path component is a regular file. See [file resolution and reads](src/safe-fs.js) and [untracked diffs](src/git.js).

Buzz 1.0.10 shows three **Start env** rows. Expand a row to see its purpose: `git-read` reads local Git data, `open-local` opens a file or folder on macOS, and `github-reference` looks up an issue, pull request, or commit diff on github.com. Each runs with a cleared environment.

The [manifest](manifest.json) fixes which Git and filesystem reads the viewer can perform. They cover checkout discovery, branch and file lists, diffs, file type checks, and bounded read-only regular-file existence probes under a specified directory. These reads use local Git objects and raw working tree content. External Git filters and lazy network fetches are disabled. Repositories that use clean filters such as Git LFS can show different working tree content from the command line.

The **Open in Finder** command accepts one directory. macOS opens that folder or selects it in Finder if it is an application or another package.

When you choose **Open in system app**, Buzz hands a supported, regular, non-executable document to macOS. Common source files open in the default text editor. For an ambiguous GitHub issue or pull request number, the viewer uses the GitHub plugin’s cache or a fixed `gh issue view` lookup.
