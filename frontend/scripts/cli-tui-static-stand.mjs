// Статический стенд для автономных e2e-спек (cli-tui-proto): раздаёт каталог
// docs/mockups по HTTP, чтобы playwright-прогон не требовал живой :5000.
// Сами спеки открывают макеты через file:// — сервер нужен прогону как живой URL.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mockupsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/mockups');
const port = Number(process.env.CLI_TUI_STAND_PORT || 5590);

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('cli-tui proto stand');
    return;
  }
  const relative = path.normalize(decodeURIComponent(url.pathname)).replace(/^([.][.][/\\])+/, '');
  try {
    const body = await readFile(path.join(mockupsRoot, relative));
    response.writeHead(200);
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end('not found');
  }
});

server.listen(port, '127.0.0.1');
