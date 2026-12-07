// Проверка витрины: node docs/mockups/mobile-redesign/check.mjs [папка-для-кадров]
// 3 концепции и гибрид Г × 4 поверхности × 2 темы × 360/390 × «с данными / пусто» (+ карман и полшторки Г),
// плюс раздел «Каркас Г» (kit.html): 13 примитивов × 2 темы × 360/390 × 5 состояний и их живые переходы:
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

// 1. Статика: токены — дословно theme.css; вне блока токенов нет сырых цветов (витрина и «Каркас Г»)
const theme = readFileSync(join(root, 'frontend/src/lib/theme.css'), 'utf8').trimEnd();
const START = '/* ===== ТОКЕНЫ: начало (вставлено из frontend/src/lib/theme.css) ===== */\n';
const END = '\n/* ===== ТОКЕНЫ: конец ===== */';
for (const file of ['index.html', 'kit.html']) {
  const html = readFileSync(join(here, file), 'utf8');
  const a = html.indexOf(START), b = html.indexOf(END);
  if (a < 0 || b < 0) { fails.push(`${file}: нет маркеров блока токенов`); continue; }
  if (html.slice(a + START.length, b) !== theme) fails.push(`${file}: блок токенов разошёлся с theme.css`);
  const outside = html.slice(0, a) + html.slice(b);
  const raw = outside.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g);
  if (raw) fails.push(`${file}: сырые цвета вне токенов: ${[...new Set(raw)].join(', ')}`);
}
if (!readFileSync(join(here, 'index.html'), 'utf8').includes('href="kit.html"')) fails.push('витрина не ссылается на «Каркас Г» (kit.html)');

// 2. Живая проверка витрины концепций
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

// 5. «Каркас Г» (kit.html): 13 примитивов × 2 темы × 360/390 × 5 состояний, затем живые переходы
const KIT = ['tabbar', 'header', 'sheet', 'drawer', 'composer', 'forms', 'dialog', 'controls', 'rows', 'buttons', 'toast', 'ai', 'empty'];
// Где каждое состояние обязано быть видно (селектор внутри телефона примитива)
const EXPECT = {
  pressed: Object.fromEntries(['tabbar', 'header', 'sheet', 'drawer', 'composer', 'forms', 'dialog', 'controls', 'rows', 'buttons', 'toast', 'ai'].map(k => [k, '.is-press'])),
  loading: { tabbar: '[aria-busy]', header: '.sk', sheet: '[aria-busy]', drawer: '[aria-busy]', composer: '[aria-label="Остановить ответ"]', forms: '.spin', dialog: '.spin', controls: '.sk', rows: '[aria-busy]', buttons: '.spin', toast: '.toast .spin', ai: '[aria-busy]', empty: '[aria-busy]' },
  empty: { tabbar: '.empty', sheet: '.empty', drawer: '.empty', composer: '[aria-label="Отправить"]:disabled', forms: '.empty', rows: '.empty', ai: '.empty', empty: '.empty' },
  disabled: { header: 'button:disabled', sheet: 'button:disabled', drawer: 'button:disabled', composer: '[aria-label="Отправить"]:disabled', forms: 'input:disabled', dialog: 'button:disabled', controls: 'button:disabled', buttons: 'button:disabled', tabbar: '.tab:disabled' },
};
const kitUrl = pathToFileURL(join(here, 'kit.html')).href;
const openKit = async hash => { await page.goto('about:blank'); await page.goto(`${kitUrl}#${hash}`); await page.waitForSelector('.phone'); };
const ph = id => page.locator(`.phone[data-variant="${id}"]`);
let kitStates = 0;
for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of ['default', 'pressed', 'disabled', 'empty', 'loading']) {
  const tag = `каркас ${t}/${w}/${s}`;
  await openKit(`${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  const info = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    phones: [...document.querySelectorAll('.phone')].map(p => ({ id: p.dataset.variant, w: Math.round(p.getBoundingClientRect().width) })),
    specs: [...document.querySelectorAll('.prim')].map(p => ({ id: p.id, dd: [...p.querySelectorAll('.spec dd')].filter(d => d.textContent.trim().length > 20).length })),
  }));
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  for (const id of KIT) {
    const p = info.phones.find(x => x.id === id);
    if (!p) { fails.push(`${tag}: нет примитива «${id}»`); continue; }
    if (Math.abs(p.w - w) > 1) fails.push(`${tag}: «${id}» шириной ${p.w}, а не ${w}`);
    const sp = info.specs.find(x => x.id === `p-${id}`);
    if (!sp || sp.dd !== 4) fails.push(`${tag}: у «${id}» неполная спецификация`);
    const sel = EXPECT[s]?.[id];
    if (sel && !(await ph(id).locator(sel).count())) fails.push(`${tag}: у «${id}» не видно состояния (${sel})`);
  }
  kitStates++;
}
if (!(await page.locator('#p-header [data-ask]').count())) fails.push('каркас: вопрос 7 не вынесен на согласование');

// Живые переходы на 360, светлая, обычное состояние
await openKit('light/360/default');
const kfail = m => fails.push(`каркас: ${m}`);
// Сценарий цельный: сломанный шаг не должен ронять прогон таймаутом без причины
try {
// Нет шторки — -1: тогда «не опустила до половины» краснеет с понятной причиной, а не таймаутом
const sheetTop = async id => (await ph(id).locator('.sheet').count())
  ? ph(id).locator('.sheet').evaluate(e => e.getBoundingClientRect().top - e.closest('.phone').getBoundingClientRect().top) : -1;
const measureNow = async label => { for (const m of await measure()) kfail(`${label}: ${m}`); };
// Таббар: в чате скрыт, «назад» возвращает список с таббаром
if ((await ph('tabbar').locator('.tabbar').count()) !== 1) kfail('нет таббара в списке');
await ph('tabbar').locator('[data-act="tab-chat"]').first().click();
if (await ph('tabbar').locator('.tabbar').count()) kfail('в чате таббар не скрылся');
if (!(await ph('tabbar').locator('.composer').count())) kfail('строка списка не открыла чат');
await ph('tabbar').locator('[data-act="tab-list"]').click();
if ((await ph('tabbar').locator('.tabbar').count()) !== 1) kfail('«назад» из чата не вернул таббар');
await ph('tabbar').locator('.tab[data-v="tasks"]').click();
if ((await ph('tabbar').locator('.tab[aria-current="page"]').getAttribute('data-v')) !== 'tasks') kfail('таб «Задачи» не стал активным');
await ph('tabbar').locator('.tab.ai').click();
if (!(await ph('tabbar').locator('[data-palette]').count())) kfail('AI в таббаре не открыл палитру');
await measureNow('палитра поверх таббара');
await ph('tabbar').locator('[data-act="palette-close"][aria-label="Закрыть"]').click();
// Шторка: почти весь экран → ручка → половина → ручка → почти весь; рельса; крестик, затемнение, Esc
if ((await sheetTop('sheet')) > 40) kfail('шторка открылась не почти на весь экран');
await ph('sheet').locator('.grip').click();
const half = await sheetTop('sheet');
if (half === -1) kfail('ручка закрыла шторку вместо смены высоты');
else if (half < 200) kfail('ручка не опустила шторку до половины');
await measureNow('шторка в половину');
await ph('sheet').locator('[data-act="rail"][aria-label="Задачи"]').click();
if ((await ph('sheet').locator('[data-sheet-title]').textContent()) !== 'Задачи') kfail('рельса не переключила панель');
if ((await sheetTop('sheet')) < 200) kfail('смена панели поменяла высоту шторки');
await ph('sheet').locator('.grip').click();
if ((await sheetTop('sheet')) > 40) kfail('ручка не подняла шторку обратно');
if (!(await ph('sheet').locator('.sheet').count())) kfail('ручка закрыла шторку вместо смены высоты');
await ph('sheet').locator('.sheet [aria-label="Закрыть"]').click();
if (await ph('sheet').locator('.sheet').count()) kfail('крестик не закрыл шторку');
await ph('sheet').locator('[data-act="sheet-open"]').click();
if (!(await ph('sheet').locator('.sheet').count())) kfail('кнопка панелей не открыла шторку');
await ph('sheet').locator('.dim').click({ position: { x: 20, y: 10 } });
if (await ph('sheet').locator('.sheet').count()) kfail('затемнение не закрыло шторку');
await ph('sheet').locator('[data-act="sheet-open"]').click();
// Карман: ветки, поиск, закрытие затемнением, открытие по названию чата
if ((await ph('drawer').locator('.branch').count()) !== 2) kfail('ветки в кармане не видны');
await ph('drawer').locator('[data-act="branches"]').click();
if (await ph('drawer').locator('.branch').count()) kfail('ветки не свернулись');
await ph('drawer').locator('[data-act="branches"]').click();
await ph('drawer').locator('[data-input="dq"]').fill('ревью');
const dtext = await ph('drawer').locator('.drawer .scroll').textContent();
if (!dtext.includes('Ревью волны 6') || dtext.includes('Батарея')) kfail('поиск кармана не отфильтровал дерево');
await ph('drawer').locator('[data-input="dq"]').fill('нетакогочата');
if (!(await ph('drawer').locator('.drawer .empty').count())) kfail('пустой поиск кармана без EmptyState');
await ph('drawer').locator('[data-input="dq"]').fill('');
if (!(await ph('drawer').locator('.drawer').getByText('Все чаты и проекты').count())) kfail('в кармане нет «Все чаты и проекты»');
await ph('drawer').locator('.dim').click({ position: { x: 350, y: 300 } });
if (await ph('drawer').locator('.drawer').count()) kfail('тап по полоске чата не закрыл карман');
await ph('drawer').locator('[data-act="drawer-open"]').click();
if (!(await ph('drawer').locator('.drawer').count())) kfail('тап по названию чата не открыл карман');
// Формы: селект, флажок, переключатель, поиск с очисткой
await ph('forms').locator('[role="option"]', { hasText: 'Sonnet' }).click();
if (await ph('forms').locator('[role="listbox"]').count()) kfail('выбор в селекте не закрыл список');
if (!(await ph('forms').locator('.selbtn').textContent()).includes('Sonnet')) kfail('селект не принял значение');
await ph('forms').locator('.selbtn').click();
if (!(await ph('forms').locator('[role="listbox"]').count())) kfail('селект не открылся');
for (const role of ['checkbox', 'switch']) {
  const el = ph('forms').locator(`[role="${role}"]`);
  const before = await el.getAttribute('aria-checked'); await el.click();
  if ((await el.getAttribute('aria-checked')) === before) kfail(`${role} не переключился`);
}
await ph('forms').locator('[data-input="query"]').fill('шторка');
if (!(await ph('forms').getByText('Шторка «Контекст»').count())) kfail('инлайн-поиск не нашёл строку');
await ph('forms').locator('[data-input="query"]').fill('нетуакого');
if (!(await ph('forms').locator('.empty').count())) kfail('пустой поиск без EmptyState');
await ph('forms').locator('[aria-label="Очистить поиск"]').click();
if ((await ph('forms').locator('[data-input="query"]').inputValue()) !== '') kfail('крестик не очистил поиск');
// Диалог: «Отмена», затемнение, повторное открытие
await ph('dialog').locator('.dialog [data-act="dialog-close"]').click();
if (await ph('dialog').locator('.dialog').count()) kfail('«Отмена» не закрыла диалог');
await ph('dialog').locator('[data-act="dialog-open"]').click();
await ph('dialog').locator('.dim').click({ position: { x: 10, y: 10 } });
if (await ph('dialog').locator('.dialog').count()) kfail('затемнение не закрыло диалог');
await ph('dialog').locator('[data-act="dialog-open"]').click();
// Сегменты, чипы, тосты, палитра
await ph('controls').locator('[data-act="seg"][data-v="tasks"]').click();
if ((await ph('controls').locator('[data-act="seg"][data-v="tasks"]').getAttribute('aria-pressed')) !== 'true') kfail('сегмент не переключился');
await ph('controls').locator('[data-act="chip"][data-v="wait"]').click();
if ((await ph('controls').locator('[data-act="chip"][data-v="wait"]').getAttribute('aria-pressed')) !== 'true') kfail('чип не включился');
await ph('controls').locator('[data-act="unchip"]').click();
if (await ph('controls').locator('[data-act="unchip"]').count()) kfail('снимаемый чип не снялся');
await page.locator('#p-toast [data-kinds] [data-v="err"]').click();
if (!(await ph('toast').locator('.toast[role="alert"]').count())) kfail('тост ошибки не показан как alert');
await ph('toast').locator('[aria-label="Скрыть уведомление"]').click();
if (await ph('toast').locator('.toast').count()) kfail('крестик не скрыл тост');
if ((await sheetTop('ai')) < 200) kfail('палитра открылась не в половину');
await ph('ai').locator('[data-input="pq"]').fill('задача');
if ((await ph('ai').locator('[data-palette] .row').count()) !== 1) kfail('ввод в палитре не отфильтровал действия');
await ph('ai').locator('[data-input="pq"]').fill('');
// Esc закрывает по одному слою сверху: диалог → палитра → список селекта → карман → шторка
for (const [label, gone] of [['диалог', () => ph('dialog').locator('.dialog')], ['палитру', () => ph('ai').locator('[data-palette]')],
  ['список селекта', () => ph('forms').locator('[role="listbox"]')], ['карман', () => ph('drawer').locator('.drawer')], ['шторку', () => ph('sheet').locator('.sheet')]]) {
  await page.keyboard.press('Escape');
  if (await gone().count()) kfail(`Esc не закрыл ${label}`);
}
if (!(await ph('sheet').locator('[data-act="sheet-open"]').count())) kfail('после Esc шторку нечем открыть');
} catch (e) { kfail(`сценарий оборвался: ${e.message.split('\n')[0]}`); }

// Кадры «Каркаса Г»: все примитивы, обе темы, 360 и 390
if (shots) for (const t of ['light', 'dark']) for (const w of [360, 390]) {
  await openKit(`${t}/${w}/default`);
  await page.waitForTimeout(300);
  const parts = [];
  for (const id of KIT) parts.push(await ph(id).screenshot());
  // Сетка 7 × 2: все примитивы на одном кадре, без колонки спецификации
  await page.setViewportSize({ width: 7 * (w + 12), height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; align-items:flex-start; width:${7 * (w + 12)}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `kit-${w}-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}
await browser.close();

console.log(`состояний проверено: ${states} в витрине концепций, ${kitStates} в «Каркасе Г» (× 13 примитивов)`);
if (fails.length) { console.log(`ОШИБОК: ${fails.length}`); for (const f of [...new Set(fails)].slice(0, 60)) console.log(' - ' + f); process.exit(1); }
console.log('ок: ошибок консоли нет, переполнения нет, все цели ≥ 40 px, сырых цветов вне токенов нет');
