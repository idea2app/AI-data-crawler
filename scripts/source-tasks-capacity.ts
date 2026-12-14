import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';

import { issueNumber } from './ai-common.ts';
import { SourceTasksAction } from './source-tasks.lib.ts';

const action = new SourceTasksAction(getOctokit(process.env.GH_TOKEN!), context.repo, core.warning);

core.setOutput(
  'available',
  String(await action.checkSourceCapacity(issueNumber(process.env.PARENT))),
);
