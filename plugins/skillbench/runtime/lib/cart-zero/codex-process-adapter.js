import { spawn } from 'node:child_process';
import { AgentStartupFailure } from './runner.js';
const finalMessageMarker = 'SKILLBENCH_FINAL_MESSAGE_BASE64:';
function processEnvironment(overrides = {}) {
    const environment = {};
    const allowed = [
        'PATH',
        'Path',
        'PATHEXT',
        'COMSPEC',
        'SystemRoot',
        'WINDIR',
        'TEMP',
        'TMP',
        'TMPDIR',
        'DOCKER_HOST',
        'DOCKER_CONTEXT',
        'DOCKER_TLS_VERIFY',
        'DOCKER_CERT_PATH',
    ];
    for (const key of allowed) {
        if (process.env[key] !== undefined) {
            environment[key] = process.env[key];
        }
    }
    return { ...environment, ...overrides };
}
function terminateProcessTree(child, signal) {
    if (!child.pid)
        return;
    if (process.platform === 'win32') {
        if (child.exitCode !== null || child.signalCode !== null)
            return;
        const taskkill = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            env: processEnvironment(),
        });
        taskkill.once('error', () => child.kill(signal));
        taskkill.once('exit', (code) => {
            if (code !== 0)
                child.kill(signal);
        });
        return;
    }
    try {
        // A child may exit before descendants that still hold its output pipes.
        process.kill(-child.pid, signal);
    }
    catch {
        child.kill(signal);
    }
}
// Keep partial UTF-8 and credentials together across pipe writes. Only concatenate
// when a line ends, so a long single-line event costs linear time.
function lines(emit) {
    const pending = [];
    return {
        write(chunk) {
            let offset = 0;
            for (;;) {
                const end = chunk.indexOf(10, offset);
                if (end === -1) {
                    if (offset < chunk.length)
                        pending.push(chunk.subarray(offset));
                    return;
                }
                pending.push(chunk.subarray(offset, end));
                emit(Buffer.concat(pending).toString('utf8'), '\n');
                pending.length = 0;
                offset = end + 1;
            }
        },
        flush() {
            if (pending.length)
                emit(Buffer.concat(pending).toString('utf8'), '');
        },
    };
}
function failureDiagnostic(detail, chatgpt = false) {
    if (/\b401\b|unauthorized|invalid[_ ]api[_ ]key|authentication failed|not logged in|token.{0,30}expired/i.test(detail)) {
        return chatgpt ? 'Codex rejected the ChatGPT session. Sign in again and rerun doctor.'
            : 'Codex authentication failed. Check the selected credential and rerun doctor.';
    }
    if (/\b429\b|quota|rate[_ ]limit|usage limit|too many requests/i.test(detail)) {
        return 'Codex reported a rate limit or exhausted quota. Check usage limits before starting a new run.';
    }
    if (/model_not_found|model_not_available|model.{0,100}(?:not (?:found|available|supported)|does not exist)|(?:no|do not have) access to (?:the |this )?model/i.test(detail)) {
        return 'Codex could not use the selected model. Check model access for the selected authentication method.';
    }
}
const toolKinds = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'file_change']);
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function numericUsage(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function eventUsage(event) {
    const usage = isRecord(event.usage) ? event.usage : null;
    if (!usage) {
        return null;
    }
    return {
        inputTokens: numericUsage(usage.input_tokens ?? usage.inputTokens),
        cachedInputTokens: numericUsage(usage.cached_input_tokens ?? usage.cachedInputTokens),
        outputTokens: numericUsage(usage.output_tokens ?? usage.outputTokens),
    };
}
function messageText(item) {
    if (typeof item.text === 'string') {
        return item.text;
    }
    if (Array.isArray(item.content)) {
        const parts = item.content
            .filter(isRecord)
            .map((part) => (typeof part.text === 'string' ? part.text : ''));
        if (parts.some((part) => part.length > 0)) {
            return parts.join('');
        }
    }
    return null;
}
export class CodexProcessAdapter {
    options;
    kind = 'codex';
    simulated;
    constructor(options) {
        this.options = options;
        this.simulated = options.simulated ?? false;
    }
    async run(input) {
        if (input.signal.aborted) {
            return { exitCode: null, processSignal: null, terminationReason: 'interrupted' };
        }
        const child = spawn(this.options.command, this.options.args, {
            cwd: this.options.cwd ?? input.workspacePath,
            env: processEnvironment(this.options.environment),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            detached: process.platform !== 'win32',
        });
        const marker = this.options.finalMessageMarker ?? finalMessageMarker;
        const secrets = (this.options.redactValues ?? []).filter(Boolean);
        const redact = (value) => secrets.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), value)
            .replace(/("(?:api[_-]?key|access_token|refresh_token|authorization)"\s*:\s*")[^"\\]*"/gi, '$1[REDACTED]"')
            .replace(/\bBearer [\w.+/=-]+/gi, 'Bearer [REDACTED]');
        const limit = input.artifactBytes ?? 32 * 1024 * 1024;
        // The private workspace frame is transferred separately from agent logs.
        let rawRemaining = limit + (this.options.onControlLine ? 12 * 1024 * 1024 : 0);
        let logRemaining = limit;
        let truncated = false;
        let malformed = false;
        let streamError = false;
        let terminalFailure = false;
        let diagnostic;
        let providerFailure = false;
        let completionObserved = false;
        let usage = null;
        let reportedModel = null;
        let finalMessage;
        let outputFileFinalMessage;
        let stderrText = '';
        let missingToolId = false;
        const toolIds = new Set();
        let observerError;
        let forceTimer;
        const cancel = () => {
            if (forceTimer)
                return;
            forceTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), this.options.terminationGraceMs ?? 5000);
            forceTimer.unref();
            const terminate = this.options.terminate;
            if (!terminate) {
                terminateProcessTree(child, 'SIGTERM');
                return;
            }
            void Promise.resolve().then(() => terminate(child)).catch(() => {
                terminateProcessTree(child, 'SIGTERM');
            });
        };
        const overflow = () => {
            truncated = true;
            cancel();
        };
        const fits = (value) => {
            logRemaining -= Buffer.byteLength(value);
            if (logRemaining >= 0)
                return true;
            overflow();
            return false;
        };
        const stderr = lines((line, newline) => {
            const visible = line.endsWith('\r') ? line.slice(0, -1) : line;
            if (this.options.onControlLine?.(visible))
                return;
            if (visible.startsWith(marker)) {
                const encoded = visible.slice(marker.length);
                const decoded = Buffer.from(encoded, 'base64');
                if (decoded.toString('base64') === encoded) {
                    outputFileFinalMessage = redact(decoded.toString('utf8'));
                    return;
                }
                // Never copy malformed transport data to the diagnostic log.
                line = 'Malformed final-message marker was received.';
            }
            const detail = failureDiagnostic(line, this.options.chatgpt);
            if (this.options.chatgpt && detail)
                providerFailure = true;
            // Provider diagnostics can contain account identifiers and response bodies.
            const text = this.options.chatgpt ? (detail ?? 'Codex wrote a diagnostic to stderr.') + newline
                : redact(line) + newline;
            if (!fits(text))
                return;
            diagnostic ??= detail;
            stderrText += text;
            input.onStderrChunk(text);
        });
        const stdout = lines((line, newline) => {
            let text = redact(line) + newline;
            if (!text.trim()) {
                if (!this.options.chatgpt && fits(text))
                    input.onTraceChunk(Buffer.from(text));
                return;
            }
            let event;
            try {
                event = JSON.parse(text);
            }
            catch {
                malformed = true;
                if (!this.options.chatgpt && fits(text))
                    input.onTraceChunk(Buffer.from(text));
                return;
            }
            if (!isRecord(event) || typeof event.type !== 'string' || !event.type) {
                malformed = true;
                if (!this.options.chatgpt && fits(text))
                    input.onTraceChunk(Buffer.from(text));
                return;
            }
            if (event.type === 'turn.failed' || event.type === 'error') {
                streamError = true;
                if (event.type === 'turn.failed' || completionObserved)
                    terminalFailure = true;
                const detail = failureDiagnostic(text, this.options.chatgpt);
                if (this.options.chatgpt && detail)
                    providerFailure = true;
                diagnostic ??= detail;
                if (this.options.chatgpt) {
                    event = { type: event.type, message: detail ?? (event.type === 'turn.failed'
                            ? 'Codex reported a failed turn.' : 'Codex reported a stream error.') };
                    text = JSON.stringify(event) + newline;
                }
            }
            if (!fits(text))
                return;
            input.onTraceChunk(Buffer.from(text));
            const parsed = event;
            input.onEvent(parsed, false);
            if (parsed.type === 'turn.started' || parsed.type === 'turn.completed') {
                if (completionObserved)
                    malformed = true;
                if (typeof parsed.model === 'string' && parsed.model.trim())
                    reportedModel = parsed.model;
            }
            if (parsed.type === 'turn.completed') {
                completionObserved = true;
                usage = eventUsage(parsed);
            }
            if (!isRecord(parsed.item))
                return;
            const item = parsed.item;
            if (parsed.type === 'item.started' && typeof item.type === 'string' && toolKinds.has(item.type)) {
                if (typeof item.id === 'string' && item.id)
                    toolIds.add(item.id);
                else
                    missingToolId = true;
            }
            if (parsed.type === 'item.completed' && item.type === 'agent_message') {
                const message = messageText(item);
                if (message !== null)
                    finalMessage = redact(message);
            }
        });
        const capture = (stream, chunk) => {
            if (truncated || observerError)
                return;
            try {
                stream.write(chunk.subarray(0, rawRemaining));
                rawRemaining -= chunk.length;
                if (rawRemaining < 0)
                    overflow();
            }
            catch (error) {
                observerError = error;
                cancel();
            }
        };
        child.stdout.on('data', (chunk) => capture(stdout, chunk));
        child.stderr.on('data', (chunk) => capture(stderr, chunk));
        for (const stream of [child.stdout, child.stderr]) {
            stream.on('error', (error) => {
                observerError = error;
                cancel();
            });
        }
        input.signal.addEventListener('abort', cancel, { once: true });
        if (input.signal.aborted)
            cancel();
        try {
            child.stdin.on('error', (error) => {
                if (error.code !== 'EPIPE') {
                    observerError = error;
                    cancel();
                }
            });
            child.stdin.end(input.prompt, 'utf8');
            const close = await new Promise((resolve, reject) => {
                child.once('close', (code, signal) => resolve({ code, signal }));
                child.once('error', (error) => {
                    if (child.pid === undefined) {
                        reject(new AgentStartupFailure('Could not start Codex process: ' + redact(error.message)));
                    }
                    else {
                        observerError = error;
                        cancel();
                    }
                });
            });
            if (observerError)
                throw observerError;
            // Omit the cut line on overflow to avoid persisting a credential prefix.
            if (!truncated) {
                stdout.flush();
                stderr.flush();
            }
            const message = outputFileFinalMessage ?? finalMessage;
            const messageTooLarge = message !== undefined && Buffer.byteLength(message) > limit;
            if (messageTooLarge)
                truncated = true;
            // Codex may report a recoverable stream error before completing the turn.
            const failed = terminalFailure || (streamError && !completionObserved);
            const valid = !truncated && !malformed && !failed && completionObserved;
            const terminationReason = input.signal.aborted
                ? 'interrupted'
                : truncated
                    ? 'incomplete_trace'
                    : close.code !== 0 || failed
                        ? 'process_exit'
                        : valid ? 'normal' : 'incomplete_trace';
            if (truncated)
                diagnostic = 'Codex output exceeded the capture limit. Partial evidence retained.';
            else if (malformed)
                diagnostic = 'Malformed or ambiguous Codex JSONL stream. Inspect trace.jsonl.';
            else if (failed)
                diagnostic ??= 'Codex reported a failed turn. Inspect trace.jsonl.';
            return {
                exitCode: close.code,
                processSignal: close.signal,
                terminationReason,
                diagnostic: terminationReason === 'normal' ? undefined : diagnostic,
                providerFailure: !valid && providerFailure,
                truncated,
                reportedModel,
                finalMessage: messageTooLarge ? undefined : message,
                stderr: stderrText,
                stderrAlreadyStreamed: true,
                toolCallCount: valid && !missingToolId ? toolIds.size : null,
                usage: valid ? usage : null,
            };
        }
        finally {
            clearTimeout(forceTimer);
            input.signal.removeEventListener('abort', cancel);
        }
    }
}
