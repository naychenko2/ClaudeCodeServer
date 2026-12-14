import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';

// Хост уже собран. У каждого модуля свой dist и свой каталог публикации в dist хоста.
const modules = ['notes', 'spend', 'image-editor', 'audio-editor', 'video-editor', 'architecture'];

function build(name) {
  return new Promise((resolve, reject) => {
    // Запускаем тот же npm через Node: не нужны ни shell, ни отдельная ветка для npm.cmd.
    const child = spawn(process.execPath, [process.env.npm_execpath, 'run', `build:${name}`], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Сборка ${name} завершилась с ошибкой: ${signal ?? code}`));
    });
  });
}

export async function buildModules(run, jobs) {
  if (![1, 2, 3].includes(jobs)) throw new Error('CCS_MODULE_JOBS: допустимы 1, 2 или 3');
  let next = 0;
  let failure;
  async function worker() {
    while (!failure && next < modules.length) {
      const name = modules[next++];
      try {
        await run(name);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  // Не отдаём дерево следующей сборке, пока соседи ещё пишут в dist.
  await Promise.all(Array.from({ length: jobs }, worker));
  if (failure) throw failure;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const jobs = Number(process.env.CCS_MODULE_JOBS ?? Math.min(3, availableParallelism()));
  await buildModules(build, jobs);
}
