import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { argv } from 'zx';
import { stringify } from 'yaml';
import type { Issue } from 'mobx-github';
import { githubClient, issueNumber, repoPath, safeTitle } from './ai-common.ts';
import { discover, parsedFields } from './requirements-discover.lib.ts';

const id = issueNumber(argv['issue-number']);
const fieldsJson = String(argv['fields-json'] || '');
const repo = String(argv.repo || '');
const { body: issue } = await githubClient.get<Issue>(`${repoPath(repo)}/issues/${id}`);
if (!issue || !issue.user || issue.pull_request || issue.state !== 'open')
  throw new Error('Requirement must be an open issue');
const fields = parsedFields(JSON.parse(fieldsJson));
const sources = await discover(fields);
const directory = `document/${safeTitle(issue.title)}-${id}`;
const data = {
  issue: id,
  url: issue.html_url,
  title: issue.title,
  author: issue.user.login,
  engine: fields['AI agent'],
  frequency: fields['Update frequency'],
  sources,
};
await mkdir(directory, { recursive: true });
await writeFile(`${directory}/sources.yml`, stringify(data));
await writeFile(
  `${directory}/requirements.md`,
  `# ${issue.title.replace(/[\r\n]/g, ' ')}

Requested by @${issue.user.login} in ${issue.html_url}.

${issue.body}

## Discovered sources

${sources.map(({ name, url }) => `- ${name.replace(/[\r\n]/g, ' ')}: ${url}`).join('\n')}
`,
);
if (process.env.GITHUB_OUTPUT)
  await appendFile(process.env.GITHUB_OUTPUT, `directory=${directory}\n`);
