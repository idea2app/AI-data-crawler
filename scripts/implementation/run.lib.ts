import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse, stringify } from 'yaml';
import type { Issue } from 'mobx-github';
import { githubClient, issueNumber, pages, readMarker, repoPath } from '../ai/common.ts';
import { mergedRequirement } from '../source-tasks/create.lib.ts';
import { loadManifests, outputPath } from '../crawl/scheduler.lib.ts';
import { $, logWithoutStdout } from '../shared/process.ts';

export async function resolveTask(number: unknown, repo: string) {
  const id = issueNumber(number),
    root = repoPath(repo);
  const { body: child } = await githubClient.get<Issue>(`${root}/issues/${id}`);

  if (!child || child.pull_request || child.state !== 'open')
    throw new Error('Source task must be an open issue');

  const info = readMarker(child.body);
  const parentNumber = issueNumber(info.parent);
  const { parent, data } = await mergedRequirement(parentNumber, repo);
  const source = data.sources.find(
    (item: { url: string }) => createHash('sha256').update(item.url).digest('hex') === info.key,
  );

  if (!source) throw new Error('Invalid source task');

  const attached = await pages<Issue>(`${root}/issues/${parentNumber}/sub_issues`);

  if (!attached.some(item => item.id === child.id))
    throw new Error('Source issue is not attached to its parent');

  return { id, parent, data, source, info, child };
}

const childEnv = () =>
  Object.fromEntries(
    ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT']
      .filter(key => process.env[key])
      .map(key => [key, process.env[key]]),
  );

export async function safeSamplePath(sample: string) {
  let current = '';

  for (const component of sample.split('/')) {
    current = current ? `${current}/${component}` : component;
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error(`Symlink in sample path: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export const validateRows = (output: string) => {
  const rows = parse(output);

  if (!Array.isArray(rows) || !rows.length || rows.length > 10)
    throw new Error('Crawler must produce a YAML list of 1–10 sample rows');

  return rows;
};

export async function writeSample(sample: string, rows: unknown[], { replace = false } = {}) {
  await safeSamplePath(sample);
  await mkdir(path.dirname(sample), { recursive: true });

  let existing = false;

  try {
    const stat = await lstat(sample);

    if (!replace) throw new Error(`Refusing to overwrite existing sample: ${sample}`);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Invalid sample path: ${sample}`);
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const flags =
    constants.O_WRONLY |
    constants.O_NOFOLLOW |
    (existing ? 0 : constants.O_CREAT | constants.O_EXCL);
  const file = await open(sample, flags, 0o666);

  try {
    if (!(await file.stat()).isFile()) throw new Error(`Invalid sample path: ${sample}`);
    await file.truncate(0);
    await file.writeFile(stringify(rows));
  } finally {
    await file.close();
  }
}

export async function validateCrawler(
  source: string,
  frequency: string,
  { replace = false, installBrowserDeps = true } = {},
) {
  const manifests = (
    await loadManifests(new Date(), true, undefined, { strictScripts: false })
  ).filter(manifest => manifest.source === source);

  if (manifests.length !== 1) throw new Error('Expected exactly one manifest for this source');

  const manifest = manifests[0];

  if (manifest.frequency !== frequency) throw new Error('Invalid crawler manifest frequency');
  if (
    typeof manifest.script !== 'string' ||
    path.isAbsolute(manifest.script) ||
    manifest.script.includes('\\') ||
    manifest.script.split('/').some(part => !part || part === '.' || part === '..')
  )
    throw new Error('Unsafe script path');
  await safeSamplePath(manifest.script);
  if (!(await lstat(manifest.script)).isFile()) throw new Error('Invalid crawler script');
  await readFile('pnpm-lock.yaml');

  const env = childEnv();

  await $({
    env,
  })`pnpm install --frozen-lockfile --ignore-scripts --config.strict-dep-builds=false`;
  if (manifest.browser) {
    if (installBrowserDeps)
      await $({
        env,
      })`pnpm exec playwright install --with-deps ${manifest.browser}`;
    else await $({ env })`pnpm exec playwright install ${manifest.browser}`;
  }

  console.error(
    `Running crawler sample: ${process.execPath} --import tsx ${manifest.script} --limit 10`,
  );

  const child = promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', manifest.script, '--limit', '10'],
    { env, timeout: 180_000, maxBuffer: Infinity },
  );
  child.child.stderr?.pipe(process.stderr, { end: false });

  const { stdout } = await child;
  const rows = validateRows(stdout);
  const sample = outputPath(source);

  await writeSample(sample, rows, { replace });

  return sample;
}

export async function validateChanges(sample: string) {
  const { stdout: trackedOutput } = await $({ log: logWithoutStdout })`git ls-files -z`;
  const tracked = new Set(trackedOutput.split('\0').filter(Boolean));
  const { stdout } = await $({
    log: logWithoutStdout,
  })`git status --porcelain=v1 -z --untracked-files=all`;

  for (const entry of stdout.split('\0').filter(Boolean)) {
    const status = entry.slice(0, 2),
      file = entry.slice(3);

    if (/[RCD]/.test(status)) throw new Error(`Unsupported change: ${entry}`);

    const allowed =
      file === 'package.json' ||
      file === 'pnpm-lock.yaml' ||
      file === sample ||
      (!tracked.has(file) &&
        (/^crawlers\/[^/]+\.(?:yml|ts|mjs|js|cjs)$/.test(file) ||
          /^tests\/[^/]+\.test\.ts$/.test(file)));

    if (!allowed) throw new Error(`Unrelated change is not allowed: ${file}`);
  }
}
