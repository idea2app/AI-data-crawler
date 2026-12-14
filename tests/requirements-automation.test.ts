import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import {
  parsedFields,
  collectSources,
  parseDiscovery,
} from '../scripts/requirements-discover.lib.ts';
import { taskBody } from '../scripts/source-tasks-create.lib.ts';
import { validateRows, writeSample } from '../scripts/implement-source-run.lib.ts';
import { githubClient, marker, readMarker, validateSources } from '../scripts/ai-common.ts';
import { outputPath } from '../scripts/crawl-scheduler.lib.ts';

const tsx = fileURLToPath(import.meta.resolve('tsx/cli'));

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
  assert.match(text, /### AI agent\n\nCopilot\n\n### Source implementation/);

  for (const term of [
    parent.html_url,
    '@requester',
    source.url,
    'Weekly',
    'tests/<id>.test.ts',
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

test('generated tests use the executable test filename convention', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const directory = await mkdtemp(path.join(tmpdir(), 'crawler-test-names-'));
  const moduleUrl = pathToFileURL(path.resolve('scripts/implement-source-run.lib.ts')).href;
  const validate = () =>
    run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { validateChanges } from ${JSON.stringify(moduleUrl)}; await validateChanges('sample.yml');`,
      ],
      { cwd: directory },
    );

  try {
    await run('git', ['init', '--quiet'], { cwd: directory });
    await mkdir(path.join(directory, 'tests'));
    await writeFile(path.join(directory, 'tests', 'crawler.test.ts'), '');
    await validate();
    await writeFile(path.join(directory, 'tests', 'crawler.ts'), '');
    await assert.rejects(validate(), /Unrelated change is not allowed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

test('workflows route parsed fields and isolate native sampling', async () => {
  const crawl = parse(await readFile('.github/workflows/crawl.yml', 'utf8'));
  const requirement = parse(await readFile('.github/workflows/requirements.yml', 'utf8'));
  const tasks = parse(await readFile('.github/workflows/source-tasks.yml', 'utf8'));
  const implementation = parse(await readFile('.github/workflows/implement-source.yml', 'utf8'));

  assert.ok(
    tasks.jobs.create.steps.some((step: any) =>
      step.run?.includes('pnpm exec tsx scripts/source-tasks-route.ts'),
    ),
  );

  const install = requirement.jobs.discover.steps.find(
    (step: any) => step.name === 'Install selected CLI',
  );

  assert.equal(install.env.AI_ENGINE, '${{ steps.parse.outputs.issueparser_agent }}');
  assert.match(install.run, /"\$AI_ENGINE"/);
  const discover = requirement.jobs.discover.steps.find(
    (step: any) => step.name === 'Discover sources',
  );
  assert.equal(discover.env.FIELDS_JSON, '${{ steps.parse.outputs.jsonString }}');
  assert.match(discover.run, /--fields-json "\$FIELDS_JSON"/);
  assert.equal(
    requirement.jobs.discover.steps.find((step: any) => step.id === 'parse').with['issue-body'],
    '${{ steps.issue.outputs.body }}',
  );

  const plan = tasks.jobs.plan.steps.find((step: any) => step.id === 'plan');
  assert.match(plan.run, /source-tasks-plan\.ts\s+--plan source-tasks\.yml/);
  const sourceParser = implementation.jobs.implement.steps.find((step: any) => step.id === 'parse');
  const sourceInstall = implementation.jobs.implement.steps.find(
    (step: any) => step.name === 'Install selected CLI',
  );
  assert.equal(sourceParser.with['issue-body'], '${{ steps.select.outputs.body }}');
  assert.equal(sourceInstall.env.AI_ENGINE, '${{ steps.parse.outputs.issueparser_agent }}');
  const validateAgent = implementation.jobs.implement.steps.find(
    (step: any) => step.name === 'Validate selected agent',
  );
  assert.match(validateAgent.run, /\[ "\$PARSED_ENGINE" != "\$EXPECTED_ENGINE" \]/);

  for (const workflow of [crawl, requirement, tasks, implementation])
    for (const job of Object.values(workflow.jobs) as { steps: any[] }[]) {
      if (!job.steps.some(step => step.uses?.startsWith('pnpm/action-setup@'))) continue;
      assert.ok(
        job.steps.some(
          step => step.with?.cache === 'pnpm' || step.uses?.startsWith('actions/cache/restore@'),
        ),
      );
    }

  for (const job of [
    crawl.jobs.crawl,
    requirement.jobs.discover,
    implementation.jobs.implement,
    implementation.jobs['native-sample'],
  ])
    assert.ok(job.steps.some((step: any) => step.uses?.startsWith('actions/cache/restore@')));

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
    implementation.jobs['native-identify'].steps.some((step: any) =>
      step.run?.includes('pnpm exec tsx scripts/sample-identify.ts'),
    ),
  );
  assert.ok(
    implementation.jobs['native-commit'].steps.some((step: any) =>
      step.run?.includes('pnpm exec tsx scripts/sample-validate-head.ts'),
    ),
  );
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
        step.uses?.startsWith('actions/checkout@') &&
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
  assert.ok(commit.uses.startsWith('stefanzweifel/git-auto-commit-action@'));
  assert.equal(commit.with.repository, 'pr');
  assert.equal(commit.with.branch, '${{ github.event.pull_request.head.ref }}');
  assert.equal(commit.with.file_pattern, '${{ steps.verified.outputs.sample }}');
  assert.equal(commit.with.push_options, undefined);
  assert.equal(commit.with.skip_checkout, true);
  assert.equal(commit.with.skip_fetch, true);
});

test('sample commit refuses closed or changed pull requests and branches', async () => {
  const { SampleAction } = await import('../scripts/sample.lib.ts');
  const createAction = new Function('Action', 'github', 'repo', 'return new Action(github, repo)');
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
    const action: InstanceType<typeof SampleAction> = createAction(
      SampleAction,
      github,
      context.repo,
    );
    await assert.rejects(action.validateHead({ number: 7 }), /Missing pull request head SHA/);
    return action.validateHead(context.payload.pull_request);
  };

  await check();
  await assert.rejects(check({ sha: 'other' }), /PR head changed/);
  await assert.rejects(check({ branchSha: 'other' }), /Branch changed/);
  await assert.rejects(check({ state: 'closed' }), /PR head changed/);
});

test('sample identification accepts exactly one linked source issue from this repository', async () => {
  const { SampleAction } = await import('../scripts/sample.lib.ts');
  const createAction = new Function('Action', 'github', 'repo', 'return new Action(github, repo)');
  const context = {
    repo: { owner: 'owner', repo: 'repo' },
    payload: { pull_request: { number: 7 } },
  };
  const source = {
    number: 13,
    body: marker({ parent: 12, key: 'valid' }),
    repository: { nameWithOwner: 'owner/repo' },
  };
  const github = {
    graphql: async () => ({
      repository: { pullRequest: { closingIssuesReferences: { nodes: [source] } } },
    }),
  };

  const action: InstanceType<typeof SampleAction> = createAction(
    SampleAction,
    github,
    context.repo,
  );
  assert.equal(await action.identifyIssue(context.payload.pull_request.number), 13);

  github.graphql = async () => ({
    repository: { pullRequest: { closingIssuesReferences: { nodes: [source, source] } } },
  });
  await assert.rejects(action.identifyIssue(context.payload.pull_request.number), /exactly one/);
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

    const { execFile } = await import('node:child_process');
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { promisify } = await import('node:util');
    const directory = await mkdtemp(path.join(tmpdir(), 'implement-entry-'));
    const output = path.join(directory, 'output');
    const planFile = path.join(directory, 'plan.yml');
    const run = promisify(execFile);
    const env = {
      ...process.env,
      GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
      GITHUB_OUTPUT: output,
    };
    const command = [
      tsx,
      'scripts/implement-source-run.ts',
      '--issue-number',
      '13',
      '--repo',
      'owner/repo',
    ];

    try {
      await writeFile(output, '');
      await run(process.execPath, [...command, '--inspect'], { env });
      assert.match(await readFile(output, 'utf8'), /sample=example\.com\/data\.yml/);
      await run(process.execPath, [...command, '--sample-plan', planFile], { env });
      assert.deepEqual(parse(await readFile(planFile, 'utf8')), {
        source: source.url,
        frequency: 'Daily',
      });
      await run(process.execPath, [...command, '--select-engine'], { env });
      assert.match(await readFile(output, 'utf8'), /engine=Copilot\nskip=true/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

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

  const { SourceTasksAction } = await import('../scripts/source-tasks.lib.ts');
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
  const repo = { owner: 'owner', repo: 'repo' };
  const assignNative = async () => {
    assignments++;
    throw new Error('assignment unavailable');
  };
  const createAction = new Function(
    'Action',
    'github',
    'repo',
    'warning',
    'return new Action(github, repo, warning)',
  );
  const action: InstanceType<typeof SourceTasksAction> = createAction(
    SourceTasksAction,
    github,
    repo,
    (message: string) => warnings.push(message),
  );

  const batch = await action.planSourceTasks(plan, '0');
  const first = batch.matrix.include;

  assert.equal(first.length, 200);
  assert.equal(batch.next, '200');
  assert.equal(first[0].issue, '13');
  assert.equal(first[1].duplicate, true);
  assert.equal(first[2].issue, '');
  assert.equal(warnings.length, 1);

  const last = await action.planSourceTasks(plan, batch.next);
  assert.equal(last.matrix.include[0].key, `s-${keys[200]}`);
  assert.equal(last.next, '');
  await assert.rejects(action.planSourceTasks(plan, '201'), /Invalid source task offset/);

  const task = { parent: 12, engine: 'Copilot', key: keys[0], source: 'source' };

  await action.routeTask(task, 13, 'main', assignNative);
  await action.routeTask(task, 13, 'main', assignNative);

  assert.equal(attached.length, 1);
  assert.equal(assignments, 1);
  assert.equal(dispatches, 1);

  assert.equal(await action.checkSourceCapacity(12), true);
  attached.push(...Array.from({ length: 99 }, (_, index) => ({ ...child, id: index + 100 })));
  assert.equal(await action.checkSourceCapacity(12), false);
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
        tsx,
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
        tsx,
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

test('source task planner reads the plan from its command-line path', async t => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { createServer } = await import('node:http');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { promisify } = await import('node:util');
  const directory = await mkdtemp(path.join(tmpdir(), 'source-plan-'));
  const plan = path.join(directory, 'plan.yml');
  const output = path.join(directory, 'output');
  const key = 'a'.repeat(64);
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/user') response.end(JSON.stringify({ login: 'automation' }));
    else if (request.url?.startsWith('/repos/owner/repo/issues?'))
      response.end(
        JSON.stringify([
          { number: 13, body: marker({ parent: 12, key }), user: { login: 'automation' } },
        ]),
      );
    else {
      response.statusCode = 404;
      response.end('{}');
    }
  });

  await t.test('GitHub API scripts run directly with the workflow context', async () => {
    const { execFile } = await import('node:child_process');
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { createServer } = await import('node:http');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { promisify } = await import('node:util');
    const directory = await mkdtemp(path.join(tmpdir(), 'github-script-'));
    const event = path.join(directory, 'event.json');
    const output = path.join(directory, 'output');
    const head = { sha: 'head', ref: 'source-13', repo: { full_name: 'owner/repo' } };
    let dispatched = '';
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/user') response.end(JSON.stringify({ login: 'automation' }));
      else if (request.url === '/graphql')
        response.end(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  closingIssuesReferences: {
                    nodes: [
                      {
                        number: 13,
                        body: marker({ parent: 12, key: 'valid' }),
                        repository: { nameWithOwner: 'owner/repo' },
                      },
                    ],
                  },
                },
              },
            },
          }),
        );
      else if (request.url === '/repos/owner/repo/pulls/7')
        response.end(JSON.stringify({ state: 'open', head }));
      else if (request.url === '/repos/owner/repo/git/ref/heads%2Fsource-13')
        response.end(JSON.stringify({ object: { sha: 'head' } }));
      else if (request.url === '/repos/owner/repo/issues/12')
        response.end(JSON.stringify({ body: '### AI agent\n\nCopilot' }));
      else if (request.url === '/repos/owner/repo/issues/13')
        response.end(
          JSON.stringify({
            id: 33,
            state: 'closed',
            body: marker({ parent: 12, key: 'valid' }),
            user: { login: 'automation' },
          }),
        );
      else if (request.url?.startsWith('/repos/owner/repo/issues/12/sub_issues?'))
        response.end(JSON.stringify([{ id: 33 }]));
      else if (request.url === '/repos/owner/repo/actions/workflows/source-tasks.yml/dispatches') {
        request.setEncoding('utf8');
        request.on('data', chunk => (dispatched += chunk));
        request.on('end', () => {
          response.statusCode = 204;
          response.end();
        });
      } else {
        response.statusCode = 404;
        response.end('{}');
      }
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();

    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    try {
      await writeFile(
        event,
        JSON.stringify({
          pull_request: { number: 7, head },
          repository: { default_branch: 'main' },
        }),
      );
      await writeFile(output, '');
      const env = {
        ...process.env,
        GH_TOKEN: 'test',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        PARENT: '12',
        ISSUE_NUMBER: '12',
        OFFSET: '200',
        ROUTED: '3',
      };
      const run = promisify(execFile);

      await run(process.execPath, [tsx, 'scripts/sample-identify.ts'], { env });
      await run(process.execPath, [tsx, 'scripts/sample-validate-head.ts'], { env });
      await run(process.execPath, [tsx, 'scripts/source-tasks-capacity.ts'], {
        env: { ...env, OFFSET: 'invalid' },
      });
      await run(process.execPath, [tsx, 'scripts/source-tasks-route.ts'], {
        env: {
          ...env,
          OFFSET: 'invalid',
          ISSUE_NUMBER: '13',
          TASK_JSON: JSON.stringify({ parent: 12, engine: 'Copilot', key: 'valid', source: 'url' }),
        },
      });
      await run(process.execPath, [tsx, 'scripts/requirement.ts', '12'], { env });
      await run(process.execPath, [tsx, 'scripts/source-tasks-continue.ts'], { env });
      const result = await readFile(output, 'utf8');

      assert.match(result, /issue<<[^\r\n]+\r?\n13\r?\n/);
      assert.match(result, /available<<[^\r\n]+\r?\ntrue\r?\n/);
      assert.match(result, /### AI agent\n\nCopilot/);
      assert.deepEqual(JSON.parse(dispatched), {
        ref: 'main',
        inputs: { issue_number: '12', offset: '200', routed: '3' },
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve())),
      );
      await rm(directory, { recursive: true, force: true });
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();

  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  try {
    await writeFile(plan, stringify({ parent: 12, engine: 'Copilot', tasks: [{ key }] }));
    await writeFile(output, '');
    await promisify(execFile)(
      process.execPath,
      [tsx, 'scripts/source-tasks-plan.ts', '--plan', plan, '--offset', '0'],
      {
        env: {
          ...process.env,
          GH_TOKEN: 'test',
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
          GITHUB_OUTPUT: output,
        },
      },
    );
    const result = await readFile(output, 'utf8');

    assert.match(result, /"issue":"13"/);
    assert.match(result, /parent<<|parent=12/);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  }
});
