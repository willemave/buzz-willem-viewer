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

    // Deduplicate javascript/typescript/jsx grammars (pulled in by html.mjs and graphql.mjs) via the bundled tsx grammar.
    const tsxAliasSpecs = {
      javascript: { name: "javascript", scopeName: "source.js" },
      typescript: { name: "typescript", scopeName: "source.ts" },
      jsx: { name: "jsx", scopeName: "source.js.jsx" },
    };
    build.onResolve(
      { filter: /(?:^@shikijs\/langs\/(javascript|typescript|jsx)$|\/(javascript|typescript|jsx)\.mjs$)/ },
      (args) => {
        if (args.resolveDir.includes("@shikijs") || args.path.includes("@shikijs/langs")) {
          const match = args.path.match(/(javascript|typescript|jsx)(?:\.mjs)?$/);
          if (match) {
            return { path: `virtual:tsx-alias:${match[1]}`, namespace: "viewer-virtual" };
          }
        }
        return undefined;
      },
    );
    build.onLoad({ filter: /^virtual:tsx-alias:/, namespace: "viewer-virtual" }, (args) => {
      const key = args.path.slice("virtual:tsx-alias:".length);
      const spec = tsxAliasSpecs[key] || tsxAliasSpecs.javascript;
      return {
        contents: `
          import tsx from "@shikijs/langs/tsx";
          export default tsx.map((g, i) => (i === 0 ? { ...g, name: ${JSON.stringify(spec.name)}, scopeName: ${JSON.stringify(spec.scopeName)} } : g));
        `,
        resolveDir: process.cwd(),
      };
    });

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
        const loadJsonc = () => import("@shikijs/langs/jsonc");
        const loadCss = () => import("@shikijs/langs/css");
        const loadHtml = () => import("@shikijs/langs/html");
        const loadXml = () => import("@shikijs/langs/xml");
        const loadPython = () => import("@shikijs/langs/python");
        const loadRust = () => import("@shikijs/langs/rust");
        const loadGo = () => import("@shikijs/langs/go");
        const loadShell = () => import("@shikijs/langs/shellscript");
        const loadYaml = () => import("@shikijs/langs/yaml");
        const loadToml = () => import("@shikijs/langs/toml");
        const loadSql = () => import("@shikijs/langs/sql");
        const loadDiff = () => import("@shikijs/langs/diff");
        const loadSwift = () => import("@shikijs/langs/swift");
        const loadDocker = () => import("@shikijs/langs/docker");
        const loadMake = () => import("@shikijs/langs/make");
        const loadIni = () => import("@shikijs/langs/ini");
        const loadDotenv = () => import("@shikijs/langs/dotenv");
        const loadLog = () => import("@shikijs/langs/log");
        const loadProto = () => import("@shikijs/langs/proto");
        const loadPrisma = () => import("@shikijs/langs/prisma");
        const loadKotlin = () => import("@shikijs/langs/kotlin");
        const loadHcl = () => import("@shikijs/langs/hcl");
        const loadGraphql = () => import("@shikijs/langs/graphql");
        const loadJava = () => import("@shikijs/langs/java");
        export const bundledLanguages = {
          tsx: loadTsx,
          json: loadJson,
          jsonc: loadJsonc,
          css: loadCss,
          html: loadHtml,
          xml: loadXml,
          python: loadPython,
          rust: loadRust,
          go: loadGo,
          shellscript: loadShell,
          yaml: loadYaml,
          toml: loadToml,
          sql: loadSql,
          diff: loadDiff,
          swift: loadSwift,
          docker: loadDocker,
          make: loadMake,
          ini: loadIni,
          dotenv: loadDotenv,
          log: loadLog,
          proto: loadProto,
          prisma: loadPrisma,
          kotlin: loadKotlin,
          hcl: loadHcl,
          graphql: loadGraphql,
          java: loadJava,
        };
      `,
      resolveDir: process.cwd(),
    }));

    // Deduplicate hast-util-to-html across @pierre/diffs (9.0.5) and @shikijs/core (9.0.7).
    let canonicalHastToHtml = null;
    build.onResolve({ filter: /^hast-util-to-html$/ }, async (args) => {
      if (args.pluginData?.deduped) return undefined;
      if (!canonicalHastToHtml) {
        const resolved = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { deduped: true },
        });
        if (resolved.path) canonicalHastToHtml = resolved.path;
        return resolved;
      }
      return { path: canonicalHastToHtml };
    });

    // Never ship Oniguruma WASM, @pierre/highlights, unused streaming/editor highlighters, or Shiki theme lists.
    build.onResolve(
      {
        filter:
          /^(?:shiki\/(?:engine\/oniguruma|wasm)|@pierre\/highlights(?:\/themes\/loader)?)$|\/(?:backends\/highlights|highlights-editor|highlights-stream|shiki-editor|shiki-stream)\.js$|(?:^|\.|\/)collections\/shiki\.js$/,
      },
      (args) => {
        if (args.path.endsWith("collections/shiki.js") && !args.resolveDir.includes("@pierre")) {
          return undefined;
        }
        return { path: "virtual:unused-highlighter", namespace: "viewer-virtual" };
      },
    );
    build.onLoad({ filter: /^virtual:unused-highlighter$/, namespace: "viewer-virtual" }, () => ({
      contents:
        "export const LiveTokenizer = undefined; export const codeToTokens = undefined; export const isSupportedLanguage = undefined; export const ShikiStreamTokenizer = undefined; export const ShikiEditorTokenizer = undefined; export const HighlightsEditorTokenizer = undefined; export const HighlightsStreamTokenizer = undefined; export const shikiThemes = { getThemes: () => [] }; export default {}; export class HighlightsHighlighter { constructor() { throw new Error('highlights backend disabled'); } }",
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
