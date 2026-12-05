import { spawn } from 'node:child_process';

export class RpcError extends Error {
  constructor(message, stderr = '') {
    super(message);
    this.name = 'RpcError';
    this.stderr = stderr;
  }
}

/**
 * Spawn an MCP server over stdio, initialize it, and return every tool
 * definition from tools/list (following pagination cursors).
 */
export async function queryServer(command, { timeout = 10000, clientVersion = '0.1.0' } = {}) {
  if (!Array.isArray(command) || command.length === 0) {
    throw new RpcError('empty server command');
  }

  const child = spawn(command[0], command.slice(1), {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });

  let buffer = '';
  let stderr = '';
  let closed = false;
  let exitReason = '';
  const pending = new Map();
  let nextId = 1;

  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const failAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) handleLine(line);
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });

  child.on('error', (err) => {
    closed = true;
    exitReason = err.message;
    failAll(new RpcError(`server failed to start: ${err.message}`, stderr));
    resolveClosed();
  });

  child.on('exit', (code, signal) => {
    closed = true;
    exitReason = `exit code ${code}, signal ${signal}`;
    failAll(new RpcError(`server exited unexpectedly (${exitReason})`, stderr));
    resolveClosed();
  });

  const send = (message) => {
    if (closed) throw new RpcError(`server is closed (${exitReason})`, stderr);
    child.stdin.write(JSON.stringify(message) + '\n');
  };

  const request = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RpcError(`timeout after ${timeout}ms waiting for ${method}`, stderr));
      }, timeout);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof RpcError ? err : new RpcError(err.message, stderr));
      }
    });
  };

  const notify = (method, params) => {
    send({ jsonrpc: '2.0', method, params });
  };

  const handleLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // ignore non-protocol noise on stdout
    }
    if (message.id === undefined || message.id === null) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(message.id);
    if (message.error) {
      const detail = message.error.message ?? 'JSON-RPC error';
      const code = message.error.code === undefined ? '' : ` (${message.error.code})`;
      entry.reject(new RpcError(`${detail}${code}`, stderr));
    } else {
      entry.resolve(message.result);
    }
  };

  const close = () => {
    if (closed) return;
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    child.kill('SIGTERM');
    const hardKill = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }, 1000);
    hardKill.unref?.();
  };

  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcp-drift', version: clientVersion },
    });
    notify('notifications/initialized', {});

    const tools = [];
    let cursor;
    do {
      const result = await request('tools/list', cursor ? { cursor } : {});
      tools.push(...(result?.tools ?? []));
      cursor = result?.nextCursor;
    } while (cursor);

    return {
      serverInfo: init?.serverInfo ?? null,
      protocolVersion: init?.protocolVersion ?? null,
      tools,
      stderr,
    };
  } finally {
    close();
    const timeout = new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      timer.unref?.();
    });
    await Promise.race([closedPromise, timeout]);
  }
}
