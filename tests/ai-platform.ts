import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { $ } from 'zx';
import { githubClient, pages, safeTitle } from '../scripts/ai-common.ts';
import { runAgent } from '../scripts/ai-runner.ts';
import { publicAddress, verifyUrl } from '../scripts/ai-source-verification.ts';
import { shellOptions } from '../scripts/shell.ts';

test('installer accepts arguments under both node and zx', async () => {
  for (const prefix of [[], ['node_modules/zx/build/cli.js']]) {
    const result = await $({
      ...shellOptions,
      quiet: true,
      nothrow: true,
    })`${process.execPath} ${[...prefix, 'scripts/ai-install.ts', '--engine', 'invalid']}`;

    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /Unsupported engine: invalid/);
    assert.doesNotMatch(result.stderr, /ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL/);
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
    assert.equal((await githubClient.get<number[]>('repos/o/r/issues')).body?.length, 100);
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
      command: [process.execPath, resolve('tests/fixtures/agent.ts')],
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
