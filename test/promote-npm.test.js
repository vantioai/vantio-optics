// WS-7A: sealed npm promote checks. Mocks stand in for npm and the registry.
// These tests never call the public registry and never upload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROMOTE = join(ROOT, "scripts/release/promote_npm.mjs");
const COMMIT = "d9b163361683a70c2560c0d164424d3875dcf4a5";
const CANARY = "super-secret-canary-token-xyz";

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha1(buf) {
  return createHash("sha1").update(buf).digest("hex");
}

function integrity(buf) {
  return `sha512-${createHash("sha512").update(buf).digest("base64")}`;
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeExecutable(path, body) {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function runNode(args, env = {}, cwd = undefined) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [PROMOTE, ...args], {
      cwd,
      env: { ...process.env, NODE_AUTH_TOKEN: CANARY, NPM_TOKEN: CANARY, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function fixtureRepo(version = "0.4.0") {
  const root = tempDir("vantio-release-repo-");
  const pkg = join(root, "packages/vantio-cli");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@vantio/cli", version }));
  return root;
}

function makeTarball(dir, version = "0.4.0", name = "@vantio/cli") {
  const pack = join(dir, "pack");
  mkdirSync(join(pack, "package"), { recursive: true });
  writeFileSync(join(pack, "package/package.json"), JSON.stringify({ name, version }));
  const artifact = join(dir, `cli-${version}.tgz`);
  const tar = spawnSync("tar", ["-czf", artifact, "package"], { cwd: pack });
  if (tar.status !== 0) throw new Error("tar failed");
  return artifact;
}

function mockBins(dir, mode) {
  const log = join(dir, "npm.log");
  const published = join(dir, "published.txt");
  const count = join(dir, "count");
  writeFileSync(count, "0");
  writeFileSync(log, "");
  const download = join(dir, "download-body.bin");
  writeExecutable(join(dir, "npm"), `#!/bin/sh
echo "$@" >> "${log}"
if [ "$1" = "view" ]; then
  n=$(cat "${count}")
  n=$((n+1))
  echo "$n" > "${count}"
  if [ "${mode}" = "exists" ]; then
    printf '%s\\n' '{"version":"0.4.0","dist":{"tarball":"https://registry.npmjs.org/@vantio/cli/-/cli-0.4.0.tgz","shasum":"abc","integrity":"sha512-abc"}}'
    exit 0
  fi
  if [ "${mode}" = "timeout" ]; then
    echo "npm error code E404" >&2
    exit 1
  fi
  if [ "${mode}" = "conflict" ] || [ "${mode}" = "publish" ] || [ "${mode}" = "mismatch" ] || [ "${mode}" = "delay" ] || [ "${mode}" = "http202" ] || [ "${mode}" = "auth" ]; then
    lag="\${VANTIO_MOCK_LAG:-0}"
    if [ "$n" = "1" ]; then
      echo "npm error code E404" >&2
      exit 1
    fi
    seen=$((n-1))
    if [ "$seen" -le "$lag" ]; then
      echo "npm error code E404" >&2
      exit 1
    fi
    printf '%s\\n' '{"version":"0.4.0","dist":{"tarball":"https://registry.npmjs.org/@vantio/cli/-/cli-0.4.0.tgz","shasum":"'"$MOCK_SHA1"'","integrity":"'"$MOCK_INTEGRITY"'"}}'
    exit 0
  fi
  echo "npm error code E404" >&2
  exit 1
fi
if [ "$1" = "publish" ]; then
  echo "$2" >> "${published}"
  echo "BROWSER=\${BROWSER:-unset}" >> "${log}"
  if [ ! -f "$2" ]; then
    echo "npm error code ENOENT" >&2
    exit 1
  fi
  if [ "${mode}" = "auth" ]; then
    echo "Authenticate your account at:"
    echo "https://www.npmjs.com/auth/cli/0000-mock-2fa"
    exit 0
  fi
  if [ "${mode}" = "conflict" ]; then
    echo "EPUBLISHCONFLICT You cannot publish over the previously published versions" >&2
    echo "${CANARY}" >&2
    exit 1
  fi
  if [ "${mode}" = "http202" ]; then
    echo "npm notice Your package is being processed and may take a few minutes to become available."
    echo "http fetch PUT 202 https://registry.npmjs.org/@vantio%2fcli"
    exit 0
  fi
  echo "${CANARY}"
  exit 0
fi
echo "unexpected npm $1" >&2
exit 1
`);
  writeExecutable(join(dir, "curl"), `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -fsSL) shift ;;
    *) url="$1"; shift ;;
  esac
done
cp "${download}" "$out"
`);
  return { log, published, download };
}

function baseArgs(repo, artifact, digest) {
  return [
    "--package", "@vantio/cli",
    "--version", "0.4.0",
    "--source-commit", COMMIT,
    "--checkout-sha", COMMIT,
    "--repo-root", repo,
    "--artifact", artifact,
    "--expected-sha256", digest,
  ];
}

function localApproval(dir, digest) {
  const approval = join(dir, "approval.json");
  writeFileSync(approval, JSON.stringify({
    approved: true,
    package: "@vantio/cli",
    version: "0.4.0",
    source_commit: COMMIT,
    artifact_sha256: digest,
  }));
  return approval;
}

function publishCount(log) {
  return readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("publish ")).length;
}

test("gate rejects an unrelated package, gate-mcp, and a bad commit", async () => {
  const repo = fixtureRepo();
  try {
    const unrelated = await runNode([
      "--gate", "--package", "@vantio/not-a-package", "--version", "0.4.0",
      "--source-commit", COMMIT, "--checkout-sha", COMMIT, "--repo-root", repo,
    ]);
    assert.equal(unrelated.code, 1);
    assert.match(unrelated.stdout, /PACKAGE_NOT_ALLOWED/);
    assert.doesNotMatch(`${unrelated.stdout}\n${unrelated.stderr}`, new RegExp(CANARY));

    const retired = await runNode([
      "--gate", "--package", "@vantio/gate-mcp", "--version", "0.4.0",
      "--source-commit", COMMIT, "--checkout-sha", COMMIT, "--repo-root", repo,
    ]);
    assert.equal(retired.code, 1);
    assert.match(retired.stdout, /PACKAGE_NOT_ALLOWED/);

    const bad = await runNode([
      "--gate", "--package", "@vantio/cli", "--version", "0.4.0",
      "--source-commit", "abc", "--checkout-sha", "abc", "--repo-root", repo,
    ]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /SOURCE_COMMIT_MISMATCH/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("existing version is VERSION_ALREADY_EXISTS and does not publish", async () => {
  const dir = tempDir("vantio-npm-mock-");
  const repo = fixtureRepo();
  const { log, published } = mockBins(dir, "exists");
  try {
    const result = await runNode([
      "--gate", "--package", "@vantio/cli", "--version", "0.4.0",
      "--source-commit", COMMIT, "--checkout-sha", COMMIT, "--repo-root", repo,
      "--npm-bin", join(dir, "npm"),
    ]);
    assert.equal(result.code, 2);
    assert.match(result.stdout, /VERSION_ALREADY_EXISTS/);
    assert.equal(readFileSync(log, "utf8").includes("publish"), false);
    assert.throws(() => readFileSync(published, "utf8"));
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(CANARY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("gate succeeds against a mock registry and does not publish", async () => {
  const dir = tempDir("vantio-npm-gate-ok-");
  const repo = fixtureRepo();
  const { log, published } = mockBins(dir, "absent");
  try {
    const result = await runNode([
      "--gate", "--package", "@vantio/cli", "--version", "0.4.0",
      "--source-commit", COMMIT, "--checkout-sha", COMMIT, "--repo-root", repo,
      "--npm-bin", join(dir, "npm"),
    ]);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /"status":"GATE_OK"/);
    assert.match(result.stdout, /"publish":false/);
    assert.equal(publishCount(log), 0);
    assert.throws(() => readFileSync(published, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("wrong artifact hash and missing approval cannot publish", async () => {
  const dir = tempDir("vantio-npm-mock-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const digest = sha256(readFileSync(artifact));
  const { published } = mockBins(dir, "publish");
  try {
    const wrong = await runNode([
      "--publish", ...baseArgs(repo, artifact, "a".repeat(64)),
      "--npm-bin", join(dir, "npm"),
      "--allow-local-approval",
      "--approval-file", join(dir, "missing.json"),
    ]);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stdout, /ARTIFACT_HASH_MISMATCH/);

    writeFileSync(join(dir, "approval.json"), JSON.stringify({
      approved: true,
      package: "@vantio/cli",
      version: "0.4.0",
      source_commit: COMMIT,
      artifact_sha256: digest,
    }));
    const unapproved = await runNode([
      "--publish", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--approval-file", join(dir, "approval.json"),
    ]);
    assert.equal(unapproved.code, 1);
    assert.match(unapproved.stdout, /APPROVAL_MISSING/);
    assert.throws(() => readFileSync(published, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("approved mock publish records registry hash equality", async () => {
  const dir = tempDir("vantio-npm-mock-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const bytes = readFileSync(artifact);
  const digest = sha256(bytes);
  writeFileSync(join(dir, "download-body.bin"), bytes);
  mockBins(dir, "publish");
  try {
    const result = await runNode([
      "--publish", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--curl-bin", join(dir, "curl"),
      "--allow-local-approval",
      "--approval-file", localApproval(dir, digest),
    ], { MOCK_SHA1: sha1(bytes), MOCK_INTEGRITY: integrity(bytes) });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /"status":"PUBLISHED_VERIFIED"/);
    assert.match(result.stdout, new RegExp(digest));
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(CANARY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("approved mock publish rejects a registry mismatch", async () => {
  const dir = tempDir("vantio-npm-mock-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const bytes = readFileSync(artifact);
  const digest = sha256(bytes);
  writeFileSync(join(dir, "download-body.bin"), Buffer.from("not-the-artifact"));
  const { published, log } = mockBins(dir, "mismatch");
  try {
    const mismatch = await runNode([
      "--publish", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--curl-bin", join(dir, "curl"),
      "--allow-local-approval",
      "--approval-file", localApproval(dir, digest),
    ], { MOCK_SHA1: sha1(bytes), MOCK_INTEGRITY: integrity(bytes) });
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.stdout, /HASH_MISMATCH/);
    assert.equal(readFileSync(published, "utf8").trim(), artifact);
    assert.equal(publishCount(log), 1);
    assert.doesNotMatch(`${mismatch.stdout}\n${mismatch.stderr}`, new RegExp(CANARY));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("negative: --interactive is refused when CI=true and npm is not called", async () => {
  const dir = tempDir("vantio-npm-auth-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const bytes = readFileSync(artifact);
  const digest = sha256(bytes);
  writeFileSync(join(dir, "download-body.bin"), bytes);
  const { log } = mockBins(dir, "auth");
  try {
    const result = await runNode([
      "--publish", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--curl-bin", join(dir, "curl"),
      "--allow-local-approval",
      "--approval-file", localApproval(dir, digest),
      "--interactive",
    ], { CI: "true" });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stdout, /INTERACTIVE_REJECTED/);
    assert.equal(publishCount(log), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("negative: --interactive is refused when CI=1", async () => {
  const dir = tempDir("vantio-npm-auth-ci1-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const digest = sha256(readFileSync(artifact));
  const { log } = mockBins(dir, "auth");
  try {
    const result = await runNode([
      "--publish", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--allow-local-approval",
      "--approval-file", localApproval(dir, digest),
      "--interactive",
    ], { CI: "1" });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stdout, /INTERACTIVE_REJECTED/);
    assert.equal(publishCount(log), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("--verify-published checks bytes without publishing", async () => {
  const dir = tempDir("vantio-npm-verify-only-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const bytes = readFileSync(artifact);
  const digest = sha256(bytes);
  writeFileSync(join(dir, "download-body.bin"), bytes);
  const { log } = mockBins(dir, "exists");
  writeExecutable(join(dir, "npm"), `#!/bin/sh
echo "$@" >> "${log}"
if [ "$1" = "view" ]; then
  printf '%s\\n' '{"version":"0.4.0","dist":{"tarball":"https://registry.npmjs.org/@vantio/cli/-/cli-0.4.0.tgz","shasum":"'"$MOCK_SHA1"'","integrity":"'"$MOCK_INTEGRITY"'"}}'
  exit 0
fi
echo "unexpected npm $1" >&2
exit 1
`);
  try {
    const result = await runNode([
      "--verify-published", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--curl-bin", join(dir, "curl"),
    ], {
      MOCK_SHA1: sha1(bytes),
      MOCK_INTEGRITY: integrity(bytes),
      VANTIO_RELEASE_TEST: "1",
      VANTIO_REGISTRY_POLL_INTERVAL_MS: "0",
      VANTIO_REGISTRY_POLL_MAX_ATTEMPTS: "2",
    });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /"status":"PUBLISHED_VERIFIED"/);
    assert.match(result.stdout, /"mode":"verify_only"/);
    assert.equal(publishCount(log), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("negative: --verify-published reports HASH_MISMATCH when registry bytes differ", async () => {
  const dir = tempDir("vantio-npm-verify-mismatch-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const bytes = readFileSync(artifact);
  const digest = sha256(bytes);
  writeFileSync(join(dir, "download-body.bin"), Buffer.concat([bytes, Buffer.from("x")]));
  const { log } = mockBins(dir, "exists");
  writeExecutable(join(dir, "npm"), `#!/bin/sh
echo "$@" >> "${log}"
if [ "$1" = "view" ]; then
  printf '%s\\n' '{"version":"0.4.0","dist":{"tarball":"https://registry.npmjs.org/@vantio/cli/-/cli-0.4.0.tgz","shasum":"'"$MOCK_SHA1"'","integrity":"'"$MOCK_INTEGRITY"'"}}'
  exit 0
fi
echo "unexpected npm $1" >&2
exit 1
`);
  try {
    const result = await runNode([
      "--verify-published", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--curl-bin", join(dir, "curl"),
    ], {
      MOCK_SHA1: sha1(bytes),
      MOCK_INTEGRITY: integrity(bytes),
      VANTIO_RELEASE_TEST: "1",
      VANTIO_REGISTRY_POLL_INTERVAL_MS: "0",
      VANTIO_REGISTRY_POLL_MAX_ATTEMPTS: "2",
    });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stdout, /HASH_MISMATCH/);
    assert.doesNotMatch(result.stdout, /PUBLISHED_VERIFIED/);
    assert.equal(publishCount(log), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

function crc32(buf) {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (~crc) >>> 0;
}

function zipStore(files) {
  const chunks = [];
  let offset = 0;
  const central = [];
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([centralHeader, nameBuf]));
    offset += local.length + nameBuf.length + data.length;
  }
  const centralDir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralDir, end]);
}

async function githubApprovalCase(workflowPath) {
  const dir = tempDir("vantio-npm-gh-");
  const repo = fixtureRepo();
  const artifact = makeTarball(dir);
  const bytes = readFileSync(artifact);
  const digest = sha256(bytes);
  writeFileSync(join(dir, "download-body.bin"), bytes);
  const { log } = mockBins(dir, "publish");
  const approval = {
    approved: true,
    package: "@vantio/cli",
    version: "0.4.0",
    source_commit: COMMIT,
    artifact_sha256: digest,
  };
  const zip = zipStore([["release-approval.json", Buffer.from(JSON.stringify(approval))]]);
  const server = createServer((req, res) => {
    if (req.url === "/repos/vantioai/vantio-optics/actions/runs/77") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        event: "workflow_dispatch",
        conclusion: "success",
        head_sha: COMMIT,
        path: workflowPath,
      }));
      return;
    }
    if (req.url === "/repos/vantioai/vantio-optics/actions/runs/77/artifacts") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        artifacts: [{
          name: "release-approval",
          expired: false,
          archive_download_url: `http://127.0.0.1:${server.address().port}/zip`,
        }],
      }));
      return;
    }
    if (req.url === "/zip") {
      res.end(zip);
      return;
    }
    res.statusCode = 404;
    res.end("no");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await runNode([
      "--publish", ...baseArgs(repo, artifact, digest),
      "--npm-bin", join(dir, "npm"),
      "--curl-bin", join(dir, "curl"),
      "--github-run-id", "77",
    ], {
      MOCK_SHA1: sha1(bytes),
      MOCK_INTEGRITY: integrity(bytes),
      VANTIO_RELEASE_TEST: "1",
      VANTIO_RELEASE_GITHUB_API: `http://127.0.0.1:${server.address().port}`,
      GH_TOKEN: CANARY,
    });
    return { dir, repo, result, log, server };
  } catch (error) {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    throw error;
  }
}

test("github gate approval from publish.yml must match the sealed hash", async () => {
  const run = await githubApprovalCase(".github/workflows/publish.yml");
  try {
    assert.equal(run.result.code, 0, run.result.stderr + run.result.stdout);
    assert.match(run.result.stdout, /PUBLISHED_VERIFIED/);
    assert.doesNotMatch(`${run.result.stdout}\n${run.result.stderr}`, new RegExp(CANARY));
  } finally {
    run.server.close();
    rmSync(run.dir, { recursive: true, force: true });
    rmSync(run.repo, { recursive: true, force: true });
  }
});

test("negative: github approval from npm-publish.yml is not a release gate", async () => {
  const run = await githubApprovalCase(".github/workflows/npm-publish.yml");
  try {
    assert.equal(run.result.code, 1, run.result.stdout);
    assert.match(run.result.stdout, /APPROVAL_MISMATCH/);
    assert.equal(publishCount(run.log), 0);
  } finally {
    run.server.close();
    rmSync(run.dir, { recursive: true, force: true });
    rmSync(run.repo, { recursive: true, force: true });
  }
});
