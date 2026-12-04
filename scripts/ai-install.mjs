import { execFileSync } from 'node:child_process';
import { api, isMain, issueNumber, parseFields, readMarker, repoPath } from './ai-common.mjs';
import { mergedRequirement } from './source-tasks-create.mjs';

const packages = {
  Copilot: '@github/copilot@1.0.120',
  'OpenAI Codex': '@openai/codex@0.174.0',
  'Gemini CLI': '@google/gemini-cli@0.72.0',
  'Claude Code': '@anthropic-ai/claude-code@2.1.336',
  'Qoder CLI': '@qoder-ai/qodercli@1.1.105',
  'Kilo CLI': '@kilocode/cli@7.8.40',
};

async function main() {
  const number = issueNumber(process.env.ISSUE_NUMBER);
  const issue = await api(`${repoPath()}/issues/${number}`);
  const engine = process.argv[2] === 'requirements' ? parseFields(issue.body)['AI agent'] : (await mergedRequirement(issueNumber(readMarker(issue.body).parent))).data.engine;
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  if (engine === 'Kimi CLI') execFileSync('pipx', ['install', 'kimi-cli==1.52.0'], { env, stdio: 'inherit' });
  else {
    if (!packages[engine]) throw new Error('Unsupported engine');
    execFileSync('npm', ['install', '-g', packages[engine]], { env, stdio: 'inherit' });
  }
}
if (isMain(import.meta.url)) main().catch(error => { console.error(error); process.exitCode = 1; });
