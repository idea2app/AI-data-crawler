import { lstat, readFile, writeFile } from 'node:fs/promises';
import { argv } from 'zx';
import { stringify } from 'yaml';
import { validateRows } from './implement-source-run.lib.ts';

const input = String(argv.input || '');
const stat = await lstat(input);
if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 10_000_000) throw new Error('Invalid isolated sample');
const rows = validateRows(await readFile(input, 'utf8'));
await writeFile(String(argv.output || ''), stringify(rows), { flag: 'wx' });
