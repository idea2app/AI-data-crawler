import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';

import { issueNumber } from '../ai/common.ts';
import { SourceTasksAction } from './action.lib.ts';

const action = new SourceTasksAction(getOctokit(process.env.GH_TOKEN!), context.repo, core.warning);

if (!process.env.TASK_JSON) throw new Error('Missing source task');

const dispatch = await action.routeTask(
  JSON.parse(process.env.TASK_JSON),
  issueNumber(process.env.ISSUE_NUMBER),
);

core.setOutput('dispatch', String(dispatch));
