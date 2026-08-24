import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { sha256Hex, verifyBuffer, runFetch } from "./fetch";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const REAL_VERSIONS_PATH = join(REPO_ROOT, "versions.json");
const REAL_PLATFORM_DIR = join(REPO_ROOT, "platform");

let realVersionsSnapshot: Buffer;
let realPlatformSnapshot: Map<string, Buffer> | null;

function snapshotTree(dir: string): Map<string, Buffer> | null {
  if (!existsSync(dir)) return null;
  const result = new Map<string, Buffer>();
  function walk(d: string, prefix: string) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      const rel = prefix ? join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(p, rel);
      } else {
        result.set(rel, readFileSync(p));
      }
    }
  }
  walk(dir, "");
  return result;
}

function expectTreesEqual(
  before: Map<string, Buffer> | null,
  after: Map<string, Buffer> | null,
) {
  if (before === null) {
    expect(after).toBe(null);
    return;
  }
  expect(after).not.toBe(null);
  const afterMap = after as Map<string, Buffer>;
  expect(afterMap.size).toBe(before.size);
  for (const [rel, bytes] of before) {
    expect(afterMap.has(rel)).toBe(true);
    expect((afterMap.get(rel) as Buffer).equals(bytes)).toBe(true);
  }
}

// ast-grep release assets are flat zips (a single "ast-grep" member, no nested
// version-named directory like fd's tarballs), so the fixture builder just zips one
// file with `zip -j` (junk paths) instead of shelling out to `tar -czf`.
async function buildZip(memberName: string, content: Uint8Array): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "ast-grep-fixture-"));
  writeFileSync(join(dir, memberName), content);
  const zipPath = join(dir, "out.zip");
  const proc = Bun.spawn(["zip", "-q", "-j", zipPath, join(dir, memberName)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  await proc.exited;
  const bytes = readFileSync(zipPath);
  const out = new Uint8Array(bytes);
  rmSync(dir, { recursive: true, force: true });
  return out;
}

beforeAll(() => {
  realVersionsSnapshot = readFileSync(REAL_VERSIONS_PATH);
  realPlatformSnapshot = snapshotTree(REAL_PLATFORM_DIR);
});

afterAll(() => {
  const after = readFileSync(REAL_VERSIONS_PATH);
  expect(after.equals(realVersionsSnapshot)).toBe(true);
  expectTreesEqual(realPlatformSnapshot, snapshotTree(REAL_PLATFORM_DIR));
});

describe("sha256Hex", () => {
  test("(a) known vector: empty string", () => {
    const expected = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
    expect(expected).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex(new Uint8Array())).toBe(expected);
  });
});

describe("verifyBuffer", () => {
  test("(b) correct sha256 returns hex", () => {
    const buf = new TextEncoder().encode("hello");
    const hex = sha256Hex(buf);
    expect(verifyBuffer(buf, hex)).toBe(hex);
  });

  test("(b) incorrect expected throws", () => {
    const buf = new TextEncoder().encode("hello");
    expect(() => verifyBuffer(buf, "0".repeat(64))).toThrow();
  });

  test("(b) null expected returns computed value (TOFU)", () => {
    const buf = new TextEncoder().encode("hello");
    const hex = sha256Hex(buf);
    expect(verifyBuffer(buf, null)).toBe(hex);
  });
});

describe("module import", () => {
  test("(c) importing triggers no network calls or file writes", async () => {
    let called = false;
    const originalFetch = globalThis.fetch;
    (globalThis as any).fetch = async (...args: unknown[]) => {
      called = true;
      return (originalFetch as any)(...args);
    };
    const beforeSnapshot = snapshotTree(REAL_PLATFORM_DIR);
    const beforeVersions = readFileSync(REAL_VERSIONS_PATH);
    try {
      await import("./fetch?zero-effects-check");
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(called).toBe(false);
    expectTreesEqual(beforeSnapshot, snapshotTree(REAL_PLATFORM_DIR));
    expect(readFileSync(REAL_VERSIONS_PATH).equals(beforeVersions)).toBe(true);
  });
});

describe("runFetch", () => {
  test("(d) sha256 mismatch (download vs. API digest) throws and leaves temp state untouched", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ast-grep-test-d-"));
    const versionsPath = join(tmp, "versions.json");
    const outDir = join(tmp, "platform");
    const target = "aarch64-apple-darwin";
    const pkg = "ast-grep-darwin-arm64";
    const astGrepVersion = "0.45.2";
    const seeded = {
      astGrepVersion,
      targets: { [target]: { sha256: null, pkg } },
    };
    writeFileSync(versionsPath, JSON.stringify(seeded, null, 2));
    const before = readFileSync(versionsPath);

    const badBytes = await buildZip("ast-grep", new TextEncoder().encode("bad-bytes"));

    await expect(
      runFetch({
        download: async () => badBytes,
        fetchDigest: async () => "0".repeat(64),
        versionsPath,
        outDir,
      }),
    ).rejects.toThrow();

    const after = readFileSync(versionsPath);
    expect(after.equals(before)).toBe(true);
    expect(existsSync(outDir)).toBe(false);

    rmSync(tmp, { recursive: true, force: true });
  });

  test("(d2) pinned sha256 drift from GitHub API throws before downloading", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ast-grep-test-d2-"));
    const versionsPath = join(tmp, "versions.json");
    const outDir = join(tmp, "platform");
    const target = "aarch64-apple-darwin";
    const pkg = "ast-grep-darwin-arm64";
    const astGrepVersion = "0.45.2";
    const pinnedHex = "a".repeat(64);
    const seeded = {
      astGrepVersion,
      targets: { [target]: { sha256: pinnedHex, pkg } },
    };
    writeFileSync(versionsPath, JSON.stringify(seeded, null, 2));
    const before = readFileSync(versionsPath);

    let downloadCalled = false;

    await expect(
      runFetch({
        download: async () => {
          downloadCalled = true;
          return new Uint8Array();
        },
        fetchDigest: async () => "b".repeat(64),
        versionsPath,
        outDir,
      }),
    ).rejects.toThrow(/drift/);

    expect(downloadCalled).toBe(false);
    const after = readFileSync(versionsPath);
    expect(after.equals(before)).toBe(true);
    expect(existsSync(outDir)).toBe(false);

    rmSync(tmp, { recursive: true, force: true });
  });

  test("(e) null sha256 (first pin) succeeds and writes back API-verified sha256", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ast-grep-test-e-"));
    const versionsPath = join(tmp, "versions.json");
    const outDir = join(tmp, "platform");
    const target = "aarch64-apple-darwin";
    const pkg = "ast-grep-darwin-arm64";
    const astGrepVersion = "0.45.2";
    const seeded = {
      astGrepVersion,
      targets: { [target]: { sha256: null, pkg } },
    };
    writeFileSync(versionsPath, JSON.stringify(seeded, null, 2));

    const goodBytes = await buildZip("ast-grep", new TextEncoder().encode("good-bytes"));
    const expectedHex = sha256Hex(goodBytes);

    await runFetch({
      download: async () => goodBytes,
      fetchDigest: async () => expectedHex,
      versionsPath,
      outDir,
    });

    const updated = JSON.parse(readFileSync(versionsPath, "utf8"));
    expect(updated.targets[target].sha256).toBe(expectedHex);

    const binContent = readFileSync(join(outDir, pkg, "bin", "ast-grep"), "utf8");
    expect(binContent).toBe("good-bytes");

    const pkgJson = JSON.parse(readFileSync(join(outDir, pkg, "package.json"), "utf8"));
    expect(pkgJson.name).toBe("@gjuoun/" + pkg);
    expect(pkgJson.version).toBe(astGrepVersion);

    rmSync(tmp, { recursive: true, force: true });
  });
});
