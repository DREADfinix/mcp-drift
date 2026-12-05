import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/mcp-drift.js', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/server.js', import.meta.url));

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'mcp-drift-'));
}

function run(cwd, args, mode = 'clean') {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, FIXTURE_MODE: mode },
  });
}

function serverArgs() {
  return ['--', process.execPath, fixture];
}

function snapshot(cwd, mode = 'clean') {
  const result = run(cwd, ['snapshot', 'fixture', ...serverArgs()], mode);
  assert.equal(result.status, 0, result.stderr);
}

function check(cwd, mode, extra = ['--json']) {
  const result = run(cwd, ['check', 'fixture', ...extra, ...serverArgs()], mode);
  const output = extra.includes('--json') && result.stdout ? JSON.parse(result.stdout) : null;
  return { result, output };
}

test('snapshot writes a baseline and list/show can read it', () => {
  const cwd = freshDir();
  snapshot(cwd);
  assert.ok(existsSync(join(cwd, '.mcp-drift', 'fixture.json')));

  const list = run(cwd, ['list', '--json']);
  assert.equal(list.status, 0);
  const rows = JSON.parse(list.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tools, 2);

  const show = run(cwd, ['show', 'fixture']);
  assert.equal(show.status, 0);
  assert.match(show.stdout, /read_file/);
});

test('an unchanged server passes', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result, output } = check(cwd, 'clean');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(output.changes, []);
  assert.equal(output.maxSeverity, 'none');
});

test('a description change is medium and fails the default threshold', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result, output } = check(cwd, 'benign');
  assert.equal(result.status, 1);
  assert.equal(output.maxSeverity, 'medium');
  assert.equal(output.changes[0].type, 'description-changed');
});

test('--fail-on high lets a medium description change pass', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result } = check(cwd, 'benign', ['--json', '--fail-on', 'high']);
  assert.equal(result.status, 0);
});

test('hidden Unicode is critical', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result, output } = check(cwd, 'unicode');
  assert.equal(result.status, 1);
  assert.equal(output.maxSeverity, 'critical');
  assert.equal(output.changes[0].type, 'hidden-unicode');
  assert.ok(output.changes[0].reasons.some((reason) => reason.includes('IG')));
});

test('a longer hidden payload is still critical when the baseline already has one', () => {
  const cwd = freshDir();
  snapshot(cwd, 'unicode');
  const { result, output } = check(cwd, 'unicode-more');
  assert.equal(result.status, 1);
  assert.equal(output.maxSeverity, 'critical');
});

test('a schema change is high', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result, output } = check(cwd, 'schema');
  assert.equal(result.status, 1);
  assert.equal(output.maxSeverity, 'high');
  assert.equal(output.changes[0].type, 'schema-changed');
});

test('a new tool is high', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result, output } = check(cwd, 'added');
  assert.equal(result.status, 1);
  assert.equal(output.changes[0].type, 'tool-added');
  assert.equal(output.changes[0].severity, 'high');
});

test('a removed tool is low and passes the default threshold', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result, output } = check(cwd, 'removed');
  assert.equal(result.status, 0);
  assert.equal(output.changes[0].type, 'tool-removed');
  assert.equal(output.changes[0].severity, 'low');
});

test('snapshot refuses duplicate tool names', () => {
  const cwd = freshDir();
  const result = run(cwd, ['snapshot', 'fixture', ...serverArgs()], 'dup');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /duplicate tool name/);
});

test('snapshot refuses a tool without a name', () => {
  const cwd = freshDir();
  const result = run(cwd, ['snapshot', 'fixture', ...serverArgs()], 'unnamed');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /without a valid name/);
});

test('check without a baseline exits 2', () => {
  const cwd = freshDir();
  const result = run(cwd, ['check', 'fixture', ...serverArgs()]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no baseline/);
});

test('--sarif emits SARIF with error level for critical drift', () => {
  const cwd = freshDir();
  snapshot(cwd);
  const { result } = check(cwd, 'unicode', ['--sarif']);
  assert.equal(result.status, 1);
  const sarif = JSON.parse(result.stdout);
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].results[0].level, 'error');
});
