import { context, getOctokit } from '@actions/github';

import { SampleAction } from './sample.lib.ts';

const action = new SampleAction(getOctokit(process.env.GH_TOKEN!), context.repo);

await action.validateHead(context.payload.pull_request);
