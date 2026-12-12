import type { Config } from '../config.js';
import type { DB, Stream } from '../db.js';
import type { NodelyClient } from '../net/client.js';

export interface JobContext {
  cfg: Config;
  db: DB;
  client: NodelyClient;
  streams: Stream[];
  /** Resolves when the service is asked to stop (SIGTERM / SIGINT). */
  stopping: { stopped: boolean };
}

/** Sleep that wakes early when the service stops. */
export async function nap(ctx: JobContext, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ctx.stopping.stopped && Date.now() < end) {
    await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
  }
}
