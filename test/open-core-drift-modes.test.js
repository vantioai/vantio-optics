'use strict';

// The drift check compares the owner execute bit as well as bytes. A bin that
// is 0755 in open-core and 0644 here ships differently from npm pack, and a
// bytes-only compare missed it (VAN-254, VAN-585).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check_open_core_drift.py');
const ROOTS = [
  'packages/vantio-cli',
  'packages/vantio-agent-sdk',
  'packages/vantio-agent-sdk-py',
  'packages/vantio-optics-mcp',
  'extensions/vantio-optics',
];
const BIN = 'packages/vantio-cli/bin/vantio.js';

function write(base, rel, text, mode) {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

// Two checkouts with the same package files: `optics` holds a copy of the
// script, so the script compares that tree with `core`.
function pair() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'van585-drift-'));
  const optics = path.join(top, 'optics');
  const core = path.join(top, 'core');
  fs.mkdirSync(path.join(optics, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(optics, 'scripts', 'check_open_core_drift.py'));
  for (const base of [optics, core]) {
    for (const root of ROOTS) write(base, `${root}/index.js`, 'module.exports = 1;\n', 0o644);
    write(base, BIN, '#!/usr/bin/env node\n', 0o755);
  }
  return { top, optics, core };
}

function run(p) {
  const res = spawnSync('python3', [path.join(p.optics, 'scripts', 'check_open_core_drift.py'), p.core], {
    encoding: 'utf8',
  });
  fs.rmSync(p.top, { recursive: true, force: true });
  return res;
}

test('identical bytes and modes pass', () => {
  const res = run(pair());
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /Package code matches vantio-open-core main\./);
});

test('a bin that is 0644 here and 0755 in open-core fails', () => {
  const p = pair();
  fs.chmodSync(path.join(p.optics, BIN), 0o644);
  const res = run(p);
  assert.equal(res.status, 1, res.stdout);
  assert.ok(
    res.stdout.includes(`mode differs: ${BIN} (vantio-optics not executable, open-core executable)`),
    res.stdout,
  );
  assert.ok(!res.stdout.includes(`  differs: ${BIN}`), 'same bytes are not reported as a byte difference');
});

test('an execute bit only in vantio-optics fails too', () => {
  const p = pair();
  const rel = 'packages/vantio-optics-mcp/index.js';
  fs.chmodSync(path.join(p.optics, rel), 0o755);
  const res = run(p);
  assert.equal(res.status, 1, res.stdout);
  assert.ok(res.stdout.includes(`mode differs: ${rel} (vantio-optics executable, open-core not executable)`), res.stdout);
});

test('a byte difference with the same mode is reported once, as before', () => {
  const p = pair();
  write(p.core, BIN, '#!/usr/bin/env node\n// changed\n', 0o755);
  const res = run(p);
  assert.equal(res.status, 1, res.stdout);
  assert.ok(res.stdout.includes(`differs: ${BIN}`), res.stdout);
  assert.ok(!res.stdout.includes('mode differs'), res.stdout);
});

test('negative: group and other bits alone are not a difference', () => {
  const p = pair();
  fs.chmodSync(path.join(p.optics, BIN), 0o700);
  const res = run(p);
  assert.equal(res.status, 0, res.stdout);
});

test('negative: README, CHANGELOG and test files may differ in mode', () => {
  const p = pair();
  write(p.optics, 'packages/vantio-cli/README.md', '# cli\n', 0o755);
  write(p.core, 'packages/vantio-cli/README.md', '# cli\n', 0o644);
  write(p.optics, 'packages/vantio-agent-sdk-py/CHANGELOG.md', 'x\n', 0o644);
  write(p.core, 'packages/vantio-agent-sdk-py/CHANGELOG.md', 'x\n', 0o755);
  write(p.optics, 'packages/vantio-agent-sdk-py/tests/test_x.py', 'pass\n', 0o755);
  write(p.core, 'packages/vantio-agent-sdk-py/tests/test_x.py', 'pass\n', 0o644);
  const res = run(p);
  assert.equal(res.status, 0, res.stdout);
});
