// HTTP calls from frontend code and the routes that answer them (spec §4e step 5).
import type { Expr, FunctionInfo } from '../parser/types';
import type { ProjectIndex } from '../resolve/project';

export const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

/** A piece of a URL: literal text, one of the enclosing function's parameters, or anything else. */
export type UrlPiece = { lit: string } | { param: number } | { dyn: Expr };

/** Where a wrapper's HTTP method comes from. */
export type MethodSpec = { fixed: string } | { param: number; prop: string | null };

/** What a URL expression turned out to be. */
export type UrlShape =
  /** A path the app calls: `/albums/{}` (with `{}` for each dynamic piece). */
  | { k: 'path'; pattern: string; written: string }
  /** The URL starts with one of the enclosing function's parameters: the function is a wrapper. */
  | { k: 'param'; index: number }
  /** Built somewhere Codedra can't follow. */
  | { k: 'dynamic'; written: string };

const BASE_NAME = /(base|url|host|api|server|endpoint|origin|domain|backend)/i;

/** Breaks a URL expression into pieces, following local constants a few levels deep. */
export function urlPieces(index: ProjectIndex, file: string, expr: Expr, fn: FunctionInfo | null, depth = 0): UrlPiece[] {
  if (depth > 4) return [{ dyn: expr }];
  switch (expr.k) {
    case 'str':
      return [{ lit: expr.value }];
    case 'tpl': {
      const out: UrlPiece[] = [];
      let sub = 0;
      for (const part of expr.parts) {
        if (part !== null) out.push({ lit: part });
        else {
          const s = expr.subs?.[sub++];
          out.push(...(s ? urlPieces(index, file, s, fn, depth + 1) : [{ dyn: { k: 'other', text: '?' } as Expr }]));
        }
      }
      return out;
    }
    case 'id': {
      const p = fn?.params.findIndex((x) => x.name === expr.name) ?? -1;
      if (p >= 0) return [{ param: p }];
      const def = index.defOf(file, expr.name, fn);
      if ((def.k === 'local' || def.k === 'binding') && def.binding.init && def.binding.init.k !== 'id') {
        const init = def.binding.init;
        if (init.k === 'str' || init.k === 'tpl') {
          const scope = def.k === 'local' ? index.fn(file, def.fnKey) ?? null : null;
          return urlPieces(index, file, init, scope, depth + 1);
        }
      }
      return [{ dyn: expr }];
    }
    default:
      return [{ dyn: expr }];
  }
}

/** Drops a leading base URL (`${API_BASE}`, `http://localhost:8000`) and works out what's left. */
export function urlShape(index: ProjectIndex, file: string, pieces: UrlPiece[], fn: FunctionInfo | null): UrlShape {
  const rest = [...pieces];
  // Leading base-URL pieces.
  while (rest.length) {
    const first = rest[0];
    if ('dyn' in first && isBaseLike(index, file, first.dyn, fn)) {
      rest.shift();
      continue;
    }
    if ('lit' in first) {
      const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(first.lit);
      if (m) {
        const remaining = first.lit.slice(m[0].length);
        if (remaining) rest[0] = { lit: remaining };
        else rest.shift();
        continue;
      }
      if (first.lit === '') {
        rest.shift();
        continue;
      }
    }
    break;
  }
  const written = rest.map((p) => ('lit' in p ? p.lit : '${…}')).join('');
  if (!rest.length) return { k: 'dynamic', written };
  const first = rest[0];
  if ('param' in first) return { k: 'param', index: first.param };
  if ('dyn' in first) return { k: 'dynamic', written };
  let pattern = '';
  for (const p of rest) {
    if ('lit' in p) {
      const q = p.lit.indexOf('?');
      if (q >= 0) {
        pattern += p.lit.slice(0, q);
        break;
      }
      pattern += p.lit;
    } else pattern += '{}';
  }
  pattern = normalisePath(pattern);
  return { k: 'path', pattern, written };
}

function isBaseLike(index: ProjectIndex, file: string, expr: Expr, fn: FunctionInfo | null): boolean {
  const text = exprName(expr);
  if (/process\.env|import\.meta\.env|Constants\.|Config\./.test(text)) return true;
  if (expr.k === 'id' || expr.k === 'mem') {
    if (expr.k === 'id') {
      const def = index.defOf(file, expr.name, fn);
      if ((def.k === 'local' || def.k === 'binding') && def.binding.init) {
        const init = def.binding.init;
        if (init.k === 'str' && /^(https?:)?\/\//.test(init.value)) return true;
        if (init.k === 'other' && /https?:\/\/|process\.env|import\.meta\.env/.test(init.text)) return true;
        if (init.k === 'mem' && /process\.env|import\.meta\.env/.test(exprName(init))) return true;
      }
    }
    return BASE_NAME.test(expr.k === 'id' ? expr.name : expr.prop);
  }
  return false;
}

function exprName(e: Expr): string {
  switch (e.k) {
    case 'id':
      return e.name;
    case 'mem':
      return `${exprName(e.obj)}.${e.prop}`;
    case 'other':
      return e.text;
    default:
      return '';
  }
}

/** `api/albums//x/` → `/api/albums/x`. */
export function normalisePath(p: string): string {
  let out = p.trim();
  if (!out.startsWith('/')) out = `/${out}`;
  out = out.replace(/\/{2,}/g, '/');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  return out;
}

/** The method a call uses, given where its wrapper takes it from. Null means "comes from my own parameter". */
export function methodAt(spec: MethodSpec, args: readonly Expr[], fn: FunctionInfo | null): MethodSpec {
  if ('fixed' in spec) return spec;
  const arg = args[spec.param];
  if (!arg) return { fixed: 'GET' };
  if (spec.prop === null) {
    if (arg.k === 'str') return { fixed: arg.value.toUpperCase() };
    const p = arg.k === 'id' ? fn?.params.findIndex((x) => x.name === arg.name) ?? -1 : -1;
    return p >= 0 ? { param: p, prop: null } : { fixed: 'GET' };
  }
  return methodFromObject(arg, spec.prop, fn);
}

/** `{ method: 'POST' }`, `{ ...options }` or a parameter: the `prop` member's value. */
export function methodFromObject(arg: Expr | undefined, prop: string, fn: FunctionInfo | null): MethodSpec {
  if (!arg) return { fixed: 'GET' };
  const paramOf = (e: Expr) => (e.k === 'id' ? fn?.params.findIndex((x) => x.name === e.name) ?? -1 : -1);
  if (arg.k === 'obj') {
    const v = arg.props?.[prop];
    if (v?.k === 'str') return { fixed: v.value.toUpperCase() };
    if (v && paramOf(v) >= 0) return { param: paramOf(v), prop: null };
    for (const s of arg.spreads ?? []) if (paramOf(s) >= 0) return { param: paramOf(s), prop };
    return { fixed: 'GET' };
  }
  const p = paramOf(arg);
  return p >= 0 ? { param: p, prop } : { fixed: 'GET' };
}

// ---- matching ----

export interface RouteRef {
  key: string;
  method: string;
  path: string;
}

/**
 * The route a call reaches. The method must match, each static segment must match exactly, and each
 * `{}` matches one route parameter. The route with the most static segments wins. A leading `api` or
 * `v1` segment the backend doesn't have (a proxy prefix) is allowed.
 */
export function matchRoute(routes: readonly RouteRef[], method: string, pattern: string): RouteRef | null {
  const attempt = (segments: string[]): RouteRef | null => {
    let best: RouteRef | null = null;
    let bestScore = -1;
    for (const r of routes) {
      if (r.method !== method && r.method !== 'ALL') continue;
      const score = segmentScore(splitPath(r.path), segments);
      if (score > bestScore) {
        best = r;
        bestScore = score;
      }
    }
    return best;
  };
  const segments = splitPath(pattern);
  const exact = attempt(segments);
  if (exact) return exact;
  let rest = segments;
  while (rest.length > 1 && /^(api|v\d+|rest)$/i.test(rest[0])) {
    rest = rest.slice(1);
    const m = attempt(rest);
    if (m) return m;
  }
  return null;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitPath(p: string): string[] {
  return normalisePath(p).split('/').filter(Boolean);
}

/** -1 if the route doesn't match the call; otherwise the number of static segments. */
function segmentScore(route: string[], call: string[]): number {
  if (route.length !== call.length) return -1;
  let score = 0;
  for (let i = 0; i < route.length; i++) {
    const r = route[i];
    const c = call[i];
    const isParam = /^\{.*\}$/.test(r) || r.startsWith(':') || r === '*';
    if (isParam) continue;
    if (c === '{}') return -1; // a dynamic piece can't match fixed text
    if (c.includes('{}')) {
      // Text and a dynamic piece in one segment (`new-releases${query}`): the text must line up.
      const re = new RegExp(`^${c.split('{}').map(escapeRegex).join('.*')}$`, 'i');
      if (!re.test(r)) return -1;
    } else if (r.toLowerCase() !== c.toLowerCase()) return -1;
    score++;
  }
  return score;
}
