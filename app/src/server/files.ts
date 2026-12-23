import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, normalize, relative, resolve, sep } from 'node:path';

/**
 * The project file browser that Docs is built on.
 *
 * Breadth-first reading order is carried by DIRECTORY NAMING (00-, 10-, 20-…),
 * not by a bespoke index UI. There is no index abstraction here on purpose:
 * a file tree plus rendered markdown plus links that resolve is the whole
 * feature.
 */

export interface Entry {
  path: string;
  name: string;
  dir: boolean;
  size?: number;
  modified?: number;
}

const SKIP = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', '.next', '__pycache__']);

/** Refuse anything that escapes the root. The browser is not a filesystem. */
export function safeJoin(root: string, rel: string): string | null {
  const target = resolve(root, normalize(rel).replace(/^([/\\])+/, ''));
  const r = resolve(root);
  if (target !== r && !target.startsWith(r + sep)) return null;
  return target;
}

/**
 * Never shown and never written, whoever asks: git's own directory runs code
 * (hooks, config) and env files hold secrets.
 */
function isPrivate(rel: string): boolean {
  return rel.split(/[/\\]/).some(
    (s) => /^\.git$/i.test(s) || /^\.env(\..+)?$|\.env$/i.test(s) && !/\.(example|sample|template)$/i.test(s),
  );
}

/**
 * The one way from a requested path to a file.
 *
 * `safeJoin` compares strings, and a symlink inside the project can point
 * anywhere, so the real path is checked too. `rel` is the canonical spelling:
 * every rule about a path must be applied to that and not to what the client
 * sent, or `./policies/x.yaml` is a different file from `policies/x.yaml`.
 */
function locate(root: string, requested: string): { abs: string; rel: string; realRel: string } | null {
  const abs = safeJoin(root, requested);
  if (!abs) return null;
  try {
    const realRoot = realpathSync(root);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      // Not there yet: its directory must be. A dangling symlink IS there, and
      // writing through it would create the file wherever it points.
      if (lstatSync(abs, { throwIfNoEntry: false })) return null;
      real = join(realpathSync(dirname(abs)), basename(abs));
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
    const rel = relative(resolve(root), abs);
    const realRel = relative(realRoot, real);
    if (isPrivate(rel) || isPrivate(realRel)) return null;
    return { abs: real, rel, realRel };
  } catch {
    return null;
  }
}

export function tree(root: string, maxEntries = 4000): Entry[] {
  const out: Entry[] = [];
  const walk = (abs: string) => {
    if (out.length >= maxEntries) return;
    let items: string[];
    try {
      items = readdirSync(abs);
    } catch {
      return;
    }
    for (const name of items.sort()) {
      if (name.startsWith('.') && name !== '.github') continue;
      if (SKIP.has(name) || isPrivate(name)) continue;
      const full = join(abs, name);
      const rel = relative(root, full);
      let st;
      try {
        st = lstatSync(full);
        if (st.isSymbolicLink()) {
          // A link out of the project is not part of it, and a linked
          // directory can loop back on itself.
          if (!locate(root, rel)) continue;
          st = statSync(full);
          if (st.isDirectory()) continue;
        }
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        out.push({ path: rel, name, dir: true });
        walk(full);
      } else {
        out.push({ path: rel, name, dir: false, size: st.size, modified: st.mtimeMs });
      }
      if (out.length >= maxEntries) return;
    }
  };
  root = resolve(root);
  walk(root);
  return out;
}

export interface ReadResult {
  path: string;
  content: string;
  size: number;
  modified: number;
  language: string;
  readOnly: string | null;
}

/**
 * Two read-only rules, and both are true statements about the system rather
 * than UI preferences.
 */
export function readOnlyReason(rel: string): string | null {
  if (/^policies[/\\][^/\\]+\.ya?ml$/i.test(rel)) {
    return 'Owner-signed policy. Agents cannot edit this file; policy changes go through the owner-controlled signing workflow.';
  }
  if (/^hitl[/\\].*\.md$/i.test(rel)) {
    return 'Read-only historical record. This workspace replaced this file as the active human-in-the-loop channel.';
  }
  return null;
}

export function languageOf(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'yaml' || ext === 'yml') return 'yaml';
  if (ext === 'json') return 'json';
  if (ext === 'py') return 'python';
  if (ext === 'ts' || ext === 'tsx') return 'typescript';
  if (ext === 'js' || ext === 'mjs') return 'javascript';
  return 'text';
}

export function readFile(root: string, rel: string): ReadResult | null {
  const at = locate(root, rel);
  if (!at) return null;
  const { abs } = at;
  rel = at.rel;
  let st;
  try {
    st = statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size > 2_000_000) {
    return {
      path: rel, content: `File is ${Math.round(st.size / 1024)} KB — too large to preview.`,
      size: st.size, modified: st.mtimeMs, language: 'text', readOnly: 'Too large to edit here.',
    };
  }
  return {
    path: rel,
    content: readFileSync(abs, 'utf8'),
    size: st.size,
    modified: st.mtimeMs,
    language: languageOf(rel),
    readOnly: readOnlyReason(rel) ?? readOnlyReason(at.realRel),
  };
}

export function writeFile(root: string, rel: string, content: string): { ok: boolean; error?: string } {
  const at = locate(root, rel);
  if (!at) return { ok: false, error: 'not a writable path in this project' };
  const reason = readOnlyReason(at.rel) ?? readOnlyReason(at.realRel);
  if (reason) return { ok: false, error: reason };
  try {
    writeFileSync(at.abs, content, 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/**
 * The paths relevant to one agent — its charter and its own docs subtree.
 * This is a POINTER into the browser, not a second documentation system.
 */
export function relevantTo(root: string, slug: string, docsRef: string | null): Entry[] {
  const all = tree(root);
  const hits = all.filter(
    (e) =>
      !e.dir &&
      (e.path.includes(`${sep}${slug}${sep}`) ||
        e.path.endsWith(`${sep}${slug}.md`) ||
        (docsRef ? e.path.startsWith(docsRef) : false)),
  );
  return hits.slice(0, 20);
}
