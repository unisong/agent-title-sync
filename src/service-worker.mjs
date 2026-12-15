import { parentPort, workerData } from 'node:worker_threads';
import { startReconciliation } from './engine.mjs';
import { readLocalVersion } from './version.mjs';

const mcp = workerData.mcp ? await import('./mcp-server.mjs') : null;
if (mcp && typeof mcp.handleMcpRequest !== 'function') throw new Error('MCP request handler is unavailable');
let stop;

parentPort.on('message', async ({ id, method, request }) => {
  try {
    let result;
    if (method === 'version') result = readLocalVersion();
    if (method === 'start') stop ??= startReconciliation();
    if (method === 'stop') {
      await stop?.();
      stop = undefined;
    }
    if (method === 'request') result = await mcp.handleMcpRequest(request);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
