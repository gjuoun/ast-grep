"use strict";

const PLATFORM_TO_PKG = {
  "darwin-arm64": "ast-grep-darwin-arm64",
  "darwin-x64": "ast-grep-darwin-x64",
  "linux-x64": "ast-grep-linux-x64",
  "linux-arm64": "ast-grep-linux-arm64",
};

const platform = process.env.GJUOUN_AST_GREP_TEST_PLATFORM || process.platform;
const arch = process.env.GJUOUN_AST_GREP_TEST_ARCH || process.arch;
const key = platform + "-" + arch;
const pkg = "@gjuoun/" + (PLATFORM_TO_PKG[key] || "ast-grep-" + key);

function resolveFailure(cause) {
  let hint = "npm install -O " + pkg;
  if (platform === "linux") {
    hint += "; note upstream ast-grep publishes glibc (gnu) builds only — no musl build exists for Alpine/musl hosts";
  }
  const reason = cause ? " (" + cause.message + ")" : "";
  return new Error(
    "@gjuoun/ast-grep: no ast-grep binary for platform=" + platform + " arch=" + arch +
      ". Expected package " + pkg + ". Fix: " + hint + reason,
  );
}

let astGrepPath;
if (!PLATFORM_TO_PKG[key]) {
  throw resolveFailure();
} else {
  try {
    astGrepPath = require.resolve(pkg + "/bin/ast-grep");
  } catch (err) {
    throw resolveFailure(err);
  }
}

module.exports = { astGrepPath };
