import { copyFile, readFile } from 'node:fs/promises';
import { argv } from 'zx';
import { parse } from 'yaml';
import { validateCrawler } from './implement-source-run.lib.ts';

const plan = parse(await readFile(String(argv.plan || ''), 'utf8'));
if (typeof plan?.source !== 'string' || typeof plan?.frequency !== 'string')
  throw new Error('Invalid sample plan');
const sample = await validateCrawler(plan.source, plan.frequency, {
  replace: true,
  installBrowserDeps: false,
});
await copyFile(sample, String(argv.artifact || ''));
