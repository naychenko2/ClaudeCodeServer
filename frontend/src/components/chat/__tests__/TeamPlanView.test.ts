// Карточка плана «Командной реализации»: блок «Замысел», ссылка на файл полного плана
// (решение владельца 2026-08-02, docs/architecture/team-implement-mode.md) и переключатель
// «Текстом/Схемой». Рендерим статикой через react-dom/server —
// как соседние TeamEscalationView.test/ToolUseView.test.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChatItem, TeamPlan } from '../../../types';
import { TeamPlanView } from '../TeamPlanView';
import { ChatOpenFileContext, TeamPlanContext } from '../contexts';

type PlanItem = Extract<ChatItem, { kind: 'team_plan' }>;

function plan(over: Partial<TeamPlan> = {}): TeamPlan {
  return {
    id: 'plan1', request: 'экспорт трат', summary: 'Экспорт трат в XLSX',
    createdAt: '2026-08-02T10:00:00Z', waveCount: 1, executorCount: 1,
    subtasks: [{
      id: 'st1', title: 'Эндпоинт экспорта', goal: '', executorPersonaId: 'p1',
      executorRationale: 'Бэкенд — его зона', files: ['Controllers/SpendController.cs'],
      wave: 1, doneCriteria: '',
    }],
    version: 1, assumptions: [], changes: [],
    ...over,
  };
}

function card(over: Partial<TeamPlan> = {}, extra: Partial<PlanItem> = {}): PlanItem {
  return { kind: 'team_plan', planId: 'plan1', plan: plan(over), resolved: false, approved: null, ...extra };
}

const render = (item: PlanItem, onOpenFile: ((path: string) => void) | null = () => {},
  props: { initialSchemeView?: 'text' | 'scheme' } = {}) =>
  renderToStaticMarkup(
    createElement(ChatOpenFileContext.Provider, { value: onOpenFile },
      createElement(TeamPlanView, { item, online: true, ...props })));

// Рендер карточки на подтверждении с подложенным TeamPlanContext: ctx не-null
// триггерит canAct=true и выводит кнопки «на подтверждении» (та же ветка, что в проде).
// Бюджет итерации снят (фича «Снять бюджетные лимиты», 12.12.2026) — контекст
// больше не несёт поля budget
function renderWithCtx(autoWaves = false) {
  const ctx: import('../contexts').TeamPlanChatContext = {
    autoWaves, waveNumber: 0, planCardId: 'plan1',
    executorPersonaIds: [],
    onRespond: () => {},
  };
  return renderToStaticMarkup(
    createElement(ChatOpenFileContext.Provider, { value: () => {} },
      createElement(TeamPlanContext.Provider, { value: ctx },
        createElement(TeamPlanView, { item: card(), online: true }))));
}

describe('TeamPlanView — блок «Замысел» и ссылка на полный план', () => {
  it('без intent и planFilePath — ни блока, ни ссылки нет', () => {
    const html = render(card());
    expect(html).not.toContain('Замысел');
    expect(html).not.toContain('Полный план');
  });

  it('intent непустой — блок «Замысел» с текстом рендерится над списком под-задач', () => {
    const html = render(card({ intent: 'Идём через SafeJoin, авторизацию не трогаем.' }));
    expect(html).toContain('Замысел');
    expect(html).toContain('Идём через SafeJoin, авторизацию не трогаем.');
  });

  it('planFilePath задан — строка-ссылка показывает хвост пути (полный путь — в title)', () => {
    const html = render(card({ planFilePath: 'docs/plans/team/abc123/plan-v1.md' }));
    expect(html).toContain('Полный план');
    expect(html).toContain('>plan-v1.md<');
    expect(html).toContain('title="Открыть docs/plans/team/abc123/plan-v1.md"');
  });

  it('planFilePath: null — строки нет, карточка не падает', () => {
    const html = render(card({ planFilePath: null }));
    expect(html).not.toContain('Полный план');
  });

  it('без обработчика открытия файла (onOpenFile отсутствует) — ссылка не рендерится', () => {
    const html = render(card({ planFilePath: 'docs/plans/team/abc123/plan-v1.md' }), null);
    expect(html).not.toContain('Полный план');
  });

  it('свёрнутая (resolved) карточка запущенного плана — ссылка всё равно работает', () => {
    const html = render(card(
      { planFilePath: 'docs/plans/team/abc123/plan-v1.md' },
      { resolved: true, approved: true },
    ));
    expect(html).toContain('Полный план');
    expect(html).toContain('plan-v1.md');
  });

  // Прод-баг (Вера, 2026-08-03): «Замысел» не показывался в развёрнутой карточке ПОСЛЕ
  // старта волны (resolved && approved) — прошлый тест этой ветки проверял только ссылку
  // на файл, без intent, и дефект прошёл мимо. Обе вещи должны рендериться вместе.
  it('запущенный план (resolved && approved) с intent — «Замысел» рендерится рядом со ссылкой на файл', () => {
    const html = render(card(
      { intent: 'Идём через SafeJoin, авторизацию не трогаем.', planFilePath: 'docs/plans/team/abc123/plan-v1.md' },
      { resolved: true, approved: true },
    ));
    expect(html).toContain('Замысел');
    expect(html).toContain('Идём через SafeJoin, авторизацию не трогаем.');
    expect(html).toContain('Полный план');
    expect(html).toContain('plan-v1.md');
  });

  it('отменённый план — ссылка тоже рендерится', () => {
    const html = render(card(
      { planFilePath: 'docs/plans/team/abc123/plan-v1.md' },
      { resolved: true, approved: false },
    ));
    expect(html).toContain('Полный план');
    expect(html).toContain('plan-v1.md');
  });

  // Правка плана человеком («Изменить план») гасит старую карточку не как отменённую,
  // а как заменённую версией vN — иначе выглядит будто план отменили, хотя правка принята
  it('карточка с supersededBy показывает «заменена версией vN», а не «план отменён»', () => {
    const html = render(card({}, { resolved: true, approved: false, supersededBy: 2 }));
    expect(html).toContain('заменена');
    expect(html).toContain('v2');
    expect(html).not.toContain('План отменён');
  });

  it('resolved/approved=false без supersededBy — по-прежнему «план отменён»', () => {
    const html = render(card({}, { resolved: true, approved: false }));
    expect(html).toContain('План отменён');
  });

  // SA3 (п. 3): решение по плану пришло через REST (StageResultCard, stage-decision) —
  // сервер гасит карточку переизданием team_plan с resolved=true, approved=true
  // (TeamDecisionService.ContinueAfterPlanApprovedCoreAsync). Вторая карточка плана в
  // чате обязана показаться РЕШЁННОЙ: без кнопки «Запустить» и без плашки
  // «на подтверждении» — повторное согласование той же версии не предлагают.
  it('карточка, решённая через REST (resolved && approved) — показана решённой, без «Запустить»', () => {
    const html = render(card({}, { resolved: true, approved: true }));
    expect(html).toContain('План запущен');
    expect(html).not.toContain('Запустить');
    expect(html).not.toContain('Изменить план');
    expect(html).not.toContain('на подтверждении');
  });
});

// Переключатель «Текстом/Схемой»: схема детерминированная,
// без модели и без кнопки «Собрать схему» — вид доступен сразу. Клик в статик-рендере
// не воспроизвести, поэтому стартовый вид задаётся initialSchemeView (тот же приём,
// что initialView у TeamPlanScheme).
describe('TeamPlanView — переключатель «Текстом/Схемой»', () => {
  it('сегмент есть, дефолтный вид «Текстом»', () => {
    const html = render(card());
    expect(html).toContain('Текстом');
    expect(html).toContain('Схемой');
    // Дефолт — текст: под-задачи списком по волнам, «суть» схемы не рендерится
    expect(html).toContain('Волна 1');
    expect(html).toContain('Эндпоинт экспорта');
    expect(html).not.toContain('командная реализация');
  });

  it('вид «Схемой» — детерминированная схема вместо текстового тела', () => {
    const html = render(card(), () => {}, { initialSchemeView: 'scheme' });
    // Крошка «Суть», жанр-пилюля и сводка планировщика — каркас схемы на месте…
    expect(html).toContain('Суть');
    expect(html).toContain('командная реализация');
    expect(html).toContain('Экспорт трат в XLSX');
    // …а текстовое тело (под-задачи списком по волнам) не рендерится
    expect(html).not.toContain('Волна 1');
  });

  it('resolved-карточка (план запущен) — сегмента нет', () => {
    const html = render(card({}, { resolved: true, approved: true }));
    expect(html).not.toContain('Текстом');
    expect(html).not.toContain('Схемой');
  });
});

// Кнопки подтверждения на «на подтверждении»: с TeamPlanContext (canAct=true) —
// «Запустить»/«Изменить план»/«Отменить» видны; без контекста (read-only) — неактивны.
// Бюджет итерации снят (фича «Снять бюджетные лимиты», 12.12.2026): карточка плана
// больше не рисует плашку «план сверх остатка» — в рендере нет ни строки про бюджет,
// ни обещаний «поднимутся». Подтверждение плана и авто-волны — прежние состояния
describe('TeamPlanView — подтверждение плана без бюджета', () => {
  it('с ctx: кнопки «Запустить»/«Изменить план»/«Отменить» видны, бюджетных строк нет', () => {
    const html = renderWithCtx();
    expect(html).toContain('Запустить');
    expect(html).toContain('Изменить план');
    expect(html).toContain('Отменить');
    expect(html).not.toContain('бюджет');
    expect(html).not.toContain('осталось');
    expect(html).not.toContain('поднимется');
  });

  it('read-only (без ctx): карточка видна, но строк про расход бюджета нет', () => {
    const html = render(card());
    expect(html).toContain('на подтверждении');
    expect(html).not.toContain('бюджет');
    expect(html).not.toContain('осталось');
  });

  it('autoWaves: подпись про последующие волны — без «исчерпания бюджета»', () => {
    const html = renderWithCtx(true);
    expect(html).toContain('вмешаемся только при проблеме');
    expect(html).not.toContain('исчерпании бюджета');
  });

});

// 3F (разрез «требования фичи и сходимость» §2.3, шаг 3A): предупреждение о
// непокрытых требованиях на карточке плана — ПЕРЕД «Запустить». Статические
// проверки текста, позиции и доступности кнопки; клик и смену версии покрывает
// TeamPlanView.coverage.test.ts (fakeDom — там воспроизводится reactProps onClick).
describe('TeamPlanView — 3F: непокрытые требования', () => {
  // Карточка на подтверждении с TeamPlanContext: canAct=true — кнопка «Запустить»
  // в доступном состоянии (та же ветка, что в проде)
  const renderConfirm = (planOver: Partial<TeamPlan>): string => {
    const ctx: import('../contexts').TeamPlanChatContext = {
      autoWaves: false, waveNumber: 0, planCardId: 'plan1',
      executorPersonaIds: [], onRespond: () => {},
    };
    const html = renderToStaticMarkup(
      createElement(ChatOpenFileContext.Provider, { value: () => {} },
        createElement(TeamPlanContext.Provider, { value: ctx },
          createElement(TeamPlanView, { item: card(planOver), online: true }))));
    // SSR-разделители соседних текстовых выражений (<!-- -->) не должны мешать
    // проверке подстроки — снимаем комментарии
    return html.replace(/<!--[\s\S]*?-->/g, '');
  };

  it('[R2, R3] — точная строка ПЕРЕД «Запустить»; кнопка не заблокирована', () => {
    const html = renderConfirm({ uncoveredRequirementIds: ['R2', 'R3'] });
    expect(html).toContain('Нет шага для требований: R2, R3');
    const noticeAt = html.indexOf('Нет шага для требований: R2, R3');
    const runAt = html.indexOf('Запустить');
    expect(runAt, 'кнопка «Запустить» на месте').toBeGreaterThan(-1);
    expect(noticeAt, 'предупреждение стоит перед кнопкой').toBeLessThan(runAt);
    // Доступность кнопки не меняется предупреждением: тег «Запустить» без disabled
    const tagStart = html.lastIndexOf('<button', runAt);
    const tag = html.slice(tagStart, html.indexOf('>', tagStart));
    expect(tag).not.toContain('disabled');
  });

  it('[] — полное покрытие: плашки нет, карточка прежняя', () => {
    const html = renderConfirm({ uncoveredRequirementIds: [] });
    expect(html).not.toContain('Нет шага');
    expect(html).toContain('Запустить');
  });

  it('поля нет (легаси-ответ без 3A) — плашки нет, карточка прежняя', () => {
    const html = renderConfirm({});
    expect(html).not.toContain('Нет шага');
    expect(html).toContain('Запустить');
  });

  it('один непокрытый id — единственное число; кнопка на месте', () => {
    const html = renderConfirm({ uncoveredRequirementIds: ['R5'] });
    expect(html).toContain('Нет шага для требования: R5');
    expect(html).toContain('Запустить');
  });

  it('порядок — как вернул сервер: [R3, R2] печатается без пересортировки', () => {
    const html = renderConfirm({ uncoveredRequirementIds: ['R3', 'R2'] });
    expect(html).toContain('Нет шага для требований: R3, R2');
    expect(html).not.toContain('R2, R3');
  });

  it('текст — только об отсутствии связи: без «проверено» и утверждений о выполнении', () => {
    const html = renderConfirm({ uncoveredRequirementIds: ['R2', 'R3'] });
    expect(html).not.toContain('проверено');
    expect(html).not.toContain('выполнено');
    expect(html).not.toContain('выполнены');
  });
});
