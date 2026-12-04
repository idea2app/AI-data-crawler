import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFields, safeTitle, validateSources, marker, readMarker } from '../scripts/ai-common.mjs';
import { publicAddress } from '../scripts/ai-source-verification.mjs';
import { main as createTasks, taskBody } from '../scripts/source-tasks-create.mjs';
import { outputPath } from '../scripts/crawl-scheduler.mjs';

test('implementation uses scheduler validation for script paths', () => {
  const implementation = new URL('../scripts/implement-source-run.mjs', import.meta.url).href;
  const code = `import { validateCrawler } from ${JSON.stringify(implementation)}; await validateCrawler('https://example.com/data', 'Daily');`;
  const invoke = fixture => spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fileURLToPath(new URL(`fixtures/${fixture}/`, import.meta.url)), encoding: 'utf8',
  });
  const invalid = invoke('implementation-invalid');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsafe script path/);
  const valid = invoke('implementation-valid');
  assert.notEqual(valid.status, 0);
  assert.match(valid.stderr, /package-lock\.json/);
  assert.doesNotMatch(valid.stderr, /Unsafe script path/);
});

const body = `### Content domain

Weather

### Time span

2020-present

### Geographic scope

World

### Suggested sources

https://example.com/

### Data fields

Date, temperature

### Update frequency

Daily

### AI agent

Kimi CLI

### Additional details

_No response_`;

test('parses issue forms and validates required choices', () => {
  const fields = parseFields(body);
  assert.equal(fields['Suggested sources'], 'https://example.com/');
  assert.equal(fields['Additional details'], '');
  assert.equal(fields['AI agent'], 'Kimi CLI');
  assert.throws(() => parseFields(body.replace('Daily', 'Sometimes')), /frequency/);
  assert.throws(() => parseFields('hello'), /Missing issue field/);
});

test('safe titles preserve non-ASCII and cannot escape directory', () => {
  assert.equal(safeTitle('日本語 / Météo ../气象'), '日本語-météo-气象');
  assert.equal(safeTitle('...'), 'request');
});

test('sources follow scheduler paths, preserve raw queries, reject credentials and collisions', () => {
  const source = 'https://example.com/data?q=a%20b';
  assert.equal(validateSources([{ name: 'data', url: source }])[0].url, source);
  assert.match(outputPath(source), /~query-[a-f0-9]{64}\.yml$/);
  const withCredentials = new URL('https://example.com/');
  withCredentials.username = 'user';
  withCredentials.password = 'pass';
  for (const url of [withCredentials.href, 'https://example.com/?token=secret', 'https://example.com/#fragment', 'https://example.com/%2e%2e/a', 'https://example.com/a%2fb']) {
    assert.throws(() => validateSources([{ name: 'bad', url }]));
  }
  assert.throws(() => validateSources([{ name: 'a', url: 'https://example.com' }, { name: 'b', url: 'https://example.com/' }]), /collision/);
});

test('creates and attaches a sub-issue, recovers ambiguous attachment, and avoids redispatch', async () => {
  const savedFetch = globalThis.fetch;
  const keys = ['GH_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_API_URL', 'ISSUE_NUMBER'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { GH_TOKEN: 'test-token', GITHUB_REPOSITORY: 'owner/repo', GITHUB_API_URL: 'https://mock.invalid', ISSUE_NUMBER: '12' });
  const parent = { number: 12, state: 'closed', state_reason: 'completed', user: { login: 'requester' } };
  const data = { issue: 12, title: '天气', author: 'requester', engine: 'Gemini CLI', frequency: 'Daily', sources: [{ name: 'Example', url: 'https://example.com/' }] };
  const children = [], attached = [], comments = [];
  let dispatches = 0, attachments = 0, creations = 0, assignment;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    const pathname = url.pathname.replace('/repos/owner/repo', '');
    const method = options.method;
    const payload = options.body && JSON.parse(options.body);
    let response;
    let status = 200;
    if (pathname === '/issues/12') response = parent;
    else if (pathname === '/pulls') response = [{ number: 7, merged_at: 'today', merge_commit_sha: 'abc', body: '<!-- requirements-document:document/天气-12 -->\n\nCloses #12' }];
    else if (pathname === '/pulls/7/files') response = [{ filename: 'document/天气-12/sources.yml', status: 'added' }];
    else if (pathname.endsWith('/sources.yml')) response = { encoding: 'base64', content: Buffer.from(JSON.stringify(data)).toString('base64') };
    else if (pathname === '/issues' && method === 'GET') response = children;
    else if (pathname === '/issues' && method === 'POST') { creations++; response = { id: 123, number: 13, state: 'open', body: payload.body }; children.push(response); }
    else if (pathname === '/issues/12/sub_issues' && method === 'GET') response = attached;
    else if (pathname === '/issues/12/sub_issues' && method === 'POST') { attachments++; attached.push(children[0]); status = 500; response = { message: 'ambiguous result' }; }
    else if (pathname === '/issues/13/comments' && method === 'GET') response = comments;
    else if (pathname === '/issues/13/comments' && method === 'POST') { comments.push(payload); response = payload; }
    else if (pathname === '/issues/13/assignees' && method === 'POST') { assignment = payload; children[0].assignees = [{ login: 'copilot-swe-agent[bot]' }]; response = children[0]; }
    else if (pathname === '/issues/13' && method === 'GET') response = children[0];
    else if (pathname === '/actions/workflows/implement-source.yml/dispatches') { dispatches++; status = 204; response = null; }
    else if (pathname === '') response = { default_branch: 'main' };
    else throw new Error(`Unexpected request: ${method} ${pathname}`);
    return new Response(response === null ? null : JSON.stringify(response), { status });
  };
  try {
    await createTasks();
    await createTasks();
    assert.equal(creations, 1);
    assert.equal(attachments, 1);
    assert.equal(dispatches, 1);
    data.engine = 'Copilot';
    await createTasks();
    assert.deepEqual(assignment, { assignees: ['copilot-swe-agent[bot]'] });
    parent.state_reason = 'not_planned';
    await assert.rejects(createTasks(), /closed as completed/);
  } finally {
    globalThis.fetch = savedFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('rejects private and special IPs before URL access', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '::1', 'fc00::1', '::ffff:127.0.0.1']) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
});

test('source issue specifies scheduler, sample, requester, and selected agent contract', () => {
  const data = { author: 'requester', frequency: 'Weekly', engine: 'Copilot' };
  const text = taskBody({ number: 12 }, data, { name: 'Example', url: 'https://example.com/' }, 'abc');
  assert.deepEqual(readMarker(text), { parent: 12, key: 'abc' });
  assert.equal(marker({ parent: 12, key: 'abc' }).includes('-->'), true);
  for (const term of ['Web-full-stack', '@requester', 'SSR', 'CSR', 'JSDOM', 'Playwright', 'KoAJAX', 'RestMigrator', 'YAMLListModel', 'stderr', 'CRAWL_LIMIT', 'package-lock.json', '10 real sample', '"browser":"chromium"']) assert.ok(text.includes(term), term);
  assert.doesNotMatch(text, /Use the Web-full-stack agent\/profile/);
  assert.match(text, /commit exactly 10 real sample rows/);
  const cliText = taskBody({ number: 12 }, { ...data, engine: 'Gemini CLI' }, { name: 'Example', url: 'https://example.com/' }, 'abc');
  assert.match(cliText, /Do not write or commit the sample file/);
  assert.match(cliText, /automation will run the crawler and save those rows/);
  assert.doesNotMatch(cliText, /commit exactly 10 real sample rows/);
});
