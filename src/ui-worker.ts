import { parentPort, workerData } from 'node:worker_threads';
import { experiment } from './experiment.js';
import { diagnose } from './lifecycle.js';
import type { Config } from './config.js';

if (!parentPort) throw new Error('This module runs in a UI worker.');
const port = parentPort;
const controller = new AbortController();
port.on('message', message => { if (message === 'abort') controller.abort(); });
try {
  const input = workerData as { kind: 'doctor' | 'run'; cwd: string; output: string; model: string; config: Config;
    skill: { name: string; path: string; hash: string } };
  if (input.kind === 'doctor') {
    const result = diagnose(input.cwd, new Map([['backend', 'wsl-native'], ['auth', 'chatgpt'], ['model', input.model]]));
    port.postMessage({ type: 'doctor', result: { ready: result.liveReady, blockers: result.live.blockers,
      namespace: result.live.namespace?.status ?? 'not_run', isolation: result.live.isolation?.status ?? 'not_run',
      authentication: result.live.authentication?.status ?? 'not_checked' } });
  } else {
    await experiment({ config: input.config, skill: input.skill, demo: false, output: input.output,
      backend: 'wsl-native', authMethod: 'chatgpt', signal: controller.signal, progress: () => {},
      onLifecycle: event => port.postMessage({ type: 'phase', event }) });
    port.postMessage({ type: 'finished' });
  }
} finally { port.close(); }
