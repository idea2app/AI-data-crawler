import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { $, usePowerShell } from 'zx';

if (process.platform === 'win32') usePowerShell();

const root = process.cwd();
const stateFile = '.crawl-state.yml';
const scheduleFile = '.crawl-schedule.yml';
const notifyFile = '.crawl-notify.yml';
const errorsFile = '.crawl-errors.yml';
const browserErrorsFile = '.crawl-browser-errors.yml';
const frequencies = new Set(['Hourly', 'Daily', 'Weekly', 'Monthly']);
const browsers = ['chromium', 'firefox', 'webkit'];
type Manifest = {
  source: string;
  frequency: string;
  script: string;
  browser?: string;
};
type ScheduleEntry = { signature: string; period: string };
type SelectedManifest = Manifest & {
  id: string;
  output: string;
  signature: string;
  period: string;
  selected: boolean;
};
type Entry = Pick<SelectedManifest, 'id' | 'source' | 'output' | 'signature' | 'period'> & {
  manual: boolean;
  records: unknown[];
};
type Schedule = Record<string, ScheduleEntry>;

export function periodStart(frequency: string, date: Date): string {
  if (!frequencies.has(frequency)) throw new Error(`Invalid frequency: ${frequency}`);

  const start = new Date(date);

  if (frequency !== 'Hourly') start.setUTCHours(0, 0, 0, 0);
  else start.setUTCMinutes(0, 0, 0);
  if (frequency === 'Weekly') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (frequency === 'Monthly') start.setUTCDate(1);

  return start.toISOString();
}

export function due(frequency: string, date: Date, manual = false, previous?: string): boolean {
  const period = periodStart(frequency, date);

  return manual || !previous || previous < period;
}

export function outputPath(source: string): string {
  if (typeof source !== 'string' || /[\u0000-\u0020\u007f\\]/.test(source))
    throw new Error('Invalid source URL');

  const raw = source.match(/^https?:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i);

  if (!raw || raw[4]) throw new Error('Source must be an HTTP(S) URL without a fragment');

  const url = new URL(source);

  if (url.username || url.password || !url.hostname)
    throw new Error('Source URL must not contain credentials');
  if (
    !url.hostname.startsWith('[') &&
    (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(url.hostname) ||
      url.hostname.split('.').some(label => !label || label.startsWith('-') || label.endsWith('-')))
  )
    throw new Error('Invalid source hostname');
  if (
    ['scripts', 'tests', 'crawlers', 'node_modules', 'lib', 'src', 'dist', 'build'].includes(
      url.hostname,
    )
  )
    throw new Error('Reserved source hostname');

  const segments = raw[2]
    .split('/')
    .filter(Boolean)
    .map(part => {
      let decoded: string;

      try {
        decoded = decodeURIComponent(part);
      } catch {
        throw new Error('Invalid URL encoding');
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.toLowerCase() === '.git' ||
        /[/\\\u0000-\u001f\u007f]/.test(decoded)
      )
        throw new Error('Unsafe URL path');

      return encodeURIComponent(decoded).replace(
        /[!'()*~]/g,
        character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
    });

  if (/\/\//.test(raw[2])) throw new Error('Ambiguous URL path');

  const host = url.hostname.replace(/^\[|\]$/g, '').replaceAll(':', '%3A');
  const domain = url.port ? `${host}~${url.port}` : host;

  if (segments.length === 0 || raw[2].endsWith('/')) segments.push('index');

  const query = raw[3] ? `~query-${createHash('sha256').update(raw[3]).digest('hex')}` : '';

  return [domain, ...segments.slice(0, -1), `${segments.at(-1)}${query}.yml`].join('/');
}

async function noSymlinks(relative: string, allowMissing = false): Promise<void> {
  let current = root;

  for (const part of relative.split('/')) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error(`Symlink not allowed: ${relative}`);
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;

      throw error;
    }
  }
}

async function readYaml(file: string, missing?: unknown): Promise<any> {
  await noSymlinks(file, missing !== undefined);
  try {
    return parse(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && missing !== undefined) return missing;

    throw error;
  }
}

async function writeYaml(file: string, value: unknown): Promise<void> {
  await noSymlinks(file, true);
  await writeFile(file, stringify(value));
}

async function scriptPath(script: string): Promise<string> {
  if (
    typeof script !== 'string' ||
    !script ||
    path.isAbsolute(script) ||
    script.includes('\\') ||
    script.split('/').some(part => !part || part === '.' || part === '..')
  )
    throw new Error('Unsafe script path');
  await noSymlinks(script);

  const resolved = await realpath(path.join(root, script));

  if (!resolved.startsWith(`${root}${path.sep}`) || !(await lstat(resolved)).isFile())
    throw new Error('Invalid crawler script');

  return resolved;
}

const validPeriod = (period: unknown): boolean =>
  typeof period === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(period) &&
  Number.isFinite(Date.parse(period)) &&
  new Date(period).toISOString() === period;

async function readSchedule(): Promise<Schedule> {
  const data = await readYaml(scheduleFile, { version: 1, manifests: {} });

  if (
    !data ||
    data.version !== 1 ||
    !data.manifests ||
    typeof data.manifests !== 'object' ||
    Array.isArray(data.manifests)
  )
    throw new Error('Invalid crawl schedule');

  const manifests: Schedule = Object.create(null);

  for (const [name, raw] of Object.entries(data.manifests)) {
    const entry = raw as ScheduleEntry;

    if (
      !name.endsWith('.yml') ||
      name.includes('/') ||
      !entry ||
      !/^[a-f0-9]{64}$/.test(entry.signature) ||
      !validPeriod(entry.period)
    )
      throw new Error('Invalid crawl schedule entry');
    manifests[name] = entry;
  }

  return manifests;
}

export async function loadManifests(
  date = new Date(),
  manual = false,
  schedule?: Schedule,
  { strictScripts = true } = {},
): Promise<SelectedManifest[]> {
  schedule ??= await readSchedule();

  let names: string[];

  try {
    await noSymlinks('crawlers');
    names = (await readdir('crawlers')).filter(name => name.endsWith('.yml')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];

    throw error;
  }

  const seen = new Map<string, string>();
  const collisions = new Set<string>();
  const manifests: SelectedManifest[] = [];

  for (const name of names) {
    try {
      const manifest = (await readYaml(`crawlers/${name}`)) as Manifest;
      const output = outputPath(manifest?.source);

      if (strictScripts) await scriptPath(manifest.script);
      if (
        [...collisions].some(
          other =>
            output === other || output.startsWith(`${other}/`) || other.startsWith(`${output}/`),
        )
      )
        throw new Error(`Output collision: ${name}`);
      for (const [other, otherName] of seen) {
        if (output === other || output.startsWith(`${other}/`) || other.startsWith(`${output}/`)) {
          collisions.add(output);
          collisions.add(other);

          const index = manifests.findIndex(item => item.id === otherName);

          if (index >= 0) manifests.splice(index, 1);

          throw new Error(`Output collision: ${otherName} and ${name}`);
        }
      }
      if (manifest.browser !== undefined && !browsers.includes(manifest.browser))
        throw new Error(`Invalid browser in ${name}`);

      const period = periodStart(manifest.frequency, date);

      seen.set(output, name);

      const signature = createHash('sha256')
        .update(
          JSON.stringify([
            manifest.source,
            manifest.frequency,
            manifest.script,
            manifest.browser ?? null,
          ]),
        )
        .digest('hex');
      const previous = schedule[name]?.signature === signature ? schedule[name].period : undefined;

      manifests.push({
        ...manifest,
        id: name,
        output,
        signature,
        period,
        selected: due(manifest.frequency, date, manual, previous),
      });
    } catch (error) {
      if (strictScripts) throw error;
      console.warn(`Skipping manifest ${name}: ${(error as Error).message}`);
    }
  }

  return manifests;
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const key of [
    'PATH',
    'PATHEXT',
    'HOME',
    'LANG',
    'LC_ALL',
    'TZ',
    'TMP',
    'TEMP',
    'TMPDIR',
    'SYSTEMROOT',
    'WINDIR',
    'CRAWL_LIMIT',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  return env;
}

async function selectedManifests(manual: boolean, date: Date): Promise<SelectedManifest[]> {
  const selected = (await loadManifests(date, manual, undefined, { strictScripts: false })).filter(
    manifest => manifest.selected,
  );

  if (manual && selected.length === 0) console.warn('Manual run has no due crawler manifests');

  return selected;
}

export async function collect(manual: boolean, date: Date): Promise<void> {
  const selected = await selectedManifests(manual, date);
  const browserErrors = await readYaml(browserErrorsFile, []);

  if (!Array.isArray(browserErrors) || browserErrors.some(browser => !browsers.includes(browser)))
    throw new Error('Invalid browser installation state');

  const entries: Entry[] = [];
  const errors: { id: string; error: string }[] = [];

  for (const manifest of selected) {
    try {
      if (browserErrors.includes(manifest.browser)) throw new Error('Browser installation failed');

      const script = await scriptPath(manifest.script);
      const result = await $({
        prefix: process.platform === 'win32' ? '& ' : $.prefix,
        cwd: root,
        env: childEnv(),
        quiet: true,
        nothrow: true,
      })`${process.execPath} --import tsx ${script}`;
      if (result.exitCode !== 0)
        throw new Error(`Crawler process failed${result.stderr ? `\n${result.stderr}` : ''}`);

      const records = parse(result.stdout);

      if (!Array.isArray(records)) throw new Error('Crawler must return a YAML list');
      entries.push({
        id: manifest.id,
        signature: manifest.signature,
        period: manifest.period,
        manual,
        source: manifest.source,
        output: manifest.output,
        records,
      });
    } catch (error) {
      errors.push({ id: manifest.id, error: (error as Error).message });
    }
  }
  await writeYaml(stateFile, entries);
  await writeYaml(errorsFile, errors);
  console.log(`Collected ${entries.length} sources; ${errors.length} failed`);
}

async function readState(): Promise<Entry[]> {
  const entries = await readYaml(stateFile);

  if (!Array.isArray(entries)) throw new Error('Invalid crawl state');

  const seen = new Set<string>();

  for (const entry of entries) {
    if (
      !Array.isArray(entry.records) ||
      typeof entry.id !== 'string' ||
      !entry.id.endsWith('.yml') ||
      entry.id.includes('/') ||
      !/^[a-f0-9]{64}$/.test(entry.signature) ||
      !validPeriod(entry.period) ||
      typeof entry.manual !== 'boolean' ||
      entry.output !== outputPath(entry.source) ||
      [...seen].some(
        other =>
          other === entry.output ||
          other.startsWith(`${entry.output}/`) ||
          entry.output.startsWith(`${other}/`),
      )
    )
      throw new Error('Invalid crawl state entry');
    seen.add(entry.output);
  }

  return entries;
}

async function validateDataDirectory(dir: string): Promise<void> {
  let stat;

  try {
    stat = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;

    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error(`Protected output directory: ${dir}`);
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name);
    const entry = await lstat(file);

    if (entry.isDirectory()) await validateDataDirectory(file);
    else {
      if (entry.isSymbolicLink() || !entry.isFile() || !name.endsWith('.yml'))
        throw new Error(`Protected existing path: ${file}`);
      if (!Array.isArray(await readYaml(file)))
        throw new Error(`Existing output must be a YAML list: ${file}`);
    }
  }
}

export async function apply(): Promise<string[]> {
  const collected = await readState();
  const schedule = await readSchedule();
  const manifests = await loadManifests(new Date(), true, schedule, {
    strictScripts: false,
  });

  for (const entry of collected) {
    const current = manifests.find(manifest => manifest.id === entry.id);

    if (!current || current.signature !== entry.signature || current.output !== entry.output)
      throw new Error(`Manifest changed after collection: ${entry.id}`);
  }

  const entries = collected.filter(
    entry =>
      entry.manual ||
      schedule[entry.id]?.signature !== entry.signature ||
      schedule[entry.id].period < entry.period,
  );

  for (const domain of new Set(entries.map(entry => entry.output.split('/')[0])))
    await validateDataDirectory(domain);

  const writes: { file: string; records: unknown[] }[] = [];
  const notifications: Entry[] = [];

  for (const entry of entries) {
    const previous = await readYaml(entry.output, []);

    if (!Array.isArray(previous))
      throw new Error(`Existing output must be a YAML list: ${entry.output}`);

    const added: unknown[] = [];

    for (const record of entry.records) {
      if (
        !previous.some(existing => isDeepStrictEqual(existing, record)) &&
        !added.some(existing => isDeepStrictEqual(existing, record))
      )
        added.push(record);
    }
    if (added.length) {
      writes.push({ file: entry.output, records: [...previous, ...added] });
      notifications.push({ ...entry, records: added });
    }
  }
  for (const { file, records } of writes) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeYaml(file, records);
  }

  let scheduleChanged = false;

  for (const entry of entries) {
    const previous = schedule[entry.id];

    if (previous?.signature !== entry.signature || previous.period < entry.period) {
      schedule[entry.id] = { signature: entry.signature, period: entry.period };
      scheduleChanged = true;
    }
  }

  const files = writes.map(write => write.file);

  if (scheduleChanged) {
    await writeYaml(scheduleFile, { version: 1, manifests: schedule });
    files.push(scheduleFile);
  }
  await writeYaml(notifyFile, notifications);

  return files;
}

export async function notify(): Promise<void> {
  const url = process.env.WEBHOOK_URL;

  if (!url) return;

  const parsed = new URL(url);

  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid webhook protocol');

  const entries = await readYaml(notifyFile);

  if (!Array.isArray(entries)) throw new Error('Invalid notification state');
  for (const { source, records } of entries) {
    let response: Response;

    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source, records }),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new Error('Webhook request failed');
    }
    if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
  }
}

export async function installBrowsers(manual: boolean, date: Date): Promise<void> {
  const selected = await selectedManifests(manual, date);
  const selectedBrowsers = [
    ...new Set(selected.map(manifest => manifest.browser).filter(Boolean)),
  ] as string[];
  const failed: string[] = [];

  for (const browser of selectedBrowsers) {
    try {
      await $({
        cwd: root,
        env: childEnv(),
        stdio: 'inherit',
      })`pnpm exec playwright install --with-deps ${browser}`;
    } catch {
      failed.push(browser);
    }
  }
  await writeYaml(browserErrorsFile, failed);
}

export async function reportErrors(): Promise<void> {
  const errors = await readYaml(errorsFile);

  if (!Array.isArray(errors)) throw new Error('Invalid crawler error state');
  for (const error of errors) console.warn(`Crawler ${JSON.stringify(error.id)}: ${error.error}`);
}

export async function prepare(): Promise<void> {
  const branch = process.env.DEFAULT_BRANCH;

  if (!branch) throw new Error('Missing default branch');
  await $`git check-ref-format --branch ${branch}`;
  await $`git fetch --no-tags origin ${`refs/heads/${branch}:refs/remotes/origin/${branch}`}`;
  await $`git reset --hard ${`refs/remotes/origin/${branch}`}`;

  const files = await apply();

  if (files.length) await $`git add -f -- ${files}`;
  if (process.env.GITHUB_OUTPUT)
    await writeFile(process.env.GITHUB_OUTPUT, `changes=${files.length > 0}\n`, { flag: 'a' });
}
