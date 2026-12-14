import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · воспроизведение жалобы Андрея (13.12.2026, прод bcb2e12f): в списке чатов
// проекта в режиме «По фичам» под фичей не всегда виден ключевой чат.
//
// Стенд — ЖИВОЙ ПРОД (localhost:80), поэтому только чтение: список, раскрытие секции
// «Закрытые» и группы — локальное состояние браузера, данные не мутируются.
// Логин на проде недоступен паролем: токен владельца кладётся в cc_token/cc_user_id
// до загрузки приложения (QA_PROD_TOKEN / QA_TOKEN_FILE). Токен — машинный артефакт,
// в репозиторий не едет.
//
// Режим «По фичам» включается записью фильтров списка: cc_chat_filters:<projectId>.
// Спека не «падает на баге»: она фиксирует факты (JSON + снимки) — по ним и вердикт.
// Ожидаемое поведение (для будущей регрессии) — каждое имя группы с ключевым чатом
// обязано иметь метку «ключевой» или строку-ссылку; факт нарушения пишется в отчёт.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-features-key-chat');
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost';
const PROJECT_ID = process.env.QA_PROJECT_ID || 'fedfe8c3-eaab-48ae-a5bd-1661bb68f7cc';
const TOKEN = (process.env.QA_PROD_TOKEN || readFileSync(process.env.QA_TOKEN_FILE || '/tmp/qa-andrey-token.txt', 'utf8')).trim();
const USER_ID = process.env.QA_PROD_USER_ID || 'a300cc8f-0074-47ab-865c-138cd39c2c18';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE = { width: 360, height: 780 };
// Окно монтажа списка (ARCHIVE_PAGE в SessionList) — по нему режется DOM группы.
const WINDOW_LIMIT = 40;

interface ApiSession { id: string; isArchived?: boolean; status?: string; taskDone?: boolean; updatedAt?: string; parentSessionId?: string | null }

interface FeatureFact {
  featureId: string;
  title: string;
  kind: string;
  keySessionId: string | null;
  keyArchivedIndex: boolean;
  keyProjectId: string | null;
  inIndexChats: boolean;
  inSessionsApi: boolean;
  archivedInApi: boolean | null;
  statusInApi: string | null;
  taskDoneInApi: boolean | null;
  chatStatusChip: string | null;
  inDefaultFilter: boolean;
  inTopWindow: boolean;
}

interface DomGroupFact {
  title: string;
  hasKeyMarker: boolean;
  keyMarkers: number;
  keyLinks: string[];
  cardCount: number;
  text: string;
  visible: boolean;
}

let request: APIRequestContext;
let facts: FeatureFact[] = [];

// Чип статуса — та же формула, что chatStatusOf в lib/chatFilters.ts.
function chipOf(s: ApiSession): string {
  if (s.status === 'error' || s.status === 'orphaned') return 'error';
  if (s.taskDone === true) return 'done';
  if (s.status === 'waiting') return 'waiting';
  return 'active';
}

async function openFeaturesList(page: Page): Promise<void> {
  await page.addInitScript(({ token, userId, pid }) => {
    localStorage.setItem('cc_token', token);
    localStorage.setItem('cc_user_id', userId);
    // Режим «По фичам»: нормализация фильтров дополнит остальные поля умолчаниями.
    localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'features' }));
  }, { token: TOKEN, userId: USER_ID, pid: PROJECT_ID });
  await page.goto(`/#/project/${PROJECT_ID}`);
  await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1200);
}

// Факты по всем отрисованным группам фич: метка «ключевой» на карточке
// (chat-feature-role) либо строка-ссылка key-chat-link (ключевой вне среза).
async function groupFacts(page: Page): Promise<DomGroupFact[]> {
  return page.evaluate(() => {
    const out: DomGroupFact[] = [];
    for (const hdr of Array.from(document.querySelectorAll('[data-testid="feature-group-header"]'))) {
      const box = hdr.parentElement;
      if (!box) continue;
      const titleSpan = hdr.querySelector('[data-testid="feature-group-row1"] span[title]');
      const title = titleSpan?.getAttribute('title') ?? '';
      const keyMarkers = Array.from(box.querySelectorAll('[data-testid="chat-feature-role"]'))
        .filter(n => (n.textContent || '').includes('ключевой')).length;
      const keyLinks = Array.from(box.querySelectorAll('[data-testid="key-chat-link"]'))
        .map(n => (n.textContent || '').trim());
      // Карточка чата узнаётся по аватару строки (chat-row-avatar) — считаем все карточки группы.
      const cardCount = box.querySelectorAll('[data-testid="chat-row-avatar"]').length;
      const rect = box.getBoundingClientRect();
      out.push({
        title, keyMarkers, keyLinks, cardCount,
        text: (box as HTMLElement).innerText.replace(/\s+/g, ' ').slice(0, 300),
        hasKeyMarker: keyMarkers > 0 || keyLinks.length > 0,
        visible: rect.height > 0,
      });
    }
    return out;
  });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({
    baseURL: BASE,
    extraHTTPHeaders: { Authorization: `Bearer ${TOKEN}` },
  });
  const idx = await (await request.get(`/api/tasks/features/index?projectId=${PROJECT_ID}`)).json() as {
    features: Array<{ featureId: string; title: string; kind: string; keySessionId: string | null; keyArchived?: boolean; keyProjectId?: string | null }>;
    chats: Record<string, unknown>;
  };
  const sessions = await (await request.get(`/api/projects/${PROJECT_ID}/sessions`)).json() as ApiSession[];
  const byId = new Map(sessions.map(s => [s.id, s]));
  // Окно монтажа считается по обычному списку: не архивные, чип из дефолтного набора.
  const defaultChips = new Set(['active', 'waiting', 'error']);
  const visibleSorted = sessions
    .filter(s => !s.isArchived && defaultChips.has(chipOf(s)))
    .sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime());
  const topWindow = new Set(visibleSorted.slice(0, WINDOW_LIMIT).map(s => s.id));
  facts = idx.features.map(f => {
    const s = f.keySessionId ? byId.get(f.keySessionId) : undefined;
    return {
      featureId: f.featureId,
      title: f.title,
      kind: f.kind,
      keySessionId: f.keySessionId,
      keyArchivedIndex: !!f.keyArchived,
      keyProjectId: f.keyProjectId ?? null,
      inIndexChats: !!(f.keySessionId && (f.keySessionId in idx.chats)),
      inSessionsApi: !!s,
      archivedInApi: s ? !!s.isArchived : null,
      statusInApi: s ? (s.status ?? null) : null,
      taskDoneInApi: s ? (s.taskDone ?? null) : null,
      chatStatusChip: s ? chipOf(s) : null,
      inDefaultFilter: !!s && !s.isArchived && defaultChips.has(chipOf(s)),
      inTopWindow: !!s && topWindow.has(s.id),
    };
  });
  writeFileSync(path.join(OUT, 'facts-api.json'), JSON.stringify({
    features: facts.length,
    withKey: facts.filter(f => f.keySessionId).length,
    withoutKey: facts.filter(f => !f.keySessionId).length,
    kinds: facts.reduce<Record<string, number>>((m, f) => { m[f.kind] = (m[f.kind] || 0) + 1; return m; }, {}),
    defaultVisible: visibleSorted.length,
    windowCut: visibleSorted.length > WINDOW_LIMIT,
    facts,
  }, null, 2));
});

test.afterAll(async () => { await request?.dispose(); });

test('десктоп 1280: открытые секции, свёрнутые и раскрытые группы — видимость ключевого чата', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await openFeaturesList(page);

  const sectionTitles = await page.locator('[data-testid="feature-section-title"]').allTextContents();
  const closedToggle = page.locator('[data-testid="closed-section-toggle"]');
  const closedToggleText = (await closedToggle.textContent() || '').replace(/\s+/g, ' ').trim();
  const groupsBefore = await groupFacts(page);
  await page.screenshot({ path: path.join(OUT, '01-desktop-open-sections.png'), fullPage: false });

  // Раскрываем «Закрытые»: до клика под закрытыми фичами строк нет — секция свёрнута.
  await closedToggle.click();
  await page.waitForTimeout(900);
  const groupsAfter = await groupFacts(page);
  await page.screenshot({ path: path.join(OUT, '02-desktop-closed-expanded-top.png'), fullPage: false });
  await page.mouse.wheel(0, 4000);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, '03-desktop-closed-expanded-scrolled.png'), fullPage: false });

  // Раскрываем первую открытую группу — ключевой чат должен идти первым.
  await page.locator('[data-testid="feature-group-chevron"]').first().click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, '04-desktop-group-expanded.png'), fullPage: false });

  // Сводим DOM-факты с индексом по названию фичи. Одноимённых фич в индексе нет
  // (проверено), кроме известной пары closed — поэтому ключ — title.
  const domByTitle = new Map<string, DomGroupFact>();
  for (const g of [...groupsAfter, ...groupsBefore]) if (!domByTitle.has(g.title)) domByTitle.set(g.title, g);
  const perFeature = facts.map(f => {
    const dom = domByTitle.get(f.title) ?? null;
    return {
      ...f,
      groupRendered: !!dom,
      domKeyVisible: dom ? dom.hasKeyMarker : null,
      domKeyMarkers: dom?.keyMarkers ?? null,
      domKeyLinks: dom?.keyLinks ?? null,
      domCardCount: dom?.cardCount ?? null,
      domText: dom?.text ?? null,
    };
  });
  const renderedWithKey = perFeature.filter(f => f.keySessionId && f.groupRendered);
  const missingKeyInDom = renderedWithKey.filter(f => f.domKeyVisible === false);

  writeFileSync(path.join(OUT, 'report-desktop.json'), JSON.stringify({
    viewport: DESKTOP,
    sectionTitles,
    closedToggleText,
    groupsBeforeExpand: groupsBefore.length,
    groupsAfterExpandClosed: groupsAfter.length,
    featuresWithKey: facts.filter(f => f.keySessionId).length,
    renderedGroupsWithoutKeyMarker: missingKeyInDom.map(f => ({
      title: f.title, kind: f.kind, keySessionId: f.keySessionId,
      chatStatusChip: f.chatStatusChip, taskDone: f.taskDoneInApi,
      inDefaultFilter: f.inDefaultFilter, inTopWindow: f.inTopWindow,
      domCardCount: f.domCardCount, domText: f.domText,
    })),
    perFeature,
  }, null, 2));

  // Факты зафиксированы: список отрисован, таблица по каждой фиче записана.
  expect(sectionTitles.length, 'секции режима фич отрисованы').toBeGreaterThan(0);
  expect(renderedWithKey.length, 'фичи с ключевым чатом отрисованы группами').toBeGreaterThan(0);
  expect(perFeature.length, 'таблица фактов записана на каждую фичу индекса').toBe(facts.length);
});

test('мобайл 360: у проекта ДРУГАЯ поверхность — плоский сегмент «Чаты», режима фич нет', async ({ page }) => {
  await page.setViewportSize(MOBILE);
  await page.addInitScript(({ token, userId, pid }) => {
    localStorage.setItem('cc_token', token);
    localStorage.setItem('cc_user_id', userId);
    localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'features' }));
  }, { token: TOKEN, userId: USER_ID, pid: PROJECT_ID });
  await page.goto(`/#/project/${PROJECT_ID}`);
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: path.join(OUT, '05-mobile-360-surface.png'), fullPage: false });
  // На телефоне чаты проекта рисует ProjectChatsSegment (плоское дерево, метка фичи
  // у чата), а не SessionList: групп «По фичам», секций и «Закрытые» там нет вовсе.
  const groups = await page.locator('[data-testid="feature-group-header"]').count();
  const sections = await page.locator('[data-testid="feature-section-title"]').count();
  const text = (await page.locator('#root').innerText()).replace(/\s+/g, ' ').slice(0, 400);
  writeFileSync(path.join(OUT, 'report-mobile.json'), JSON.stringify({
    viewport: MOBILE, featureGroupHeaders: groups, featureSections: sections, text,
    note: 'Мобильная поверхность — ProjectChatsSegment (WorkspacePage.tsx:1487), групп фич нет',
  }, null, 2));
  expect(groups, 'на мобайле режима «По фичам» нет — это другая поверхность').toBe(0);
});
