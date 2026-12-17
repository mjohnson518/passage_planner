/**
 * RouteWorkerPool — Off-Main-Thread Isolation for CPU-Intensive A* Routing
 *
 * Prevents synchronous 16-connected maritime A* searches (up to millions of node
 * expansions) from wedging Express's Node.js event loop, health checks, or
 * concurrent users. Runs with an enforceable wall-clock timeout that terminates
 * runaway workers cleanly, falling back safely to in-process execution only
 * when worker script compilation is absent (e.g. ts-node unit tests).
 */
import { Worker } from 'worker_threads';
import { existsSync } from 'fs';
import { join } from 'path';
import { Logger } from 'pino';

export interface RouteWorkerTask {
  toolName: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
}

export class RouteWorkerPool {
  private readonly maxConcurrent: number;
  private activeCount = 0;
  private readonly queue: Array<{
    task: RouteWorkerTask;
    resolve: (v: any) => void;
    reject: (e: Error) => void;
  }> = [];

  constructor(
    private readonly logger: Logger,
    maxConcurrent: number = 2,
  ) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  private resolveWorkerEntry(): string | null {
    const candidates = [
      join(__dirname, 'route-worker.js'),
      join(__dirname, '..', '..', 'dist', 'orchestrator', 'src', 'workers', 'route-worker.js'),
    ];
    return candidates.find((p) => existsSync(p)) ?? null;
  }

  isWorkerAvailable(): boolean {
    return this.resolveWorkerEntry() !== null;
  }

  async run(task: RouteWorkerTask): Promise<any> {
    const entry = this.resolveWorkerEntry();
    if (!entry) {
      throw new Error('ROUTE_WORKER_UNAVAILABLE');
    }

    if (this.activeCount >= this.maxConcurrent) {
      return new Promise((resolve, reject) => {
        this.queue.push({ task, resolve, reject });
      });
    }

    return this.executeInWorker(entry, task);
  }

  private executeInWorker(entry: string, task: RouteWorkerTask): Promise<any> {
    this.activeCount++;
    const timeoutMs = task.timeoutMs ?? 25_000;

    return new Promise((resolve, reject) => {
      let settled = false;
      const worker = new Worker(entry, {
        workerData: { toolName: task.toolName, args: task.args },
      });

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeCount = Math.max(0, this.activeCount - 1);
        fn();
        this.drainQueue();
      };

      const timer = setTimeout(() => {
        this.logger.warn(
          { toolName: task.toolName, timeoutMs },
          'RouteWorkerPool: terminating runaway routing worker after deadline',
        );
        worker.terminate().catch(() => {});
        finish(() => reject(new Error(`Routing worker timed out after ${timeoutMs}ms`)));
      }, timeoutMs);

      worker.on('message', (msg: { ok: boolean; result?: any; error?: string }) => {
        worker.terminate().catch(() => {});
        if (msg.ok) {
          finish(() => resolve(msg.result));
        } else {
          finish(() => reject(new Error(msg.error || 'Routing worker failed')));
        }
      });

      worker.on('error', (err) => {
        worker.terminate().catch(() => {});
        finish(() => reject(err));
      });

      worker.on('exit', (code) => {
        if (!settled && code !== 0) {
          finish(() => reject(new Error(`Routing worker exited with code ${code}`)));
        }
      });
    });
  }

  private drainQueue() {
    if (this.activeCount >= this.maxConcurrent || this.queue.length === 0) return;
    const entry = this.resolveWorkerEntry();
    if (!entry) return;
    const next = this.queue.shift()!;
    this.executeInWorker(entry, next.task).then(next.resolve, next.reject);
  }
}
