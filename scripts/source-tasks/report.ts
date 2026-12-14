import { appendFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { argv } from 'zx';

const directory = String(argv.directory || '');
const expected = Number(argv.expected);
const previous = Number(argv.previous || 0);
const hasNext = String(argv['has-next']);

if (!Number.isSafeInteger(expected) || expected < 1) throw new Error('Invalid expected task count');
if (!Number.isSafeInteger(previous) || previous < 0) throw new Error('Invalid routed task count');
if (!['true', 'false'].includes(hasNext)) throw new Error('Invalid continuation state');

const files = (await readdir(directory)).filter(file => /^s-[a-f0-9]{64}\.txt$/.test(file));

if (files.length !== expected)
  throw new Error(`Expected ${expected} task results, got ${files.length}`);

let routed = 0;

for (const file of files) {
  const status = (await readFile(path.join(directory, file), 'utf8')).trim();

  if (status === 'success') routed++;
  else
    console.warn(`Source task ${file.slice(0, -4)} was not routed: ${status || 'unknown error'}`);
}

const total = previous + routed;

if (!Number.isSafeInteger(total)) throw new Error('Invalid routed task count');
if (!total && hasNext === 'false') throw new Error('No source issues could be routed');
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `routed=${total}\n`);
