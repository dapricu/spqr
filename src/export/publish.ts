/**
 * Publisher: copy the built site and the exported JSON into a local git
 * worktree and force-push it as a single commit to the gh-pages branch, over
 * SSH with a repository deploy key (write access to that one repository only).
 *
 * The branch keeps no history (one orphan commit, replaced each hour), so the
 * repository does not grow by thousands of data commits a year; the data's
 * history lives in the server's SQLite database.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from '../config.js';
import { log } from '../log.js';

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function publish(cfg: Config, dataRound: number): void {
  const p = cfg.publish;
  if (!p.remote || !p.deployKey) throw new Error('publishing needs AQR_PAGES_REMOTE and AQR_DEPLOY_KEY');
  if (!existsSync(p.deployKey)) throw new Error(`deploy key not found at ${p.deployKey}`);
  if (!existsSync(join(cfg.siteDist, 'index.html'))) throw new Error(`site not built: run "npm run build:site" (${cfg.siteDist})`);

  const wt = p.worktree;
  const env = {
    ...process.env,
    // known_hosts lives next to the worktree: the service user has no writable home.
    GIT_SSH_COMMAND: `ssh -i "${p.deployKey}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o UserKnownHostsFile="${join(dirname(wt), 'known_hosts')}"`,
    GIT_TERMINAL_PROMPT: '0',
  };
  mkdirSync(wt, { recursive: true });
  if (!existsSync(join(wt, '.git'))) {
    git(wt, ['init', '-q'], env);
    git(wt, ['config', 'user.name', 'aqr-publisher'], env);
    git(wt, ['config', 'user.email', 'aqr-publisher@users.noreply.github.com'], env);
    git(wt, ['remote', 'add', 'origin', p.remote], env);
  } else {
    git(wt, ['remote', 'set-url', 'origin', p.remote], env);
  }

  // Fresh content: everything but .git.
  for (const f of readdirSync(wt)) if (f !== '.git') rmSync(join(wt, f), { recursive: true, force: true });
  cpSync(cfg.siteDist, wt, { recursive: true });
  rmSync(join(wt, 'data'), { recursive: true, force: true });
  cpSync(cfg.outDir, join(wt, 'data'), { recursive: true });
  // Absolute URLs for link previews (crawlers ignore relative og:image).
  const indexPath = join(wt, 'index.html');
  writeFileSync(indexPath, readFileSync(indexPath, 'utf8').replaceAll('__SITE_URL__', p.siteUrl));
  writeFileSync(join(wt, '.nojekyll'), '');
  if (p.cname) writeFileSync(join(wt, 'CNAME'), p.cname + '\n');

  git(wt, ['checkout', '-q', '--orphan', 'aqr-next'], env);
  git(wt, ['add', '-A'], env);
  git(wt, ['commit', '-q', '-m', `Data at round ${dataRound}`], env);
  git(wt, ['branch', '-M', 'aqr-next', p.branch], env);
  git(wt, ['push', '-q', '--force', 'origin', `${p.branch}:${p.branch}`], env);
  // Drop the replaced commits locally.
  git(wt, ['reflog', 'expire', '--expire=now', '--all'], env);
  git(wt, ['gc', '-q', '--prune=now'], env);
  log.info('published', { branch: p.branch, dataRound });
}
