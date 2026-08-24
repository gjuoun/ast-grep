import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface TargetEntry {
  sha256: string | null;
  pkg: string;
}

export interface VersionsFile {
  astGrepVersion: string;
  targets: Record<string, TargetEntry>;
}

interface PlatformInfo {
  os: string;
  cpu: string;
  libc?: "glibc";
}

const PLATFORM_MAP: Record<string, PlatformInfo> = {
  "aarch64-apple-darwin": { os: "darwin", cpu: "arm64" },
  "x86_64-apple-darwin": { os: "darwin", cpu: "x64" },
  "aarch64-unknown-linux-gnu": { os: "linux", cpu: "arm64", libc: "glibc" },
  "x86_64-unknown-linux-gnu": { os: "linux", cpu: "x64", libc: "glibc" },
};

const AST_GREP_REPO = "ast-grep/ast-grep";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_VERSIONS_PATH = join(__dirname, "..", "versions.json");
const DEFAULT_OUT_DIR = join(__dirname, "..", "platform");

export function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function verifyBuffer(buf: Uint8Array, expected: string | null): string {
  const hex = sha256Hex(buf);
  if (expected !== null && expected !== hex) {
    throw new Error("sha256 mismatch: expected " + expected + ", got " + hex);
  }
  return hex;
}

async function defaultDownload(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error("download failed: " + url + " (" + res.status + ")");
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function downloadWithRetry(
  url: string,
  download: (url: string) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  try {
    return await download(url);
  } catch {
    return await download(url);
  }
}

// ast-grep publishes no checksums.txt/manifest alongside release assets. The only
// upstream-authoritative integrity source is the sha256 digest GitHub itself computes
// and exposes per-asset via the Releases API. We fetch it live (once per tag, cached)
// and use it as the "expected" hash fed to verifyBuffer, instead of a downloaded
// checksums file (which doesn't exist for this upstream).
const releaseDigestCache = new Map<string, Promise<Map<string, string>>>();

async function loadReleaseAssetDigests(tag: string): Promise<Map<string, string>> {
  let cached = releaseDigestCache.get(tag);
  if (!cached) {
    cached = (async () => {
      const url = "https://api.github.com/repos/" + AST_GREP_REPO + "/releases/tags/" + tag;
      const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
      const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      if (token) headers.Authorization = "Bearer " + token;
      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error("GitHub API release lookup failed: " + url + " (" + res.status + ")");
      }
      const data = (await res.json()) as { assets: { name: string; digest: string | null }[] };
      const map = new Map<string, string>();
      const prefix = "sha256:";
      for (const asset of data.assets) {
        if (asset.digest && asset.digest.startsWith(prefix)) {
          map.set(asset.name, asset.digest.slice(prefix.length));
        }
      }
      return map;
    })();
    releaseDigestCache.set(tag, cached);
  }
  return cached;
}

async function defaultFetchDigest(target: string, tag: string): Promise<string> {
  const assets = await loadReleaseAssetDigests(tag);
  const assetName = "app-" + target + ".zip";
  const digest = assets.get(assetName);
  if (!digest) {
    throw new Error(
      "GitHub API reported no sha256 digest for asset " + assetName + " (tag " + tag + ")",
    );
  }
  return digest;
}

// ast-grep release assets are flat zips (no nested version-named directory like fd's
// tarballs), so extraction just needs the member name. Zip's central directory lives
// near EOF, so unlike fd's streaming `tar -xzOf -`, we buffer to a temp file first.
async function extractZipMember(zipBytes: Uint8Array, member: string): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "ast-grep-extract-"));
  const zipPath = join(dir, "app.zip");
  writeFileSync(zipPath, zipBytes);
  try {
    const proc = Bun.spawn(["unzip", "-p", zipPath, member], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error("unzip extract failed for " + member + ": " + stderr);
    }
    return new Uint8Array(stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runFetch(opts?: {
  download?: (url: string) => Promise<Uint8Array>;
  fetchDigest?: (target: string, tag: string) => Promise<string>;
  versionsPath?: string;
  outDir?: string;
}): Promise<void> {
  const versionsPath = opts?.versionsPath ?? DEFAULT_VERSIONS_PATH;
  const outDir = opts?.outDir ?? DEFAULT_OUT_DIR;
  const download = opts?.download ?? defaultDownload;
  const fetchDigest = opts?.fetchDigest ?? defaultFetchDigest;

  const versions: VersionsFile = JSON.parse(readFileSync(versionsPath, "utf8"));
  const { astGrepVersion, targets } = versions;

  const pinned: Record<string, string> = {};

  for (const [target, entry] of Object.entries(targets)) {
    const apiDigest = await fetchDigest(target, astGrepVersion);

    if (entry.sha256 !== null && entry.sha256 !== apiDigest) {
      throw new Error(
        "sha256 drift for " + target + ": versions.json pinned " + entry.sha256 +
          " but GitHub API now reports " + apiDigest + " for tag " + astGrepVersion,
      );
    }

    const url =
      "https://github.com/" + AST_GREP_REPO + "/releases/download/" + astGrepVersion +
      "/app-" + target + ".zip";
    const buf = await downloadWithRetry(url, download);
    const hex = verifyBuffer(buf, apiDigest);

    const binary = await extractZipMember(buf, "ast-grep");

    const info = PLATFORM_MAP[target];
    if (!info) {
      throw new Error("unknown rust target in versions.json: " + target);
    }

    const pkgDir = join(outDir, entry.pkg);
    const binDir = join(pkgDir, "bin");
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, "ast-grep");
    writeFileSync(binPath, binary);
    chmodSync(binPath, 0o755);

    const platformPkg: Record<string, unknown> = {
      name: "@gjuoun/" + entry.pkg,
      version: astGrepVersion,
      description:
        "ast-grep binary for " + info.os + "-" + info.cpu + (info.libc ? " (" + info.libc + ")" : "") + ". Used by @gjuoun/ast-grep.",
      os: [info.os],
      cpu: [info.cpu],
      files: ["bin"],
      license: "MIT",
      author: {
        name: "Jun Guo",
        email: "gjuoun@gmail.com",
        url: "https://github.com/gjuoun",
      },
      repository: {
        type: "git",
        url: "git+https://github.com/gjuoun/ast-grep.git",
      },
      bugs: {
        url: "https://github.com/gjuoun/ast-grep/issues",
      },
      homepage: "https://github.com/gjuoun/ast-grep#readme",
    };
    if (info.libc) {
      platformPkg.libc = [info.libc];
    }
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify(platformPkg, null, 2) + "\n");

    entry.sha256 = hex;
    pinned[target] = hex;
  }

  writeFileSync(versionsPath, JSON.stringify(versions, null, 2) + "\n");

  console.log("Pinned sha256:");
  for (const [target, hex] of Object.entries(pinned)) {
    console.log("  " + target + ": " + hex);
  }

  const hostOs = process.platform;
  const hostCpu = process.arch;

  for (const [target, entry] of Object.entries(targets)) {
    const info = PLATFORM_MAP[target];
    if (!info) continue;
    const binPath = join(outDir, entry.pkg, "bin", "ast-grep");
    try {
      if (info.os === hostOs && info.cpu === hostCpu) {
        const proc = Bun.spawn(["bash", "-lc", binPath + " --version"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        console.log(entry.pkg + ": " + out.trim());
      } else {
        const proc = Bun.spawn(["file", binPath], { stdout: "pipe", stderr: "pipe" });
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        console.log(out.trim());
      }
    } catch (err) {
      console.log(entry.pkg + ": identification skipped (" + (err as Error).message + ")");
    }
  }
}

if (import.meta.main) {
  await runFetch();
}
