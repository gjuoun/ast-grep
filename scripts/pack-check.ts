import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const DIST_DIR = join(REPO_ROOT, "dist");

interface PackTarget {
  label: string;
  cwd: string;
  whitelist: string[];
}

const MAIN_WHITELIST = [
  "package.json",
  "LICENSE",
  "README.md",
  "lib/index.js",
  "index.d.ts",
  "versions.json",
];

const PLATFORM_WHITELIST = ["package.json", "bin/ast-grep"];

const PLATFORM_PKGS = [
  "ast-grep-darwin-arm64",
  "ast-grep-darwin-x64",
  "ast-grep-linux-arm64",
  "ast-grep-linux-x64",
];

const TOTAL_TARGETS = 1 + PLATFORM_PKGS.length;

async function runNpmPack(cwd: string): Promise<string> {
  const proc = Bun.spawn(
    ["npm", "pack", "--pack-destination", DIST_DIR, "--json"],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error("npm pack failed in " + cwd + ": " + stderr);
  }
  const parsed = JSON.parse(stdout);
  const filename: string = parsed[0].filename;
  return filename;
}

async function listTarballFiles(
  tarballPath: string,
): Promise<{ path: string; mode: number }[]> {
  const proc = Bun.spawn(["tar", "-tvzf", tarballPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error("tar -tvzf failed for " + tarballPath + ": " + stderr);
  }
  const lines = stdout.trim().split("\n").filter(Boolean);
  const files: { path: string; mode: number }[] = [];
  for (const line of lines) {
    // Example: -rwxr-xr-x  0 user group 12345 Jan  1 00:00 package/bin/ast-grep
    const parts = line.trim().split(/\s+/);
    const permString = parts[0];
    const rawPath = parts[parts.length - 1];
    if (permString.startsWith("d")) continue; // skip directories
    // strip leading "package/" prefix that npm pack always uses
    const relPath = rawPath.startsWith("package/")
      ? rawPath.slice("package/".length)
      : rawPath;
    const mode = permStringToMode(permString);
    files.push({ path: relPath, mode });
  }
  return files;
}

function permStringToMode(permString: string): number {
  // permString like "-rwxr-xr-x" (10 chars: type + 9 perm bits)
  const bits = permString.slice(1);
  let mode = 0;
  const triads = [bits.slice(0, 3), bits.slice(3, 6), bits.slice(6, 9)];
  for (const triad of triads) {
    let val = 0;
    if (triad[0] === "r") val += 4;
    if (triad[1] === "w") val += 2;
    if (triad[2] === "x" || triad[2] === "s" || triad[2] === "t") val += 1;
    mode = mode * 8 + val;
  }
  return mode;
}

function assertWhitelist(
  label: string,
  actual: string[],
  expected: string[],
  errors: string[],
) {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = expected.filter((f) => !actualSet.has(f));
  const extra = actual.filter((f) => !expectedSet.has(f));
  if (missing.length > 0) {
    errors.push(label + ": missing files: " + missing.join(", "));
  }
  if (extra.length > 0) {
    errors.push(label + ": unexpected extra files: " + extra.join(", "));
  }
}

async function main() {
  const errors: string[] = [];
  mkdirSync(DIST_DIR, { recursive: true });

  const rootPkgJson = JSON.parse(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
  );
  const versions = JSON.parse(
    readFileSync(join(REPO_ROOT, "versions.json"), "utf8"),
  );
  const rootVersion: string = rootPkgJson.version;
  const astGrepVersion: string = versions.astGrepVersion;

  if (rootVersion !== astGrepVersion) {
    errors.push(
      "version mismatch: root package.json version " +
        rootVersion +
        " !== versions.json astGrepVersion " +
        astGrepVersion,
    );
  }

  for (const [pkgName, pinnedVersion] of Object.entries(
    rootPkgJson.optionalDependencies ?? {},
  )) {
    if (pinnedVersion !== rootVersion) {
      errors.push(
        "optionalDependencies pin mismatch: " +
          pkgName +
          "@" +
          pinnedVersion +
          " !== " +
          rootVersion,
      );
    }
  }

  const results: { label: string; filename: string; size: number }[] = [];

  // main package
  {
    const filename = await runNpmPack(REPO_ROOT);
    const tarballPath = join(DIST_DIR, filename);
    const files = await listTarballFiles(tarballPath);
    assertWhitelist(
      "@gjuoun/ast-grep (main)",
      files.map((f) => f.path),
      MAIN_WHITELIST,
      errors,
    );
    const size = Bun.file(tarballPath).size;
    results.push({ label: "@gjuoun/ast-grep", filename, size });
  }

  // platform packages
  for (const pkg of PLATFORM_PKGS) {
    const cwd = join(REPO_ROOT, "platform", pkg);
    const pkgJsonPath = join(cwd, "package.json");
    if (!existsSync(pkgJsonPath)) {
      errors.push(pkg + ": package.json not found at " + pkgJsonPath);
      continue;
    }
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (pkgJson.version !== rootVersion) {
      errors.push(
        pkg +
          ": version " +
          pkgJson.version +
          " !== root version " +
          rootVersion,
      );
    }

    const filename = await runNpmPack(cwd);
    const tarballPath = join(DIST_DIR, filename);
    const files = await listTarballFiles(tarballPath);
    assertWhitelist(
      "@gjuoun/" + pkg,
      files.map((f) => f.path),
      PLATFORM_WHITELIST,
      errors,
    );

    const binEntry = files.find((f) => f.path === "bin/ast-grep");
    if (binEntry) {
      const isExecutable = (binEntry.mode & 0o111) !== 0;
      if (!isExecutable) {
        errors.push(
          pkg + ": bin/ast-grep lost executable mode in tarball (mode " +
            binEntry.mode.toString(8) +
            ")",
        );
      }
    }

    const size = Bun.file(tarballPath).size;
    results.push({ label: "@gjuoun/" + pkg, filename, size });
  }

  if (errors.length > 0) {
    console.error("FAIL " + (TOTAL_TARGETS - errors.length) + "/" + TOTAL_TARGETS);
    for (const err of errors) {
      console.error("  - " + err);
    }
    process.exit(1);
  }

  console.log("PASS " + TOTAL_TARGETS + "/" + TOTAL_TARGETS);
  console.log(
    "version coherence OK: root=" +
      rootVersion +
      " versions.json.astGrepVersion=" +
      astGrepVersion +
      " all platform packages + optionalDependencies pinned to " +
      rootVersion,
  );
  for (const r of results) {
    console.log("  " + r.label + " -> dist/" + r.filename + " (" + r.size + " bytes)");
  }
}

if (import.meta.main) {
  await main();
}
