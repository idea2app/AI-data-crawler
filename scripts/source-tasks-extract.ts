import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { argv } from 'zx';
import { parse } from 'yaml';
import type { SourceTaskPlan } from './source-tasks-create.lib.ts';

const plan: SourceTaskPlan = parse(
  await readFile(String(argv.plan || '.source-tasks.yml'), 'utf8'),
);
const task = plan.tasks.find(item => `s-${item.key}` === String(argv.key));

if (!task) throw new Error('Unknown source task key');

await writeFile(String(argv.output || '.source-task.md'), task.body);

if (process.env.GITHUB_OUTPUT) {
  const metadata = {
    parent: plan.parent,
    engine: plan.engine,
    key: task.key,
    source: task.source,
    title: task.title,
  };

  await appendFile(process.env.GITHUB_OUTPUT, `task=${JSON.stringify(metadata)}\n`);
}
