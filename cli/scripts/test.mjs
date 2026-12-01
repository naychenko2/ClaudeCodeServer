// Фильтр тестов пакета: `npm test -- commands` гоняет только test/commands.test.ts,
// `npm test` без фильтра — все test/*.test.ts. node --test принимает пути, а не подстроки
// имён файлов, поэтому подстройка здесь, а не в аргументах node.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const filters = process.argv.slice(2);
const files = readdirSync('test')
  .filter((name) => name.endsWith('.test.ts'))
  .filter((name) => filters.length === 0 || filters.some((needle) => name.includes(needle)))
  .map((name) => `test/${name}`);

if (files.length === 0) {
  console.error(`Нет тестовых файлов по фильтру: ${filters.join(' ')}`);
  process.exit(1);
}

// По одному файлу за раз: зависший платформенный тест виден по имени файла,
// а общий таймаут не превращает остальной прогон в бесследно отменённый CI-job.
for (const file of files) {
  console.log(`\n>>> ${file}`);
  const run = spawnSync(process.execPath, ['--test', file], { stdio: 'inherit', timeout: 120_000 });
  if (run.error) {
    console.error(`${file}: ${run.error.message}`);
    process.exit(1);
  }
  if (run.status !== 0) {
    console.error(`${file}: завершился с кодом ${run.status ?? run.signal ?? 'unknown'}`);
    process.exit(run.status ?? 1);
  }
}
