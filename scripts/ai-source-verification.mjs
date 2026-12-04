import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

export function publicAddress(address) {
  const type = isIP(address);
  if (type === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (type === 6) {
    const lower = address.toLowerCase();
    // Global unicast only; excludes mapped IPv4 and non-public local ranges.
    return /^[23][0-9a-f]{0,3}:/.test(lower) && !/^2001:db8(?::|$)/.test(lower) && !/^2001:0(?::|$)/.test(lower);
  }
  return false;
}

export async function verifyUrl(input, redirects = 0) {
  if (redirects > 5) throw new Error(`Too many redirects for ${input}`);
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(key => /token|secret|password|credential|api.?key|signature|auth/i.test(key))) throw new Error(`Unsafe source URL: ${input}`);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await dns.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error(`Non-public source address: ${hostname}`);
  const selected = addresses[0];
  const result = await new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'GET', headers: { 'user-agent': 'AI-data-crawler-source-verification/1.0', range: 'bytes=0-0' },
      lookup: (_host, _options, callback) => callback(null, selected.address, selected.family),
      timeout: 10000,
    }, res => { res.destroy(); resolve({ status: res.statusCode, location: res.headers.location }); });
    req.on('timeout', () => req.destroy(new Error('Source verification timed out')));
    req.on('error', reject);
    req.end();
  });
  if (result.status >= 300 && result.status < 400 && result.location) return verifyUrl(new URL(result.location, url).href, redirects + 1);
  if (result.status < 200 || result.status >= 300) throw new Error(`Source inaccessible (${result.status}): ${input}`);
}
