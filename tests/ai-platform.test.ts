import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubClient, pages, safeTitle } from '../scripts/ai/common.ts';
import { runAgent } from '../scripts/ai/runner.ts';
import { publicAddress, verifyUrl } from '../scripts/ai/source-verification.ts';

const tsx = fileURLToPath(import.meta.resolve('tsx/cli'));

test('installer exits after the selected package manager', async () => {
  const { execFile } = await import('node:child_process');
  const { chmod, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { delimiter, join } = await import('node:path');
  const { promisify } = await import('node:util');
  const directory = await mkdtemp(join(tmpdir(), 'installer-'));
  const windows = process.platform === 'win32';

  try {
    for (const name of ['pipx', 'pnpm']) {
      const file = join(directory, name + (windows ? '.cmd' : ''));

      await writeFile(file, windows ? `@echo ${name}\r\n` : `#!/bin/sh\necho ${name}\n`);
      if (!windows) await chmod(file, 0o755);
    }
    const env = {
      ...process.env,
      HOME: directory,
      PATH: `${directory}${delimiter}${process.env.PATH}`,
    };
    const run = promisify(execFile);

    await assert.rejects(
      run(process.execPath, [tsx, 'scripts/ai/install.ts', '--engine', 'invalid'], { env }),
      /Unsupported engine: invalid/,
    );
    const kimi = await run(
      process.execPath,
      [tsx, 'scripts/ai/install.ts', '--engine', 'Kimi CLI'],
      { env },
    );
    const copilot = await run(
      process.execPath,
      [tsx, 'scripts/ai/install.ts', '--engine', 'Copilot'],
      { env },
    );
    assert.match(kimi.stdout, /\bpipx\b/);
    assert.doesNotMatch(kimi.stdout, /\bpnpm\b/);
    assert.match(copilot.stdout, /\bpnpm\b/);
    assert.doesNotMatch(copilot.stdout, /\bpipx\b/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('safe titles are normalized and cannot escape directories', () => {
  assert.equal(safeTitle('日本語 / Météo ../气象'), '日本語-météo-气象');
  assert.equal(safeTitle('...'), 'request');
});

test('GitHub SDK read helper uses configured endpoint and pagination', async () => {
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, ['Bearer', 'test'].join(' '));
    assert.ok(req.url?.startsWith('/api/v3/repos/o/r/issues'));

    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify(
        req.url?.includes('page=2') ? [101] : Array.from({ length: 100 }, (_, i) => i + 1),
      ),
    );
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  const oldToken = process.env.GH_TOKEN,
    oldUrl = githubClient.baseURI;

  process.env.GH_TOKEN = 'test';
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port');

  githubClient.baseURI = `http://127.0.0.1:${address.port}/api/v3/`;
  try {
    assert.equal((await pages<number>('repos/o/r/issues')).length, 101);
  } finally {
    if (oldToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = oldToken;
    githubClient.baseURI = oldUrl;
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});

test('runner streams and isolates the selected provider credential', async () => {
  const keys = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'OPENAI_API_KEY'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));

  process.env.COPILOT_GITHUB_TOKEN = 'selected';
  process.env.GH_TOKEN = 'not-for-child';
  process.env.OPENAI_API_KEY = 'not-for-child';
  try {
    const options = {
      capture: true,
      command: [process.execPath, tsx, resolve('tests/fixtures/agent.ts')],
    };
    const prompt = `hello '$() & world`;
    const result = JSON.parse(await runAgent('Copilot', prompt, options));

    assert.equal(result.copilot, 'selected');
    assert.equal(result.github, undefined);
    assert.equal(result.other, undefined);
    assert.ok(result.args.includes(prompt));

    assert.equal((await runAgent('Copilot', 'large', options)).length, 2_100_000);
    assert.equal(await runAgent('Copilot', 'multiline', options), 'first\nsecond\n');
    await assert.rejects(runAgent('Copilot', 'fail', options));

    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const privatePrompt = 'private-prompt-marker';
    const { stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { runAgent } from './scripts/ai/runner.ts'; await runAgent('Copilot', ${JSON.stringify(privatePrompt)}, { capture: true, command: [process.execPath, ${JSON.stringify(tsx)}, ${JSON.stringify(resolve('tests/fixtures/agent.ts'))}] });`,
      ],
      { env: process.env },
    );
    assert.match(stderr, /Running AI agent: Copilot/);
    assert.doesNotMatch(stderr, /private-prompt-marker/);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('public IP checks reject private, mapped, and special ranges', () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '192.0.0.1',
    '198.51.100.1',
    '::1',
    'fc00::1',
    '::ffff:8.8.8.8',
    '2001:db8::1',
    '2001::1',
  ]) {
    assert.equal(publicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '2606:4700:4700::1111'])
    assert.equal(publicAddress(address), true, address);
});

test('source verification rejects unsafe addresses and redirects before fetching', async () => {
  const fetch = globalThis.fetch;
  let addresses = [{ address: '8.8.8.8', family: 4 }];
  const lookup = async () => addresses;
  let requests = 0;

  globalThis.fetch = async (_url, options) => {
    requests++;

    assert.ok(options);
    assert.equal(options.redirect, 'manual');
    assert.ok('dispatcher' in options && options.dispatcher);

    return new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/' },
    });
  };
  try {
    await assert.rejects(verifyUrl('https://example.com/', 0, lookup), /Non-public/);

    assert.equal(requests, 1);

    await assert.rejects(verifyUrl('https://example.com/?token=value'), /Unsafe/);

    assert.equal(requests, 1);

    addresses = [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ];
    await assert.rejects(verifyUrl('https://example.com/', 0, lookup), /Non-public/);

    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = fetch;
  }
});
