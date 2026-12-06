const TEST_DIR_EXACT = new Set([
  "test",
  "tests",
  "__tests__",
  "__mocks__",
  "__snapshots__",
  "testdata",
  "test_data",
  "test-data",
  "testfixtures",
  "test_fixtures",
  "test-fixtures",
  "testhelpers",
  "test_helpers",
  "test-helpers",
  "testutils",
  "test_utils",
  "test-utils",
  "testdoubles",
  "test_doubles",
  "test-doubles",
  "e2e",
]);

const TEST_DIR_QUALIFIED_RE =
  /^(?:unit|integration|functional|e2e|end[-_]?to[-_]?end|ui|snapshot|screenshot|smoke|acceptance|contract|browser|golden|regression|component|instrumented|instrumentation|robolectric|android|ios|jvm|js|common|native|desktop|api|rpc|db|sql|spec)[-_.]?tests?$/i;

// Case-sensitive test target folders like CheckoutTests, AppUITests, and .NET MyApp.Tests.
const TEST_DIR_SUFFIX_RE = /(?:[A-Za-z0-9]Tests|\.[A-Za-z0-9]*Tests?)$/;
const AB_TEST_DIR_RE = /^(?:ab|split)[-_.]?tests?$/i;

// Non-code extensions where "spec" normally refers to an API/design spec rather than tests.
const SPEC_NON_CODE_EXTS = new Set([
  "md",
  "mdx",
  "txt",
  "rst",
  "adoc",
  "yaml",
  "yml",
  "json",
  "jsonc",
  "toml",
  "xml",
  "ini",
  "cfg",
  "conf",
  "proto",
  "graphql",
  "gql",
  "avsc",
  "thrift",
  "openapi",
  "html",
  "htm",
  "css",
  "scss",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "pdf",
  "podspec",
  "gemspec",
  "spec",
]);

// Languages where PascalCase *Test / *Tests / *TestCase / *IT / *Spec / Test* is standard.
const PASCAL_TEST_EXTS = new Set([
  "java",
  "kt",
  "kts",
  "scala",
  "groovy",
  "swift",
  "m",
  "mm",
  "cs",
  "fs",
  "vb",
  "php",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hh",
  "hpp",
  "hxx",
  "dart",
  "cls",
  "apex",
]);

const SPECIAL_TEST_FILES = new Set([
  "conftest.py",
  "spec_helper.rb",
  "rails_helper.rb",
  "test_helper.rb",
  "setuptests.js",
  "setuptests.ts",
  "setuptests.jsx",
  "setuptests.tsx",
  "setup-tests.js",
  "setup-tests.ts",
  "setup_tests.py",
]);

const TEST_STEM_SUFFIX_RE = /(?:^|[._-])(?:tests?|unittests?)$/;
const TEST_STEM_PREFIX_RE = /^tests?[_.-]/;
const TEST_STEM_INFIX_RE = /\.tests?\./;
const TEST_STEM_HELPER_RE =
  /(?:^|[._-])tests?[._-](?:helpers?|utils?|fixtures?|mocks?|stubs?|fakes?|doubles?|data|cases?|suites?|runners?|setup|support|factor(?:y|ies)|specs?)$/;

const SPEC_STEM_SUFFIX_RE = /(?:^|[._-])(?:specs?|e2e)$/;
const SPEC_STEM_PREFIX_RE = /^specs?[_.-]/;
const SPEC_STEM_INFIX_RE = /\.specs?\./;

const PASCAL_SPEC_EXTS = new Set(["scala", "groovy"]);

const PASCAL_TEST_SUFFIX_RE = /(?:Tests?|TestCase|TestSuite)$/;
const PASCAL_SPEC_SUFFIX_RE = /Specs?$/;
const PASCAL_IT_SUFFIX_RE = /[a-z0-9]IT(?:Case)?$/;
const PASCAL_TEST_PREFIX_RE = /^Test[A-Z]/;

/**
 * Classifies whether a repository-relative file path is a test file across common languages.
 * Avoids naive substring matching so non-test names like `latest.ts`, `contest.go`,
 * `ab_test/allocator.go`, `SpeedTest.tsx`, or `openapi.spec.yaml` are preserved.
 */
export function isTestFilePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return false;
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;

  const fileName = segments[segments.length - 1];
  const lowerName = fileName.toLowerCase();
  const dotIdx = fileName.lastIndexOf(".");
  const ext = dotIdx > 0 ? lowerName.slice(dotIdx + 1) : "";
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName.startsWith(".") ? "" : fileName;
  const lowerStem = stem.toLowerCase();

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    const lowerSeg = seg.toLowerCase();
    if (AB_TEST_DIR_RE.test(lowerSeg)) continue;
    if (TEST_DIR_EXACT.has(lowerSeg) || TEST_DIR_QUALIFIED_RE.test(lowerSeg) || TEST_DIR_SUFFIX_RE.test(seg)) {
      return true;
    }
    if ((lowerSeg === "spec" || lowerSeg === "specs") && !SPEC_NON_CODE_EXTS.has(ext)) {
      return true;
    }
  }

  if (SPECIAL_TEST_FILES.has(lowerName)) return true;
  if (
    lowerName.endsWith(".snap") ||
    lowerName.endsWith(".bats") ||
    lowerName.endsWith(".tftest.hcl") ||
    lowerName.endsWith(".tftest.json")
  ) {
    return true;
  }

  if (!stem) return false;

  if (
    TEST_STEM_SUFFIX_RE.test(lowerStem) ||
    TEST_STEM_PREFIX_RE.test(lowerStem) ||
    TEST_STEM_INFIX_RE.test(lowerStem) ||
    TEST_STEM_HELPER_RE.test(lowerStem)
  ) {
    return true;
  }

  if (!SPEC_NON_CODE_EXTS.has(ext)) {
    if (SPEC_STEM_SUFFIX_RE.test(lowerStem) || SPEC_STEM_PREFIX_RE.test(lowerStem) || SPEC_STEM_INFIX_RE.test(lowerStem)) {
      return true;
    }
  }

  if (PASCAL_TEST_EXTS.has(ext)) {
    if (PASCAL_TEST_SUFFIX_RE.test(stem) || PASCAL_IT_SUFFIX_RE.test(stem) || PASCAL_TEST_PREFIX_RE.test(stem)) {
      return true;
    }
    if (PASCAL_SPEC_EXTS.has(ext) && PASCAL_SPEC_SUFFIX_RE.test(stem)) {
      return true;
    }
  }

  return false;
}

/**
 * Classifies a diff file entry. Renames between production and test paths remain visible
 * so production deletions/moves are not hidden unintentionally.
 */
export function isTestDiffFile(file) {
  if (!file || !isTestFilePath(file.path)) return false;
  if (file.from && !isTestFilePath(file.from)) return false;
  return true;
}
