import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';

import { issueNumber } from '../ai/common.ts';

const github = getOctokit(process.env.GH_TOKEN!);

const { data } = await github.rest.issues.get({
  ...context.repo,
  issue_number: issueNumber(process.argv[2]),
});
core.setOutput('body', data.body || '');
