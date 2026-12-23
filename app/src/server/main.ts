import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import { emit, open } from '../store/db.ts';
import * as api from './api.ts';
import * as files from './files.ts';
import { thread } from '../supervisor/messages.ts';
import { proposePlan, applyPlan, listPlans, rejectPlan } from '../orchestrator/plan.ts';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as term from './terminal.ts';
import { dbPathFor, paneName, stateDir } from '../supervisor/workspace.ts';
import * as browser from './browser.ts';
import { doctorCached } from './doctor.ts';
import { deliverAndWake } from '../supervisor/messages.ts';
import { installEventHook } from '../supervisor/hooks.ts';
import { ensureOrchestrator } from '../orchestrator/bootstrap.ts';
import { type JoinRole, grantJoin, submitResult } from '../orchestrator/join.ts';
import { loadHarnessesFor } from '../acp/capabilities.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
// The built UI. `npm run build` in web/ produces it; dev uses Vite's own server.
const WEB = join(HERE, '..', '..', 'web', 'dist');

const projectRoot = process.env['AOA_PROJECT_ROOT'] ?? process.cwd();
// Beside the project, never inside the skill: an upgrade must not be able to
// delete a fleet's memory, and one checkout has to drive any number of projects.
const dbPath = dbPathFor(projectRoot);
const port = Number(process.env['AOA_PORT'] ?? 8787);
// This machine only, unless someone says otherwise. Traffic is plain HTTP, so
// the token crosses whatever network this is opened to in the clear.
const host = process.env['AOA_HOST'] || '127.0.0.1';
const LOOPBACK = host === 'localhost' || host === '::1' || /^127\./.test(host);

/**
 * Workspace auth is the ENTIRE security boundary.
 *
 * The workspace carries owner authority and a real shell, so a logged-in
 * browser is the machine. A network control such as a private mesh is not
 * authentication and does not survive a stolen device or a browser left open.
 * A token is the floor, not the ceiling.
 *
 * `||`, not `??`: an empty AOA_TOKEN is a mistake, and an empty token would
 * match a request that sent none.
 */
const TOKEN = process.env['AOA_TOKEN'] || randomBytes(24).toString('base64url');
const REQUIRE_AUTH = process.env['AOA_NO_AUTH'] !== '1';
if (!REQUIRE_AUTH && !LOOPBACK) {
  process.stderr.write(`AOA_NO_AUTH=1 serves an owner shell to anyone who can reach ${host}. Refusing to start.\n`);
  process.exit(1);
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();
/** Digests, so neither the length nor the encoding of what was sent matters. */
const isToken = (got: string): boolean => timingSafeEqual(digest(got), digest(TOKEN));

function authorized(req: IncomingMessage): boolean {
  if (!REQUIRE_AUTH) return true;
  const raw = req.headers.authorization ?? '';
  return raw.startsWith('Bearer ') && isToken(raw.slice(7));
}

// Behind a TLS terminator the browser's Origin is the public name while Host is
// the internal one; AOA_PUBLIC_ORIGIN names what to accept then.
const PUBLISHED = (process.env['AOA_PUBLIC_ORIGIN'] ?? '').split(',').map((o) => o.trim()).filter(Boolean);

function hostname(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return '';
  }
}

/**
 * Is this request addressed to a name we answer to?
 *
 * A web page can point its own domain at 127.0.0.1 (DNS rebinding) and become
 * same-origin with this server. It cannot do that to an IP address or to
 * `localhost`, so those pass and any other name has to be one we were given.
 */
function knownHost(req: IncomingMessage): boolean {
  const name = hostname(`http://${req.headers.host ?? ''}`);
  return (
    name === 'localhost' || name === host || isIP(name.replace(/^\[|\]$/g, '')) !== 0 ||
    (name !== '' && PUBLISHED.some((o) => hostname(o) === name))
  );
}

/** The whole origin is compared — scheme, host, port. Null when the client is not a browser. */
function sameOrigin(req: IncomingMessage): boolean | null {
  const origin = req.headers.origin;
  if (origin === undefined) return null;
  return origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}` || PUBLISHED.includes(origin);
}

const MAX_BODY = 5_000_000;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};
/**
 * Everything on screen was written by an agent, or by whatever an agent read.
 * React and the markdown renderer escape it; this is what holds if one of them
 * ever does not. xterm writes its own <style>, hence the one 'unsafe-inline'.
 */
const PAGE_HEADERS = {
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

const db = open(dbPath);
ensureOrchestrator(db);
installEventHook();
loadHarnessesFor(projectRoot);

type Handler = (
  body: unknown,
  q: URLSearchParams,
  params: string[],
) => unknown | Promise<unknown>;

/**
 * The one route the workspace token does not guard: the joiner never gets that
 * token. The grant in the path is the credential — random, single-use, expiring
 * — and all it buys is one message marked untrusted.
 */
const JOIN_RESULT = /^\/api\/join\/([^/]+)\/result$/;
/** A label a stranger chose. One short line, so it cannot pass for anything else in a thread. */
const identityOf = (v: unknown): string => String(v ?? 'unknown').replace(/[^\w .@:/-]/g, '').slice(0, 64) || 'unknown';

const routes: Array<[string, RegExp, Handler]> = [
  ['GET', /^\/api\/state$/, () => ({
    agents: api.listAgents(db).map((a) => api.agentView(db, a)),
    channels: api.channels(db),
    needsYou: api.needsYou(db),
    fleet: api.fleetStatus(db),
    backlog: api.listBacklog(db),
    notices: api.recentNotices(db),
    orchestrator: api.getAgentBySlug(db, 'orchestrator')?.slug ?? null,
  })],
  ['GET', /^\/api\/doctor$/, async () => ({
    checks: await doctorCached({
      projectRoot,
      stateDir: stateDir(projectRoot),
      orchestratorHarness: api.getAgentBySlug(db, 'orchestrator')?.harness ?? null,
    }),
  })],
  ['GET', /^\/api\/agents$/, () => api.listAgents(db).map((a) => api.agentView(db, a))],
  ['GET', /^\/api\/agents\/([^/]+)$/, (_b, _q, p) => {
    const a = api.getAgentBySlug(db, p[0]!);
    return a ? api.agentView(db, a) : null;
  }],
  ['GET', /^\/api\/agents\/([^/]+)\/thread$/, (_b, q, p) => {
    const a = api.getAgentBySlug(db, p[0]!);
    if (!a) return null;
    return thread(db, a.id, Number(q.get('after') ?? 0));
  }],
  ['POST', /^\/api\/agents\/([^/]+)\/message$/, (b, _q, p) => {
    const a = api.getAgentBySlug(db, p[0]!);
    if (!a) return null;
    const body = b as { text: string; author?: string };
    if (!body.text?.trim()) return { error: 'empty message' };
    // Delivered, not merely appended: a human follow-up in an agent's thread
    // is the one message that wakes it (asymmetric on purpose — see
    // shouldWakeOnMessage). The precondition then sees the queued delivery.
    return deliverAndWake(db, {
      to: a, kind: 'human', author: body.author ?? 'human:owner', body: body.text, wakeReason: 'human',
    });
  }],
  ['GET', /^\/api\/agents\/([^/]+)\/docs$/, (_b, _q, p) => {
    const a = api.getAgentBySlug(db, p[0]!);
    if (!a) return null;
    return { relevant: files.relevantTo(projectRoot, a.slug, a.docs_ref) };
  }],

  ['GET', /^\/api\/needs-you$/, () => api.needsYou(db)],
  ['POST', /^\/api\/asks\/([^/]+)\/answer$/, (b, _q, p) => {
    const body = b as {
      optionId?: string; text?: string; by?: string;
      actionHash?: string; policyVersion?: string;
    };
    // The client echoes back the binding it was shown. If the ask moved
    // underneath it, that echo no longer matches and the answer is refused.
    return api.answer(db, p[0]!, {
      by: body.by ?? 'human:owner',
      ...(body.optionId !== undefined ? { optionId: body.optionId } : {}),
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.actionHash !== undefined ? { currentActionHash: body.actionHash } : {}),
      ...(body.policyVersion !== undefined ? { currentPolicyVersion: body.policyVersion } : {}),
    });
  }],

  ['POST', /^\/api\/asks\/([^/]+)\/cancel$/, (_b, _q, p) => api.cancelAsk(db, p[0]!, 'human:owner')],

  ['GET', /^\/api\/fleet$/, () => api.fleetStatus(db)],
  ['POST', /^\/api\/agents\/([^/]+)\/activate$/, (_b, _q, p) => {
    const a = api.getAgentBySlug(db, p[0]!);
    if (!a) return null;
    db.prepare(
      `UPDATE agents SET status='ACTIVE', next_due_at=?, wake_reason='human', updated_at=?, version=version+1 WHERE id=?`,
    ).run(Date.now(), Date.now(), a.id);
    return { ok: true, slug: a.slug };
  }],

  ['GET', /^\/api\/backlog$/, () => api.listBacklog(db)],
  ['POST', /^\/api\/backlog$/, (b) => {
    const body = b as { title: string; question: string; rationale?: string; tier?: number };
    return api.addBacklogItem(db, { ...body, raisedBy: 'human:owner' });
  }],
  ['POST', /^\/api\/backlog\/([^/]+)\/promote$/, (b, _q, p) => {
    const body = b as { agent: string };
    const a = api.getAgentBySlug(db, body.agent);
    if (!a) return null;
    return { askId: api.promoteBacklogItem(db, p[0]!, a.id) };
  }],

  ['GET', /^\/api\/accounts$/, (_b, q) => api.listAccounts(db, {
    ...(q.get('search') ? { search: q.get('search')! } : {}),
    ...(q.get('status') ? { status: q.get('status')! } : {}),
    ...(q.get('dictionary') ? { dictionary: q.get('dictionary')! } : {}),
  })],
  ['POST', /^\/api\/accounts\/dictionaries$/, (b) => {
    const body = b as { name: string; location: string; registeredBy?: string };
    return { id: api.registerDictionary(db, { ...body, registeredBy: body.registeredBy ?? 'human:owner' }) };
  }],

  // ── the orchestrator command surface ─────────────────────────────────────
  ['GET', /^\/api\/plans$/, () => listPlans(db)],
  ['POST', /^\/api\/orchestrator\/ask$/, (b) => {
    const body = b as { text: string };
    return proposePlan(db, body.text, 'human:owner');
  }],
  ['POST', /^\/api\/plans\/([^/]+)\/apply$/, (_b, _q, p) => applyPlan(db, p[0]!, 'human:owner')],
  ['POST', /^\/api\/plans\/([^/]+)\/reject$/, (_b, _q, p) => rejectPlan(db, p[0]!, 'human:owner')],

  // ── a session in another harness joins ───────────────────────────────────
  ['POST', /^\/api\/join$/, (b) => {
    const body = b as { role?: string; agentSlug?: string; identity?: string };
    if (!['subagent', 'reviewer', 'hitl_for_agent', 'hitl_for_orchestrator'].includes(body.role ?? '')) {
      return { error: 'role must be subagent, reviewer, hitl_for_agent or hitl_for_orchestrator' };
    }
    if (body.agentSlug && !api.getAgentBySlug(db, body.agentSlug)) return null;
    return grantJoin(db, {
      role: body.role as JoinRole, identity: identityOf(body.identity),
      ...(body.agentSlug ? { agentSlug: body.agentSlug } : {}),
    });
  }],
  ['POST', JOIN_RESULT, (b, _q, p) => {
    const body = b as { body?: string; identity?: string };
    if (typeof body.body !== 'string' || !body.body.trim()) return { ok: false, reason: 'empty' };
    return submitResult(db, p[0]!, body.body, identityOf(body.identity));
  }],

  // ── docs: a project file browser ─────────────────────────────────────────
  ['GET', /^\/api\/files$/, () => ({ root: projectRoot, entries: files.tree(projectRoot) })],
  ['GET', /^\/api\/file$/, (_b, q) => files.readFile(projectRoot, q.get('path') ?? '')],
  ['PUT', /^\/api\/file$/, (b) => {
    const body = b as { path: string; content: string };
    return files.writeFile(projectRoot, body.path, body.content);
  }],
];

const server = createServer((req, res) => {
  // Nothing a client sends may end the process: `GET //` used to, from any web
  // page, without a token.
  handle(req, res).catch((err: unknown) => {
    process.stderr.write(`request failed: ${String(err)}\n`);
    if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad request' }));
  });
});

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (code: number, payload: unknown): void => {
    res.writeHead(code, {
      'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(payload));
  };

  if (!knownHost(req)) {
    return send(403, { error: 'unknown Host. Behind a proxy, or under a name of your own, set AOA_PUBLIC_ORIGIN.' });
  }
  const url = new URL(`http://workspace${req.url?.startsWith('/') ? req.url : '/'}`);

  if (url.pathname.startsWith('/api/')) {
    if (sameOrigin(req) === false) return send(403, { error: 'cross-origin' });
    const joining = req.method === 'POST' && JOIN_RESULT.test(url.pathname);
    if (!joining && !authorized(req)) return send(401, { error: 'unauthorized' });
    let body: unknown;
    if (req.method === 'POST' || req.method === 'PUT') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) {
          res.setHeader('connection', 'close');
          return send(413, { error: 'too large' });
        }
        chunks.push(c as Buffer);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return send(400, { error: 'bad json' });
      }
      if (!body || typeof body !== 'object') return send(400, { error: 'expected a JSON object' });
    }
    for (const [method, re, handler] of routes) {
      if (req.method !== method) continue;
      const m = re.exec(url.pathname);
      if (!m) continue;
      try {
        const out = await handler(body, url.searchParams, m.slice(1) as string[]);
        return send(out === null ? 404 : 200, out ?? { error: 'not found' });
      } catch (err) {
        return send(500, { error: String(err) });
      }
    }
    return send(404, { error: 'no route' });
  }

  // static web app; unknown paths fall back to index.html so the client owns routing
  let file = files.safeJoin(WEB, url.pathname);
  if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) file = join(WEB, 'index.html');
  if (!existsSync(file)) {
    return send(404, { error: 'the web UI is not built: run `npm ci && npm run build` in app/web' });
  }
  res.writeHead(200, { ...PAGE_HEADERS, 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
}

/**
 * Two websocket surfaces: a terminal attached to an agent's tmux session, and a
 * browser viewport forwarded from its stealth profile. Both authenticate with
 * the same token as the REST API — the workspace has one boundary, not three.
 */
const wssTerminal = new WebSocketServer({ noServer: true });
const wssBrowser = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  const url = new URL(`http://workspace${req.url?.startsWith('/') ? req.url : '/'}`);
  // The agent's browser visits arbitrary pages, and any of them can open a
  // WebSocket to localhost: the terminal socket is a shell. A client with no
  // Origin at all (not a browser) is admitted only on the strength of the
  // token, never when auth is off.
  const origin = sameOrigin(req);
  const tokenOk = !REQUIRE_AUTH || isToken(url.searchParams.get('token') ?? '');
  if (!knownHost(req) || !(origin ?? REQUIRE_AUTH) || !tokenOk) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname === '/ws/terminal') {
    wssTerminal.handleUpgrade(req, socket, head, (ws) => {
      wssTerminal.emit('connection', ws, req, url);
    });
  } else if (url.pathname === '/ws/browser') {
    wssBrowser.handleUpgrade(req, socket, head, (ws) => {
      wssBrowser.emit('connection', ws, req, url);
    });
  } else {
    socket.destroy();
  }
});

wssTerminal.on('connection', (ws: WebSocket, _req: IncomingMessage, url: URL) => {
  // `ws` reports a malformed frame as an error event, and an error event with
  // no listener ends the process.
  ws.on('error', () => ws.terminate());
  // An agent of THIS fleet, by slug or by the tmux name the UI shows. Anything
  // else on the host's tmux server is somebody's own terminal.
  const wanted = url.searchParams.get('session') ?? '';
  const agent = api.listAgents(db).find((a) => a.slug === wanted || paneName(projectRoot, a.slug) === wanted);
  if (!agent) return ws.close(1008, 'no such agent');
  const session = paneName(projectRoot, agent.slug);

  // Replay first, then attach: the live stream must not start before the
  // history it continues from.
  const past = term.history(session);
  if (past.trim() && ws.readyState === ws.OPEN) ws.send(past);

  const att = term.attach(session, (chunk) => {
    if (ws.readyState === ws.OPEN) ws.send(chunk);
  });
  if (!att) {
    ws.send(
      term.tmuxAvailable()
        ? `\r\n[no tmux session '${session}' yet — one is created when the supervisor first dispatches this agent]\r\n`
        : '\r\n[tmux is not installed on this host; the terminal view needs it]\r\n',
    );
    return;
  }
  ws.on('message', (raw: unknown) => {
    let m: { type?: string; data?: string; cols?: number; rows?: number; grant?: boolean };
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m?.type === 'input' && typeof m.data === 'string') att.write(m.data);
    else if (m?.type === 'resize') att.resize(Number(m.cols) || 100, Number(m.rows) || 30);
    else if (m?.type === 'control') {
      att.grantControl(!!m.grant);
      emit(db, 'terminal.control', 'human:owner', { agent: agent.slug, granted: !!m.grant }, agent.id);
    }
  });
  ws.on('close', () => att.close());
});

wssBrowser.on('connection', async (ws: WebSocket, _req: IncomingMessage, url: URL) => {
  ws.on('error', () => ws.terminate());
  const slug = url.searchParams.get('agent') ?? '';
  if (!api.getAgentBySlug(db, slug)) return ws.close(1008, 'no such agent');
  const sess = browser.sessionFor(slug, projectRoot);
  const worktree = join(stateDir(projectRoot), slug);
  const avail = browser.stealthAvailable(projectRoot, worktree);
  const send = (msg: unknown) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  send({ type: 'control', state: sess.control, reason: sess.reason });

  // Cleanup is registered BEFORE the first await: a socket that closes while
  // the endpoint is still being attached would otherwise leave a grabber and
  // its pump running with nobody to send to.
  let grabber: browser.Grabber | null = null;
  let pump: browser.FramePump | null = null;
  let closed = false;
  ws.on('close', () => {
    closed = true;
    pump?.stop();
    grabber?.close();
  });

  // Identities live in the directory the agent runs in — its worktree — or
  // in the project itself; the one named after the agent wins.
  const ep = browser.discoverCdp([worktree, projectRoot], process.env, slug);
  grabber = ep ? await browser.cdpGrabber(ep) : null;
  if (closed) {
    grabber?.close();
    return;
  }
  if (!grabber) {
    // Say why the viewport is empty rather than showing a dead frame.
    send({
      type: 'unavailable',
      reason: !avail.ok
        ? avail.detail
        : ep
          ? `a DevTools endpoint was found at ${ep.host}:${ep.port} but nothing answered; the browser may have exited`
          : 'no live browser for this agent: launch its identity with remote debugging on (DevToolsActivePort), or set AOA_BROWSER_CDP=host:port',
    });
  }
  const live = grabber;
  pump = live ? browser.pumpFrames(() => live.grab(), send) : null;

  ws.on('message', (raw: unknown) => {
    let m: { type?: string; state?: browser.ControlState; x?: number; y?: number };
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m?.type === 'control' && ['agent_driving', 'help_requested', 'control_taken'].includes(m.state ?? '')) {
      const s = browser.setControl(slug, m.state!);
      // Persisted, so the supervisor — a different process — can tell the
      // agent's NEXT turn that a human has the wheel. The turn in flight is
      // the stealth skill's to stop; this workspace cannot reach inside it.
      db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(`browser_control:${slug}`, m.state);
      send({ type: 'control', state: s?.control, reason: s?.reason });
    } else if (m?.type === 'click' && live && typeof m.x === 'number' && typeof m.y === 'number') {
      // Only a human who took the wheel may drive. The same rule the agent is
      // held to, in the other direction.
      if (browser.sessionFor(slug, projectRoot).control !== 'control_taken') return;
      void live.click(m.x, m.y).catch((err) => send({ type: 'unavailable', reason: String(err).slice(0, 200) }));
    }
  });
});

server.listen(port, host, () => {
  process.stdout.write(`workspace on http://${host.includes(':') ? `[${host}]` : host}:${port}\n`);
  if (REQUIRE_AUTH) process.stdout.write(`token: ${TOKEN}\n`);
  process.stdout.write(`project root: ${projectRoot}\n`);
});

export { server, TOKEN };
