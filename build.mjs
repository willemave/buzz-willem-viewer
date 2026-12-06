import * as esbuild from "esbuild";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";

const require = createRequire(import.meta.url);

const LANG_IDS = [
  "tsx",
  "json",
  "jsonc",
  "css",
  "html",
  "xml",
  "python",
  "rust",
  "go",
  "shellscript",
  "yaml",
  "toml",
  "sql",
  "diff",
  "swift",
  "docker",
  "make",
  "ini",
  "dotenv",
  "log",
  "proto",
  "prisma",
  "kotlin",
  "hcl",
  "graphql",
  "java",
];

// Embedded grammar dependencies (avoiding duplicate bytes in the bundle).
const LANG_DEPS = {
  html: ["javascript", "css"],
  xml: ["java"],
  graphql: ["javascript", "typescript", "jsx", "tsx"],
};

const TSX_ALIASES = {
  javascript: { name: "javascript", scopeName: "source.js" },
  typescript: { name: "typescript", scopeName: "source.ts" },
  jsx: { name: "jsx", scopeName: "source.js.jsx" },
};

const KEEP_THEME_COLOR_RE =
  /^(?:editor\.(?:background|foreground|selectionBackground|lineHighlightBackground)|foreground|diffEditor\.|gitDecoration\.(?:added|deleted|modified)ResourceForeground|terminal\.ansi(?:Green|Red|Blue))/;

function deflateBase64(data) {
  const buf = typeof data === "string" ? Buffer.from(data) : data;
  return deflateRawSync(buf, { level: 9 }).toString("base64");
}

function minifyCssText(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{:;,>~+])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

async function buildCompressedLangsModule() {
  const payloads = {};
  for (const id of LANG_IDS) {
    const mod = await import(`@shikijs/langs/${id}`);
    const list = Array.isArray(mod.default) ? mod.default : [mod.default];
    const primary = list.find((g) => g.name === id) || list[list.length - 1];
    payloads[id] = deflateBase64(JSON.stringify(primary));
  }
  return `
    import { inflateJson } from "./src/inflate.js";
    const PAYLOADS = ${JSON.stringify(payloads)};
    const DEPS = ${JSON.stringify(LANG_DEPS)};
    const ALIASES = ${JSON.stringify(TSX_ALIASES)};
    const cache = new Map();
    function loadOne(id) {
      if (ALIASES[id]) {
        return loadOne("tsx").then((g) => ({ ...g, ...ALIASES[id] }));
      }
      let p = cache.get(id);
      if (!p) {
        p = inflateJson(PAYLOADS[id]);
        cache.set(id, p);
      }
      return p;
    }
    function makeLoader(id) {
      return async () => {
        const deps = DEPS[id];
        const grammars = deps
          ? await Promise.all([...deps.map(loadOne), loadOne(id)])
          : [await loadOne(id)];
        return { default: grammars };
      };
    }
    export const bundledLanguages = Object.fromEntries(
      Object.keys(PAYLOADS).map((id) => [id, makeLoader(id)]),
    );
  `;
}

async function buildCompressedPierreThemesModule(pierreCollectionPath) {
  const themingRequire = createRequire(pierreCollectionPath);
  const modulesDir = resolve(dirname(pierreCollectionPath), "../modules");
  const encodeTheme = async (name) => {
    const file = themingRequire.resolve(`@pierre/theme/${name}`);
    const mod = await import(file);
    const raw = mod.default;
    const colors = {};
    for (const [k, v] of Object.entries(raw.colors || {})) {
      if (KEEP_THEME_COLOR_RE.test(k)) colors[k] = v;
    }
    return deflateBase64(
      JSON.stringify({
        name: raw.name,
        type: raw.type,
        colors,
        tokenColors: raw.tokenColors,
      }),
    );
  };
  const [darkB64, lightB64] = await Promise.all([encodeTheme("pierre-dark"), encodeTheme("pierre-light")]);
  return `
    import { createThemeCollection } from ${JSON.stringify(resolve(modulesDir, "createThemeCollection.js"))};
    import { createTheme } from ${JSON.stringify(resolve(modulesDir, "createTheme.js"))};
    import { inflateJson } from "./src/inflate.js";
    const THEMES = {
      "pierre-dark": { scheme: "dark", display: "Pierre Dark", b64: ${JSON.stringify(darkB64)} },
      "pierre-light": { scheme: "light", display: "Pierre Light", b64: ${JSON.stringify(lightB64)} },
    };
    const cache = new Map();
    export const pierreThemes = createThemeCollection({
      themes: Object.entries(THEMES).map(([name, cfg]) =>
        createTheme({
          name,
          collection: "pierre",
          colorScheme: cfg.scheme,
          displayName: cfg.display,
          load: () => {
            let p = cache.get(name);
            if (!p) {
              p = inflateJson(cfg.b64).then((t) => ({ default: t }));
              cache.set(name, p);
            }
            return p;
          },
        }),
      ),
    });
  `;
}

async function compressPdfModule(specifier) {
  const filePath = require.resolve(specifier);
  const raw = readFileSync(filePath, "utf8");
  const { code } = await esbuild.transform(raw, {
    minify: true,
    legalComments: "none",
    target: ["safari16", "chrome115"],
  });
  const b64 = deflateBase64(code);
  return `
    import { importCompressedModule } from "./src/inflate.js";
    export const __load = () => importCompressedModule(${JSON.stringify(b64)});
  `;
}

const trimShikiPlugin = {
  name: "trim-shiki",
  setup(build) {
    // Only ship Pierre's base light/dark themes, compressed lazily.
    build.onResolve({ filter: /(?:^@shikijs\/themes\/.+|pierre-(?:light|dark)-.+)/ }, () => ({
      path: "virtual:noop-theme",
      namespace: "viewer-virtual",
    }));
    build.onLoad({ filter: /^virtual:noop-theme$/, namespace: "viewer-virtual" }, () => ({
      contents: "export default {};",
    }));

    // Replace @pierre/theming/dist/collections/pierre.js with compressed 2-theme collection.
    build.onResolve({ filter: /(?:^|\.|\/)collections\/pierre\.js$/ }, async (args) => {
      if (args.pluginData?.bypass || !args.resolveDir.includes("@pierre")) return undefined;
      const resolved = await build.resolve(args.path, {
        resolveDir: args.resolveDir,
        kind: args.kind,
        pluginData: { bypass: true },
      });
      return { path: `virtual:pierre-themes:${resolved.path}`, namespace: "viewer-virtual" };
    });
    build.onLoad({ filter: /^virtual:pierre-themes:/, namespace: "viewer-virtual" }, async (args) => {
      const realPath = args.path.slice("virtual:pierre-themes:".length);
      return {
        contents: await buildCompressedPierreThemesModule(realPath),
        resolveDir: process.cwd(),
      };
    });

    // Compress lazy pdfjs-dist modules (~1.54 MiB -> ~630 KiB, zero startup JS parse).
    build.onResolve({ filter: /^pdfjs-dist\/build\/pdf(?:\.worker)?\.min\.mjs$/ }, (args) => ({
      path: `virtual:pdfjs:${args.path}`,
      namespace: "viewer-virtual",
    }));
    build.onLoad({ filter: /^virtual:pdfjs:/, namespace: "viewer-virtual" }, async (args) => ({
      contents: await compressPdfModule(args.path.slice("virtual:pdfjs:".length)),
      resolveDir: process.cwd(),
    }));

    // Compressed, deduplicated lazy Shiki grammars (~683 KiB -> ~165 KiB).
    build.onResolve({ filter: /^shiki\/langs$/ }, () => ({
      path: "virtual:langs",
      namespace: "viewer-virtual",
    }));
    build.onLoad({ filter: /^virtual:langs$/, namespace: "viewer-virtual" }, async () => ({
      contents: await buildCompressedLangsModule(),
      resolveDir: process.cwd(),
    }));

    // Deduplicate hast-util-to-html deterministically across @pierre/diffs (9.0.5) and @shikijs/core (9.0.7).
    let canonicalHastToHtml = null;
    build.onResolve({ filter: /^hast-util-to-html$/ }, async (args) => {
      if (args.pluginData?.deduped) return undefined;
      if (!canonicalHastToHtml) {
        canonicalHastToHtml = build
          .resolve(args.path, {
            resolveDir: realpathSync(resolve(process.cwd(), "node_modules/@pierre/diffs")),
            kind: "import-statement",
            pluginData: { deduped: true },
          })
          .then((resolved) => resolved.path || "");
      }
      const resolvedPath = await canonicalHastToHtml;
      return resolvedPath ? { path: resolvedPath } : undefined;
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

    // Minify @pierre/diffs SVG sprite whitespace and our inline CSS templates.
    build.onLoad({ filter: /@pierre\/diffs\/dist\/sprite\.js$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace(/>\s+</g, "><").replace(/\s{2,}/g, " "),
      loader: "js",
    }));
    build.onLoad({ filter: /src\/ui\/(?:styles|comments)\.js$/ }, (args) => {
      const source = readFileSync(args.path, "utf8").replace(
        /(export const (?:VIEWER_CSS|COMMENT_CSS)\s*=\s*`)([\s\S]*?)(`;)/g,
        (_, pre, css, post) => `${pre}${minifyCssText(css)}${post}`,
      );
      return { contents: source, loader: "js" };
    });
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
