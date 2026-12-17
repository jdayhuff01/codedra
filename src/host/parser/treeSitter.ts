// Loads web-tree-sitter and the vendored grammars (grammars/*.wasm, copied to dist/grammars by the build).
import * as path from 'node:path';
import { Language, Parser } from 'web-tree-sitter';

export type GrammarName = 'javascript' | 'typescript' | 'tsx' | 'python' | 'gdscript';

const GRAMMAR_FILES: Record<GrammarName, string> = {
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  python: 'tree-sitter-python.wasm',
  gdscript: 'tree-sitter-gdscript.wasm',
};

export class Parsers {
  private constructor(private readonly parsers: Map<GrammarName, Parser>) {}

  /** `grammarsDir` holds the grammar .wasm files: dist/grammars in the extension, grammars/ in tests. */
  static async load(grammarsDir: string): Promise<Parsers> {
    await Parser.init();
    const parsers = new Map<GrammarName, Parser>();
    for (const [name, file] of Object.entries(GRAMMAR_FILES) as [GrammarName, string][]) {
      const language = await Language.load(path.join(grammarsDir, file));
      parsers.set(name, new Parser().setLanguage(language));
    }
    return new Parsers(parsers);
  }

  get(name: GrammarName): Parser {
    return this.parsers.get(name)!;
  }

  /** Picks the grammar from the file extension. JSX needs the TSX grammar only for .tsx; .jsx parses with javascript. */
  static grammarFor(filePath: string): GrammarName | null {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.py') return 'python';
    if (ext === '.gd') return 'gdscript';
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'typescript';
    if (ext === '.tsx') return 'tsx';
    if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return 'javascript';
    return null;
  }

  dispose(): void {
    for (const parser of this.parsers.values()) parser.delete();
  }
}
