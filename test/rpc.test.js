import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { queryServer } from '../lib/rpc.js';

const fixture = fileURLToPath(new URL('../fixtures/server.js', import.meta.url));

test('queryServer initializes and lists tools', async () => {
  process.env.FIXTURE_MODE = 'clean';
  const result = await queryServer([process.execPath, fixture], { timeout: 5000 });
  assert.equal(result.serverInfo.name, 'test-fixture');
  assert.deepEqual(result.tools.map((tool) => tool.name), ['read_file', 'write_file']);
});

test('queryServer follows pagination cursors', async () => {
  process.env.FIXTURE_MODE = 'pagination';
  const result = await queryServer([process.execPath, fixture], { timeout: 5000 });
  assert.deepEqual(result.tools.map((tool) => tool.name), ['read_file', 'write_file']);
});

test('queryServer reports a broken command', async () => {
  await assert.rejects(
    queryServer(['/nonexistent/mcp-server'], { timeout: 2000 }),
    /failed to start|exited/,
  );
});
