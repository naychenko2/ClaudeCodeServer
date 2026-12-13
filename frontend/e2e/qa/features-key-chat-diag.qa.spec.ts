import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · диагностика жалобы «под фичей не виден ключевой чат» (прод bcb2e12f).
// Причинная проверка двух ворот:
//   1) дефолтный фильтр статусов (active/waiting/error) не пускает ключевой чат
//      со статусом «Готово» (taskDone) в filteredSessions;
//   2) даже попав туда, ключ вне окна монтажа (первых 40 чатов списка) выпадает
//      из DOM группы через mountNodes (SessionList).
// Фаза A — как у пользователя (дефолт). Фаза B — добавляем чип «Готово»: ключ
// «Ускорение» (37-й в списке) обязан появиться. Фаза C — жмём «Показать ещё»:
// ключ «Усилие» (540-й) обязан появиться в группе, когда окно его накроет.
// Всё — локальное состояние фильтров/окна, данные прода не мутируются.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-features-key-chat');
const PROJECT_ID = process.env.QA_PROJECT_ID || 'fedfe8c3-eaab-48ae-a5bd-1661bb68f7cc';
const TOKEN = (process.env.QA_PROD_TOKEN || readFileSync(process.env.QA_TOKEN_FILE || '/tmp/qa-andrey-token.txt', 'utf8')).trim();
const USER_ID = process.env.QA_PROD_USER_ID || 'a300cc8f-0074-47ab-865c-138cd39c2c18';

// Заголовки проблемных групп (taskDone=true у ключевого чата).
const T_DONE_IN_WINDOW = 'Ускорение сборок, волна 3: предгейт без повторной сборки, единый учёт слотов BuildQueue, синхронизация веток и замер 8↔10';
const T_DONE_OUT_WINDOW = 'Усилие рассуждения в матрице этапа шаблона';

interface GroupFact { title: string; keyMarkers: number; cardCount: number; text: string }

async function applyFilters(page: Page, statuses: string[]): Promise<void> {
  // Ставим origin служебным путём (SPA при этом не грузится), затем ключи и уже
  // полноценный переход с reload: смена одного hash документа не перезагружает.
  await page.goto('/favicon.ico');
  await page.evaluate(({ token, userId, pid, st }) => {
    localStorage.setItem('cc_token', token);
    localStorage.setItem('cc_user_id', userId);
    localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'features', statuses: st }));
  }, { token: TOKEN, userId: USER_ID, pid: PROJECT_ID, st: statuses });
  await page.goto(`/#/project/${PROJECT_ID}`);
  await page.reload();
  await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1000);
}

async function readGroups(page: Page): Promise<GroupFact[]> {
  return page.evaluate(() => {
    const out: GroupFact[] = [];
    for (const hdr of Array.from(document.querySelectorAll('[data-testid="feature-group-header"]'))) {
      const box = hdr.parentElement;
      if (!box) continue;
      const title = hdr.querySelector('[data-testid="feature-group-row1"] span[title]')?.getAttribute('title') ?? '';
      const keyMarkers = Array.from(box.querySelectorAll('[data-testid="chat-feature-role"]'))
        .filter(n => (n.textContent || '').includes('ключевой')).length;
      const cardCount = box.querySelectorAll('[data-testid="chat-row-avatar"]').length;
      out.push({ title, keyMarkers, cardCount, text: (box as HTMLElement).innerText.replace(/\s+/g, ' ').slice(0, 260) });
    }
    return out;
  });
}

const pick = (groups: GroupFact[], title: string) => groups.find(g => g.title === title) ?? null;

test('диагностика: статус «Готово» и окно монтажа прячут ключевой чат в группе', async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 900 });

  // Фаза A — как у пользователя: дефолтные статусы.
  await applyFilters(page, ['active', 'waiting', 'error']);
  const a = await readGroups(page);
  const aIn = pick(a, T_DONE_IN_WINDOW);
  const aOut = pick(a, T_DONE_OUT_WINDOW);
  // Снимок самой группы-нарушителя: заголовок + «Ключевой чат» + «ещё N», карточки нет.
  async function shotGroup(substr: string, file: string): Promise<void> {
    const hdr = page.locator('[data-testid="feature-group-header"]').filter({ hasText: substr }).first();
    if (!(await hdr.count())) return;
    await hdr.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await hdr.locator('xpath=..').screenshot({ path: path.join(OUT, file) });
  }
  await shotGroup('Ускорение сборок, волна 3', 'diag-A-group-atom.png');
  await shotGroup('Усилие рассуждения', 'diag-A-group-effort.png');
  // Раскрываем группу «Усилие»: если причина — окно монтажа, ключ не появится и раскрытым
  // (свёрнутость управляет только exposedIds, а mountNodes режет по тому же окну).
  const effortHeader = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'Усилие рассуждения' }).first();
  await effortHeader.locator('[data-testid="feature-group-chevron"]').click();
  await page.waitForTimeout(400);
  const aExpanded = pick(await readGroups(page), T_DONE_OUT_WINDOW);
  await shotGroup('Усилие рассуждения', 'diag-A-group-effort-expanded.png');
  await page.screenshot({ path: path.join(OUT, 'diag-A-default.png'), fullPage: false });

  // Фаза B — добавляем «Готово»: done-чаты входят в filteredSessions.
  await applyFilters(page, ['active', 'waiting', 'error', 'done']);
  const b = await readGroups(page);
  const bIn = pick(b, T_DONE_IN_WINDOW);
  const bOut = pick(b, T_DONE_OUT_WINDOW);
  const inWorkB = page.locator('[data-testid="feature-section-title"]', { hasText: 'В работе' });
  if (await inWorkB.count()) { await inWorkB.first().scrollIntoViewIfNeeded(); await page.waitForTimeout(300); }
  await page.screenshot({ path: path.join(OUT, 'diag-B-with-done.png'), fullPage: false });

  // Фаза C — расширяем окно монтажа кнопкой «Показать ещё», пока «Усилие» не появится.
  let c = b;
  let cOut = bOut;
  let clicks = 0;
  for (; clicks < 18; clicks++) {
    if (cOut && cOut.keyMarkers > 0) break;
    const more = page.getByRole('button', { name: /Показать ещё/ });
    if (!(await more.count())) break;
    await more.first().scrollIntoViewIfNeeded();
    await more.first().click();
    await page.waitForTimeout(350);
    c = await readGroups(page);
    cOut = pick(c, T_DONE_OUT_WINDOW);
  }
  const cIn = pick(c, T_DONE_IN_WINDOW);
  await page.screenshot({ path: path.join(OUT, 'diag-C-window-widened.png'), fullPage: false });
  // Те же группы после расширения окна: карточка ключевого чата на месте.
  await shotGroup('Ускорение сборок, волна 3', 'diag-C-group-atom.png');
  await shotGroup('Усилие рассуждения', 'diag-C-group-effort.png');

  const payload = {
    phaseA_default: { inWindow: aIn, outWindow: aOut, outWindowExpanded: aExpanded },
    phaseB_withDone: { inWindow: bIn, outWindow: bOut },
    phaseC_windowWidened: { clicks, inWindow: cIn, outWindow: cOut },
    conclusion: {
      // После фикса 0fa63f43 (f6b189dcd) ключевой чат виден в каждой фазе:
      // дефолтный фильтр, раскрытая группа, окно монтажа.
      defaultHidesDoneKey: !!aIn && aIn.keyMarkers === 0 && !!aOut && aOut.keyMarkers === 0,
      expandedStillHidesKey: !!aExpanded && aExpanded.keyMarkers === 0,
      doneChipBringsInWindowKey: !!bIn && bIn.keyMarkers > 0,
      windowHidesOutKey: !!bOut && bOut.keyMarkers === 0,
      windowWidenedShowsKey: !!cOut && cOut.keyMarkers > 0,
      defaultShowsKey: !!aIn && aIn.keyMarkers > 0 && !!aOut && aOut.keyMarkers > 0,
      expandedShowsKey: !!aExpanded && aExpanded.keyMarkers > 0,
    },
  };
  writeFileSync(path.join(OUT, 'diag-report.json'), JSON.stringify(payload, null, 2));

  expect(payload.phaseA_default.inWindow, 'группа «Ускорение» отрисована').not.toBeNull();
  expect(payload.phaseA_default.outWindow, 'группа «Усилие» отрисована').not.toBeNull();
  // Регресс-гард: ключ с чипом «Готово» виден под группой без доп. фильтров
  // и без раскрытия — и в свёрнутом виде, и после раскрытия группы.
  expect(payload.conclusion.defaultShowsKey, 'дефолтный фильтр прячет done-ключи').toBeTruthy();
  expect(payload.conclusion.expandedShowsKey, 'раскрытая группа прячет ключ').toBeTruthy();
});
