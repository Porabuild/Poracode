import { describe, expect, it } from "vitest";
import { commandCodeCwdKey } from "./sessionFiles";

// Compatibility contract for the `cwd → projects/<dir>` mapping.
//
// `commandCodeCwdKey` must byte-match the Command Code CLI (v1.4.1)'s own
// `@sindresorhus/slugify@2.2.1` slug of the cwd, otherwise Poracode looks for
// session transcripts in a directory the CLI never writes to. Every expected
// value below is the literal 2.2.1 output for its input — do NOT regenerate
// them from a newer slugify without also confirming the CLI moved in lockstep.
// These literals represent the spelling after path resolution or raw-path fallback.
const cases = [
  // Fixtures already asserted in commandcode.test.ts.
  {
    name: "a macOS user project",
    cwd: "/Users/test-fixture-xyz/work/poracode",
    expected: "users-test-fixture-xyz-work-poracode",
  },
  {
    name: "a managed worktree path",
    cwd: "/Users/test-fixture-xyz/.poracode/worktrees/lc-bbea/lc-golden-pixel-8f39b4b5",
    expected: "users-test-fixture-xyz-poracode-worktrees-lc-bbea-lc-golden-pixel-8f39b4b5",
  },
  {
    name: "a resolved macOS temporary directory",
    cwd: "/private/var/T/cc-dbg-ca.ppww",
    expected: "private-var-t-cc-dbg-ca-ppww",
  },
  {
    name: "a Windows Command Code profile",
    cwd: "C:\\Users\\demo\\AppData\\Local\\CommandCode",
    expected: "c-users-demo-app-data-local-command-code",
  },
  // Doc-comment examples in sessionFiles.ts.
  {
    name: "a Windows app-data directory",
    cwd: "C:\\Users\\me\\AppData\\Local\\cc",
    expected: "c-users-me-app-data-local-cc",
  },
  // Windows drive paths (backslashes, spaces, trailing separators, case).
  {
    name: "a Windows drive path with spaces",
    cwd: "C:\\Users\\John Doe\\My Projects\\Poracode",
    expected: "c-users-john-doe-my-projects-poracode",
  },
  {
    name: "a Windows managed worktree",
    cwd: "E:\\work\\lightcode\\.poracode\\worktrees\\lc-test-slug-probe-xyz",
    expected: "e-work-lightcode-poracode-worktrees-lc-test-slug-probe-xyz",
  },
  { name: "a trailing Windows separator", cwd: "D:\\a\\b\\c\\", expected: "d-a-b-c" },
  {
    name: "a trailing AppData separator",
    cwd: "C:\\Users\\demo\\AppData\\",
    expected: "c-users-demo-app-data",
  },
  {
    name: "a lowercase Windows drive",
    cwd: "c:\\users\\demo\\lowercase-drive",
    expected: "c-users-demo-lowercase-drive",
  },
  {
    name: "a drive path with forward slashes",
    cwd: "c:/users/demo/forward-slash-windows",
    expected: "c-users-demo-forward-slash-windows",
  },
  { name: "a short DOS path component", cwd: "C:\\PROGRA~1\\APP", expected: "c-progra-1-app" },
  {
    name: "a Windows camel-cased component",
    cwd: "C:\\Users\\demo\\MyHTMLParser",
    expected: "c-users-demo-my-html-parser",
  },
  { name: "an uppercase Windows path", cwd: "C:\\USERS\\DEMO\\APP", expected: "c-users-demo-app" },
  { name: "digits in a Windows path", cwd: "C:\\a1\\b2\\c3", expected: "c-a1-b2-c3" },
  {
    name: "accents in a Windows path",
    cwd: "C:\\Users\\démö\\Projéct",
    expected: "c-users-demoe-project",
  },
  // UNC paths.
  {
    name: "a Windows share path",
    cwd: "\\\\SERVER\\share\\project",
    expected: "server-share-project",
  },
  {
    name: "a WSL share path",
    cwd: "\\\\wsl$\\Ubuntu\\home\\user\\proj",
    expected: "wsl-ubuntu-home-user-proj",
  },
  { name: "a forward-slash share path", cwd: "//server/share/dir", expected: "server-share-dir" },
  // WSL /mnt paths.
  {
    name: "a mounted WSL drive",
    cwd: "/mnt/c/Users/demo/project",
    expected: "mnt-c-users-demo-project",
  },
  {
    name: "spaces in a WSL path",
    cwd: "/mnt/d/work/light code",
    expected: "mnt-d-work-light-code",
  },
  // Dots, underscores, hyphens, consecutive/trailing separators.
  {
    name: "dots, underscores and hyphens",
    cwd: "/Users/test-fixture-xyz/a.b/c__d/e--f",
    expected: "users-test-fixture-xyz-a-b-c-d-e-f",
  },
  {
    name: "a dotted path component",
    cwd: "/Users/test-fixture-xyz/foo/.../bar",
    expected: "users-test-fixture-xyz-foo-bar",
  },
  {
    name: "a double filename extension",
    cwd: "/Users/test-fixture-xyz/x/y.tar.gz",
    expected: "users-test-fixture-xyz-x-y-tar-gz",
  },
  {
    name: "dot-prefixed directories",
    cwd: "/Users/test-fixture-xyz/.config/.commandcode",
    expected: "users-test-fixture-xyz-config-commandcode",
  },
  {
    name: "repeated POSIX separators",
    cwd: "/Users/test-fixture-xyz/a//b///c",
    expected: "users-test-fixture-xyz-a-b-c",
  },
  { name: "repeated Windows separators", cwd: "C:\\Users\\\\demo", expected: "c-users-demo" },
  {
    name: "a trailing POSIX separator",
    cwd: "/Users/test-fixture-xyz/a/b/",
    expected: "users-test-fixture-xyz-a-b",
  },
  { name: "a relative versioned filename", cwd: "my_app.v2-fix", expected: "my-app-v2-fix" },
  { name: "leading and trailing hyphens", cwd: "--demo--", expected: "demo" },
  { name: "a relative path with spaces", cwd: "My Project", expected: "my-project" },
  { name: "punctuation in a relative path", cwd: "Hello, World! (v2)", expected: "hello-world-v2" },
  // Uppercase, decamelize, digits.
  {
    name: "an uppercase POSIX path",
    cwd: "/Users/TEST-FIXTURE-XYZ/UPPER/Proj",
    expected: "users-test-fixture-xyz-upper-proj",
  },
  {
    name: "a camel-cased POSIX component",
    cwd: "/Users/test-fixture-xyz/APIResponse/v2",
    expected: "users-test-fixture-xyz-api-response-v2",
  },
  {
    name: "digits in a POSIX path",
    cwd: "/Users/test-fixture-xyz/proj123/v2",
    expected: "users-test-fixture-xyz-proj123-v2",
  },
  // Unicode: Cyrillic, CJK (dropped), accented Latin, German, macrons, emoji.
  {
    name: "Cyrillic path components",
    cwd: "/Users/test-fixture-xyz/пользователь/проект",
    expected: "users-test-fixture-xyz-polzovatel-proekt",
  },
  {
    name: "CJK path components",
    cwd: "/Users/test-fixture-xyz/用户/项目",
    expected: "users-test-fixture-xyz",
  },
  {
    name: "accents in a POSIX path",
    cwd: "/Users/test-fixture-xyz/café/naïve",
    expected: "users-test-fixture-xyz-cafe-naive",
  },
  {
    name: "German umlauts and sharp S",
    cwd: "/Users/test-fixture-xyz/Müller/straße",
    expected: "users-test-fixture-xyz-mueller-strasse",
  },
  {
    name: "Japanese names with macrons",
    cwd: "/Users/test-fixture-xyz/ōsaka/tōkyō",
    expected: "users-test-fixture-xyz-osaka-tokyo",
  },
  {
    name: "emoji in directory names",
    cwd: "/Users/test-fixture-xyz/🎉party/🚀rocket",
    expected: "users-test-fixture-xyz-party-rocket",
  },
  // Version-sensitive transliterations: slugify 3.0.0 (transliterate 2.x)
  // renders these differently (Œ→OE, Ə→a, 𝓀→k, 𝕆→O, ⓒ/ⓓ shift). Pinned to the
  // 2.2.1 bytes the v1.4.1 CLI writes; see the slug-diff probe under .tmp/.
  {
    name: "Latin ligatures in a path",
    cwd: "/Users/test-fixture-xyz/Œuvre/æther",
    expected: "users-test-fixture-xyz-uvre-aether",
  },
  {
    name: "schwa characters in a path",
    cwd: "/Users/test-fixture-xyz/Əli/ǝsgər",
    expected: "users-test-fixture-xyz-li-sg-r",
  },
  {
    name: "a script character in a path",
    cwd: "/Users/test-fixture-xyz/𝓀test",
    expected: "users-test-fixture-xyz-htest",
  },
  {
    name: "a double-struck character",
    cwd: "/Users/test-fixture-xyz/𝕆test",
    expected: "users-test-fixture-xyz-ntest",
  },
  {
    name: "circled letters in a path",
    cwd: "/Users/test-fixture-xyz/ⓒdir/ⓓdir",
    expected: "users-test-fixture-xyz-b-dir-c-dir",
  },
  // Apostrophes: 2.2.1 folds straight quotes into contractions but treats the
  // curly U+2019 as a separator; 3.0.0 folds both.
  {
    name: "curly apostrophes in a POSIX path",
    cwd: "/Users/test-fixture-xyz/o’brien/don’t",
    expected: "users-test-fixture-xyz-o-brien-don-t",
  },
  { name: "a straight apostrophe", cwd: "it's a test", expected: "its-a-test" },
  { name: "a curly apostrophe", cwd: "don’t stop", expected: "don-t-stop" },
  // Punctuation, dashes, ampersands.
  {
    name: "ampersands in path components",
    cwd: "/Users/test-fixture-xyz/R&D/A & B",
    expected: "users-test-fixture-xyz-r-and-d-a-and-b",
  },
  {
    name: "brackets and parentheses in a path",
    cwd: "/Users/test-fixture-xyz/My Project (v2)/dir [1]",
    expected: "users-test-fixture-xyz-my-project-v2-dir-1",
  },
  {
    name: "en and em dashes in a path",
    cwd: "/Users/test-fixture-xyz/a–b/c—d",
    expected: "users-test-fixture-xyz-a-b-c-d",
  },
  // Very long paths.
  { name: "a long path component", cwd: `/${"x".repeat(200)}`, expected: "x".repeat(200) },
  {
    name: "a deep POSIX path",
    cwd: `/Users/test-fixture-xyz/deep/${"a/".repeat(30)}leaf`,
    expected: `users-test-fixture-xyz-deep-${"a-".repeat(30)}leaf`,
  },
  {
    name: "a long Windows path",
    cwd: `C:\\${"LongFolderName\\".repeat(10)}`,
    expected: `c-${"long-folder-name-".repeat(10).slice(0, -1)}`,
  },
  // Empty cwd falls back to "root" for sessions but stays empty for MCP.
  { name: "an empty path for a session key", cwd: "", expected: "root" },
];

describe("commandCodeCwdKey", () => {
  it.each(cases)("$name", ({ cwd, expected }) => {
    expect(commandCodeCwdKey(cwd, "session")).toBe(expected);
  });

  it("an empty path for an MCP key", () => {
    expect(commandCodeCwdKey("", "mcp")).toBe("");
  });
});
