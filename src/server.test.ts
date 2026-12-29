import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('invalid ports fail before database initialization', () => {
  for (const PORT of ['', '1.5', '65536', '0x50']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { ...process.env, PORT, DATABASE_URL: 'postgres://localhost:1/test' },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Error: PORT must be an integer/);
    assert.doesNotMatch(result.stderr, /database not ready/);
  }
});
