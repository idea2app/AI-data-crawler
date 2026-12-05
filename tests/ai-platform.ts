import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { api, pages, safeTitle } from '../scripts/ai-common.ts';
import { runAgent } from '../scripts/ai-runner.ts';
import { publicAddress, verifyUrl } from '../scripts/ai-source-verification.ts';

test('installer accepts arguments under both node and zx', () => {
  for (const prefix of [[], ['node_modules/zx/build/cli.js']]) {
    const result = spawnSync(process.execPath, [...prefix, 'scripts/ai-install.ts', '--engine', 'invalid'], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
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
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url?.includes('page=2') ? [101] : Array.from({ length: 100 }, (_, i) => i + 1)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const oldToken = process.env.GH_TOKEN, oldUrl = process.env.GITHUB_API_URL;
  process.env.GH_TOKEN = 'test';
  process.env.GITHUB_API_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await api('/repos/o/r/issues')).length, 100);
    assert.equal((await pages('/repos/o/r/issues')).length, 101);
  } finally {
    if (oldToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = oldToken;
    if (oldUrl === undefined) delete process.env.GITHUB_API_URL; else process.env.GITHUB_API_URL = oldUrl;
    await new Promise(resolve => server.close(resolve));
  }
});

test('runner streams and isolates the selected provider credential', async () => {
  const keys = ['PATH', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'OPENAI_API_KEY'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.PATH = `${resolve('tests/ai-bin')}:${process.env.PATH}`;
  process.env.COPILOT_GITHUB_TOKEN = 'selected';
  process.env.GH_TOKEN = 'not-for-child';
  process.env.OPENAI_API_KEY = 'not-for-child';
  try {
    const result = JSON.parse(await runAgent('Copilot', 'hello world', { capture: true }));
    assert.equal(result.copilot, 'selected');
    assert.equal(result.github, undefined);
    assert.equal(result.other, undefined);
    assert.ok(result.args.includes('hello world'));
    await assert.rejects(runAgent('Copilot', 'large', { capture: true }), /exceeds/);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
});

test('public IP checks reject private, mapped, and special ranges', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.0.0.1', '198.51.100.1', '::1', 'fc00::1', '::ffff:8.8.8.8', '2001:db8::1', '2001::1']) {
    assert.equal(publicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(publicAddress(address), true, address);
});

test('source verification rejects unsafe addresses and redirects before fetching', async () => {
  const lookup = dns.lookup, fetch = globalThis.fetch;
  let requests = 0;
  dns.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  globalThis.fetch = async (_url, options) => {
    requests++;
    assert.equal(options.redirect, 'manual');
    assert.ok(options.dispatcher);
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } });
  };
  try {
    await assert.rejects(verifyUrl('https://example.com/'), /Non-public/);
    assert.equal(requests, 1);
    await assert.rejects(verifyUrl('https://example.com/?token=value'), /Unsafe/);
    assert.equal(requests, 1);
    dns.lookup = async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }];
    await assert.rejects(verifyUrl('https://example.com/'), /Non-public/);
    assert.equal(requests, 1);
  } finally {
    dns.lookup = lookup;
    globalThis.fetch = fetch;
  }
});
