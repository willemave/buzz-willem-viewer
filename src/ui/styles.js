import { COMMENT_CSS } from "./comments.js";

const STYLE_ATTR = "data-buzz-willem-viewer-styles";

export const VIEWER_CSS = `
.bwv-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  background: var(--surface-panel, var(--bg-panel, #111317));
  color: var(--text-standard, #e6e8ec);
  font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
  font-size: 13px;
}

.bwv-header {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.18));
  background: var(--surface-base, var(--bg-app, rgba(128,128,128,0.04)));
  flex-shrink: 0;
}

.bwv-header-wrap {
  flex-wrap: wrap;
}

.bwv-header-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 8px;
  row-gap: 1px;
  flex: 1 1 auto;
  min-width: 0;
}

.bwv-header-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.bwv-path {
  flex-basis: 100%;
  min-width: 0;
  color: var(--text-metadata, var(--text-subtle, rgba(150,158,170,0.8)));
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bwv-meta {
  color: var(--text-metadata, var(--text-subtle, rgba(150,158,170,0.8)));
  font-size: 11.5px;
  white-space: nowrap;
  flex-shrink: 0;
}

.bwv-sep {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: var(--border-standard, rgba(128,128,128,0.22));
  flex-shrink: 0;
}

.bwv-subbar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.14));
  background: var(--surface-panel, var(--bg-panel, transparent));
  flex-shrink: 0;
}

.bwv-subbar-wrap {
  flex-wrap: wrap;
}

.bwv-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.bwv-grow {
  flex: 1 1 auto;
  min-width: 0;
}

.bwv-title {
  font-weight: 600;
  font-size: 13px;
  letter-spacing: -0.01em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bwv-muted {
  color: var(--text-subtle, var(--text-metadata, rgba(150,158,170,0.9)));
  font-size: 12px;
}

.bwv-select,
.bwv-input {
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border-standard, rgba(128,128,128,0.22));
  background: var(--surface-inset, rgba(128,128,128,0.08));
  color: inherit;
  font-size: 12px;
  min-width: 0;
  max-width: 100%;
  outline: none;
  transition: border-color 120ms ease, background-color 120ms ease;
}

.bwv-select:focus,
.bwv-input:focus {
  border-color: var(--border-prominent, rgba(128,128,128,0.45));
}

.bwv-search-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: var(--surface-inset, rgba(128,128,128,0.1));
  color: var(--text-metadata, var(--text-subtle, rgba(150,158,170,0.85)));
  transition: border-color 120ms ease, background-color 120ms ease;
}

.bwv-search-wrap:focus-within {
  border-color: var(--border-prominent, rgba(128,128,128,0.4));
  background: var(--surface-inset-subtle, var(--surface-inset, rgba(128,128,128,0.12)));
}

.bwv-search-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text-standard, inherit);
  font: inherit;
  font-size: 12px;
  outline: none;
}

.bwv-search-input::placeholder {
  color: var(--text-metadata, var(--text-subtle, rgba(150,158,170,0.75)));
}

.bwv-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid var(--border-standard, rgba(128,128,128,0.24));
  background: var(--surface-inset, rgba(128,128,128,0.08));
  color: inherit;
  font-family: inherit;
  font-size: 12px;
  resize: vertical;
  min-height: 46px;
}

.bwv-icon {
  flex-shrink: 0;
  display: block;
}

.bwv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--border-standard, rgba(128,128,128,0.22));
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  text-decoration: none;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.bwv-btn:hover:not(:disabled) {
  background: rgba(128,128,128,0.12);
}

.bwv-btn:disabled {
  opacity: 0.42;
  cursor: default;
}

.bwv-btn-ghost {
  border-color: transparent;
  color: var(--text-subtle, inherit);
  padding: 0 7px;
}

.bwv-btn-ghost:hover:not(:disabled) {
  color: var(--text-standard, inherit);
  background: rgba(128,128,128,0.13);
}

.bwv-btn-icon {
  border-color: transparent;
  color: var(--text-subtle, inherit);
  width: 28px;
  padding: 0;
}

.bwv-btn-icon:hover:not(:disabled) {
  color: var(--text-standard, inherit);
  background: rgba(128,128,128,0.13);
}

.bwv-btn-icon[data-active="true"] {
  color: var(--text-standard, inherit);
  background: rgba(128,128,128,0.18);
}

.bwv-launcher {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.bwv-btn-success {
  color: var(--icon-status-complete, #22c55e) !important;
}

.bwv-segmented {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  padding: 2px;
  border-radius: 8px;
  background: var(--surface-inset, rgba(128,128,128,0.12));
  flex-shrink: 0;
}

.bwv-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-subtle, rgba(150,158,170,0.9));
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}

.bwv-seg-btn:hover {
  color: var(--text-standard, inherit);
}

.bwv-seg-btn[data-active="true"] {
  background: var(--surface-panel, var(--bg-panel, rgba(255,255,255,0.1)));
  color: var(--text-standard, inherit);
  box-shadow: 0 1px 2px rgba(0,0,0,0.18);
}

.bwv-btn-active,
.bwv-btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}

.bwv-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
  border-color: #1d4ed8;
  color: #ffffff;
}

.bwv-body {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.bwv-scroll {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 10px;
}

.bwv-scroll-flush {
  padding: 0;
}

.bwv-tree-rail {
  width: 210px;
  flex-shrink: 0;
  border-right: 1px solid var(--border-standard, rgba(128,128,128,0.2));
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--surface-base, rgba(128,128,128,0.04));
}

.bwv-tree-drawer {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  width: min(280px, 85%);
  z-index: 10;
  border-right: 1px solid var(--border-standard, rgba(128,128,128,0.28));
  background: var(--surface-panel, var(--bg-panel, #111317));
  box-shadow: 4px 0 18px rgba(0,0,0,0.28);
  display: flex;
  flex-direction: column;
}

.bwv-tree-search {
  padding: 6px;
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.18));
}

.bwv-tree-list {
  flex: 1 1 auto;
  overflow: auto;
  padding: 4px;
}

.bwv-tree-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 5px 6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  text-align: left;
  font-size: 12px;
  cursor: pointer;
}

.bwv-tree-item:hover {
  background: rgba(128,128,128,0.12);
}

.bwv-tree-item[data-active="true"] {
  background: rgba(37,99,235,0.18);
  font-weight: 600;
}

.bwv-tree-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
}

.bwv-stat-add { color: #22c55e; font-size: 11px; font-family: var(--font-mono, monospace); }
.bwv-stat-del { color: #ef4444; font-size: 11px; font-family: var(--font-mono, monospace); }
.bwv-status-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 700;
  flex-shrink: 0;
  background: rgba(128,128,128,0.18);
}
.bwv-status-added { color: #22c55e; background: rgba(34,197,94,0.14); }
.bwv-status-deleted { color: #ef4444; background: rgba(239,68,68,0.14); }
.bwv-status-renamed { color: #eab308; background: rgba(234,179,8,0.14); }
.bwv-status-copied { color: #a855f7; background: rgba(168,85,247,0.14); }
.bwv-status-modified { color: #60a5fa; background: rgba(96,165,250,0.14); }

.bwv-pierre-host {
  width: 100%;
  min-height: 0;
}

.bwv-pierre-slot {
  width: 100%;
}

.bwv-diff-stack {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
}

.bwv-diff-file {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.2));
}

.bwv-diff-file-head {
  position: sticky;
  top: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 4px 10px;
  background: var(--surface-base, var(--bg-app, #181b20));
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.16));
}

.bwv-diff-file[data-collapsed="true"] .bwv-diff-file-head {
  border-bottom-color: transparent;
}

.bwv-diff-file-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 3px 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.bwv-diff-file-toggle:hover .bwv-diff-file-path {
  text-decoration: underline;
}

.bwv-diff-file-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  font-weight: 500;
}

.bwv-diff-file-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.bwv-diff-file-body {
  min-width: 0;
}

.bwv-diff-file-empty {
  padding: 12px 14px;
  color: var(--text-subtle, var(--text-metadata, rgba(150,158,170,0.9)));
  font-size: 12px;
}

.bwv-raw-diff {
  margin: 0;
  padding: 10px;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.45;
  overflow: auto;
  white-space: pre;
}

.bwv-code-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 20px;
}

.bwv-code-row {
  height: 20px;
}

.bwv-code-row[data-highlight="true"] {
  background: rgba(234,179,8,0.18);
}

.bwv-code-row[data-match="true"] {
  background: rgba(59,130,246,0.12);
}

.bwv-code-row[data-match="active"] {
  background: rgba(59,130,246,0.28);
}

.bwv-code-row:hover .bwv-line-num {
  color: var(--affordance-prominent, #60a5fa);
}

.bwv-line-num {
  box-sizing: border-box;
  width: 48px;
  height: 20px;
  padding: 0 8px;
  text-align: right;
  user-select: none;
  color: var(--text-subtle, var(--text-metadata, rgba(150,158,170,0.75)));
  cursor: pointer;
  vertical-align: top;
  border-right: 1px solid var(--border-standard, rgba(128,128,128,0.14));
}

.bwv-line-code {
  box-sizing: border-box;
  height: 20px;
  padding: 0 10px;
  white-space: pre;
  vertical-align: top;
}

.bwv-csv-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.bwv-csv-table th,
.bwv-csv-table td {
  padding: 5px 8px;
  border: 1px solid var(--border-standard, rgba(128,128,128,0.22));
  text-align: left;
  vertical-align: top;
}

.bwv-csv-table th {
  position: sticky;
  top: 0;
  background: var(--surface-base, var(--bg-app, #181b20));
  font-weight: 600;
}

.bwv-csv-th-sort {
  cursor: pointer;
  user-select: none;
}

.bwv-csv-th-sort:hover {
  background: rgba(128,128,128,0.12);
}

.bwv-media-bg-checker {
  background-color: #1c1f26;
  background-image:
    linear-gradient(45deg, rgba(255,255,255,0.08) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(255,255,255,0.08) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.08) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.08) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}

.bwv-media-bg-dark {
  background: #0d0f13;
}

.bwv-media-bg-light {
  background: #f5f6f8;
}

.bwv-log-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 2px 10px;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.45;
  border-bottom: 1px solid rgba(128,128,128,0.08);
}

.bwv-log-num {
  min-width: 36px;
  text-align: right;
  color: var(--text-metadata, rgba(150,158,170,0.65));
  user-select: none;
  flex-shrink: 0;
}

.bwv-log-text {
  flex: 1 1 auto;
  min-width: 0;
}

.bwv-log-error {
  background: rgba(239,68,68,0.1);
  color: #fca5a5;
}

.bwv-log-warn {
  background: rgba(234,179,8,0.08);
  color: #fde68a;
}

.bwv-log-debug {
  color: var(--text-metadata, rgba(150,158,170,0.8));
}

.bwv-nb-cell {
  margin-bottom: 12px;
  border-radius: 8px;
}

.bwv-nb-code {
  border: 1px solid var(--border-standard, rgba(128,128,128,0.2));
  background: var(--surface-inset, rgba(128,128,128,0.05));
  overflow: hidden;
}

.bwv-nb-cell-head {
  padding: 4px 10px;
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-metadata, rgba(150,158,170,0.8));
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.14));
}

.bwv-nb-outputs {
  border-top: 1px solid var(--border-standard, rgba(128,128,128,0.14));
  padding: 8px 10px;
  background: var(--surface-panel, transparent);
}

.bwv-nb-output {
  margin: 0;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

.bwv-nb-error {
  color: #f87171;
}

.bwv-nb-img {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 4px 0;
}

.bwv-nb-iframe {
  width: 100%;
  min-height: 160px;
  border: 1px solid var(--border-standard, rgba(128,128,128,0.2));
  border-radius: 6px;
  background: #fff;
}

.bwv-docx p {
  margin: 0 0 10px;
  line-height: 1.55;
}

.bwv-docx h1, .bwv-docx h2, .bwv-docx h3, .bwv-docx h4 {
  margin: 14px 0 6px;
  line-height: 1.3;
}

.bwv-browser-stage {
  flex: 1 1 auto;
  min-height: 120px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.bwv-browser-stage > * {
  flex: 1 1 auto;
  min-height: 0;
}

.bwv-iframe {
  width: 100%;
  height: 100%;
  border: 0;
  background: #fff;
}

.bwv-pdf-wrap {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
}

.bwv-pdf-canvas-host {
  flex: 1 1 auto;
  overflow: auto;
  display: flex;
  justify-content: center;
  padding: 12px;
  background: rgba(0,0,0,0.18);
}

.bwv-pdf-canvas {
  box-shadow: 0 4px 16px rgba(0,0,0,0.35);
  background: #fff;
}

.bwv-pdf-text {
  max-height: 140px;
  overflow: auto;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.2));
  font-size: 12px;
  line-height: 1.45;
  background: var(--surface-base, rgba(128,128,128,0.06));
}

.bwv-pdf-text-hint {
  margin-bottom: 4px;
}

.bwv-media-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 12px;
  box-sizing: border-box;
  overflow: auto;
}

.bwv-media-stage img,
.bwv-media-stage video {
  max-width: 100%;
  max-height: 100%;
  border-radius: 6px;
}

/* Docked comment strip — ALWAYS a normal flex sibling below Wry browser so hostOverlayOpen never hides Wry. */
.bwv-comment-dock {
  flex-shrink: 0;
  border-top: 1px solid var(--border-standard, rgba(128,128,128,0.24));
  background: var(--surface-base, rgba(128,128,128,0.06));
  padding: 6px 10px;
}

.bwv-comment-collapsed {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bwv-comment-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.bwv-comment-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.bwv-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(128,128,128,0.16);
  color: inherit;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bwv-empty {
  padding: 20px 14px;
  color: var(--text-subtle, var(--text-metadata, rgba(150,158,170,0.9)));
  font-size: 13px;
}

.bwv-error {
  padding: 10px 12px;
  color: #f87171;
  font-size: 12.5px;
}

.bwv-card {
  border: 1px solid var(--border-standard, rgba(128,128,128,0.24));
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 460px;
}

.bwv-link-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  text-decoration: underline;
  text-decoration-color: rgba(128,128,128,0.45);
  text-underline-offset: 2px;
}

.bwv-link-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.02em;
  background: rgba(128,128,128,0.16);
  color: var(--text-subtle, inherit);
  text-decoration: none;
}

.bwv-inline-path {
  color: inherit;
  font: inherit;
  text-decoration: underline;
  text-decoration-color: rgba(128,128,128,0.55);
  text-underline-offset: 2px;
  cursor: pointer;
}

.bwv-inline-path:hover {
  text-decoration-color: var(--affordance-prominent, #2563eb);
}

.bwv-inline-code-link {
  cursor: pointer;
  text-decoration: underline;
  text-decoration-style: dotted;
  text-decoration-color: rgba(96,165,250,0.7);
  text-underline-offset: 2px;
  transition: background-color 120ms ease, color 120ms ease;
}

.bwv-inline-code-link:hover,
.bwv-inline-code-link:focus-visible {
  background: rgba(37,99,235,0.18);
  text-decoration-style: solid;
  text-decoration-color: var(--affordance-prominent, #2563eb);
  outline: none;
}

.bwv-msg-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--border-standard, rgba(128,128,128,0.28));
  background: var(--surface-base, rgba(128,128,128,0.08));
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.bwv-msg-pill:hover {
  background: rgba(37,99,235,0.16);
  border-color: rgba(37,99,235,0.45);
}

.bwv-json-tree {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.65;
  padding: 10px 14px;
}

.bwv-json-node {
  margin-left: 7px;
  padding-left: 12px;
  border-left: 1px solid var(--border-standard, rgba(128,128,128,0.16));
}

.bwv-json-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  margin-right: 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-metadata, var(--text-subtle, rgba(150,158,170,0.85)));
  font-size: 10px;
  cursor: pointer;
  vertical-align: middle;
  transition: background-color 100ms ease, color 100ms ease;
}

.bwv-json-toggle:hover {
  background: rgba(128,128,128,0.16);
  color: var(--text-standard, inherit);
}

.bwv-json-key { color: #60a5fa; }
.bwv-json-str { color: #4ade80; }
.bwv-json-num { color: #f59e0b; }
.bwv-json-bool { color: #c084fc; }

:root[data-color-mode="light"] .bwv-json-key { color: #1d4ed8; }
:root[data-color-mode="light"] .bwv-json-str { color: #15803d; }
:root[data-color-mode="light"] .bwv-json-num { color: #b45309; }
:root[data-color-mode="light"] .bwv-json-bool { color: #7e22ce; }

.bwv-settings {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 560px;
}

.bwv-settings-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--border-standard, rgba(128,128,128,0.16));
  cursor: pointer;
}

.bwv-settings-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.bwv-settings-label {
  font-weight: 500;
  font-size: 13px;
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
