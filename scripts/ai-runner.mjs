import { spawn } from 'node:child_process';

const providers = {
  Copilot: { command: 'copilot', secret: 'COPILOT_TOKEN', target: 'GH_TOKEN', args: p => ['-p', p, '--allow-all-tools', '--no-ask-user'] },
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
  // Deliberately do not inherit workflow tokens, event paths, or other providers' secrets.
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
  env.PATH = `${process.env.HOME}/.local/bin:${env.PATH}`;
  env.CI = 'true';
  env[provider.target || provider.secret] = secret;
  return new Promise((resolve, reject) => {
    const child = spawn(provider.command, provider.args(prompt), { env, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'] });
    let output = '';
    if (capture) child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 2_000_000) child.kill();
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code !== 0 || signal) reject(new Error(`${provider.command} failed (${signal || code})`));
      else resolve(output);
    });
  });
}
