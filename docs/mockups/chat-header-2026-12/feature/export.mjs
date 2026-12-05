import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));
const frontend = new URL('../../../../frontend/', import.meta.url);
const version = process.argv.includes('--v5') ? 'v5' : process.argv.includes('--v4') ? 'v4' : null;
const [{ output }] = [].concat(await build({
  root: here, configFile: false, publicDir: false, logLevel: 'warn',
  define: { 'process.env.NODE_ENV': '"production"' },
  build: { write: false, minify: true, lib: { entry: version ? `${version}.tsx` : 'mockup.tsx', name: 'FeatureHeaderMockup', formats: ['iife'] } },
  oxc: { jsx: { runtime: 'automatic' } },
}));
const bundle = output.find(file => file.type === 'chunk').code.replaceAll('</script', '<\\/script');
const theme = await readFile(new URL('src/lib/theme.css', frontend), 'utf8');
const css = await readFile(new URL('mockup.css', import.meta.url), 'utf8');
const fonts = await Promise.all(['cyrillic', 'latin'].map(async range => {
  const url = new URL(`src/features/plugins/assets/fonts/HankenGrotesk-${range}.woff2`, frontend);
  const unicode = range === 'cyrillic' ? 'U+0400-052F,U+2116' : 'U+0000-024F,U+2000-206F,U+2190-21FF';
  return `@font-face{font-family:'Hanken Grotesk';font-style:normal;font-weight:400 700;font-display:swap;src:url(data:font/woff2;base64,${(await readFile(url)).toString('base64')}) format('woff2');unicode-range:${unicode}}`;
}));
const outputName = `${version ?? 'feature'}.html`;
const title = version === 'v5' ? 'V5+ · Цвет проекта в названии чата' : version === 'v4' ? 'Одно имя для фичи и ключевого чата' : 'Фича в шапке чата — три варианта';
const extraCss = version ? await readFile(new URL(`${version}.css`, import.meta.url), 'utf8') : '';
await writeFile(new URL(outputName, import.meta.url), `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${theme}\n${fonts.join('\n')}\n${css}${version ? `\n${extraCss}` : ''}</style></head>
<body><div id="root"></div><script>${bundle}</script></body></html>\n`);
console.log(`Автономный макет записан: ${outputName}`);
