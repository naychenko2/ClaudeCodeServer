// B1 (фича «Снять бюджетные лимиты», 12.12.2026): бюджет итерации убран из интерфейса.
// На симуляции #/team-plan-sim при 360 и 1280 px карточка плана, бейдж режима и его
// РАСКРЫТЫЙ поповер видны без предупреждений о расходе (ни слова «бюджет», ни
// «осталось» в их видимом тексте), и документ не имеет горизонтального переполнения
// (scrollWidth − clientWidth = 0). Поповер в замере с доработки ревью 36eacca2
// (канд.5): без раскрытия регрессия «строка расхода вернулась в поповер» не ловится
// Стенд — автономная фикстура: этот спеку поднимает приложение ИЗ ТЕКУЩЕГО ДЕРЕВА
// через import('vite').createServer с его vite.config.ts на 127.0.0.1, port: 0
// (свободный порт выбирает ОС, фактический URL берётся у сервера) и закрывает в
// afterAll. Общий playwright.config.ts не меняется, фоновых процессов нет:
//   npx playwright test e2e/team-no-budget-sim.spec.ts --config playwright.config.ts
// (webServer общего конфига — только статика cli-tui, симулятор не обслуживает).
import { test, expect } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { fileURLToPath } from 'node:url';

let vite: ViteDevServer;
let base = '';

test.beforeAll(async () => {
  // root = frontend текущего дерева (спека лежит в frontend/e2e)
  vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, open: false },
    logLevel: 'error',
  });
  await vite.listen();
  const url = vite.resolvedUrls?.local[0];
  if (!url) throw new Error('vite не сообщил фактический URL');
  base = url;
});

test.afterAll(async () => {
  await vite?.close();
});

// Замеры для каждой ширины: предупреждения считаем в ВИДИМОМ тексте карточки плана
// и бейджа (не по всему документу), переполнение — scrollWidth − clientWidth
for (const width of [360, 1280]) {
  test(`ширина ${width} px: план и бейдж без предупреждений, переполнение документа 0 px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/#/team-plan-sim`);

    // Включаем режим (появляется бейдж из state.teamImplement) и карточку плана.
    // Testid кнопок — sim-<label> из SimButton (TeamPlanSimPage)
    await page.getByTestId('sim-start-planning').click();
    await page.getByTestId('sim-plan-ready').click();
    const plan = page.getByTestId('sim-plan-card');
    const badge = page.getByTestId('sim-badge');
    await expect(plan).toBeVisible();
    await expect(badge).toBeVisible();

    // Видимый текст именно плана и бейджа — предупреждений о расходе нет
    const planText = (await plan.textContent()) ?? '';
    const badgeText = (await badge.textContent()) ?? '';
    const countWarnings = (s: string): number => (s.match(/бюджет|осталось/gi) ?? []).length;
    const planWarnings = countWarnings(planText);
    const badgeWarnings = countWarnings(badgeText);

    // РАСКРЫТЫЙ поповер бейджа (ревью 36eacca2, канд.5): регрессия «строка расхода
    // вернулась в поповер» на закрытом поповере не ловится — её текста в DOM нет
    // вовсе. Клик по кнопке бейджа (первая кнопка внутри sim-badge; вторая — чип «Авто»);
    // поповер — портал в body: на 360 это MobileSheet, на 1280 — карточка Menu.
    // Контейнер ищем по строке «Выключить режим» (есть в обеих ветках): поднимаемся
    // от самого вложенного элемента с этим текстом до прямого ребёнка body
    await badge.locator('button').first().click();
    await expect(page.getByText('Выключить режим')).toBeVisible();
    const popoverText = await page.evaluate(() => {
      const matches = [...document.querySelectorAll('body *')]
        .filter(n => n.textContent?.includes('Выключить режим'));
      const leaf = matches[matches.length - 1];
      let n: Element | null = leaf ?? null;
      while (n && n.parentElement && n.parentElement !== document.body) n = n.parentElement;
      return n?.textContent ?? '';
    });
    const popoverWarnings = countWarnings(popoverText);

    // Горизонтальное переполнение документа
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );

    // Цифры в отчёт прогона
    console.log(`[team-no-budget-sim] ${width}px: план — ${planWarnings} предупреждений, ` +
      `бейдж — ${badgeWarnings} предупреждений, поповер — ${popoverWarnings} предупреждений, ` +
      `переполнение документа — ${overflow}px`);

    expect(planWarnings).toBe(0);
    expect(badgeWarnings).toBe(0);
    expect(popoverWarnings).toBe(0);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}