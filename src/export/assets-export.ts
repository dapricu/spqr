/** ASA roles export (filled in by milestone 5). */
import type { DB } from '../db.js';

export function assetsExport(_db: DB) {
  return { assets: [] as unknown[], totals: { tracked: 0, ready: 0, exposed: 0 } };
}
