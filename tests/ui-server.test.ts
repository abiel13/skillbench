import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { createUiServer } from '../src/ui-server.js';

let server: Server | undefined;
let directory: string | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  if (directory) rmSync(directory, { recursive: true, force: true });
  server = undefined;
  directory = undefined;
});

async function setup() {
  directory = mkdtempSync(join(tmpdir(), 'skillbench-ui-test-'));
  server = createUiServer(directory);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing address');
  const origin = 'http://127.0.0.1:' + address.port;
  const page = await (await fetch(origin)).text();
  const token = /name="skillbench-token" content="([a-f0-9]+)"/.exec(page)?.[1];
  if (!token) throw new Error('Missing token');
  const post = (path: string, data: object, from = origin) => fetch(origin + path, { method: 'POST',
    headers: { origin: from, 'content-type': 'application/json', 'x-skillbench-token': token }, body: JSON.stringify(data) });
  return { origin, post };
}

describe('local UI', () => {
  it('rejects cross origin and unconfirmed live launches without starting work', async () => {
    const { origin, post } = await setup();
    const input = { mode: 'live', skill: 'bundled', model: 'test-model', requestId: randomUUID(), confirmLive: true };
    expect((await post('/api/start', input, 'https://example.com')).status).toBe(403);
    expect((await post('/api/start', { ...input, confirmLive: false })).status).toBe(400);
    expect((await post('/api/start', { ...input, model: '' })).status).toBe(400);
    expect((await post('/api/doctor', { ...input, model: '../invalid' })).status).toBe(400);
    expect((await post('/api/start', input)).status).toBe(409);
    expect(await (await fetch(origin + '/api/runs')).json()).toEqual({ rows: [], active: null });
    expect((await fetch(origin + '/api/runs/..%2fsecret')).status).toBe(404);
  });

  it('runs the real simulated workflow once and reopens saved checks and patch', async () => {
    const { origin, post } = await setup();
    const input = { mode: 'simulated', skill: 'bundled', requestId: randomUUID() };
    expect((await post('/api/start', input)).status).toBe(202);
    type State = { id: string | null; done: boolean; error: boolean };
    let state: State | null = null;
    for (let i = 0; i < 300; i++) {
      state = (await (await fetch(origin + '/api/runs')).json() as { active: State | null }).active;
      if (state?.done) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(state?.done).toBe(true);
    expect(state?.error).toBe(false);
    expect((await post('/api/start', input)).status).toBe(200);
    const result = await (await fetch(origin + '/api/runs/' + state?.id)).json() as {
      simulated: boolean; attempts: Array<{ score: boolean; checks: Array<{ id: string; status: string }>; patch: string }>;
    };
    expect(result.simulated).toBe(true);
    expect(result.attempts.map(a => a.score)).toEqual([false, true]);
    expect(result.attempts[0].checks.find(c => c.id === 'zero')?.status).toBe('assertion_failure');
    expect(result.attempts[1].patch).toContain('diff --git');
    expect((await (await fetch(origin + '/api/runs')).json() as { rows: unknown[] }).rows).toHaveLength(1);
  }, 45000);
});
