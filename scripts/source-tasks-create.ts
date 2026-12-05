import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { argv } from 'zx';
import { stringify } from 'yaml';
import { issueNumber } from './ai-common.ts';
import { mergedRequirement, taskBody } from './source-tasks-create.lib.ts';

const id = issueNumber(argv['issue-number']);
const { parent, data } = await mergedRequirement(id, String(argv.repo || ''));
const tasks = data.sources.map((source: { name: string; url: string }) => {
  const key = createHash('sha256').update(source.url).digest('hex');

  return {
    key,
    title: `Implement source: ${source.name.replace(/[\r\n]/g, ' ')}`.slice(0, 250),
    body: taskBody({ parent, data, source, key }),
    source: source.url,
  };
});
await writeFile(
  String(argv.output || '.source-tasks.yml'),
  stringify({ parent: id, engine: data.engine, tasks }),
);
