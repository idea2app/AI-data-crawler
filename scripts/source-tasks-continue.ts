import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';

import { SourceTasksAction } from './source-tasks.lib.ts';

const action = new SourceTasksAction(getOctokit(process.env.GH_TOKEN!), context.repo, core.warning);

await action.continueTasks(
  process.env.ISSUE_NUMBER,
  process.env.OFFSET,
  process.env.ROUTED,
  context.payload.repository?.default_branch,
);
