import { readFile } from 'node:fs/promises';
import * as core from '@actions/core';
import { context, getOctokit } from '@actions/github';
import { argv } from 'zx';
import { parse } from 'yaml';

import { SourceTasksAction } from './source-tasks.lib.ts';
import type { SourceTaskPlan } from './source-tasks-create.lib.ts';

if (!argv.plan) throw new Error('Missing source task plan path');

const plan: SourceTaskPlan = parse(await readFile(String(argv.plan), 'utf8'));

const action = new SourceTasksAction(getOctokit(process.env.GH_TOKEN!), context.repo, core.warning);
const result = await action.planSourceTasks(plan, String(argv.offset ?? '0'));

core.setOutput('matrix', JSON.stringify(result.matrix));
core.setOutput('count', String(result.count));
core.setOutput('next', result.next);
core.setOutput('parent', String(result.parent));
