/**
 * Worker-thread entry point for CPU-bound maritime A* route calculation.
 */
import { parentPort, workerData } from 'worker_threads';
import { RouteAgent } from '../../../agents/route/src/index';

async function main() {
  if (!parentPort) return;
  try {
    const { toolName, args } = workerData as {
      toolName: string;
      args: Record<string, unknown>;
    };
    const agent = new RouteAgent();
    const result = await agent.callTool(toolName, args);
    parentPort.postMessage({ ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

main();
