import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rekeyScript } from '../site/src/rekey-script.js';

const ACCOUNT = 'EUCSNIT6VEW5XY5KQN74HIYQBROGT6KB3BPYWXSKST32V5IGWLG7GSCQOA';

describe('the Censor rekey script', () => {
  it('is a complete program for the account looked up, and it parses', () => {
    const s = rekeyScript(ACCOUNT);
    expect(s).toContain(`const ACCOUNT = '${ACCOUNT}'`);
    for (const step of ['couldBeCurvePoint', 'getTransactionParams', 'rekeyTo: falcon', 'signTxn', 'sendRawTransaction', 'waitForConfirmation']) expect(s).toContain(step);
    const dir = mkdtempSync(join(tmpdir(), 'spqr-rekey-'));
    try {
      const file = join(dir, 'rekey.mjs');
      writeFileSync(file, s);
      const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
