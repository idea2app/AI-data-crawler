import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { argv } from 'zx';
import { stringify } from 'yaml';
import { api, issueNumber, repoPath, safeTitle } from './ai-common.ts';
import { discover, parsedFields } from './requirements-discover.lib.ts';

const id = issueNumber(argv['issue-number']);
const fieldsFile = String(argv['fields-file'] || '');
const repo = String(argv.repo || '');
const issue = await api(`${repoPath(repo)}/issues/${id}`);
if (issue.pull_request || issue.state !== 'open') throw new Error('Requirement must be an open issue');
const fields = parsedFields(JSON.parse(await readFile(fieldsFile, 'utf8')));
const sources = await discover(fields);
const directory = `document/${safeTitle(issue.title)}-${id}`;
const data = { issue: id, url: issue.html_url, title: issue.title, author: issue.user.login, engine: fields['AI agent'], frequency: fields['Update frequency'], sources };
await mkdir(directory, { recursive: true });
await writeFile(`${directory}/sources.yml`, stringify(data));
await writeFile(`${directory}/requirements.md`, `# ${issue.title.replace(/[\r\n]/g, ' ')}

Requested by @${issue.user.login} in ${issue.html_url}.

${issue.body}

## Discovered sources

${sources.map(({ name, url }) => `- ${name.replace(/[\r\n]/g, ' ')}: ${url}`).join('\n')}
`);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `directory=${directory}\n`);
