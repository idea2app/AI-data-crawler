import { $ } from 'zx';
import { StringDecoder } from 'node:string_decoder';

const providers = {
  Copilot: { command: 'copilot', secret: 'COPILOT_GITHUB_TOKEN', args: p => ['-p', p, '--allow-all-tools', '--no-ask-user'] },
  'OpenAI Codex': { command: 'codex', secret: 'OPENAI_API_KEY', args: p => ['--search', 'exec', '--full-auto', p] },
  'Gemini CLI': { command: 'gemini', secret: 'GEMINI_API_KEY', args: p => ['--yolo', '-p', p] },
  'Claude Code': { command: 'claude', secret: 'ANTHROPIC_API_KEY', args: p => ['-p', p, '--dangerously-skip-permissions'] },
  'Qoder CLI': { command: 'qoder', secret: 'QODER_PERSONAL_ACCESS_TOKEN', args: p => ['-p', p, '--dangerously-skip-permissions'] },
  'Kimi CLI': { command: 'kimi', secret: 'MOONSHOT_API_KEY', args: p => ['--print', '--afk', '-p', p, '--final-message-only'] },
  'Kilo CLI': { command: 'kilo', secret: 'KILO_CONFIG_CONTENT', args: p => ['run', '--auto', p] },
};

export async function runAgent(engine, prompt, { capture = false } = {}) {
  const provider = providers[engine];
  if (!provider) throw new Error(`Unsupported engine: ${engine}`);
  const secret = process.env[provider.secret];
  if (!secret) throw new Error(`${provider.secret} is required for ${engine}`);
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
  env.PATH = `${process.env.HOME}/.local/share/pnpm:${process.env.HOME}/.local/bin:${env.PATH}`;
  env.CI = 'true';
  env[provider.secret] = secret;
  const child = $({ env, quiet: true, stdio: ['ignore', 'pipe', 'inherit'] })`${provider.command} ${provider.args(prompt)}`;
  let output = '';
  let bytes = 0;
  const decoder = new StringDecoder('utf8');
  let tooLarge = false;
  try {
    for await (const chunk of child.stdout) {
      if (capture) {
        bytes += chunk.length;
        if (bytes > 2_000_000) {
          tooLarge = true;
          await child.kill();
          break;
        }
        output += decoder.write(chunk);
      } else {
        process.stdout.write(chunk);
      }
    }
    await child;
  } catch (error) {
    if (tooLarge) throw new Error('Agent output exceeds 2000000 bytes');
    throw error;
  }
  if (tooLarge) throw new Error('Agent output exceeds 2000000 bytes');
  if (capture) output += decoder.end();
  return output;
}
