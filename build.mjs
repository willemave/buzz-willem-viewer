import * as esbuild from "esbuild";
import { statSync } from "node:fs";

const trimShikiPlugin = {
  name: "trim-shiki",
  setup(build) {
    // Only ship Pierre's built-in light/dark themes, not 60+ unused Shiki themes or vibrant variants.
    build.onResolve({ filter: /(?:^@shikijs\/themes\/.+|pierre-(?:light|dark)-vibrant)/ }, () => ({
      path: "virtual:noop-theme",
      namespace: "viewer-virtual",
    }));
    build.onLoad({ filter: /^virtual:noop-theme$/, namespace: "viewer-virtual" }, () => ({
      contents: "export default {};",
    }));

    // Curated JS-engine languages; TSX grammar cleanly covers TS, TSX, JS, and JSX.
    build.onResolve({ filter: /^shiki\/langs$/ }, () => ({
      path: "virtual:langs",
      namespace: "viewer-virtual",
    }));
    build.onLoad({ filter: /^virtual:langs$/, namespace: "viewer-virtual" }, () => ({
      contents: `
        import tsx from "@shikijs/langs/tsx";
        import json from "@shikijs/langs/json";
        import css from "@shikijs/langs/css";
        import html from "@shikijs/langs/html";
        import python from "@shikijs/langs/python";
        import rust from "@shikijs/langs/rust";
        import go from "@shikijs/langs/go";
        import shellscript from "@shikijs/langs/shellscript";
        import yaml from "@shikijs/langs/yaml";
        import toml from "@shikijs/langs/toml";
        import sql from "@shikijs/langs/sql";
        import diff from "@shikijs/langs/diff";
        import swift from "@shikijs/langs/swift";
        const wrap = (g) => async () => ({ default: g });
        export const bundledLanguages = {
          tsx: wrap(tsx),
          typescript: wrap(tsx),
          ts: wrap(tsx),
          javascript: wrap(tsx),
          js: wrap(tsx),
          jsx: wrap(tsx),
          json: wrap(json),
          jsonl: wrap(json),
          css: wrap(css),
          scss: wrap(css),
          html: wrap(html),
          xml: wrap(html),
          python: wrap(python),
          py: wrap(python),
          rust: wrap(rust),
          rs: wrap(rust),
          go: wrap(go),
          zsh: wrap(shellscript),
          bash: wrap(shellscript),
          sh: wrap(shellscript),
          shellscript: wrap(shellscript),
          yaml: wrap(yaml),
          yml: wrap(yaml),
          toml: wrap(toml),
          sql: wrap(sql),
          diff: wrap(diff),
          patch: wrap(diff),
          swift: wrap(swift),
        };
      `,
      resolveDir: process.cwd(),
    }));

    // Never ship Oniguruma WASM or @pierre/highlights; use shiki-js exclusively.
    build.onResolve(
      { filter: /^(?:shiki\/(?:engine\/oniguruma|wasm)|@pierre\/highlights(?:\/themes\/loader)?)$/ },
      () => ({ path: "virtual:unused-highlighter", namespace: "viewer-virtual" }),
    );
    build.onLoad({ filter: /^virtual:unused-highlighter$/, namespace: "viewer-virtual" }, () => ({
      contents:
        "export const LiveTokenizer = undefined; export const codeToTokens = undefined; export const isSupportedLanguage = undefined;",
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
