import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { api, isMain, issueNumber, pages, readMarker, repoPath } from './ai-common.mjs';
import { runAgent } from './ai-runner.mjs';
import { mergedRequirement } from './source-tasks-create.mjs';
import { loadManifests, outputPath } from './crawl-scheduler.mjs';

function command(name, args, options = {}) {
  return execFileSync(name, args, { stdio: 'inherit', ...options });
}

export async function validateCrawler(source, frequency) {
  const manifests = loadManifests(new Date(), true).filter(manifest => manifest.source === source);
  if (manifests.length !== 1) throw new Error('Expected exactly one manifest for this source');
  const manifest = manifests[0];
  if (manifest.frequency !== frequency) throw new Error('Invalid crawler manifest frequency');
  await readFile('package-lock.json');
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  command('npm', ['ci'], { env });
  if (manifest.browser !== undefined) {
    if (!['chromium', 'firefox', 'webkit'].includes(manifest.browser)) throw new Error('Invalid browser selector');
    command('npm', ['exec', '--no', '--', 'playwright', 'install', '--with-deps', manifest.browser], { env });
  }
  const output = execFileSync('node', [manifest.script], { env: { ...env, CRAWL_LIMIT: '10' }, encoding: 'utf8', timeout: 180000, maxBuffer: 10_000_000 });
  const rows = JSON.parse(output);
  if (!Array.isArray(rows) || rows.length !== 10) throw new Error('Crawler must produce exactly 10 sample rows with CRAWL_LIMIT=10');
  const sample = outputPath(source);
  const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean));
  if (tracked.has(sample)) throw new Error(`Refusing to overwrite tracked sample: ${sample}`);
  let current = '';
  for (const component of sample.split('/')) {
    current = current ? `${current}/${component}` : component;
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error(`Symlink in sample path: ${current}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await mkdir(path.dirname(sample), { recursive: true });
  await writeFile(sample, JSON.stringify(rows, null, 2) + '\n');
  return sample;
}

function validateChanges(sample) {
  const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean));
  const changed = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const entry of changed) {
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (status.includes('R') || status.includes('C') || status.includes('D')) throw new Error(`Unsupported change: ${entry}`);
    const allowed = file === 'package.json' || file === 'package-lock.json' || file === sample ||
      (!tracked.has(file) && (/^crawlers\/[^/]+\.json$/.test(file) || /^scripts\/(?!ai|requirements|source-tasks|implement-source|crawl-scheduler)[^/]+\.(?:mjs|js|cjs)$/.test(file) || /^tests\/[^/]+\.(?:mjs|js|cjs)$/.test(file)));
    if (!allowed) throw new Error(`Unrelated change is not allowed: ${file}`);
  }
}

export async function main() {
  const number = issueNumber(process.env.ISSUE_NUMBER);
  const root = repoPath();
  const child = await api(`${root}/issues/${number}`);
  if (child.pull_request || child.state !== 'open') throw new Error('Source task must be an open issue');
  const info = readMarker(child.body);
  const parentNumber = issueNumber(info.parent);
  const { data } = await mergedRequirement(parentNumber, root);
  const source = data.sources.find(item => createHash('sha256').update(item.url).digest('hex') === info.key);
  if (!source || data.engine === 'Copilot') throw new Error('Invalid source or engine for CLI dispatch');
  const attached = await pages(`${root}/issues/${parentNumber}/sub_issues`);
  if (!attached.some(item => item.id === child.id)) throw new Error('Source issue is not attached to its parent');
  const branch = `source-${number}`;
  const owner = process.env.GITHUB_REPOSITORY.split('/')[0];
  const existing = await api(`${root}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  if (existing.length) { console.log(`Implementation PR already exists: ${existing[0].html_url}`); return; }
  const refs = await api(`${root}/git/matching-refs/heads/${branch}`);
  if (refs.some(ref => ref.ref === `refs/heads/${branch}`)) {
    const pr = await api(`${root}/pulls`, { method: 'POST', body: { title: `Implement source for #${number}`, head: branch, base: (await api(root)).default_branch, body: `Implements the source requested by @${data.author}.\n\nCloses #${number}` } });
    console.log(`Created PR for existing branch: ${pr.html_url}`);
    return;
  }
  command('git', ['checkout', '-B', branch]);
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  // Regenerate the instructions from the trusted merged manifest, not editable child text.
  const { taskBody } = await import('./source-tasks-create.mjs');
  const prompt = `${taskBody({ number: parentNumber }, data, source, info.key)}\nWork in this checkout. Do not commit, push, create a PR, or access credentials. Return after implementing and testing; automation will open the PR.`;
  await runAgent(data.engine, prompt);
  if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== baseCommit) throw new Error('Agent must not create commits');
  validateChanges(outputPath(source.url));
  const sample = await validateCrawler(source.url, data.frequency);
  validateChanges(sample);
  command('git', ['add', '-A']);
  command('git', ['add', '-f', '--', sample]);
  command('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', `Implement source for #${number}`]);
  command('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${process.env.GH_TOKEN}`).toString('base64')}` } });
  const pr = await api(`${root}/pulls`, { method: 'POST', body: { title: `Implement source for #${number}`, head: branch, base: (await api(root)).default_branch, body: `Implements the source requested by @${data.author}.\n\nCloses #${number}` } });
  console.log(`Created ${pr.html_url}`);
}

if (isMain(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
