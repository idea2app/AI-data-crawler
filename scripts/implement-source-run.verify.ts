import { appendFile, lstat, readFile } from 'node:fs/promises';
import { argv } from 'zx';
import { outputPath } from './crawl-scheduler.lib.ts';
import { resolveTask, validateRows, writeSample } from './implement-source-run.lib.ts';

const { source } = await resolveTask(argv['issue-number'], String(argv.repo || ''));
const artifact = String(argv.artifact || '');
const stat = await lstat(artifact);
if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 10_000_000) throw new Error('Invalid sample artifact');
const rows = validateRows(await readFile(artifact, 'utf8'));
process.chdir(String(argv.work || ''));
const sample = outputPath(source.url);
await writeSample(sample, rows, { replace: true });
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `sample=${sample}\n`);
