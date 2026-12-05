import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const cidfile = path.join(root, 'sandbox-container.cid');
const suffix = randomBytes(5).toString('hex');
const network = `source-sample-${suffix}`;
const bridge = `cs${suffix}`;
const privateRanges = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
];
const command = (name: string, args: string[]) => {
  const result = spawnSync(name, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${name} failed: ${result.stderr || result.error?.message}`);
  return result.stdout.trim();
};
const rules: string[][] = [];
const rule = (chain: string, args: string[]) => {
  command('sudo', ['iptables', '-w', '-I', chain, '1', ...args]);
  rules.push([chain, ...args]);
};
const bind = (source: string, target: string, readonly = false) =>
  `type=bind,source=${path.join(root, source)},target=${target}${readonly ? ',readonly' : ''}`;
const args = [
  'run', '--rm', '--init', '--log-driver', 'none', '--cidfile', cidfile,
  '--network', network, '--read-only', '--cap-drop', 'ALL',
  '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1',
  '--sysctl', 'net.ipv6.conf.default.disable_ipv6=1',
  '--security-opt', 'no-new-privileges', '--pids-limit', '256',
  '--memory', '3g', '--cpus', '2', '--shm-size', '1g',
  '--user', `${process.getuid!()}:${process.getgid!()}`, '--workdir', '/work',
  '--mount', bind('sandbox-source', '/work'),
  '--mount', bind('sandbox-scratch', '/scratch'),
  '--mount', bind('sandbox-output', '/result'),
  '--mount', bind('sandbox-plan.yml', '/input.yml', true),
  '--mount', bind('trusted/scripts', '/trusted/scripts', true),
  '--mount', bind('trusted/node_modules', '/trusted/node_modules', true),
  '--mount', bind('trusted/package.json', '/trusted/package.json', true),
  '--env', 'HOME=/scratch/home', '--env', 'TMPDIR=/scratch/tmp',
  '--env', 'HTTP_PROXY=', '--env', 'HTTPS_PROXY=', '--env', 'ALL_PROXY=', '--env', 'NO_PROXY=',
  'source-sample-isolated:local',
  '/trusted/node_modules/.bin/zx', '/trusted/scripts/implement-source-run.sample.ts',
  '--plan', '/input.yml', '--artifact', '/result/sample.yml',
];
let networkCreated = false;
try {
  const security = JSON.parse(command('docker', ['info', '--format', '{{json .SecurityOptions}}'])) as string[];
  if (!security.some(value => value.startsWith('name=seccomp')) ||
      !security.some(value => value.startsWith('name=apparmor')))
    throw new Error('Docker seccomp and AppArmor are required');
  command('docker', ['network', 'create', '--driver', 'bridge', '--ipv6=false',
    '--opt', `com.docker.network.bridge.name=${bridge}`, network]);
  networkCreated = true;
  rule('INPUT', ['-i', bridge, '-j', 'DROP']);
  for (const range of privateRanges) rule('DOCKER-USER', ['-i', bridge, '-d', range, '-j', 'DROP']);
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let bytes = 0;
  let aborted = false;
  const abort = async () => {
    if (aborted) return;
    aborted = true;
    try {
      const id = (await readFile(cidfile, 'utf8')).trim();
      if (/^[a-f0-9]{64}$/.test(id)) spawnSync('docker', ['kill', id], { stdio: 'ignore' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(error);
    }
    child.kill('SIGTERM');
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 1_000_000) void abort();
      else process.stderr.write(chunk);
    });
  }
  const timer = setTimeout(() => { void abort(); }, 600_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (aborted || code !== 0) throw new Error('Isolated source sampling failed or exceeded its limits');
  } finally {
    clearTimeout(timer);
  }
} finally {
  if (networkCreated) command('docker', ['network', 'rm', network]);
  for (const [chain, ...args] of rules.reverse()) command('sudo', ['iptables', '-w', '-D', chain, ...args]);
}
