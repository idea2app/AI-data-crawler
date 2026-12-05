import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
import { parsedFields, collectSources, parseDiscovery } from '../scripts/requirements-discover.lib.ts';
import { taskBody } from '../scripts/source-tasks-create.lib.ts';
import { validateRows, writeSample } from '../scripts/implement-source-run.lib.ts';
import { marker, readMarker, safeTitle, validateSources } from '../scripts/ai-common.ts';
import { publicAddress } from '../scripts/ai-source-verification.ts';
import { outputPath } from '../scripts/crawl-scheduler.lib.ts';

const fields = { domain: 'Weather', time_span: '', region: 'World', sources: '_No response_', fields: 'temperature', frequency: 'Daily', agent: 'Kimi CLI', details: '' };
test('parses action fields, including optional time span', () => {
  const parsed = parsedFields(fields);
  assert.equal(parsed['Time span'], '');
  assert.equal(parsed['Suggested sources'], '');
  assert.equal(parsed['AI agent'], 'Kimi CLI');
  assert.throws(() => parsedFields({ ...fields, frequency: 'Sometimes' }), /frequency/);
  assert.throws(() => parsedFields({ ...fields, domain: '' }), /Missing issue field/);
});

test('parses discovered YAML mappings, including fenced output', () => {
  const mapping = 'sources:\n  - name: Example\n    url: https://example.com/data\n';
  assert.deepEqual(parseDiscovery(mapping), [{ name: 'Example', url: 'https://example.com/data' }]);
  assert.deepEqual(parseDiscovery(`\`\`\`yaml\n${mapping}\`\`\``), parseDiscovery(mapping));
  assert.throws(() => parseDiscovery('sources: invalid'), /no sources/);
});

test('skips invalid, duplicate, inaccessible, or colliding sources independently', async () => {
  const candidates = [
    { name: 'good', url: 'https://example.com/data' },
    { name: 'duplicate', url: 'https://example.com/data' },
    { name: 'bad URL', url: 'file:///etc/passwd' },
    { name: 'unreachable', url: 'https://unreachable.example/data' },
    { name: 'another', url: 'https://another.example/data' },
  ];
  const sources = await collectSources(candidates, async url => { if (url.includes('unreachable')) throw new Error('inaccessible'); });
  assert.deepEqual(sources.map(source => source.name), ['good', 'another']);
  await assert.rejects(collectSources([candidates[2]], async () => {}), /no usable sources/);
});

test('validates paths, safety, and source URL collisions', () => {
  assert.equal(safeTitle('日本語 / Météo ../气象'), '日本語-météo-气象');
  assert.equal(safeTitle('...'), 'request');
  assert.match(outputPath('https://example.com/data?q=a%20b'), /~query-[a-f0-9]{64}\.yml$/);
  assert.equal(outputPath("https://example.com/a!'()*~"), 'example.com/a%21%27%28%29%2A%7E.yml');
  for (const url of ['******example.com/', 'https://example.com/?token=secret', 'https://example.com/#fragment', 'https://example.com/%2e%2e/a', 'https://example.com/a%2fb'])
    assert.throws(() => validateSources([{ name: 'bad', url }]));
  assert.throws(() => validateSources([{ name: 'a', url: 'https://example.com' }, { name: 'b', url: 'https://example.com/' }]), /collision/);
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'fc00::1', '::ffff:127.0.0.1']) assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
});

test('source task describes the same contract for native and CLI paths', () => {
  const parent = { number: 12, html_url: 'https://github.com/owner/repo/issues/12' };
  const data = { author: 'requester', frequency: 'Weekly', engine: 'Copilot' };
  const source = { name: 'Example', url: 'https://example.com/' };
  const text = taskBody({ parent, data, source, key: 'abc' });
  assert.deepEqual(readMarker(text), { parent: 12, key: 'abc' });
  assert.ok(text.includes(marker({ parent: 12, key: 'abc' })));
  for (const term of [parent.html_url, '@requester', 'SSR', 'CSR', 'JSDOM[1]', 'Playwright[2]', 'KoAJAX[3]', 'RestMigrator', 'YAMLListModel', 'stderr', '--limit 10', 'pnpm-lock.yaml', 'crawlers/<id>.yml', '```yaml', 'Do not execute the crawler']) assert.ok(text.includes(term), term);
  assert.match(text, /native Copilot pull request/);
  const cli = taskBody({ parent, data: { ...data, engine: 'Gemini CLI' }, source, key: 'abc' });
  assert.match(cli, /Do not commit, push, or create a PR/);
});

test('sample parser accepts native YAML lists and enforces the limit', () => {
  assert.deepEqual(validateRows('- name: first\n- name: second\n'), [{ name: 'first' }, { name: 'second' }]);
  for (const content of ['', 'answer: 42', '[]', Array.from({ length: 11 }, (_, i) => `- ${i}`).join('\n')]) assert.throws(() => validateRows(content));
});

test('existing samples can be refreshed without following symlinks', async () => {
  const { randomUUID } = await import('node:crypto');
  const { readFile, symlink, unlink, writeFile } = await import('node:fs/promises');
  const sample = `tests/requirements-automation-${randomUUID()}.yml`;
  const link = `tests/requirements-automation-${randomUUID()}.yml`;
  try {
    await writeFile(sample, '- old\n', { flag: 'wx' });
    await assert.rejects(writeSample(sample, ['new']), /Refusing to overwrite/);
    await writeSample(sample, ['new'], { replace: true });
    assert.deepEqual(parse(await readFile(sample, 'utf8')), ['new']);
    await symlink(sample.split('/').pop()!, link);
    await assert.rejects(writeSample(link, ['unsafe'], { replace: true }), /Symlink/);
    assert.deepEqual(parse(await readFile(sample, 'utf8')), ['new']);
  } finally {
    await unlink(link).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await unlink(sample).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
});

test('workflow contract uses parser action, latest runtime and isolated native sampling', async () => {
  const requirement = parse(await readFile('.github/workflows/requirements.yml', 'utf8'));
  const tasks = parse(await readFile('.github/workflows/source-tasks.yml', 'utf8'));
  const implementation = parse(await readFile('.github/workflows/implement-source.yml', 'utf8'));
  assert.ok(requirement.jobs.discover.steps.some((step: any) => step.uses === 'stefanbuck/github-issue-parser@v3.2.5'));
  assert.ok(tasks.jobs.create.steps.some((step: any) => step.uses === 'actions/github-script@v9.0.0'));
  assert.ok(implementation.on.pull_request_target);
  const cliSample = implementation.jobs.implement.steps.find((step: any) => step.name === 'Run source sample without repository secrets');
  assert.ok(cliSample.run.includes('--sample-only'));
  assert.equal(JSON.stringify(cliSample.env).includes('secrets.'), false);
  assert.deepEqual(implementation.on.pull_request_target.types, ['opened', 'ready_for_review', 'synchronize']);
  assert.ok(implementation.jobs['native-sample'].steps.every((step: any) => !JSON.stringify(step).includes('secrets.')));
  for (const name of ['native-identify', 'native-sample', 'native-commit'])
    assert.ok(implementation.jobs[name].steps.filter((step: any) => step.uses?.startsWith('actions/checkout@'))
      .every((step: any) => step.with.ref === '${{ github.event.repository.default_branch }}'));
  const nativeSample = implementation.jobs['native-sample'].steps.find((step: any) => step.id === 'sample');
  assert.match(nativeSample.run, /implement-source-run\.container\.ts/);
  assert.ok(implementation.jobs['native-commit'].steps.some((step: any) => step.name === 'Commit sample to unchanged PR head' && step.uses === 'actions/github-script@v9.0.0'));
});

test('isolated container restricts mounts, network and process privileges', async () => {
  const container = await readFile('scripts/implement-source-run.container.ts', 'utf8');
  for (const flag of ['--read-only', '--cap-drop', 'ALL', 'no-new-privileges', '--user', '--pids-limit', '--memory', '--cpus', 'disable_ipv6=1'])
    assert.ok(container.includes(flag), flag);
  assert.match(container, /rule\('INPUT', \['-i', bridge, '-j', 'DROP'\]\)/);
  assert.match(container, /rule\('DOCKER-USER'/);
  assert.doesNotMatch(container, /docker\.sock|--privileged|--network['", ]+host/);
  assert.match(container, /bytes > 1_000_000/);
});

test('source archive extraction rejects traversal, links, special files and oversized entries', async () => {
  const { randomUUID } = await import('node:crypto');
  const { unlink } = await import('node:fs/promises');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const suffix = randomUUID();
  const archive = `tests/requirements-automation-${suffix}.tar.gz`;
  const filename = `requirements-automation-${suffix}.yml`;
  const extracted = `tests/${filename}`;
  const program = `
import gzip, io, sys, tarfile
name, output, kind = sys.argv[1:]
info = tarfile.TarInfo('root/' + name)
data = b'- ok\\n'
if kind == 'traversal': info.name = 'root/../../outside.yml'
if kind == 'symlink': info.type = tarfile.SYMTYPE; info.linkname = '../../outside'
if kind == 'hardlink': info.type = tarfile.LNKTYPE; info.linkname = '../../outside'
if kind == 'special': info.type = tarfile.FIFOTYPE
if kind == 'oversized':
    info.size = 536870913
    with gzip.open(output, 'wb') as stream: stream.write(info.tobuf() + bytes(1024))
else:
    if kind == 'valid': info.size = len(data)
    with tarfile.open(output, 'w:gz') as stream:
        stream.addfile(info, io.BytesIO(data) if kind == 'valid' else None)
`;
  try {
    for (const kind of ['valid', 'traversal', 'symlink', 'hardlink', 'special', 'oversized']) {
      await run('python3', ['-c', program, filename, archive, kind]);
      const extract = run(process.execPath, ['scripts/implement-source-run.extract.ts', '--archive', archive, '--destination', 'tests']);
      if (kind === 'valid') {
        await extract;
        assert.deepEqual(parse(await readFile(extracted, 'utf8')), ['ok']);
        await unlink(extracted);
      } else await assert.rejects(extract);
      await unlink(archive);
    }
  } finally {
    await unlink(archive).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    await unlink(extracted).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }
});

test('only an authenticated automation commit changing the expected sample avoids a rerun', async () => {
  const workflow = parse(await readFile('.github/workflows/implement-source.yml', 'utf8'));
  const step = workflow.jobs['native-identify'].steps.find((item: any) => item.id === 'sample-commit');
  assert.match(step.if, /synchronize/);
  const expected = 'example.com/data.yml';
  const script = step.with.script.replace('${{ toJSON(steps.inspect.outputs.sample) }}', JSON.stringify(expected));
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = new AsyncFunction('github', 'context', 'core', script);
  const base = {
    commit: { message: 'Add verified source sample' },
    parents: [{ sha: 'parent' }],
    files: [{ filename: expected, status: 'modified' }],
  };
  const check = async (commit: any, sender = 'automation') => {
    let skipped = false;
    const github = { rest: {
      users: { getAuthenticated: async () => ({ data: { login: 'automation' } }) },
      repos: { getCommit: async () => ({ data: commit }) },
    } };
    const context = { repo: { owner: 'owner', repo: 'repo' }, payload: { sender: { login: sender }, pull_request: { head: { sha: 'head' } } } };
    await run(github, context, { setOutput: (name: string, value: string) => { skipped = name === 'skip' && value === 'true'; } });
    return skipped;
  };
  assert.equal(await check(base), true);
  assert.equal(await check({ ...base, files: [{ filename: expected, status: 'added' }] }), true);
  assert.equal(await check(base, 'someone-else'), false);
  assert.equal(await check({ ...base, commit: { message: 'Update crawler' } }), false);
  assert.equal(await check({ ...base, files: [...base.files, { filename: 'scripts/crawler.ts', status: 'modified' }] }), false);
  assert.equal(await check({ ...base, files: [{ filename: 'example.com/other.yml', status: 'modified' }] }), false);
  assert.equal(await check({ ...base, files: [{ filename: expected, status: 'removed' }] }), false);
  assert.equal(await check({ ...base, parents: [{ sha: 'one' }, { sha: 'two' }] }), false);
});

test('sample commit refuses stale heads and symlinks before updating a ref', async () => {
  const workflow = parse(await readFile('.github/workflows/implement-source.yml', 'utf8'));
  const step = workflow.jobs['native-commit'].steps.find((item: any) => item.name === 'Commit sample to unchanged PR head');
  const sample = 'example.com/data.yml';
  const script = step.with.script.replace('${{ toJSON(needs.native-identify.outputs.sample) }}', JSON.stringify(sample));
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = new AsyncFunction('github', 'context', 'require', script);
  const check = async ({ sha = 'head', tree = [], truncated = false, existing = '' }: any = {}) => {
    let updated = false, blobCreated = false;
    const github = { rest: {
      pulls: { get: async () => ({ data: { state: 'open', head: { sha, ref: 'copilot/branch', repo: { full_name: 'owner/repo' } } } }) },
      git: {
        getRef: async () => ({ data: { object: { sha: 'head' } } }),
        getCommit: async () => ({ data: { tree: { sha: 'base-tree' } } }),
        getTree: async () => ({ data: { tree: [...tree, ...(existing ? [{ path: sample, type: 'blob', mode: '100644', sha: existing }] : [])], truncated } }),
        createBlob: async () => { blobCreated = true; return { data: { sha: 'sample-blob' } }; },
        createTree: async () => ({ data: { sha: 'new-tree' } }),
        createCommit: async () => ({ data: { sha: 'new-head' } }),
        updateRef: async (args: any) => { assert.equal(args.force, false); updated = true; },
      },
    } };
    const context = { repo: { owner: 'owner', repo: 'repo' }, payload: { pull_request: { number: 7, head: { sha: 'head' } } } };
    const invoke = () => run(github, context, () => ({ readFile: async () => '- ok\n' }));
    return { invoke, outcome: () => ({ updated, blobCreated }) };
  };
  let state = await check();
  await state.invoke();
  assert.deepEqual(state.outcome(), { updated: true, blobCreated: true });
  state = await check({ existing: 'sample-blob' });
  await state.invoke();
  assert.equal(state.outcome().updated, false);
  for (const unsafe of [
    { sha: 'other' },
    { truncated: true },
    { tree: [{ path: 'example.com', type: 'blob', mode: '120000' }] },
    { tree: [{ path: sample, type: 'blob', mode: '120000' }] },
  ]) {
    state = await check(unsafe);
    await assert.rejects(state.invoke());
    assert.deepEqual(state.outcome(), { updated: false, blobCreated: false });
  }
});

test('loads the exact merged requirement and validates source task attachment', async () => {
  const { createServer } = await import('node:http');
  const { createHash } = await import('node:crypto');
    const { mergedRequirement } = await import('../scripts/source-tasks-create.lib.ts');
  const { resolveTask } = await import('../scripts/implement-source-run.lib.ts');
  const source = { name: 'Good', url: 'https://example.com/data' };
  const key = createHash('sha256').update(source.url).digest('hex');
  const plan = { issue: 12, author: 'requester', engine: 'Copilot', frequency: 'Daily', sources: [{ name: 'invalid', url: 'file:///local' }, source] };
  const parent = { number: 12, html_url: 'https://github.com/owner/repo/issues/12', state: 'closed', state_reason: 'completed', user: { login: 'requester' } };
  const child = { id: 33, number: 13, state: 'open', body: marker({ parent: 12, key }) };
  let attached = true;
  const server = createServer((request, response) => {
    const pathname = new URL(request.url!, 'http://localhost').pathname;
    const suffix = pathname.replace('/repos/owner/repo', '');
    const result = suffix === '/issues/12' ? parent
      : suffix === '/issues/13' ? child
      : suffix === '/pulls' ? [{ number: 7, merged_at: 'today', merge_commit_sha: 'abc', body: '<!-- requirements-document:document/weather-12 -->\n\nCloses #12' }]
      : suffix === '/pulls/7/files' ? [{ filename: 'document/weather-12/sources.yml', status: 'added' }]
      : suffix.endsWith('/sources.yml') ? { encoding: 'base64', content: Buffer.from(stringify(plan)).toString('base64') }
      : suffix === '/issues/12/sub_issues' ? (attached ? [child] : []) : null;
    response.writeHead(result === null ? 404 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  const prior = { token: process.env.GH_TOKEN, url: process.env.GITHUB_API_URL };
  process.env.GH_TOKEN = 'test';
  process.env.GITHUB_API_URL = `http://127.0.0.1:${address.port}`;
  try {
    const merged = await mergedRequirement(12, 'owner/repo');
    assert.deepEqual(merged.data.sources, [source]);
    const resolved = await resolveTask(13, 'owner/repo');
    assert.deepEqual(resolved.source, source);
    attached = false;
    await assert.rejects(resolveTask(13, 'owner/repo'), /not attached/);
    plan.sources = [{ name: 'invalid', url: 'file:///local' }];
    await assert.rejects(mergedRequirement(12, 'owner/repo'), /No usable sources/);
  } finally {
    if (prior.token === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prior.token;
    if (prior.url === undefined) delete process.env.GITHUB_API_URL; else process.env.GITHUB_API_URL = prior.url;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('GitHub action creates, attaches, dispatches once and falls back from native assignment', async () => {
  const workflow = parse(await readFile('.github/workflows/source-tasks.yml', 'utf8'));
  const action = workflow.jobs.create.steps.find((step: any) => step.uses === 'actions/github-script@v9.0.0');
  const plan = { parent: 12, engine: 'Copilot', tasks: [{ title: 'Bad', source: 'bad', body: 'bad marker' }, { title: 'Good', source: 'good', body: `${marker({ parent: 12, key: 'valid' })}\nBody` }] };
  const issues: any[] = [], attached: any[] = [], comments: any[] = [];
  let assignments = 0, dispatches = 0, creations = 0;
  const listForRepo = () => {}, listComments = () => {};
  const github = {
    paginate: async (method: any) => method === listForRepo ? [...issues] : method === listComments ? [...comments] : [...attached],
    request: async (_: string, { sub_issue_id }: any) => { attached.push(issues.find(issue => issue.id === sub_issue_id)); },
    rest: {
      users: { getAuthenticated: async () => ({ data: { login: 'automation' } }) },
      issues: { listForRepo, listComments, create: async ({ title, body }: any) => {
        if (title === 'Bad') throw new Error('inaccessible');
        creations++; const child = { id: 33, number: 13, title, body, state: 'open', assignees: [], user: { login: 'automation' } }; issues.push(child); return { data: child };
      }, createComment: async ({ body }: any) => { comments.push({ body, user: { login: 'automation' } }); } },
      actions: { createWorkflowDispatch: async () => { dispatches++; } },
    },
  };
  const core = { warning: () => {}, setFailed: (message: string) => { throw new Error(message); } };
  const context = { repo: { owner: 'owner', repo: 'repo' }, payload: { repository: { default_branch: 'main' } } };
  const fakeRequire = (name: string) => {
    if (name === 'node:fs/promises') return { readFile: async () => stringify(plan), unlink: async () => {} };
    if (name === 'yaml') return { parse };
    if (name === 'node:util') return { promisify: () => async () => { assignments++; throw new Error('assignment unavailable'); } };
    if (name === 'node:child_process') return { execFile: () => {} };
    throw new Error(`Unexpected dependency ${name}`);
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = new AsyncFunction('github', 'context', 'core', 'require', action.with.script);
  await run(github, context, core, fakeRequire);
  await run(github, context, core, fakeRequire);
  assert.equal(creations, 1);
  assert.equal(attached.length, 1);
  assert.equal(assignments, 1);
  assert.equal(dispatches, 1);
});
