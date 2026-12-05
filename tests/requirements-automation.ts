import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse, stringify } from 'yaml';
import {
  parsedFields,
  collectSources,
  parseDiscovery,
} from '../scripts/requirements-discover.lib.ts';
import { taskBody } from '../scripts/source-tasks-create.lib.ts';
import { validateRows, writeSample } from '../scripts/implement-source-run.lib.ts';
import {
  githubClient,
  marker,
  readMarker,
  safeTitle,
  validateSources,
} from '../scripts/ai-common.ts';
import { publicAddress } from '../scripts/ai-source-verification.ts';
import { outputPath } from '../scripts/crawl-scheduler.lib.ts';

const fields = {
  domain: 'Weather',
  time_span: '',
  region: 'World',
  sources: '_No response_',
  fields: 'temperature',
  frequency: 'Daily',
  agent: 'Kimi CLI',
  details: '',
};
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
  const sources = await collectSources(candidates, async url => {
    if (url.includes('unreachable')) throw new Error('inaccessible');
  });

  assert.deepEqual(
    sources.map(source => source.name),
    ['good', 'another'],
  );

  await assert.rejects(
    collectSources([candidates[2]], async () => {}),
    /no usable sources/,
  );
});

test('validates paths, safety, and source URL collisions', () => {
  assert.equal(safeTitle('日本語 / Météo ../气象'), '日本語-météo-气象');
  assert.equal(safeTitle('...'), 'request');
  assert.match(outputPath('https://example.com/data?q=a%20b'), /~query-[a-f0-9]{64}\.yml$/);
  assert.equal(outputPath("https://example.com/a!'()*~"), 'example.com/a%21%27%28%29%2A%7E.yml');

  for (const url of [
    '******example.com/',
    'https://example.com/?token=secret',
    'https://example.com/#fragment',
    'https://example.com/%2e%2e/a',
    'https://example.com/a%2fb',
  ])
    assert.throws(() => validateSources([{ name: 'bad', url }]));

  assert.deepEqual(
    validateSources([
      { name: 'a', url: 'https://example.com' },
      { name: 'b', url: 'https://example.com/' },
      { name: 'invalid', url: 'file:///etc/passwd' },
      { name: 'c', url: 'https://other.example/' },
    ]),
    [
      { name: 'a', url: 'https://example.com' },
      { name: 'c', url: 'https://other.example/' },
    ],
  );
  assert.throws(
    () => validateSources([{ name: 'bad', url: 'file:///etc/passwd' }]),
    /No usable sources/,
  );

  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '::1',
    'fc00::1',
    '::ffff:127.0.0.1',
  ])
    assert.equal(publicAddress(ip), false, ip);

  assert.equal(publicAddress('8.8.8.8'), true);
});

test('source task describes the same contract for native and CLI paths', () => {
  const parent = {
    number: 12,
    html_url: 'https://github.com/owner/repo/issues/12',
  };
  const data = { author: 'requester', frequency: 'Weekly', engine: 'Copilot' };
  const source = { name: 'Example', url: 'https://example.com/' };
  const text = taskBody({ parent, data, source, key: 'abc' });

  assert.deepEqual(readMarker(text), { parent: 12, key: 'abc' });
  assert.ok(text.includes(marker({ parent: 12, key: 'abc' })));

  for (const term of [
    parent.html_url,
    '@requester',
    'SSR',
    'CSR',
    'JSDOM[1]',
    'Playwright[2]',
    'KoAJAX[3]',
    'RestMigrator',
    'YAMLListModel',
    'stderr',
    '--limit 10',
    'pnpm-lock.yaml',
    'crawlers/<id>.yml',
    '```yaml',
    'Do not execute the crawler',
  ])
    assert.ok(text.includes(term), term);

  assert.match(text, /native Copilot pull request/);

  const cli = taskBody({
    parent,
    data: { ...data, engine: 'Gemini CLI' },
    source,
    key: 'abc',
  });

  assert.match(cli, /Do not commit, push, or create a PR/);
});

test('sample parser accepts native YAML lists and enforces the limit', () => {
  assert.deepEqual(validateRows('- name: first\n- name: second\n'), [
    { name: 'first' },
    { name: 'second' },
  ]);

  for (const content of [
    '',
    'answer: 42',
    '[]',
    Array.from({ length: 11 }, (_, i) => `- ${i}`).join('\n'),
  ])
    assert.throws(() => validateRows(content));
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

  assert.ok(
    requirement.jobs.discover.steps.some(
      (step: any) => step.uses === 'stefanbuck/github-issue-parser@v3.2.5',
    ),
  );
  assert.ok(
    tasks.jobs.create.steps.some((step: any) => step.uses === 'actions/github-script@v9.0.0'),
  );

  const install = requirement.jobs.discover.steps.find(
    (step: any) => step.name === 'Install selected CLI',
  );

  assert.equal(install.env.AI_ENGINE, '${{ steps.parse.outputs.issueparser_agent }}');
  assert.match(install.run, /"\$AI_ENGINE"/);
  assert.doesNotMatch(install.run, /node -e|issue-parser-result/);
  const discover = requirement.jobs.discover.steps.find(
    (step: any) => step.name === 'Discover sources',
  );
  assert.equal(discover.env.FIELDS_JSON, '${{ steps.parse.outputs.jsonString }}');
  assert.match(discover.run, /--fields-json "\$FIELDS_JSON"/);
  assert.doesNotMatch(JSON.stringify(requirement), /issue-parser-result/);

  for (const workflow of [requirement, tasks, implementation])
    assert.doesNotMatch(JSON.stringify(workflow), /GITHUB_EVENT_PATH/);

  assert.ok(implementation.on.pull_request_target);

  const createPr = implementation.jobs.implement.steps.find((step: any) =>
    step.uses?.startsWith('peter-evans/create-pull-request@'),
  );
  assert.equal(createPr.with.draft, true);
  assert.ok(
    implementation.jobs.implement.steps.every((step: any) => !step.run?.includes('--sample-only')),
  );
  assert.deepEqual(implementation.on.pull_request_target.types, ['ready_for_review']);
  assert.match(implementation.jobs['native-identify'].if, /source-/);
  assert.ok(
    implementation.jobs['native-sample'].steps.every(
      (step: any) => !JSON.stringify(step).includes('secrets.'),
    ),
  );

  for (const name of ['native-identify', 'native-commit'])
    assert.ok(
      implementation.jobs[name].steps.some(
        (step: any) =>
          step.uses?.startsWith('actions/checkout@') &&
          step.with.ref === '${{ github.event.repository.default_branch }}',
      ),
    );

  assert.ok(
    implementation.jobs['native-sample'].steps.some(
      (step: any) =>
        step.uses === 'actions/checkout@v7.0.1' &&
        step.with.ref === '${{ github.event.pull_request.head.sha }}',
    ),
  );

  const nativeSample = implementation.jobs['native-sample'].steps.find(
    (step: any) => step.id === 'sample',
  );
  assert.match(nativeSample.run, /implement-source-run\.ts/);
  assert.match(nativeSample.run, /--sample-only --replace-existing/);
  assert.match(nativeSample.run, /cp -- "\$SAMPLE_PATH" "\$RUNNER_TEMP\/sample\.yml"/);
  const upload = implementation.jobs['native-sample'].steps.find((step: any) =>
    step.uses?.startsWith('actions/upload-artifact@'),
  );
  assert.equal(upload.with.path, '${{ runner.temp }}/sample.yml');
  const verify = implementation.jobs['native-commit'].steps.find(
    (step: any) => step.name === 'Validate sample on clean runner',
  );
  assert.match(verify.run, /--input artifact\/sample\.yml/);
  assert.doesNotMatch(
    JSON.stringify(implementation),
    /Dockerfile|docker build|sandbox-container|implement-source-run\.container|implement-source-run\.extract/,
  );
  const commit = implementation.jobs['native-commit'].steps.find(
    (step: any) => step.name === 'Commit sample to unchanged PR head',
  );
  const checkout = implementation.jobs['native-commit'].steps.find(
    (step: any) => step.name === 'Check out the reviewed PR head',
  );
  const stage = implementation.jobs['native-commit'].steps.find(
    (step: any) => step.name === 'Stage verified sample',
  );
  assert.equal(checkout.with.ref, '${{ github.event.pull_request.head.sha }}');
  assert.match(stage.run, /git -C pr add -f -- "\$SAMPLE_PATH"/);
  assert.equal(commit.uses, 'stefanzweifel/git-auto-commit-action@v7.2.1');
  assert.equal(commit.with.repository, 'pr');
  assert.equal(commit.with.branch, '${{ github.event.pull_request.head.ref }}');
  assert.equal(commit.with.file_pattern, '${{ steps.verified.outputs.sample }}');
  assert.equal(commit.with.push_options, undefined);
  assert.equal(commit.with.skip_checkout, true);
  assert.equal(commit.with.skip_fetch, true);
});

test('sample commit refuses closed or changed pull requests and branches', async () => {
  const { validateHead } = await import('../.github/scripts/sample.ts');
  const run = new Function('check', 'parameters', 'return check(parameters)');
  const check = async ({ sha = 'head', branchSha = 'head', state = 'open' } = {}) => {
    const github = {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              state,
              head: {
                sha,
                ref: 'copilot/branch',
                repo: { full_name: 'owner/repo' },
              },
            },
          }),
        },
        git: {
          getRef: async () => ({ data: { object: { sha: branchSha } } }),
        },
      },
    };
    const context = {
      repo: { owner: 'owner', repo: 'repo' },
      payload: { pull_request: { number: 7, head: { sha: 'head' } } },
    };
    return run(validateHead, { github, context });
  };

  await check();
  await assert.rejects(check({ sha: 'other' }), /PR head changed/);
  await assert.rejects(check({ branchSha: 'other' }), /Branch changed/);
  await assert.rejects(check({ state: 'closed' }), /PR head changed/);
});

test('sample identification accepts exactly one linked source issue from this repository', async () => {
  const { identifyIssue } = await import('../.github/scripts/sample.ts');
  const run = new Function('identify', 'parameters', 'return identify(parameters)');
  const context = {
    repo: { owner: 'owner', repo: 'repo' },
    payload: { pull_request: { number: 7 } },
  };
  const source = {
    number: 13,
    body: marker({ parent: 12, key: 'valid' }),
    repository: { nameWithOwner: 'owner/repo' },
  };
  let issue = '';
  const core = {
    setOutput: (_name: string, value: string) => {
      issue = value;
    },
  };
  const github = {
    graphql: async () => ({
      repository: { pullRequest: { closingIssuesReferences: { nodes: [source] } } },
    }),
  };

  await run(identifyIssue, { github, context, core });
  assert.equal(issue, '13');

  github.graphql = async () => ({
    repository: { pullRequest: { closingIssuesReferences: { nodes: [source, source] } } },
  });
  await assert.rejects(run(identifyIssue, { github, context, core }), /exactly one/);
});

test('loads the exact merged requirement and validates source task attachment', async () => {
  const { createServer } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { mergedRequirement } = await import('../scripts/source-tasks-create.lib.ts');
  const { resolveTask } = await import('../scripts/implement-source-run.lib.ts');
  const source = { name: 'Good', url: 'https://example.com/data' };
  const key = createHash('sha256').update(source.url).digest('hex');
  const plan = {
    issue: 12,
    author: 'requester',
    engine: 'Copilot',
    frequency: 'Daily',
    sources: [{ name: 'invalid', url: 'file:///local' }, source],
  };
  const parent = {
    number: 12,
    html_url: 'https://github.com/owner/repo/issues/12',
    state: 'closed',
    state_reason: 'completed',
    user: { login: 'requester' },
  };
  const child = {
    id: 33,
    number: 13,
    state: 'open',
    body: marker({ parent: 12, key }),
  };
  let attached = true;
  const server = createServer((request, response) => {
    const pathname = new URL(request.url!, 'http://localhost').pathname;
    const suffix = pathname.replace('/repos/owner/repo', '');
    const result =
      suffix === '/issues/12'
        ? parent
        : suffix === '/issues/13'
          ? child
          : suffix === '/pulls'
            ? [
                {
                  number: 7,
                  merged_at: 'today',
                  merge_commit_sha: 'abc',
                  body: '<!-- requirements-document:document/weather-12 -->\n\nCloses #12',
                },
              ]
            : suffix === '/pulls/7/files'
              ? [
                  {
                    filename: 'document/weather-12/sources.yml',
                    status: 'added',
                  },
                ]
              : suffix.endsWith('/sources.yml')
                ? {
                    encoding: 'base64',
                    content: Buffer.from(stringify(plan)).toString('base64'),
                  }
                : suffix === '/issues/12/sub_issues'
                  ? attached
                    ? [child]
                    : []
                  : null;

    response.writeHead(result === null ? 404 : 200, {
      'content-type': 'application/json',
    });
    response.end(JSON.stringify(result));
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

  const address = server.address();

  if (!address || typeof address === 'string') throw new Error('No test port');

  const prior = {
    token: process.env.GH_TOKEN,
    url: githubClient.baseURI,
  };

  process.env.GH_TOKEN = 'test';
  githubClient.baseURI = `http://127.0.0.1:${address.port}/`;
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
    if (prior.token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prior.token;
    githubClient.baseURI = prior.url;
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});

test('source issue plans batch, find existing issues, and route once with Copilot fallback', async () => {
  const workflow = parse(await readFile('.github/workflows/source-tasks.yml', 'utf8'));
  const creation = workflow.jobs.create.steps.find(
    (step: { uses?: string }) => step.uses === 'peter-evans/create-issue-from-file@v6.0.0',
  );

  assert.ok(creation);
  assert.match(creation.if, /matrix\.issue == ''/);
  assert.match(creation.if, /steps\.capacity\.outputs\.available == 'true'/);

  const { checkSourceCapacity, planSourceTasks, routeTask } =
    await import('../.github/scripts/source-tasks.ts');
  const keys = Array.from({ length: 201 }, (_, index) => index.toString(16).padStart(64, '0'));
  const plan = {
    parent: 12,
    engine: 'Copilot',
    tasks: keys.map(key => ({ key, title: 'Source', source: 'source', body: '' })),
  };
  const child = {
    id: 33,
    number: 13,
    body: marker({ parent: 12, key: keys[0] }),
    state: 'open',
    assignees: [],
    user: { login: 'automation' },
  };
  const duplicate = { ...child, number: 14, body: marker({ parent: 12, key: keys[1] }) };
  const issues = [child, duplicate, { ...duplicate, number: 15 }];
  const attached: typeof issues = [];
  const comments: { body: string; user: { login: string } }[] = [];
  const outputs: Record<string, string> = {};
  const warnings: string[] = [];
  let assignments = 0,
    dispatches = 0;
  const listForRepo = () => {},
    listComments = () => {};
  const github = {
    paginate: async (method: unknown) =>
      method === listForRepo
        ? [...issues]
        : method === listComments
          ? [...comments]
          : [...attached],
    request: async (_: string, { sub_issue_id }: { sub_issue_id: number }) => {
      const issue = issues.find(item => item.id === sub_issue_id);

      if (!issue) throw new Error('Missing issue');
      attached.push(issue);
    },
    rest: {
      users: {
        getAuthenticated: async () => ({ data: { login: 'automation' } }),
      },
      issues: {
        listForRepo,
        listComments,
        get: async () => ({ data: child }),
        createComment: async ({ body }: { body: string }) => {
          comments.push({ body, user: { login: 'automation' } });
        },
      },
      actions: {
        createWorkflowDispatch: async () => {
          dispatches++;
        },
      },
    },
  };
  const core = {
    warning: (message: string) => warnings.push(message),
    setOutput: (name: string, value: string) => {
      outputs[name] = value;
    },
  };
  const context = {
    repo: { owner: 'owner', repo: 'repo' },
    payload: { repository: { default_branch: 'main' } },
  };
  const assignNative = async () => {
    assignments++;
    throw new Error('assignment unavailable');
  };
  const runPlan = new Function(
    'plan',
    'action',
    'data',
    'offset',
    'return plan(action, data, offset)',
  );
  const runRoute = new Function('route', 'parameters', 'return route(parameters)');
  const action = { github, context, core };

  await runPlan(planSourceTasks, action, plan, '0');
  const first = JSON.parse(outputs.matrix).include;

  assert.equal(first.length, 200);
  assert.equal(outputs.next, '200');
  assert.equal(first[0].issue, '13');
  assert.equal(first[1].duplicate, true);
  assert.equal(first[2].issue, '');
  assert.equal(warnings.length, 1);

  await runPlan(planSourceTasks, action, plan, outputs.next);
  assert.equal(JSON.parse(outputs.matrix).include[0].key, `s-${keys[200]}`);
  assert.equal(outputs.next, '');
  await assert.rejects(runPlan(planSourceTasks, action, plan, '201'), /Invalid source task offset/);

  const task = { parent: 12, engine: 'Copilot', key: keys[0], source: 'source' };

  await runRoute(routeTask, { ...action, task, number: 13, assignNative });
  await runRoute(routeTask, { ...action, task, number: 13, assignNative });

  assert.equal(attached.length, 1);
  assert.equal(assignments, 1);
  assert.equal(dispatches, 1);

  const runCapacity = new Function('check', 'action', 'parent', 'return check(action, parent)');

  await runCapacity(checkSourceCapacity, action, 12);
  assert.equal(outputs.available, 'true');
  attached.push(...Array.from({ length: 99 }, (_, index) => ({ ...child, id: index + 100 })));
  await runCapacity(checkSourceCapacity, action, 12);
  assert.equal(outputs.available, 'false');
});

test('source tasks extract issue bodies and report failures across batches', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const directory = await mkdtemp(path.join(tmpdir(), 'source-results-'));
  const result = path.join(directory, `s-${'a'.repeat(64)}.txt`);
  const output = path.join(directory, 'output');
  const plan = path.join(directory, 'plan.yml');
  const body = path.join(directory, 'body.md');
  const taskOutput = path.join(directory, 'task-output');
  const report = (previous: number, hasNext: boolean) =>
    run(
      process.execPath,
      [
        'scripts/source-tasks-report.ts',
        '--directory',
        directory,
        '--expected',
        '1',
        '--previous',
        String(previous),
        '--has-next',
        String(hasNext),
      ],
      { env: { ...process.env, GITHUB_OUTPUT: output } },
    );

  try {
    await writeFile(
      plan,
      stringify({
        parent: 12,
        engine: 'Copilot',
        tasks: [
          { key: 'a'.repeat(64), title: 'Source', source: 'https://example.com/', body: 'Body' },
        ],
      }),
    );
    await run(
      process.execPath,
      [
        'scripts/source-tasks-extract.ts',
        '--plan',
        plan,
        '--key',
        `s-${'a'.repeat(64)}`,
        '--output',
        body,
      ],
      { env: { ...process.env, GITHUB_OUTPUT: taskOutput } },
    );
    assert.equal(await readFile(body, 'utf8'), 'Body');
    assert.equal(JSON.parse((await readFile(taskOutput, 'utf8')).slice('task='.length)).parent, 12);

    await writeFile(result, 'failure');
    await report(0, true);
    await assert.rejects(report(0, false), /No source issues could be routed/);
    await report(1, false);
    await writeFile(result, 'success');
    await report(0, false);
    assert.match(await readFile(output, 'utf8'), /routed=1/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
