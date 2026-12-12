import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { publish } from '../src/export/publish.js';

const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

describe('publish', () => {
  it('force-pushes one commit with the site, the data and absolute preview URLs', () => {
    const root = mkdtempSync(join(tmpdir(), 'aqr-pub-'));
    const remote = join(root, 'remote.git');
    git(['init', '-q', '--bare', remote]);
    const site = join(root, 'dist');
    const out = join(root, 'data');
    mkdirSync(site);
    mkdirSync(out);
    writeFileSync(join(site, 'index.html'), '<meta property="og:image" content="__SITE_URL__data/og.png">');
    writeFileSync(join(out, 'summary.json'), '{}');
    writeFileSync(join(root, 'key'), 'not a real key');
    const base = loadConfig();
    const cfg = {
      ...base,
      siteDist: site,
      outDir: out,
      publish: { ...base.publish, remote, deployKey: join(root, 'key'), worktree: join(root, 'wt'), siteUrl: 'https://spqr.lumirogue.com/', cname: 'spqr.lumirogue.com' },
    };
    publish(cfg, 100);
    publish(cfg, 101);
    const gd = ['--git-dir', remote];
    expect(git([...gd, 'log', '--oneline', 'gh-pages']).split('\n')).toHaveLength(1);
    expect(git([...gd, 'log', '-1', '--format=%s', 'gh-pages'])).toBe('Data at round 101');
    expect(git([...gd, 'show', 'gh-pages:index.html'])).toContain('content="https://spqr.lumirogue.com/data/og.png"');
    expect(git([...gd, 'show', 'gh-pages:CNAME'])).toBe('spqr.lumirogue.com');
    expect(git([...gd, 'ls-tree', '-r', '--name-only', 'gh-pages']).split('\n').sort()).toEqual(['.nojekyll', 'CNAME', 'data/summary.json', 'index.html']);
  }, 30_000);
});
