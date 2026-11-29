import * as esbuild from "esbuild";
import { statSync } from "node:fs";

const trimShikiPlugin = {
  name: "trim-shiki",
  setup(build) {
    // Only ship Pierre's base light/dark themes, not 60+ unused Shiki themes or extra Pierre variants.
    build.onResolve(
      { filter: /(?:^@shikijs\/themes\/.+|pierre-(?:light|dark)-.+)/ },
      () => ({
        path: "virtual:noop-theme",
        namespace: "viewer-virtual",
      }),
    );
    build.onLoad({ filter: /^virtual:noop-theme$/, namespace: "viewer-virtual" }, () => ({
      contents: "export default {};",
    }));

    // Deduplicate @shikijs/langs/javascript (pulled in by html.mjs) by reusing the bundled tsx grammar.
    build.onResolve({ filter: /(?:^@shikijs\/langs\/javascript$|\/javascript\.mjs$)/ }, (args) => {
      if (args.resolveDir.includes("@shikijs") || args.path.includes("@shikijs/langs")) {
        return { path: "virtual:js-from-tsx", namespace: "viewer-virtual" };
      }
      return undefined;
    });
    build.onLoad({ filter: /^virtual:js-from-tsx$/, namespace: "viewer-virtual" }, () => ({
      contents: `
        import tsx from "@shikijs/langs/tsx";
        export default tsx.map((g, i) => (i === 0 ? { ...g, name: "javascript", scopeName: "source.js" } : g));
      `,
      resolveDir: process.cwd(),
    }));

    // Lazy single-file language loaders (esbuild emits in-bundle __esm closures, deferring JSON.parse off startup).
    // Canonical grammar IDs match src/pierre.js CANONICAL_LANG.
    build.onResolve({ filter: /^shiki\/langs$/ }, () => ({
      path: "virtual:langs",
      namespace: "viewer-virtual",
    }));
    build.onLoad({ filter: /^virtual:langs$/, namespace: "viewer-virtual" }, () => ({
      contents: `
        const loadTsx = () => import("@shikijs/langs/tsx");
        const loadJson = () => import("@shikijs/langs/json");
        const loadCss = () => import("@shikijs/langs/css");
        const loadHtml = () => import("@shikijs/langs/html");
        const loadPython = () => import("@shikijs/langs/python");
        const loadRust = () => import("@shikijs/langs/rust");
        const loadGo = () => import("@shikijs/langs/go");
        const loadShell = () => import("@shikijs/langs/shellscript");
        const loadYaml = () => import("@shikijs/langs/yaml");
        const loadToml = () => import("@shikijs/langs/toml");
        const loadSql = () => import("@shikijs/langs/sql");
        const loadDiff = () => import("@shikijs/langs/diff");
        const loadSwift = () => import("@shikijs/langs/swift");
        export const bundledLanguages = {
          tsx: loadTsx,
          json: loadJson,
          css: loadCss,
          html: loadHtml,
          python: loadPython,
          rust: loadRust,
          go: loadGo,
          shellscript: loadShell,
          yaml: loadYaml,
          toml: loadToml,
          sql: loadSql,
          diff: loadDiff,
          swift: loadSwift,
        };
      `,
      resolveDir: process.cwd(),
    }));

    // Never ship Oniguruma WASM, @pierre/highlights, or its unused backend wrapper; use shiki-js exclusively.
    build.onResolve(
      {
        filter:
          /^(?:shiki\/(?:engine\/oniguruma|wasm)|@pierre\/highlights(?:\/themes\/loader)?)$|highlighter\/backends\/highlights\.js$/,
      },
      () => ({ path: "virtual:unused-highlighter", namespace: "viewer-virtual" }),
    );
    build.onLoad({ filter: /^virtual:unused-highlighter$/, namespace: "viewer-virtual" }, () => ({
      contents:
        "export const LiveTokenizer = undefined; export const codeToTokens = undefined; export const isSupportedLanguage = undefined; export class HighlightsHighlighter { constructor() { throw new Error('highlights backend disabled'); } }",
    }));
  },
};

await esbuild.build({
  entryPoints: ["src/index.js"],
  bundle: true,
  format: "esm",
  target: ["safari16", "chrome115"],
  minify: true,
  legalComments: "none",
  outfile: "plugin.js",
  plugins: [trimShikiPlugin],
  define: {
    "process.env.NODE_ENV": '"production"',
  },
});

const bytes = statSync("plugin.js").size;
console.log(`Built plugin.js (${bytes.toLocaleString()} bytes, ${(bytes / 1048576).toFixed(2)} MiB)`);
