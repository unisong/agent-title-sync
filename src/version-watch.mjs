import { Worker } from 'node:worker_threads';
import { appendEventLog } from './config.mjs';
import { startReconciliation } from './engine.mjs';
import { reportService } from './service-health.mjs';
import { readLocalVersion } from './version.mjs';

export function watchLocalVersion(onChange, { intervalMs = 20000, currentVersion } = {}) {
  let running = currentVersion ? currentVersion() : readLocalVersion()?.fingerprint;
  let candidate;
  let applying;
  const timer = setInterval(() => {
    if (applying) return;
    const version = readLocalVersion();
    if (!version || version.fingerprint === (currentVersion ? currentVersion() : running) || version.fingerprint !== candidate) {
      candidate = version?.fingerprint;
      return;
    }
    applying = Promise.resolve().then(() => onChange(version)).then(() => {
      running = version.fingerprint;
    }).catch(error => {
      candidate = undefined;
      appendEventLog({ event: 'reload', action: 'update', ok: false, error: error.message });
    }).finally(() => { applying = undefined; });
  }, intervalMs).unref();
  return () => {
    clearInterval(timer);
    return applying;
  };
}

function prepareWorker(mcp, onExit) {
  const worker = new Worker(new URL('./service-worker.mjs', import.meta.url), {
    workerData: { mcp }, stdout: true,
    execArgv: process.execArgv.includes('--no-warnings') ? ['--no-warnings'] : [],
  });
  worker.stdout.resume();
  const pending = new Map();
  let sequence = 0;
  let failure;
  let closing = false;
  worker.once('error', error => { failure = error; });
  worker.once('exit', code => {
    failure ??= new Error(`Background service exited (${code})`);
    for (const call of pending.values()) call.reject(failure);
    pending.clear();
    if (!closing) onExit(failure);
  });
  worker.on('message', ({ id, result, error }) => {
    const call = pending.get(id);
    pending.delete(id);
    if (!call) return;
    if (error) call.reject(new Error(error));
    else call.resolve(result);
  });

  function invoke(method, request) {
    if (failure) return Promise.reject(failure);
    const id = ++sequence;
    const call = Promise.withResolvers();
    worker.postMessage({ id, method, request });
    pending.set(id, call);
    return call.promise;
  }

  return {
    check: () => invoke('version'),
    start: () => invoke('start'),
    stop: () => invoke('stop'),
    request: request => invoke('request', request),
    async close(abort = false) {
      closing = true;
      if (!abort) await Promise.allSettled([...pending.values()].map(call => call.promise));
      await worker.terminate();
    },
  };
}

export function startReloadableService(request, options) {
  const initial = readLocalVersion();
  let stopReconciliation = startReconciliation();
  const health = reportService(request ? 'mcp' : 'web', initial);
  const local = {
    fingerprint: initial?.fingerprint,
    request,
    start() { stopReconciliation = startReconciliation(); },
    stop: () => stopReconciliation(),
  };
  let current = local;
  let closed = false;
  const stopWatching = watchLocalVersion(async version => {
    const previous = current;
    const next = prepareWorker(Boolean(request), error => {
      if (current !== next || closed) return;
      current = local;
      local.start();
      health.update(initial);
      appendEventLog({ event: 'reload', action: 'fallback', ok: false, error: error.message });
    });
    let timeout;
    let paused = false;
    try {
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Background service startup timed out')), 10000);
      });
      const loaded = await Promise.race([next.check(), deadline]);
      if (closed) return;
      if (loaded?.fingerprint !== version.fingerprint || current !== previous) throw new Error('Background service version changed during startup');
      next.fingerprint = loaded.fingerprint;
      await previous.stop();
      paused = true;
      if (closed) return;
      if (current !== previous || readLocalVersion()?.fingerprint !== version.fingerprint) throw new Error('Local files changed during startup');
      await Promise.race([next.start(), deadline]);
      if (current !== previous || closed) return;
      current = next;
      health.update(loaded);
    } finally {
      clearTimeout(timeout);
      if (current !== next) {
        await next.close(true);
        if (paused && !closed && current === previous) await previous.start();
      }
    }
    await previous.close?.();
  }, { ...options, currentVersion: () => current.fingerprint });

  return {
    request: message => current.request(message),
    async stop() {
      if (closed) return;
      closed = true;
      health.stop();
      await stopWatching();
      try {
        await current.stop();
      } catch (error) {
        appendEventLog({ event: 'reload', action: 'stop', ok: false, error: error.message });
      } finally {
        await current.close?.();
      }
    },
  };
}

export function startReloadableReconciliation(options) {
  return startReloadableService(null, options).stop;
}
