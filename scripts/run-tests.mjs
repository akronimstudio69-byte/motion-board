// Запуск всех тестов: каждый tests/*.test.ts собирается esbuild в node_modules/.cache/tests и выполняется
// через node --test. Для серверных тестов отдельно собирается бандл сервера (во временную папку кэша,
// dist/ не трогаем) и путь к нему передаётся в MB_SERVER_BUNDLE.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'node_modules', '.cache', 'tests');
fs.mkdirSync(outDir, { recursive: true });

const banner = { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" };
const common = { bundle: true, platform: 'node', format: 'esm', target: 'node20', banner, logLevel: 'warning' };

const serverBundle = path.join(outDir, 'server-under-test.mjs');
await build({ ...common, entryPoints: [path.join(root, 'server', 'index.ts')], outfile: serverBundle });

// Блокировка данных (server/shared.ts) отдельным модулем: тесты запускают её в дочерних процессах
const sharedModule = path.join(outDir, 'shared-under-test.mjs');
await build({ ...common, entryPoints: [path.join(root, 'server', 'shared.ts')], outfile: sharedModule });

const only = process.argv[2];
const files = fs
  .readdirSync(path.join(root, 'tests'))
  .filter((f) => f.endsWith('.test.ts') && (!only || f.includes(only)))
  .sort();

let failed = false;
for (const f of files) {
  const out = path.join(outDir, f.replace(/\.ts$/, '.mjs'));
  await build({ ...common, entryPoints: [path.join(root, 'tests', f)], outfile: out });
  console.log(`\n=== ${f} ===`);
  const r = spawnSync(process.execPath, ['--test', out], {
    stdio: 'inherit',
    cwd: root,
    env: { ...process.env, MB_SERVER_BUNDLE: serverBundle, MB_SHARED_MODULE: sharedModule, MB_ROOT: root },
  });
  if (r.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
