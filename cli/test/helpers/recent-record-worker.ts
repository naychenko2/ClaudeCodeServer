// Рабочий «Недавних» для теста межпроцессной гонки: отдельный процесс, свои ConfigStore
// и RecentStore на тот же путь профиля. Он ловит ровно маску вердикта ревью:
// B.read → (окно) → B.write, и в этом окне пишет родитель.
//
// Точка сигнала — первый fs.rmSync процесса, т.е. снятие lock в withPathLock.finally:
//   * при раздельных lock (старый loadUiPrefs+saveUiPrefs) это снятие lock ЧТЕНИЯ —
//     запись ещё не началось, окно read→write открыто наружу (lock свободен);
//   * на правильном коде (updateUiPrefs) это снятие whole-lock — запись merge уже
//     состоялась на диске, и любой чужой ход сериализуется за ним.
//
// По сигналу «read» ребёнок ждёт marker родителя ровно AIH_WAIT мс и пишет тот merge,
// что построил по своему чтению. Если родитель записал в открытое окно — merge ребёнка
// построен на устаревшем чтении и затирает запись родителя: ровно та поломка, которую
// ловит тест. На whole-lock родитель физически не может опередить запись ребёнка.

import fs from 'node:fs';
import path from 'node:path';

import { RecentStore } from '../../src/catalog/store.ts';
import { ConfigStore } from '../../src/config.ts';

const chatId = process.env.AIH_CHAT;
const openedAt = process.env.AIH_OPENED_AT;
if (!chatId || !openedAt) {
  process.stderr.write('нужны AIH_CHAT и AIH_OPENED_AT\n');
  process.exit(2);
}
const waitMs = Number(process.env.AIH_WAIT ?? '0');
if (!Number.isFinite(waitMs) || waitMs < 0) {
  process.stderr.write('AIH_WAIT должен быть числом\n');
  process.exit(2);
}

// Настоящие конструкторы: пути из environment процесса (XDG_CONFIG_HOME задаёт тест).
const config = new ConfigStore();
const recent = new RecentStore(config, { serverUrl: 'http://srv.test', userId: 'u-1' });
const profileDir = path.dirname(config.uiPrefsFile);
const readMarker = path.join(profileDir, 'recent-read.marker');
const parentMarker = path.join(profileDir, 'parent-wrote.marker');

const realRmSync = fs.rmSync;
let armed = true;
fs.rmSync = ((target: Parameters<typeof realRmSync>[0], options?: Parameters<typeof realRmSync>[1]) => {
  if (armed) {
    // Первый rmSync процесса = снятие lock после чтения (старый код) или после whole-
    // записи (правильный код). Сигнал — о моменте; сам rmSync выполняется до него.
    armed = false;
    realRmSync(target, options);
    fs.writeFileSync(readMarker, 'read');
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(parentMarker)) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    return undefined;
  }
  return realRmSync(target, options);
}) as typeof fs.rmSync;

try {
  recent.record(chatId, null, openedAt);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

// Маркеры — сигналы окна; после выхода ребёнка они неправда и не должны доживать
// до следующего теста. Снимаем их через обёртку: её armed уже снят, уборка не триггерит.
fs.rmSync(readMarker, { force: true });
fs.rmSync(parentMarker, { force: true });
