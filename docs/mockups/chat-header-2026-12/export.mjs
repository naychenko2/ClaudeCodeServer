import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));
const [{ output }] = [].concat(await build({
  root: here, configFile: false, publicDir: false, logLevel: 'warn',
  define: { 'process.env.NODE_ENV': '"production"' },
  build: { write: false, minify: true, lib: { entry: 'mockup.tsx', name: 'ChatHeaderMockup', formats: ['iife'] } },
  oxc: { jsx: { runtime: 'automatic' } },
}));
const bundle = output.find(file => file.type === 'chunk').code.replaceAll('</script', '<\\/script');
const theme = await readFile(new URL('../../../frontend/src/lib/theme.css', import.meta.url), 'utf8');
const css = await readFile(new URL('mockup.css', import.meta.url), 'utf8');
const fonts = await Promise.all(['cyrillic', 'latin'].map(async range => {
  const url = new URL(`../../../frontend/src/features/plugins/assets/fonts/HankenGrotesk-${range}.woff2`, import.meta.url);
  const unicode = range === 'cyrillic' ? 'U+0400-052F,U+2116' : 'U+0000-024F,U+2000-206F,U+2190-21FF';
  return `@font-face{font-family:'Hanken Grotesk';font-style:normal;font-weight:400 700;font-display:swap;src:url(data:font/woff2;base64,${(await readFile(url)).toString('base64')}) format('woff2');unicode-range:${unicode}}`;
}));
await writeFile(new URL('chat-header.html', import.meta.url), `<!doctype html>
<html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Шапка чата — было и стало</title><style>${theme}\n${fonts.join('\n')}\n${css}</style>
<div id="root"></div><script>${bundle}</script></html>\n`);
console.log('Автономный макет записан: chat-header.html');
