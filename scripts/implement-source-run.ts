import { appendFile, copyFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { $, argv, usePowerShell } from 'zx';
import { stringify } from 'yaml';
import type { PullRequest } from 'mobx-github';
import { outputPath } from './crawl-scheduler.lib.ts';
import { runAgent } from './ai-runner.ts';
import { githubClient, repoPath } from './ai-common.ts';
import { taskBody } from './source-tasks-create.lib.ts';
import { resolveTask, validateChanges, validateCrawler } from './implement-source-run.lib.ts';

if (process.platform === 'win32') usePowerShell();

const { id, parent, data, source, info, child } = await resolveTask(
  argv['issue-number'],
  String(argv.repo || ''),
);
if (argv.inspect) {
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `sample=${outputPath(source.url)}\n`);
} else if (argv['sample-plan']) {
  await writeFile(
    String(argv['sample-plan']),
    stringify({ source: source.url, frequency: data.frequency }),
    { flag: 'wx' },
  );
} else if (argv['select-engine']) {
  const repo = String(argv.repo || '');
  const owner = repo.split('/')[0];
  const { body: existing } = await githubClient.get<PullRequest[]>(
    `${repoPath(repo)}/pulls?state=open&head=${encodeURIComponent(`${owner}:source-${id}`)}`,
  );

  if (!existing) throw new Error('Missing pull request list');
  if (process.env.GITHUB_OUTPUT) {
    const delimiter = randomUUID();

    await appendFile(
      process.env.GITHUB_OUTPUT,
      `engine=${data.engine}
skip=${existing.length > 0}
body<<${delimiter}
${child.body || ''}
${delimiter}
`,
    );
  }
} else {
  const samplePath = outputPath(source.url);
  const baseCommit = (await $({ quiet: true })`git rev-parse HEAD`).stdout.trim();

  if (!argv['sample-only']) {
    const prompt = `${taskBody({ parent, data, source, key: info.key })}\nWork in this checkout. Return after implementing; automation will open the draft PR.`;

    await runAgent(data.engine, prompt);
    if ((await $({ quiet: true })`git rev-parse HEAD`).stdout.trim() !== baseCommit)
      throw new Error('Agent must not create commits');
    await validateChanges(samplePath);
  }
  if (argv['validate-changes']) await validateChanges(samplePath);
  if (!argv['implement-only']) {
    const sample = await validateCrawler(source.url, data.frequency, {
      replace: Boolean(argv['replace-existing']),
    });

    if (!argv['sample-only'] || argv['validate-changes']) await validateChanges(sample);
    if (argv['artifact']) await copyFile(sample, String(argv.artifact));
    if (process.env.GITHUB_OUTPUT)
      await appendFile(process.env.GITHUB_OUTPUT, `sample=${sample}\n`);
  }
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, `author=${data.author}\n`);
}
