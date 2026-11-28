#!/usr/bin/env node
// Documentation checks for one package (run from the package directory, see its `docs:check` script).
//
//   node ../../tools/docs-check.mjs examples            run every ```js / ```ts block of README.md
//   node ../../tools/docs-check.mjs api [--write] --entry src/index.ts [--entry src/other.ts] [--pkg @dogejs/x]
//                                                        check (or regenerate) the export list in README.md
//
// examples: each fenced js/ts/mjs block is compiled with esbuild and run in its own Node process, as a
// consumer would, so `import ... from '@dogejs/<package>'` resolves to the built dist. Directives, in an
// HTML comment on the line before the fence:
//   <!-- docs:skip REASON -->   do not run (needs live peers, real chain data, a remote server ...);
//                               the block is still parsed and every `@dogejs/*` import name is checked
//   <!-- docs:fake-server -->   run with a stand-in `fetch` (an Esplora or Core JSON-RPC server that knows
//                               nothing) and the placeholder globals of tools/docs-check-prelude.mjs
//   <!-- docs:continue -->      run in the same program as the block before it (shared variables), so a
//                               story told over several blocks is checked as one
// `--prelude FILE` (repeatable) is imported before every block: it defines the names the examples assume
// (keys, addresses, a funding transaction ...), see the package's scripts/check-readme-examples.mjs.
// A line ending in `// throws ...` must throw; the check fails if it does not.
//
// api: README.md must contain, between <!-- api:start --> and <!-- api:end -->, one line per export of the
// given entry files (name, kind and the first sentence of its TSDoc comment). `--write` regenerates it.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const cwd = process.cwd();
const args = process.argv.slice(2);
const mode = args[0];
const readme = join(cwd, 'docs', 'REFERENCE.md');

function flag(name) {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1]) out.push(args[i + 1]);
  return out;
}

function blocks(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^```(\w*)\s*$/.exec(lines[i]);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && !/^```\s*$/.test(lines[j])) j++;
    let k = i - 1;
    while (k >= 0 && lines[k].trim() === '') k--;
    const dm = k >= 0 ? /^<!--\s*docs:(\w[\w-]*)\s*(.*?)\s*-->\s*$/.exec(lines[k]) : null;
    out.push({ lang: m[1], line: i + 1, code: lines.slice(i + 1, j).join('\n'), directive: dm ? dm[1] : null, reason: dm ? dm[2] : '' });
    i = j;
  }
  return out;
}

function mustThrow(code) {
  // `stmt; // throws X` on one line: the statement is run inside try/catch so the example goes on. When the
  // comment states it unconditionally (no "if", "unless", "on", "when" ...), the statement must really throw.
  return code
    .split('\n')
    .map((l) => {
      const m = /^(\s*)(.*?;)\s*\/\/\s*(throws\b.*)$/.exec(l);
      if (!m) return l;
      const stmt = m[2].replace(/^(?:const|let|var)\s+[^=]+=\s*/, '').replace(/;$/, '');
      const strict = !/\b(if|unless|on|when|otherwise|after|with a code)\b/.test(m[3]);
      return `${m[1]}await (async () => { let threw = false; try { await (${stmt}); } catch { threw = true; } ${strict ? `if (!threw) throw new Error('docs-check: expected to throw: ' + ${JSON.stringify(stmt)});` : ''} })();`;
    })
    .join('\n');
}

const exportCache = new Map();
function exportsOf(spec) {
  if (!exportCache.has(spec)) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(spec)}); console.log(JSON.stringify(Object.keys(m)))`], { cwd, encoding: 'utf8' });
    exportCache.set(spec, r.status === 0 ? new Set(JSON.parse(r.stdout)) : r.stderr.trim().split('\n')[0]);
  }
  return exportCache.get(spec);
}

function checkImports(code, label, failures) {
  const re = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'(@dogejs\/[^']+)'/g;
  let m;
  while ((m = re.exec(code))) {
    const names = exportsOf(m[2]);
    if (typeof names === 'string') { failures.push(`${label}: cannot import ${m[2]}: ${names}`); continue; }
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t || /^type\s/.test(t)) continue;
      const name = t.split(/\s+as\s+/)[0];
      if (!names.has(name)) failures.push(`${label}: ${m[2]} has no export "${name}"`);
    }
  }
}

function mergeImports(codes) {
  // Named imports of the same module from several blocks become one import statement.
  const re = /import\s+(type\s+)?\{([\s\S]*?)\}\s*from\s*'([^']+)';?/g;
  const byModule = new Map();
  const bodies = codes.map((c) =>
    c.replace(re, (_m, _t, names, spec) => {
      const set = byModule.get(spec) ?? new Set();
      for (const n of names.split(',').map((x) => x.trim()).filter(Boolean)) set.add(n);
      byModule.set(spec, set);
      return '';
    }),
  );
  const head = [...byModule].map(([spec, set]) => `import { ${[...set].join(', ')} } from '${spec}';`);
  return [...head, ...bodies].join('\n');
}

async function examples() {
  const text = readFileSync(readme, 'utf8');
  const all = blocks(text).filter((b) => ['js', 'ts', 'mjs', 'javascript', 'typescript'].includes(b.lang));
  const dir = join(cwd, `docs-check.tmp.${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const failures = [];
  const skipped = [];
  const preludes = flag('--prelude').map((p) => pathToFileURL(resolve(cwd, p)).href);
  // Group into programs: a block with docs:continue joins the program of the block before it.
  const programs = [];
  for (const b of all) {
    const label = `README.md:${b.line}`;
    checkImports(b.code, label, failures);
    if (b.directive === 'skip') {
      if (!b.reason) failures.push(`${label}: docs:skip needs a reason`);
      try { transformSync(b.code, { loader: b.lang === 'ts' ? 'ts' : 'js', format: 'esm' }); } catch (e) { failures.push(`${label}: does not parse: ${String(e.message).split('\n')[0]}`); }
      skipped.push(`${label} (${b.reason})`);
      continue;
    }
    if (b.directive === 'continue' && programs.length) programs[programs.length - 1].blocks.push(b);
    else programs.push({ blocks: [b], fake: false });
    if (b.directive === 'fake-server') programs[programs.length - 1].fake = true;
  }
  let ran = 0;
  for (const p of programs) {
    const label = `README.md:${p.blocks.map((b) => b.line).join('+')}`;
    let js;
    try {
      const codes = p.blocks.map((b) => mustThrow(b.code));
      const joined = p.blocks.length > 1 ? mergeImports(codes) : codes[0];
      js = transformSync(joined, { loader: p.blocks[0].lang === 'ts' || p.blocks[0].lang === 'typescript' ? 'ts' : 'js', format: 'esm', target: 'es2022' }).code;
    } catch (e) {
      failures.push(`${label}: does not parse: ${String(e.message).split('\n')[0]}`);
      continue;
    }
    const file = join(dir, `block-${p.blocks[0].line}.mjs`);
    writeFileSync(file, js);
    const nodeArgs = [];
    if (p.fake) nodeArgs.push('--import', pathToFileURL(join(here, 'docs-check-prelude.mjs')).href);
    for (const pre of preludes) nodeArgs.push('--import', pre);
    const r = spawnSync(process.execPath, [...nodeArgs, file], { cwd, encoding: 'utf8', timeout: 60000, env: { ...process.env, NO_COLOR: '1' } });
    ran++;
    if (r.status !== 0) failures.push(`${label}: exit ${r.status}\n${(r.stderr || r.stdout).trim().split('\n').map((x) => x.slice(0, 180)).slice(0, 7).join('\n')}`);
  }
  rmSync(dir, { recursive: true, force: true });
  console.log(`README examples: ${all.length} blocks, ${ran} programs run, ${skipped.length} blocks skipped, ${failures.length} failed`);
  for (const s of skipped) console.log(`  skipped ${s}`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  if (failures.length) process.exitCode = 1;
}

function firstSentence(doc) {
  const para = doc.split(/\n\s*\n/)[0].replace(/\{@link\s+([^}\s|]+)(?:\s*\|[^}]*)?\}/g, '$1').replace(/\s+/g, ' ').trim();
  const re = /(?<!\be\.g)(?<!\bi\.e)(?<!\bvs)(?<!\bPoW)\.(?=\s+[A-Z`(])/g;
  let m;
  let end = para.length;
  while ((m = re.exec(para))) { end = m.index + 1; break; }
  let s = para.slice(0, end);
  if (!/[.!?:)]$/.test(s)) s += '.';
  return s.replace(/\|/g, '\\|');
}

async function api() {
  const { listExports } = await import('./api-exports.mjs');
  const entries = flag('--entry');
  if (!entries.length) throw new Error('--entry is required');
  const seen = new Map();
  for (const e of entries) for (const x of listExports(resolve(cwd, e))) if (!seen.has(x.name)) seen.set(x.name, x);
  const groups = { Functions: [], Classes: [], Constants: [], Types: [] };
  for (const x of seen.values()) {
    const g = x.kind === 'function' ? 'Functions' : x.kind === 'class' ? 'Classes' : x.kind === 'const' || x.kind === 'enum' ? 'Constants' : 'Types';
    groups[g].push(x);
  }
  const lines = [];
  for (const [g, list] of Object.entries(groups)) {
    if (!list.length) continue;
    list.sort((a, b) => a.name.localeCompare(b.name));
    lines.push(`**${g}** (${list.length})`, '');
    for (const x of list) lines.push(`- \`${x.name}\`: ${firstSentence(x.doc) || 'No description.'}`);
    lines.push('');
  }
  const block = `<!-- api:start (generated from the TSDoc comments by tools/docs-check.mjs; run \`npm run docs:api\` to refresh) -->\n\n${lines.join('\n').trim()}\n\n<!-- api:end -->`;
  const text = readFileSync(readme, 'utf8');
  const re = /<!-- api:start[\s\S]*?<!-- api:end -->/;
  if (args.includes('--write')) {
    if (!re.test(text)) throw new Error('README.md has no api:start / api:end markers');
    writeFileSync(readme, text.replace(re, () => block));
    console.log(`README API list written: ${seen.size} exports`);
    return;
  }
  const m = re.exec(text);
  const missing = [...seen.keys()].filter((n) => !text.includes('`' + n + '`'));
  const problems = [];
  if (!m) problems.push('README.md has no api:start / api:end block');
  else if (m[0] !== block) problems.push('the API list in README.md is out of date (run `npm run docs:api`)');
  for (const n of missing) problems.push(`export ${n} is not mentioned in README.md`);
  // Every error code of the given union type must be mentioned in the README (`--codes src/errors.ts:DogeErrorCode`).
  for (const spec of flag('--codes')) {
    const [file, type] = spec.split(':');
    const src = readFileSync(resolve(cwd, file), 'utf8');
    const m = new RegExp(`export type ${type}\\s*=([\\s\\S]*?);\\s*\\n`).exec(src);
    if (!m) { problems.push(`cannot find type ${type} in ${file}`); continue; }
    for (const c of m[1].matchAll(/'([A-Za-z_]+)'/g)) if (!text.includes('`' + c[1] + '`') && !text.includes(c[1])) problems.push(`error code ${c[1]} of ${type} is not mentioned in README.md`);
  }
  // Names in the generated block must exist (they come from the compiler, so this only fails if the block was edited by hand).
  console.log(`README API list: ${seen.size} exports checked, ${problems.length} problems`);
  for (const p of problems) console.error('  FAIL ' + p);
  if (problems.length) process.exitCode = 1;
}

if (mode === 'examples') await examples();
else if (mode === 'api') await api();
else { console.error('usage: docs-check.mjs examples | api [--write] --entry FILE...'); process.exit(2); }
