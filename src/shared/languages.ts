// Source-file languages the indexer recognises. Only files with a known extension are recorded;
// everything else (images, JSON, docs) is not code and is ignored silently.

/** Languages Codedra reads: tree-sitter for code (GDScript for Godot games), a small reader for Prisma schema files. */
export const PARSER_LANGUAGES: ReadonlySet<string> = new Set(['javascript', 'typescript', 'python', 'prisma', 'gdscript']);

const EXTENSION_LANGUAGE: Readonly<Record<string, string>> = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.gd': 'gdscript',
  '.prisma': 'prisma',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.scala': 'scala',
  '.rb': 'ruby',
  '.php': 'php',
  '.cs': 'csharp',
  '.rs': 'rust',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.lua': 'lua',
  '.vue': 'vue',
  '.svelte': 'svelte',
};

/** Language for a file path, or null if it isn't a source file we recognise. */
export function languageForPath(filePath: string): string | null {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return null;
  return EXTENSION_LANGUAGE[lower.slice(dot)] ?? null;
}

/**
 * Source files that are recognised but never parsed: type declarations and minified bundles.
 * Returns the reason, or null if the file should be parsed normally.
 */
export function ignoredReason(filePath: string): string | null {
  const lower = filePath.toLowerCase();
  if (/\.d\.[mc]?ts$/.test(lower)) return 'type declarations';
  if (/\.min\.[mc]?js$/.test(lower)) return 'minified';
  // Tooling, not app code: babel.config.js, metro.config.js, vite.config.ts, … (spec §4e step 1).
  if (/(^|\/)[\w.-]+\.config\.[mc]?[jt]sx?$/.test(lower) || /(^|\/)\.[\w-]+rc\.[mc]?js$/.test(lower)) return 'config file';
  return null;
}
