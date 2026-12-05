import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { $ } from 'zx';

const packages = {
  Copilot: '@github/copilot@1.0.121',
  'OpenAI Codex': '@openai/codex@0.174.0',
  'Gemini CLI': '@google/gemini-cli@0.72.0',
  'Claude Code': '@anthropic-ai/claude-code@2.1.337',
  'Qoder CLI': '@qoder-ai/qodercli@1.1.106',
  'Kilo CLI': '@kilocode/cli@7.8.40',
};

const installAgent = async engine => {
  if (engine !== 'Kimi CLI' && !packages[engine]) throw new Error(`Unsupported engine: ${engine}`);
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
  if (engine === 'Kimi CLI') {
    await $({ env, stdio: 'inherit' })`pipx install kimi-cli==1.52.0`;
  } else {
    if (!env.HOME) throw new Error('HOME is required');
    env.PNPM_HOME = `${env.HOME}/.local/share/pnpm`;
    env.PATH = `${env.PNPM_HOME}:${env.PATH}`;
    await mkdir(env.PNPM_HOME, { recursive: true });
    const name = packages[engine].slice(0, packages[engine].lastIndexOf('@'));
    await $({ env, stdio: 'inherit' })`pnpm add --global --allow-build ${name} --config.strict-dep-builds=false ${packages[engine]}`;
  }
};

const scriptIndex = process.argv.findIndex((arg, index) => index > 0 && resolve(arg) === fileURLToPath(import.meta.url));
if (scriptIndex < 0) throw new Error('Cannot locate installer arguments');
const { values } = parseArgs({ args: process.argv.slice(scriptIndex + 1), options: { engine: { type: 'string' } }, strict: true });
if (!values.engine) throw new Error('--engine is required');
await installAgent(values.engine);
