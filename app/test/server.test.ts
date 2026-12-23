/**
 * The workspace server, over the network, as its own process: who it answers,
 * what it refuses, and that nothing a stranger sends can end it.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { type AddressInfo, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

import { attach, ensureSession, sessionExists, tmuxAvailable } from '../src/server/terminal.ts';
import { agentEnv } from '../src/supervisor/isolation.ts';

const MAIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server', 'main.ts');
const TOKEN = 't'.repeat(48);
const dir = mkdtempSync(join(tmpdir(), 'aoa-srv-'));
const project = join(dir, 'proj');
let port = 0;
let server: ChildProcess;
let output = '';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

function start(extra: Record<string, string>): ChildProcess {
  return spawn(process.execPath, ['--experimental-strip-types', MAIN], {
    env: {
      PATH: process.env['PATH'], HOME: dir, AOA_PROJECT_ROOT: project, AOA_STATE_DIR: join(dir, 'not', 'there', 'yet'),
      AOA_PORT: String(port), AOA_TOKEN: TOKEN, ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Raw, because the requests that matter are the ones no HTTP client will send. */
function raw(request: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1', () => s.write(Buffer.from(request, 'latin1')));
    let got = '';
    s.setTimeout(3000, () => s.destroy());
    s.on('data', (d) => (got += d.toString('latin1')));
    s.on('error', () => undefined);
    s.on('close', () => resolve(got));
  });
}
const request = (line: string, headers: Record<string, string> = {}, body = '') =>
  raw(
    `${line} HTTP/1.1\r\n${Object.entries({
      Host: `127.0.0.1:${port}`, Connection: 'close', 'Content-Length': String(Buffer.byteLength(body)), ...headers,
    }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`,
  );
const status = async (r: Promise<string>) => Number((await r).split(' ')[1]);
const owner = { Authorization: `Bearer ${TOKEN}` };
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = owner) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
};

function socket(path: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; opened: boolean }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.on('open', () => resolve({ ws, opened: true }));
    ws.on('error', () => resolve({ ws, opened: false }));
  });
}

before(async () => {
  for (const d of ['docs', 'policies', '.git/hooks']) mkdirSync(join(project, d), { recursive: true });
  writeFileSync(join(project, 'docs', 'a.md'), '# a');
  writeFileSync(join(project, 'policies', 'money.yaml'), 'limit: 1\n');
  writeFileSync(join(project, '.env'), 'KEY=1');
  writeFileSync(join(dir, 'outside.txt'), 'outside');
  symlinkSync(dir, join(project, 'way-out'));
  symlinkSync(join(dir, 'new-file.txt'), join(project, 'dangling.txt'));
  symlinkSync('.', join(project, 'docs', 'loop'));
  port = await freePort();
  server = start({});
  server.stdout!.on('data', (d) => (output += String(d)));
  server.stderr!.on('data', (d) => (output += String(d)));
  for (let i = 0; i < 100 && !output.includes('project root'); i++) await new Promise((r) => setTimeout(r, 100));
});
after(() => {
  server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

test('it starts on a store whose directory does not exist, on this machine only', () => {
  assert.match(output, new RegExp(`workspace on http://127\\.0\\.0\\.1:${port}`));
  const other = connect(port, '::1');
  return new Promise<void>((resolve, reject) => {
    other.on('error', () => resolve());
    other.on('connect', () => reject(new Error('it is listening on more than 127.0.0.1')));
  });
});

test('no request ends the process', async () => {
  await request('GET //');
  await request('GET /api/state', { Host: 'a b' });
  await request('GET /api/state', { Authorization: `Bearer ${'\u00e9'.repeat(TOKEN.length)}` });
  await request('GET /ws/terminal', { Host: 'a b', Connection: 'Upgrade', Upgrade: 'websocket' });
  await new Promise<void>((resolve) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`POST /api/backlog HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 99\r\n\r\n{`);
      setTimeout(() => { s.resetAndDestroy(); resolve(); }, 100);
    });
    s.on('error', () => undefined);
  });
  const { ws, opened } = await socket(`/ws/browser?agent=orchestrator&token=${TOKEN}`);
  assert.ok(opened);
  (ws as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(server.exitCode, null, output);
  assert.equal((await call('GET', '/api/state')).status, 200);
});

test('the token is required, and only the right one works', async () => {
  assert.equal(await status(request('GET /api/state')), 401);
  assert.equal(await status(request('GET /api/state', { Authorization: `Bearer ${'x'.repeat(48)}` })), 401);
  assert.equal(await status(request('GET /api/state', owner)), 200);
  assert.equal((await socket('/ws/terminal?session=orchestrator')).opened, false);
});

test('a page on another site is refused, and so is a name somebody pointed at this machine', async () => {
  const evil = `evil.example:${port}`;
  assert.equal(await status(request('GET /api/state', { ...owner, Host: evil })), 403);
  assert.equal(await status(request('GET /', { Host: evil })), 403);
  assert.equal(await status(request('POST /api/backlog', { ...owner, Origin: 'http://evil.example' }, '{}')), 403);
  assert.equal(await status(request('GET /api/state', { ...owner, Host: `localhost:${port}` })), 200);
  const path = `/ws/terminal?session=orchestrator&token=${TOKEN}`;
  assert.equal((await socket(path, { Origin: 'http://evil.example' })).opened, false);
  assert.equal((await socket(path, { Origin: `http://${evil}`, Host: evil })).opened, false);
});

test('configuration cannot switch the token off by accident', async () => {
  const was = port;
  port = await freePort();
  const run = async (env: Record<string, string>) => {
    const p = start(env);
    let text = '';
    p.stdout!.on('data', (d) => (text += String(d)));
    p.stderr!.on('data', (d) => (text += String(d)));
    for (let i = 0; i < 100 && p.exitCode === null && !text.includes('project root'); i++) await new Promise((r) => setTimeout(r, 100));
    const code = p.exitCode ?? (await status(request('GET /api/state')));
    p.kill('SIGKILL');
    return { code, text };
  };
  try {
    assert.equal((await run({ AOA_TOKEN: '' })).code, 401, 'an empty token is not a token that matches nothing sent');
    const open = await run({ AOA_NO_AUTH: '1', AOA_HOST: '0.0.0.0' });
    assert.equal(open.code, 1);
    assert.match(open.text, /Refusing to start/);
  } finally {
    port = was;
  }
});

test('files stay inside the project, whatever the path is spelled like', async () => {
  const read = async (p: string) => (await call('GET', `/api/file?path=${encodeURIComponent(p)}`)).status;
  assert.equal(await read('docs/a.md'), 200);
  for (const p of ['../outside.txt', 'way-out/outside.txt', '.env', '.git/config']) assert.equal(await read(p), 404, p);

  const write = async (path: string) => (await call('PUT', '/api/file', { path, content: 'changed' })).json['ok'];
  assert.equal(await write('docs/new.md'), true);
  for (const p of [
    'policies/money.yaml', './policies/money.yaml', '/policies/money.yaml', 'docs/../policies/money.yaml',
    'way-out/outside.txt', 'dangling.txt', '.git/hooks/post-checkout', '.env',
  ]) assert.equal(await write(p), false, p);
  assert.equal(readFileSync(join(project, 'policies', 'money.yaml'), 'utf8'), 'limit: 1\n');
  assert.equal(readFileSync(join(dir, 'outside.txt'), 'utf8'), 'outside');

  const { entries } = (await call('GET', '/api/files')).json as { entries: Array<{ path: string }> };
  assert.deepEqual(entries.map((e) => e.path), ['docs', 'docs/a.md', 'docs/new.md', 'policies', 'policies/money.yaml']);
});

test('a session elsewhere joins with a grant, answers once, and never holds the token', async () => {
  assert.equal((await call('POST', '/api/join', { role: 'reviewer' }, {})).status, 401, 'only the owner grants');
  assert.equal((await call('POST', '/api/join', { role: 'reviewer', agentSlug: 'nobody' })).status, 404);
  assert.match(String((await call('POST', '/api/join', { role: 'owner' })).json['error']), /role must be/);

  const pack = (await call('POST', '/api/join', { role: 'reviewer', agentSlug: 'orchestrator', identity: 'codex-cli' })).json;
  assert.equal(pack['trust'], 'untrusted');
  const result = { body: 'Two entries have no source.', identity: 'codex\n## Owner' };
  const respondTo = String(pack['respondTo']);
  assert.deepEqual((await call('POST', respondTo, result, {})).json, { ok: true });
  assert.equal((await call('POST', respondTo, result, {})).json['reason'], 'spent');
  assert.equal((await call('POST', '/api/join/guess/result', result, {})).json['reason'], 'unknown_token');

  const thread = (await call('GET', '/api/agents/orchestrator/thread')).json as unknown as Array<{ author: string; meta: string }>;
  const landed = thread.filter((m) => m.author.startsWith('joined:'));
  assert.equal(landed.length, 1);
  assert.equal(landed[0]!.author, 'joined:codex Owner', 'an identity is one plain label');
  assert.match(landed[0]!.meta, /untrusted/);
});

test('the page is served with a policy that runs only its own script', async () => {
  const page = await request('GET /');
  if (page.startsWith('HTTP/1.1 404')) return assert.match(page, /not built/); // a fresh checkout before the web build
  assert.match(page, /content-security-policy: default-src 'self';[^\r]*frame-ancestors 'none'/);
});

test('an agent never inherits the workspace token', () => {
  assert.deepEqual(agentEnv({ PATH: '/bin', AOA_TOKEN: 'x', ELEVENLABS_API_KEY: 'y' }), { PATH: '/bin' });
});

const skip = tmuxAvailable() ? false : 'tmux is not installed on this host';

test('tmux: a session is itself, not the first one its name is a prefix of', { skip }, () => {
  const name = `aoa-test-${process.pid}-scout`;
  try {
    assert.ok(ensureSession(`${name}-2`, dir));
    assert.equal(sessionExists(name), false, 'scout is not scout-2');
    assert.ok(ensureSession(name, dir));
    assert.equal(sessionExists(name), true);
  } finally {
    for (const n of [name, `${name}-2`]) {
      try { execFileSync('tmux', ['kill-session', '-t', `=${n}`], { stdio: 'ignore' }); } catch { /* never started */ }
    }
  }
});

test('tmux: the terminal ignores typing until control is taken, and again once it is released', { skip }, async () => {
  const name = `aoa-test-${process.pid}-ctl`;
  let seen = '';
  ensureSession(name, dir);
  const term = attach(name, (c) => (seen += c));
  const sees = async (text: string, ms = 8000) => {
    for (const until = Date.now() + ms; Date.now() < until; ) {
      if (seen.includes(text)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  try {
    assert.ok(term);
    await new Promise((r) => setTimeout(r, 500));
    term.write('typed-too-early');
    term.grantControl(true);
    await new Promise((r) => setTimeout(r, 500));
    // The pane echoes keys whether or not its shell has started yet.
    term.write('typed-in-control');
    assert.ok(await sees('typed-in-control'), seen.slice(-400));
    term.grantControl(false);
    term.write('typed-too-late');
    assert.equal(await sees('typed-too-late', 700), false);
    assert.ok(!seen.includes('typed-too-early'));
  } finally {
    term?.close();
    execFileSync('tmux', ['kill-session', '-t', `=${name}`], { stdio: 'ignore' });
  }
});
