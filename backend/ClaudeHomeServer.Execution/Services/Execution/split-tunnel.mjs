// Петлевой байтовый туннель пары split-host (OC-ISO, OC-2A0, У11): клиент в контейнере
// соединяется с 127.0.0.1:<порт> и попадает на шлюз /gw хоста. Туннель пересылает байты КАК
// ЕСТЬ: не разбирает тела и заголовки, ничего не добавляет и не убирает — подпись и ключи
// ставит хост-сторона шлюза. Поэтому изменяющая прокладка на пути модели (прототипный qwen.py)
// тут невозможна по построению.
//
//   node split-tunnel.mjs <порт прослушивания> <хост цели> <порт цели>
//
// Слушает только 127.0.0.1; цель — только петля. Иное — отказ до открытия порта: туннель пары
// не умеет ходить наружу.
import net from 'node:net';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

const listenPort = Number(process.argv[2]);
const targetHost = process.argv[3] ?? '';
const targetPort = Number(process.argv[4]);

if (!Number.isInteger(listenPort) || listenPort <= 0 || listenPort > 65535) {
  process.stderr.write('split-tunnel: нужен порт прослушивания\n');
  process.exit(2);
}
if (!LOOPBACK.has(targetHost) || !Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
  process.stderr.write('split-tunnel: цель только петлевая (127.0.0.1/::1) с валидным портом\n');
  process.exit(2);
}

const server = net.createServer((client) => {
  client.setNoDelay(true);
  const upstream = net.connect(targetPort, targetHost, () => {
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', close);
  upstream.on('error', close);
  client.on('close', close);
  upstream.on('close', close);
});

server.on('error', (error) => {
  process.stderr.write(`split-tunnel: ${error.message}\n`);
  process.exit(1);
});

server.listen(listenPort, '127.0.0.1', () => {
  // Готовность — строкой в stdout, чтобы тест/менеджер дождались порта, не опрашивая его.
  process.stdout.write(`ready ${listenPort}\n`);
});
