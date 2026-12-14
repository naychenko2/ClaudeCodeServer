// Заглушка claude наружной стороны пары split-host (OC-ISO, OC-2A0): её запускает OpenCode
// вместо настоящего CLI. Наружу — в сокет сессии — уходят ТОЛЬКО кадры stdin и его конца;
// stdout, stderr и код выхода приходят обратно кадрами от слушателя пары на хосте.
//
//   node /opt/launch --socket <путь> --nonce <32 hex>
//   (боевая форма: путь из таблицы маунтов наружной роли; хостовый запуск из репозитория для
//    отладки — node split-claude-stub.mjs --socket <путь> --nonce <32 hex>)
//   (или CCS_SPLIT_SOCKET / CCS_SPLIT_NONCE в окружении)
//
// Кадры — как у канала исполнения: [канал:1][номер:8 BE][длина:4 BE][данные].
// После подключения первым делом уходит рукопожатие «CCS-SPLIT/1 <nonce>\n»: одноразовый
// nonce доказывает слушателю, что к сокету пришла именно объявленная заглушка.
import net from 'node:net';

const HEADER = 13;
const CH = { STDIN: 0, STDOUT: 1, STDERR: 2, EXIT: 3, STDIN_EOF: 4 };
const MAX_PAYLOAD = 1024 * 1024;

function frame(channel, data = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const header = Buffer.alloc(HEADER);
  header[0] = channel;
  header.writeBigUInt64BE(0n, 1); // номер данных тут не нужен: мост считает свои
  header.writeUInt32BE(body.length, 9);
  return Buffer.concat([header, body]);
}

function argOf(name, envName, fallback) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return process.env[envName] ?? fallback;
}

const socketPath = argOf('--socket', 'CCS_SPLIT_SOCKET', '');
const nonce = argOf('--nonce', 'CCS_SPLIT_NONCE', '');

if (!socketPath || nonce.length !== 32) {
  process.stderr.write('split-claude-stub: нужны --socket и --nonce (32 hex)\n');
  process.exit(2);
}

let exitCode = 1;
let finished = false;
let pending = Buffer.alloc(0);

const sock = net.connect(socketPath, () => {
  sock.write(`CCS-SPLIT/1 ${nonce}\n`);
  process.stdin.on('data', (data) => {
    if (sock.writable) sock.write(frame(CH.STDIN, data));
  });
  process.stdin.on('end', () => {
    if (sock.writable) sock.write(frame(CH.STDIN_EOF));
  });
});

sock.on('data', (chunk) => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  while (pending.length >= HEADER) {
    const channel = pending[0];
    const length = pending.readUInt32BE(9);
    if (length > MAX_PAYLOAD) {
      // Битый кадр: не раздуваем буфер, соединение закрываем.
      sock.destroy();
      return;
    }
    if (pending.length < HEADER + length) return;
    const data = pending.subarray(HEADER, HEADER + length);
    pending = pending.subarray(HEADER + length);
    if (channel === CH.STDOUT) process.stdout.write(data);
    else if (channel === CH.STDERR) process.stderr.write(data);
    else if (channel === CH.EXIT) {
      try {
        const payload = JSON.parse(data.toString('utf8'));
        exitCode = payload.code ?? (payload.signal ? 137 : 1);
      } catch {
        exitCode = 1;
      }
    }
  }
});

function finish() {
  if (finished) return;
  finished = true;
  process.stdout.write('', () => process.stderr.write('', () => process.exit(exitCode)));
}

sock.on('close', finish);
sock.on('error', finish);
