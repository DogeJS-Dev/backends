// Runs every fenced js/ts example of README.md against the built dist (npm run docs:check).
// The examples assume the names defined in readme-fixture.mjs; see tools/docs-check.mjs for the directives.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tool = join(root, 'tools', 'docs-check.mjs');
const r = spawnSync(process.execPath, [tool, 'examples', '--prelude', 'scripts/readme-fixture.mjs'], { cwd: root, stdio: 'inherit' });
process.exit(r.status ?? 1);
