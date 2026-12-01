// CP2-00: отправка пачки ходов в чат через SignalR (для фазы write).
// Аргументы: base-url, token, chatId, число ходов. Ждёт завершения каждого хода
// (message 'finished' по чату) перед следующим.
import { createRequire } from 'node:module';

const require2 = createRequire('/home/an/Sources/ClaudeCodeServer-chat-perf-w2/frontend/package.json');
const signalR = require2('@microsoft/signalr');

const [base, token, chatId, turnsArg] = process.argv.slice(2);
const TURNS = Number(turnsArg || 12);

const conn = new signalR.HubConnectionBuilder()
  .withUrl(`${base}/hubs/session`, { accessTokenFactory: () => token })
  .configureLogging(signalR.LogLevel.Error)
  .build();

const finished = [];
// Конец хода: событие status_changed (status='finished') группы чата
conn.on('message', (m) => {
  if (m?.type === 'status_changed' && m.sessionId === chatId && m.status === 'finished') finished.push(Date.now());
});

async function waitTurnDone() {
  const before = finished.length;
  const t0 = Date.now();
  while (finished.length === before && Date.now() - t0 < 120_000) {
    await new Promise(r => setTimeout(r, 200));
  }
}

await conn.start();
await conn.invoke('JoinSession', chatId);

for (let i = 0; i < TURNS; i++) {
  await conn.invoke('SendMessage', chatId, `CP2-00 замер записи №${i + 1}`, [], null, false);
  await waitTurnDone();
  process.stdout.write(`turn ${i + 1}/${TURNS} done\n`);
}

await conn.stop();
console.log(`Готово: ${TURNS} ходов отправлено и завершено`);
process.exit(0);