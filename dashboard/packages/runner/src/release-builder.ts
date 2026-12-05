import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, rmSync, lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { stageApprovedDesktop, stageApprovedBrowsers } from './desktop-artifact.js';

interface Command {
  label: string;
  argv: string[];
}

interface ReleaseConfig {
  revision: string;
  workdir: string;
  commands: Command[];
}

const HASH = /^[a-f0-9]{40}$/;
const SAFE_RELATIVE = /^(?!\x2f)(?!.*(?:^|\x2f)\.\.(?:\x2f|$))[A-Za-z0-9@._+\x2f-]+$/;
const MAX_LOG = 512 * 1024;

function finish(value: Record<string, unknown>, status = 0): never {
  process.stdout.write(JSON.stringify(value));
  process.exit(status);
}

function fail(message: string, log = ''): never {
  finish({ ok: false, error: message.slice(0, 512), log: log.slice(0, MAX_LOG) }, 1);
}

function decode(): ReleaseConfig {
  const encoded = process.argv[2];
  if (encoded === undefined || encoded.length > 16_384) fail('Invalid release configuration.');
  try {
    const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ReleaseConfig;
    if (!HASH.test(value.revision) || !SAFE_RELATIVE.test(value.workdir)) {
      fail('Invalid release source binding.');
    }
    if (!Array.isArray(value.commands) || value.commands.length < 1 || value.commands.length > 8) {
      fail('Invalid release command list.');
    }
    for (const command of value.commands) {
      if (
        typeof command.label !== 'string' ||
        command.label.length < 1 ||
        command.label.length > 160 ||
        !Array.isArray(command.argv) ||
        command.argv.length < 1 ||
        command.argv.length > 32 ||
        command.argv.some(
          (part) => typeof part !== 'string' || part.length < 1 || part.length > 1024
        )
      ) {
        fail('Invalid release command.');
      }
    }
    return value;
  } catch {
    fail('Invalid release configuration.');
  }
}

function run(argv: string[], cwd: string, timeout: number): { ok: boolean; log: string } {
  const result = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: MAX_LOG * 2,
    env: {
      HOME: '/tmp',
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      CI: '1',
      B70_READONLY_DEPS: '1',
      B70_RELEASE_BUILD: '1',
      npm_config_cache: '/tmp/npm-cache',
    },
  });
  return {
    ok: result.status === 0,
    log: `${String(result.stdout ?? '')}${String(result.stderr ?? '')}`.slice(0, MAX_LOG),
  };
}

function filesBelow(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) files.push(path);
      else fail('Release output contains an unsupported file type.');
    }
  };
  visit(root);
  return files;
}

const config = decode();
const workspace = '/workspace';
const cwd = resolve(workspace, config.workdir);
if (cwd !== workspace && !cwd.startsWith(`${workspace}/`)) fail('Invalid release work directory.');
const head = run(['/usr/bin/git', 'rev-parse', 'HEAD'], workspace, 10_000);
if (!head.ok || head.log.trim() !== config.revision)
  fail('Release checkout does not match commit.');

try {
  stageApprovedBrowsers(
    '/runtime/browsers',
    join(cwd, 'build/browser-runtime'),
    join(cwd, 'ops/browsers/package.lock.json')
  );
  stageApprovedDesktop(
    '/runtime/desktop',
    join(cwd, 'build/desktop-runtime'),
    join(workspace, 'third_party/agent-workspace-linux'),
    join(cwd, 'ops/desktop/packages.lock.json')
  );
} catch (error) {
  fail(error instanceof Error ? error.message : 'Cannot stage the approved desktop runtime.');
}

const memory = run(
  [
    join(cwd, 'node_modules', '.bin', 'tsx'),
    join(cwd, 'ops', 'memory', 'stage-release.ts'),
    '/runtime/memory',
    join(cwd, 'build', 'memory-runtime'),
  ],
  cwd,
  60_000
);
let buildLog = `\n## Stage approved memory runtime\n${memory.log}`;
if (!memory.ok)
  fail('Memory runtime could not be staged; the active version was not changed.', buildLog);

for (const command of config.commands) {
  const result = run(command.argv, cwd, 20 * 60_000);
  buildLog += `\n## ${command.label}\n${result.log}`;
  if (!result.ok) fail(`${command.label} failed; the active version was not changed.`, buildLog);
}

// Publish the same complete artifact as the normal production build. A second
// bundling pass here used to omit the native modules and change bundle flags.
const prepared = join(cwd, 'build', 'observatory-release');
const artifact = join(workspace, '.b70-release');
let artifactDigest: string;
try {
  const manifestPath = join(prepared, 'manifest.json');
  if (!lstatSync(manifestPath).isFile()) throw new Error('Invalid production manifest.');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    version: number;
    target: string;
    revision: string;
    compatibility: number;
    artifactDigest: string;
    files: Array<{ file: string; sha256: string }>;
  };
  const declared = manifest.files;
  const actual = filesBelow(prepared)
    .filter((path) => path !== manifestPath)
    .map((path) => ({
      file: relative(prepared, path),
      sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    }));
  const names = new Set(actual.map(({ file }) => file));
  const required = [
    'server.cjs',
    'runner.mjs',
    'web/index.html',
    'runtime/memory/vec0.so',
    'runtime/pi-env',
    'node_modules/sharp/package.json',
  ];
  artifactDigest = createHash('sha256').update(JSON.stringify(actual)).digest('hex');
  if (
    manifest.version !== 1 ||
    manifest.target !== 'observatory' ||
    manifest.revision !== config.revision ||
    manifest.compatibility !== 1 ||
    manifest.artifactDigest !== artifactDigest ||
    JSON.stringify(declared) !== JSON.stringify(actual) ||
    !required.every((file) => names.has(file))
  )
    throw new Error('Production artifact does not match the selected release and manifest.');
  rmSync(artifact, { recursive: true, force: true });
  cpSync(prepared, artifact, { recursive: true, dereference: false, errorOnExist: true });
} catch (error) {
  fail(
    error instanceof Error ? error.message : 'Production artifact verification failed.',
    buildLog
  );
}

finish({
  ok: true,
  artifactRelativePath: '.b70-release',
  artifactDigest,
  log: buildLog.slice(0, MAX_LOG),
});
