import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { due, outputPath, periodStart } from '../scripts/crawl-scheduler.mjs';

const root = process.cwd();
const scheduler = path.join(root, 'scripts/crawl-scheduler.mjs');
const fixture = path.join(root, 'tests', `crawl-fixture-${process.pid}`);
mkdirSync(fixture);
const init = spawnSync('git', ['init', '--quiet', fixture], { encoding: 'utf8' });
if (init.status !== 0) throw new Error(`Could not initialize isolated test repository: ${init.stderr}`);
after(() => rmSync(fixture, { recursive: true, force: true }));

function run(command, env = {}) {
  return spawnSync(process.execPath, [scheduler, command], {
    cwd: fixture, encoding: 'utf8', env: { ...process.env, ...env },
  });
}

test('UTC schedules and manual runs', () => {
  const monday = new Date('2026-06-01T00:00:00Z');
  for (const frequency of ['Hourly', 'Daily', 'Weekly', 'Monthly']) assert.equal(due(frequency, monday), true);
  const tuesday = new Date('2026-06-02T03:00:00Z');
  for (const frequency of ['Hourly', 'Daily', 'Weekly', 'Monthly']) {
    const current = periodStart(frequency, tuesday);
    assert.equal(due(frequency, tuesday), true);
    assert.equal(due(frequency, tuesday, false, current), false);
    assert.equal(due(frequency, tuesday, false, '2026-05-01T00:00:00.000Z'), true);
    assert.equal(due(frequency, tuesday, true), true);
  }
  assert.equal(periodStart('Weekly', tuesday), '2026-06-01T00:00:00.000Z');
  assert.equal(periodStart('Weekly', new Date('2026-05-31T23:59:00Z')), '2026-05-25T00:00:00.000Z');
  assert.equal(periodStart('Monthly', tuesday), '2026-06-01T00:00:00.000Z');
  assert.equal(periodStart('Daily', tuesday), '2026-06-02T00:00:00.000Z');
  assert.equal(periodStart('Hourly', tuesday), '2026-06-02T03:00:00.000Z');
  assert.throws(() => due('Never', monday));
});

test('URL mapping handles query, paths and rejects unsafe inputs', () => {
  assert.equal(outputPath('https://Example.com/'), 'example.com/index.yml');
  assert.equal(outputPath('https://example.com/a/page.html'), 'example.com/a/page.html.yml');
  assert.equal(outputPath('https://example.com/a/'), 'example.com/a/index.yml');
  assert.notEqual(outputPath('https://example.com/a?q=1'), outputPath('https://example.com/a?q=2'));
  assert.notEqual(outputPath('https://example.com/a?q=1'), outputPath('https://example.com/a'));
  for (const url of [
    'https://.github/workflows/crawl', 'https://scripts/crawl-scheduler.mjs',
    'https://example.com/%2e%2e/.github/config', 'https://example.com/a%2fb',
    'https://example.com/.git/config', '******example.com/',
    'https://example.com/a#fragment', 'file:///etc/passwd',
  ]) assert.throws(() => outputPath(url), url);
});

test('collect, replay on updated data, and reject collisions and invalid arrays', () => {
  mkdirSync(path.join(fixture, 'crawlers'));
  writeFileSync(path.join(fixture, 'crawler.mjs'), `
    if (process.env.WEBHOOK_URL || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) process.exit(1);
    console.log(JSON.stringify([{id: 2}]));
  `);
  const manifest = { source: 'https://example.com/path?q=1', frequency: 'Monthly', script: 'crawler.mjs' };
  writeFileSync(path.join(fixture, 'crawlers/one.json'), JSON.stringify(manifest));
  assert.equal(run('collect', { CRAWL_MANUAL: 'true', WEBHOOK_URL: 'secret', GH_TOKEN: 'secret' }).status, 0);
  const output = outputPath(manifest.source);
  mkdirSync(path.dirname(path.join(fixture, output)), { recursive: true });
  writeFileSync(path.join(fixture, output), '[{"id":1}]\n');
  assert.equal(run('apply').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, output))), [{ id: 1 }, { id: 2 }]);
  // Simulate another writer winning the push, then reapply the same collected records.
  writeFileSync(path.join(fixture, output), '[{"id":1},{"id":3}]\n');
  assert.equal(run('apply').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, output))), [{ id: 1 }, { id: 3 }, { id: 2 }]);
  writeFileSync(path.join(fixture, output), '- id: 1\n');
  assert.notEqual(run('apply').status, 0);
  assert.equal(readFileSync(path.join(fixture, output), 'utf8'), '- id: 1\n');
  writeFileSync(path.join(fixture, 'crawlers/two.json'), JSON.stringify(manifest));
  assert.notEqual(run('collect', { CRAWL_MANUAL: 'true' }).status, 0);
});

test('manual runs fail when no manifests are present', () => {
  rmSync(path.join(fixture, 'crawlers'), { recursive: true, force: true });
  assert.notEqual(run('collect', { CRAWL_MANUAL: 'true' }).status, 0);
});

test('protects existing code and symlinks in output directories', () => {
  mkdirSync(path.join(fixture, 'crawlers'));
  writeFileSync(path.join(fixture, 'crawlers/other.json'), JSON.stringify({ source: 'https://other.example/new', frequency: 'Daily', script: 'crawler.mjs' }));
  assert.equal(run('collect', { CRAWL_MANUAL: 'true' }).status, 0);
  mkdirSync(path.join(fixture, 'other.example'));
  writeFileSync(path.join(fixture, 'other.example/config.js'), 'keep');
  assert.notEqual(run('apply').status, 0);
  assert.equal(readFileSync(path.join(fixture, 'other.example/config.js'), 'utf8'), 'keep');
  rmSync(path.join(fixture, 'other.example/config.js'));
  symlinkSync('../crawler.mjs', path.join(fixture, 'other.example/new.yml'));
  assert.notEqual(run('apply').status, 0);
});

test('webhook sends only new records and fails on HTTP errors', async () => {
  const entry = { source: 'https://example.com/a?q=1', output: outputPath('https://example.com/a?q=1'), records: [{ id: 2 }] };
  writeFileSync(path.join(fixture, '.crawl-notify.json'), JSON.stringify([entry]));
  let payload;
  let status = 200;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      payload = JSON.parse(body);
      response.writeHead(status).end();
    });

  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const invoke = () => new Promise(resolve => {
    const child = spawn(process.execPath, [scheduler, 'notify'], {
      cwd: fixture, env: { ...process.env, WEBHOOK_URL: `http://127.0.0.1:${server.address().port}/` }, stdio: 'ignore',
    });
    child.on('exit', resolve);
  });
  try {
    assert.equal(await invoke(), 0);
    assert.deepEqual(payload, { source: entry.source, records: entry.records });
    status = 500;
    assert.notEqual(await invoke(), 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('catch-up is persisted on apply and concurrent completion prevents duplicate append', () => {
  rmSync(path.join(fixture, 'crawlers'), { recursive: true, force: true });
  mkdirSync(path.join(fixture, 'crawlers'));
  writeFileSync(path.join(fixture, 'crawlers/catchup.json'), JSON.stringify({ source: 'https://catchup.example/page', frequency: 'Monthly', script: 'crawler.mjs' }));
  assert.equal(run('collect').status, 0);
  const entries = JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json')));
  assert.equal(entries.length, 1);
  assert.equal(run('apply').status, 0);
  const output = path.join(fixture, entries[0].output);
  assert.deepEqual(JSON.parse(readFileSync(output)), [{ id: 2 }]);
  assert.equal(run('collect').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))), []);
  const statePath = path.join(fixture, '.crawl-schedule.json');
  const schedule = JSON.parse(readFileSync(statePath));
  schedule.manifests['catchup.json'].period = '2000-01-01T00:00:00.000Z';
  writeFileSync(statePath, JSON.stringify(schedule));
  assert.equal(run('collect').status, 0);
  assert.equal(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))).length, 1);
  // Another run has completed this same period while our push was rejected.
  schedule.manifests['catchup.json'].period = entries[0].period;
  writeFileSync(statePath, JSON.stringify(schedule));
  assert.equal(run('apply').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(output)), [{ id: 2 }]);
  assert.equal(readFileSync(path.join(fixture, '.crawl-output-files'), 'utf8'), '');
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-notify.json'))), []);
});

test('empty crawler output still records a successful period', () => {
  writeFileSync(path.join(fixture, 'crawler.mjs'), 'console.log("[]");');
  const file = path.join(fixture, 'crawlers/catchup.json');
  const manifest = JSON.parse(readFileSync(file));
  manifest.frequency = 'Weekly';
  writeFileSync(file, JSON.stringify(manifest));
  assert.equal(run('collect').status, 0);
  assert.equal(run('apply').status, 0);
  assert.equal(readFileSync(path.join(fixture, '.crawl-output-files'), 'utf8'), '.crawl-schedule.json\n');
  assert.equal(run('collect').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))), []);
});

test('failures and changed manifests do not advance the schedule', () => {
  const file = path.join(fixture, 'crawlers/catchup.json');
  const schedule = readFileSync(path.join(fixture, '.crawl-schedule.json'), 'utf8');
  const manifest = JSON.parse(readFileSync(file));
  manifest.frequency = 'Daily';
  writeFileSync(file, JSON.stringify(manifest));
  writeFileSync(path.join(fixture, 'crawler.mjs'), 'process.exit(1);');
  assert.equal(run('collect').status, 0);
  assert.notEqual(run('check').status, 0);
  assert.equal(readFileSync(path.join(fixture, '.crawl-schedule.json'), 'utf8'), schedule);
  writeFileSync(path.join(fixture, 'crawler.mjs'), 'console.log("[1]");');
  assert.equal(run('collect').status, 0);
  manifest.source = 'https://catchup.example/changed';
  writeFileSync(file, JSON.stringify(manifest));
  assert.notEqual(run('apply').status, 0);
  assert.equal(readFileSync(path.join(fixture, '.crawl-schedule.json'), 'utf8'), schedule);
});

test('one failed source does not block successful sources and remains due', () => {
  rmSync(path.join(fixture, 'crawlers'), { recursive: true, force: true });
  mkdirSync(path.join(fixture, 'crawlers'));
  writeFileSync(path.join(fixture, 'good.mjs'), 'console.log("[{\\"ok\\":true}]");');
  const good = { source: 'https://good.example/page', frequency: 'Daily', script: 'good.mjs' };
  const bad = { source: 'https://bad.example/page', frequency: 'Daily', script: 'missing.mjs' };
  writeFileSync(path.join(fixture, 'crawlers/good.json'), JSON.stringify(good));
  writeFileSync(path.join(fixture, 'crawlers/bad.json'), JSON.stringify(bad));
  const strict = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { loadManifests } from ${JSON.stringify(pathToFileURL(scheduler).href)}; loadManifests();`,
  ], { cwd: fixture, encoding: 'utf8' });
  assert.notEqual(strict().status, 0);
  writeFileSync(path.join(fixture, 'crawlers/bad.json'), JSON.stringify({ ...bad, script: '../outside.mjs' }));
  assert.notEqual(strict().status, 0);
  writeFileSync(path.join(fixture, 'crawlers/bad.json'), JSON.stringify(bad));
  assert.equal(run('collect').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))).map(entry => entry.id), ['good.json']);
  assert.equal(run('apply').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, outputPath(good.source)))), [{ ok: true }]);
  const schedule = JSON.parse(readFileSync(path.join(fixture, '.crawl-schedule.json')));
  assert.ok(schedule.manifests['good.json']);
  assert.equal(schedule.manifests['bad.json'], undefined);
  assert.notEqual(run('check').status, 0);
  writeFileSync(path.join(fixture, 'missing.mjs'), 'console.log("[2]");');
  assert.equal(strict().status, 0);
  assert.equal(run('collect').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))).map(entry => entry.id), ['bad.json']);
  assert.equal(run('apply').status, 0);
  assert.equal(run('check').status, 0);
});

test('browser installation selects only due manifests and isolates installation failures', () => {
  rmSync(path.join(fixture, 'crawlers'), { recursive: true, force: true });
  mkdirSync(path.join(fixture, 'crawlers'));
  const chrome = { source: 'https://chrome.example/page', frequency: 'Daily', script: 'good.mjs', browser: 'chromium' };
  const firefox = { source: 'https://firefox.example/page', frequency: 'Daily', script: 'good.mjs', browser: 'firefox' };
  writeFileSync(path.join(fixture, 'crawlers/chrome.json'), JSON.stringify(chrome));
  writeFileSync(path.join(fixture, 'crawlers/firefox.json'), JSON.stringify(firefox));
  assert.equal(run('collect', { CRAWL_MANUAL: 'true' }).status, 0);
  assert.equal(run('apply').status, 0);
  const statePath = path.join(fixture, '.crawl-schedule.json');
  const schedule = JSON.parse(readFileSync(statePath));
  schedule.manifests['firefox.json'].period = '2000-01-01T00:00:00.000Z';
  writeFileSync(statePath, JSON.stringify(schedule));
  const bin = path.join(fixture, 'bin');
  mkdirSync(bin);
  const npm = path.join(bin, 'npm');
  writeFileSync(npm, '#!/usr/bin/env node\nrequire("fs").appendFileSync("browser-invocations", process.argv.at(-1) + "\\n"); if (process.argv.at(-1) === "firefox") process.exit(1);\n');
  chmodSync(npm, 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  assert.equal(run('browsers', env).status, 0);
  assert.equal(readFileSync(path.join(fixture, 'browser-invocations'), 'utf8'), 'firefox\n');
  assert.equal(run('collect', env).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))), []);
  assert.notEqual(run('check').status, 0);
  rmSync(path.join(fixture, 'browser-invocations'));
  assert.equal(run('browsers', { ...env, CRAWL_MANUAL: 'true' }).status, 0);
  assert.equal(readFileSync(path.join(fixture, 'browser-invocations'), 'utf8'), 'chromium\nfirefox\n');
  assert.equal(run('collect', { ...env, CRAWL_MANUAL: 'true' }).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(fixture, '.crawl-state.json'))).map(entry => entry.id), ['chrome.json']);
  assert.equal(run('apply').status, 0);
  assert.notEqual(run('check').status, 0);
});
