// Test CI pins urllib3 to a 2.x release that clears the known advisories.
// 2.0.7 only patched CVE-2023-45803. Later GitHub advisories, including the
// four published on 2026-12-15, name 2.8.1 as the patched 2.x release.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const PIN = "urllib3==2.8.1";
const INSTALL = /python -m pip install --disable-pip-version-check requests httpx aiohttp '([^']+)' build/;

function urllib3Pin(yml) {
  const match = INSTALL.exec(yml);
  return match ? match[1] : null;
}

test("CI and publish test jobs pin urllib3==2.8.1", () => {
  for (const rel of [".github/workflows/ci.yml", ".github/workflows/publish.yml"]) {
    const pin = urllib3Pin(read(rel));
    assert.equal(pin, PIN, `${rel} pins ${pin}`);
    assert.doesNotMatch(read(rel), /--require-hashes/);
  }
});

test("negative: urllib3>=2.8.1, urllib3==2.0.7, and an unpinned urllib3 fail the pin check", () => {
  const stale = "python -m pip install --disable-pip-version-check requests httpx aiohttp 'urllib3==2.0.7' build";
  const loose = "python -m pip install --disable-pip-version-check requests httpx aiohttp urllib3 build";
  const range = "python -m pip install --disable-pip-version-check requests httpx aiohttp 'urllib3>=2.8.1' build";
  assert.equal(urllib3Pin(stale), "urllib3==2.0.7");
  assert.notEqual(urllib3Pin(stale), PIN);
  assert.equal(urllib3Pin(loose), null);
  assert.equal(urllib3Pin(range), "urllib3>=2.8.1");
  assert.notEqual(urllib3Pin(range), PIN);
  assert.notEqual(urllib3Pin(read(".github/workflows/ci.yml")), "urllib3==2.0.7");
});
