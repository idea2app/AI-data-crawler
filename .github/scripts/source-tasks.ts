import { $ } from 'zx';
import { marker } from '../../scripts/ai-common.ts';
import { sourceTaskBatch, type SourceTaskPlan } from '../../scripts/source-tasks-create.lib.ts';
import type { ActionContext } from './action-context.ts';

type Task = {
  parent: number;
  engine: string;
  key: string;
  source: string;
};
type RouteContext = ActionContext & {
  task: Task;
  number: number;
  assignNative: (issue: number, repo: string) => Promise<void>;
};

export async function planSourceTasks(
  { github, context, core }: ActionContext,
  plan: SourceTaskPlan,
  offset: string,
) {
  if (!/^(?:0|[1-9]\d*)$/.test(offset)) throw new Error('Invalid source task offset');

  const batch = sourceTaskBatch(
    plan.tasks.map(task => task.key),
    Number(offset),
  );
  const { owner, repo } = context.repo;
  const actor = (await github.rest.users.getAuthenticated()).data.login;
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    owner,
    repo,
    state: 'all',
    per_page: 100,
  });
  const include = batch.matrix.include.map(({ key }) => {
    const taskMarker = marker({ parent: plan.parent, key: key.slice(2) });
    const matches = issues.filter(
      issue =>
        !issue.pull_request && issue.user?.login === actor && issue.body?.includes(taskMarker),
    );

    if (matches.length > 1) core.warning(`Duplicate source issues for ${key}`);
    return {
      key,
      issue: matches.length === 1 ? String(matches[0].number) : '',
      duplicate: matches.length > 1,
    };
  });

  core.setOutput('matrix', JSON.stringify({ include }));
  core.setOutput('count', String(batch.count));
  core.setOutput('next', batch.next);
  core.setOutput('parent', String(plan.parent));
}

export async function routeSourceIssue(action: ActionContext, task: Task, number: number) {
  await routeTask({
    ...action,
    task,
    number,
    assignNative: async (issue, repo) => {
      await $`gh issue edit ${String(issue)} --repo ${repo} --add-assignee ${'@copilot'}`;
    },
  });
}

export async function checkSourceCapacity(
  { github, context, core }: ActionContext,
  parent: number,
) {
  const issues = await github.paginate(
    'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues',
    { ...context.repo, issue_number: parent, per_page: 100 },
  );

  core.setOutput('available', String(issues.length < 100));
}

export async function routeTask({
  github,
  context,
  core,
  task,
  number,
  assignNative,
}: RouteContext) {
  const { owner, repo } = context.repo;
  const actor = (await github.rest.users.getAuthenticated()).data.login;
  const child = (await github.rest.issues.get({ owner, repo, issue_number: number })).data;
  const taskMarker = marker({ parent: task.parent, key: task.key });

  if (child.pull_request || child.user?.login !== actor || !child.body?.includes(taskMarker))
    throw new Error('Invalid source issue');

  let attached = await github.paginate(
    'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues',
    { owner, repo, issue_number: task.parent, per_page: 100 },
  );

  if (!attached.some(issue => issue.id === child.id)) {
    try {
      await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
        owner,
        repo,
        issue_number: task.parent,
        sub_issue_id: child.id,
      });
    } catch (error) {
      attached = await github.paginate(
        'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues',
        { owner, repo, issue_number: task.parent, per_page: 100 },
      );
      if (!attached.some(issue => issue.id === child.id)) throw error;
    }
  }
  if (child.state !== 'open') return;

  const dispatchMarker = '<!-- source-implementation-dispatched -->';
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: number,
    per_page: 100,
  });

  if (comments.some(comment => comment.user?.login === actor && comment.body === dispatchMarker))
    return;

  if (task.engine === 'Copilot') {
    if (child.assignees?.some(assignee => /^copilot-swe-agent(?:\[bot\])?$/i.test(assignee.login)))
      return;
    try {
      await assignNative(number, `${owner}/${repo}`);
      return;
    } catch (error) {
      core.warning(
        `Native Copilot assignment failed for #${number}; dispatching CLI fallback: ${(error as Error).message}`,
      );
    }
  }
  const branch = context.payload.repository?.default_branch;

  if (!branch) throw new Error('Missing default branch');

  await github.rest.actions.createWorkflowDispatch({
    owner,
    repo,
    workflow_id: 'implement-source.yml',
    ref: branch,
    inputs: { issue_number: String(number) },
  });
  await github.rest.issues.createComment({
    owner,
    repo,
    issue_number: number,
    body: dispatchMarker,
  });
}
