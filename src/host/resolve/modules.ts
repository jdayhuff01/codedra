// Resolves import specifiers to project files or packages (spec §4a step 4, §4b step 2).
import * as path from 'node:path';

export type ModuleTarget = { k: 'file'; path: string } | { k: 'pkg'; pkg: string } | { k: 'missing' };

export interface TsPathConfig {
  /** Relative to the workspace root, with forward slashes ('' for the root). */
  baseUrl: string;
  paths: Record<string, string[]>;
  /** Folder whose files this config applies to ('' or absent: every file). A frontend app's own tsconfig. */
  scope?: string;
}

const JS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

export class ModuleResolver {
  private readonly tsPaths: TsPathConfig[];

  constructor(
    private readonly files: ReadonlySet<string>,
    tsPaths: TsPathConfig | readonly TsPathConfig[] | null = null,
  ) {
    const list = tsPaths ? (Array.isArray(tsPaths) ? [...tsPaths] : [tsPaths as TsPathConfig]) : [];
    // Deepest scope first, so an app's own config wins over the root's.
    this.tsPaths = list.sort((a, b) => (b.scope ?? '').length - (a.scope ?? '').length);
  }

  resolveJs(fromFile: string, specifier: string): ModuleTarget {
    if (specifier.startsWith('.') || specifier.startsWith('/')) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
      const found = this.findJsFile(base);
      return found ? { k: 'file', path: found } : { k: 'missing' };
    }
    for (const config of this.tsPaths) {
      if (config.scope && !fromFile.startsWith(`${config.scope}/`)) continue;
      for (const candidate of this.aliasCandidates(config, specifier)) {
        const found = this.findJsFile(candidate);
        if (found) return { k: 'file', path: found };
      }
    }
    return { k: 'pkg', pkg: packageName(specifier) };
  }

  /**
   * `from app.core.deps import x` → app/core/deps.py or app/core/deps/__init__.py, tried relative to
   * every folder above the importing file, so a backend in a subfolder (backend/app/...) resolves too.
   * `from .models import x` → relative to the importing file's package.
   */
  resolvePy(fromFile: string, module: string): ModuleTarget {
    const dots = /^\.*/.exec(module)![0].length;
    const rest = module.slice(dots).split('.').filter(Boolean).join('/');
    if (dots > 0) {
      let dir = path.posix.dirname(fromFile);
      for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
      const base = dir === '.' ? rest : rest ? `${dir}/${rest}` : dir;
      return this.findPyModule(base) ?? (this.isPyPackageDir(base) ? { k: 'file', path: `${base}/__init__.py` } : { k: 'missing' });
    }
    let dir = path.posix.dirname(fromFile);
    while (true) {
      const base = dir === '.' ? rest : `${dir}/${rest}`;
      const found = this.findPyModule(base);
      if (found) return found;
      if (this.isPyPackageDir(base)) return { k: 'file', path: `${base}/__init__.py` };
      if (dir === '.' || dir === '') break;
      dir = path.posix.dirname(dir);
    }
    return { k: 'pkg', pkg: module.split('.')[0] };
  }

  /** For `from pkg import name`, where `name` is a submodule rather than a symbol. */
  pySubmodule(packageFile: string, name: string): string | null {
    const dir = packageFile.endsWith('/__init__.py') ? packageFile.slice(0, -'/__init__.py'.length) : packageFile.replace(/\.py$/, '');
    const found = this.findPyModule(`${dir}/${name}`);
    return found?.k === 'file' ? found.path : null;
  }

  /**
   * `res://scripts/view.gd` → the project file. `res://` is the folder holding project.godot, which may be
   * a subfolder of the workspace, so a path that isn't found from the root is looked for under any folder.
   */
  resolveGd(source: string): ModuleTarget {
    const rel = source.replace(/^res:\/\//, '').replace(/^\/+/, '');
    if (this.files.has(rel)) return { k: 'file', path: rel };
    for (const f of this.files) if (f.endsWith(`/${rel}`)) return { k: 'file', path: f };
    return { k: 'missing' };
  }

  hasFile(file: string): boolean {
    return this.files.has(file);
  }

  private findPyModule(base: string): ModuleTarget | null {
    if (this.files.has(`${base}.py`)) return { k: 'file', path: `${base}.py` };
    if (this.files.has(`${base}/__init__.py`)) return { k: 'file', path: `${base}/__init__.py` };
    return null;
  }

  /** A folder with .py files but no __init__.py (a namespace package). */
  private isPyPackageDir(base: string): boolean {
    const prefix = `${base}/`;
    for (const f of this.files) if (f.startsWith(prefix) && f.endsWith('.py')) return true;
    return false;
  }

  private findJsFile(base: string): string | null {
    const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, '');
    const candidates = [
      base,
      ...JS_EXTENSIONS.map((ext) => `${base}${ext}`),
      // ESM TypeScript imports './x.js' for the file './x.ts'.
      ...(stripped !== base ? JS_EXTENSIONS.map((ext) => `${stripped}${ext}`) : []),
      ...JS_EXTENSIONS.map((ext) => `${base}/index${ext}`),
    ];
    for (const c of candidates) if (this.files.has(c)) return c;
    return null;
  }

  private aliasCandidates(config: TsPathConfig, specifier: string): string[] {
    const { baseUrl, paths } = config;
    const prefix = (p: string) => path.posix.normalize(baseUrl ? `${baseUrl}/${p}` : p);
    const out: string[] = [];
    for (const [pattern, targets] of Object.entries(paths)) {
      const star = pattern.indexOf('*');
      if (star === -1) {
        if (pattern === specifier) out.push(...targets.map(prefix));
        continue;
      }
      const head = pattern.slice(0, star);
      const tail = pattern.slice(star + 1);
      if (specifier.startsWith(head) && specifier.endsWith(tail) && specifier.length >= head.length + tail.length) {
        const middle = specifier.slice(head.length, specifier.length - tail.length);
        out.push(...targets.map((t) => prefix(t.replace('*', middle))));
      }
    }
    // With baseUrl set, bare specifiers can also be paths under it (`import x from 'services/x'`).
    out.push(prefix(specifier));
    return out;
  }
}

/** `@scope/pkg/sub` → `@scope/pkg`; `pkg/sub` → `pkg`; `node:fs` → `fs`. */
export function packageName(specifier: string): string {
  const s = specifier.replace(/^node:/, '');
  const parts = s.split('/');
  return s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Reads `compilerOptions.baseUrl` and `paths` from a tsconfig/jsconfig file's text (comments allowed). */
export function parseTsPaths(text: string, configDir: string): TsPathConfig | null {
  try {
    const json = JSON.parse(stripJsonComments(text)) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
    const options = json.compilerOptions;
    if (!options?.paths && !options?.baseUrl) return null;
    const baseUrl = path.posix.normalize(path.posix.join(configDir || '.', options.baseUrl ?? '.'));
    return { baseUrl: baseUrl === '.' ? '' : baseUrl, paths: options.paths ?? {}, scope: configDir || '' };
  } catch {
    return null;
  }
}

function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}
