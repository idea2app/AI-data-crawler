import { $, usePowerShell } from 'zx';
import type { getOctokit } from '@actions/github';

import { issueNumber, marker } from './ai-common.ts';
import { sourceTaskBatch, type SourceTaskPlan } from './source-tasks-create.lib.ts';

if (process.platform === 'win32') usePowerShell();

type Task = {
  parent: number;
  engine: string;
  key: string;
  source: string;
};

export class SourceTasksAction {
  constructor(
    private readonly github: ReturnType<typeof getOctokit>,
    private readonly repo: { owner: string; repo: string },
    private readonly warning: (message: string) => void,
  ) {}

  async planSourceTasks(plan: SourceTaskPlan, offset: string) {
    const { github } = this;
    if (!/^(?:0|[1-9]\d*)$/.test(offset)) throw new Error('Invalid source task offset');

    const batch = sourceTaskBatch(
      plan.tasks.map(({ key }) => key),
      Number(offset),
    );
    const { owner, repo } = this.repo;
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
        ({ pull_request, user, body }) =>
          !pull_request && user?.login === actor && body?.includes(taskMarker),
      );
      if (matches.length > 1) this.warning(`Duplicate source issues for ${key}`);

      return {
        key,
        issue: matches.length === 1 ? String(matches[0].number) : '',
        duplicate: matches.length > 1,
      };
    });
    return { matrix: { include }, count: batch.count, next: batch.next, parent: plan.parent };
  }

  async checkSourceCapacity(parent: number) {
    const issues = await this.github.paginate(
      'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues',
      { ...this.repo, issue_number: parent, per_page: 100 },
    );
    return issues.length < 100;
  }

  async routeTask(
    task: Task,
    number: number,
    branch: string | undefined,
    assignNative = async (issue: number, repo: string) => {
      await $`gh issue edit ${String(issue)} --repo ${repo} --add-assignee ${'@copilot'}`;
    },
  ) {
    const { github } = this;
    const { owner, repo } = this.repo;
    const actor = (await github.rest.users.getAuthenticated()).data.login;
    const child = (await github.rest.issues.get({ owner, repo, issue_number: number })).data;
    const taskMarker = marker({ parent: task.parent, key: task.key });

    if (child.pull_request || child.user?.login !== actor || !child.body?.includes(taskMarker))
      throw new Error('Invalid source issue');

    let attached = await github.paginate(
      'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues',
      { owner, repo, issue_number: task.parent, per_page: 100 },
    );
    if (!attached.some(({ id }) => id === child.id))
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
        if (!attached.some(({ id }) => id === child.id)) throw error;
      }
    if (child.state !== 'open') return;

    const dispatchMarker = '<!-- source-implementation-dispatched -->';
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: number,
      per_page: 100,
    });
    if (comments.some(({ user, body }) => user?.login === actor && body === dispatchMarker)) return;

    if (task.engine === 'Copilot') {
      if (child.assignees?.some(({ login }) => /^copilot-swe-agent(?:\[bot\])?$/i.test(login)))
        return;
      try {
        return await assignNative(number, `${owner}/${repo}`);
      } catch (error) {
        this.warning(
          `Native Copilot assignment failed for #${number}; dispatching CLI fallback: ${(error as Error).message}`,
        );
      }
    }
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

  async continueTasks(
    issue: unknown,
    offset: string | undefined,
    routed: string | undefined,
    branch: string | undefined,
  ) {
    if (!branch) throw new Error('Missing default branch');

    if (!offset || !/^[1-9]\d*$/.test(offset) || !Number.isSafeInteger(Number(offset)))
      throw new Error('Invalid source task offset');
    if (!routed || !/^(?:0|[1-9]\d*)$/.test(routed) || !Number.isSafeInteger(Number(routed)))
      throw new Error('Invalid routed task count');

    await this.github.rest.actions.createWorkflowDispatch({
      ...this.repo,
      workflow_id: 'source-tasks.yml',
      ref: branch,
      inputs: { issue_number: String(issueNumber(issue)), offset, routed },
    });
  }
}
