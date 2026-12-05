import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';

export function publicAddress(address) {
  if (!isIP(address)) return false;
  const parsed = ipaddr.parse(address);
  if (parsed.range() !== 'unicast') return false;
  return parsed.kind() === 'ipv4' || parsed.match(ipaddr.parse('2000::'), 3);
}

export async function verifyUrl(input, redirects = 0) {
  if (redirects > 5) throw new Error(`Too many redirects for ${input}`);
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(key => /token|secret|password|credential|api.?key|signature|auth/i.test(key))) throw new Error(`Unsafe source URL: ${input}`);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await dns.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error(`Non-public source address: ${hostname}`);
  const selected = addresses[0];
  const dispatcher = new Agent({
    connect: {
      lookup: (_host, options, callback) => {
        if (options.all) callback(null, [selected]);
        else callback(null, selected.address, selected.family);
      },
    },
  });
  let status, location;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'user-agent': 'AI-data-crawler-source-verification/1.0', range: 'bytes=0-0' },
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      dispatcher,
    });
    status = response.status;
    location = response.headers.get('location');
    await response.body?.cancel();
  } finally {
    await dispatcher.destroy();
  }
  if (status >= 300 && status < 400 && location) return verifyUrl(new URL(location, url).href, redirects + 1);
  if (status < 200 || status >= 300) throw new Error(`Source inaccessible (${status}): ${input}`);
}
