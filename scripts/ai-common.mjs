import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { outputPath } from './crawl-scheduler.mjs';

export const engines = ['Copilot', 'OpenAI Codex', 'Gemini CLI', 'Claude Code', 'Qoder CLI', 'Kimi CLI', 'Kilo CLI'];
export const frequencies = ['Hourly', 'Daily', 'Weekly', 'Monthly'];

export function issueNumber(value) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid issue number');
  return Number(value);
}

export function repoPath() {
  const repo = process.env.GITHUB_REPOSITORY || '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid GITHUB_REPOSITORY');
  return `/repos/${repo}`;
}

export async function api(path, { method = 'GET', body, retries = 3 } = {}) {
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN is required');
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: ['Bearer', process.env.GH_TOKEN].join(' '), accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      // Do not retry writes whose outcome may be unknown.
      if (method !== 'GET' || attempt >= retries) throw error;
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if ((response.status === 429 || response.status >= 500) && method === 'GET' && attempt < retries) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`GitHub ${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : null;
  }
}

export async function pages(path) {
  const result = [];
  for (let page = 1; ; page++) {
    const batch = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`Expected paginated array from ${path}`);
    result.push(...batch);
    if (batch.length < 100) return result;
  }
}

export function safeTitle(title) {
  return [...title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')].slice(0, 60).join('').replace(/-+$/g, '') || 'request';
}

export function parseFields(body) {
  const fields = {};
  const matches = [...String(body || '').matchAll(/^### ([^\r\n]+)\r?\n([\s\S]*?)(?=^### [^\r\n]+\r?$|(?![\s\S]))/gm)];
  for (const match of matches) fields[match[1].trim()] = match[2].trim().replace(/^_No response_$/, '');
  for (const name of ['Content domain', 'Time span', 'Geographic scope', 'Data fields', 'Update frequency', 'AI agent']) {
    if (!fields[name]) throw new Error(`Missing issue field: ${name}`);
  }
  if (!frequencies.includes(fields['Update frequency'])) throw new Error('Unsupported frequency');
  if (!engines.includes(fields['AI agent'])) throw new Error('Unsupported AI agent');
  return fields;
}

export function validateSources(sources) {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Discovery returned no sources');
  const seen = new Set();
  const outputs = new Set();
  return sources.map(source => {
    if (typeof source?.name !== 'string' || !source.name.trim() || typeof source.url !== 'string') throw new Error('Invalid source');
    let url;
    try { url = new URL(source.url); } catch { throw new Error('Invalid source URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(key => /token|secret|password|credential|api.?key|signature|auth/i.test(key))) throw new Error('Source URL must be HTTP(S), without credentials');
    outputPath(source.url);
    const normalized = source.url;
    if (seen.has(normalized)) throw new Error(`Duplicate source URL: ${normalized}`);
    const output = outputPath(normalized);
    if ([...outputs].some(other => other === output || other.startsWith(output + '/') || output.startsWith(other + '/'))) throw new Error(`Source output collision: ${output}`);
    outputs.add(output);
    seen.add(normalized);
    return { name: source.name.trim(), url: normalized };
  });
}

export function marker(data) {
  return `<!-- source-task:${Buffer.from(JSON.stringify(data)).toString('base64url')} -->`;
}

export function readMarker(body) {
  const match = String(body || '').match(/<!-- source-task:([A-Za-z0-9_-]+) -->/);
  if (!match) throw new Error('Missing source task marker');
  return JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
}

export function isMain(url) {
  return process.argv[1] && url === pathToFileURL(process.argv[1]).href;
}
