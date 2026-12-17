// SymbolParser (spec §4): parses one file with tree-sitter and extracts its symbols and call sites.
import { extractGdscript } from './gdExtractor';
import { extractJs } from './jsExtractor';
import { extractPython } from './pyExtractor';
import { Parsers } from './treeSitter';
import type { ParsedFile } from './types';

export type ParseOutcome = { ok: true; file: ParsedFile } | { ok: false; error: string };

export function parseSource(parsers: Parsers, path: string, content: string): ParseOutcome {
  const grammar = Parsers.grammarFor(path);
  if (!grammar) return { ok: false, error: 'No parser for this file type' };
  const tree = parsers.get(grammar).parse(content);
  if (!tree) return { ok: false, error: 'Parser returned no tree' };
  try {
    const root = tree.rootNode;
    const file =
      grammar === 'python'
        ? extractPython(root, path)
        : grammar === 'gdscript'
          ? extractGdscript(root, path)
          : extractJs(root, path, grammar === 'javascript' ? 'javascript' : 'typescript');
    return { ok: true, file };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    tree.delete();
  }
}
