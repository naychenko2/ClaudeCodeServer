// Рабочий блокировки: отдельный процесс, который входит в removeCredentialsIfToken и
// задерживается ровно между чтением профиля и его удалением — держа lock-каталог.
// Так видна межпроцессная гонка: родитель пишет новый токен, пока ребёнок «думает»
// об удалении старого; без блокировки по пути поздний 401 снёс бы свежий профиль.

import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore } from '../../src/config.ts';

const delay = Number(process.env.AIH_DELAY ?? '0');
if (!Number.isFinite(delay) || delay < 0) {
  process.stderr.write('AIH_DELAY должен быть числом\n');
  process.exit(2);
}

// Настоящий конструктор: пути из environment процесса (XDG_CONFIG_HOME задаёт тест).
const store = new ConfigStore();

// Точка задержки — перед первым fs.rmSync в этом процессе: в removeCredentialsIfToken
// это удаление профиля (config.ts:211), т.е. после чтения и сверки токена, до снятия
// файла. node:fs — один объект модуля на весь процесс, поэтому обёртка видна и config.ts.
// Перед задержкой ребёнок оставляет read.marker: сигнал «я уже прочитал старый профиль
// и ещё не удалил его» — по нему родитель попадает своей записью ровно в это окно.
const realRmSync = fs.rmSync;
let armed = true;
fs.rmSync = (target, options) => {
  if (armed) {
    armed = false;
    fs.writeFileSync(path.join(path.dirname(store.credentialsFile), 'read.marker'), 'read');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
  realRmSync(target, options);
};

const removed = store.removeCredentialsIfToken('http://srv.test', 'andrey', 'old-token');

// Маркер — сигнал окна «прочитал, ещё не удалил»; после удаления он уже неправда,
// и его чужой след увидел бы следующий тест, ждущий маркер. Снимаем свой маркер
// в конце работы realRmSync — в обход обёртки: первый вызов fs.rmSync в процессе
// уже был (снятие профиля/lock внутри removeCredentialsIfToken), но обёртка
// не должна никогда сработать на уборке маркера.
realRmSync(path.join(path.dirname(store.credentialsFile), 'read.marker'), { force: true });

process.stdout.write(removed ? 'removed\n' : 'kept\n');
