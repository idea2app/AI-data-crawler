import type { getOctokit } from '@actions/github';

import { marker } from '../ai/common.ts';
import { $ } from '../shared/process.ts';
import { sourceTaskBatch, type SourceTaskPlan } from './create.lib.ts';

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
    if (child.state !== 'open') return false;

    const dispatchMarker = '<!-- source-implementation-dispatched -->';
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: number,
      per_page: 100,
    });

    if (comments.some(({ user, body }) => user?.login === actor && body === dispatchMarker))
      return false;

    if (task.engine === 'Copilot') {
      if (child.assignees?.some(({ login }) => /^copilot-swe-agent(?:\[bot\])?$/i.test(login)))
        return false;
      try {
        await assignNative(number, `${owner}/${repo}`);

        return false;
      } catch (error) {
        this.warning(
          `Native Copilot assignment failed for #${number}; dispatching CLI fallback: ${(error as Error).message}`,
        );
      }
    }
    return true;
  }
}
