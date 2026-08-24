const path = require("node:path");
const { existsSync, accessSync, constants } = require("node:fs");
const { test, expect, beforeEach, afterAll } = require("bun:test");

const modulePath = require.resolve("../lib/index.js");

const ORIGINAL = {
  platform: process.env.GJUOUN_AST_GREP_TEST_PLATFORM,
  arch: process.env.GJUOUN_AST_GREP_TEST_ARCH,
};

beforeEach(() => {
  delete process.env.GJUOUN_AST_GREP_TEST_PLATFORM;
  delete process.env.GJUOUN_AST_GREP_TEST_ARCH;
  delete require.cache[modulePath];
});

afterAll(() => {
  if (ORIGINAL.platform === undefined) delete process.env.GJUOUN_AST_GREP_TEST_PLATFORM;
  else process.env.GJUOUN_AST_GREP_TEST_PLATFORM = ORIGINAL.platform;
  if (ORIGINAL.arch === undefined) delete process.env.GJUOUN_AST_GREP_TEST_ARCH;
  else process.env.GJUOUN_AST_GREP_TEST_ARCH = ORIGINAL.arch;
});

function freshRequire() {
  delete require.cache[modulePath];
  return require(modulePath);
}

test("(a) native resolves to an existing, executable file", () => {
  const { astGrepPath } = freshRequire();
  expect(typeof astGrepPath).toBe("string");
  expect(existsSync(astGrepPath)).toBe(true);
  expect(() => accessSync(astGrepPath, constants.X_OK)).not.toThrow();
});

test("(b) unsupported platform throws with package name and install hint", () => {
  process.env.GJUOUN_AST_GREP_TEST_PLATFORM = "win32";
  process.env.GJUOUN_AST_GREP_TEST_ARCH = "x64";
  expect(() => freshRequire()).toThrow(/@gjuoun\/ast-grep-win32-x64/);
  delete require.cache[modulePath];
  expect(() => freshRequire()).toThrow(/npm install -O/);
});

test("(b2) unsupported linux arch throws with glibc-only hint (no musl package exists)", () => {
  process.env.GJUOUN_AST_GREP_TEST_PLATFORM = "linux";
  process.env.GJUOUN_AST_GREP_TEST_ARCH = "ia32";
  expect(() => freshRequire()).toThrow(/@gjuoun\/ast-grep-linux-ia32/);
  delete require.cache[modulePath];
  // ast-grep upstream ships gnu (glibc) builds only, unlike fd which has a real
  // "-musl" package to suggest — the hint must not point at a package that doesn't exist.
  expect(() => freshRequire()).toThrow(/glibc \(gnu\) builds only/);
});

test("(c) env override linux/x64 resolves via workspaces link", () => {
  process.env.GJUOUN_AST_GREP_TEST_PLATFORM = "linux";
  process.env.GJUOUN_AST_GREP_TEST_ARCH = "x64";
  const { astGrepPath } = freshRequire();
  expect(astGrepPath).toContain("ast-grep-linux-x64");
  expect(astGrepPath.endsWith(path.join("bin", "ast-grep"))).toBe(true);
  expect(existsSync(astGrepPath)).toBe(true);
});

test("(d) env override darwin/x64 resolves via workspaces link", () => {
  process.env.GJUOUN_AST_GREP_TEST_PLATFORM = "darwin";
  process.env.GJUOUN_AST_GREP_TEST_ARCH = "x64";
  const { astGrepPath } = freshRequire();
  expect(astGrepPath).toContain("ast-grep-darwin-x64");
  expect(astGrepPath.endsWith(path.join("bin", "ast-grep"))).toBe(true);
  expect(existsSync(astGrepPath)).toBe(true);
});
