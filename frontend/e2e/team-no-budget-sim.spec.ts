// B1 (фича «Снять бюджетные лимиты», 12.12.2026): бюджет итерации убран из интерфейса.
// На симуляции #/team-plan-sim при 360 и 1280 px карточка плана и бейдж режима видны
// БЕЗ предупреждений о расходе (ни слова «бюджет», ни «осталось»), и документ не
// имеет горизонтального переполнения. Гоняется против VITE DEV-СЕРВЕРА (страница
// симуляции существует только в dev):
//   cd frontend; npm run dev
//   npx playwright test e2e/team-no-budget-sim.spec.ts --config playwright.config.ts
// с PLAYWRIGHT_BASE_URL=http://localhost:5173. Авторизация не нужна — страница
// живёт вне навигации хаба.
import { test, expect } from '@playwright/test';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5173';

for (const width of [360, 1280]) {
  test(`ширина ${width} px: план и бейдж без предупреждений о расходе, без переполнения`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${BASE}/#/team-plan-sim`);

    // Включаем режим (появляется бейдж) и показываем карточку плана
    await page.getByTestId('sim-start-planning').click();
    await page.getByTestId('sim-plan-ready').click();
    await expect(page.getByTestId('sim-plan-card')).toBeVisible();
    await expect(page.getByTestId('sim-badge')).toBeVisible();

    // Предупреждений о расходе нет: ни в бейдже, ни в теле страницы
    await expect(page.getByTestId('sim-badge')).not.toContainText(/бюджет/i);
    const body = (await page.textContent('body')) ?? '';
    expect(body).not.toMatch(/бюджет/i);
    expect(body).not.toMatch(/осталось/);

    // Горизонтальное переполнение документа — 0
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
}