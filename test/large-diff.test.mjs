import assert from "node:assert/strict";
import { test } from "node:test";
import { createRepoRegistry } from "../src/composer-bridge.js";
import { scrollStore } from "../src/scroll-store.js";
import { createSettingsStore } from "../src/settings.js";
import { conversationCommentKey } from "../src/ui/comments.js";
import { createDiffPanel } from "../src/ui/DiffPanel.js";
import { createDiffWorkspace } from "../src/ui/DiffWorkspace.js";
import { createPanelRenderer } from "./panel-renderer.mjs";

const conversation = { scope: "test", channelId: "large-diff", threadRootId: "" };
const paths = Array.from({ length: 501 }, (_, i) => `file-${i}.txt`);

function chooseBase(view, ref) {
  const picker = view.headerControls.children.find((el) => el?.props?.["aria-label"] === "Base ref");
  picker.props.onChange({ target: { value: ref } });
}

function branchPanel(t, { base = "", probeDefault } = {}) {
  const renderer = createPanelRenderer();
  t.after(renderer.cleanup);
  const panel = createDiffPanel(renderer.react, { ctx: {}, settingsStore: createSettingsStore(null), repoRegistry: createRepoRegistry(null) });
  const shas = { wide: "a".repeat(40), release: "d".repeat(40), main: "b".repeat(40), HEAD: "c".repeat(40) };
  const git = async ([, , command, ...args]) => {
    if (command === "symbolic-ref") return "main";
    if (command === "for-each-ref") return "main\nwide\nrelease";
    if (command === "rev-parse") return shas[args.at(-1).replace("^{commit}", "")] || "";
    if (command !== "diff") return "";
    const wide = args.includes(`${shas.wide}...${shas.HEAD}`);
    if (args.includes(`${shas.main}...${shas.HEAD}`)) await probeDefault?.();
    const files = wide ? paths : ["feature.txt"];
    return files.map((p) => `:100644 100644 a b M\0${p}\0`).join("") + files.map((p) => `1\t0\t${p}\0`).join("");
  };
  const host = { resolveDirectory: async (dir) => dir };
  const child = panel({ parsed: { repo: "/repo", mode: "branch", base }, target: "viewer://diff", conversation, host, git });
  return (ready) => renderer.renderUntil(() => child.type(child.props).props, ready);
}

test("choosing a large base explicitly keeps it until the user selects Auto base", async (t) => {
  const render = branchPanel(t, { base: "wide" });
  const auto = await render((view) => view.compareLabel === "main...HEAD");
  assert.ok(auto.summaryBanner);
  chooseBase(auto, "wide");
  const chosen = await render((view) => view.compareLabel === "wide...HEAD" || view.summaryBanner);
  assert.equal(chosen.files.length, 501);
  chooseBase(chosen, "");
  const reset = await render((view) => view.compareLabel === "main...HEAD");
  assert.equal(reset.files[0].path, "feature.txt");
});

test("a pending linked-base probe cannot replace a newer picker choice", async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const render = branchPanel(t, {
    base: "wide",
    probeDefault() {
      started.resolve();
      return finish.promise;
    },
  });
  const loading = await render(() => true);
  await started.promise;
  chooseBase(loading, "release");
  finish.resolve();
  // Let the earlier Git operation settle before React processes the picker update.
  await new Promise(setImmediate);
  const view = await render((view) => !view.loadingFiles);
  assert.equal(view.compareLabel, "release...HEAD");
  assert.equal(view.summaryBanner, null);
});

test("a failed default-base probe leaves the loaded linked comparison visible", async (t) => {
  const render = branchPanel(t, {
    base: "wide",
    probeDefault() { throw new Error("Default comparison unavailable"); },
  });
  const view = await render((view) => view.bodyOverride || view.compareLabel === "wide...HEAD");
  assert.equal(view.bodyOverride, null);
  assert.equal(view.files.length, 501);
  assert.equal(view.compareLabel, "wide...HEAD");
});

test("a remounted diff renders through the saved anchor beyond the first 200 files", async (t) => {
  const renderer = createPanelRenderer();
  const workspace = createDiffWorkspace(renderer.react);
  const commentScope = "restored";
  const key = `diff:${conversationCommentKey(conversation, `diff:${commentScope}`)}`;
  t.after(() => { renderer.cleanup(); scrollStore.delete(key); });
  scrollStore.set(key, { top: 50000, anchorPath: paths[320], anchorOffset: 10 });
  const files = paths.map((path) => ({ path, status: "modified" }));
  const tree = await renderer.renderUntil(() => workspace({
    files, activeFile: paths[0], conversation, commentScope, patchesByPath: new Map(),
  }), () => true);
  function sections(el) {
    if (Array.isArray(el)) return el.flatMap(sections);
    if (!el || typeof el !== "object") return [];
    if (el.props.file) return [el.props.file.path];
    return sections(el.children);
  }
  assert.deepEqual(sections(tree), paths.slice(0, 321));
});
