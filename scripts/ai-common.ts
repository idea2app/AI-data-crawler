import { createRequire } from 'node:module';
import { outputPath } from './crawl-scheduler.lib.ts';

const { githubClient } = createRequire(import.meta.url)('mobx-github');
export { githubClient };

githubClient.use(({ request }, next) => {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('GH_TOKEN is required');
  request.headers = {
    ...request.headers,
    authorization: ['Bearer', token].join(' '),
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  return next();
});

export const engines = ['Copilot', 'OpenAI Codex', 'Gemini CLI', 'Claude Code', 'Qoder CLI', 'Kimi CLI', 'Kilo CLI'];
export const frequencies = ['Hourly', 'Daily', 'Weekly', 'Monthly'];

export function issueNumber(value) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid issue number');
  return Number(value);
}

export function repoPath(repo) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid repository');
  return `/repos/${repo}`;
}

export async function api(path) {
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  const url = new URL(path.replace(/^\//, ''), `${base.replace(/\/$/, '')}/`);
  if (url.origin !== new URL(base).origin) throw new Error('Invalid GitHub API path');
  return (await githubClient.get(url.href)).body;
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

export const safeTitle = title => [...title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')].slice(0, 60).join('').replace(/-+$/g, '') || 'request';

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
