import { createRequire } from 'node:module';
import { outputPath } from '../crawl/scheduler.lib.ts';

const { githubClient } = createRequire(import.meta.url)(
  'mobx-github',
) as typeof import('mobx-github');
export { githubClient };

githubClient.baseURI = `${(process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '')}/`;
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

export const engines = [
  'Copilot',
  'OpenAI Codex',
  'Gemini CLI',
  'Claude Code',
  'Qoder CLI',
  'Kimi CLI',
  'Kilo CLI',
];
export const frequencies = ['Hourly', 'Daily', 'Weekly', 'Monthly'];

export type Source = { name: string; url: string };
export type SourceMarker = { parent: number; key: string };

export function issueNumber(value: unknown) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value)))
    throw new Error('Invalid issue number');

  return Number(value);
}

export function repoPath(repo: string) {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error('Invalid repository');

  return `repos/${repo}`;
}

export async function pages<T>(path: string): Promise<T[]> {
  const result: T[] = [];

  for (let page = 1; ; page++) {
    const { body: batch } = await githubClient.get<T[]>(
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
    );

    if (!Array.isArray(batch)) throw new Error(`Expected paginated array from ${path}`);
    result.push(...batch);
    if (batch.length < 100) return result;
  }
}

export const safeTitle = (title: string) =>
  [
    ...title
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, ''),
  ]
    .slice(0, 60)
    .join('')
    .replace(/-+$/g, '') || 'request';

export function validateSources(sources: unknown): Source[] {
  if (!Array.isArray(sources) || !sources.length) throw new Error('Discovery returned no sources');

  const seen = new Set<string>();
  const outputs = new Set<string>();
  const valid: Source[] = [];

  for (const source of sources) {
    try {
      if (
        !source ||
        typeof source !== 'object' ||
        !('name' in source) ||
        !('url' in source) ||
        typeof source.name !== 'string' ||
        !source.name.trim() ||
        typeof source.url !== 'string'
      )
        throw new Error('Invalid source');

      const url = new URL(source.url);

      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        [...url.searchParams.keys()].some(key =>
          /token|secret|password|credential|api.?key|signature|auth/i.test(key),
        )
      )
        throw new Error('Source URL must be HTTP(S), without credentials');

      const output = outputPath(source.url);

      if (seen.has(source.url)) throw new Error(`Duplicate source URL: ${source.url}`);
      if (
        [...outputs].some(
          other =>
            other === output || other.startsWith(output + '/') || output.startsWith(other + '/'),
        )
      )
        throw new Error(`Source output collision: ${output}`);
      outputs.add(output);
      seen.add(source.url);
      valid.push({ name: source.name.trim(), url: source.url });
    } catch (error) {
      console.warn('Skipping invalid source:', error);
    }
  }
  if (!valid.length) throw new Error('No usable sources');

  return valid;
}

export const marker = (data: SourceMarker) =>
  `<!-- source-task:${Buffer.from(JSON.stringify(data)).toString('base64url')} -->`;

export function readMarker(body: string | null | undefined): SourceMarker {
  const match = String(body || '').match(/<!-- source-task:([A-Za-z0-9_-]+) -->/);

  if (!match) throw new Error('Missing source task marker');

  const data: unknown = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));

  if (
    !data ||
    typeof data !== 'object' ||
    !('parent' in data) ||
    !('key' in data) ||
    typeof data.parent !== 'number' ||
    typeof data.key !== 'string'
  )
    throw new Error('Invalid source task marker');

  return { parent: data.parent, key: data.key };
}
