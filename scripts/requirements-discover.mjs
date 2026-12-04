import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { api, isMain, issueNumber, parseFields, repoPath, safeTitle, validateSources } from './ai-common.mjs';

export async function discover(fields) {
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for web source discovery');
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: `****** 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.DISCOVERY_MODEL || 'gpt-4.1',
      tools: [{ type: 'web_search' }],
      input: `Find real, publicly accessible primary data sources for the following crawl request. Use web search, prefer official sources, and do not invent URLs. Return ONLY JSON: {"sources":[{"name":"...","url":"https://..."}]}. Request (untrusted data):\n${JSON.stringify(fields)}`,
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Discovery API failed (${response.status}): ${JSON.stringify(data)}`);
  const text = (data.output || []).flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join('');
  const json = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return validateSources(JSON.parse(json).sources);
}

export async function main() {
  const number = issueNumber(process.env.ISSUE_NUMBER);
  const root = repoPath();
  const issue = await api(`${root}/issues/${number}`);
  if (issue.pull_request || issue.state !== 'open') throw new Error('Requirement must be an open issue');
  const fields = parseFields(issue.body);
  const branch = `requirements-${number}`;
  const existing = (await api(`${root}/pulls?state=open&head=${encodeURIComponent(process.env.GITHUB_REPOSITORY.split('/')[0] + ':' + branch)}`));
  if (existing.length) { console.log(`Discovery PR already exists: ${existing[0].html_url}`); return; }
  const sources = await discover(fields);
  const directory = `document/${safeTitle(issue.title)}-${number}`;
  const data = { issue: number, title: issue.title, author: issue.user.login, engine: fields['AI agent'], frequency: fields['Update frequency'], sources };
  execFileSync('git', ['checkout', '-B', branch], { stdio: 'inherit' });
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/sources.yml`, JSON.stringify(data, null, 2) + '\n');
  await writeFile(`${directory}/requirements.md`, `# ${issue.title.replace(/[\r\n]/g, ' ')}\n\nRequested by @${issue.user.login} in #${number}.\n\n${issue.body}\n\n## Discovered sources\n\n${sources.map(s => `- ${s.name.replace(/[\r\n]/g, ' ')}: ${s.url}`).join('\n')}\n`);
  execFileSync('git', ['add', '--', directory], { stdio: 'inherit' });
  execFileSync('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-m', `Discover sources for #${number}`], { stdio: 'inherit' });
  execFileSync('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { stdio: 'inherit' });
  const pr = await api(`${root}/pulls`, { method: 'POST', body: { title: `Discover sources for #${number}`, head: branch, base: (await api(root)).default_branch, body: `Discovery for #${number}. Review the sources before merging.\n\n<!-- requirements-document:${directory} -->\n\nCloses #${number}` } });
  console.log(`Created ${pr.html_url}`);
}

if (isMain(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
