import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { $, usePowerShell } from 'zx';
import { due, outputPath, periodStart } from '../scripts/crawl/scheduler.lib.ts';

if (process.platform === 'win32') usePowerShell();

const root = process.cwd();
const tsx = fileURLToPath(import.meta.resolve('tsx/cli'));
const scheduler = path.join(root, 'scripts/crawl/scheduler.ts');
const fixture = path.join(root, 'tests', `crawl-fixture-${process.pid}`);

await mkdir(fixture);
after(async () => rm(fixture, { recursive: true, force: true }));

const run = async (command: string, env: NodeJS.ProcessEnv = {}) =>
  await $({
    prefix: process.platform === 'win32' ? '& ' : $.prefix,
    cwd: fixture,
    env: { ...process.env, ...env },
    quiet: true,
    nothrow: true,
  })`${process.execPath} ${[tsx, scheduler, command]}`;

async function writeYaml(file: string, value: unknown) {
  await writeFile(path.join(fixture, file), stringify(value));
}
const readYaml = async (file: string) => parse(await readFile(path.join(fixture, file), 'utf8'));

test('UTC period boundaries and safe URL mapping', () => {
  const date = new Date('2026-06-02T03:12:00Z');

  assert.equal(periodStart('Hourly', date), '2026-06-02T03:00:00.000Z');
  assert.equal(periodStart('Daily', date), '2026-06-02T00:00:00.000Z');
  assert.equal(periodStart('Weekly', date), '2026-06-01T00:00:00.000Z');
  assert.equal(periodStart('Monthly', date), '2026-06-01T00:00:00.000Z');
  assert.equal(due('Monthly', date, false, periodStart('Monthly', date)), false);
  assert.equal(due('Monthly', date, true, periodStart('Monthly', date)), true);
  assert.throws(() => due('Never', date));
  assert.equal(outputPath('https://Example.com/'), 'example.com/index.yml');
  assert.equal(outputPath('https://example.com/a/page.html'), 'example.com/a/page.html.yml');
  assert.equal(outputPath("https://example.com/a!'()*~"), 'example.com/a%21%27%28%29%2A%7E.yml');
  assert.equal(
    outputPath('https://example.com/a%21%27%28%29%2a%7e'),
    'example.com/a%21%27%28%29%2A%7E.yml',
  );
  assert.notEqual(outputPath('https://example.com/a?q=1'), outputPath('https://example.com/a?q=2'));

  for (const url of [
    'https://.github/workflows/crawl',
    'https://scripts/a',
    'https://example.com/%2e%2e/a',
    'https://example.com/a%2fb',
    'https://example.com/.git/a',
    'https://example.com/a#x',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => outputPath(url), url);
  }
});

test('collects YAML, deduplicates structurally, retries replay, and reports only new items', async () => {
  await mkdir(path.join(fixture, 'crawlers'));
  await writeFile(
    path.join(fixture, 'crawlers', 'crawler.ts'),
    `
    if (process.env.WEBHOOK_URL || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(1);
    console.error('crawler diagnostic');
    console.log('- id: 1\\n  nested:\\n    a: 2\\n    b: 3\\n- nested: {b: 3, a: 2}\\n  id: 1\\n- id: 2\\n- id: 2');
  `,
  );

  const manifest = {
    source: 'https://example.com/path?q=1',
    frequency: 'Monthly',
    script: 'crawlers/crawler.ts',
  };

  await writeYaml('crawlers/one.yml', manifest);

  const output = outputPath(manifest.source);

  await mkdir(path.dirname(path.join(fixture, output)), { recursive: true });
  await writeYaml(output, [{ nested: { b: 3, a: 2 }, id: 1 }]);

  const collected = await run('collect', {
    CRAWL_MANUAL: 'true',
    WEBHOOK_URL: 'secret',
    GH_TOKEN: 'secret',
  });
  assert.equal(collected.exitCode, 0);
  assert.match(collected.stderr, /crawler\.ts/);
  assert.match(collected.stderr, /crawler diagnostic/);
  assert.doesNotMatch(collected.stderr, /nested:/);
  assert.doesNotMatch(collected.stdout, /nested:/);
  assert.equal((await run('apply')).exitCode, 0);
  assert.deepEqual(await readYaml(output), [{ nested: { b: 3, a: 2 }, id: 1 }, { id: 2 }]);
  assert.deepEqual((await readYaml('.crawl-notify.yml'))[0].records, [{ id: 2 }]);
  assert.match(await readFile(path.join(fixture, output), 'utf8'), /^- /);
  // Another writer wins a push while this collection is being replayed.
  await writeYaml(output, [{ id: 3 }, { id: 2 }]);

  assert.equal((await run('apply')).exitCode, 0);
  assert.deepEqual(await readYaml(output), [
    { id: 3 },
    { id: 2 },
    { id: 1, nested: { a: 2, b: 3 } },
  ]);
  assert.deepEqual((await readYaml('.crawl-notify.yml'))[0].records, [
    { id: 1, nested: { a: 2, b: 3 } },
  ]);
  assert.equal((await run('apply')).exitCode, 0);
  assert.deepEqual(await readYaml('.crawl-notify.yml'), []);
});

test('scheduled completion, empty outputs, failures and invalid manifests stay isolated', async () => {
  await rm(path.join(fixture, 'crawlers'), { recursive: true });
  await mkdir(path.join(fixture, 'crawlers'));
  await writeFile(path.join(fixture, 'empty.ts'), 'console.log("[]");');
  await writeYaml('crawlers/empty.yml', {
    source: 'https://empty.example/',
    frequency: 'Daily',
    script: 'empty.ts',
  });
  await writeYaml('crawlers/bad.yml', {
    source: 'https://bad.example/',
    frequency: 'Daily',
    script: 'missing.ts',
  });
  await writeFile(path.join(fixture, 'crawlers/invalid.yml'), 'source: [');

  assert.equal((await run('collect')).exitCode, 0);
  assert.deepEqual(
    (await readYaml('.crawl-state.yml')).map((entry: { id: string }) => entry.id),
    ['empty.yml'],
  );
  assert.equal((await run('apply')).exitCode, 0);

  const schedule = await readYaml('.crawl-schedule.yml');

  assert.ok(schedule.manifests['empty.yml']);
  assert.equal(schedule.manifests['bad.yml'], undefined);
  assert.equal((await run('check')).exitCode, 0);

  await writeFile(path.join(fixture, 'missing.ts'), 'console.log("- id: 1");');

  assert.equal((await run('collect')).exitCode, 0);
  assert.deepEqual(
    (await readYaml('.crawl-state.yml')).map((entry: { id: string }) => entry.id),
    ['bad.yml'],
  );
  assert.equal((await run('apply')).exitCode, 0);
  assert.deepEqual(await readYaml('bad.example/index.yml'), [{ id: 1 }]);
  // A concurrent run can complete this period after collection and before replay.
  const completed = await readYaml('.crawl-schedule.yml');
  const currentPeriod = completed.manifests['bad.yml'].period;

  completed.manifests['bad.yml'].period = '2000-01-01T00:00:00.000Z';
  await writeYaml('.crawl-schedule.yml', completed);

  assert.equal((await run('collect')).exitCode, 0);

  completed.manifests['bad.yml'].period = currentPeriod;
  await writeYaml('.crawl-schedule.yml', completed);

  assert.equal((await run('apply')).exitCode, 0);
  assert.deepEqual(await readYaml('bad.example/index.yml'), [{ id: 1 }]);
  assert.deepEqual(await readYaml('.crawl-notify.yml'), []);
});

test(
  'accepts output larger than 64 MiB and isolates failing crawlers',
  { timeout: 120000 },
  async () => {
    await rm(path.join(fixture, 'crawlers'), { recursive: true });
    await mkdir(path.join(fixture, 'crawlers'));
    await writeFile(
      path.join(fixture, 'large.ts'),
      "process.stdout.write('- id: 1\\n#' + 'x'.repeat(64 * 1024 * 1024));",
    );
    await writeFile(
      path.join(fixture, 'failing.ts'),
      'console.error("failure details"); process.exit(1);',
    );
    await writeYaml('crawlers/a-large.yml', {
      source: 'https://large.example/',
      frequency: 'Daily',
      script: 'large.ts',
    });
    await writeYaml('crawlers/b-failing.yml', {
      source: 'https://failing.example/',
      frequency: 'Daily',
      script: 'failing.ts',
    });
    await writeYaml('crawlers/good.yml', {
      source: 'https://good.example/',
      frequency: 'Daily',
      script: 'missing.ts',
    });

    const result = await run('collect', { CRAWL_MANUAL: 'true' });

    assert.equal(result.exitCode, 0);
    assert.match(result.stderr, /failure details/);
    assert.ok(result.stderr.length < 100_000);
    assert.ok(result.stdout.length < 100_000);
    assert.deepEqual(
      (await readYaml('.crawl-state.yml')).map((entry: { id: string }) => entry.id),
      ['a-large.yml', 'good.yml'],
    );

    const errors = await readYaml('.crawl-errors.yml');

    assert.equal(errors.length, 1);
    assert.equal(errors[0].id, 'b-failing.yml');
    assert.match(errors[0].error, /failure details/);
    assert.equal((await run('apply')).exitCode, 0);
    assert.deepEqual(await readYaml('good.example/index.yml'), [{ id: 1 }]);
    assert.equal((await run('check')).exitCode, 0);
  },
);

test('changed manifests, collisions and protected paths cannot overwrite code', async () => {
  await rm(path.join(fixture, 'crawlers'), { recursive: true });
  await mkdir(path.join(fixture, 'crawlers'));

  const manifest = {
    source: 'https://protected.example/page',
    frequency: 'Daily',
    script: 'missing.ts',
  };

  await writeYaml('crawlers/a.yml', manifest);

  assert.equal((await run('collect', { CRAWL_MANUAL: 'true' })).exitCode, 0);

  await writeYaml('crawlers/a.yml', {
    ...manifest,
    source: 'https://protected.example/changed',
  });

  assert.notEqual((await run('apply')).exitCode, 0);

  await writeYaml('crawlers/a.yml', manifest);
  await writeYaml('crawlers/b.yml', manifest);

  assert.equal((await run('collect', { CRAWL_MANUAL: 'true' })).exitCode, 0);
  assert.deepEqual(await readYaml('.crawl-state.yml'), []);

  await rm(path.join(fixture, 'crawlers/b.yml'));

  assert.equal((await run('collect', { CRAWL_MANUAL: 'true' })).exitCode, 0);

  await mkdir(path.join(fixture, 'protected.example'));
  await writeFile(path.join(fixture, 'protected.example/config.js'), 'keep');

  assert.notEqual((await run('apply')).exitCode, 0);

  await rm(path.join(fixture, 'protected.example/config.js'));
  await symlink('../missing.ts', path.join(fixture, 'protected.example/page.yml'));

  assert.notEqual((await run('apply')).exitCode, 0);
});

test('only due browsers are installed and failures do not block other sources', async () => {
  await rm(path.join(fixture, 'crawlers'), { recursive: true });
  await mkdir(path.join(fixture, 'crawlers'));
  await writeYaml('crawlers/chrome.yml', {
    source: 'https://chrome.example/',
    frequency: 'Daily',
    script: 'missing.ts',
    browser: 'chromium',
  });
  await writeYaml('crawlers/firefox.yml', {
    source: 'https://firefox.example/',
    frequency: 'Daily',
    script: 'missing.ts',
    browser: 'firefox',
  });

  const bin = path.join(fixture, 'bin');

  await mkdir(bin);
  await writeFile(
    path.join(bin, 'pnpm'),
    '#!/bin/sh\nfor arg do browser="$arg"; done\nprintf "%s\\n" "$browser" >> browsers\n[ "$browser" != firefox ]\n',
  );
  if (process.platform === 'win32')
    await writeFile(
      path.join(bin, 'pnpm.cmd'),
      '@for %%a in (%*) do @set browser=%%~a\r\n@echo %browser%>>browsers\r\n@if "%browser%"=="firefox" exit /b 1\r\n@exit /b 0\r\n',
    );
  await chmod(path.join(bin, 'pnpm'), 0o755);

  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };

  const installed = await run('browsers', env);

  assert.equal(installed.exitCode, 0);
  assert.match(installed.stderr, /Browser installation failed for firefox/);
  assert.equal(
    (await readFile(path.join(fixture, 'browsers'), 'utf8')).replace(/\r\n/g, '\n'),
    'chromium\nfirefox\n',
  );
  assert.equal((await run('collect', env)).exitCode, 0);
  assert.deepEqual(
    (await readYaml('.crawl-state.yml')).map((entry: { id: string }) => entry.id),
    ['chrome.yml'],
  );
  assert.equal((await run('apply')).exitCode, 0);
  assert.equal((await run('check')).exitCode, 0);
});

test('webhook sends appended items and fails on HTTP errors', async () => {
  await writeYaml('.crawl-notify.yml', [{ source: 'https://example.com/', records: [{ id: 2 }] }]);

  let payload: unknown;
  let status = 200;
  const server = createServer((request, response) => {
    let body = '';

    request.on('data', chunk => {
      body += chunk;
    });
    request.on('end', () => {
      payload = JSON.parse(body);
      response.writeHead(status).end();
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();

    if (!address || typeof address === 'string') throw new Error('Missing server address');

    const env = { WEBHOOK_URL: `http://127.0.0.1:${address.port}/` };

    assert.equal((await run('notify', env)).exitCode, 0);
    assert.deepEqual(payload, {
      source: 'https://example.com/',
      records: [{ id: 2 }],
    });

    status = 500;

    assert.notEqual((await run('notify', env)).exitCode, 0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});
