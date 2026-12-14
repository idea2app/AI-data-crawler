import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';

import { SampleAction } from './action.lib.ts';

const action = new SampleAction(getOctokit(process.env.GH_TOKEN!), context.repo);

core.setOutput('issue', String(await action.identifyIssue(context.payload.pull_request?.number)));
