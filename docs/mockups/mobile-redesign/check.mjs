// Проверка витрины: node docs/mockups/mobile-redesign/check.mjs [папка-для-кадров]
// 3 концепции и гибрид Г × 4 поверхности × 2 темы × 360/390 × «с данными / пусто» (+ карман и полшторки Г):
// ошибки консоли, горизонтальное переполнение, цели меньше 40 px, сырые цвета
// вне блока токенов, совпадение блока токенов с frontend/src/lib/theme.css,
// плюс прокликивание переходов внутри телефона.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const { chromium } = await import(pathToFileURL(join(root, 'frontend/node_modules/playwright/index.mjs')).href);
const shots = process.argv[2];
const fails = [];

// 1. Статика: токены — дословно theme.css; вне блока токенов нет сырых цветов
const html = readFileSync(join(here, 'index.html'), 'utf8');
const theme = readFileSync(join(root, 'frontend/src/lib/theme.css'), 'utf8').trimEnd();
const START = '/* ===== ТОКЕНЫ: начало (вставлено из frontend/src/lib/theme.css) ===== */\n';
const END = '\n/* ===== ТОКЕНЫ: конец ===== */';
const a = html.indexOf(START), b = html.indexOf(END);
if (a < 0 || b < 0) fails.push('нет маркеров блока токенов');
else {
  if (html.slice(a + START.length, b) !== theme) fails.push('блок токенов разошёлся с theme.css');
  const outside = html.slice(0, a) + html.slice(b);
  const raw = outside.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g);
  if (raw) fails.push(`сырые цвета вне токенов: ${[...new Set(raw)].join(', ')}`);
}

// 2. Живая проверка
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
page.on('console', m => { if (m.type() === 'error') fails.push(`консоль: ${m.text()}`); });
page.on('pageerror', e => fails.push(`исключение: ${e.message}`));
const url = pathToFileURL(join(here, 'index.html')).href;
// Состояние читается из адреса только при загрузке: смена одного хэша страницу не перезагружает
const open = async hash => { await page.goto('about:blank'); await page.goto(`${url}#${hash}`); await page.waitForSelector('.phone'); };

const measure = () => page.evaluate(() => {
  const out = [];
  for (const ph of document.querySelectorAll('.phone')) {
    const pr = ph.getBoundingClientRect();
    const v = ph.dataset.variant;
    if (ph.scrollWidth > ph.clientWidth + 1) out.push(`${v}: телефон шире рамки`);
    for (const el of ph.querySelectorAll('*')) {
      if (el.closest('.hscroll')) continue;            // намеренная горизонтальная прокрутка ряда чипов
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.left < pr.left - 0.5 || r.right > pr.right + 0.5) { out.push(`${v}: вылез за край «${(el.className.baseVal ?? el.className) || el.tagName}» ${Math.round(r.left - pr.left)}…${Math.round(r.right - pr.left)}`); break; }
      if (el.classList.contains('scroll') && el.scrollWidth > el.clientWidth + 1) out.push(`${v}: горизонтальная прокрутка в ленте`);
    }
    for (const el of ph.querySelectorAll('button, a, input, textarea, [role=button]')) {
      const r = el.getBoundingClientRect();
      if (!r.width) continue;
      if (r.width < 39.5 || r.height < 39.5) out.push(`${v}: цель ${Math.round(r.width)}×${Math.round(r.height)} «${el.getAttribute('aria-label') || el.textContent.trim().slice(0, 24)}»`);
    }
  }
  return out;
});

let states = 0;
for (const v of ['A', 'B', 'C', 'D']) for (const s of ['list', 'chat', 'project', 'panel'])
  for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const d of ['full', 'empty']) {
    await open(`${v}/${s}/${t}/${w}/${d}`);
    for (const m of await measure()) fails.push(`${v}/${s}/${t}/${w}/${d}: ${m}`);
    states++;
  }
// Г: открытый левый карман и шторка, опущенная до половины
for (const x of ['chat', 'panel']) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const d of ['full', 'empty']) {
  const extra = x === 'chat' ? 'pocket' : 'half';
  await open(`D/${x}/${t}/${w}/${d}/${extra}`);
  for (const m of await measure()) fails.push(`D/${x}/${t}/${w}/${d}/${extra}: ${m}`);
  states++;
}

// 3. Переходы: список → чат → панель → закрыть → проект → назад, в каждой концепции
for (const v of ['A', 'B', 'C', 'D']) {
  await open(`${v}/list/light/360`);
  const step = async (sel, expect) => {
    try { await page.locator(`.phone ${sel}`).first().click({ timeout: 3000 }); }
    catch { fails.push(`${v}: не нажимается ${sel} на экране «${await page.locator('#c-surface [aria-pressed="true"]').getAttribute('data-v')}»`); return; }
    const cur = await page.locator('#c-surface [aria-pressed="true"]').getAttribute('data-v');
    if (cur !== expect) fails.push(`${v}: после ${sel} ждали «${expect}», стало «${cur}»`);
  };
  await step('.row[data-go="chat"]', 'chat');
  await step('[data-go="panel"]', 'panel');
  if (v === 'D') {
    const top0 = await page.locator('.phone .sheet').evaluate(e => e.getBoundingClientRect().top - e.closest('.phone').getBoundingClientRect().top);
    if (top0 > 40) fails.push(`Г: шторка открылась не почти на весь экран (отступ сверху ${Math.round(top0)})`);
    await page.locator('.phone .grip').click();
    const top1 = await page.locator('.phone .sheet').evaluate(e => e.getBoundingClientRect().top - e.closest('.phone').getBoundingClientRect().top);
    if (top1 < 200) fails.push('Г: ручка не опустила шторку до половины');
  }
  if (v === 'B') { await page.locator('.phone .grip').click(); if (!(await page.locator('.phone .grip[data-detent="half"]').count())) fails.push('Б: ручка не развернула шторку'); }
  await step('[aria-label="Закрыть"][data-go="chat"]', 'chat');
  await page.keyboard.press('Escape');
  if (v === 'D') {
    await page.locator('.phone [data-drawer="left"]').click();
    if (!(await page.locator('.phone .drawer').count())) fails.push('Г: тап по названию чата не открыл левый карман');
    await page.keyboard.press('Escape');
    if (await page.locator('.phone .drawer').count()) fails.push('Г: Esc не закрыл левый карман');
    await page.locator('.phone [data-drawer="left"]').click();
    await step('.drawer [data-go="list"]', 'list');
    await open('D/project/light/360');
    await step('[data-go="panel"]', 'panel');
    await step('[aria-label="Закрыть"][data-go="project"]', 'project');
  }
  await open(`${v}/project/light/360`);
  await step('[data-go="chat"], [data-go="list"]', v === 'C' ? 'chat' : 'list');
}
// Переключатели витрины, включая режим «Рядом»
await page.goto(url);
for (const [id, val] of [['c-variant', 'D'], ['c-variant', 'all'], ['c-theme', 'dark'], ['c-width', '390'], ['c-surface', 'panel'], ['c-data', 'empty']]) {
  await page.click(`#${id} [data-v="${val}"]`);
  if ((await page.locator(`#${id} [aria-pressed="true"]`).getAttribute('data-v')) !== val) fails.push(`переключатель ${id} не встал на ${val}`);
}
if ((await page.locator('.phone').count()) !== 3) fails.push('«Рядом» показывает не три телефона');
if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') fails.push('тема не переключилась');

// 4. Кадры для записки: «Рядом» по каждой поверхности, 360, обе темы
if (shots) for (const s of ['list', 'chat', 'project', 'panel']) for (const t of ['light', 'dark']) {
  await open(`all/${s}/${t}/360`);
  await page.waitForTimeout(300);
  await page.locator('#phones').screenshot({ path: join(shots, `${s}-360-${t}.png`) });
}
// Гибрид Г отдельно: четыре поверхности плюс левый карман, 390, обе темы — одной полосой
if (shots) for (const t of ['light', 'dark']) {
  const parts = [];
  for (const h of ['list', 'chat', 'chat///pocket', 'panel', 'project']) {
    const [s, , , x] = h.split('/');
    await open(`D/${s}/${t}/390/full${x ? '/' + x : ''}`);
    await page.waitForTimeout(200);
    parts.push(await page.locator('.phone').screenshot());
  }
  await page.setViewportSize({ width: 2100, height: 900 });
  await page.setContent(`<body style="margin:0;display:inline-flex;gap:12px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `hybrid-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}
await browser.close();

console.log(`состояний проверено: ${states}`);
if (fails.length) { console.log(`ОШИБОК: ${fails.length}`); for (const f of [...new Set(fails)].slice(0, 60)) console.log(' - ' + f); process.exit(1); }
console.log('ок: ошибок консоли нет, переполнения нет, все цели ≥ 40 px, сырых цветов вне токенов нет');
