import { CODE_ROW_HEIGHT_PX } from "./CodeView.js";
import { COMMENT_CSS } from "./comments.js";

const STYLE_ATTR = "data-buzz-willem-viewer-styles";

export const VIEWER_CSS = `
.bwv-panel {
  display: flex; flex-direction: column; height: 100%; min-height: 0; width: 100%;
  background: var(--surface-panel); color: var(--text-standard);
  font-family: var(--font-sans); font-size: var(--text-body); line-height: var(--text-body--line-height);
}

.bwv-col { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; width: 100%; }
.bwv-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.bwv-grow { flex: 1 1 auto; min-width: 0; }
.bwv-icon { flex-shrink: 0; display: block; }

.bwv-header, .bwv-subbar {
  display: flex; align-items: center; gap: 8px; padding: 6px 12px; flex-shrink: 0;
  border-bottom: 1px solid var(--border-standard);
}
.bwv-header { flex-wrap: nowrap; min-height: 40px; background: var(--surface-base); }
.bwv-subbar { justify-content: space-between; background: var(--surface-panel); }
.bwv-header-wrap, .bwv-subbar-wrap { flex-wrap: wrap; }

.bwv-header-title {
  display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; row-gap: 1px;
  flex: 1 1 min(10rem, 100%); min-width: 0;
}
.bwv-header-actions { display: flex; align-items: center; gap: 3px; flex-shrink: 0; }
.bwv-document-actions { flex-wrap: wrap; max-width: 100%; }
.bwv-title {
  font-size: var(--text-label-sm); line-height: var(--text-label-sm--line-height);
  font-weight: var(--text-label-sm--font-weight); overflow-wrap: anywhere;
}
.bwv-path {
  flex-basis: 100%; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.bwv-path, .bwv-meta, .bwv-muted {
  color: var(--text-metadata); font-size: var(--text-caption); line-height: var(--text-caption--line-height);
}
.bwv-meta { white-space: nowrap; flex-shrink: 0; }
.bwv-sep { width: 1px; height: 14px; margin: 0 3px; background: var(--border-standard); flex-shrink: 0; }

.bwv-select, .bwv-input, .bwv-search-input, .bwv-textarea {
  font-family: inherit; font-size: var(--text-body-sm); line-height: var(--text-body-sm--line-height);
}

.bwv-select, .bwv-input {
  min-height: 1.75rem; padding: 0 8px; border-radius: var(--radius-control); border: 1px solid var(--border-prominent);
  background: var(--surface-inset); color: inherit; min-width: 0; max-width: 100%;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.bwv-pdf-page-input { width: 2.75rem; padding: 0 4px; text-align: center; }

.bwv-search-wrap {
  display: flex; align-items: stretch; gap: 6px; flex: 1 1 auto; min-width: 0; min-height: 1.75rem;
  padding: 0 9px; border-radius: var(--radius-control); border: 1px solid var(--border-prominent);
  background: var(--surface-inset); color: var(--text-metadata);
  transition: border-color 120ms ease, background-color 120ms ease;
}
.bwv-search-wrap > :not(.bwv-search-input) { align-self: center; }
.bwv-search-input {
  flex: 1 1 auto; min-width: 0; padding: 0; border: 0; background: transparent;
  color: var(--text-standard); outline: none;
}
.bwv-search-input::placeholder { color: var(--text-metadata); }

.bwv-textarea {
  width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: var(--radius-control);
  border: 1px solid var(--border-prominent); background: var(--surface-inset); color: inherit;
  resize: vertical; min-height: 2.875rem;
}

.bwv-btn, .bwv-seg-btn, .bwv-msg-pill {
  font-family: inherit; font-size: var(--text-label-sm); line-height: var(--text-label-sm--line-height);
  font-weight: var(--text-label-sm--font-weight);
}
.bwv-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 1.75rem;
  padding: 0 9px; border-radius: var(--radius-capsule); border: 1px solid var(--border-standard); background: transparent;
  color: inherit; cursor: pointer; white-space: nowrap;
  text-decoration: none; transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.bwv-btn:hover:not(:disabled) { background: var(--affordance-subtle-hover); }
.bwv-btn-ghost, .bwv-btn-icon { border-color: transparent; color: var(--text-subtle); }
.bwv-btn-ghost { padding: 0 7px; }
.bwv-btn-icon { width: 1.75rem; padding: 0; }
.bwv-btn-ghost:hover:not(:disabled), .bwv-btn-icon:hover:not(:disabled) {
  color: var(--text-standard); background: var(--affordance-subtle-hover);
}
.bwv-btn-icon[data-active="true"], .bwv-btn-active {
  color: var(--text-standard); background: var(--affordance-selected); border-color: var(--border-standard);
}
.bwv-btn-success, .bwv-btn-success:hover:not(:disabled) { color: var(--text-success); }
.bwv-btn.bwv-btn-primary {
  background: var(--affordance-prominent); border-color: var(--affordance-prominent); color: var(--text-on-prominent);
}
.bwv-btn-primary:hover:not(:disabled) {
  background: var(--affordance-prominent-hover); border-color: var(--affordance-prominent-hover); color: var(--text-on-prominent);
}
.bwv-btn:disabled {
  background: var(--affordance-disabled); border-color: transparent; color: var(--text-unavailable); cursor: default;
}
.bwv-launcher { display: inline-flex; align-items: center; gap: 2px; }

.bwv-segmented {
  display: inline-flex; align-items: center; gap: 1px; padding: 2px; border-radius: var(--radius-capsule);
  background: var(--surface-inset); flex-shrink: 0;
}
.bwv-seg-btn {
  display: inline-flex; align-items: center; justify-content: center; min-height: 1.5rem; padding: 0 9px;
  border: 0; border-radius: var(--radius-capsule); background: transparent; color: var(--text-subtle);
  cursor: pointer; white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
.bwv-seg-btn:hover { color: var(--text-standard); }
.bwv-seg-btn[data-active="true"] {
  background: var(--surface-panel); color: var(--text-standard); box-shadow: var(--shadow-xs);
}

.bwv-body { position: relative; display: flex; flex: 1 1 auto; min-height: 0; overflow: hidden; }
.bwv-scroll { flex: 1 1 auto; min-width: 0; min-height: 0; overflow: auto; padding: 10px; }
.bwv-scroll-flush { padding: 0; }

.bwv-tree-rail, .bwv-tree-drawer {
  display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border-standard);
}
.bwv-tree-rail {
  width: 220px; min-width: 140px; max-width: min(520px, 55%);
  flex-shrink: 0; background: var(--surface-base); border-right: 0;
}
.bwv-rail-resizer {
  position: relative; flex: 0 0 5px; margin-left: -2px; margin-right: -2px; z-index: 5;
  cursor: col-resize; touch-action: none; user-select: none;
}
.bwv-rail-resizer::after {
  content: ""; position: absolute; inset: 0 2px; background: var(--border-standard);
  transition: background-color 120ms ease, inset 120ms ease;
}
.bwv-rail-resizer:hover::after,
.bwv-rail-resizer[data-resizing="true"]::after,
.bwv-rail-resizer:focus-visible::after {
  inset: 0 1px; background: var(--border-focus);
}
.bwv-tree-drawer {
  position: absolute; inset: 0 auto 0 0; width: min(320px, 85%); z-index: 10;
  background: var(--surface-panel); box-shadow: var(--shadow-panel);
}
.bwv-tree-search { padding: 6px; border-bottom: 1px solid var(--border-standard); }
.bwv-tree-list { flex: 1 1 auto; overflow: auto; padding: 4px; }
.bwv-tree-more { padding: 6px 8px; font-size: var(--text-caption); }
.bwv-diff-more { display: flex; align-items: center; gap: 10px; padding: 12px 0; }
.bwv-base-hint {
  display: flex; align-items: center; gap: 10px; margin: 8px 12px; padding: 8px 12px;
  border: 1px solid var(--border-standard); border-radius: 8px;
  font-size: var(--text-caption); color: var(--text-metadata);
}
.bwv-tree-item {
  display: flex; align-items: flex-start; gap: 6px; width: 100%; padding: 5px 6px; border: 0;
  border-radius: var(--radius-chip); background: transparent; color: inherit; text-align: left; cursor: pointer;
}
.bwv-tree-item:hover { background: var(--affordance-row-hover); }
.bwv-tree-item[data-active="true"] { background: var(--affordance-selected); font-weight: var(--font-weight-semibold); }
.bwv-tree-file { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; gap: 1px; }
.bwv-tree-name {
  font-family: var(--font-mono); font-size: var(--text-mono); line-height: var(--text-mono--line-height);
  white-space: normal; overflow-wrap: anywhere;
}
.bwv-tree-dir {
  font-family: var(--font-mono); font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  color: var(--text-metadata); direction: rtl; text-align: left;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.bwv-diff-file-path {
  flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere;
  font-family: var(--font-mono); font-size: var(--text-mono); line-height: var(--text-mono--line-height);
}

.bwv-stat-add, .bwv-stat-del {
  font-size: var(--text-caption); line-height: var(--text-caption--line-height);
}
.bwv-stat-add { color: var(--text-success); }
.bwv-stat-del { color: var(--text-danger); }
.bwv-diff-toolbar-actions { flex-wrap: wrap; }
.bwv-diff-toolbar-stats {
  flex-shrink: 0; gap: var(--space-1); white-space: nowrap;
  padding-inline-end: var(--space-2); border-inline-end: 1px solid var(--border-standard);
}
.bwv-status-badge {
  display: inline-flex; align-items: center; justify-content: center; width: 1.25rem; height: 1.25rem;
  border-radius: var(--radius-chip); font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  font-weight: var(--font-weight-semibold); flex-shrink: 0; background: var(--affordance-subtle);
}
.bwv-status-added { color: var(--text-success); background: var(--affordance-success); }
.bwv-status-deleted { color: var(--text-danger); background: var(--affordance-danger); }
.bwv-status-renamed { color: var(--text-warning); background: var(--affordance-warning); }
.bwv-status-copied { color: var(--text-categorical-purple); background: var(--surface-categorical-purple); }
.bwv-status-modified { color: var(--blue-11); background: var(--blue-3); }

.bwv-pierre-host { width: 100%; min-height: 0; }
.bwv-pierre-slot { width: 100%; }
.bwv-diff-stack { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.bwv-diff-file { display: flex; flex-direction: column; min-width: 0; border-bottom: 1px solid var(--border-standard); }
.bwv-diff-file-head {
  position: sticky; top: 0; z-index: 4; display: flex; align-items: center; gap: 6px;
  min-height: 36px; padding: 4px 10px; background: var(--surface-base);
  border-bottom: 1px solid var(--border-standard);
}
.bwv-diff-file[data-collapsed="true"] .bwv-diff-file-head { border-bottom-color: transparent; }
.bwv-diff-file-toggle {
  display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; padding: 3px 0;
  border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.bwv-diff-file-toggle:hover .bwv-diff-file-path { text-decoration: underline; }
.bwv-diff-file-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
.bwv-diff-file-body { min-width: 0; }
.bwv-diff-file-empty {
  padding: 12px 14px; color: var(--text-metadata);
  font-size: var(--text-caption); line-height: var(--text-caption--line-height);
}

.bwv-raw-diff {
  margin: 0; padding: 10px; font-family: var(--font-mono);
  font-size: var(--text-mono); line-height: var(--text-mono--line-height);
  overflow: auto; white-space: pre;
}
.bwv-raw-diff[data-wrap="true"] { white-space: pre-wrap; overflow-wrap: anywhere; }

.bwv-code-table {
  --bwv-code-row-height: ${CODE_ROW_HEIGHT_PX}px;
  width: 100%; border-collapse: collapse; font-family: var(--font-mono);
  font-size: min(var(--text-mono), calc(var(--bwv-code-row-height) * 0.9)); line-height: var(--bwv-code-row-height);
}
.bwv-code-row { height: var(--bwv-code-row-height); }
.bwv-code-row[data-highlight="true"] { background: var(--affordance-warning); }
.bwv-code-row[data-match="true"] { background: var(--blue-3); }
.bwv-code-row[data-match="active"] { background: var(--blue-5); }
.bwv-code-row:hover .bwv-line-num { color: var(--text-standard); }
.bwv-line-num {
  box-sizing: border-box; width: 48px; height: var(--bwv-code-row-height); padding: 0 8px; text-align: right;
  user-select: none; color: var(--text-metadata); cursor: pointer; vertical-align: top;
  border-right: 1px solid var(--border-standard);
}
.bwv-line-code {
  box-sizing: border-box; height: var(--bwv-code-row-height); padding: 0 10px; white-space: pre; vertical-align: top;
}

.bwv-csv-table {
  width: 100%; border-collapse: collapse; font-size: var(--text-caption); line-height: var(--text-caption--line-height);
}
.bwv-csv-table th, .bwv-csv-table td {
  padding: 5px 8px; border: 1px solid var(--border-standard); text-align: left; vertical-align: top;
}
.bwv-csv-table th {
  position: sticky; top: 0; background: var(--surface-base); font-weight: var(--font-weight-semibold);
}
.bwv-csv-th-sort { cursor: pointer; user-select: none; }
.bwv-csv-th-sort:hover { background: var(--affordance-row-hover); }

.bwv-media-bg-checker {
  background: conic-gradient(var(--surface-inset) 25%, var(--border-standard) 0 50%,
    var(--surface-inset) 0 75%, var(--border-standard) 0) 0 0 / 1rem 1rem;
}
.bwv-media-bg-dark { background: var(--bg-media-canvas); }
.bwv-media-bg-light { color-scheme: only light; background: Canvas; }

.bwv-log-row {
  display: flex; align-items: flex-start; gap: 8px; padding: 2px 10px;
  font-family: var(--font-mono); font-size: var(--text-mono); line-height: var(--text-mono--line-height);
  border-bottom: 1px solid var(--border-standard);
}
.bwv-log-num { min-width: 36px; text-align: right; color: var(--text-metadata); user-select: none; flex-shrink: 0; }
.bwv-log-text { flex: 1 1 auto; min-width: 0; }
.bwv-log-error { background: var(--affordance-danger); color: var(--text-danger); }
.bwv-log-warn { background: var(--affordance-warning); color: var(--text-warning); }
.bwv-log-debug { color: var(--text-metadata); }

.bwv-nb-cell { margin-bottom: 12px; border-radius: 8px; }
.bwv-nb-code { border: 1px solid var(--border-standard); background: var(--surface-inset); overflow: hidden; }
.bwv-nb-cell-head {
  padding: 4px 10px; color: var(--text-metadata);
  font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  border-bottom: 1px solid var(--border-standard);
}
.bwv-nb-outputs { border-top: 1px solid var(--border-standard); padding: 8px 10px; background: var(--surface-panel); }
.bwv-nb-output {
  margin: 0; font-family: var(--font-mono); font-size: var(--text-mono); line-height: var(--text-mono--line-height);
  white-space: pre-wrap; word-break: break-word;
}
.bwv-nb-error { color: var(--text-danger); }
.bwv-nb-img { max-width: 100%; height: auto; display: block; margin: 4px 0; }
.bwv-nb-iframe {
  width: 100%; min-height: 160px; border: 1px solid var(--border-standard);
  border-radius: var(--radius-chip); background: var(--file-pdf-surface);
}

.bwv-docx p { margin: 0 0 10px; line-height: 1.55; }
.bwv-docx h1, .bwv-docx h2, .bwv-docx h3, .bwv-docx h4 { margin: 14px 0 6px; line-height: 1.3; }

.bwv-browser-stage { flex: 1 1 auto; min-height: 120px; display: flex; flex-direction: column; overflow: hidden; }
.bwv-browser-stage > * { flex: 1 1 auto; min-height: 0; }
.bwv-iframe-wrap { position: relative; flex: 1 1 auto; min-width: 0; min-height: 0; width: 100%; height: 100%; }
.bwv-iframe { width: 100%; height: 100%; border: 0; background: var(--file-pdf-surface); }
.bwv-iframe-loading {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  color: var(--text-metadata); background: var(--surface-base);
  font-size: var(--text-body-sm); line-height: var(--text-body-sm--line-height);
  pointer-events: none;
}

.bwv-pdf-wrap { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; width: 100%; outline: none; }
.bwv-pdf-canvas-host {
  flex: 1 1 auto; overflow: auto;
  padding: 12px; background: var(--surface-inset);
}
.bwv-pdf-canvas { display: block; margin-inline: auto; box-shadow: var(--shadow-panel); background: var(--file-pdf-surface); }
.bwv-pdf-text {
  max-height: 140px; overflow: auto; padding: 8px 10px; border-bottom: 1px solid var(--border-standard);
  font-size: var(--text-body-sm); line-height: var(--text-body-sm--line-height); background: var(--surface-base);
}
.bwv-pdf-text-hint { margin-bottom: 4px; }

.bwv-media-stage {
  display: flex; width: 100%; height: 100%;
  padding: 12px; box-sizing: border-box; overflow: auto;
}
.bwv-media-stage > * { margin: auto; }
.bwv-media-stage img, .bwv-media-stage video { flex: none; max-width: 100%; max-height: 100%; border-radius: 6px; }

/* Docked comment strip — normal flex sibling below Wry browser so hostOverlayOpen never hides Wry. */
.bwv-comment-dock {
  flex-shrink: 0; border-top: 1px solid var(--border-standard); background: var(--surface-base); padding: 6px 10px;
}
.bwv-chip {
  display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border-radius: var(--radius-pill);
  font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  background: var(--affordance-subtle); color: inherit; max-width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.bwv-empty, .bwv-error { font-size: var(--text-body-sm); line-height: var(--text-body-sm--line-height); }
.bwv-empty { padding: 20px 14px; color: var(--text-subtle); }
.bwv-error { padding: 10px 12px; color: var(--text-danger); }
.bwv-card {
  border: 1px solid var(--border-standard); border-radius: var(--radius-container); padding: 12px;
  display: flex; flex-direction: column; gap: 6px; max-width: 460px;
}

.bwv-commit-banner {
  padding: 12px 14px; border-bottom: 1px solid var(--border-standard);
  background: var(--surface-inset);
  display: flex; flex-direction: column; gap: 6px;
}
.bwv-commit-subject {
  font-size: var(--text-body); line-height: var(--text-body--line-height);
  font-weight: var(--text-label--font-weight);
  color: var(--text-standard); word-break: break-word;
}
.bwv-commit-meta {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px;
  font-size: var(--text-caption); line-height: var(--text-caption--line-height); color: var(--text-subtle);
}
.bwv-commit-parent {
  font-family: var(--font-mono); font-size: var(--text-caption);
  padding: 0 5px; border-radius: var(--radius-chip); border: 1px solid var(--border-standard);
  background: transparent; color: var(--text-link); cursor: pointer;
}
.bwv-commit-parent:hover { background: var(--affordance-subtle-hover); }
.bwv-commit-body {
  margin: 2px 0 0; padding: 8px 10px; border-radius: var(--radius-chip);
  background: var(--surface-base); border: 1px solid var(--border-standard);
  font-family: var(--font-mono); font-size: var(--text-mono); line-height: var(--text-mono--line-height);
  white-space: pre-wrap; word-break: break-word; color: var(--text-standard);
}

.bwv-link-chip {
  display: inline-flex; align-items: center; gap: 4px;
  color: var(--text-link); text-decoration: underline; text-underline-offset: 2px;
}
.bwv-inline-path {
  color: var(--text-link); font: inherit; text-decoration: underline; text-underline-offset: 2px; cursor: pointer;
}
.bwv-inline-path:hover { background: var(--affordance-link-hover); }
.bwv-inline-code-link {
  cursor: pointer; text-decoration: underline dotted var(--text-link); text-underline-offset: 2px;
  transition: background-color 120ms ease, color 120ms ease;
}
.bwv-inline-code-link:hover, .bwv-inline-code-link:focus-visible {
  background: var(--affordance-link-hover); text-decoration-style: solid;
}
.bwv-msg-pill {
  display: inline-flex; align-items: center; gap: 5px; margin-top: 4px; padding: 3px 9px;
  border-radius: var(--radius-capsule); border: 1px solid var(--border-standard); background: var(--surface-base);
  color: inherit; cursor: pointer;
}
.bwv-msg-pill:hover { background: var(--affordance-subtle-hover); border-color: var(--border-prominent); }

.bwv-json-tree {
  font-family: var(--font-mono); font-size: var(--text-mono); line-height: var(--text-mono--line-height); padding: 10px 14px;
}
.bwv-json-node { margin-left: 7px; padding-left: 12px; border-left: 1px solid var(--border-standard); }
.bwv-json-toggle {
  display: inline-flex; align-items: center; justify-content: center; width: 1rem; height: 1rem;
  padding: 0; margin-right: 4px; border: 0; border-radius: var(--radius-chip); background: transparent;
  color: var(--text-metadata); font-size: inherit; cursor: pointer; vertical-align: middle;
  transition: background-color 100ms ease, color 100ms ease;
}
.bwv-json-toggle:hover { background: var(--affordance-subtle-hover); color: var(--text-standard); }
.bwv-json-key { color: var(--blue-11); }
.bwv-json-str { color: var(--green-11); }
.bwv-json-num { color: var(--amber-11); }
.bwv-json-bool { color: var(--purple-11); }

.bwv-settings { display: flex; flex-direction: column; gap: 10px; max-width: 560px; }
.bwv-settings-row {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding: 8px 0; border-bottom: 1px solid var(--border-standard); cursor: pointer;
}
.bwv-settings-col { display: flex; flex-direction: column; gap: 2px; }
.bwv-settings-label {
  font-size: var(--text-label-sm); line-height: var(--text-label-sm--line-height);
  font-weight: var(--text-label-sm--font-weight);
}

html[data-keyboard-navigation] *:is(
  .bwv-btn, .bwv-seg-btn, .bwv-select, .bwv-input, .bwv-textarea, .bwv-inline-code-link,
  .bwv-inline-path, .bwv-msg-pill, .bwv-tree-item, .bwv-diff-file-toggle, .bwv-json-toggle, .bwv-pdf-wrap
):focus-visible,
html[data-keyboard-navigation] .bwv-search-wrap:has(.bwv-search-input:focus-visible) {
  outline: 2px solid var(--border-focus); outline-offset: -2px;
}
`;

export function injectViewerStyles() {
  if (typeof document === "undefined") return () => {};
  let style = document.querySelector(`style[${STYLE_ATTR}]`);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute(STYLE_ATTR, "1");
    style.textContent = VIEWER_CSS + COMMENT_CSS;
    document.head.appendChild(style);
  }
  return () => {
    style?.remove();
  };
}
