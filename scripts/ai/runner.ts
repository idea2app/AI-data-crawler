import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { $ } from '../shared/process.ts';

type Provider = { command: string; secret: string; args: (prompt: string) => string[] };
type AgentOptions = { capture?: boolean; command?: string[] };
const providers: Record<string, Provider> = {
  Copilot: {
    command: 'copilot',
    secret: 'COPILOT_GITHUB_TOKEN',
    args: p => ['-p', p, '--allow-all-tools', '--no-ask-user'],
  },
  'OpenAI Codex': {
    command: 'codex',
    secret: 'OPENAI_API_KEY',
    args: p => ['--search', 'exec', '--full-auto', p],
  },
  'Gemini CLI': {
    command: 'gemini',
    secret: 'GEMINI_API_KEY',
    args: p => ['--yolo', '-p', p],
  },
  'Claude Code': {
    command: 'claude',
    secret: 'ANTHROPIC_API_KEY',
    args: p => ['-p', p, '--dangerously-skip-permissions'],
  },
  'Qoder CLI': {
    command: 'qoder',
    secret: 'QODER_PERSONAL_ACCESS_TOKEN',
    args: p => ['-p', p, '--dangerously-skip-permissions'],
  },
  'Kimi CLI': {
    command: 'kimi',
    secret: 'MOONSHOT_API_KEY',
    args: p => ['--print', '--afk', '-p', p, '--final-message-only'],
  },
  'Kilo CLI': {
    command: 'kilo',
    secret: 'KILO_CONFIG_CONTENT',
    args: p => ['run', '--auto', p],
  },
};

export async function runAgent(
  engine: string,
  prompt: string,
  { capture = false, command: override }: AgentOptions = {},
) {
  const provider = providers[engine];

  if (!provider) throw new Error(`Unsupported engine: ${engine}`);

  const secret = process.env[provider.secret];

  if (!secret) throw new Error(`${provider.secret} is required for ${engine}`);

  const env = Object.fromEntries(
    ['PATH', 'PATHEXT', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT']
      .filter(key => process.env[key])
      .map(key => [key, process.env[key]]),
  );

  env.PATH = `${process.env.HOME}/.local/share/pnpm${path.delimiter}${process.env.HOME}/.local/bin${path.delimiter}${env.PATH}`;
  env.CI = 'true';
  env[provider.secret] = secret;

  const command =
    engine === 'Copilot' && process.env.COPILOT_COMMAND
      ? process.env.COPILOT_COMMAND
      : provider.command;
  const [executable, ...prefix] = override || [command];

  console.error(`Running AI agent: ${engine}`);

  const child = $({
    prefix: process.platform === 'win32' ? '& ' : $.prefix,
    env,
    verbose: false,
    stdio: ['ignore', 'pipe', 'inherit'],
  })`${executable} ${[...prefix, ...provider.args(prompt)]}`;
  const result = child.then(
    () => undefined,
    error => error,
  );
  const decoder = new StringDecoder('utf8');
  let output = '';

  for await (const chunk of child.stdout) {
    if (capture) output += decoder.write(chunk);
    else process.stdout.write(chunk);
  }
  const error = await result;
  if (error) throw error;

  return capture ? output + decoder.end() : '';
}
