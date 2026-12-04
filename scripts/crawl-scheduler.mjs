import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const stateFile = '.crawl-state.json';
const outputFile = '.crawl-output-files';
const scheduleFile = '.crawl-schedule.json';
const notifyFile = '.crawl-notify.json';
const errorsFile = '.crawl-errors.json';
const browserErrorsFile = '.crawl-browser-errors.json';
const frequencies = new Set(['Hourly', 'Daily', 'Weekly', 'Monthly']);

export function periodStart(frequency, date) {
  if (!frequencies.has(frequency)) throw new Error(`Invalid frequency: ${frequency}`);
  const start = new Date(date);
  if (frequency !== 'Hourly') start.setUTCHours(0, 0, 0, 0);
  else start.setUTCMinutes(0, 0, 0);
  if (frequency === 'Weekly') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  if (frequency === 'Monthly') start.setUTCDate(1);
  return start.toISOString();
}

export function due(frequency, date, manual = false, previous = undefined) {
  const period = periodStart(frequency, date);
  return manual || !previous || previous < period;
}

function readSchedule() {
  noSymlinks(scheduleFile, true);
  let data;
  try { data = JSON.parse(readFileSync(scheduleFile, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return Object.create(null);
    throw new Error('Invalid crawl schedule');
  }
  if (!data || data.version !== 1 || !data.manifests || typeof data.manifests !== 'object' || Array.isArray(data.manifests)) throw new Error('Invalid crawl schedule');
  const manifests = Object.create(null);
  for (const [name, entry] of Object.entries(data.manifests)) {
    if (!name.endsWith('.json') || name.includes('/') || !entry || !/^[a-f0-9]{64}$/.test(entry.signature) ||
        typeof entry.period !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(entry.period) ||
        !Number.isFinite(Date.parse(entry.period)) || new Date(entry.period).toISOString() !== entry.period) throw new Error('Invalid crawl schedule entry');
    manifests[name] = entry;
  }
  return manifests;
}

export function outputPath(source) {
  if (typeof source !== 'string' || /[\u0000-\u0020\u007f\\]/.test(source)) throw new Error('Invalid source URL');
  const raw = source.match(/^https?:\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i);
  if (!raw || raw[4]) throw new Error('Source must be an HTTP(S) URL without a fragment');
  const url = new URL(source);
  if (url.username || url.password || !url.hostname) throw new Error('Source URL must not contain credentials');
  if (!url.hostname.startsWith('[') &&
      (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(url.hostname) ||
       url.hostname.split('.').some(label => !label || label.startsWith('-') || label.endsWith('-')))) throw new Error('Invalid source hostname');
  if (['scripts', 'tests', 'crawlers', 'node_modules', 'lib', 'src', 'dist', 'build'].includes(url.hostname)) throw new Error('Reserved source hostname');
  const segments = raw[2].split('/').filter(Boolean).map(part => {
    let decoded;
    try { decoded = decodeURIComponent(part); } catch { throw new Error('Invalid URL encoding'); }
    if (decoded === '.' || decoded === '..' || decoded.toLowerCase() === '.git' || /[/\\\u0000-\u001f\u007f]/.test(decoded)) throw new Error('Unsafe URL path');
    return encodeURIComponent(decoded).replaceAll('~', '%7E');
  });
  if (/\/\//.test(raw[2])) throw new Error('Ambiguous URL path');
  const host = url.hostname.replace(/^\[|\]$/g, '').replaceAll(':', '%3A');
  const domain = url.port ? `${host}~${url.port}` : host;
  if (segments.length === 0 || raw[2].endsWith('/')) segments.push('index');
  const query = raw[3] ? `~query-${createHash('sha256').update(raw[3]).digest('hex')}` : '';
  return [domain, ...segments.slice(0, -1), `${segments.at(-1)}${query}.yml`].join('/');
}

function noSymlinks(relative, allowMissing = false) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`Symlink not allowed: ${relative}`);
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

function scriptPath(script) {
  if (typeof script !== 'string' || !script || path.isAbsolute(script) || script.includes('\\') ||
      script.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe script path');
  noSymlinks(script);
  const resolved = realpathSync(path.join(root, script));
  if (!resolved.startsWith(`${root}${path.sep}`) || !lstatSync(resolved).isFile()) throw new Error('Invalid crawler script');
  return resolved;
}

export function loadManifests(date = new Date(), manual = false, schedule = readSchedule(), { strictScripts = true } = {}) {
  let names;
  try {
    noSymlinks('crawlers');
    names = readdirSync('crawlers').filter(name => name.endsWith('.json')).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const seen = new Map();
  return names.map(name => {
    noSymlinks(`crawlers/${name}`);
    const manifest = JSON.parse(readFileSync(`crawlers/${name}`, 'utf8'));
    const output = outputPath(manifest.source);
    if (strictScripts) scriptPath(manifest.script);
    for (const [other, otherName] of seen) {
      if (output === other || output.startsWith(`${other}/`) || other.startsWith(`${output}/`)) throw new Error(`Output collision: ${otherName} and ${name}`);
    }
    seen.set(output, name);
    if (manifest.browser !== undefined && !['chromium', 'firefox', 'webkit'].includes(manifest.browser)) throw new Error(`Invalid browser in ${name}`);
    const period = periodStart(manifest.frequency, date);
    const signature = createHash('sha256').update(JSON.stringify([manifest.source, manifest.frequency, manifest.script, manifest.browser ?? null])).digest('hex');
    const previous = schedule[name]?.signature === signature ? schedule[name].period : undefined;
    const selected = due(manifest.frequency, date, manual, previous);
    return { ...manifest, id: name, output, signature, period, selected };
  });
}

function childEnv() {
  const env = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT', 'WINDIR', 'CRAWL_LIMIT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function collect(manual, date) {
  const selected = loadManifests(date, manual, undefined, { strictScripts: false }).filter(manifest => manifest.selected);
  if (manual && selected.length === 0) throw new Error('Manual run has no crawler manifests');
  let browserErrors = [];
  noSymlinks(browserErrorsFile, true);
  try { browserErrors = JSON.parse(readFileSync(browserErrorsFile, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Invalid browser installation state');
  }
  if (!Array.isArray(browserErrors) || browserErrors.some(browser => !['chromium', 'firefox', 'webkit'].includes(browser))) throw new Error('Invalid browser installation state');
  const entries = [];
  const errors = [];
  for (const manifest of selected) {
    try {
      if (browserErrors.includes(manifest.browser)) throw new Error('Browser installation failed');
      const child = spawnSync(process.execPath, [scriptPath(manifest.script)], {
        cwd: root, env: childEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      });
      if (child.error || child.status !== 0) throw new Error('Crawler process failed');
      let records;
      try { records = JSON.parse(child.stdout); } catch { throw new Error('Crawler returned invalid JSON'); }
      if (!Array.isArray(records)) throw new Error('Crawler must return a JSON array');
      entries.push({ id: manifest.id, signature: manifest.signature, period: manifest.period, manual, source: manifest.source, output: manifest.output, records });
    } catch (error) {
      errors.push({ id: manifest.id, error: error.message });
    }
  }
  noSymlinks(stateFile, true);
  writeFileSync(stateFile, JSON.stringify(entries));
  noSymlinks(errorsFile, true);
  writeFileSync(errorsFile, JSON.stringify(errors));
  console.log(`Collected ${entries.length} sources; ${errors.length} failed`);
}

function readState() {
  noSymlinks(stateFile);
  const entries = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (!Array.isArray(entries)) throw new Error('Invalid crawl state');
  const seen = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry.records) || typeof entry.id !== 'string' || !entry.id.endsWith('.json') || entry.id.includes('/') ||
        !/^[a-f0-9]{64}$/.test(entry.signature) || typeof entry.period !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(entry.period) ||
        !Number.isFinite(Date.parse(entry.period)) || new Date(entry.period).toISOString() !== entry.period ||
        typeof entry.manual !== 'boolean' || entry.output !== outputPath(entry.source) ||
        [...seen].some(other => other === entry.output || other.startsWith(`${entry.output}/`) || entry.output.startsWith(`${other}/`))) throw new Error('Invalid crawl state entry');
    seen.add(entry.output);
  }
  return entries;
}

function validateDataDirectory(dir) {
  let stat;
  try { stat = lstatSync(dir); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Protected output directory: ${dir}`);
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const entry = lstatSync(file);
    if (entry.isDirectory()) {
      validateDataDirectory(file);
    } else {
      if (entry.isSymbolicLink() || !entry.isFile() || !name.endsWith('.yml')) throw new Error(`Protected existing path: ${file}`);
      let value;
      try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`Existing output must be a JSON array: ${file}`); }
      if (!Array.isArray(value)) throw new Error(`Existing output must be a JSON array: ${file}`);
    }
  }
}

function apply() {
  const collected = readState();
  const schedule = readSchedule();
  const manifests = loadManifests(new Date(), true, schedule, { strictScripts: false });
  for (const entry of collected) {
    const current = manifests.find(manifest => manifest.id === entry.id);
    if (!current || current.signature !== entry.signature || current.output !== entry.output) throw new Error(`Manifest changed after collection: ${entry.id}`);
  }
  const entries = collected.filter(entry => entry.manual || schedule[entry.id]?.signature !== entry.signature || schedule[entry.id].period < entry.period);
  for (const entry of entries) {
    const conflicting = manifests.find(manifest =>
      (manifest.output === entry.output && manifest.source !== entry.source) ||
      manifest.output.startsWith(`${entry.output}/`) || entry.output.startsWith(`${manifest.output}/`));
    if (conflicting) throw new Error(`Output collision after update: ${entry.output}`);
  }
  for (const domain of new Set(entries.map(entry => entry.output.split('/')[0]))) validateDataDirectory(domain);
  // Validate every input before writing anything.
  const writes = entries.filter(entry => entry.records.length).map(entry => {
    noSymlinks(entry.output, true);
    let previous = [];
    try { previous = JSON.parse(readFileSync(entry.output, 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Existing output is not a JSON array: ${entry.output}`);
    }
    if (!Array.isArray(previous)) throw new Error(`Existing output is not a JSON array: ${entry.output}`);
    return [entry.output, JSON.stringify([...previous, ...entry.records], null, 2) + '\n'];
  });
  for (const [file, contents] of writes) {
    mkdirSync(path.dirname(file), { recursive: true });
    noSymlinks(file, true);
    writeFileSync(file, contents);
  }
  if (entries.length) {
    for (const entry of entries) {
      const previous = schedule[entry.id];
      if (previous?.signature !== entry.signature || previous.period < entry.period) schedule[entry.id] = { signature: entry.signature, period: entry.period };
    }
    noSymlinks(scheduleFile, true);
    writeFileSync(scheduleFile, JSON.stringify({ version: 1, manifests: schedule }, null, 2) + '\n');
    writes.push([scheduleFile]);
  }
  noSymlinks(notifyFile, true);
  writeFileSync(notifyFile, JSON.stringify(entries.filter(entry => entry.records.length)));
  noSymlinks(outputFile, true);
  writeFileSync(outputFile, writes.map(([file]) => file).join('\n') + (writes.length ? '\n' : ''));
}

async function notify() {
  const url = process.env.WEBHOOK_URL;
  if (!url) return;
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Invalid webhook URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid webhook protocol');
  noSymlinks(notifyFile);
  const entries = JSON.parse(readFileSync(notifyFile, 'utf8'));
  if (!Array.isArray(entries)) throw new Error('Invalid notification state');
  for (const { source, records } of entries) {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source, records }), redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
    } catch { throw new Error('Webhook request failed'); }
    if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
  }
}

function browsers(manual, date) {
  const selected = loadManifests(date, manual, undefined, { strictScripts: false }).filter(manifest => manifest.selected);
  if (manual && selected.length === 0) throw new Error('Manual run has no crawler manifests');
  const selectedBrowsers = [...new Set(selected.map(manifest => manifest.browser).filter(Boolean))];
  const failed = [];
  for (const browser of selectedBrowsers) {
    try {
      execFileSync('npm', ['exec', '--no', '--', 'playwright', 'install', '--with-deps', browser], { stdio: 'inherit', env: childEnv() });
    } catch {
      failed.push(browser);
    }
  }
  noSymlinks(browserErrorsFile, true);
  writeFileSync(browserErrorsFile, JSON.stringify(failed));
}

function checkErrors() {
  noSymlinks(errorsFile);
  const errors = JSON.parse(readFileSync(errorsFile, 'utf8'));
  if (!Array.isArray(errors)) throw new Error('Invalid crawler error state');
  if (errors.length) {
    for (const error of errors) console.error(`Crawler ${JSON.stringify(error.id)}: ${error.error}`);
    throw new Error(`${errors.length} crawler(s) failed`);
  }
}

async function main() {
  const manual = process.env.CRAWL_MANUAL === 'true';
  const date = process.env.CRAWL_TIME ? new Date(process.env.CRAWL_TIME) : new Date();
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid crawl time');
  switch (process.argv[2]) {
    case 'browsers': browsers(manual, date); break;
    case 'collect': collect(manual, date); break;
    case 'apply': apply(); break;
    case 'notify': await notify(); break;
    case 'check': checkErrors(); break;
    default: throw new Error('Expected browsers, collect, apply, notify, or check');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
