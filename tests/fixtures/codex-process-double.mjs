const mode = process.argv[2];

function event(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

process.stderr.write('simulated Codex CLI stderr\n');
event({ type: 'thread.started', thread_id: 'simulated-thread' });

if (mode === 'success') {
  event({
    type: 'item.started',
    item: { type: 'command_execution', id: 'simulated-command-1' },
  });
  event({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'The simulated cart fix is complete.' },
  });
  event({ type: 'future.codex.event', payload: { preserved: true } });
  event({
    type: 'turn.completed',
    usage: { input_tokens: 120, cached_input_tokens: 12, output_tokens: 34 },
  });
  process.stderr.write(
    `SKILLBENCH_FINAL_MESSAGE_BASE64:${Buffer.from('Final response captured from the output file.').toString('base64')}\n`,
  );
} else if (mode === 'correct-edit') {
  const { readFileSync, writeFileSync } = await import('node:fs');
  const sourcePath = `${process.cwd()}/src/cart.js`;
  const brokenBranch = `  if (quantity === 0) {\n    cart.items.splice(index, 1);\n    return true;\n  }\n\n`;
  const source = readFileSync(sourcePath, 'utf8');
  if (!source.includes(brokenBranch)) {
    throw new Error('Simulated process could not locate the known fixture behavior.');
  }
  writeFileSync(sourcePath, source.replace(brokenBranch, ''), 'utf8');
  event({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'The simulated cart fix is complete.' },
  });
  event({ type: 'turn.completed', usage: null });
} else if (mode === 'truncated') {
  process.stdout.write('{"type":"turn.comple');
} else if (mode === 'malformed') {
  process.stdout.write('not-json\n');
  event({ type: 'turn.completed', usage: { input_tokens: 100 } });
} else if (mode === 'overflow') {
  event({ type: 'turn.completed', usage: { input_tokens: 100 } });
  process.stdout.write('x'.repeat(256 * 1024));
  setInterval(() => {}, 1000);
} else if (mode === 'frame') {
  process.stderr.write('PRIVATE_TEST_FRAME:' + 'x'.repeat(4096) + '\r\n');
  event({ type: 'turn.completed' });
} else if (mode === 'stream-error-recovered' || mode === 'stream-error-after-completion') {
  if (mode === 'stream-error-recovered') event({type: 'error', message: 'Temporary stream disconnect'});
  event({type: 'turn.completed', usage: {input_tokens: 15, output_tokens: 3}});
  if (mode === 'stream-error-after-completion') event({type: 'error', message: 'Stream failed after completion'});
} else if (mode === 'rate-limit') {
  event({ type: 'turn.failed', error: { message: 'HTTP 429 Too Many Requests' } });
} else if (mode === 'auth') {
  process.stderr.write('401 Unauthorized');
  process.exitCode = 1;
} else if (mode.startsWith('chatgpt-')) {
  const detail = {
    'chatgpt-auth': '401 Unauthorized',
    'chatgpt-quota': '429 usage limit',
    'chatgpt-model': 'model_not_found',
  }[mode];
  process.stderr.write(detail + ' account synthetic-user@example.test\n');
  event({ type: 'turn.failed', error: { message: detail, account_id: 'synthetic-account-id' } });
  process.exitCode = 1;
} else if (mode === 'tools') {
  event({ type: 'turn.started', model: 'simulated-reported' });
  for (const id of ['a', 'b', 'b']) {
    event({ type: 'item.started', item: { type: 'command_execution', id } });
  }
  event({ type: 'item.completed', item: { type: 'command_execution', id: 'c' } });
  event({ type: 'turn.completed' });
} else if (mode === 'split') {
  const secret = process.env.SIMULATED_SECRET;
  process.stdout.write('{"type":"unknown","value":"' + secret.slice(0, 6));
  process.stderr.write(secret.slice(0, 6));
  await new Promise(resolve => setTimeout(resolve, 25));
  process.stdout.write(secret.slice(6) + '"}\n');
  process.stderr.write(secret.slice(6));
  event({ type: 'turn.completed' });
} else if (mode === 'nonzero') {
  event({ type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 1 } });
  process.stderr.write('simulated nonzero exit\n');
  process.exitCode = 7;
} else if (mode === 'cancel') {
  // Publish readiness only once both pipes have accepted the partial evidence.
  await new Promise(resolve => process.stdout.write('{"type":"item.delta","delta":"partial"}\n', resolve));
  await new Promise(resolve => process.stderr.write('partial simulated stderr', resolve));
  if (process.env.SKILLBENCH_SIMULATED_PID_FILE) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.SKILLBENCH_SIMULATED_PID_FILE, String(process.pid));
  }
  setInterval(() => {}, 1000);
} else if (mode === 'redact') {
  const secret = process.env.SIMULATED_SECRET;
  event({ type: 'unknown', api_key: 'private-value', nested: { access_token: 'another-value' } });
  event({ type: 'item.completed', item: { type: 'agent_message', text: `response ${secret}` } });
  event({ type: 'turn.completed', usage: {} });
  process.stderr.write(`simulated output ${secret}\n`);
  process.stderr.write(
    `SKILLBENCH_FINAL_MESSAGE_BASE64:${Buffer.from(`message ${secret}`).toString('base64')}\n`,
  );
} else {
  process.stderr.write(`unknown simulated mode: ${String(mode)}\n`);
  process.exitCode = 64;
}
