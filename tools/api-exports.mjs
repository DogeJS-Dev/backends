// Lists every export of a package entry with its kind and the first line of its TSDoc comment.
// Usage: node tools/api-exports.mjs <entry.ts> [--missing]   (uses the TypeScript compiler API)
import ts from 'typescript';
import { resolve } from 'node:path';

export function listExports(entryFile) {
  const file = resolve(entryFile);
  const cfgPath = ts.findConfigFile(resolve(file, '..'), ts.sys.fileExists, 'tsconfig.json');
  const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, resolve(cfgPath, '..'));
  const program = ts.createProgram([file], { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  const mod = checker.getSymbolAtLocation(sf);
  const out = [];
  for (const sym of checker.getExportsOfModule(mod)) {
    let target = sym;
    if (sym.flags & ts.SymbolFlags.Alias) target = checker.getAliasedSymbol(sym);
    const f = target.flags;
    const kind = f & ts.SymbolFlags.Class ? 'class'
      : f & ts.SymbolFlags.Function ? 'function'
      : f & ts.SymbolFlags.Interface ? 'interface'
      : f & ts.SymbolFlags.TypeAlias ? 'type'
      : f & ts.SymbolFlags.Enum ? 'enum'
      : f & ts.SymbolFlags.Variable ? 'const' : 'other';
    let doc = ts.displayPartsToString(target.getDocumentationComment(checker)).trim();
    if (!doc && (f & ts.SymbolFlags.Variable)) {
      for (const d of target.declarations ?? []) {
        const st = d.parent?.parent;
        if (st) { const tags = ts.getJSDocCommentsAndTags(st); for (const t of tags) if (t.comment) doc = typeof t.comment === 'string' ? t.comment : ts.getTextOfJSDocComment(t.comment); }
      }
    }
    const d0 = (target.declarations ?? [])[0];
    const where = d0 ? d0.getSourceFile().fileName.replace(process.cwd() + '/', '') + ':' + (d0.getSourceFile().getLineAndCharacterOfPosition(d0.getStart()).line + 1) : '';
    out.push({ name: sym.name, kind, doc, where, isType: !(f & ts.SymbolFlags.Value) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
if (process.argv[1] && process.argv[1].endsWith('api-exports.mjs')) {
  const list = listExports(process.argv[2]);
  const miss = list.filter((e) => !e.doc);
  if (process.argv.includes('--missing')) { for (const e of miss) console.log(e.kind, e.name, e.where); }
  else for (const e of list) console.log(e.kind.padEnd(9), e.name.padEnd(36), e.doc.split('\n')[0]);
  console.error(`${list.length} exports, ${miss.length} without a doc comment`);
}
