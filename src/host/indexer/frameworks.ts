// Detects backend frameworks from dependency manifests. Decides which route rules run (spec §4a).
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { FrameworkDetection } from '../../shared/protocol';

/** Frameworks with route rules in Phase 1. */
const SUPPORTED_JS = ['express'];
const SUPPORTED_PY = ['fastapi'];
/** Godot is a game engine, not a package: its `project.godot` file is the manifest. */
const SUPPORTED_ENGINES = ['godot'];
/** Recognised so the preflight screen can say "detected, but not supported yet". */
const UNSUPPORTED_JS = ['koa', 'fastify', '@nestjs/core', 'hono', 'next'];
const UNSUPPORTED_PY = ['django', 'flask', 'starlette', 'sanic', 'tornado', 'aiohttp'];

const NEST_NAMES: Record<string, string> = { '@nestjs/core': 'nestjs' };

export async function detectFrameworks(root: string, manifests: readonly string[]): Promise<FrameworkDetection> {
  const found = new Set<string>();
  for (const manifest of manifests) {
    let text: string;
    try {
      text = await fs.readFile(path.join(root, manifest), 'utf8');
    } catch {
      continue;
    }
    const name = path.posix.basename(manifest).toLowerCase();
    if (name === 'project.godot') {
      found.add('godot');
    } else if (name === 'package.json') {
      for (const dep of packageJsonDependencies(text)) found.add(dep);
    } else if (name === 'manage.py') {
      if (/\bdjango\b/.test(text)) found.add('django');
    } else {
      for (const dep of [...SUPPORTED_PY, ...UNSUPPORTED_PY]) {
        if (pythonManifestMentions(text, dep)) found.add(dep);
      }
    }
  }
  const pick = (names: string[]) => names.filter((n) => found.has(n)).map((n) => NEST_NAMES[n] ?? n);
  return {
    supported: pick([...SUPPORTED_JS, ...SUPPORTED_PY, ...SUPPORTED_ENGINES]),
    unsupported: pick([...UNSUPPORTED_JS, ...UNSUPPORTED_PY]),
  };
}

function packageJsonDependencies(text: string): string[] {
  try {
    const pkg = JSON.parse(text) as Record<string, unknown>;
    const names: string[] = [];
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[key];
      if (deps && typeof deps === 'object') names.push(...Object.keys(deps));
    }
    return names;
  } catch {
    return [];
  }
}

/**
 * True if a requirements.txt / pyproject.toml / Pipfile lists the package.
 * Matches the name at the start of a line or inside quotes, followed by a version, extra or end.
 */
export function pythonManifestMentions(text: string, pkg: string): boolean {
  const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|["'\\s])${escaped}(?=\\s*($|[<>=!~;\\[,"']|\\s))`, 'im');
  return pattern.test(text);
}
