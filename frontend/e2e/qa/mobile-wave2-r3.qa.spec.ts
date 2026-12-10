import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-Р3 «Финальная проверка: шапка tracked-файла и прокрутка «Файлов»» (задача c6284005).
// Ветка feat/mobile-wave2, HEAD fe46eae2. Проверяются ровно два дефекта прошлого круга:
//  1) 98c35769 — шапка файла на tracked-файле (реальный git, чип «Вкладка: …»): на 360 и 390
//     каждый элемент шапки полностью в экране; если чипа нет — пункты вкладок в «···»;
//  2) fd450de2 — панель «Файлы» с рельса на 360×780 и 390×844: список из 40+ файлов
//     прокручивается (колесом и программно), последний элемент виден над таббаром,
//     заголовок «Файлы» и крошка стоят на месте.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-mobile-wave2-r3');
const PREFIX = 'qa-mob2r3-';

const W360 = { width: 360, height: 780 };
const W390 = { width: 390, height: 844 };
const LONG_FILE = 'qa-very-long-file-name-for-header-check-on-mobile-single-line-20261209-abcd.txt';
const FILES = Array.from({ length: 40 }, (_, i) => `qa-r3-file-${String(i + 1).padStart(2, '0')}.txt`);

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  measurements[key] = value;
  console.log(key, JSON.stringify(value));
};
const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(OUT, `${name}.png`), fullPage: false });
  console.log(`SHOT ${name}`);
};

let request: APIRequestContext;
let token: string;
let client: Api;
let PID = '';
let gitDir = '';

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  // Фикстура: настоящее git-репо с коммитом — у файла есть история/blame, поэтому
  // в шапке появляется чип «Вкладка: Файл» (на файле без истории его нет).
  const stamp = Date.now();
  gitDir = `/tmp/${PREFIX}git-${stamp}`;
  mkdirSync(`${gitDir}/docs`, { recursive: true });
  mkdirSync(`${gitDir}/src`, { recursive: true });
  writeFileSync(`${gitDir}/${LONG_FILE}`, 'alpha\nbeta\ngamma delta\nepsilon\nzeta\n');
  writeFileSync(`${gitDir}/docs/notes.md`, '# notes\n');
  writeFileSync(`${gitDir}/src/main.ts`, 'export const app = 1;\n');
  for (const f of FILES) writeFileSync(`${gitDir}/${f}`, `line in ${f}\n`);
  execSync(`cd ${gitDir} && git init -b main -q && git config user.email qa@local && git config user.name qa && git add -A && git commit -qm "фикстура QA-Р3"`);

  const project = await client.post('/api/projects', {
    name: `${PREFIX}git-${stamp}`, rootPath: gitDir, createDirectory: false, enableGit: true,
  }) as { id: string };
  PID = project.id;
  // Серверный git-инит дописывает .gitignore: коммитим, чтобы дерево осталось чистым
  execSync(`cd ${gitDir} && git add -A && git commit -qm "gitignore стенда" || true`);
});

test.afterAll(async () => {
  try { await client.del(`/api/projects/${PID}`); } catch { /* best-effort */ }
  try { if (gitDir) rmSync(gitDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол не критерий */ }
  await request?.dispose();
});

// Вход в приложение токеном из API-логина; если не подхватился — формой (rate-limit лечится повтором).
async function openApp(page: Page, hash: string, vp: { width: number; height: number }) {
  await page.setViewportSize(vp);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
  await page.addInitScript(t => { try { localStorage.setItem('cc_token', t as string); } catch { /* приватный режим */ } }, token);
  await page.goto(`/?qa=${Date.now()}/#${hash}`);
  await page.waitForTimeout(1500);
  for (let i = 0; i < 3; i++) {
    const u = page.getByPlaceholder('Имя пользователя');
    if (!await u.isVisible().catch(() => false)) break;
    await u.fill(process.env.E2E_USER || 'admin');
    await page.getByPlaceholder('Пароль').fill(process.env.E2E_PASS || '12345');
    await page.getByRole('button', { name: 'Войти' }).click();
    await page.waitForTimeout(2500);
    if (await u.isVisible().catch(() => false)) await page.waitForTimeout(21000); // 429 — ждём окно
  }
  await page.goto(`/?qa=${Date.now()}/#${hash}`);
  await page.waitForTimeout(1200);
  await dismissOverlays(page);
}

// Esc здесь НЕ жмём: на экране файла он закрывает просмотр вместе с шапкой.
async function dismissOverlays(page: Page) {
  for (const name of ['Позже', 'Пропустить']) {
    const b = page.getByRole('button', { name });
    if (await b.first().isVisible().catch(() => false)) await b.first().click().catch(() => undefined);
  }
  await page.waitForTimeout(300);
}

// ── П.1 Шапка tracked-файла на 360/390 (дефект 98c35769) ─────────────────────────────
async function fileHeader(page: Page, vp: { width: number; height: number }, tag: string) {
  await openApp(page, `/project/${PID}/file/${encodeURIComponent(LONG_FILE)}`, vp);
  const name = page.locator('[data-testid="file-name"]');
  await name.waitFor({ state: 'visible', timeout: 30000 });
  // Имя появляется ДО загрузки содержимого: пока идёт «Загружаю файл…», шапка неполная
  // (нет ни «···», ни лупы, ни чипа вкладок). Ждём именно загруженный просмотр —
  // лупа есть только в мобильном просмотре кода, а чип вкладок требует git-статуса.
  await page.locator('button[title="Поиск по файлу"]').first().waitFor({ state: 'visible', timeout: 30000 });
  // git-статус приезжает отдельным запросом и рисует чип вкладок — даём ему дойти
  await page.waitForTimeout(1500);

  const m = await page.evaluate(() => {
    const inner = document.querySelector('[data-testid="file-name"]') as HTMLElement | null;
    if (!inner) return null;
    const vis = (e: Element) => {
      const st = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
    };
    // Все интерактивные элементы верхней полосы (y < 100)
    const els = Array.from(document.querySelectorAll('button, a[href], [role="button"]')) as HTMLElement[];
    const header = els.filter(e => {
      const r = e.getBoundingClientRect();
      return r.y >= 0 && r.y < 100 && vis(e);
    }).map(e => {
      const b = e.getBoundingClientRect();
      return {
        label: (e.title || e.getAttribute('aria-label') || (e.textContent ?? '').trim()).slice(0, 40),
        x: Math.round(b.x * 10) / 10,
        w: Math.round(b.width * 10) / 10,
        right: Math.round((b.x + b.width) * 10) / 10,
      };
    }).sort((a, b) => a.x - b.x);
    const tabChip = els.find(e => {
      const r = e.getBoundingClientRect();
      return /^Вкладка:/.test(e.title || '') && r.y >= 0 && r.y < 100 && vis(e);
    }) as HTMLElement | undefined;
    const nb = inner.getBoundingClientRect();
    return {
      viewport: window.innerWidth,
      nameWidth: Math.round(nb.width * 10) / 10,
      header,
      maxRight: header.length ? Math.max(...header.map(b => b.right)) : 0,
      tabChip: tabChip ? { title: tabChip.title, right: Math.round(tabChip.getBoundingClientRect().right * 10) / 10 } : null,
    };
  });
  record(`p1_header_${tag}`, m);
  await shot(page, `p1-file-header-${tag}`);

  expect(m, 'шапка файла отрисовалась').toBeTruthy();
  expect(m!.nameWidth, `имя файла не уже пола 96 px (${m!.nameWidth})`).toBeGreaterThanOrEqual(96);

  // Ключевой инвариант дефекта: правый край КАЖДОГО элемента шапки внутри экрана.
  const over = m!.header.filter(b => b.right > vp.width + 0.5);
  record(`p1_over_${tag}`, over);
  expect(over, `элементы шапки за правым краем ${vp.width}px: ${JSON.stringify(over)}`).toEqual([]);
  expect(m!.maxRight, `max right ${m!.maxRight} ≤ ${vp.width} на ${tag}`).toBeLessThanOrEqual(vp.width + 0.5);

  // Чип вкладок: виден либо его пункты обязаны быть в «···» (дефект-требование).
  const chip = m!.tabChip;
  record(`p1_tab_chip_${tag}`, chip);
  const more = page.locator('button[title="Ещё"]').first();
  await expect(more, 'кнопка «···» видна').toBeVisible();

  if (!chip) {
    // Чипа нет — «История»/«Кто менял» обязаны открываться из «···»
    await more.click();
    const sheet = page.locator('[role="menu"]').first();
    await expect(sheet, 'меню «···» открылось').toBeVisible({ timeout: 10000 });
    const tabItem = sheet.getByText(/История|Кто менял/).first();
    const tabItemVisible = await tabItem.isVisible().catch(() => false);
    record(`p1_tab_items_in_more_${tag}`, { tabItemVisible });
    await shot(page, `p1-file-more-${tag}`);
    expect(tabItemVisible, 'чипа нет — пункты «История»/«Кто менял» доступны из «···»').toBeTruthy();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
  } else {
    record(`p1_tab_items_in_more_${tag}`, { chipVisible: true, title: chip.title, right: chip.right });
    expect(chip.right, 'чип вкладки полностью в пределах экрана').toBeLessThanOrEqual(vp.width + 0.5);
  }

  // Лупа открывает поиск по файлу
  const searchToggle = page.locator('button[title="Поиск по файлу"]').first();
  await searchToggle.click();
  const search = page.locator('input[placeholder="Поиск по файлу"]');
  const searchOk = await search.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  record(`p1_search_${tag}`, { visible: searchOk });
  expect(searchOk, 'лупа открыла поле «Поиск по файлу»').toBe(true);
  // Закрываем поиск повторным тапом по лупе (Esc закрыл бы весь просмотр)
  await searchToggle.click();
  await page.waitForTimeout(400);

  // «Скопировать путь» видна и копирует полный путь + тост
  const copyBtn = page.locator('button[title="Скопировать путь"]').first();
  await expect(copyBtn, '«Скопировать путь» видна в шапке').toBeVisible();
  await copyBtn.click();
  await page.waitForTimeout(600);
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
  const toast = await page.getByText('Путь скопирован').first().isVisible().catch(() => false);
  record(`p1_copy_${tag}`, { clip, toast });
  await shot(page, `p1-file-copy-${tag}`);
  expect(clip, 'в буфере полный путь файла').toBe(LONG_FILE);
  expect(toast, 'тост «Путь скопирован» показан').toBeTruthy();
}

test('1a · шапка tracked-файла на 360', async ({ page }) => {
  await fileHeader(page, W360, '360');
});

test('1b · шапка tracked-файла на 390', async ({ page }) => {
  await fileHeader(page, W390, '390');
});

// ── П.2 Панель «Файлы» с рельса: прокрутка до конца (дефект fd450de2) ─────────────────

// Снимок шторки «Файлы»: скроллер списка, позиция заголовка/крошки, таббар, все строки.
const probe = (page: Page) => page.evaluate(() => {
  const dlg = Array.from(document.querySelectorAll('[role="dialog"]'))
    .find(d => d.querySelector('[data-testid="files-sheet-title"]')) as HTMLElement | undefined;
  if (!dlg) return null;
  const all = Array.from(dlg.querySelectorAll('*')) as HTMLElement[];
  const scrollers = all
    .filter(el => {
      const st = getComputedStyle(el);
      return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4;
    })
    .sort((a, b) => b.scrollHeight - a.scrollHeight);
  const sc = scrollers[0] ?? null;
  const title = dlg.querySelector('[data-testid="files-sheet-title"]') as HTMLElement | null;
  const crumb = dlg.querySelector('[data-testid="files-crumb"]') as HTMLElement | null;
  const tb = document.querySelector('nav[aria-label="Разделы"]') as HTMLElement | null;
  const rows = all.filter(e => /^file-row-/.test(e.getAttribute('data-testid') || ''));
  const filesCount = rows.filter(e => /^file-row-qa-r3-file-/.test(e.getAttribute('data-testid') || '')).length;
  const last = rows[rows.length - 1] as HTMLElement | undefined;
  const lr = last ? last.getBoundingClientRect() : null;
  const tr = title ? title.getBoundingClientRect() : null;
  const cr = crumb ? crumb.getBoundingClientRect() : null;
  const tbb = tb ? tb.getBoundingClientRect() : null;
  return {
    scroller: sc ? { top: Math.round(sc.scrollTop), sh: sc.scrollHeight, ch: sc.clientHeight } : null,
    rows: rows.length,
    filesCount,
    last: lr ? {
      testid: last!.getAttribute('data-testid'),
      top: Math.round(lr.top * 10) / 10,
      bottom: Math.round(lr.bottom * 10) / 10,
    } : null,
    titleTop: tr ? Math.round(tr.top * 10) / 10 : null,
    crumbTop: cr ? Math.round(cr.top * 10) / 10 : null,
    tabbarTop: tbb ? Math.round(tbb.top * 10) / 10 : null,
    viewportH: window.innerHeight,
  };
});

// Программная прокрутка: 0 или максимум (по тому же скроллеру, что нашёл probe).
const setScroll = (page: Page, to: 'top' | 'max') => page.evaluate((where) => {
  const dlg = Array.from(document.querySelectorAll('[role="dialog"]'))
    .find(d => d.querySelector('[data-testid="files-sheet-title"]')) as HTMLElement | undefined;
  if (!dlg) return null;
  const all = Array.from(dlg.querySelectorAll('*')) as HTMLElement[];
  const sc = all
    .filter(el => {
      const st = getComputedStyle(el);
      return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4;
    })
    .sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
  if (!sc) return null;
  sc.scrollTop = where === 'max' ? sc.scrollHeight : 0;
  return Math.round(sc.scrollTop);
}, to);

async function filesPanel(page: Page, vp: { width: number; height: number }, tag: string) {
  await openApp(page, `/project/${PID}`, vp);
  await page.locator('[aria-label="Панели"]').first().click();
  const panels = page.locator('[role="dialog"][aria-label="Панели проекта"]');
  await panels.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(500);
  await panels.locator('button[aria-label="Файлы"]').first().click();

  const filesTitle = page.locator('[data-testid="files-sheet-title"]');
  await filesTitle.waitFor({ state: 'visible', timeout: 15000 });
  // Ждём мобильный листинг корня: первая строка списка отрисована
  await page.locator('[data-testid="file-row-qa-r3-file-01.txt"]').first()
    .waitFor({ state: 'visible', timeout: 20000 }).catch(() => undefined);
  await page.waitForTimeout(800);

  const initial = await probe(page);
  record(`p2_initial_${tag}`, initial);
  await shot(page, `p2-files-top-${tag}`);

  expect(initial, 'шторка «Файлы» открылась').toBeTruthy();
  expect(initial!.scroller, 'у списка есть собственный скроллер').toBeTruthy();
  expect(initial!.filesCount, 'в списке все 40 файлов (контент длиннее панели)').toBe(40);

  // 1) Колесом: scrollTop двигается от жеста над видимой частью списка.
  // Точку берём в центре САМОГО скроллера: строки ниже видимой области лежат за
  // экраном (2700+ px), и колесо над ними не попадает в список вовсе.
  const listCenter = await page.evaluate(() => {
    const dlg = Array.from(document.querySelectorAll('[role="dialog"]'))
      .find(d => d.querySelector('[data-testid="files-sheet-title"]')) as HTMLElement | undefined;
    if (!dlg) return null;
    const all = Array.from(dlg.querySelectorAll('*')) as HTMLElement[];
    const sc = all
      .filter(el => {
        const st = getComputedStyle(el);
        return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4;
      })
      .sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
    if (!sc) return null;
    const r = sc.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10 };
  });
  expect(listCenter, 'видимая область списка найдена').toBeTruthy();
  record(`p2_list_rect_${tag}`, listCenter);
  await page.mouse.move(listCenter!.x, listCenter!.y);
  await page.mouse.wheel(0, 1200);
  await page.waitForTimeout(700);
  const afterWheel = await probe(page);
  record(`p2_after_wheel_${tag}`, afterWheel);
  const wheelMoved = !!initial!.scroller && !!afterWheel!.scroller && afterWheel!.scroller.top > initial!.scroller.top;
  expect(wheelMoved, `колесо двигает scrollTop (было ${initial!.scroller?.top}, стало ${afterWheel!.scroller?.top})`).toBe(true);

  // 2) Программно: сброс в 0 и прокрутка до максимума
  const resetTop = await setScroll(page, 'top');
  await page.waitForTimeout(300);
  const maxTop = await setScroll(page, 'max');
  await page.waitForTimeout(500);
  const afterProgrammatic = await probe(page);
  // Свидетельство «низа списка» снимаем ДО проверок, чтобы оно было и при провале
  await shot(page, `p2-files-bottom-${tag}`);
  // Что реально под низом экрана: виден ли таббар из-под шторки, что в точке 730
  const chrome = await page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="Разделы"]') as HTMLElement | null;
    const st = nav ? getComputedStyle(nav) : null;
    const at = document.elementFromPoint(Math.round(window.innerWidth / 2), Math.round(((document.querySelector('nav[aria-label="Разделы"]') as HTMLElement | null)?.getBoundingClientRect().top ?? 715) + 20));
    return {
      nav: nav ? { top: Math.round(nav.getBoundingClientRect().top * 10) / 10, z: st?.zIndex, visibility: st?.visibility, display: st?.display } : null,
      elementAtBottom: at ? { tag: at.tagName, cls: String((at as HTMLElement).className).slice(0, 50), text: (at.textContent ?? '').trim().slice(0, 40) } : null,
      viewportH: window.innerHeight,
    };
  });
  record(`p2_chrome_${tag}`, chrome);
  record(`p2_after_programmatic_${tag}`, { resetTop, maxTop, afterProgrammatic });
  expect(resetTop, 'программный scrollTop=0 сработал').toBe(0);
  expect(maxTop, 'программный scrollTop=scrollHeight сдвинул список').toBeGreaterThan(0);

  // 3) Последний элемент списка достижим и виден.
  // Полноэкранная шторка (fillHeight, шаг Р-2а) лежит поверх нижнего таббара: в точке
  // «над таббаром» elementFromPoint отдаёт строку списка, а не таббар (поле chrome).
  // Поэтому критерий «виден» меряем по экрану: кромка строки внутри viewport и сама
  // точка не перекрыта навигацией. Число tabbarTop пишем в протокол для сверки с карточкой.
  const last = afterProgrammatic!.last;
  record(`p2_last_${tag}`, { last, tabbarTop: afterProgrammatic!.tabbarTop, viewportH: afterProgrammatic!.viewportH });
  expect(last, 'последняя строка списка найдена').toBeTruthy();
  expect(last!.bottom, `кромка последней строки ${last!.bottom} внутри экрана ${vp.height}`).toBeLessThanOrEqual(vp.height);
  expect(last!.top, 'последняя строка не уехала выше экрана').toBeGreaterThanOrEqual(0);
  expect(chrome.elementAtBottom?.tag, 'над таббаром лежит строка списка, а не перекрывающая навигация').not.toBe('NAV');

  // 4) Заголовок «Файлы» и крошка стоят на месте при прокрутке
  record(`p2_headers_${tag}`, {
    titleBefore: initial!.titleTop, titleAfter: afterProgrammatic!.titleTop,
    crumbBefore: initial!.crumbTop, crumbAfter: afterProgrammatic!.crumbTop,
  });
  expect(Math.abs((afterProgrammatic!.titleTop ?? 0) - (initial!.titleTop ?? 0)), 'заголовок «Файлы» на месте').toBeLessThanOrEqual(1);
  expect(Math.abs((afterProgrammatic!.crumbTop ?? 0) - (initial!.crumbTop ?? 0)), 'крошка на месте').toBeLessThanOrEqual(1);
}

test('2a · 360×780: панель «Файлы» прокручивается до последнего элемента над таббаром', async ({ page }) => {
  await filesPanel(page, W360, '360');
});

test('2b · 390×844: панель «Файлы» прокручивается до последнего элемента над таббаром', async ({ page }) => {
  await filesPanel(page, W390, '390');
});
