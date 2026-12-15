// QA-приёмка хвоста 02b55948 фичи b2655510: строка «Настройки проекта» в каталоге
// «Все панели» на 360/390, светлая и тёмная темы, детский проект, личная область,
// десктоп 1280. Скриншоты — .cc-attachments/qa-b2655510-02b55948/.
// Запуск: target=frontend/e2e/qa, env PLAYWRIGHT_BASE_URL/E2E_USER/E2E_PASS.

import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const PREFIX = 'qa-b265tail-';
const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, '../../../.cc-attachments/qa-b2655510-02b55948');
const CHILD_USER = 'qa_b265_child';
const CHILD_PASS = 'Childqa12345';

let request: APIRequestContext;
let token = '';
let client: Api;
let seeded: ReturnType<typeof seed>;
let adminId = '';
let projectId = '';
let projectJson = '';
let projectName = '';
let sessionId = '';
let projectPersonaId = '';
const taskIds: string[] = [];
let personalChatId = '';
let childToken = '';
let childId = '';
let childProjectId = '';
let childProjectJson = '';
const consoleErrors: string[] = [];
let navCounter = 0;

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: false });
  console.log(`QA_B265TAIL SHOT ${name}`);
};
const rec = (key: string, value: unknown) => console.log(`QA_B265TAIL ${key}`, JSON.stringify(value));

function watchErrors(page: Page, label: string) {
  const sink = collectConsoleErrors(page, { withUrls: true });
  page.on('close', () => {
    for (const line of sink) {
      if (line.includes('ERR_NETWORK_CHANGED')) continue;
      if (/fonts\.gstatic\.com/.test(line)) continue;
      if (/\/api\/providers\/[^/\s]+\/balance/.test(line)) continue;
      if (/\/api\/(chats|image-editor|audio-editor|video-editor)\/chats\/[^/\s]+\/(history|state|threads)/.test(line)) continue;
      if (/\/api\/chats\/[^/\s]+\/history/.test(line)) continue;
      if (/Failed to fetch dynamically imported module/.test(line) && /\/assets\//.test(line)) continue;
      // Фоновый шум детского экрана (notes/folders/sync — 403) возникает на самой странице
      // проекта-предмета вне каталога и к хвосту 02b55948 не относится; фиксируется в
      // отчёте отдельно (pre-existing, не регрессия строки «Настройки проекта»)
      if (label.startsWith('3-child-') && (/\/api\/notes(\/folders)?\b/.test(line) || /\/api\/projects\/[^/\s]+\/sync\b/.test(line))) continue;
      if (label.startsWith('3-child-') && line.includes('[pageerror] Error: Forbidden')) continue;
      consoleErrors.push(`${label}: ${line}`);
    }
  });
}

interface PageOpts {
  width: number;
  height: number;
  theme: 'light' | 'dark';
  token: string;
  projectJson?: string;
  role?: string;
  userId?: string;
  username?: string;
}

async function makePage(browser: Browser, opts: PageOpts): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: opts.width, height: opts.height } });
  await context.addInitScript((o: { tk: string; theme: string; pj: string; role: string; uid: string; uname: string }) => {
    localStorage.setItem('cc_token', o.tk);
    localStorage.setItem('theme-mode', o.theme);
    if (o.pj) localStorage.setItem('cc_open_project', o.pj); else localStorage.removeItem('cc_open_project');
    if (o.role) localStorage.setItem('cc_role', o.role);
    if (o.uid) localStorage.setItem('cc_user_id', o.uid);
    if (o.uname) localStorage.setItem('cc_username', o.uname);
  }, {
    tk: opts.token, theme: opts.theme, pj: opts.projectJson ?? '',
    role: opts.role ?? '', uid: opts.userId ?? '', uname: opts.username ?? '',
  });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

async function openApp(page: Page, hash: string, theme: 'light' | 'dark') {
  for (let attempt = 1; attempt <= 4; attempt++) {
    await page.goto(`/?qa=${Date.now()}-${++navCounter}${hash}`);
    const ok = await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15_000 }).then(() => true).catch(() => false);
    if (ok) break;
    if (attempt === 4) throw new Error(`страница ${hash} не загрузилась`);
    await page.waitForTimeout(1500);
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.waitForTimeout(1000);
}

type RowInfo = { text: string; y: number; height: number; width: number; svgClass: string; innerText: string };
type GroupInfo = { title: string; rows: RowInfo[] };

async function catalogDump(page: Page, dialogLabel: string) {
  return page.evaluate((label) => {
    const dlg = document.querySelector(`[role="dialog"][aria-label="${label}"]`);
    if (!dlg) return null;
    const norm = (s: string) => (s ?? '').replace(/\s+/g, ' ').trim();
    const headings = Array.from(dlg.querySelectorAll('div')).filter(el => {
      const t = norm(el.textContent ?? '');
      return (t === 'Чат' || t === 'Проект' || t === 'Инструменты')
        && !Array.from(el.children).some(c => norm(c.textContent ?? '') === t);
    });
    const groups: GroupInfo[] = headings.map(h => {
      const scope = h.parentElement ?? dlg;
      const rows = Array.from(scope.querySelectorAll('[role="button"]')).map(b => {
        const r = b.getBoundingClientRect();
        const svg = b.querySelector('svg');
        return {
          text: norm(b.textContent ?? ''),
          innerText: (b as HTMLElement).innerText ?? '',
          y: Math.round(r.top),
          height: Math.round(r.height),
          width: Math.round(r.width),
          svgClass: svg ? (svg.getAttribute('class') ?? '') : '',
        };
      });
      return { title: norm(h.textContent ?? ''), rows };
    });
    const rect = dlg.getBoundingClientRect();
    const buttons = Array.from(dlg.querySelectorAll('button')).map(b => {
      const r = b.getBoundingClientRect();
      return {
        label: b.getAttribute('aria-label') || norm(b.textContent ?? ''),
        w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top),
      };
    });
    return {
      title: norm(dlg.querySelector('h2')?.textContent ?? ''),
      groups,
      buttons,
      rect: { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom), w: Math.round(rect.width), h: Math.round(rect.height) },
      vw: innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyOverflow: document.documentElement.scrollWidth > innerWidth,
      text: norm(dlg.textContent ?? '').slice(0, 500),
    };
  }, dialogLabel);
}

const isSettingsRow = (r: { text: string }) => r.text === 'Настройки проекта';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  const me = await client.get<{ userId: string }>('/api/auth/me');
  adminId = me.userId;

  const stamp = Date.now();
  projectName = `${PREFIX}p-${stamp}`;
  const rootPath = `/tmp/${PREFIX}${stamp}`;
  const project = await seeded.project(projectName, rootPath);
  projectId = project.id;
  const projects = await client.get<Array<{ id: string }>>('/api/projects');
  projectJson = JSON.stringify(projects.find(p => p.id === projectId)!);
  const session = await seeded.session(projectId, `${PREFIX}чат`);
  sessionId = session.id;

  // Проектная персона — «взрослый проект с персонами»
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}Персона`, scope: 'project', projectId, specialty: 'planner',
  });
  projectPersonaId = persona.id;
  // Дефект и эпик — «взрослый проект с фичами»
  const d = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}дефект`, kind: 'defect' });
  taskIds.push(d.id);
  const f = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}фича`, role: 'feature' });
  taskIds.push(f.id);
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: rootPath, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=qa@b265.local', '-c', 'user.name=QA B265',
      'commit', '--allow-empty', '-m', 'qa-b265-tail'], { cwd: rootPath, stdio: 'ignore' });
  } catch (e) { console.log('QA_B265TAIL GIT_FIXTURE', String(e)); }

  // Личный чат вне проекта — пункт 4 (засеян в data стенда: POST /api/chats на
  // свежем стенде без настроенной домашней папки отвечает 500, фикстура лежит в
  // sessions.json под именем «qa-b265tail-личный»)
  const chats = await client.get<Array<{ id: string; name?: string; projectId?: string | null }>>('/api/chats');
  const personal = chats.find(c => c.name === 'qa-b265tail-личный' && !c.projectId);
  expect(personal, 'личный чат-фикстура виден в GET /api/chats').toBeTruthy();
  personalChatId = personal!.id;

  // Детский пользователь и его проект-предмет (засеяны в data стенда,
  // см. отчёт о фикстурах). Проверяем, что ребёнок и его проект доступны.
  const childLogin = await request.post('/api/auth/login', { data: { username: CHILD_USER, password: CHILD_PASS } });
  expect(childLogin.ok(), 'логин детской фикстуры').toBeTruthy();
  childToken = (await childLogin.json()).token as string;
  const childApi = api(request, childToken);
  const childMe = await childApi.get<{ userId: string; isChild: boolean; childSurface: unknown }>('/api/auth/me');
  childId = childMe.userId;
  expect(childMe.isChild, 'учётка qa_b265_child — ребёнок').toBe(true);
  const childProjects = await childApi.get<Array<{ id: string; childSubjectId?: string | null }>>('/api/projects');
  const cp = childProjects.find(p => p.childSubjectId === 'math');
  expect(cp, 'у ребёнка есть проект-предмет math').toBeTruthy();
  childProjectId = cp!.id;
  childProjectJson = JSON.stringify(cp);
});

test.afterAll(async () => {
  // Личный чат-фикстура лежит в data стенда: после прогонов снимается вручную
  // (DELETE /api/chats/{id} в рецепте стенда недоступен — POST /api/chats даёт 500)
  try { if (projectPersonaId) await client.del(`/api/personas/${projectPersonaId}`); } catch { /* best-effort */ }
  for (const id of taskIds) { try { await client.del(`/api/tasks/${id}`); } catch { /* best-effort */ } }
  await seeded?.cleanup();
  await request?.dispose();
});

// ── Пункт 1: каталог и рельса взрослого проекта, 360/390, обе темы ───────────────

test('1 · взрослый проект: строка «Настройки проекта» в каталоге из шапки проекта и из чата', async ({ browser }) => {
  test.setTimeout(300_000);
  for (const width of [360, 390]) {
    for (const theme of ['light', 'dark'] as const) {
      const height = width === 360 ? 800 : 844;
      // Из шапки проекта: «Панели» → рельса → «Все панели»
      const { page, close } = await makePage(browser, {
        width, height, theme, token, projectJson, role: 'admin', userId: adminId, username: 'admin',
      });
      watchErrors(page, `1-header-${width}-${theme}`);
      await openApp(page, `#/project/${projectId}`, theme);
      const panelsBtn = page.locator('button[aria-label="Панели"]').first();
      await expect(panelsBtn, 'кнопка «Панели» в шапке проекта').toBeVisible({ timeout: 20_000 });
      await panelsBtn.click();
      const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
      await expect(sheet).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(700);

      const rail = await catalogDump(page, 'Панели проекта');
      rec(`rail_${width}_${theme}`, { buttons: rail?.buttons, overflow: rail?.bodyOverflow, docW: rail?.docScrollWidth, vw: rail?.vw });
      expect(rail, 'шторка панелей открылась').not.toBeNull();
      const railLabels = (rail?.buttons ?? []).map(b => b.label);
      expect.soft(railLabels, 'рельса: «Все панели» на месте').toContain('Все панели');
      expect.soft(railLabels, 'рельса: базовые места Файлы/Задачи/Изменения на месте').toEqual(
        expect.arrayContaining(['Файлы', 'Задачи', 'Изменения']),
      );
      expect.soft(railLabels, 'рельса: «Настройки проекта» на рельс не добавились').not.toContain('Настройки проекта');
      expect.soft(rail?.bodyOverflow, 'нет горизонтального переполнения на 360/390').toBe(false);
      // Тач-цели рельсы и шапки шторки (верхняя зона до тела панели): у тела панели
      // «Файлы» есть свои мелкие служебные контролы, к рельсе не относятся
      for (const b of rail?.buttons ?? []) {
        if (b.w === 0 || b.h === 0 || !b.label || b.top > 130) continue;
        expect.soft(Math.min(b.w, b.h), `тач-цель «${b.label}» не меньше 40 px (${b.w}×${b.h})`).toBeGreaterThanOrEqual(40);
      }
      await shot(page, `01-rail-${width}-${theme}`);

      // Каталог «Все панели»
      await sheet.locator('button[aria-label="Все панели"]').click();
      await page.waitForTimeout(700);
      await expect(sheet.locator('h2')).toHaveText('Все панели');
      const cat = await catalogDump(page, 'Панели проекта');
      rec(`catalog_${width}_${theme}`, cat);
      expect(cat, 'каталог открылся').not.toBeNull();
      const projGroup = cat!.groups.find(g => g.title === 'Проект');
      expect(projGroup, 'в каталоге есть группа «Проект»').toBeTruthy();
      const rows = projGroup!.rows;
      const settingsRow = rows.find(isSettingsRow);
      expect.soft(settingsRow, `строка «Настройки проекта» есть в группе «Проект» (${width}/${theme})`).toBeTruthy();
      if (settingsRow) {
        expect.soft(settingsRow.height, 'высота строки ≥48 px').toBeGreaterThanOrEqual(48);
        expect.soft(settingsRow.width, 'строка в пределах ширины диалога').toBeLessThanOrEqual(width);
        expect.soft(settingsRow.svgClass, 'иконка строки — шестерёнка (lucide settings)').toMatch(/settings/);
        const idx = rows.indexOf(settingsRow);
        expect.soft(idx, 'строка «Настройки проекта» — последняя в группе «Проект» (ниже существующих)').toBe(rows.length - 1);
        for (const other of rows) {
          if (other === settingsRow) continue;
          expect.soft(settingsRow.y, `строка ниже «${other.text}»`).toBeGreaterThanOrEqual(other.y);
        }
      }
      // Существующие строки не пропали
      const rowTexts = rows.map(r => r.text);
      expect.soft(rowTexts, 'существующие строки каталога на месте (Обзор проекта, Файлы, Задачи, Изменения)').toEqual(
        expect.arrayContaining([expect.stringContaining('Обзор проекта'), expect.stringContaining('Файлы'), expect.stringContaining('Задачи'), expect.stringContaining('Изменения')]),
      );
      expect.soft(cat!.bodyOverflow, 'в каталоге нет горизонтального переполнения').toBe(false);
      // На 360 высота 800 строка «Настройки проекта» ниже сгиба — прокручиваем каталог
      // до конца, чтобы скриншот показывал её как последнюю строку группы «Проект»
      await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="Панели проекта"]');
        const scrollers = dlg ? Array.from(dlg.querySelectorAll('*')).filter(el => {
          const st = getComputedStyle(el);
          return /(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1;
        }) : [];
        for (const el of scrollers) el.scrollTop = el.scrollHeight;
        const row = Array.from(dlg?.querySelectorAll('[role="button"]') ?? []).find(b => (b.textContent ?? '').trim() === 'Настройки проекта');
        row?.scrollIntoView({ block: 'nearest' });
      });
      await page.waitForTimeout(300);
      await shot(page, `02-catalog-${width}-${theme}`);
      await close();

      // Из чата: шапка чата → «Панели» → рельса чата → «Все панели»
      const ch = await makePage(browser, {
        width, height, theme, token, projectJson, role: 'admin', userId: adminId, username: 'admin',
      });
      watchErrors(ch.page, `1-chat-${width}-${theme}`);
      await openApp(ch.page, `#/chats/${sessionId}`, theme);
      const chatPanels = ch.page.locator('button[aria-label="Панели"]').last();
      await expect(chatPanels, 'кнопка «Панели» в шапке чата').toBeVisible({ timeout: 20_000 });
      await chatPanels.click();
      const chatSheet = ch.page.locator('[role="dialog"][aria-label="Панели проекта"]');
      await expect(chatSheet).toBeVisible({ timeout: 15_000 });
      await ch.page.waitForTimeout(700);
      const chatRail = await catalogDump(ch.page, 'Панели проекта');
      rec(`chat_rail_${width}_${theme}`, { buttons: chatRail?.buttons });
      expect.soft((chatRail?.buttons ?? []).map(b => b.label), 'рельса чата: «Контекст» на месте').toContain('Контекст');
      await chatSheet.locator('button[aria-label="Все панели"]').click();
      await ch.page.waitForTimeout(700);
      const chatCat = await catalogDump(ch.page, 'Панели проекта');
      rec(`chat_catalog_${width}_${theme}`, chatCat);
      const chatProj = chatCat?.groups.find(g => g.title === 'Проект');
      const chatRow = chatProj?.rows.find(isSettingsRow);
      expect.soft(chatRow, `в каталоге из чата есть строка «Настройки проекта» (${width}/${theme})`).toBeTruthy();
      if (chatRow) {
        expect.soft(chatRow.svgClass, 'из чата: иконка-шестерёнка').toMatch(/settings/);
        expect.soft(chatProj!.rows.indexOf(chatRow), 'из чата: строка последняя в группе «Проект»').toBe(chatProj!.rows.length - 1);
      }
      expect.soft(chatCat?.groups.some(g => g.title === 'Чат'), 'из чата: группа «Чат» в каталоге').toBe(true);
      await ch.page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="Панели проекта"]');
        for (const el of Array.from(dlg?.querySelectorAll('*') ?? [])) {
          const st = getComputedStyle(el);
          if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1) el.scrollTop = el.scrollHeight;
        }
        const row = Array.from(dlg?.querySelectorAll('[role="button"]') ?? []).find(b => (b.textContent ?? '').trim() === 'Настройки проекта');
        row?.scrollIntoView({ block: 'nearest' });
      });
      await ch.page.waitForTimeout(300);
      await shot(ch.page, `03-catalog-from-chat-${width}-${theme}`);
      await ch.close();
    }
  }
});

// ── Пункт 2: тап по строке → экран настроек, «Процессы», закрытие без переоткрытия ──

test('2 · тап по «Настройки проекта»: шторка закрывается, экран настроек, «Процессы», закрытие → проект', async ({ browser }) => {
  test.setTimeout(300_000);
  for (const width of [360, 390]) {
    for (const theme of ['light', 'dark'] as const) {
      const height = width === 360 ? 800 : 844;
      const { page, close } = await makePage(browser, {
        width, height, theme, token, projectJson, role: 'admin', userId: adminId, username: 'admin',
      });
      watchErrors(page, `2-${width}-${theme}`);
      await openApp(page, `#/project/${projectId}`, theme);
      await page.locator('button[aria-label="Панели"]').first().click();
      const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
      await expect(sheet).toBeVisible({ timeout: 15_000 });
      await sheet.locator('button[aria-label="Все панели"]').click();
      await page.waitForTimeout(600);

      const row = sheet.locator('[role="button"]').filter({ hasText: /^Настройки проекта$/ }).first();
      await expect(row, 'строка «Настройки проекта» в каталоге').toBeVisible({ timeout: 10_000 });
      await row.click();
      await expect(sheet, 'после тапа шторка закрылась').toHaveCount(0, { timeout: 10_000 });
      await page.waitForTimeout(500);

      const settingsHeader = page.locator('[data-mobile-toolbar="true"]').filter({ hasText: 'Настройки проекта' }).first();
      await expect(settingsHeader, 'открылся экран «Настройки проекта»').toBeVisible({ timeout: 15_000 });
      const backBtn = page.locator('[data-mobile-toolbar="true"] [role="button"][aria-label="К проекту"]').first();
      await expect(backBtn, 'у экрана настроек есть «назад» (К проекту)').toBeVisible();
      const procBtn = page.getByRole('button', { name: 'Процессы', exact: true }).first();
      await expect(procBtn, 'строка «Процессы» на месте').toBeVisible({ timeout: 15_000 });
      const settingsInfo = await page.evaluate(() => ({
        title: (document.querySelector('[data-mobile-toolbar="true"]')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        hasNameField: !!document.querySelector('input[aria-label="Название проекта"]'),
        hasFolderField: !!document.querySelector('input[aria-label="Папка проекта"]'),
        hasProcesses: Array.from(document.querySelectorAll('button')).some(b => (b.textContent ?? '').trim() === 'Процессы'),
        hasDelete: Array.from(document.querySelectorAll('button')).some(b => (b.textContent ?? '').trim() === 'Удалить проект'),
        text: (document.body.textContent ?? '').replace(/\s+/g, ' ').slice(0, 300),
      }));
      rec(`settings_${width}_${theme}`, settingsInfo);
      expect.soft(settingsInfo.title, 'шапка экрана настроек').toContain('Настройки проекта');
      expect.soft(settingsInfo.hasNameField, 'поле «Название проекта»').toBe(true);
      expect.soft(settingsInfo.hasDelete, 'строка «Удалить проект»').toBe(true);
      await shot(page, `04-settings-${width}-${theme}`);
      // Строка «Процессы» тоже ниже сгиба — отдельный кадр после прокрутки к ней
      await procBtn.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot(page, `04b-settings-processes-row-${width}-${theme}`);

      // «Процессы»: полноэкранная модалка с редактором шаблонов
      await procBtn.click();
      await page.waitForTimeout(1200);
      const procText = await page.evaluate(() => (document.body.textContent ?? '').replace(/\s+/g, ' '));
      expect.soft(procText, 'окно «Процессы · проект» открылось').toContain(`Процессы · ${projectName}`);
      await expect(page.getByText('Глобальные · правит админ').first(), 'список шаблонов загрузился').toBeVisible({ timeout: 15_000 });
      const procInfo = await page.evaluate(() => {
        const overlays = Array.from(document.querySelectorAll('.cc-overlay'));
        const top = overlays[overlays.length - 1] as HTMLElement | null;
        const r = top?.getBoundingClientRect();
        const btns = Array.from(top?.querySelectorAll('button') ?? []).map(b => (b.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        const hasOpenInWindow = btns.some(t => t === 'Открыть в окне');
        return {
          overlays: overlays.length,
          w: r ? Math.round(r.width) : null, h: r ? Math.round(r.height) : null,
          vw: innerWidth, vh: innerHeight,
          hasOpenInWindow,
          hasProjectTemplateRow: !!top?.querySelector('[data-testid="project-template-row"]'),
          btns: btns.slice(0, 20),
          text: (top?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 260),
        };
      });
      rec(`processes_${width}_${theme}`, procInfo);
      expect.soft(procInfo.w, 'окно «Процессы» на всю ширину экрана').toBe(width);
      // На мобиле редактор уже полноэкранный; кнопка «Открыть в окне» —
      // принадлежность десктопной карточки (проверяется в п.5 на 1280)
      if (procInfo.hasOpenInWindow) {
        await page.getByRole('button', { name: 'Открыть в окне', exact: true }).last().click();
        await page.waitForTimeout(1500);
        rec(`processes_open_window_${width}_${theme}`, await page.evaluate(() => document.querySelectorAll('.cc-modal-card').length));
      }
      await shot(page, `05-processes-${width}-${theme}`);

      // Закрыть окно «Процессы» (крестик верхнего оверлея)
      const topOverlay = page.locator('.cc-overlay').last();
      await topOverlay.locator('button[aria-label="Закрыть"]').first().click();
      await page.waitForTimeout(1000);
      await expect(settingsHeader, 'после закрытия «Процессов» снова экран настроек').toBeVisible({ timeout: 10_000 });

      // Закрытие настроек — на страницу проекта, шторка НЕ переоткрывается
      await backBtn.click();
      await page.waitForTimeout(1200);
      await expect(settingsHeader, 'экран настроек закрылся').toHaveCount(0, { timeout: 10_000 });
      const after = await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"][aria-label="Панели проекта"]');
        const header = document.querySelector('[data-testid="mobile-header"]');
        return {
          sheetOpen: !!dlg,
          headerPresent: !!header,
          headerText: (header?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 120),
          bodyHasProject: (document.body.textContent ?? '').includes('Чаты'),
          settingsScreen: !!document.querySelector('[role="button"][aria-label="К проекту"]'),
          url: location.hash,
        };
      });
      rec(`after_close_${width}_${theme}`, after);
      expect.soft(after.sheetOpen, 'шторка НЕ переоткрылась после закрытия настроек').toBe(false);
      expect.soft(after.settingsScreen, 'экран настроек закрыт').toBe(false);
      expect.soft(after.headerPresent, 'видна страница проекта (мобильная шапка)').toBe(true);
      await shot(page, `06-after-settings-close-${width}-${theme}`);
      await page.waitForTimeout(800);
      const stillClosed = await page.locator('[role="dialog"][aria-label="Панели проекта"]').count();
      expect.soft(stillClosed, 'шторка не всплыла и с задержкой').toBe(0);
      await close();
    }
  }
});

// ── Пункт 3: детский проект — строки «Настройки проекта» нет ─────────────────────

test('3 · детский проект: в каталоге нет строки «Настройки проекта» (default-deny)', async ({ browser }) => {
  test.setTimeout(240_000);
  for (const width of [360, 390]) {
    for (const theme of ['light', 'dark'] as const) {
      const height = width === 360 ? 800 : 844;
      const { page, close } = await makePage(browser, {
        width, height, theme, token: childToken, projectJson: childProjectJson,
        role: 'user', userId: childId, username: CHILD_USER,
      });
      watchErrors(page, `3-child-${width}-${theme}`);
      let stage = 'загрузка-проекта';
      const badResponses: string[] = [];
      page.on('response', r => {
        if (r.status() >= 400) badResponses.push(`${stage}: ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
      });
      await openApp(page, `#/project/${childProjectId}`, theme);
      await expect(page.locator('[data-testid="mobile-header"]'), 'шапка детского проекта').toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(5500); // дать фоновому снэпшоту App отработать до открытия шторки
      const headerInfo = await page.evaluate(() => ({
        headerText: (document.querySelector('[data-testid="mobile-header"]')?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 160),
        panelsBtn: !!document.querySelector('button[aria-label="Панели"]'),
        childTabs: Array.from(document.querySelectorAll('[data-testid="mobile-header"] [role="tab"]')).map(t => (t.textContent ?? '').trim()),
      }));
      rec(`child_header_${width}_${theme}`, headerInfo);
      // В детской шапке кнопки «Панели» нет — шторку открываем штатным событием REVEAL
      // панели, разрешённой ребёнку («Файлы»), как это делает подсистема.
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent('cc-reveal-panel', { detail: { key: 'files', sessionId: null } }));
      });
      stage = 'после-открытия-шторки';
      const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
      await expect(sheet, 'шторка панелей ребёнка открылась').toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(700);
      const rail = await catalogDump(page, 'Панели проекта');
      rec(`child_rail_${width}_${theme}`, { buttons: rail?.buttons });
      expect.soft((rail?.buttons ?? []).map(b => b.label), 'детская рельса: «Все панели» на месте').toContain('Все панели');
      await sheet.locator('button[aria-label="Все панели"]').click();
      await page.waitForTimeout(700);
      await expect(sheet.locator('h2')).toHaveText('Все панели');
      const cat = await catalogDump(page, 'Панели проекта');
      rec(`child_catalog_${width}_${theme}`, cat);
      expect(cat, 'детский каталог открылся').not.toBeNull();
      const allRows = cat!.groups.flatMap(g => g.rows);
      expect.soft(allRows.length, 'детский каталог не пуст (есть разрешённые панели)').toBeGreaterThan(0);
      expect.soft(allRows.some(isSettingsRow), 'строки «Настройки проекта» в детском каталоге НЕТ').toBe(false);
      expect.soft(allRows.map(r => r.text).join(' '), 'в тексте детского каталога нет «Настройки проекта»').not.toContain('Настройки проекта');
      rec(`child_bad_responses_${width}_${theme}`, badResponses);
      await shot(page, `07-child-catalog-${width}-${theme}`);
      await close();
    }
  }
});

// ── Пункт 4: личная область — строки «Настройки проекта» нет ─────────────────────

test('4 · личная область (чат без проекта): в каталоге нет строки «Настройки проекта»', async ({ browser }) => {
  test.setTimeout(240_000);
  for (const width of [360, 390]) {
    for (const theme of ['light', 'dark'] as const) {
      const height = width === 360 ? 800 : 844;
      const { page, close } = await makePage(browser, {
        width, height, theme, token, role: 'admin', userId: adminId, username: 'admin',
      });
      watchErrors(page, `4-personal-${width}-${theme}`);
      await openApp(page, `#/chats/${personalChatId}`, theme);
      const panelsBtn = page.locator('button[aria-label="Панели"]').first();
      await expect(panelsBtn, 'кнопка «Панели» в личном чате').toBeVisible({ timeout: 20_000 });
      await panelsBtn.click();
      const sheet = page.locator('[role="dialog"][aria-label="Панели"]');
      await expect(sheet, 'личная шторка «Панели» открылась').toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(700);
      const rail = await catalogDump(page, 'Панели');
      rec(`personal_rail_${width}_${theme}`, { buttons: rail?.buttons });
      await sheet.locator('button[aria-label="Все панели"]').click();
      await page.waitForTimeout(700);
      await expect(sheet.locator('h2')).toHaveText('Все панели');
      const cat = await catalogDump(page, 'Панели');
      rec(`personal_catalog_${width}_${theme}`, cat);
      const allRows = cat!.groups.flatMap(g => g.rows);
      expect.soft(allRows.length, 'личный каталог не пуст').toBeGreaterThan(0);
      expect.soft(allRows.some(isSettingsRow), 'строки «Настройки проекта» в личном каталоге НЕТ').toBe(false);
      expect.soft(cat!.text, 'в тексте личного каталога нет «Настройки проекта»').not.toContain('Настройки проекта');
      await shot(page, `08-personal-catalog-${width}-${theme}`);
      await close();
    }
  }
});

// ── Пункт 5: десктоп 1280 — WORKSPACE_KEYS не тронут, десктоп не изменился ──────

test('5 · десктоп 1280: ни «Настройки проекта», ни «Обзор проекта» не появились в панелях воркспейса', async ({ browser }) => {
  test.setTimeout(200_000);
  const { page, close } = await makePage(browser, {
    width: 1280, height: 900, theme: 'light', token, projectJson, role: 'admin', userId: adminId, username: 'admin',
  });
  watchErrors(page, '5-desktop');
  await openApp(page, `#/project/${projectId}`, 'light');
  await expect(page.locator('body')).toContainText(projectName, { timeout: 20_000 });
  await page.waitForTimeout(1200);
  const info = await page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const labels = Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'))
      .filter(visible)
      .map(el => ({ label: el.getAttribute('aria-label') ?? '', title: el.getAttribute('title') ?? '', tag: el.tagName }));
    const titles = Array.from(document.querySelectorAll('[title]')).filter(visible).map(el => el.getAttribute('title') ?? '');
    const hasMobileHeader = !!document.querySelector('[data-testid="mobile-header"]');
    const hasMobileSheet = !!document.querySelector('[role="dialog"][aria-label="Панели проекта"]');
    // Панели воркспейса на десктопе — кнопки рельсы/панелей; ищем секцию с иконками панелей
    const railLabels = labels.filter(l => !['К проектам', 'Домой', 'Поиск'].includes(l.label));
    const settingsButtons = labels.filter(l => /Настройки проекта/.test(l.label) || /Настройки проекта/.test(l.title));
    const railItems = Array.from(document.querySelectorAll('[data-rail-item]')).map(el => ({
      key: el.getAttribute('data-rail-item') ?? '',
      label: el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
      visible: visible(el),
    }));
    return {
      hasMobileHeader,
      hasMobileSheet,
      bodyHasSettingsWord: (document.body.textContent ?? '').includes('Настройки проекта'),
      labels: railLabels.map(l => l.label || l.title).filter(Boolean).slice(0, 80),
      titles: titles.filter(Boolean).slice(0, 80),
      settingsButtons,
      railItems,
      bodyStart: (document.body.textContent ?? '').replace(/\s+/g, ' ').slice(0, 400),
    };
  });
  rec('desktop_1280', info);
  expect.soft(info.hasMobileHeader, 'мобильной шапки на 1280 нет').toBe(false);
  expect.soft(info.hasMobileSheet, 'мобильной шторки «Все панели» на 1280 нет').toBe(false);
  // Десктопная кнопка настроек в шапке (шестерёнка) существовала и до хвоста — это не панель воркспейса
  expect.soft(info.settingsButtons.length, 'десктопная кнопка «Настройки проекта» в шапке на месте').toBeGreaterThan(0);
  const railKeys = info.railItems.filter(i => i.visible).map(i => i.key);
  const railItemLabels = info.railItems.filter(i => i.visible).map(i => i.label);
  rec('desktop_rail_items', { railKeys, railItemLabels });
  expect.soft(railKeys.length, 'десктопная рельса панелей не пуста').toBeGreaterThan(0);
  expect.soft(railKeys, 'псевдоключ projectSettings не попал в WORKSPACE_KEYS (рельсу)').not.toContain('projectSettings');
  expect.soft(railKeys, 'псевдоключ overview не попал в WORKSPACE_KEYS (рельсу)').not.toContain('overview');
  const workspacePanelLabels = railItemLabels.filter(l => /^(Обзор проекта|Настройки проекта)$/.test(l));
  rec('desktop_workspace_panel_pseudo', workspacePanelLabels);
  expect.soft(workspacePanelLabels, 'псевдоключи «Обзор проекта»/«Настройки проекта» в панели воркспейса не попали').toEqual([]);
  await shot(page, '09-desktop-1280-project');

  // Десктопная карточка настроек: «Процессы» → «Открыть в окне» (проверка формулировки п.2)
  const gear = page.locator('button[aria-label^="Настройки проекта"]').first();
  if (await gear.count()) {
    await gear.click();
    await page.waitForTimeout(1200);
    const proc = page.getByText('Процессы', { exact: true }).first();
    if (await proc.count()) {
      await proc.click();
      await page.waitForTimeout(1500);
      const openBtn = page.getByTestId('open-templates-window');
      const hasOpen = await openBtn.count();
      rec('desktop_open_in_window', { hasOpen, rows: await page.locator('[data-testid="project-template-row"]').count() });
      if (hasOpen) {
        await openBtn.first().click();
        await page.waitForTimeout(1500);
        const win = await page.evaluate(() => {
          const dlgs = Array.from(document.querySelectorAll('.cc-modal-card'));
          const dlg = dlgs[dlgs.length - 1];
          const r = dlg?.getBoundingClientRect();
          return { modals: dlgs.length, w: r ? Math.round(r.width) : null, h: r ? Math.round(r.height) : null, text: (dlg?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 140) };
        });
        rec('desktop_open_in_window_result', win);
        expect.soft(win.w, 'окно редактора из «Открыть в окне» открылось').toBeGreaterThan(0);
        await shot(page, '10-desktop-processes-window');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(500);
      }
    } else {
      rec('desktop_settings_processes', 'строка «Процессы» не найдена в десктопной карточке');
    }
  }
  await close();
});

test('консоль: за прогон нет неожиданных ошибок', async () => {
  rec('console_errors', consoleErrors);
  expect(consoleErrors, 'ошибки консоли/страницы').toEqual([]);
});
