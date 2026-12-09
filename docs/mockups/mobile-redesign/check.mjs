// Проверка витрины: node docs/mockups/mobile-redesign/check.mjs [папка-для-кадров]
// 3 концепции и гибрид Г × 4 поверхности × 2 темы × 360/390 × «с данными / пусто» (+ карман и полшторки Г),
// плюс раздел «Каркас Г» (kit.html): 13 примитивов × 2 темы × 360/390 × 5 состояний и их живые переходы,
// плюс раздел «Хаб Г» (hub.html): каждый экран и слой хаба × 2 темы × 360/390 × 4 состояния и сценарий переходов,
// плюс раздел «Проект Г» (project.html): каждый экран, панель и слой проекта × 2 темы × 360/390 × 4 состояния и сценарий,
// плюс раздел «Чат Г» (chat.html): каждый экран, панель и слой чата × 2 темы × 360/390 × 4 состояния и сценарий,
// плюс раздел «Композер Г» (composer.html): каждый пункт × 2 темы × 360/390 × 6 состояний, инвентаризация и сценарий:
// плюс раздел «Вход Г» (onboarding.html): каждый экран и слой × 2 темы × 360/390 × свои состояния и первый запуск от входа до чата,
// плюс раздел «Новый чат Г» (newchat.html): каждый экран и слой × 2 темы × 360/390 × свои состояния и начало чата с выбором собеседника:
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
for (const file of ['index.html', 'kit.html', 'hub.html', 'project.html', 'chat.html', 'composer.html', 'onboarding.html', 'newchat.html']) {
  const html = readFileSync(join(here, file), 'utf8');
  const a = html.indexOf(START), b = html.indexOf(END);
  if (a < 0 || b < 0) { fails.push(`${file}: нет маркеров блока токенов`); continue; }
  if (html.slice(a + START.length, b) !== theme) fails.push(`${file}: блок токенов разошёлся с theme.css`);
  const outside = html.slice(0, a) + html.slice(b);
  const raw = outside.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g);
  if (raw) fails.push(`${file}: сырые цвета вне токенов: ${[...new Set(raw)].join(', ')}`);
}
for (const [file, href, what] of [['index.html', 'kit.html', '«Каркас Г»'], ['index.html', 'hub.html', '«Хаб Г»'], ['kit.html', 'hub.html', '«Хаб Г»'],
  ['index.html', 'project.html', '«Проект Г»'], ['kit.html', 'project.html', '«Проект Г»'], ['hub.html', 'project.html', '«Проект Г»'],
  ['index.html', 'chat.html', '«Чат Г»'], ['kit.html', 'chat.html', '«Чат Г»'], ['hub.html', 'chat.html', '«Чат Г»'], ['project.html', 'chat.html', '«Чат Г»'],
  ['index.html', 'composer.html', '«Композер Г»'], ['chat.html', 'composer.html', '«Композер Г»'], ['composer.html', 'chat.html', '«Чат Г»'],
  ['index.html', 'onboarding.html', '«Вход Г»'], ['onboarding.html', 'chat.html', '«Чат Г»'], ['onboarding.html', 'hub.html', '«Хаб Г»'],
  ['index.html', 'newchat.html', '«Новый чат Г»'], ['newchat.html', 'chat.html', '«Чат Г»'], ['newchat.html', 'composer.html', '«Композер Г»']])
  if (!readFileSync(join(here, file), 'utf8').includes(`href="${href}"`)) fails.push(`${file} не ссылается на ${what} (${href})`);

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

// 6. «Хаб Г» (hub.html): каждый экран и слой × 2 темы × 360/390 × 4 состояния, затем сценарий переходов
const hubUrl = pathToFileURL(join(here, 'hub.html')).href;
await page.goto('about:blank'); await page.goto(`${hubUrl}#chats/light/360/full`); await page.waitForSelector('.phone');
const hubSet = h => page.evaluate(x => window.hubSet(x), h);
const entries = await page.evaluate(() => window.hubEntries());
const hubMd = readFileSync(join(here, 'screens-hub.md'), 'utf8');
for (const id of ['home', 'chats', 'projects', 'tasks', 'board', 'calendar', 'notes', 'graph', 'note', 'wiki', 'personas', 'specs', 'more', 'knowledge', 'usage', 'telemetry', 'wall', 'modules', 'menu', 'settings', 'providers', 'power', 'remote', 'whatsnew'])
  if (!entries.some(e => e.id === id)) fails.push(`хаб: нет экрана «${id}» из перечня волны`);
// Строка таблицы экранов: «| **Название** (`id`)» и строка таблицы переходов «| `id` |»
for (const e of entries) {
  if (!new RegExp(`^\\| \\*\\*[^|]+\\*\\* \\(\`${e.id}\`\\)[^\\n]*(\\|[^|\\n]{20,}){5}\\|$`, 'm').test(hubMd)) fails.push(`screens-hub.md: нет строки для «${e.id}» в таблице экранов`);
  if (!hubMd.includes(`| \`${e.id}\` |`)) fails.push(`screens-hub.md: нет переходов для «${e.id}»`);
}
// Где каждое состояние обязано быть видно в теле экрана
const HUB_STATE = { full: '[data-state="full"]', empty: '[data-state="empty"] .empty', loading: '[data-state="loading"] [aria-busy]', error: '[data-state="error"] .eic.err' };
let hubStates = 0;
for (const e of entries) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of Object.keys(HUB_STATE)) {
  const tag = `хаб ${e.id}/${t}/${w}/${s}`;
  await hubSet(`${e.id}/${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  const info = await page.evaluate(([sel]) => {
    const ph = document.querySelector('.phone');
    return {
      theme: document.documentElement.dataset.theme, w: Math.round(ph.getBoundingClientRect().width),
      state: !!ph.querySelector(sel), tabbar: ph.querySelectorAll('.tabbar').length,
      layer: ph.querySelectorAll('.sheet, .drawer, .dialog').length,
      errInFull: ph.querySelectorAll('[data-state="full"] .eic.err, [data-state="full"] [aria-busy]').length,
      retry: ph.querySelectorAll('[data-state="error"] [data-act="retry"]').length,
      dd: [...document.querySelectorAll('#spec dd')].filter(d => d.textContent.trim().length > 20).length,
      raw: /undefined|NaN|\$\{/.test(ph.textContent + ph.innerHTML.replace(/<path[^>]*>/g, '')),
    };
  }, [HUB_STATE[s]]);
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  if (Math.abs(info.w - w) > 1) fails.push(`${tag}: телефон шириной ${info.w}, а не ${w}`);
  if (!info.state) fails.push(`${tag}: не видно состояния (${HUB_STATE[s]})`);
  if (s === 'full' && info.errInFull) fails.push(`${tag}: в «с данными» видна ошибка или загрузка`);
  if (s === 'error' && !info.retry) fails.push(`${tag}: у ошибки нет «Повторить»`);
  if (e.layer && !info.layer) fails.push(`${tag}: слой не открыт`);
  if (!e.layer && info.tabbar !== (e.notab ? 0 : 1)) fails.push(`${tag}: таббар ${e.notab ? 'есть там, где экран отдан целиком' : 'пропал'}`);
  if (info.dd !== 6) fails.push(`${tag}: неполная анатомия (${info.dd} из 6)`);
  if (info.raw) fails.push(`${tag}: в разметке undefined / NaN / незакрытый шаблон`);
  hubStates++;
}

// Сценарий переходов внутри телефона: 360, светлая, с данными
const hfail = m => fails.push(`хаб: ${m}`);
const hub = (sel, o) => page.locator(`.phone ${sel}`, o);
const cur = () => page.locator('.phone .screen').getAttribute('data-screen');
const at = async (id, why) => { const c = await cur(); if (c !== id) hfail(`${why}: ждали экран «${id}», стало «${c}»`); };
const sheetY = async () => (await hub('.sheet').count())
  ? hub('.sheet').evaluate(e => e.getBoundingClientRect().top - e.closest('.phone').getBoundingClientRect().top) : -1;
const has = async (sel, text) => (await hub(sel).filter({ hasText: text }).count()) > 0;
await hubSet('chats/light/360/full');
try {
  // Таббар, чат без таббара, «назад», карман и «Все чаты и проекты»
  if ((await hub('.tab[aria-current="page"]').getAttribute('data-v')) !== 'chats') hfail('при старте активен не таб «Чаты»');
  await hub('.row[data-v="chat"]').first().click(); await at('chat', 'строка списка');
  if (await hub('.tabbar').count()) hfail('в чате таббар не скрылся');
  await hub('[data-v="pocket"]').click();
  if (!(await hub('.drawer').count())) hfail('тап по названию чата не открыл карман');
  await page.keyboard.press('Escape');
  if (await hub('.drawer').count()) hfail('Esc не закрыл карман');
  await hub('[data-v="pocket"]').click(); await hub('[data-act="all-chats"]').click();
  await at('chats', '«Все чаты и проекты» в кармане');
  if ((await hub('.tabbar').count()) !== 1) hfail('после кармана не вернулся таббар');
  await hub('.row[data-v="chat"]').first().click(); await hub('[aria-label="Назад"]').click(); await at('chats', '«назад» из чата');
  // Инлайн-поиск: фильтр, пустой результат, очистка
  await hub('[data-input="qChats"]').fill('ревью');
  if ((await hub('.row[data-v="chat"]').count()) !== 1) hfail('поиск по чатам не отфильтровал список');
  await hub('[data-input="qChats"]').fill('нетакогочата');
  if (!(await hub('.empty.compact').count())) hfail('пустой поиск по чатам без компактного EmptyState');
  await hub('[aria-label="Очистить поиск"]').click();
  if ((await hub('[data-input="qChats"]').inputValue()) !== '' || (await hub('.row[data-v="chat"]').count()) < 4) hfail('крестик не очистил поиск');
  // Шторка «Вид»: в половину, переключатель меняет список под ней, ручка — высота, Esc — закрыть
  await hub('[aria-label="Вид списка"]').click();
  if ((await sheetY()) < 200) hfail('шторка «Вид» открылась не в половину');
  await hub('[role="switch"][data-v="archived"]').click();
  if (!(await has('.row[data-v="chat"]', 'Отпуск в марте'))) hfail('«Чаты из архива» не показал архивный чат');
  await hub('.grip').click();
  const y = await sheetY();
  if (y === -1) hfail('ручка «Вида» закрыла шторку вместо смены высоты'); else if (y > 40) hfail('ручка не развернула «Вид»');
  await page.keyboard.press('Escape');
  if (await hub('.sheet').count()) hfail('Esc не закрыл «Вид»');
  // Проекты: «⋮» → «Удалить» → диалог; Esc снимает слои по одному
  await hub('.tab[data-v="projects"]').click(); await at('projects', 'таб «Проекты»');
  await hub('[data-v="pmenu"]').first().click();
  if (!(await hub('.sheet[data-ov="pmenu"]').count())) hfail('«⋮» не открыл шторку действий');
  await hub('.row', { hasText: 'Удалить проект' }).click();
  if (!(await hub('.dialog').count())) hfail('«Удалить проект» не открыл диалог');
  await page.keyboard.press('Escape');
  if ((await hub('.dialog').count()) || !(await hub('.sheet').count())) hfail('первый Esc должен закрыть только диалог');
  await page.keyboard.press('Escape');
  if (await hub('.sheet').count()) hfail('второй Esc не закрыл шторку');
  // «Назад» — куда пришли: проекты → проект → чат → назад → проект → назад → проекты
  await hub('.row[data-v="project"]').first().click(); await at('project', 'строка проекта');
  await hub('.row[data-v="chat"]').first().click(); await hub('[aria-label="Назад"]').click(); await at('project', '«назад» из чата проекта');
  await hub('[aria-label="Назад"]').click(); await at('projects', '«назад» из проекта');
  // Таб хранит свой стек, повторный тап — к корню
  await hub('.row[data-v="project"]').first().click(); await hub('.tab[data-v="chats"]').click(); await hub('.tab[data-v="projects"]').click();
  await at('project', 'возврат на таб «Проекты» (стек таба)');
  await hub('.tab[data-v="projects"]').click(); await at('projects', 'повторный тап по активному табу');
  // Задачи: сегменты, колонка доски, день календаря, задача и обратно
  await hub('.tab[data-v="tasks"]').click(); await at('tasks', 'таб «Задачи»');
  await hub('.seg [data-v="board"]').click(); await at('board', 'сегмент «Доска»');
  await hub('[data-act="col"][data-v="done"]').click();
  if (!(await has('.tcard', 'Ш9'))) hfail('чип колонки «Готово» не показал её карточки');
  await hub('.seg [data-v="calendar"]').click(); await at('calendar', 'сегмент «Календарь»');
  await hub('[data-act="day"][data-v="12"]').click();
  if (!(await has('.row', 'офтальмолог'))) hfail('тап по дню не сменил повестку');
  await hub('.row[data-v="task"]').first().click(); await at('task', 'строка повестки');
  await hub('[aria-label="Назад"]').click(); await at('calendar', '«назад» из задачи');
  if ((await hub('[data-act="day"][data-v="12"]').getAttribute('aria-pressed')) !== 'true') hfail('после «назад» календарь потерял выбранный день');
  // «Ещё» → заметки: раскрытие папки, поиск, граф, редактор без таббара, «Связи»
  await hub('.tab[data-v="more"]').click(); await at('more', 'таб «Ещё»');
  await hub('.row[data-v="notes"]').click(); await at('notes', '«Ещё» → «Заметки»');
  await hub('[data-act="fold"][data-v="Исследования"]').click();
  if (!(await has('.row', 'Батарея II'))) hfail('папка не раскрылась');
  await hub('[data-input="qNotes"]').fill('целевые');
  if ((await hub('.row[data-v="note"]').count()) !== 1) hfail('поиск по заметкам не отфильтровал');
  await hub('[aria-label="Очистить поиск"]').click();
  await hub('.seg [data-v="graph"]').click(); await at('graph', 'сегмент «Граф»');
  if ((await hub('.gnode').count()) < 5) hfail('в графе меньше пяти узлов');
  await hub('.gnode').first().click(); await at('note', 'узел графа');
  if (await hub('.tabbar').count()) hfail('в редакторе заметки таббар не скрылся');
  await hub('[aria-label="Связи заметки"]').click();
  if (!(await hub('.sheet[data-ov="links"]').count())) hfail('«Связи» не открыли шторку');
  await page.keyboard.press('Escape');
  await hub('[aria-label="Назад"]').click(); await at('graph', '«назад» из редактора');
  // Персоны: профиль → «Написать» → чат → назад → профиль
  await hub('.tab[data-v="more"]').click(); await at('more', 'повторный тап по «Ещё»');
  await hub('.row[data-v="personas"]').click(); await hub('.row[data-v="persona"]').first().click(); await at('persona', 'строка персоны');
  await hub('.t', { hasText: 'Написать' }).click(); await at('chat', '«Написать»');
  await hub('[aria-label="Назад"]').click(); await at('persona', '«назад» из чата персоны');
  // Меню профиля → «Питание» → диалог → «Отмена», подтверждение → тост, «назад» — туда, где открывали меню
  await hub('.tab[data-v="chats"]').click(); await hub('[aria-label="Меню профиля"]').click();
  if ((await sheetY()) < 200) hfail('меню профиля открылось не в половину');
  await hub('.row', { hasText: 'Питание компьютера' }).click(); await at('power', 'пункт «Питание компьютера»');
  if (await hub('.sheet').count()) hfail('пункт меню не закрыл шторку');
  await hub('.t', { hasText: 'Выключить' }).click();
  if (!(await hub('.dialog').count())) hfail('«Выключить» не открыл диалог');
  await hub('.dialog .t', { hasText: 'Отмена' }).click();
  if (await hub('.dialog').count()) hfail('«Отмена» не закрыла диалог');
  await hub('.t', { hasText: 'Выключить' }).click(); await hub('.dialog .t.danger-solid').click();
  if (!(await has('.toast', 'Выключаю'))) hfail('подтверждение не показало тост');
  await hub('[aria-label="Назад"]').click(); await at('chats', '«назад» из питания');
  // Уведомления — почти на весь экран; AI — палитра в половину, «Новый чат» ведёт в чат
  await hub('[aria-label="Уведомления"]').click();
  if ((await sheetY()) > 40) hfail('уведомления открылись не почти на весь экран');
  await page.keyboard.press('Escape');
  await hub('.tab.ai').click();
  if ((await sheetY()) < 200) hfail('палитра AI открылась не в половину');
  await hub('.row', { hasText: 'Новый чат' }).click(); await at('chat', '«Новый чат» в палитре');
  // Ошибка → «Повторить» → данные
  await hubSet('chats/light/360/error'); await hub('[data-act="retry"]').click();
  if (!(await hub('[data-state="full"] .row').count())) hfail('«Повторить» не вернул данные');
  // Переключатели витрины
  await hubSet('chats/light/360/full');
  await page.click('[data-entry="calendar"]'); await at('calendar', 'пункт витрины «Календарь»');
  await page.click('#c-theme [data-v="dark"]');
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') hfail('тема не переключилась');
  await page.click('#c-width [data-v="390"]');
  if (Math.abs(await page.locator('.phone').evaluate(e => e.getBoundingClientRect().width) - 390) > 1) hfail('ширина 390 не применилась');
} catch (e) { hfail(`сценарий оборвался: ${e.message.split('\n')[0]}`); }

// Кадры «Хаба Г»: ключевые экраны и слои, 390, обе темы — сеткой 7 × 2
if (shots) for (const t of ['light', 'dark']) {
  // После склейки кадра на странице чужой контент: возвращаем витрину перед каждой темой
  await page.goto('about:blank'); await page.goto(hubUrl); await page.waitForSelector('.phone');
  const parts = [];
  for (const id of ['home', 'chats', 'view', 'projects', 'pmenu', 'board', 'calendar', 'notes', 'graph', 'note', 'personas', 'more', 'usage', 'menu']) {
    await hubSet(`${id}/${t}/390/full`); await page.waitForTimeout(150);
    parts.push(await page.locator('.phone').screenshot());
  }
  await page.setViewportSize({ width: 7 * 402, height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; width:${7 * 402}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `hub-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}
// 7. «Проект Г» (project.html): каждый экран, панель и слой × 2 темы × 360/390 × 4 состояния, затем сценарий переходов
const projUrl = pathToFileURL(join(here, 'project.html')).href;
await page.goto('about:blank'); await page.goto(`${projUrl}#project/light/360/full`); await page.waitForSelector('.phone');
const projSet = h => page.evaluate(x => window.projSet(x), h);
const pEntries = await page.evaluate(() => window.projEntries());
const projMd = readFileSync(join(here, 'screens-project.md'), 'utf8');
// Перечень волны — группа «Проект» раздела 5 proposal.md (пункты 16–25), экран за экраном
for (const id of ['project', 'allp', 'palette', 'pchats', 'chat', 'pocket', 'pfeats', 'feature', 'fsteps', 'fdecisions', 'fmockups', 'fevents', 'ptasks', 'pboard', 'ptask', 'tasksp', 'move', 'newtask',
  'files', 'fileview', 'changes', 'diff', 'commit', 'where', 'docs', 'doc', 'dossier', 'team', 'skills', 'codegraph', 'arch', 'tools', 'services', 'psettings', 'pmodels', 'pusage', 'reader'])
  if (!pEntries.some(e => e.id === id)) fails.push(`проект: нет экрана «${id}» из перечня волны`);
for (const e of pEntries) {
  if (!new RegExp(`^\\| \\*\\*[^|]+\\*\\* \\(\`${e.id}\`\\)[^\\n]*(\\|[^|\\n]{20,}){5}\\|$`, 'm').test(projMd)) fails.push(`screens-project.md: нет строки для «${e.id}» в таблице экранов`);
  if (!projMd.includes(`| \`${e.id}\` |`)) fails.push(`screens-project.md: нет переходов для «${e.id}»`);
}
let projStates = 0;
for (const e of pEntries) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of Object.keys(HUB_STATE)) {
  const tag = `проект ${e.id}/${t}/${w}/${s}`;
  await projSet(`${e.id}/${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  // У панели состояние живёт в шторке; у экрана и слоя — в теле экрана
  const info = await page.evaluate(([sel, panel, id]) => {
    const ph = document.querySelector('.phone');
    const where = panel ? ph.querySelector('.sheet') : ph;
    return {
      theme: document.documentElement.dataset.theme, w: Math.round(ph.getBoundingClientRect().width),
      state: !!where?.querySelector(sel), tabbar: ph.querySelectorAll('.tabbar').length,
      layer: ph.querySelectorAll('.sheet, .drawer, .dialog').length,
      rail: panel ? [...ph.querySelectorAll('.sheet [role="tab"]')].map(x => x.dataset.v + ':' + x.getAttribute('aria-selected')) : [],
      errInFull: ph.querySelectorAll('[data-state="full"] .eic.err, [data-state="full"] [aria-busy]').length,
      retry: ph.querySelectorAll('[data-state="error"] [data-act="retry"]').length,
      dd: [...document.querySelectorAll('#spec dd')].filter(d => d.textContent.trim().length > 20).length,
      raw: /undefined|NaN|\$\{/.test(ph.textContent + ph.innerHTML.replace(/<path[^>]*>/g, '')),
    };
  }, [HUB_STATE[s], e.panel, e.id]);
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  if (Math.abs(info.w - w) > 1) fails.push(`${tag}: телефон шириной ${info.w}, а не ${w}`);
  if (!info.state) fails.push(`${tag}: не видно состояния (${HUB_STATE[s]})${e.panel ? ' в шторке панели' : ''}`);
  if (s === 'full' && info.errInFull) fails.push(`${tag}: в «с данными» видна ошибка или загрузка`);
  if (s === 'error' && !info.retry) fails.push(`${tag}: у ошибки нет «Повторить»`);
  if (e.layer && !info.layer) fails.push(`${tag}: слой не открыт`);
  if (e.panel && (info.rail.length !== 5 || !info.rail.includes(`${e.id}:true`))) fails.push(`${tag}: рельса панелей не та (${info.rail.join(', ')})`);
  if (!e.layer && info.tabbar !== (e.notab ? 0 : 1)) fails.push(`${tag}: таббар ${e.notab ? 'есть там, где экран отдан целиком' : 'пропал'}`);
  if (info.dd !== 6) fails.push(`${tag}: неполная анатомия (${info.dd} из 6)`);
  if (info.raw) fails.push(`${tag}: в разметке undefined / NaN / незакрытый шаблон`);
  projStates++;
}

// Сценарий переходов внутри телефона: 360, светлая, с данными — весь проект подряд
const pfail = m => fails.push(`проект: ${m}`);
const pr = (sel, o) => page.locator(`.phone ${sel}`, o);
const pat = async (id, why) => { const c = await page.locator('.phone .screen').getAttribute('data-screen'); if (c !== id) pfail(`${why}: ждали экран «${id}», стало «${c}»`); };
const psheetY = async () => (await pr('.sheet').count())
  ? pr('.sheet').evaluate(e => e.getBoundingClientRect().top - e.closest('.phone').getBoundingClientRect().top) : -1;
const ptitle = async () => (await pr('[data-sheet-title]').count()) ? pr('[data-sheet-title]').textContent() : '(шторки нет)';
const phas = async (sel, text) => (await pr(sel).filter({ hasText: text }).count()) > 0;
await projSet('project/light/360/full');
try {
  // Шапка: имя проекта целиком, активен таб «Проекты», разделы — сегменты под шапкой
  if ((await pr('.tab[aria-current="page"]').getAttribute('data-v')) !== 'projects') pfail('при старте активен не таб «Проекты»');
  if (!(await pr('.hdr .htitle').evaluate(e => e.scrollWidth <= e.clientWidth))) pfail('имя проекта в шапке обрезано');
  await pr('[aria-label="Разделы проекта"] [data-v="pchats"]').click(); await pat('pchats', 'сегмент «Чаты»');
  // Дерево: ветки, шеврон сворачивает, поиск идёт и по веткам, пустой поиск, очистка
  if ((await pr('.row.br').count()) !== 3) pfail('ветки в дереве не видны');
  await pr('[aria-label="Свернуть ветки: Шапка чата: вариант D"]').click();
  if ((await pr('.row.br').count()) !== 1) pfail('шеврон не свернул ветки');
  await pr('[data-input="qPChats"]').fill('тёмная');
  if ((await pr('.r56[data-v="chat"]').count()) !== 1) pfail('поиск не нашёл чат по его ветке');
  await pr('[data-input="qPChats"]').fill('нетакогочата');
  if (!(await pr('.empty.compact').count())) pfail('пустой поиск в дереве без компактного EmptyState');
  await pr('[aria-label="Очистить поиск"]').click();
  // Чат: без таббара, карман, шторка панелей на последней панели рельсы, высота, рельса
  await pr('.r56[data-v="chat"]').first().click(); await pat('chat', 'строка дерева');
  if (await pr('.tabbar').count()) pfail('в чате таббар не скрылся');
  await pr('[data-act="ov"][data-v="pocket"]').click();
  if (!(await pr('.drawer').count())) pfail('название чата не открыло карман');
  await page.keyboard.press('Escape');
  if (await pr('.drawer').count()) pfail('Esc не закрыл карман');
  await pr('[aria-label="Панели проекта"]').click();
  if ((await psheetY()) > 40) pfail('панели открылись не почти на весь экран');
  if ((await ptitle()) !== 'Изменения') pfail('шторка открылась не на последней панели рельсы');
  await pr('.grip').click();
  if ((await psheetY()) < 200) pfail('ручка не опустила панели до половины');
  await pr('[role="tab"][aria-label="Файлы"]').click();
  if ((await ptitle()) !== 'Файлы') pfail('рельса не переключила панель');
  if ((await psheetY()) < 200) pfail('смена панели поменяла высоту шторки');
  // Файлы: «вверх», папка, файл экраном без таббара, «назад» — в ту же шторку, папку и высоту
  await pr('[aria-label="На уровень вверх"]').click();
  if (!(await phas('.row', 'mobile-redesign'))) pfail('«вверх» не поднял на уровень');
  await pr('.row[data-act="dir"][data-v="mobile-redesign"]').click();
  await pr('.row[data-act="file"][data-v="check.mjs"]').click(); await pat('fileview', 'файл в панели');
  if (await pr('.sheet').count()) pfail('файл открылся в шторке, а не экраном');
  if (await pr('.tabbar').count()) pfail('в просмотре файла таббар не скрылся');
  await pr('[aria-label="Назад"]').click(); await pat('chat', '«назад» из файла');
  if ((await ptitle()) !== 'Файлы') pfail('«назад» из файла не вернул шторку «Файлы»');
  if (!(await pr('.row[data-v="check.mjs"]').count())) pfail('«назад» из файла потерял папку');
  if ((await psheetY()) < 200) pfail('«назад» из файла не сохранил высоту шторки');
  // Изменения: дифф, «Отменить» — диалог и Esc по одному слою, «назад» — в шторку
  await pr('[role="tab"][aria-label="Изменения"]').click();
  await pr('.sheet .row[data-v="diff"]').first().click(); await pat('diff', 'файл в «Изменениях»');
  await pr('[aria-label="Отменить изменения в файле"]').click();
  if (!(await pr('.dialog').count())) pfail('«Отменить изменения» не открыл диалог');
  await page.keyboard.press('Escape');
  if (await pr('.dialog').count()) pfail('Esc не закрыл диалог');
  await pat('diff', 'Esc на диалоге');
  await pr('[aria-label="Назад"]').click();
  if ((await ptitle()) !== 'Изменения') pfail('«назад» из диффа не вернул шторку «Изменения»');
  // Коммит: неактивен без сообщения, генерация включает, коммит → тост и пустые «Изменения», бейдж пропал
  await pr('.sheet [data-v="commit"]').click(); await pat('commit', '«Коммит» в шторке');
  if (!(await pr('[data-act="commit"]').isDisabled())) pfail('«Закоммитить» активна без сообщения');
  await pr('[data-act="genmsg"]').click();
  if (await pr('[data-act="commit"]').isDisabled()) pfail('сообщение не включило «Закоммитить»');
  await pr('[data-act="commit"]').click(); await pat('chat', 'после коммита');
  if (!(await phas('.toast', '3f2a91c'))) pfail('коммит не показал тост с хешем');
  if (!(await pr('.sheet .empty').count())) pfail('после коммита «Изменения» не опустели');
  if (await pr('.hdr .badge').count()) pfail('после коммита не пропал бейдж «есть изменения»');
  await page.keyboard.press('Escape');
  if (await pr('.sheet').count()) pfail('Esc не закрыл шторку панелей');
  // «Где»: в половину, выбор ветки меняет чип
  await pr('[data-act="ov"][data-v="where"]').click();
  if ((await psheetY()) < 200) pfail('«Где» открылась не в половину');
  await pr('[role="radio"][data-v="master"]').click();
  if (!(await pr('[data-where]').textContent()).includes('master')) pfail('выбор ветки не поменял чип «Где»');
  // Строка фичи → фича; вкладки меняются на месте и не растят стек
  await pr('.fstrip').click(); await pat('feature', 'строка фичи в чате');
  await pr('[aria-label="Вкладки фичи"] [data-v="fsteps"]').click(); await pat('fsteps', 'вкладка «Шаги»');
  await pr('.row[data-v="ptask"]').first().click(); await pat('ptask', 'шаг фичи');
  await pr('[aria-label="Назад"]').click(); await pat('fsteps', '«назад» из задачи шага');
  await pr('[aria-label="Назад"]').click(); await pat('chat', '«назад» с вкладки фичи (стек не должен расти)');
  await pr('[aria-label="Назад"]').click(); await pat('pchats', '«назад» из чата');
  // Задачи: доска — одна колонка за раз, перенос шторкой, «назад» — с той же колонкой, новая задача
  await pr('[aria-label="Разделы проекта"] [data-v="ptasks"]').click(); await pat('ptasks', 'сегмент «Задачи»');
  await pr('[aria-label="Вид задач"] [data-v="pboard"]').click(); await pat('pboard', 'вид «Доска»');
  await pr('[data-act="col"][data-v="done"]').click();
  if (!(await phas('.tcard', 'Г1 · Каркас Г')) || (await phas('.tcard', 'Г4'))) pfail('чип колонки показал не одну колонку');
  await pr('.tcard').first().click(); await pat('ptask', 'карточка доски');
  await pr('[aria-label^="Переместить в…"]').click();
  if ((await psheetY()) < 200) pfail('«Переместить в…» открылась не в половину');
  await pr('[role="radio"][data-v="review"]').click();
  if (await pr('.sheet').count()) pfail('выбор колонки не закрыл шторку');
  if (!(await pr('.hdr .hsub').textContent()).includes('На проверке')) pfail('колонка задачи не сменилась');
  await pr('[aria-label="Назад"]').click(); await pat('pboard', '«назад» из задачи на доску');
  if ((await pr('[data-act="col"][data-v="done"]').getAttribute('aria-pressed')) !== 'true') pfail('после «назад» доска потеряла колонку');
  await pr('.fab').click();
  if ((await psheetY()) > 40) pfail('«Новая задача» открылась не почти на весь экран');
  if (!(await pr('[data-act="create"]').isDisabled())) pfail('«Создать задачу» активна без названия');
  await pr('[data-input="ntTitle"]').fill('Проверить тёмную тему');
  await pr('[data-act="create"]').click();
  if ((await pr('.sheet').count()) || !(await phas('.toast', 'создана'))) pfail('создание задачи не закрыло шторку с тостом');
  // Документы и история решений: вернулись на телефон; «назад» по цепочке — в шторку «Документы»
  await pr('[aria-label="Панели проекта"]').click(); await pr('[role="tab"][aria-label="Документы"]').click();
  await pr('.row[data-v="ADR-023 · Контекст хода"]').click(); await pat('doc', 'документ в панели');
  await pr('[aria-label="История решений по файлу"]').click(); await pat('dossier', '«История решений по файлу»');
  await pr('.row[data-act="dos"][data-v="1"]').click();
  if (!(await phas('.dos', 'Шторка с двумя высотами'))) pfail('паспорт не раскрылся');
  await pr('[data-input="qDos"]').fill('селектор');
  if ((await pr('.row[data-act="dos"]').count()) !== 1) pfail('поиск по решениям не отфильтровал');
  await pr('[aria-label="Очистить поиск"]').click();
  await pr('[aria-label="Назад"]').click(); await pat('doc', '«назад» из истории');
  await pr('[aria-label="Назад"]').click(); await pat('pboard', '«назад» из документа');
  if ((await ptitle()) !== 'Документы') pfail('«назад» из документа не вернул шторку «Документы»');
  // «Все панели» → настройки → «Удалить» — диалог; модели — шторка выбора; «назад» — в «Все панели»
  await pr('[role="tab"][aria-label="Все панели"]').click();
  await pr('.row[data-v="psettings"]').click(); await pat('psettings', '«Настройки проекта» во всех панелях');
  await pr('.row', { hasText: 'Удалить проект' }).click();
  if (!(await pr('.dialog').count())) pfail('«Удалить проект» не открыл диалог');
  await pr('.dialog .t', { hasText: 'Отмена' }).click();
  if (await pr('.dialog').count()) pfail('«Отмена» не закрыла диалог');
  await pr('.row[data-v="pmodels"]').click(); await pat('pmodels', '«Модели проекта»');
  await pr('.row[data-act="pick"][data-v="strong"]').click();
  if ((await psheetY()) < 200) pfail('выбор модели открылся не в половину');
  await pr('[role="radio"][data-v="Sonnet 5.5"]').click();
  if ((await pr('[data-slot="strong"]').textContent()) !== 'Sonnet 5.5') pfail('выбор модели не поменял слот');
  await pr('[aria-label="Назад"]').click(); await pat('psettings', '«назад» из моделей');
  await pr('[aria-label="Назад"]').click();
  if ((await ptitle()) !== 'Все панели') pfail('«назад» из настроек не вернул «Все панели»');
  await page.keyboard.press('Escape');
  // Повторный тап по «Проектам» — к обзору
  await pr('.tab[data-v="projects"]').click(); await pat('project', 'повторный тап по «Проектам»');
  // Сервисы: кнопка меняет метку; ридер из чата без таббара; палитра AI проекта
  await projSet('services/light/360/full');
  await pr('[aria-label="Запустить: Бэкенд"]').click();
  if (!(await pr('.trow', { hasText: 'Бэкенд' }).textContent()).includes('работает')) pfail('«Запустить» не поменял метку сервиса');
  await projSet('chat/light/360/full');
  await pr('.tcard[data-v="reader"]').click(); await pat('reader', 'карточка ссылки в чате');
  if (await pr('.tabbar').count()) pfail('в ридере таббар не скрылся');
  await pr('[aria-label="Назад"]').click(); await pat('chat', '«назад» из ридера');
  await projSet('project/light/360/full');
  await pr('.tab.ai').click();
  if ((await psheetY()) < 200) pfail('палитра AI проекта открылась не в половину');
  await pr('.row', { hasText: 'Новый чат в проекте' }).click(); await pat('chat', '«Новый чат в проекте»');
  // Ошибка панели → «Повторить» → данные в шторке
  await projSet('changes/light/360/error'); await pr('.sheet [data-act="retry"]').click();
  if (!(await pr('.sheet [data-state="full"] .row').count())) pfail('«Повторить» в панели не вернул данные');
  // Переключатели витрины
  await projSet('project/light/360/full');
  await page.click('[data-entry="pboard"]'); await pat('pboard', 'пункт витрины «Задачи · доска»');
  await page.click('#c-theme [data-v="dark"]');
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') pfail('тема не переключилась');
  await page.click('#c-width [data-v="390"]');
  if (Math.abs(await page.locator('.phone').evaluate(e => e.getBoundingClientRect().width) - 390) > 1) pfail('ширина 390 не применилась');
} catch (e) { pfail(`сценарий оборвался: ${e.message.split('\n')[0]}`); }

// Кадры «Проекта Г»: ключевые экраны, панели и слои, 390, обе темы — сеткой 7 × 2
if (shots) for (const t of ['light', 'dark']) {
  await page.goto('about:blank'); await page.goto(projUrl); await page.waitForSelector('.phone');
  const parts = [];
  for (const id of ['project', 'pchats', 'chat', 'changes', 'commit', 'files', 'fileview', 'feature', 'pboard', 'ptask', 'newtask', 'docs', 'dossier', 'allp']) {
    await projSet(`${id}/${t}/390/full`); await page.waitForTimeout(150);
    parts.push(await page.locator('.phone').screenshot());
  }
  await page.setViewportSize({ width: 7 * 402, height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; width:${7 * 402}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `project-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}
// 8. «Чат Г» (chat.html): каждый экран, панель и слой × 2 темы × 360/390 × 4 состояния, затем сценарий переходов
const chatUrl = pathToFileURL(join(here, 'chat.html')).href;
await page.goto('about:blank'); await page.goto(`${chatUrl}#chat/light/360/full`); await page.waitForSelector('.phone');
const chatSet = h => page.evaluate(x => window.chatSet(x), h);
const cEntries = await page.evaluate(() => window.chatEntries());
const chatMd = readFileSync(join(here, 'screens-chat.md'), 'utf8');
// Перечень волны — группа «Чат» раздела 5 proposal.md (пункты 26–31), экран за экраном
for (const id of ['chat', 'pocket', 'menu', 'usage', 'delchat', 'feed', 'plan', 'ask', 'msgmore', 'compose', 'running', 'plus', 'mode',
  'ctxrow', 'where', 'exec', 'ctx', 'files', 'tasksp', 'changes', 'allp', 'fileview', 'gen', 'imgview', 'midi', 'genpanel', 'voicerec', 'voicemode', 'handsfree', 'voiceset'])
  if (!cEntries.some(e => e.id === id)) fails.push(`чат: нет экрана «${id}» из перечня волны`);
for (const e of cEntries) {
  if (!new RegExp(`^\\| \\*\\*[^|]+\\*\\* \\(\`${e.id}\`\\)[^\\n]*(\\|[^|\\n]{20,}){5}\\|$`, 'm').test(chatMd)) fails.push(`screens-chat.md: нет строки для «${e.id}» в таблице экранов`);
  if (!chatMd.includes(`| \`${e.id}\` |`)) fails.push(`screens-chat.md: нет переходов для «${e.id}»`);
}
const CHAT_RAIL = 'files,tasksp,changes,ctx,allp';
let chatStates = 0;
for (const e of cEntries) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of Object.keys(HUB_STATE)) {
  const tag = `чат ${e.id}/${t}/${w}/${s}`;
  await chatSet(`${e.id}/${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  const info = await page.evaluate(([sel, panel]) => {
    const ph = document.querySelector('.phone');
    const where = panel ? ph.querySelector('.sheet') : ph;
    const comp = ph.querySelector('.composer');
    return {
      theme: document.documentElement.dataset.theme, w: Math.round(ph.getBoundingClientRect().width),
      state: !!where?.querySelector(sel), tabbar: ph.querySelectorAll('.tabbar').length, composer: ph.querySelectorAll('.composer').length,
      ctx: comp && comp.dataset.composer !== 'rec' ? [...comp.querySelectorAll('.ctxrow .chip')].filter(c => c.getBoundingClientRect().width > 0).map(c => c.textContent.trim().split(' ')[0] === 'С' ? 'С чем' : c.textContent.trim().split(' ')[0]).join(' · ') : '',
      rec: comp?.dataset.composer === 'rec',
      head: comp ? !!(ph.querySelector('.hdr [aria-label="Назад"]') && ph.querySelector('.hdr .av') && ph.querySelector('.hdr .ctxchip') && ph.querySelector('.hdr [aria-label="Меню чата"]') && ph.querySelector('.hdr [aria-label="Панели чата"]')) : true,
      layer: ph.querySelectorAll('.sheet, .drawer, .dialog').length,
      rail: panel ? [...ph.querySelectorAll('.sheet [role="tab"]')].map(x => x.dataset.v + ':' + x.getAttribute('aria-selected')) : [],
      errInFull: ph.querySelectorAll('[data-state="full"] .eic.err, [data-state="full"] [aria-busy]').length,
      retry: ph.querySelectorAll('[data-state="error"] [data-act="retry"]').length,
      dd: [...document.querySelectorAll('#spec dd')].filter(d => d.textContent.trim().length > 20).length,
      raw: /undefined|NaN|\$\{/.test(ph.textContent + ph.innerHTML.replace(/<path[^>]*>/g, '')),
    };
  }, [HUB_STATE[s], e.panel]);
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  if (Math.abs(info.w - w) > 1) fails.push(`${tag}: телефон шириной ${info.w}, а не ${w}`);
  if (!info.state) fails.push(`${tag}: не видно состояния (${HUB_STATE[s]})${e.panel ? ' в шторке панели' : ''}`);
  if (s === 'full' && info.errInFull) fails.push(`${tag}: в «с данными» видна ошибка или загрузка`);
  if (s === 'error' && !info.retry) fails.push(`${tag}: у ошибки нет «Повторить»`);
  if ((e.layer || e.panel) && !info.layer) fails.push(`${tag}: слой не открыт`);
  // Таббара в чате нет ни на одном экране, слое и панели — он есть только у «Чатов», откуда пришли
  if (info.tabbar !== (e.hub ? 1 : 0)) fails.push(`${tag}: ${e.hub ? 'у «Чатов» пропал таббар' : 'в чате виден таббар'}`);
  // Композер живёт во всех состояниях чата и уходит с экранов чтения (файл, картинка, MIDI, разговор без рук)
  if (info.composer !== (e.composer ? 1 : 0)) fails.push(`${tag}: ${e.composer ? 'нет композера' : 'композер на экране, отданном чтению'}`);
  if (e.composer && !info.rec && info.ctx !== 'Где · С чем · Чем') fails.push(`${tag}: строка контекста не «Где · С чем · Чем» (${info.ctx})`);
  if (!info.head) fails.push(`${tag}: шапка чата неполная (назад, аватар, чип, «⋯», панели)`);
  if (e.panel && (info.rail.map(x => x.split(':')[0]).join(',') !== CHAT_RAIL || !info.rail.includes(`${e.id}:true`))) fails.push(`${tag}: рельса панелей не та (${info.rail.join(', ')})`);
  if (info.dd !== 6) fails.push(`${tag}: неполная анатомия (${info.dd} из 6)`);
  if (info.raw) fails.push(`${tag}: в разметке undefined / NaN / незакрытый шаблон`);
  chatStates++;
}

// Сценарий переходов внутри телефона: 360, светлая — весь чат подряд
const cfail = m => fails.push(`чат: ${m}`);
const cr = (sel, o) => page.locator(`.phone ${sel}`, o);
const cat = async (id, why) => { const c = await page.locator('.phone .screen').getAttribute('data-screen'); if (c !== id) cfail(`${why}: ждали экран «${id}», стало «${c}»`); };
const csheetY = async () => (await cr('.sheet').count())
  ? cr('.sheet').evaluate(e => e.getBoundingClientRect().top - e.closest('.phone').getBoundingClientRect().top) : -1;
const ctitle = async () => (await cr('[data-sheet-title]').count()) ? cr('[data-sheet-title]').textContent() : '(шторки нет)';
const chas = async (sel, text) => (await cr(sel).filter({ hasText: text }).count()) > 0;
const draft = () => cr('[data-input="draft"]').inputValue();
await chatSet('inbox/light/360/full');
try {
  // Откуда пришли → чат: таббар уходит, название не режется до пары букв
  await cr('.row[data-act="open"]').first().click(); await cat('chat', 'строка «Чатов»');
  if (await cr('.tabbar').count()) cfail('в чате остался таббар');
  if ((await cr('[data-title]').evaluate(e => e.getBoundingClientRect().width)) < 100) cfail('название чата в шапке уже 100 px');
  // Оба входа шапки: название → карман (Esc закрывает), «назад» → туда, откуда пришли
  await cr('[aria-label^="Чаты проекта"]').click();
  if (!(await cr('.drawer').count())) cfail('тап по названию не открыл карман');
  await page.keyboard.press('Escape');
  if (await cr('.drawer').count()) cfail('Esc не закрыл карман');
  await cr('[aria-label="Назад"]').click(); await cat('inbox', '«назад» из чата');
  if (!(await cr('.tabbar').count())) cfail('после «назад» у «Чатов» нет таббара');
  await cr('.row[data-act="open"]').first().click();
  // Панели: шторка на «Контексте» почти на весь экран, ручка → половина, рельса держит высоту
  await cr('[aria-label="Панели чата"]').click();
  if ((await ctitle()) !== 'Контекст') cfail(`панели открылись не на «Контексте», а на «${await ctitle()}»`);
  const y1 = await csheetY();
  if (y1 < 0 || y1 > 60) cfail(`шторка панелей не почти на весь экран (верх ${Math.round(y1)})`);
  await cr('.grip').click();
  const y2 = await csheetY();
  if (y2 < 200) cfail('ручка не опустила шторку до половины');
  const rail = await cr('.sheet [role="tab"]').evaluateAll(xs => xs.map(x => x.getAttribute('aria-label')).join(' · '));
  if (rail !== 'Файлы · Задачи · Изменения · Контекст · Все панели') cfail(`рельса в чате: ${rail}`);
  await cr('[role="tab"][aria-label="Изменения"]').click();
  if ((await ctitle()) !== 'Изменения') cfail('рельса не переключила на «Изменения»');
  if (Math.abs((await csheetY()) - y2) > 1) cfail('рельса сменила высоту шторки');
  // Файл из панели — экраном без композера; «назад» возвращает шторку «Файлы» на ту же высоту
  await cr('[role="tab"][aria-label="Файлы"]').click();
  await cr('.row[data-act="file"]').first().click(); await cat('fileview', 'файл из панели');
  if (await cr('.composer').count()) cfail('в файле остался композер');
  await cr('[aria-label="Назад"]').click();
  if ((await ctitle()) !== 'Файлы') cfail('«назад» из файла не вернул шторку «Файлы»');
  if (Math.abs((await csheetY()) - y2) > 1) cfail('«назад» из файла сменил высоту шторки');
  await cr('.dim').click({ position: { x: 10, y: 10 } });
  if (await cr('.sheet').count()) cfail('затемнение не закрыло шторку');
  // «⋯» → меню в половину → «Удалить чат» → диалог, Esc снимает его
  await cr('[aria-label="Меню чата"]').click();
  if ((await csheetY()) < 200) cfail('меню «⋯» открылось не в половину');
  await cr('.row', { hasText: 'Удалить чат' }).click();
  if (!(await cr('.dialog').count())) cfail('«Удалить чат» не открыл диалог');
  await page.keyboard.press('Escape');
  if (await cr('.dialog').count()) cfail('Esc не закрыл диалог');
  // Объединённый чип → «Контекст и расход»
  await cr('.ctxchip').click();
  if ((await ctitle()) !== 'Контекст и расход') cfail('чип контекста не открыл «Контекст и расход»');
  await cr('.sheet [aria-label="Закрыть"]').click();
  // Композер: «Отправить» неактивна без текста → ввод → отправка → реплика, статус в шапке, «Стоп» → плашка
  if (!(await cr('[aria-label="Отправить"]').isDisabled())) cfail('«Отправить» активна без текста');
  await cr('[data-input="draft"]').fill('Проверь шапку на 390');
  if (await cr('[aria-label="Отправить"]').isDisabled()) cfail('«Отправить» неактивна с текстом');
  await cr('[aria-label="Отправить"]').click();
  if (!(await chas('.msg-u', 'Проверь шапку на 390'))) cfail('реплика не легла в ленту');
  if (!(await cr('[aria-label="Остановить ход"]').count())) cfail('после отправки нет «Стоп»');
  if (!(await chas('.hdr', 'думает'))) cfail('статус хода не в шапке');
  await cr('[aria-label="Остановить ход"]').click();
  if (!(await chas('.svc', 'Ход остановлен')) || !(await cr('[aria-label="Отправить"]').count())) cfail('«Стоп» не остановил ход');
  // Режим → «План»; «+» → вложение → крестик
  await cr('[data-mode]').click(); await cr('[role="radio"][data-v="plan"]').click();
  if (!(await cr('[data-mode]').textContent()).includes('План')) cfail('режим не сменился на «План»');
  await cr('[aria-label="Прикрепить или действие"]').click(); await cr('.row', { hasText: 'Файл с телефона' }).click();
  if (!(await cr('.attc').count())) cfail('«Файл с телефона» не добавил вложение');
  await cr('[aria-label="Убрать вложение"]').click();
  if (await cr('.attc').count()) cfail('крестик не убрал вложение');
  // Строка контекста: «Где» → ветка в чипе; «Чем» → модель в чипе; «С чем» → панель «Контекст»
  await cr('[aria-label^="Где:"]').click(); await cr('[role="radio"][data-v="master"]').click();
  if (!(await cr('[data-where]').textContent()).includes('master')) cfail('ветка не попала в чип «Где»');
  await cr('[aria-label^="Чем:"]').click(); await cr('[role="radio"][data-v="Sonnet 5.5"]').click();
  if ((await cr('[data-exec]').textContent()) !== 'Sonnet 5.5') cfail('модель не попала в чип «Чем»');
  await cr('[aria-label^="С чем:"]').click();
  if ((await ctitle()) !== 'Контекст') cfail('«С чем» не открыл панель «Контекст»');
  await page.keyboard.press('Escape');
  // Чипы действий с основным объектом: выбор меняет подсказку поля
  await chatSet('ctxrow/light/360/full');
  if ((await cr('.acts .chip').count()) !== 4) cfail('нет ряда чипов действий с основным объектом');
  await cr('.acts .chip[data-v="bg"]').click();
  if ((await cr('.acts .chip[data-v="bg"]').getAttribute('aria-pressed')) !== 'true') cfail('чип действия не выбрался');
  if ((await cr('[data-input="draft"]').getAttribute('placeholder')) !== 'Что оставить на переднем плане?') cfail('подсказка поля не сменилась по действию');
  // Панель «Контекст»: крестик убирает референс
  await cr('[aria-label^="С чем:"]').click();
  await cr('[aria-label="Убрать «Майя» из контекста"]').click();
  if (!(await chas('.cap', 'Референсы · 1'))) cfail('крестик не убрал референс из «Контекста»');
  await page.keyboard.press('Escape');
  // Лента: инструмент раскрывается, «Ещё 2» показывает хвост, действия под ответом ≥ 40, «⋯» → шторка «Ответ»
  await chatSet('feed/light/360/full');
  await cr('.toolc .row').first().click();
  if ((await cr('.toolc .row').first().getAttribute('aria-expanded')) !== 'true' || !(await cr('.toolc .code').count())) cfail('инструмент не раскрылся');
  const nTools = await cr('.toolc').count();
  await cr('[data-act="more"]').click();
  if ((await cr('.toolc').count()) !== nTools + 2) cfail('«Ещё 2 инструмента» не показал хвост');
  const pa = await cr('.pact .t.icon').evaluateAll(xs => Math.min(...xs.map(x => Math.min(x.getBoundingClientRect().width, x.getBoundingClientRect().height))));
  if (pa < 39.5) cfail(`действия под ответом меньше 40 (${Math.round(pa)})`);
  await cr('[aria-label="Озвучить ответ"]').first().click();
  if (!(await cr('[aria-label="Остановить озвучку"]').count())) cfail('«Озвучить» не включил озвучку');
  await cr('[aria-label="Ещё действия с ответом"]').first().click();
  if ((await ctitle()) !== 'Ответ') cfail('«⋯» под ответом не открыл шторку «Ответ»');
  await page.keyboard.press('Escape');
  // План: «Принять» → метка и карточка выполнения
  await chatSet('plan/light/360/full'); await cr('[data-act="planok"]').click();
  if (!(await chas('[data-plan] .ftag', 'принят')) || !(await cr('[data-todo]').count())) cfail('«Принять» не принял план');
  // Вопрос агента и разрешение
  await chatSet('ask/light/360/full');
  if (!(await cr('[data-act="askok"]').isDisabled())) cfail('«Ответить» активна без выбора');
  await cr('[role="radio"][data-v="half"]').click(); await cr('[data-act="askok"]').click();
  if (!(await chas('.msg-u', 'Половина экрана'))) cfail('ответ на вопрос не лёг в ленту');
  await cr('[data-act="perm"][data-v="once"]').click();
  if (!(await chas('.svc', 'Разрешено один раз'))) cfail('«Разрешить» не дал плашку');
  // Генерация: вариант, картинка экраном и назад, «+» → «Сгенерировать» → цена → идущая карточка, MIDI
  await chatSet('gen/light/360/full');
  await cr('.pics .pic[data-v="2"]').click();
  if ((await cr('.pics .pic[data-v="2"]').getAttribute('aria-pressed')) !== 'true') cfail('вариант картинки не выбрался');
  await cr('[aria-label="Открыть картинку"]').click(); await cat('imgview', '«Открыть картинку»');
  if (await cr('.composer').count()) cfail('на картинке экраном остался композер');
  await cr('[aria-label="Назад"]').click(); await cat('gen', '«назад» из картинки');
  await cr('[aria-label="Прикрепить или действие"]').click(); await cr('.row', { hasText: 'Сгенерировать' }).click();
  if ((await ctitle()) !== 'Генерация') cfail('«Сгенерировать» не открыл шторку «Генерация»');
  await cr('[data-act="gcount"][data-v="3"]').click();
  if (!(await chas('.sheetfoot', '9 ₽'))) cfail('цена на кнопке не пересчиталась');
  await cr('[data-act="genrun"]').click();
  if (await cr('.sheet').count() || !(await cr('[data-media="run"]').count())) cfail('«Сгенерировать» не дал идущую карточку');
  await cr('.tcard[data-v="midi"]').click(); await cat('midi', 'карточка MIDI');
  await cr('[data-act="midiplay"]').click();
  if (!(await chas('[data-act="midiplay"]', 'Пауза'))) cfail('«Играть» не включил MIDI');
  await cr('[aria-label="Назад"]').click(); await cat('gen', '«назад» из MIDI');
  // Голосовой ввод: запись в композере → «Готово» → текст в поле, отправка активна
  await chatSet('chat/light/360/full');
  await cr('[aria-label="Голосовой ввод"]').click();
  if (!(await cr('[data-composer="rec"]').count())) cfail('микрофон не включил запись');
  await cr('[aria-label="Готово: распознать"]').click();
  if (!(await draft()).length || await cr('[aria-label="Отправить"]').isDisabled()) cfail('распознанный текст не лёг в поле');
  // Разговор без рук: фазы, пауза, шторка «Голос», «Завершить»
  await chatSet('voicemode/light/360/full');
  await cr('.tcard[data-v="handsfree"]').click(); await cat('handsfree', 'карточка «Разговор без рук»');
  if ((await cr('[data-phase-label]').textContent()) !== 'Слушаю…') cfail('разговор начался не со «Слушаю…»');
  await cr('.orb').click();
  if ((await cr('[data-phase-label]').textContent()) !== 'Думаю…') cfail('круг не сменил фазу');
  await cr('[data-act="hfpause"]').click();
  if ((await cr('[data-phase-label]').textContent()) !== 'Пауза') cfail('«Пауза» не поставила разговор на паузу');
  await cr('[aria-label="Голос и скорость"]').click();
  if ((await csheetY()) < 200) cfail('шторка «Голос» открылась не в половину');
  await page.keyboard.press('Escape');
  await cr('.t', { hasText: 'Завершить' }).click(); await cat('voicemode', '«Завершить» разговор');
  // Пустой чат: подсказка кладёт текст в поле; ошибка → «Повторить» → лента
  await chatSet('chat/light/360/empty'); await cr('[data-act="starter"]').first().click();
  if (!(await draft()).length) cfail('подсказка пустого чата не легла в поле');
  await chatSet('chat/light/360/error'); await cr('[data-act="retry"]').click();
  if (!(await cr('[data-state="full"] .msg-u').count())) cfail('«Повторить» не вернул ленту');
  // Удаление: «⋯» → «Удалить чат» → подтверждение → «Чаты» с таббаром
  await cr('[aria-label="Меню чата"]').click(); await cr('.row', { hasText: 'Удалить чат' }).click();
  await cr('.dialog .t', { hasText: 'Удалить чат' }).click(); await cat('inbox', 'удаление чата');
  // Переключатели витрины
  await page.click('[data-entry="genpanel"]');
  if ((await ctitle()) !== 'Генерация') cfail('пункт витрины «Шторка «Генерация»» не открыл шторку');
  await page.click('#c-theme [data-v="dark"]');
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') cfail('тема не переключилась');
  await page.click('#c-width [data-v="390"]');
  if (Math.abs(await page.locator('.phone').evaluate(e => e.getBoundingClientRect().width) - 390) > 1) cfail('ширина 390 не применилась');
} catch (e) { cfail(`сценарий оборвался: ${e.message.split('\n')[0]}`); }

// Кадры «Чата Г»: ключевые экраны, панели и слои, 390, обе темы — сеткой 8 × 2
if (shots) for (const t of ['light', 'dark']) {
  await page.goto('about:blank'); await page.goto(chatUrl); await page.waitForSelector('.phone');
  const parts = [];
  for (const id of ['chat', 'pocket', 'feed', 'plan', 'ask', 'compose', 'running', 'ctxrow', 'ctx', 'gen', 'genpanel', 'imgview', 'midi', 'voicerec', 'voicemode', 'handsfree']) {
    await chatSet(`${id}/${t}/390/full`); await page.waitForTimeout(150);
    parts.push(await page.locator('.phone').screenshot({ animations: 'disabled' }));
  }
  await page.setViewportSize({ width: 8 * 402, height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; width:${8 * 402}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `chatg-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}
// 9. «Композер Г» (composer.html): каждый пункт × 2 темы × 360/390 × 6 состояний, затем сценарий выбора модели, тира и собеседника
const compUrl = pathToFileURL(join(here, 'composer.html')).href;
await page.goto('about:blank'); await page.goto(`${compUrl}#idle/light/360/full`); await page.waitForSelector('.phone');
const compSet = h => page.evaluate(x => window.compSet(x), h);
const kEntries = await page.evaluate(() => window.compEntries());
const kMech = await page.evaluate(() => window.compMech());
for (const e of kEntries) e.mech = kMech[e.id];
const compMd = readFileSync(join(here, 'screens-composer.md'), 'utf8');
for (const id of ['idle', 'typed', 'attach', 'running', 'warn', 'object', 'pills', 'slash', 'rec', 'exec', 'persona', 'media', 'mode', 'bypass', 'plus', 'more', 'team', 'teamon', 'teamrun', 'teamset', 'teamneed', 'phrases', 'limitinfo', 'where'])
  if (!kEntries.some(e => e.id === id)) fails.push(`композер: нет пункта «${id}»`);
for (const e of kEntries) {
  if (!new RegExp(`^\\| \\*\\*[^|]+\\*\\* \\(\`${e.id}\`\\)[^\\n]*(\\|[^|\\n]{20,}){5}\\|$`, 'm').test(compMd)) fails.push(`screens-composer.md: нет строки пункта «${e.id}»`);
  if (!compMd.includes(`| \`${e.id}\` |`)) fails.push(`screens-composer.md: нет переходов для «${e.id}»`);
}
// Инвентаризация: каждая строка — file:line, пометка «есть на мобиле / потеряна», место в Г; «потеряна» — с объяснением
const inv = [...compMd.matchAll(/^\| (\d+) \| ([^|]+) \| ([^|]+) \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)];
if (inv.length < 50) fails.push(`screens-composer.md: в инвентаризации ${inv.length} строк, ждали не меньше 50`);
for (const [, n, what, loc, mob, , place] of inv) {
  if (!/`[\w/.]+\.(tsx?|ts):\d+`/.test(loc)) fails.push(`инвентаризация №${n} «${what.trim()}»: нет file:line`);
  if (!/есть на мобиле|потеряна/.test(mob)) fails.push(`инвентаризация №${n} «${what.trim()}»: нет пометки «есть на мобиле / потеряна»`);
  if (place.trim().length < 20) fails.push(`инвентаризация №${n} «${what.trim()}»: место в Г не описано`);
  if (/потеряна/.test(mob) && !/(Не переносим|Заменено|Не нужен|заменён|Вне объёма|не переносим|её смысл)/i.test(place)) fails.push(`инвентаризация №${n} «${what.trim()}»: потеряна без объяснения`);
}
const invText = inv.map(m => m[2]).join(' · ');
for (const w of ['Модель', 'Тир', 'Усилие', 'Собеседник', 'Провайдер', 'Режим прав', 'Вложения', 'Голосовой ввод', 'Режим разговора', '«Где»', '«С чем»', '«Чем»', 'Чипы действий', 'Лимит', 'Стоп', '«⋯', 'Скиллы', 'Быстрые фразы', 'Цикл', 'Отдельное дерево', 'Обсудить с командой', 'Отправка'])
  if (!invText.includes(w)) fails.push(`инвентаризация: нет элемента «${w}»`);
const COMP_TITLE = { exec: 'Чем отвечает', mode: 'Режим прав', plus: 'Добавить и ход', team: 'Обсудить с командой', phrases: 'Быстрые фразы', limitinfo: 'Лимит подписки', where: 'Где работаем' };
let compStates = 0;
for (const e of kEntries) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of ['full', 'empty', 'loading', 'error', 'locked', 'limit']) {
  const tag = `композер ${e.id}/${t}/${w}/${s}`;
  await compSet(`${e.id}/${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  const info = await page.evaluate(() => {
    const ph = document.querySelector('.phone'), comp = ph.querySelector('.composer'), sheet = ph.querySelector('.sheet');
    const cr = comp?.getBoundingClientRect(), exec = comp?.querySelector('[data-exec]')?.getBoundingClientRect();
    const scope = sheet || ph;
    return {
      theme: document.documentElement.dataset.theme, w: Math.round(ph.getBoundingClientRect().width),
      composer: ph.querySelectorAll('.composer').length, rec: comp?.dataset.composer === 'rec',
      ctx: comp ? [...comp.querySelectorAll('.ctxrow .chip')].map(c => c.textContent.trim().startsWith('С чем') ? 'С чем' : c.textContent.trim().split(/\s/)[0]).join(' · ') : '',
      execIn: exec ? exec.left >= cr.left - 0.5 && exec.right <= cr.right + 0.5 : false,
      execAv: !!comp?.querySelector('[data-exec] .av'),
      // «Обсудить с командой» — своя кнопка в нижнем ряду (не в «+»), целиком в карточке, цель ≥ 40
      team: (() => { const b = comp?.querySelector('.cbar > [data-team]'); if (!b) return 'нет'; const r = b.getBoundingClientRect();
        if (r.width < 39.5 || r.left < cr.left - 0.5 || r.right > cr.right + 0.5) return 'не помещается'; return b.getAttribute('aria-pressed'); })(),
      teamInPlus: !!sheet?.querySelector('[data-act="ov"][data-v="team"], [data-act="ovfull"][data-v="team"]'),
      mpill: !!comp?.querySelector('[data-mpill] [aria-label^="Снять механику"]'),
      title: sheet?.querySelector('[data-sheet-title]')?.textContent || '', dlg: ph.querySelectorAll('.dialog').length,
      state: ph.querySelector('.screen').dataset.state,
      busy: !!scope.querySelector('[aria-busy]'), retry: !!scope.querySelector('[data-act="retry"]'),
      empty: !!scope.querySelector('.empty, [data-empty]'), lock: !!ph.querySelector('[data-lock]'), limit: !!ph.querySelector('[data-limit]'),
      sendOn: !!ph.querySelector('.composer [data-act="send"]:not(:disabled)'),
      dd: [...document.querySelectorAll('#spec dd')].filter(d => d.textContent.trim().length > 20).length,
      raw: /undefined|NaN|\$\{/.test(ph.textContent + ph.innerHTML.replace(/<path[^>]*>/g, '')),
    };
  });
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  if (Math.abs(info.w - w) > 1) fails.push(`${tag}: телефон шириной ${info.w}, а не ${w}`);
  if (info.composer !== 1) fails.push(`${tag}: композер не один (${info.composer})`);
  if (!info.rec && info.ctx !== 'Где · С чем · Чем') fails.push(`${tag}: строка контекста не «Где · С чем · Чем» (${info.ctx})`);
  // Главное требование шага: чип «Чем» — вход в модель, тир и собеседника — виден целиком без прокрутки
  if (!info.rec && !info.execIn) fails.push(`${tag}: чип «Чем» не помещается в карточку`);
  if (!info.rec && !info.execAv) fails.push(`${tag}: в чипе «Чем» нет аватара собеседника`);
  // Г4.1.1: механики команды видны сразу, без входа в «+»; выбранная — заливка кнопки и пилюля с крестиком
  const wantMech = !!e.mech;
  if (!info.rec && !['true', 'false'].includes(info.team)) fails.push(`${tag}: кнопки «Обсудить с командой» в нижнем ряду ${info.team}`);
  if (!info.rec && info.team !== String(wantMech)) fails.push(`${tag}: кнопка «Обсудить с командой» ${wantMech ? 'не показывает' : 'показывает'} выбранную механику`);
  if (!info.rec && info.mpill !== wantMech) fails.push(`${tag}: ${wantMech ? 'нет пилюли механики с крестиком' : 'пилюля механики без механики'}`);
  if (info.teamInPlus) fails.push(`${tag}: «Обсудить с командой» снова спрятан в «+»`);
  if (e.ov && info.title !== COMP_TITLE[e.ov]) fails.push(`${tag}: шторка «${info.title}», ждали «${COMP_TITLE[e.ov]}»`);
  if (e.dlg && !info.dlg) fails.push(`${tag}: диалог не открыт`);
  if (info.state !== s) fails.push(`${tag}: состояние не применилось`);
  if (s === 'loading' && !info.busy) fails.push(`${tag}: нет скелета загрузки`);
  if (s === 'error' && !info.retry) fails.push(`${tag}: у ошибки нет «Повторить»`);
  if (s === 'locked' && !info.lock) fails.push(`${tag}: «Недоступно» ничем не объяснено`);
  if (s === 'locked' && info.sendOn) fails.push(`${tag}: в «Недоступно» отправка активна`);
  if (s === 'limit' && !info.limit) fails.push(`${tag}: лимит не виден`);
  if (s === 'full' && (info.busy || info.retry || info.lock || info.limit)) fails.push(`${tag}: в «с данными» видна загрузка, ошибка, замок или лимит`);
  if (s === 'empty' && ['exec', 'persona', 'phrases'].includes(e.tab || e.ov) && !info.empty) fails.push(`${tag}: у пустого состояния нет заглушки`);
  if (info.dd !== 6) fails.push(`${tag}: неполная спецификация (${info.dd} из 6)`);
  if (info.raw) fails.push(`${tag}: в разметке undefined / NaN / незакрытый шаблон`);
  compStates++;
}

// Сценарий: 360, светлая — модель, тир, усилие, собеседник, режим, «+» и «Ход», лимит
const kfail2 = m => fails.push(`композер: ${m}`);
const kc = (sel, o) => page.locator(`.phone ${sel}`, o);
const ktitle = async () => (await kc('[data-sheet-title]').count()) ? kc('[data-sheet-title]').textContent() : '(шторки нет)';
const krows = () => kc('.sheet [data-act="setmodel"]').evaluateAll(xs => xs.map(x => x.dataset.v + ':' + x.dataset.tier + ':' + x.dataset.prov));
const kchip = () => kc('[data-model]').textContent();
await compSet('idle/light/360/full');
try {
  if (!(await kc('[aria-label="Отправить"]').isDisabled())) kfail2('«Отправить» активна без текста');
  await kc('[data-input="draft"]').fill('Собери шапку');
  if (await kc('[aria-label="Отправить"]').isDisabled()) kfail2('«Отправить» неактивна с текстом');
  await kc('[data-input="draft"]').fill('');
  // Чип «Чем» → шторка на «Модели»: группы, цены, «По умолчанию» первым
  await kc('[data-exec]').click();
  if ((await ktitle()) !== 'Чем отвечает') kfail2(`чип «Чем» открыл «${await ktitle()}»`);
  if ((await kc('[role="tab"][aria-selected="true"]').textContent()) !== 'Модель') kfail2('шторка «Чем» открылась не на «Модели»');
  const caps = await kc('.sheet .cap').evaluateAll(xs => xs.map(x => x.textContent));
  for (const g of ['GPT', 'Claude', 'Локальные', 'Усилие']) if (!caps.includes(g)) kfail2(`в «Модели» нет группы «${g}»`);
  const all = await krows();
  if (!all[0]?.startsWith(':')) kfail2('«По умолчанию» не первая строка');
  if ((await kc('.sheet [data-act="setmodel"] .ftag').count()) !== all.length) kfail2('не у каждой модели есть метка цены');
  // Тир: «Лёгкие» оставляет только лёгкие
  await kc('.sheet [data-act="tier"][data-v="light"]').click();
  const light = await krows();
  if (!light.length || light.some(r => r.split(':')[1] !== 'light')) kfail2(`фильтр «Лёгкие» оставил не только лёгкие: ${light.join(', ')}`);
  await kc('.sheet [data-act="tier"][data-v="all"]').click();
  // Поиск: «qwen» → одна локальная; «zzz» → пусто и сброс
  await kc('[data-input="q"]').fill('qwen');
  if ((await krows()).join() !== 'qwen:medium:local') kfail2(`поиск «qwen» нашёл не одну Qwen: ${(await krows()).join(', ')}`);
  await kc('[data-input="q"]').fill('zzz');
  if (!(await kc('.sheet .empty').count())) kfail2('поиск без результатов не показал заглушку');
  await kc('.sheet [data-act="qreset"]').click();
  if ((await krows()).length !== all.length) kfail2('«Сбросить поиск» не вернул весь список');
  // Усилие: «Максимум» в подписи и в сводке, «Сбросить» — «По умолчанию»
  await kc('.sheet [data-act="effort"][data-v="max"]').click();
  if (!(await kc('[data-effort-label]').textContent()).startsWith('Максимум')) kfail2('усилие не стало «Максимум»');
  if (!(await kc('[data-summary]').textContent()).includes('усилие максимум')) kfail2('сводка шторки не показала усилие');
  // Модель другого провайдера: шторка закрыта, имя в чипе, тост о переносе
  await kc('.sheet [data-act="setmodel"][data-v="sonnet"]').click();
  if (await kc('.sheet').count()) kfail2('выбор модели не закрыл шторку');
  if ((await kchip()) !== 'Sonnet 5.5') kfail2(`в чипе «Чем» не Sonnet 5.5, а «${await kchip()}»`);
  if (!(await kc('.toast').textContent()).includes('перенесён к Claude')) kfail2('нет тоста о переносе чата к Claude');
  // Локальная модель: раздела усилия нет, вместо него пояснение
  await kc('[data-exec]').click(); await kc('.sheet [data-act="setmodel"][data-v="qwen"]').click(); await kc('[data-exec]').click();
  if (!(await kc('[data-noeffort]').count()) || await kc('.sheet [data-act="effort"]').count()) kfail2('у локальной модели осталось усилие');
  // Собеседник: Глеб → аватар в чипе и в шапке; «Без собеседника»
  await kc('[role="tab"]', { hasText: 'Собеседник' }).click();
  for (const g of ['Команда проекта', 'Глобальные', 'Агенты AI']) if (!(await kc('.sheet .cap', { hasText: g }).count())) kfail2(`у собеседников нет группы «${g}»`);
  await kc('.sheet [data-act="setpersona"][data-v="gleb"]').click();
  if ((await kc('[data-cav]').textContent()) !== 'Г' || (await kc('[data-hav]').textContent()) !== 'Г') kfail2('Глеб не попал в чип «Чем» и шапку');
  await kc('[data-exec]').click(); await kc('[role="tab"]', { hasText: 'Собеседник' }).click();
  await kc('[data-input="pq"]').fill('ревью');
  const found = await kc('.sheet [data-act="setpersona"]').evaluateAll(xs => xs.map(x => x.dataset.v).join());
  if (found !== 'gleb,designer') kfail2(`поиск собеседника «ревью» нашёл «${found}»`);
  await kc('.sheet [aria-label="Очистить поиск"]').click();
  // Групповой чат: кнопка активна только с двумя отмеченными
  await kc('[data-act="gstart"]').click();
  await kc('.sheet [data-act="gpick"][data-v="maya"]').click();
  if (!(await kc('[data-act="gcreate"]').isDisabled())) kfail2('«Создать групповой чат» активна с одной персоной');
  await kc('.sheet [data-act="gpick"][data-v="egor"]').click();
  if ((await kc('[data-act="gcreate"]').isDisabled()) || !(await kc('[data-act="gcreate"]').textContent()).includes('(2)')) kfail2('«Создать групповой чат (2)» не стала активной');
  await kc('[data-act="gcancel"]').click();
  await kc('.sheet [data-act="setpersona"][data-v=""]').click();
  if ((await kc('[data-cav]').textContent()) !== '✦') kfail2('«Без собеседника» не попал в чип');
  // Режим прав: шесть режимов; «План»; крестик снимает разрешение; «Без ограничений» — только через диалог
  await kc('[data-mode]').click();
  if ((await kc('.sheet [data-act="setmode"]').count()) !== 6) kfail2('режимов не шесть');
  const nAllow = await kc('[data-allow] .attc').count();
  await kc('[aria-label="Снять разрешение для «Edit»"]').click();
  if ((await kc('[data-allow] .attc').count()) !== nAllow - 1) kfail2('крестик не снял разрешение');
  await kc('.sheet [data-act="setmode"][data-v="plan"]').click();
  if ((await kc('[data-mode-label]').textContent()) !== 'План') kfail2('режим не стал «План»');
  await kc('[data-mode]').click(); await kc('.sheet [data-act="setmode"][data-v="bypass"]').click();
  if (!(await kc('.dialog').count())) kfail2('«Без ограничений» без диалога');
  await page.keyboard.press('Escape');
  if ((await kc('[data-mode-label]').textContent()) !== 'План') kfail2('Esc в диалоге сменил режим');
  await kc('.sheet [data-act="setmode"][data-v="bypass"]').click(); await kc('[data-act="dlg-ok"]').click();
  if ((await kc('[data-mode-label]').textContent()) !== 'Без ограничений' || !(await kc('[data-mode].danger').count())) kfail2('«Включить» не включил «Без ограничений»');
  // «+» → «Ход»: цикл кладёт пилюлю и точку; механика; быстрая фраза уходит, черновик цел
  await kc('[aria-label^="Добавить и ход"]').click();
  if ((await ktitle()) !== 'Добавить и ход') kfail2('«+» не открыл «Добавить и ход»');
  await kc('[data-act="loop"]').click(); await kc('.sheet [aria-label="Закрыть"]').click();
  if (!(await kc('[data-pills] .chip', { hasText: 'Цикл' }).count()) || !(await kc('.dotb').count())) kfail2('цикл не дал пилюлю и точку на «+»');
  await kc('[data-pills] .chip', { hasText: 'Цикл' }).click();
  if ((await ktitle()) !== 'Добавить и ход' || (await kc('.sheet').getAttribute('data-detent')) !== 'full') kfail2('пилюля цикла не открыла «Ход» на всю высоту');
  if (await kc('.sheet .row', { hasText: 'Обсудить с командой' }).count()) kfail2('«Обсудить с командой» остался строкой в «+»');
  await kc('.sheet [aria-label="Закрыть"]').click();
  // Один тап по кнопке «Команда» в нижнем ряду — шторка механик
  await kc('.cbar [data-team]').click();
  if ((await ktitle()) !== 'Обсудить с командой') kfail2(`кнопка «Команда» открыла «${await ktitle()}»`);
  for (const g of ['Обсудить', 'Спланировать', 'Сделать', 'Проверить']) if (!(await kc('.sheet .cap', { hasText: g }).count())) kfail2(`в механиках нет группы «${g}»`);
  if ((await kc('.sheet [data-act="setmech"] .tm[aria-label^="цена"]').count()) !== (await kc('.sheet [data-act="setmech"]').count())) kfail2('не у каждой механики есть цена');
  // Дискуссия: шторка остаётся, внизу настройки; без участника отправка возвращает в шторку
  await kc('.sheet [data-act="setmech"][data-v="discuss"]').click();
  if ((await ktitle()) !== 'Обсудить с командой' || !(await kc('[data-team-set]').count())) kfail2('выбор дискуссии закрыл шторку или не показал настройки');
  await kc('[data-team-set] [data-act="ov-close"]').click();
  if ((await kc('.cbar [data-team]').getAttribute('aria-pressed')) !== 'true') kfail2('кнопка «Команда» не показала выбранную механику');
  await kc('[data-input="draft"]').fill('Где кнопка команды?');
  await kc('[aria-label="Отправить"]').click();
  if ((await ktitle()) !== 'Обсудить с командой' || !(await kc('[data-tpneed].warn').count())) kfail2('дискуссия без участника ушла без вопроса');
  // Потолок участников: два позваны — третий выключен, строка «Не больше 2»
  await kc('[data-act="tp"][data-v="gleb"]').click(); await kc('[data-act="tp"][data-v="egor"]').click();
  if (!(await kc('[data-act="tp"][data-v="kira"]').isDisabled()) || !(await kc('[data-tplimit]').count())) kfail2('у дискуссии нет потолка в два участника');
  if (!(await kc('[data-cost]').textContent()).includes('≈3')) kfail2('цена дискуссии не пересчиталась на двух участников');
  await kc('[data-team-set] [data-act="ov-close"]').click();
  await kc('[aria-label="Отправить"]').click();
  if (!(await kc('.msg-u', { hasText: 'Дискуссия: Где кнопка' }).count()) || await kc('[data-mpill]').count() || (await kc('.cbar [data-team]').getAttribute('aria-pressed')) !== 'false') kfail2('ход механики не ушёл или механика не снялась после отправки');
  await kc('[aria-label="Остановить ход"]').click();
  // Ревью-консилиум: пилюля, отправка пустым, крестик на пилюле снимает механику
  await kc('.cbar [data-team]').click(); await kc('.sheet [data-act="setmech"][data-v="review"]').click(); await kc('[data-team-set] [data-act="ov-close"]').click();
  if (!(await kc('[data-pills] .chip', { hasText: 'Консилиум' }).count()) || await kc('[aria-label="Отправить"]').isDisabled()) kfail2('ревью-консилиум не дал пилюлю или отправку пустым');
  await kc('[aria-label="Снять механику «Ревью-консилиум»"]').click();
  if (await kc('[data-mpill]').count()) kfail2('крестик пилюли не снял механику');
  await kc('.cbar [data-team]').click(); await kc('.sheet [data-act="setmech"][data-v="review"]').click(); await kc('[data-team-set] [data-act="ov-close"]').click();
  await kc('[data-input="draft"]').fill('черновик');
  await kc('[aria-label^="Добавить и ход"]').click(); await kc('.row', { hasText: 'Быстрые фразы' }).click();
  await kc('.sheet [data-act="phrase"]').first().click();
  if (!(await kc('.msg-u', { hasText: 'Проверь свой дифф' }).count()) || (await kc('[data-input="draft"]').inputValue()) !== 'черновик') kfail2('быстрая фраза не ушла или тронула черновик');
  // Во время хода с текстом — «Отправить следом», без текста — «Стоп»
  if (!(await kc('[aria-label="Отправить следом"]').count())) kfail2('во время хода с текстом нет «Отправить следом»');
  await kc('[data-input="draft"]').fill('');
  await kc('[aria-label="Остановить ход"]').click();
  if (!(await kc('.svc', { hasText: 'Ход остановлен' }).count())) kfail2('«Стоп» не остановил ход');
  // «/» → скиллы над карточкой → выбор
  await kc('[data-input="draft"]').fill('/co');
  await kc('[data-slash] [data-act="skill"]').first().click();
  if ((await kc('[data-input="draft"]').inputValue()) !== '/code-review ') kfail2('скилл не подставился в поле');
  // Объект: третья вкладка «Медиа», запуск с ценой
  await compSet('object/light/360/full');
  if (!(await kc('[data-act="send"]').textContent()).includes('3 ₽')) kfail2('у действия нет цены на кнопке запуска');
  await kc('[data-exec]').click();
  if ((await kc('[role="tab"]').count()) !== 3) kfail2('с объектом у «Чем» нет вкладки «Медиа»');
  // Лимит: плашка → «Сменить» → локальные; строка лимита → шторка
  await compSet('idle/light/360/limit');
  await kc('[data-act="tolocal"]').first().click();
  if ((await krows()).join() !== 'qwen:medium:local') kfail2('«Сменить» при лимите не привёл к локальной модели');
  await compSet('warn/light/360/full'); await kc('.limrow').click();
  if ((await ktitle()) !== 'Лимит подписки') kfail2('строка лимита не открыла шторку');
  // Недоступно: строки модели выключены, есть объяснение
  await compSet('exec/light/360/locked');
  if ((await kc('.sheet [data-act="setmodel"]:not([disabled])').count()) || !(await kc('[data-lock]', { hasText: 'владелец' }).count())) kfail2('у участника модели можно выбрать');
  // Переключатели витрины
  await page.click('[data-entry="persona"]');
  if ((await kc('[role="tab"][aria-selected="true"]').textContent()) !== 'Собеседник') kfail2('пункт витрины не открыл «Собеседника»');
  await page.click('#c-theme [data-v="dark"]');
  if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') kfail2('тема не переключилась');
} catch (e) { const ls = e.message.split('\n'); kfail2(`сценарий оборвался: ${ls[0]} ${(ls.find(l => l.includes('locator(')) || '').trim()}`); }

// Кадры «Композера Г»: состояния и шторки, 390, обе темы — сеткой 7 × 2
if (shots) for (const t of ['light', 'dark']) {
  await page.goto('about:blank'); await page.goto(compUrl); await page.waitForSelector('.phone');
  const parts = [];
  for (const h of ['idle/full', 'attach/full', 'running/full', 'pills/full', 'idle/limit', 'object/full', 'teamon/full', 'exec/full', 'persona/full', 'media/full', 'mode/full', 'more/full', 'team/full', 'teamset/full']) {
    const [id, s] = h.split('/');
    await compSet(`${id}/${t}/390/${s}`); await page.waitForTimeout(150);
    parts.push(await page.locator('.phone').screenshot({ animations: 'disabled' }));
  }
  await page.setViewportSize({ width: 7 * 402, height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; width:${7 * 402}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `composer-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}

// 10. «Вход Г» (onboarding.html): каждый экран и слой × 2 темы × 360/390 × свои состояния, затем первый запуск пальцем
const onbUrl = pathToFileURL(join(here, 'onboarding.html')).href;
await page.goto('about:blank'); await page.goto(`${onbUrl}#login/light/360/full`); await page.waitForSelector('.phone');
const onbSet = h => page.evaluate(x => window.onbSet(x), h);
const oEntries = await page.evaluate(() => window.onbEntries());
const onbMd = readFileSync(join(here, 'screens-onboarding.md'), 'utf8');
// Перечень волны — пункт 32 раздела 5 proposal.md: вход, знакомство, онбординг проекта, переходы
for (const id of ['login', 'start', 'intro', 'introdone', 'intromenu', 'newproj', 'folder', 'model', 'pstart', 'lead', 'pintro', 'pdone', 'chat', 'chats'])
  if (!oEntries.some(e => e.id === id)) fails.push(`вход: нет экрана «${id}» из перечня волны`);
if (oEntries.find(e => e.id === 'login')?.states.join(',') !== 'full,empty,loading,error,rate,offline') fails.push('вход: у формы входа нет трёх ошибок (неверная пара, лимит, сеть)');
for (const e of oEntries) {
  if (!new RegExp(`^\\| \\*\\*[^|]+\\*\\* \\(\`${e.id}\`\\)[^\\n]*(\\|[^|\\n]{20,}){5}\\|$`, 'm').test(onbMd)) fails.push(`screens-onboarding.md: нет строки для «${e.id}» в таблице экранов`);
  if (!onbMd.includes(`| \`${e.id}\` |`)) fails.push(`screens-onboarding.md: нет переходов для «${e.id}»`);
}
// Где каждое состояние обязано быть видно: в теле экрана, а у слоя — в шторке
const ONB_STATE = {
  full: '[data-state="full"]', empty: '[data-state="empty"] :is(.empty, [data-empty])', loading: '[data-state="loading"] [aria-busy="true"]',
  error: '[data-state="error"] :is(.eic.err, .ferr)', rate: '[data-state="rate"] .ferr', offline: '[data-state="offline"] .ferr',
};
let onbStates = 0;
for (const e of oEntries) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of e.states) {
  const tag = `вход ${e.id}/${t}/${w}/${s}`;
  await onbSet(`${e.id}/${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  const info = await page.evaluate(([sel, layer, st]) => {
    const ph = document.querySelector('.phone');
    const where = layer ? ph.querySelector('.sheet') : ph;
    const cur = ph.querySelectorAll('.steps [aria-current="step"]').length, all = ph.querySelectorAll('.steps li').length, done = ph.querySelectorAll('.steps li.done').length;
    return {
      theme: document.documentElement.dataset.theme, w: Math.round(ph.getBoundingClientRect().width),
      state: !!where?.querySelector(sel), tabbar: ph.querySelectorAll('.tabbar').length, composer: ph.querySelectorAll('.composer').length,
      layer: ph.querySelectorAll('.sheet').length, steps: all, stepOk: all > 0 && (cur === 1 || done === all),
      retry: !!where?.querySelector(`[data-state="${st}"] [data-act="retry"]`), login: ph.querySelector('[data-act="login"]')?.disabled,
      errInFull: ph.querySelectorAll('[data-state="full"] .eic.err, [data-state="full"] [aria-busy], [data-state="full"] .ferr').length,
      dd: [...document.querySelectorAll('#spec dd')].filter(d => d.textContent.trim().length > 20).length,
      raw: /undefined|NaN|\$\{/.test(ph.textContent + ph.innerHTML.replace(/<path[^>]*>/g, '')),
    };
  }, [ONB_STATE[s], e.layer, s]);
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  if (Math.abs(info.w - w) > 1) fails.push(`${tag}: телефон шириной ${info.w}, а не ${w}`);
  if (!info.state) fails.push(`${tag}: не видно состояния (${ONB_STATE[s]})${e.layer ? ' в шторке' : ''}`);
  if (s === 'full' && info.errInFull) fails.push(`${tag}: в обычном состоянии видна ошибка или загрузка`);
  if ((s === 'error' || s === 'offline') && !info.retry) fails.push(`${tag}: у ошибки нет «Повторить»`);
  if (s === 'rate' && !info.login) fails.push(`${tag}: при лимите попыток «Войти» активна`);
  if (e.layer && !info.layer) fails.push(`${tag}: шторка не открыта`);
  // Таббар — только у корня «Чатов», откуда начинается работа; до входа и в знакомстве его нет
  if (!e.layer && info.tabbar !== (e.tab ? 1 : 0)) fails.push(`${tag}: ${e.tab ? 'у «Чатов» нет таббара' : 'таббар на экране первого запуска'}`);
  if (!e.layer && info.composer !== (e.comp ? 1 : 0)) fails.push(`${tag}: ${e.comp ? 'нет композера' : 'композер там, где разговора нет'}`);
  if (e.steps && !info.stepOk) fails.push(`${tag}: полоса шагов без текущего шага`);
  if (info.dd !== 6) fails.push(`${tag}: неполная анатомия (${info.dd} из 6)`);
  if (info.raw) fails.push(`${tag}: в разметке undefined / NaN / незакрытый шаблон`);
  onbStates++;
}

// Первый запуск пальцем: 360, светлая — вход → знакомство → «Позже» → возврат → итог → проект → руководитель → чат
const ofail = m => fails.push(`вход: ${m}`);
const or = (sel, o) => page.locator(`.phone ${sel}`, o);
const oat = async (id, why) => {
  await page.waitForFunction(x => document.querySelector('.phone .screen')?.dataset.screen === x, id, { timeout: 2000 }).catch(() => {});
  const c = await page.locator('.phone .screen').getAttribute('data-screen'); if (c !== id) ofail(`${why}: ждали экран «${id}», стало «${c}»`);
};
const ostep = () => or('.steps [aria-current="step"]').count().then(n => n ? or('.steps [aria-current="step"]').textContent() : '(нет)');
const otitle = async () => (await or('[data-sheet-title]').count()) ? or('[data-sheet-title]').textContent() : '(шторки нет)';
await onbSet('login/light/360/empty');
try {
  // Вход: пустая форма заперта, ввод открывает «Войти», «Вхожу…» ведёт в «Чаты» первого запуска
  if (!(await or('[data-act="login"]').isDisabled())) ofail('«Войти» активна при пустых полях');
  await or('[data-input="user"]').fill('andrey'); await or('[data-input="pass"]').fill('parol');
  if (await or('[data-act="login"]').isDisabled()) ofail('«Войти» не ожила после ввода имени и пароля');
  await or('[aria-label="Показать пароль"]').click();
  if ((await or('[data-input="pass"]').getAttribute('type')) !== 'text') ofail('«Показать пароль» не показал пароль');
  await or('[data-act="login"]').click();
  if (!(await or('[aria-busy="true"]').count())) ofail('после «Войти» не видно «Вхожу…»');
  await oat('start', '«Войти» в первый запуск');
  if (!(await or('.tabbar').count())) ofail('у «Чатов» первого запуска нет таббара');
  // Знакомство: шаг 1 → ответ → шаг 2 → «Позже» → карточка «Продолжить» → тот же шаг
  await or('[data-act="intro-open"]').click(); await oat('intro', '«Познакомиться»');
  if ((await ostep()) !== 'О вас') ofail(`знакомство началось не с «О вас», а с «${await ostep()}»`);
  if (await or('.tabbar').count()) ofail('в знакомстве виден таббар');
  if (!(await or('[data-act="send"]').isDisabled())) ofail('«Отправить» активна с пустым полем');
  await or('[data-input="draft"]').fill('Андрей, делаю AI Home'); await or('[data-act="send"]').click();
  if ((await ostep()) !== 'Имя и характер') ofail('ответ не перевёл знакомство на шаг «Имя и характер»');
  if (!(await or('.msg-u', { hasText: 'Андрей, делаю AI Home' }).count())) ofail('ответ не встал в ленту');
  await or('[data-act="intro-later"]').first().click(); await oat('start', '«Позже» в знакомстве');
  if (!(await or('[data-act="intro-open"]', { hasText: 'Продолжить знакомство' }).count())) ofail('после «Позже» карточка не предлагает «Продолжить знакомство»');
  if (!(await or('.toast').count())) ofail('«Позже» не сказал, что разговор сохранён');
  await or('[data-act="intro-open"]').click();
  if ((await ostep()) !== 'Имя и характер') ofail('«Продолжить знакомство» не вернуло на тот же шаг');
  // «⋯» → «Применить итоги» → диалог → «Ассистент готов»; Esc снимает диалог, затем шторку
  await or('[aria-label="Ещё действия знакомства"]').click();
  if ((await otitle()) !== 'Знакомство') ofail('«⋯» не открыл шторку знакомства');
  await or('[data-act="dlg"][data-v="apply"]').click();
  if (!(await or('.dialog').count())) ofail('«Применить итоги» без подтверждения');
  await page.keyboard.press('Escape');
  if (await or('.dialog').count()) ofail('Esc не снял диалог');
  await or('[data-act="dlg"][data-v="apply"]').click(); await or('[data-act="dlg-ok"]').click();
  await oat('introdone', '«Применить итоги»');
  if ((await or('.steps li.done').count()) !== 3) ofail('в итоге знакомства полоса шагов не закрыта');
  // Новый проект: пустое название запирает «Создать», путь новой папки идёт за названием, модель и папка — из шторок
  await or('[data-act="go"][data-v="newproj"]').click(); await oat('newproj', '«Создать первый проект»');
  await or('[data-input="pName"]').fill('');
  if (!(await or('[data-act="create"]').isDisabled())) ofail('«Создать проект» активна без названия');
  await or('[data-input="pName"]').fill('Блог про сад');
  if (!(await or('[data-path]').textContent()).endsWith('/blog-pro-sad')) ofail(`путь новой папки не идёт за названием: ${await or('[data-path]').textContent()}`);
  await or('[aria-label^="Модель по умолчанию"]').click();
  if ((await otitle()) !== 'Модель по умолчанию') ofail('поле модели не открыло шторку');
  await or('[data-act="pick-model"][data-v="sonnet"]').click();
  if ((await or('[data-model]').textContent()) !== 'Sonnet 5.5' || (await or('.sheet').count())) ofail('выбор модели не встал в поле или шторка не закрылась');
  await or('[data-act="fmode"][data-v="existing"]').click();
  if (!(await or('[data-act="create"]').isDisabled())) ofail('«Создать проект» активна без выбранной папки');
  await or('[aria-label="Выбрать папку"]').click();
  if ((await otitle()) !== 'Папка проекта') ofail('поле папки не открыло шторку');
  if (!(await or('[data-act="pick-folder"][data-v$="AI Home"]').isDisabled())) ofail('занятую проектом папку можно выбрать');
  await or('.grip').click();
  if ((await or('.sheet').getAttribute('data-detent')) !== 'half') ofail('ручка не опустила шторку папки до половины');
  await or('[data-act="pick-folder"][data-v$="moj-sajt"]').click();
  if ((await or('[data-path]').textContent()) !== '/home/an/Projects/moj-sajt') ofail('выбранная папка не встала в поле');
  await or('[data-act="create"]').click(); await oat('pstart', '«Создать проект»');
  if ((await or('[data-title]').textContent()) !== 'Блог про сад') ofail('проект открылся не с тем названием');
  // Шторка «Руководитель проекта»: путь «под ключ» и путь интервью
  await or('[data-act="ov"][data-v="lead"]').click();
  if ((await otitle()) !== 'Руководитель проекта') ofail('карточка не открыла шторку «Руководитель проекта»');
  if ((await or('[data-act="quick"][aria-pressed="true"]').count())) ofail('тип проекта выбран заранее');
  await page.keyboard.press('Escape');
  if (await or('.sheet').count()) ofail('Esc не закрыл шторку руководителя');
  await or('[data-act="ov"][data-v="lead"]').click(); await or('[data-act="pintro-open"]').click(); await oat('pintro', '«Познакомиться с проектом»');
  if ((await ostep()) !== 'Тип') ofail('знакомство с проектом началось не с «Тип»');
  for (const a of ['Код: сайт', 'Блог и страницы']) { await or('[data-input="draft"]').fill(a); await or('[data-act="send"]').click(); }
  if ((await ostep()) !== 'Каркас' || !(await or('[data-card="preset"]').count())) ofail('после двух ответов нет шага «Каркас» с карточкой');
  await or('[data-act="intro-later"]').first().click(); await oat('pstart', '«Позже» в знакомстве с проектом');
  if (!(await or('[data-act="pintro-open"]', { hasText: 'Продолжить знакомство' }).count())) ofail('карточка проекта не предлагает «Продолжить знакомство»');
  await or('[data-act="pintro-open"]').click();
  if ((await ostep()) !== 'Каркас') ofail('возврат в знакомство с проектом не на «Каркас»');
  await or('[data-act="preset-yes"]').click();
  if ((await ostep()) !== 'Команда' || !(await or('[data-card="persona"]').count())) ofail('«Создать» каркас не довёл до «Команды» с карточкой персоны');
  await or('[data-act="lead-make"]').click(); await oat('pdone', '«Сделать персоной по умолчанию»');
  await or('[data-act="chat-proj"]').click(); await oat('chat', '«Открыть первый чат»');
  if (!(await or('.hdr', { hasText: 'Лев' }).count())) ofail('первый чат проекта не с руководителем');
  if (await or('.tabbar').count()) ofail('в чате виден таббар');
  await or('[data-act="tip"]').first().click();
  if (!(await or('[data-input="draft"]').inputValue())) ofail('подсказка не легла в поле');
  await or('[data-act="send"]').click();
  if (!(await or('.msg-u').count())) ofail('реплика из подсказки не встала в ленту');
  await or('[aria-label="Назад"]').click(); await oat('pdone', '«назад» из чата');
  await or('[data-act="to-project"]').click(); await oat('pstart', '«К проекту»');
  if (!(await or('.opt', { hasText: 'Лев ведёт проект' }).count())) ofail('обзор проекта не показывает руководителя');
  // «Под ключ по типу»: новый проект без руководителя → чип → руководитель есть, интервью не нужно
  await onbSet('lead/light/360/full');
  await or('[data-act="quick"][data-v="docs"]').click();
  if (await or('.sheet').count()) ofail('чип типа не закрыл шторку');
  if (!(await or('.opt', { hasText: 'Каркас «Документы»' }).count())) ofail('«Под ключ» не дал руководителя с каркасом «Документы»');
  // Проект уже есть: вход ведёт сразу к списку, строка — в чат с перепиской, «назад» — к списку
  await onbSet('login/light/360/full');
  await page.click('#c-flow [data-v="back"]');
  await or('[data-act="login"]').click(); await oat('chats', '«Войти» при готовом проекте');
  if (await or('[data-card="intro"]').count()) ofail('при готовом проекте висит приглашение к знакомству');
  await or('[data-act="chat-list"]').first().click(); await oat('chat', 'строка «Чатов»');
  if (!(await or('.msg-a').count())) ofail('чат из списка без переписки');
  await or('[aria-label="Назад"]').click(); await oat('chats', '«назад» из чата списка');
  // Ошибки входа: «Ввести пароль заново» чистит пароль, «Повторить» снимает «нет сети»
  await onbSet('login/light/360/error');
  await or('[data-act="retry"]').click();
  if ((await or('[data-input="pass"]').inputValue()) || (await or('.ferr').count())) ofail('«Ввести пароль заново» не очистил пароль или ошибку');
  await onbSet('login/light/360/offline');
  await or('[data-act="retry"]').click();
  if (await or('.banner').count()) ofail('«Повторить» не снял «Нет соединения»');
  // Витрина: переключатели ширины и состояния
  await page.click('#c-width [data-v="390"]');
  if (Math.abs(await page.locator('.phone').evaluate(e => e.getBoundingClientRect().width) - 390) > 1) ofail('ширина 390 не применилась');
  await page.click('#c-state [data-v="rate"]');
  if (!(await or('[data-state="rate"]').count())) ofail('переключатель состояния не показал лимит попыток');
} catch (e) { ofail(`сценарий оборвался: ${e.message.split('\n')[0]}`); }

// Кадры «Входа Г»: весь первый запуск, 390, обе темы — сеткой 7 × 2
if (shots) for (const t of ['light', 'dark']) {
  await page.goto('about:blank'); await page.goto(onbUrl); await page.waitForSelector('.phone');
  const parts = [];
  for (const h of ['login/full', 'login/error', 'login/rate', 'login/offline', 'start/full', 'intro/full', 'introdone/full', 'newproj/full', 'folder/full', 'pstart/full', 'lead/full', 'pintro/full', 'pdone/full', 'chat/full']) {
    const [id, s] = h.split('/');
    await onbSet(`${id}/${t}/390/${s}`); await page.waitForTimeout(150);
    parts.push(await page.locator('.phone').screenshot());
  }
  await page.setViewportSize({ width: 7 * 402, height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; width:${7 * 402}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `onboarding-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}

// 11. «Новый чат Г» (newchat.html): каждый экран и слой × 2 темы × 360/390 × свои состояния, затем начало чата пальцем
const ncUrl = pathToFileURL(join(here, 'newchat.html')).href;
await page.goto('about:blank'); await page.goto(`${ncUrl}#n-new/light/360/full`); await page.waitForSelector('.phone');
const ncSet = h => page.evaluate(x => window.ncSet(x), h);
const nEntries = await page.evaluate(() => window.ncEntries());
const ncAll = readFileSync(join(here, 'screens-chat.md'), 'utf8');
const ncMd = ncAll.slice(ncAll.indexOf('## Новый чат и выбор собеседника'));
if (ncMd.length === ncAll.length) fails.push('screens-chat.md: нет раздела «Новый чат и выбор собеседника»');
// Перечень шага Г5.1: где начинают, пустой новый чат, выбранная персона, шторка, групповой чат, начатый чат
for (const id of ['n-hub', 'n-proj', 'n-new', 'n-picked', 'n-sheet', 'n-multi', 'n-chat', 'n-group'])
  if (!nEntries.some(e => e.id === id)) fails.push(`новый чат: нет пункта «${id}» из перечня шага`);
const NC_NEED = { 'n-new': 'full,empty,loading,error,nobody,locked', 'n-sheet': 'full,empty,loading,error,search,nofind,locked', 'n-multi': 'full,one' };
for (const [id, need] of Object.entries(NC_NEED)) if (nEntries.find(e => e.id === id)?.states.join(',') !== need) fails.push(`новый чат: у «${id}» не все состояния (${need})`);
for (const e of nEntries) {
  if (!new RegExp(`^\\| \\*\\*[^|]+\\*\\* \\(\`${e.id}\`\\)[^\\n]*(\\|[^|\\n]{20,}){5}\\|$`, 'm').test(ncMd)) fails.push(`screens-chat.md: нет строки для «${e.id}» в таблице нового чата`);
  if (!ncMd.includes(`| \`${e.id}\` |`)) fails.push(`screens-chat.md: нет переходов для «${e.id}»`);
}
// Где состояние обязано быть видно: у экрана — в телефоне, у слоя — в шторке
const NC_STATE = {
  full: '[data-state="full"]', empty: '[data-state="empty"] [data-empty]', loading: '[data-state="loading"] [aria-busy="true"]', error: '[data-state="error"] [data-act="retry"]',
  nobody: '[data-state="nobody"] [data-face=""][aria-checked="true"]', locked: '[data-state="locked"] [data-lock]', agent: '[data-state="agent"] [data-hero="agent"]',
  search: '[data-state="search"] [data-input="pq"]', nofind: '[data-state="nofind"] [data-empty]', one: '[data-state="one"] ~ .sheetfoot [data-act="gcreate"]:disabled',
};
let ncStates = 0;
for (const e of nEntries) for (const t of ['light', 'dark']) for (const w of [360, 390]) for (const s of e.states) {
  const tag = `новый чат ${e.id}/${t}/${w}/${s}`;
  await ncSet(`${e.id}/${t}/${w}/${s}`);
  for (const m of await measure()) fails.push(`${tag}: ${m}`);
  const info = await page.evaluate(([sel, layer, st]) => {
    const ph = document.querySelector('.phone'), where = layer ? ph.querySelector('.sheet') : ph;
    const rows = [...ph.querySelectorAll('.sheet [data-act="pick"]')];
    return {
      theme: document.documentElement.dataset.theme, w: Math.round(ph.getBoundingClientRect().width), state: !!where?.querySelector(sel),
      tabbar: ph.querySelectorAll('.tabbar').length, composer: ph.querySelectorAll('.composer').length, row: ph.querySelectorAll('[data-row]').length, layer: ph.querySelectorAll('.sheet').length,
      faces: [...ph.querySelectorAll('[data-face]')].map(f => ({ on: f.getAttribute('aria-checked') === 'true', off: f.disabled, w: f.getBoundingClientRect().width })),
      hav: ph.querySelector('[data-hav]')?.dataset.hav, cav: ph.querySelector('[data-cav]')?.dataset.cav,
      rowsOn: rows.filter(r => !r.disabled).length, rowsSel: rows.filter(r => r.getAttribute('aria-checked') === 'true').length, foot: ph.querySelectorAll('[data-act="gstart"]').length,
      errInFull: st === 'full' ? where.querySelectorAll('.eic.err, [aria-busy="true"], .banner.err').length : 0,
      dd: [...document.querySelectorAll('#spec dd')].filter(d => d.textContent.trim().length > 20).length,
      raw: /undefined|NaN|\$\{/.test(ph.textContent + ph.innerHTML.replace(/<path[^>]*>/g, '')),
    };
  }, [NC_STATE[s], e.layer, s]);
  if (info.theme !== t) fails.push(`${tag}: тема не применилась`);
  if (Math.abs(info.w - w) > 1) fails.push(`${tag}: телефон шириной ${info.w}, а не ${w}`);
  if (!info.state) fails.push(`${tag}: не видно состояния (${NC_STATE[s]})${e.layer ? ' в шторке' : ''}`);
  if (info.errInFull) fails.push(`${tag}: в обычном состоянии видна ошибка или загрузка`);
  if (e.layer && !info.layer) fails.push(`${tag}: шторка не открыта`);
  if (!e.layer && info.tabbar !== (e.tab ? 1 : 0)) fails.push(`${tag}: ${e.tab ? 'у списка нет таббара' : 'таббар внутри чата'}`);
  if (!e.layer && info.composer !== (e.comp ? 1 : 0)) fails.push(`${tag}: ${e.comp ? 'нет композера' : 'композер на списке'}`);
  // Ряд «С кем поговорим?» — у пустого чата всегда (кроме «персон нет»), у начатого — никогда
  if (!e.layer && info.row !== (e.row && !['empty', 'loading', 'error'].includes(s) ? 1 : 0)) fails.push(`${tag}: ${e.row ? 'нет ряда «С кем поговорим?»' : 'ряд выбора висит над начатым чатом'}`);
  if (info.row) {
    if (info.faces.filter(f => f.on).length !== 1) fails.push(`${tag}: в ряду отмечено ${info.faces.filter(f => f.on).length} собеседников, а не один`);
    if (info.faces.some(f => f.w < 39.5)) fails.push(`${tag}: лицо в ряду уже 40 px`);
    if (s === 'locked' ? info.faces.some(f => !f.off) : info.faces.some(f => f.off)) fails.push(`${tag}: ${s === 'locked' ? 'в чужом чате лицо можно нажать' : 'лицо выключено без замка'}`);
  }
  // Выбор виден в шапке и в чипе «Чем» одинаково
  if (e.comp && info.hav !== info.cav) fails.push(`${tag}: в шапке «${info.hav}», а в чипе «Чем» «${info.cav}»`);
  if (e.id === 'n-sheet' && ['full', 'search'].includes(s) && (info.rowsSel > 1 || !info.foot)) fails.push(`${tag}: шторка без «Групповой чат…» или с двумя выбранными`);
  if (e.id === 'n-sheet' && s === 'locked' && (info.rowsOn || info.foot)) fails.push(`${tag}: в чужом чате строки шторки или групповой чат доступны`);
  if (info.dd !== 6) fails.push(`${tag}: неполная анатомия (${info.dd} из 6)`);
  if (info.raw) fails.push(`${tag}: в разметке undefined / NaN / незакрытый шаблон`);
  ncStates++;
}

// Начало чата пальцем: 360, светлая
const nfail = m => fails.push(`новый чат: ${m}`);
const nr = (sel, o) => page.locator(`.phone ${sel}`, o);
const nat = async (id, why) => {
  await page.waitForFunction(x => document.querySelector('.phone .screen')?.dataset.screen === x, id, { timeout: 2000 }).catch(() => {});
  const c = await page.locator('.phone .screen').getAttribute('data-screen'); if (c !== id) nfail(`${why}: ждали экран «${id}», стало «${c}»`);
};
const nsel = () => nr('[data-face][aria-checked="true"]').getAttribute('data-face');
const nsub = () => nr('[data-hsub]').textContent();
try {
  // Вне проекта: «+ Новый чат» открывает чат сразу, по умолчанию — личный ассистент; «просто спросить» без выбора
  await ncSet('n-hub/light/360/full');
  await nr('[data-act="newchat"]').click(); await nat('n-new', '«+ Новый чат» в хабе');
  if (await nr('.sheet').count()) nfail('«Новый чат» открыл шторку вместо чата');
  if ((await nsel()) !== 'alisa' || !(await nsub()).includes('Алиса')) nfail(`вне проекта по умолчанию не Алиса: «${await nsub()}»`);
  if (await nr('[data-face="scout"]').count()) nfail('вне проекта в ряду агент AI');
  if ((await nr('[data-input="draft"]').getAttribute('placeholder')) !== 'Напишите Алисе…') nfail('подсказка поля не про Алису');
  await nr('[data-input="draft"]').fill('Что у меня на сегодня?'); await nr('[data-act="send"]').click(); await nat('n-chat', '«Отправить» в новом чате');
  if (await nr('[data-row]').count()) nfail('после первого сообщения ряд выбора остался');
  if ((await nr('[data-hav]').getAttribute('data-hav')) !== 'А') nfail('начатый чат не с Алисой');
  await nr('[aria-label="Назад"]').click(); await nat('n-hub', '«назад» из чата');
  // В проекте: по умолчанию руководитель; тап по лицу — смена везде сразу
  await ncSet('n-proj/light/360/full');
  await nr('[data-act="newchat"]').click(); await nat('n-new', '«+ Новый чат» в проекте');
  if ((await nsel()) !== 'sofya') nfail('в проекте по умолчанию не руководитель Софья');
  await nr('[data-face="maya"]').click();
  if ((await nsel()) !== 'maya') nfail('тап по Майе не отметил её');
  if (!(await nsub()).includes('Майя') || (await nr('[data-cav]').getAttribute('data-cav')) !== 'М' || (await nr('[data-hero-name]').textContent()) !== 'Майя') nfail('выбор Майи не дошёл до шапки, чипа «Чем» или заставки');
  if ((await nr('[data-input="draft"]').getAttribute('placeholder')) !== 'Напишите Майе…') nfail('подсказка поля не про Майю');
  // «Все» → шторка: выбранная отмечена, поиск, выбор из шторки встаёт в ряд
  await nr('[data-act="ov"][data-v="n-sheet"]').click();
  if ((await nr('[data-sheet-title]').textContent()) !== 'С кем поговорим?') nfail('«Все» не открыл шторку «С кем поговорим?»');
  if ((await nr('.sheet [aria-checked="true"]').getAttribute('data-v')) !== 'maya') nfail('в шторке не отмечена Майя');
  for (const g of ['Команда проекта', 'Глобальные', 'Агенты AI']) if (!(await nr('.sheet .cap', { hasText: g }).count())) nfail(`в шторке нет группы «${g}»`);
  await nr('[data-input="pq"]').fill('гл');
  if ((await nr('.sheet [data-act="pick"]').count()) !== 1 || !(await nr('.sheet [data-v="gleb"]').count())) nfail('поиск «гл» не оставил одного Глеба');
  await nr('[data-input="pq"]').fill('вася');
  if (!(await nr('.sheet [data-empty]').count())) nfail('пустой поиск без «Никого не нашлось»');
  await nr('[data-act="pqreset"]').last().click();
  await nr('.sheet [data-v="artem"]').click();
  if (await nr('.sheet').count()) nfail('выбор в шторке не закрыл её');
  if ((await nsel()) !== 'artem') nfail('выбранный в шторке Артём не встал в ряд отмеченным');
  // «Без собеседника» — из шторки; в ряду появляется «Без»
  await nr('[data-act="ov"][data-v="n-sheet"]').click(); await nr('.sheet [data-act="pick"][data-v=""]').click();
  if ((await nsel()) !== '' || (await nr('[data-hero="nobody"]').count()) !== 1) nfail('«Без собеседника» не отметился в ряду или заставка не «Чем помочь?»');
  if ((await nr('[data-input="draft"]').getAttribute('placeholder')) !== 'Напишите сообщение…') nfail('без собеседника подсказка поля не общая');
  // Esc и затемнение закрывают шторку
  await nr('[data-act="ov"][data-v="n-sheet"]').click(); await page.keyboard.press('Escape');
  if (await nr('.sheet').count()) nfail('Esc не закрыл шторку');
  // Групповой чат: мультивыбор, «Создать» с двух, первая ведёт, чат на месте пустого
  await nr('[data-face="maya"]').click();
  await nr('[data-act="ov"][data-v="n-sheet"]').click(); await nr('[data-act="gstart"]').click();
  if ((await nr('[data-sheet-title]').textContent()) !== 'Групповой чат') nfail('«Групповой чат…» не открыл мультивыбор');
  if (!(await nr('[data-act="gcreate"]').isDisabled())) nfail('«Создать групповой чат» активна с одной отметкой');
  if (await nr('.sheet [data-v="scout"]').count()) nfail('в групповом выборе агент AI');
  await nr('.sheet [data-act="gpick"][data-v="egor"]').click(); await nr('.sheet [data-act="gpick"][data-v="gleb"]').click();
  if ((await nr('[data-act="gcreate"]').textContent()).trim() !== 'Создать групповой чат (3)') nfail('счётчик группового чата не 3');
  await nr('[data-act="gcreate"]').click(); await nat('n-group', '«Создать групповой чат»');
  if (!(await nsub()).includes('ведёт Майя') || await nr('[data-row]').count()) nfail('групповой чат не ведёт Майя или ряд выбора остался');
  // Чужой чат: лица выключены, «Все» открывает список только для просмотра
  await ncSet('n-new/light/360/locked');
  await nr('[data-face="maya"]').click({ force: true });
  if ((await nsel()) !== 'sofya') nfail('в чужом чате тап по лицу сменил собеседника');
  await nr('[data-act="ov"][data-v="n-sheet"]').click();
  if (!(await nr('.sheet [data-lock]').count()) || (await nr('.sheet [data-act="gstart"]').count())) nfail('шторка чужого чата без замка или с групповым чатом');
  // Ошибка ряда: «Повторить» возвращает ряд, писать можно и без него
  await ncSet('n-new/light/360/error');
  if (await nr('[data-input="draft"]').isDisabled()) nfail('при ошибке ряда поле заперто');
  await nr('[data-act="retry"]').click();
  if (!(await nr('[data-row]').count())) nfail('«Повторить» не вернул ряд');
  // Витрина: «Где начинаем» и ширина
  await page.click('#c-where [data-v="personal"]');
  if ((await nsel()) !== 'alisa') nfail('переключатель «Вне проекта» не сменил собеседника по умолчанию');
  await page.click('#c-width [data-v="390"]');
  if (Math.abs(await page.locator('.phone').evaluate(e => e.getBoundingClientRect().width) - 390) > 1) nfail('ширина 390 не применилась');
} catch (e) { nfail(`сценарий оборвался: ${e.message.split('\n')[0]}`); }

// Кадры «Нового чата Г»: 390, обе темы — сеткой 6 × 2
if (shots) for (const t of ['light', 'dark']) {
  await page.goto('about:blank'); await page.goto(ncUrl); await page.waitForSelector('.phone');
  const parts = [];
  for (const h of ['n-proj/full', 'n-new/full', 'n-picked/full', 'n-new/nobody', 'n-new/locked', 'n-new/empty', 'n-sheet/full', 'n-sheet/search', 'n-sheet/locked', 'n-multi/full', 'n-chat/full', 'n-group/full']) {
    const [id, s] = h.split('/');
    await ncSet(`${id}/${t}/390/${s}`); await page.waitForTimeout(150);
    parts.push(await page.locator('.phone').screenshot());
  }
  await page.setViewportSize({ width: 6 * 402, height: 900 });
  await page.setContent(`<body style="margin:0; display:flex; flex-wrap:wrap; gap:12px; width:${6 * 402}px">${parts.map(b => `<img src="data:image/png;base64,${b.toString('base64')}">`).join('')}</body>`);
  await page.locator('body').screenshot({ path: join(shots, `newchat-390-${t}.png`) });
  await page.setViewportSize({ width: 1500, height: 900 });
}

await browser.close();
console.log(`состояний проверено: ${states} в витрине концепций, ${kitStates} в «Каркасе Г» (× 13 примитивов), ${hubStates} в «Хабе Г» (${entries.length} экранов и слоёв), ${projStates} в «Проекте Г» (${pEntries.length} экранов, панелей и слоёв), ${chatStates} в «Чате Г» (${cEntries.length} экранов, панелей и слоёв), ${compStates} в «Композере Г» (${kEntries.length} пунктов), ${onbStates} во «Входе Г» (${oEntries.length} экранов и слоёв), ${ncStates} в «Новом чате Г» (${nEntries.length} экранов и слоёв)`);
if (fails.length) { console.log(`ОШИБОК: ${fails.length}`); for (const f of [...new Set(fails)].slice(0, 60)) console.log(' - ' + f); process.exit(1); }
console.log('ок: ошибок консоли нет, переполнения нет, все цели ≥ 40 px, сырых цветов вне токенов нет');
