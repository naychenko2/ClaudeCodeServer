// Плашка «Ветка от …» (kind='branched_from'): дефект после удаления оригинала —
// плашка оставалась кликабельной ссылкой, клик по битой ссылке менял URL-хеш
// на несуществующий чат молча. Регрессия: при наличии availableChatIds и
// отсутствии id оригинала в нём — плашка деградирует в обычный текст, без
// <a> и без onClick. Тест рендерит только эту ветку через контекст-обвязку,
// нужную ChatItemView (его JSX-дерево использует несколько контекстов ленты).
import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Мобильная раскладка — управляемый флаг (образец TodoPlanCard.test.ts). По умолчанию
// false: все прежние кейсы этого файла видят десктоп, как раньше
const { mobileFlag } = vi.hoisted(() => ({ mobileFlag: { value: false } }));
vi.mock('../../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => mobileFlag.value };
});
import type { ChatItem, Project } from '../../../types';
import { setAllFlags } from '../../../lib/featureFlags';
import type { FeatureRun } from '../../../types/featureRun';
import { ChatItemView, shouldHideAbortBanner } from '../ChatItemView';
import { C, FONT, FS } from '../../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { Cpu } from 'lucide-react';
import {
  ChatProjectContext, ChatTreePathContext, ChatSessionContext, PersonaContext,
  SpeakingItemContext, AssistantNameContext,
} from '../contexts';
import { __test } from '../../../lib/featureRuns';
import { noteProject, resetDeviceAgentForTests } from '../../../lib/deviceAgent';
import { findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom } from './fakeDom';

// Минимальный элемент нужного kind. Нам интересно только поведение плашки «Ветка от …»
function branchedFrom(sourceSessionId: string, sourceName = 'Старый чат'): ChatItem {
  return {
    kind: 'branched_from',
    sourceSessionId,
    sourceName,
  };
}

// Обвязка провайдерами — без них useContext в ChatItemView вылетит на рендере.
// Все используемые ChatItemView контексты даём null/дефолтом: наш item не зависит
// ни от project, ни от persona, ни от session, и реагирует только на
// availableChatIds + логику case 'branched_from'. on* — noop'ы, чтобы memo
// не ругался на неопределённые функции (ChatItemView требует их в типах).
// extra — дополнительные ПРОПЫ компонента (не item): H5F передаёт так
// turnBoundaryKind для кейса «плашка + разделитель worktree»
function renderItem(item: ChatItem, availableChatIds?: Set<string>, extra?: Record<string, unknown>): string {
  const noop = () => {};
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: null },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: null },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item,
                index: 0,
                online: true,
                onToggleThinking: noop,
                onAllowPermission: noop,
                onDenyPermission: noop,
                onAllowAlways: noop,
                onAnswerQuestion: noop,
                onRespondPlan: noop,
                onSwitchMode: noop,
                onRetry: noop,
                onInterrupt: noop,
                availableChatIds,
                ...(extra ?? {}),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

// П.31: десктоп (project задан) — href «Ветка от …» project-scoped: #/project/{pid}/chat/{id},
// не глобальный #/chats/{id}. availableChatIds наполнен → плашка кликабельна.
function renderItemDesktop(item: ChatItem, availableChatIds: Set<string>, projectId: string): string {
  const noop = () => {};
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: { id: projectId, rootPath: `/tmp/${projectId}` } },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: null },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item,
                index: 0,
                online: true,
                onToggleThinking: noop,
                onAllowPermission: noop,
                onDenyPermission: noop,
                onAllowAlways: noop,
                onAnswerQuestion: noop,
                onRespondPlan: noop,
                onSwitchMode: noop,
                onRetry: noop,
                onInterrupt: noop,
                availableChatIds,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

describe('ChatItemView — плашка «Ветка от …»', () => {
  // Регрессия кейса: id оригинала есть в availableChatIds — кликабельная ссылка
  it('оригинал жив: рендерит ссылку с href на чат оригинала', () => {
    const html = renderItem(branchedFrom('src-1'), new Set(['src-1']));
    expect(html).toContain('Ветка от Старый чат');
    expect(html).toContain('href="#/chats/src-1"');
    // Клик по ссылке в нашем рендере не выполнится (статический маркап),
    // но важно, что элемент именно <a>, а не <span>
    expect(html).toMatch(/<a[^>]*href="#\/chats\/src-1"/);
  });

  // Регрессия кейса из задачи: оригинал удалён, его id нет в availableChatIds —
  // плашка деградирует в <span>, без href, без клика
  it('оригинал удалён: рендер без <a> и без href — обычная плашка-текст', () => {
    const html = renderItem(branchedFrom('src-1'), new Set(['другой-чат']));
    expect(html).toContain('Ветка от Старый чат');
    // Битой ссылки нет
    expect(html).not.toContain('href="#/chats/src-1"');
    // Обёртка плашки — <span> с title про удалённый оригинал, а не <a>.
    // (Статический маркап сериализует SVG с вложенными circle/path, поэтому
    // матчим по атрибуту title у открывающего тега, а не по точному внутреннему дереву)
    expect(html).toMatch(/<span\s[^>]*title="Оригинал удалён:[^"]*"/);
    // Подсказка для пользователя: оригинал удалён
    expect(html).toContain('Оригинал удалён: Старый чат');
  });

  // Обратная совместимость: availableChatIds не передан — fallback к ссылке
  it('availableChatIds не передан: ссылка рендерится как раньше', () => {
    const html = renderItem(branchedFrom('src-1'));
    expect(html).toContain('href="#/chats/src-1"');
    expect(html).toMatch(/<a[^>]*href="#\/chats\/src-1"/);
  });

  // Граничный кейс: Set пустой (загрузка ещё не пришла) — все плашки текстовые.
  // Это согласуется с «Set учит «ещё не знаем» = всё деградирует»
  it('availableChatIds — пустой Set: плашка текстовая', () => {
    const html = renderItem(branchedFrom('src-1'), new Set());
    expect(html).not.toContain('href="#/chats/src-1"');
    expect(html).toContain('Оригинал удалён');
  });

  // П.31: десктоп (project задан) — «Ветка от …» кликабельна, когда availableChatIds
  // наполнен: href project-scoped (#/project/{pid}/chat/{id}), не глобальный #/chats/{id}.
  it('десктоп (project задан): оригинал жив — кликабельная ссылка с project-scoped href', () => {
    const html = renderItemDesktop(branchedFrom('src-1'), new Set(['src-1']), 'p1');
    expect(html).toContain('Ветка от Старый чат');
    expect(html).toMatch(/<a[^>]*href="#\/project\/p1\/chat\/src-1"/);
  });

  // П.31 (грань): десктоп, но оригинал удалён (id не в availableChatIds) — даже в
  // project-контексте плашка деградирует в текст, project-scoped ссылки нет.
  it('десктоп (project задан): оригинал удалён — текст, без project-scoped href', () => {
    const html = renderItemDesktop(branchedFrom('src-1'), new Set(['другой']), 'p1');
    expect(html).toContain('Ветка от Старый чат');
    expect(html).not.toContain('href="#/project/p1/chat/src-1"');
  });
});

// Карточка плана: решение Андрея 23.10 — в чате с фичей живой карточки нет вовсе (статус
// даёт баннер), в ленте остаются только снимки прошлых планов. Без фич — поведение прежнее:
// текущая — полный чек-лист, прошлые — снимок.
// Мутация: вернуть живую короткую строку для чата с фичей → тест «живой карточки нет» краснеет.
type ToolItem = Extract<ChatItem, { kind: 'tool_use' }>;

function renderTodoPlan(isCurrentPlan: boolean, sessionId: string): string {
  const noop = () => {};
  const item: ToolItem = {
    kind: 'tool_use',
    id: 'tw1',
    name: 'TodoWrite',
    input: { todos: [{ content: 'Шаг 1', status: 'pending' }] },
    result: null,
  };
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: null },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: sessionId },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item,
                index: 0,
                online: true,
                isCurrentPlan,
                onToggleThinking: noop,
                onAllowPermission: noop,
                onDenyPermission: noop,
                onAllowAlways: noop,
                onAnswerQuestion: noop,
                onRespondPlan: noop,
                onSwitchMode: noop,
                onRetry: noop,
                onInterrupt: noop,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

// Минимальный агрегат фичи (эпик + пустой конвейер) — для стора Ф1.
function featureRun(): FeatureRun {
  return {
    featureId: 'epic-1',
    epic: { id: 'epic-1', title: 'Пульт куратора', worktreeBranch: 'feat/curator-console' },
    steps: [],
    reviews: [],
    qa: [],
    final: null,
    merge: null,
    awaitingHumanSince: null,
    awaitingHumanReason: null,
    verdicts: { accepted: 2, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
    progress: 1,
    ready: true,
  };
}

describe('TodoPlanView — живое тело только на текущей карточке плана', () => {
  const sid = 'plan-s1';

  it('не-текущая карточка (есть фичи) — снимок есть, без переключателя', () => {
    __test.reset();
    __test.setRuns(sid, [featureRun()]);
    const html = renderTodoPlan(false, sid);
    // Снимок: заголовок «План хода», пометка «снимок», переключателя режима нет.
    expect(html).toContain('План хода');
    expect(html).toContain('снимок');
    expect(html).not.toContain('Исполнение фичи');
  });

  // Решение Андрея 23.10: в чате с фичей живая карточка «План хода» не рендерится вовсе —
  // статус и сигналы даёт баннер. Мутация: вернуть живую ветку → этот тест краснеет.
  it('текущая карточка (есть фичи) — живой карточки нет вовсе', () => {
    __test.reset();
    __test.setRuns(sid, [featureRun()]);
    const html = renderTodoPlan(true, sid);
    expect(html, 'карточка «План хода» не рисуется').not.toContain('План хода');
    expect(html).not.toContain('Подробнее');
  });

  // Минор Р2 (Глеб): текущая карточка БЕЗ фич (runs=[]) — переключатель не рендерится,
  // разметка прежняя: заголовок «План хода», без «Исполнение фичи».
  it('текущая карточка (runs=[]) — без «Исполнение фичи», заголовок «План хода»', () => {
    __test.reset();
    __test.setRuns(sid, []);
    const html = renderTodoPlan(true, sid);
    expect(html).not.toContain('Исполнение фичи');
    expect(html).toContain('План хода');
  });
});

// === Ветка tool_use: tasks_create → строка инструмента (не карточка); tasks_run_executor → карточка ===
// Задачи создаются заранее (все шаги фичи сразу в todo) — карточка «Задача создана» на каждом
// tasks_create засоряла ленту. Теперь: tasks_create → обычная строка инструмента; карточка
// появляется, когда задача отдана в исполнение (tasks_run_executor, добор полной задачи по id).
describe('ChatItemView — ветка tool_use: tasks_create / tasks_run_executor', () => {
  function toolItem(name: string, over: Partial<Extract<ChatItem, { kind: 'tool_use' }>> = {}): ChatItem {
    return { kind: 'tool_use', id: 't1', name, input: {}, result: undefined, ...over } as ChatItem;
  }

  it('tasks_create → строка инструмента, БЕЗ карточки «Задача создана»', () => {
    const html = renderItem(toolItem('mcp__tasks__tasks_create', { input: { title: 'Шаг D1' }, result: '{"id":"task-1","title":"Шаг D1"}' }));
    expect(html, 'карточка «Задача создана» не рисуется').not.toContain('Задача создана');
    expect(html, 'строка инструмента рисуется (имя tools · tasks_create, не пустота)').toContain('tasks_create');
  });

  it('tasks_run_executor → SSR: карточки нет (задача ещё не доборена) — строка инструмента, не падение', () => {
    const html = renderItem(toolItem('mcp__tasks__tasks_run_executor', { input: { taskId: 'task-1' }, result: '{"id":"task-1","title":"Шаг D1","status":"inProgress"}' }));
    // SSR: useEffect ещё не отработал, задача не доборена → TaskRunExecutorView показывает строку
    // инструмента (не карточку). Карточка по доборенной задаче — покрыто TaskCreatedView.test.ts (async).
    expect(html, 'SSR: карточки нет (задача не доборена)').not.toContain('Задача создана');
    expect(html, 'строка инструмента рисуется').toContain('tasks_run_executor');
  });
});
describe('ChatItemView — work_loop_stopped: server_restart', () => {
  const text = 'Сервер был перезапущен — продолжаю ход с того же места';

  it('server_restart — инфо-пилюля с текстом сервера, без кнопок', () => {
    const html = renderItem({ kind: 'work_loop_stopped', reason: 'server_restart', text });
    expect(html).toContain(text);
    expect(html, 'инфо-токены').toContain('var(--c-info-bg)');
    expect(html, 'рамка и текст — инфо-цвет').toContain('var(--c-info)');
    expect(html, 'кнопок нет').not.toContain('<button');
  });

  it('team_restart остаётся нейтральной пилюлей', () => {
    const html = renderItem({ kind: 'work_loop_stopped', reason: 'team_restart', text: 'Перезапуск штаба' });
    expect(html).toContain('Перезапуск штаба');
    expect(html).not.toContain('var(--c-info-bg)');
  });
});

// Карточка авто-выбора маршрута (B2): ChatItemView обязан routing'ить её в свою карточку.
// Само содержимое и деградация полей — в FeatureWorkflowConfirmedCard.test.ts; здесь —
// что кейс в switch есть, карточка рисуется в ленте и не несёт действий.
describe('ChatItemView — feature_workflow_confirmed', () => {
  const wfItem = (): ChatItem => ({
    kind: 'feature_workflow_confirmed', featureId: 'f1', projectId: 'p1',
    featureTitle: 'Фича «Авто-выбор маршрута»', templateId: 'builtin-full-cycle',
    templateName: 'Полный цикл', skipped: ['design'], confirmationSource: 'model', timestamp: 1,
  });

  it('рендерит карточку: фича, шаблон, снятый этап, источник', () => {
    const html = renderItem(wfItem());
    expect(html).toContain('Фича «Авто-выбор маршрута»');
    expect(html).toContain('Полный цикл');
    expect(html).toContain('дизайн');
    expect(html).toContain('по предложению модели');
    expect(html, 'без кнопок: ни платного хода, ни автозапуска').not.toContain('<button');
  });

  it('нейтральные токены: bgSelected, не warning/info', () => {
    const html = renderItem(wfItem());
    expect(html).toContain('var(--c-bg-selected)');
    expect(html).not.toContain('var(--c-warning');
    expect(html).not.toContain('var(--c-info');
  });
});

// === Обрыв хода + авто-продолжение (server_restart): красный баннер избыточен ===
// Обрыв хода — это kind='error' (текст «Ход прервался… Отправьте ещё раз»); сразу за ним —
// карточка work_loop_stopped reason='server_restart' (синяя пилюля). Решение — по соседству
// записей, не по тексту: shouldHideAbortBanner. Мутация: убрать `if (hideAbortBanner) return
// null` в case 'error' → тест «баннер скрыт» краснеет.
type ErrorItem = Extract<ChatItem, { kind: 'error' }>;
type WorkLoopStoppedItem = Extract<ChatItem, { kind: 'work_loop_stopped' }>;

const ABORT_TEXT = 'Ход прервался: процесс агента остановлен сервером (перезапуск или восстановление чата). Отправьте сообщение ещё раз.';

function errorItem(): ErrorItem {
  return { kind: 'error', text: ABORT_TEXT, canRetry: true };
}
function serverRestartCard(): WorkLoopStoppedItem {
  return { kind: 'work_loop_stopped', reason: 'server_restart', text: 'Сервер был перезапущен — продолжаю ход с того же места' };
}

// Рендер одиночной error-записи с пропом hideAbortBanner (та же обвязка контекстами, что renderItem).
function renderErrorItem(hideAbortBanner: boolean): string {
  const noop = () => {};
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: null },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: null },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item: errorItem(),
                index: 0,
                online: true,
                hideAbortBanner,
                onToggleThinking: noop,
                onAllowPermission: noop,
                onDenyPermission: noop,
                onAllowAlways: noop,
                onAnswerQuestion: noop,
                onRespondPlan: noop,
                onSwitchMode: noop,
                onRetry: noop,
                onInterrupt: noop,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

describe('ChatItemView — обрыв хода + авто-продолжение (server_restart)', () => {
  it('shouldHideAbortBanner: обрыв + server_restart → скрыть', () => {
    expect(shouldHideAbortBanner(errorItem(), serverRestartCard())).toBe(true);
  });

  it('shouldHideAbortBanner: обрыв без соседа (конец ленты) → показать', () => {
    expect(shouldHideAbortBanner(errorItem(), undefined)).toBe(false);
  });

  it('shouldHideAbortBanner: обрыв + work_loop_stopped с другим reason → показать', () => {
    expect(shouldHideAbortBanner(errorItem(), { kind: 'work_loop_stopped', reason: 'team_restart', text: 'Перезапуск штаба' })).toBe(false);
  });

  it('shouldHideAbortBanner: обрыв + сосед не work_loop_stopped → показать', () => {
    expect(shouldHideAbortBanner(errorItem(), errorItem())).toBe(false);
  });

  // Мутация: убрать `if (hideAbortBanner) return null` в case 'error' → этот тест краснеет.
  it('обрыв + hideAbortBanner=true → баннера нет (синей пилюли достаточно)', () => {
    expect(renderErrorItem(true), 'красный баннер обрыва скрыт').not.toContain(ABORT_TEXT);
  });

  it('обрыв + hideAbortBanner=false → баннер на месте (подсказка «отправьте ещё раз» верна)', () => {
    expect(renderErrorItem(false), 'красный баннер обрыва показан').toContain(ABORT_TEXT);
  });
});

// === F-2: причина промаха кэша в подвале хода ===
// Мутация: убрать span «кэш не помог: …» в мета-строке case 'result' → первый тест
// краснеет; убрать проверку фич-флага → красный и негативный про флаг.
function renderMeta(item: ChatItem, isLastResult = true): string {
  const noop = () => {};
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: null },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: null },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item,
                index: 0,
                online: true,
                isLastResult,
                onToggleThinking: noop,
                onAllowPermission: noop,
                onDenyPermission: noop,
                onAllowAlways: noop,
                onAnswerQuestion: noop,
                onRespondPlan: noop,
                onSwitchMode: noop,
                onRetry: noop,
                onInterrupt: noop,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

// Успешный итог хода с сигналом кэша; missReason — из карты подписей lib/promptCache
const resultWithCache = (missReason: string): ChatItem => ({
  kind: 'result', subtype: 'success', durationMs: 1000, numTurns: 1,
  usage: { inputTokens: 1200, outputTokens: 300 },
  promptCache: { readTokens: 1000, writtenTokens: 500, anchorAtMs: Date.now(), ttl: '1h', missReason },
} as ChatItem);
// Ход без данных кэша (сторонний провайдер, локальный движок, старая история)
const plainResult = (): ChatItem => ({
  kind: 'result', subtype: 'success', durationMs: 1000, numTurns: 1,
  usage: { inputTokens: 1200, outputTokens: 300 },
} as ChatItem);

describe('ChatItemView — причина промаха кэша в подвале хода (F-2)', () => {
  afterEach(() => setAllFlags({}));

  it('флаг вкл, промах есть: «кэш не помог: смена модели» и в подсказке «это нормально»', () => {
    const html = renderMeta(resultWithCache('modelChanged'));
    expect(html, 'строка причины в подвале').toContain('кэш не помог: смена модели');
    expect(html, 'подтверждение пользы, не техники').toContain('Это нормально');
  });

  it('промаха нет (missReason none) — строки нет', () => {
    expect(renderMeta(resultWithCache('none'))).not.toContain('кэш');
  });

  it('данных кэша нет — строки нет (не-Claude провайдер)', () => {
    expect(renderMeta(plainResult())).not.toContain('кэш');
  });

  // Незнакомая причина (минор ревью F-2): в строке — человекочитательная «другая
  // причина», сырой кода — в подсказке (title).
  it('незнакомая причина: «другая причина» в строке, сырой код — в подсказке', () => {
    const html = renderMeta(resultWithCache('weirdReason'));
    expect(html).toContain('кэш не помог: другая причина');
    expect(html, 'сырой код не потерян — он в title').toContain('Причина не распознана (weirdReason)');
    expect(html).toContain('Кэш пересобирается сам');
  });

  // Минор ревью F-2: мета-строка — только у последнего хода. Не последний result с
  // промахом — сегмента нет вовсе.
  it('isLastResult: false и промах — сегмента «кэш не помог» нет', () => {
    expect(renderMeta(resultWithCache('modelChanged'), false), 'мета только у последнего хода').not.toContain('кэш не помог');
  });
});

// F-b «OOM на странице»: строка «ход ждёт свободный слот локальной модели» (событие
// local_turn_queue, бэк 4683acb29). Янтарная предупреждающая строка с «Стоп» —
// намеренно не красная карточка отказа: «занято» и «движок не отвечает» разные состояния.
describe('ChatItemView — строка ожидания слота локальной модели', () => {
  afterEach(() => setAllFlags({}));

  const queueItem = (): ChatItem => ({ kind: 'local_turn_queue', position: 2, active: 3, limit: 3 });

  it('числа очереди и кнопка «Стоп» в строке (c1)', () => {
    const html = renderItem(queueItem());
    expect(html).toContain('Ход ждёт свободный слот локальной модели');
    expect(html).toContain('2-й в очереди');
    expect(html).toContain('заняты 3 из 3');
    expect(html, 'кнопка остановки хода').toContain('Стоп');
    expect(html).toContain('data-testid="local-turn-queue"');
  });

  it('«занято» и «движок не отвечает» — разные тона: янтарная строка vs красная карточка (c4)', () => {
    const queueHtml = renderItem(queueItem());
    const downHtml = renderItem({ kind: 'error', text: 'локальный движок не отвечает', canRetry: false });
    expect(queueHtml).toContain(C.warningBg);
    expect(queueHtml, 'ожидание — не красная карточка отказа').not.toContain(C.dangerBg);
    expect(downHtml).toContain(C.dangerBg);
    expect(downHtml).not.toContain(C.warningBg);
  });
  it('клик по «Стоп» гасит ход через onInterrupt, тач-цель ≥40px (M1, M4)', () => {
    installFakeDom();
    try {
      const onInterrupt = vi.fn();
      const noop = () => {};
      const { root, container } = mount(createElement(ChatItemView, {
        item: queueItem(), index: 0, online: true,
        onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop, onAllowAlways: noop,
        onAnswerQuestion: noop, onRespondPlan: noop, onSwitchMode: noop, onRetry: noop, onInterrupt,
      }));
      const stop = findNodeByAttr(container, 'data-testid', 'local-turn-queue-stop');
      expect(stop, 'кнопка «Стоп» в строке ожидания').not.toBeNull();
      const minH = Number((stop!.style as Record<string, string>).minHeight?.toString().replace('px', ''));
      expect(minH, 'minHeight кнопки — тач-цель на мобиле').toBeGreaterThanOrEqual(40);
      act(() => (reactProps(stop!)!.onClick as (e: unknown) => void)({ stopPropagation: noop }));
      expect(onInterrupt).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      uninstallFakeDom();
    }
  });
});

// === KM-F13b: миниатюры вложений в пузыре пользователя ===
// AttachmentThumb в блоке item.attachedPaths: картинка → <img> через
// /api/chats/{id}/attachments/raw (единственная точка — attachmentRawUrl);
// не-картинка, чат без sessionId и файлы локального проекта (маршрут агента) —
// тот же ярлык, что был до миниатюр. Мутация: вернуть plain <span> в блоке
// attachedPaths → кейсы «1 <img>» краснеют; вернуть ярлык для агента → краснеет
// кейс локального проекта.
const ATTACH_ITEM: ChatItem = {
  kind: 'user_message',
  text: 'посмотри, что на фото',
  attachedPaths: ['.cc-attachments/a/photo.png', '.cc-attachments/b/notes.pdf'],
};

// Та же обвязка контекстами, что renderItem, но sessionId и project задаются
// явно: миниатюра живёт на ChatSessionContext, а решение «ярлык или <img>» —
// на маршруте файлов проекта (projectRouteOf).
function renderUserAttachments(
  item: ChatItem,
  opts: { sessionId: string | null; project?: { id: string; rootPath: string } | null },
): string {
  const noop = () => {};
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: opts.project ?? null },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: opts.sessionId },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item,
                index: 0,
                online: true,
                onToggleThinking: noop,
                onAllowPermission: noop,
                onDenyPermission: noop,
                onAllowAlways: noop,
                onAnswerQuestion: noop,
                onRespondPlan: noop,
                onSwitchMode: noop,
                onRetry: noop,
                onInterrupt: noop,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

const countImgs = (html: string): number => (html.match(/<img\b/g) ?? []).length;

// Проект на устройстве: решение о маршруте живёт в сторе deviceAgent
// (noteProject + матрица capabilities host='device') — та же форма, что helper
// в deviceAgent.test.ts. Без пробы агента presence='unknown' → маршрут 'agent'.
function deviceProject(id: string): Project {
  return {
    id, name: id, rootPath: '/p', createdAt: '', updatedAt: '',
    capabilities: {
      host: 'device', deviceId: 'd1',
      files: { host: 'device', available: true, reason: null, features: [] },
      platform: { host: 'server', available: true, reason: null, features: [] },
      serverContent: { host: 'off', available: false, reason: null, features: [] },
      exec: { available: true, reason: null },
    },
  };
}

describe('ChatItemView — миниатюры вложений в пузыре (KM-F13b)', () => {
  // c2: чат вне проекта (как у ребёнка): картинка → ровно 1 <img> с адресом
  // чатовой ручки; pdf — ярлык именем файла (полного пути в ярлыке нет)
  it('чат вне проекта: картинка → <img> /api/chats/s1/…, pdf → ярлык именем файла', () => {
    const html = renderUserAttachments(ATTACH_ITEM, { sessionId: 's1' });
    expect(countImgs(html), 'миниатюра одна — только картинка').toBe(1);
    expect(html).toContain('src="/api/chats/s1/attachments/raw?path=.cc-attachments%2Fa%2Fphoto.png"');
    expect(html).toContain('notes.pdf');
    expect(html, 'вне проекта ярлык — только имя файла').not.toContain('.cc-attachments/b/notes.pdf');
  });

  // c3: проектный чат (взрослый, серверный маршрут): та же картинка → 1 <img>
  it('проектный чат (серверный маршрут): картинка → <img>', () => {
    const html = renderUserAttachments(ATTACH_ITEM, { sessionId: 's1', project: { id: 'p1', rootPath: '/tmp/p1' } });
    expect(countImgs(html), 'миниатюра одна — только картинка').toBe(1);
    expect(html).toContain('src="/api/chats/s1/attachments/raw?path=.cc-attachments%2Fa%2Fphoto.png"');
  });

  // c3: локальный проект (projectRouteOf='agent'): файлы лежат на устройстве,
  // чатовой ручки для них нет → ни одного <img>, ярлыки с относительным путём как до шага
  it('локальный проект (маршрут агента): ни одного <img>, ярлыки как до миниатюр', () => {
    resetDeviceAgentForTests();
    noteProject(deviceProject('l1'));
    const html = renderUserAttachments(ATTACH_ITEM, { sessionId: 's1', project: { id: 'l1', rootPath: '/p' } });
    expect(countImgs(html), 'на маршруте агента миниатюр нет').toBe(0);
    expect(html).toContain('.cc-attachments/a/photo.png');
    expect(html).toContain('.cc-attachments/b/notes.pdf');
    resetDeviceAgentForTests();
  });

  // Грань контракта AttachmentThumb (KM-F13a): нет sessionId → нет адреса → ярлык
  it('нет sessionId: ни одного <img>, ярлыки как до миниатюр', () => {
    const html = renderUserAttachments(ATTACH_ITEM, { sessionId: null });
    expect(countImgs(html), 'без sessionId миниатюр нет').toBe(0);
    expect(html).toContain('photo.png');
    expect(html).toContain('notes.pdf');
  });
});

// Контракт отказа «refused» (b49bb364): реплика отклонена ДО приёма в переписку — своего
// баллона в ленте нет, поэтому «Повторить» под такой карточкой отправил бы ПРЕДЫДУЩУЮ
// реплику (ChatPanel.tsx:1375 берёт последний user_message). Сервер несёт canRetry=false,
// карточка не рисует кнопку. Мутация: `item.canRetry &&` → `online &&` — красный первый
// тест; убрать кнопку или её onClick — красный второй.
type FNodeRef = NonNullable<ReturnType<typeof findNodeByAttr>>;
function buttonByText(root: FNodeRef, text: string): FNodeRef | null {
  let hit: FNodeRef | null = null;
  const walk = (x: FNodeRef) => {
    if (hit) return;
    if (x.nodeType === 3 && x.nodeValue === text) { hit = x.parentElement; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}

describe('ChatItemView: карточка не повторяемого отказа', () => {
  const REFUSAL = 'Ход детского чата запускает только его владелец-ребёнок';
  const refusalItem = (canRetry: boolean): ChatItem => ({ kind: 'error', text: REFUSAL, canRetry });

  it('canRetry=false: текст отказа на месте, кнопки «Повторить» нет', () => {
    const html = renderItem(refusalItem(false));
    expect(html).toContain(REFUSAL);
    expect(html, 'под не повторяемым отказом выросла кнопка повтора').not.toContain('Повторить');
  });

  it('canRetry=true: «Повторить» есть и зовёт onRetry (якорь мутации)', () => {
    installFakeDom();
    try {
      const onRetry = vi.fn();
      const noop = () => {};
      const { root, container } = mount(createElement(ChatItemView, {
        item: refusalItem(true), index: 0, online: true,
        onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop, onAllowAlways: noop,
        onAnswerQuestion: noop, onRespondPlan: noop, onSwitchMode: noop, onRetry, onInterrupt: noop,
      }));
      const btn = buttonByText(container, 'Повторить');
      expect(btn, 'кнопки «Повторить» под повторяемой ошибкой нет').not.toBeNull();
      act(() => (reactProps(btn!)!.onClick as (e: unknown) => void)({ stopPropagation: noop }));
      expect(onRetry).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      uninstallFakeDom();
    }
  });
});

// Строка статуса старта хода (turn_start_phase): тексты фаз без таймера.
describe('ChatItemView: turn_start_phase', () => {
  it.each([
    ['queued', 'В очереди — сначала доработает предыдущий ход'],
    ['context', 'Собираю контекст…'],
    ['launching', 'Запускаю…'],
    ['waiting', 'Жду ответ модели…'],
  ] as const)('фаза %s → «%s»', (phase, text) => {
    const html = renderItem({ kind: 'turn_start_phase', phase });
    expect(html).toContain(text);
    expect(html).toContain('data-testid="turn-start-status"');
    expect(html, 'таймера с секундами нет').not.toMatch(/\d\s*с\b/);
  });

  // Типографика — по строке «Размышление» (case 'thinking' в ChatItemView): 11 px (FS.xs),
  // C.textMuted, строка не кликабельна. Мутация задания: «вернуть FS.base» — кейсы краснеют.
  it.each(['queued', 'context', 'launching', 'waiting'] as const)(
    'фаза %s → типографика «Размышления» (11px, C.textMuted, не кликабельна)', (phase) => {
      const html = renderItem({ kind: 'turn_start_phase', phase });
      const tag = html.match(/<div[^>]*data-testid="turn-start-status"[^>]*>/)?.[0] ?? '';
      const style = tag.match(/style="([^"]*)"/)?.[1] ?? '';
      expect(style, 'размер шрифта строки фазы не 11px').toContain('font-size:11px');
      expect(style, 'цвет строки фазы не C.textMuted').toContain('color:var(--c-text-muted)');
      expect(html, 'строка фазы стала кликабельной (cursor:pointer)').not.toContain('cursor:pointer');
      expect(html, 'строка фазы стала кнопкой (role=button)').not.toContain('role="button"');
    });

  // Заглушка (tombstone, дефект 6bf8053c): после done строка фазы не снимается из ленты,
  // а прячется visibility:hidden — высота строки в ленте сохраняется, текст фазы для
  // человека невидим. Мутация задания: убрать visibility у retired-ветки — кейсы краснеют.
  it('retired-заглушка: та же строка, спрятана visibility:hidden, не для скринридера', () => {
    const live = renderItem({ kind: 'turn_start_phase', phase: 'waiting' });
    const retired = renderItem({ kind: 'turn_start_phase', phase: 'waiting', retired: true });
    const liveTag = live.match(/<div[^>]*data-testid="turn-start-status"[^>]*>/)?.[0] ?? '';
    const retiredTag = retired.match(/<div[^>]*data-testid="turn-start-status"[^>]*>/)?.[0] ?? '';
    expect(liveTag, 'живая строка статуса не найдена').toBeTruthy();
    expect(retiredTag, 'retired-заглушка потерялась из ленты — высота схлопнулась').toBeTruthy();
    expect(retiredTag, 'заглушка не спрятана — лента дёрнется в момент «статус → текст»')
      .toContain('visibility:hidden');
    expect(retiredTag, 'заглушка видна скринридеру').toContain('aria-hidden="true"');
    expect(retiredTag, 'заглушка не помечена data-retired').toContain('data-retired=""');
    expect(liveTag, 'живая строка статуса не должна быть спрятана').not.toContain('visibility:hidden');
    // Типографика и отступы заглушки — те же, что у живой строки: высота блока совпадает
    const rStyle = retiredTag.match(/style="([^"]*)"/)?.[1] ?? '';
    expect(rStyle, 'у заглушки иная типографика — высота разъедется с живой строкой').toContain('font-size:11px');
    expect(rStyle).toContain('padding:2px 0');
  });
});

// Стабильная высота строки «Размышления» (дефект «лента дёргается при исчезновении
// строки статуса хода», 6bf8053c): ряд точек (стриминг без текста) и строка-триггер
// «Размышление» — одной высоты, на переходе «точки → текст» лента не теряет пиксели.
// Мутация задания: убрать height у триггера или развести константы — кейсы краснеют.
describe('ChatItemView: thinking — высота строки не меняется на переходе «точки → текст»', () => {
  const styleOfTag = (tag: string): string => tag.match(/style="([^"]*)"/)?.[1] ?? '';

  it('ряд точек (стриминг, текст не накоплен) — помечен и высоты 24px', () => {
    const html = renderFeedItem({ kind: 'thinking', text: '', expanded: false } as ChatItem, { streaming: true });
    const tag = html.match(/<div[^>]*data-thinking-dots[^>]*>/)?.[0];
    expect(tag, 'ряд точек потерян из разметки').toBeTruthy();
    expect(styleOfTag(tag!), 'у ряда точек нет фиксированной высоты').toContain('height:24px');
  });

  it('строка-триггер «Размышление» — той же высоты, что и ряд точек', () => {
    const dots = renderFeedItem({ kind: 'thinking', text: '', expanded: false } as ChatItem, { streaming: true });
    const trigger = renderFeedItem({ kind: 'thinking', text: 'думаю', expanded: false } as ChatItem);
    const dotsTag = dots.match(/<div[^>]*data-thinking-dots[^>]*>/)?.[0] ?? '';
    const trigTag = trigger.match(/<div[^>]*cursor:pointer[^>]*>/)?.[0] ?? '';
    expect(trigTag, 'строка-триггер «Размышление» не найдена').toBeTruthy();
    const dotsH = styleOfTag(dotsTag).match(/(?:^|;)height:([\d.]+)px/)?.[1];
    const trigH = styleOfTag(trigTag).match(/(?:^|;)height:([\d.]+)px/)?.[1];
    expect(dotsH, 'у ряда точек нет фиксированной высоты').toBeTruthy();
    expect(trigH, 'у строки-триггера нет фиксированной высоты — переход «точки → текст» роняет ленту').toBeTruthy();
    expect(trigH, 'высота триггера разъехалась с высотой ряда точек').toBe(dotsH);
  });
});

// ═══════ Ш2 · лента: примитивы, время, плотность на 360 ═══════
// Находки аудита 1.5 п.3 / 1.6 п.1-4 / 1.8 п.1: карточка ошибки и пилюли — Notice/Button
// вместо самодельных кнопок; неизвестный подтип ошибки — без сырого ключа в тексте;
// выполненный план — свёрнутая строка «План выполнен · N из M»; подпись автора — ровно
// одна метка HH:MM; на 360 — одна сводная плашка на реплику.
// Мутации задания: «вернуть самодельную кнопку» / «вернуть (${item.subtype})» /
// «всегда раскрыта» / «не рисовать время» — соответствующие кейсы краснеют.

function renderFeedItem(item: ChatItem, extra: Record<string, unknown> = {}): string {
  const noop = () => {};
  const tree: ReactElement = createElement(
    ChatProjectContext.Provider, { value: null },
    createElement(
      ChatTreePathContext.Provider, { value: null },
      createElement(
        ChatSessionContext.Provider, { value: null },
        createElement(
          PersonaContext.Provider, { value: null },
          createElement(
            SpeakingItemContext.Provider, { value: null },
            createElement(
              AssistantNameContext.Provider, { value: 'Ассистент' },
              createElement(ChatItemView, {
                item, index: 0, online: true,
                onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop,
                onAllowAlways: noop, onAnswerQuestion: noop, onRespondPlan: noop,
                onSwitchMode: noop, onRetry: noop, onInterrupt: noop,
                ...extra,
              }),
            ),
          ),
        ),
      ),
    ),
  );
  return renderToStaticMarkup(tree);
}

// Подсчёт testid в статическом маркапе: «найдён поштучно» — это length === 1,
// отсутствие (0) — провал, а не «нуля не нашлось»
const countTestid = (html: string, value: string): number =>
  (html.match(new RegExp(`data-testid="${value}"`, 'g')) ?? []).length;

// Кнопка «Повторить» целиком (тег + подпись): проверка размера привязана к самой
// кнопке, а не к любому «height:24px» в карточке
const RETRY_BTN_RE = /<button[^>]*>Повторить<\/button>/;
const RETRY_BTN_MD_RE = /<button[^>]*min-height:40px[^>]*>Повторить<\/button>/;

describe('Ш2: итог хода с ошибкой — карточка Notice, неизвестный подтип без ключа (1.6 п.2-3)', () => {
  const badResult = (subtype: string): ChatItem =>
    ({ kind: 'result', subtype, durationMs: 5100, numTurns: 1 } as ChatItem);

  afterEach(() => { mobileFlag.value = false; });

  it('неизвестный подтип: «ход завершился с ошибкой» без скобок, ключ — в title', () => {
    const html = renderFeedItem(badResult('error_weird_subtype'));
    expect(html).toContain('ход завершился с ошибкой');
    // Мутация «вернуть (${item.subtype})» — этот кейс красный
    expect(html, 'сырой ключ подтипа попал в текст').not.toContain('ход завершился с ошибкой (');
    expect(html, 'ключ не потерян — он в подсказке').toContain('title="error_weird_subtype"');
  });

  it('известные подтипы переведены: «достигнут лимит ходов»', () => {
    expect(renderFeedItem(badResult('error_max_turns'))).toContain('достигнут лимит ходов');
  });

  it('chat-error-card найден ровно один', () => {
    const html = renderFeedItem(badResult('error_during_execution'));
    expect(countTestid(html, 'chat-error-card'), 'карточки ошибки нет или их больше одной').toBe(1);
  });

  it('десктоп: «Повторить» — Button размера xs (фиксированная высота 24), не самодельная кнопка', () => {
    mobileFlag.value = false;
    const html = renderFeedItem(badResult('error_max_turns'));
    expect(RETRY_BTN_RE.test(html), 'кнопки Button «Повторить» нет').toBe(true);
    // Мутация «вернуть самодельную кнопку» (padding '4px 10px', без height): красный
    expect(html, 'под кнопкой нет Button (height:24px)').toContain('height:24px');
  });

  it('мобильная ветка (360): «Повторить» — Button md (тач-цель ≥40), не xs', () => {
    mobileFlag.value = true;
    const html = renderFeedItem(badResult('error_max_turns'));
    // Мутация «вернуть size=\"xs\" на мобиле» (дефект e4d80cb1): этот кейс красный
    expect(RETRY_BTN_MD_RE.test(html), 'кнопки «Повторить» с тач-целью 40 нет').toBe(true);
    expect(html, 'на мобиле кнопка осталась xs (height:24px)').not.toContain('height:24px');
  });
});

describe('Ш2: пилюля прерывания — Notice + Button (1.6 п.4)', () => {
  afterEach(() => { mobileFlag.value = false; });

  it('десктоп: chat-interrupt-pill ровно один; «Повторить» — Button xs', () => {
    const html = renderFeedItem({ kind: 'interrupted' }, { canRetryInterrupted: true });
    expect(countTestid(html, 'chat-interrupt-pill'), 'пилюли прерывания нет или их больше одной').toBe(1);
    expect(html).toContain('Ход остановлен пользователем');
    expect(RETRY_BTN_RE.test(html), 'кнопки Button «Повторить» нет').toBe(true);
    expect(html, 'кнопка не самодельная (нет Button-размера)').toContain('height:24px');
  });

  it('мобильная ветка (360): «Повторить» — Button md (тач-цель ≥40), не xs', () => {
    mobileFlag.value = true;
    const html = renderFeedItem({ kind: 'interrupted' }, { canRetryInterrupted: true });
    // Мутация «вернуть size=\"xs\" на мобиле» (дефект e4d80cb1): этот кейс красный
    expect(countTestid(html, 'chat-interrupt-pill'), 'пилюли прерывания нет').toBe(1);
    expect(RETRY_BTN_MD_RE.test(html), 'кнопки «Повторить» с тач-целью 40 нет').toBe(true);
    expect(html, 'на мобиле кнопка осталась xs (height:24px)').not.toContain('height:24px');
  });

  it('не хвост разговора (canRetryInterrupted нет) — «Повторить» нет, и на мобиле тоже', () => {
    expect(renderFeedItem({ kind: 'interrupted' })).not.toContain('Повторить');
    mobileFlag.value = true;
    expect(renderFeedItem({ kind: 'interrupted' }), 'на мобиле кнопка появилась там, где её нет').not.toContain('Повторить');
  });
});

describe('Ш2: work_loop_stopped limit — янтарный Notice (1.6 п.3-4)', () => {
  it('chat-limit-pill ровно один, текст сервера на месте', () => {
    const html = renderFeedItem({ kind: 'work_loop_stopped', reason: 'limit', text: 'Цикл остановлен: достигнут лимит ходов' });
    expect(countTestid(html, 'chat-limit-pill'), 'пилюли лимита нет или их больше одной').toBe(1);
    expect(html).toContain('Цикл остановлен: достигнут лимит ходов');
  });
});

describe('Ш2: карточка ошибки хода — Notice danger, повтор через Button (1.6 п.3)', () => {
  const errItem = (): ChatItem => ({ kind: 'error', text: 'Ход прервался: процесс агента остановлен', canRetry: true });

  afterEach(() => { mobileFlag.value = false; });

  it('десктоп: chat-error-card ровно один; клик по «Повторить» зовёт onRetry', () => {
    installFakeDom();
    try {
      const onRetry = vi.fn();
      const noop = () => {};
      const { root, container } = mount(createElement(ChatItemView, {
        item: errItem(), index: 0, online: true,
        onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop,
        onAllowAlways: noop, onAnswerQuestion: noop, onRespondPlan: noop,
        onSwitchMode: noop, onRetry, onInterrupt: noop,
      }));
      const card = findNodeByAttr(container, 'data-testid', 'chat-error-card');
      expect(card, 'карточки ошибки нет').not.toBeNull();
      const btn = buttonByText(container, 'Повторить');
      expect(btn, 'кнопки «Повторить» нет').not.toBeNull();
      act(() => (reactProps(btn!)!.onClick as (e: unknown) => void)({ stopPropagation: noop }));
      expect(onRetry).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      uninstallFakeDom();
    }
  });

  it('мобильная ветка (360): «Повторить» — Button md (тач-цель ≥40), не xs', () => {
    mobileFlag.value = true;
    const html = renderFeedItem(errItem());
    expect(countTestid(html, 'chat-error-card'), 'карточки ошибки нет').toBe(1);
    // Мутация «вернуть size=\"xs\" на мобиле» (дефект e4d80cb1): этот кейс красный
    expect(RETRY_BTN_MD_RE.test(html), 'кнопки «Повторить» с тач-целью 40 нет').toBe(true);
    expect(html, 'на мобиле кнопка осталась xs (height:24px)').not.toContain('height:24px');
  });

  it('мобильная ветка (360): «Повторить» остаётся кликабельной — клик зовёт onRetry', () => {
    mobileFlag.value = true;
    installFakeDom();
    try {
      const onRetry = vi.fn();
      const noop = () => {};
      const { root, container } = mount(createElement(ChatItemView, {
        item: errItem(), index: 0, online: true,
        onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop,
        onAllowAlways: noop, onAnswerQuestion: noop, onRespondPlan: noop,
        onSwitchMode: noop, onRetry, onInterrupt: noop,
      }));
      const btn = buttonByText(container, 'Повторить');
      expect(btn, 'кнопки «Повторить» на мобиле нет').not.toBeNull();
      act(() => (reactProps(btn!)!.onClick as (e: unknown) => void)({ stopPropagation: noop }));
      expect(onRetry).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      uninstallFakeDom();
    }
  });

  it('canRetry=false — на мобиле «Повторить» тоже нет', () => {
    mobileFlag.value = true;
    expect(renderFeedItem({ ...errItem(), canRetry: false }), 'на мобиле выросла кнопка там, где её нет').not.toContain('Повторить');
  });
});

describe('Ш2: выполненный план — свёрнутая строка «План выполнен · 2 из 2» (1.5 п.3)', () => {
  // Снимок завершённого плана: два пункта, оба completed; не текущая карточка
  function renderDonePlan(): string {
    const noop = () => {};
    const item: ChatItem = {
      kind: 'tool_use', id: 'tw-done', name: 'TodoWrite',
      input: { todos: [{ content: 'Шаг A', status: 'completed' }, { content: 'Шаг B', status: 'completed' }] },
      result: null,
    } as ChatItem;
    return renderFeedItem(item, { isCurrentPlan: false });
  }

  it('chat-plan-toggle ровно один, aria-expanded=false, чек-лист скрыт', () => {
    const html = renderDonePlan();
    expect(countTestid(html, 'chat-plan-toggle'), 'переключателя плана нет или их больше одной').toBe(1);
    // Строка читается «План выполнен · 2 из 2» — в разметке это два span (заголовок и
    // счётчик), поэтому проверяются обе части, а не склеенная строка
    expect(html).toContain('План выполнен');
    expect(html).toContain('· 2 из 2');
    expect(html).toContain('aria-expanded="false"');
    expect(html, 'под свёрнутым планом показан полный чек-лист').not.toContain('Шаг A');
  });

  it('клик раскрывает: aria-expanded=true и чек-лист виден', () => {
    installFakeDom();
    try {
      const noop = () => {};
      const item: ChatItem = {
        kind: 'tool_use', id: 'tw-done', name: 'TodoWrite',
        input: { todos: [{ content: 'Шаг A', status: 'completed' }, { content: 'Шаг B', status: 'completed' }] },
        result: null,
      } as ChatItem;
      const { root, container } = mount(createElement(ChatItemView, {
        item, index: 0, online: true, isCurrentPlan: false,
        onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop,
        onAllowAlways: noop, onAnswerQuestion: noop, onRespondPlan: noop,
        onSwitchMode: noop, onRetry: noop, onInterrupt: noop,
      }));
      const btn = findNodeByAttr(container, 'data-testid', 'chat-plan-toggle');
      expect(btn, 'переключателя плана нет').not.toBeNull();
      expect(btn!.getAttribute('aria-expanded'), 'переключатель не свёрнут').toBe('false');
      // Мутация «всегда раскрыта» (aria-expanded=true без клика): красный этот кейс
      act(() => (reactProps(btn!)!.onClick as (e: unknown) => void)({ stopPropagation: noop }));
      expect(btn!.getAttribute('aria-expanded'), 'после клика не раскрыт').toBe('true');
      // Текст в fakeDom собирается обходом текстовых узлов (textContent у него не накоплен)
      expect(textNodes(container).join(''), 'после клика чек-лист не появился').toContain('Шаг A');
      act(() => root.unmount());
    } finally {
      uninstallFakeDom();
    }
  });
});

describe('Ш2: 360 — одна сводная плашка на реплику (1.8 п.1)', () => {
  const resultItem = (): ChatItem =>
    ({ kind: 'result', subtype: 'success', durationMs: 5100, numTurns: 1, usage: { inputTokens: 100, outputTokens: 50 } } as ChatItem);

  afterEach(() => { mobileFlag.value = false; });

  it('на мобиле со сводными данными: одна плашка «шаг» + «план», без отдельной пилюли', () => {
    mobileFlag.value = true;
    const html = renderFeedItem(resultItem(), {
      isLastResult: true,
      planPill: createElement('span', { 'data-testid': 'plan-pill-fixture' }, '2/2 · План выполнен'),
      planSummary: 'план 2/2',
    });
    expect(countTestid(html, 'turn-meta'), 'сводной плашки нет или их больше одной').toBe(1);
    expect(html).toContain('1 шаг');
    expect(html).toContain('план 2/2');
    // Отдельной пилюли плана и отдельной мета-плашки больше нет: одна сводная
    expect(countTestid(html, 'plan-pill-fixture'), 'пилюля плана осталась рядом со сводной').toBe(0);
  });

  it('на десктопе — прежняя раскладка: мета и пилюля рядом, сводной плашки нет', () => {
    mobileFlag.value = false;
    const html = renderFeedItem(resultItem(), {
      isLastResult: true,
      planPill: createElement('span', { 'data-testid': 'plan-pill-fixture' }, '2/2 · План выполнен'),
      planSummary: 'план 2/2',
    });
    expect(countTestid(html, 'turn-meta'), 'на десктопе появилась сводная плашка').toBe(0);
    expect(countTestid(html, 'plan-pill-fixture'), 'пилюли плана нет').toBe(1);
  });
});

describe('Ш2: подпись автора — ровно одна метка HH:MM (1.6 п.1)', () => {
  // Та же обвязка, что ChatItemAuthor.test.ts: чужой пузырь в общем проекте — подпись автора
  type Ctx = NonNullable<React.ContextType<typeof ChatProjectContext>>;
  const shared: Ctx = { id: 'p1', rootPath: '/tmp/p1', myRole: 'editor' };

  it('в подписи ровно одна HH:MM, без относительных «N мин назад»', () => {
    const item: ChatItem = { kind: 'user_message', text: 'Привет, команда', ts: Date.now(), senderUserId: 'u-maria' };
    const noop = () => {};
    const html = renderToStaticMarkup(
      createElement(ChatProjectContext.Provider, { value: shared },
        createElement(ChatTreePathContext.Provider, { value: null },
          createElement(ChatSessionContext.Provider, { value: null },
            createElement(PersonaContext.Provider, { value: null },
              createElement(SpeakingItemContext.Provider, { value: null },
                createElement(AssistantNameContext.Provider, { value: 'Ассистент' },
                  createElement(ChatItemView, {
                    item, index: 0, online: true,
                    onToggleThinking: noop, onAllowPermission: noop, onDenyPermission: noop,
                    onAllowAlways: noop, onAnswerQuestion: noop, onRespondPlan: noop,
                    onSwitchMode: noop, onRetry: noop, onInterrupt: noop,
                  }))))))),
    );
    expect(html, 'подписи автора нет').toContain('message-author');
    const marks = (html.match(/>\s*(\d{2}:\d{2})\s*</g) ?? []);
    // Мутация «не рисовать время» (authorTimeLabel → null): этот кейс красный
    expect(marks.length, `меток HH:MM не ровно одна: ${marks.length}`).toBe(1);
  });
});

// Дефект 3e02c624: иконки действий под сообщением человека (CopyButton/BranchButton —
// postIconBtn) были 20×20. Зона нажатия расширена до 40×40 отрицательным margin (footprint
// ряда прежний — 20 + gap 7). На тач панель действий скрыта до тапа по посту
// (pointer-events:none, index.css .cc-actions), поэтому расширенная зона не перехватывает
// нажатия до раскрытия. Мутация: вернуть postIconBtn width/height 20 — кейсы краснеют.
describe('ChatItemView: тап-цели иконок действий под сообщением (дефект 3e02c624)', () => {
  const userMsg = (): ChatItem => ({ kind: 'user_message', text: 'посмотри на фото', ts: 1_700_000_000_000 });

  const styleOfButton = (html: string, ariaLabel: string): string => {
    const tag = (html.match(/<button\b[^>]*>/g) ?? []).find(t => t.includes(`aria-label="${ariaLabel}"`));
    expect(tag, `кнопка «${ariaLabel}» не найдена`).toBeTruthy();
    const m = /style="([^"]*)"/.exec(tag!);
    expect(m, `у кнопки «${ariaLabel}» нет style`).toBeTruthy();
    return m![1];
  };

  const tapTarget = (style: string) => ({
    w: Number(/(?:^|;)width:([\d.]+)px/.exec(style)?.[1] ?? 0),
    h: Number(/(?:^|;)height:([\d.]+)px/.exec(style)?.[1] ?? 0),
  });

  it('копирование под пузырём человека — тап-цель ≥ 40×40, footprint ряда прежний', () => {
    const style = styleOfButton(renderFeedItem(userMsg()), 'Скопировать сообщение');
    const { w, h } = tapTarget(style);
    expect(w, `ширина копирования ${w}`).toBeGreaterThanOrEqual(40);
    expect(h, `высота копирования ${h}`).toBeGreaterThanOrEqual(40);
    expect(style).toContain('margin:-10px');
  });

  it('ветвление под пузырём человека — тап-цель ≥ 40×40', () => {
    const style = styleOfButton(renderFeedItem(userMsg(), { onBranch: () => Promise.resolve() }), 'Ветвление от этого сообщения');
    const { w, h } = tapTarget(style);
    expect(w, `ширина ветвления ${w}`).toBeGreaterThanOrEqual(40);
    expect(h, `высота ветвления ${h}`).toBeGreaterThanOrEqual(40);
  });

  // Хвост R-QA4: панель действий стоит на bottom:-20 при высоте 20 — её верх совпадает
  // с низом пузыря; кнопка 40×40 с margin:-10 поднималась на 10 px выше этого края и
  // покрывала нижнюю полосу пузыря: после тап-раскрытия тап по полосе прилетал
  // копированию/ветвлению вместо тапа по пузырю. clip-path inset(10px 0 0 0) отрезает
  // верхнюю полосу — тап по ней проходит к пузырю. Мутация: убрать clipPath из
  // postIconBtn — кейсы краснеют.
  it('тап-зона кнопок не перекрывает полосу пузыря: верхние 10 px отрезаны clip-path', () => {
    const feed = renderFeedItem(userMsg(), { onBranch: () => Promise.resolve() });
    for (const label of ['Скопировать сообщение', 'Ветвление от этого сообщения']) {
      const style = styleOfButton(feed, label);
      const m = /clip-path:\s*inset\(([\d.]+)px/.exec(style);
      expect(m, `у кнопки «${label}» нет clip-path, режущего верх: ${style}`).toBeTruthy();
      expect(Number(m![1]), `срез кнопки «${label}» меньше 10 px — полоса пузыря перекрыта`)
        .toBeGreaterThanOrEqual(10);
    }
  });
});

// === HARN H5F: факты движка в ленте (фикстура c2) =================================
// Фича «Сменные харнессы CCS»: session_started/result несут факты ДВИЖКА (HarnessKey/
// ContractVersion/Provider — wire-контракт H5B). Лента говорит ФАКТЫ (что движок сам
// заявил при старте), а не то, что было запрошено при создании чата: фикстура ниже —
// чат с ЗАПРОШЕННЫМ Qwen Code (привязка harnessBinding'а, H2D) и ФАКТИЧЕСКИ приехавшим
// OpenCode V2; показаны фактические движок, версия контракта, модель и поставщик.
// Эталонный claude-code не рисуем: факт есть у всех чатов — шум. Отказ (движок не
// допущен) виден карточкой ошибки с текстом сервера — подменой эталонным не молчит.
// Мутации: убрать в ChatItemView условие «не-эталонный ключ» → кейс 1 красный (плашка
// у эталона) или кейс «эталон» красный; показывать запрошенный ключ вместо фактов →
// кейс 1 красный (Qwen Code в markup).

describe('ChatItemView — факты движка в ленте (H5F)', () => {
  // Фикстура запроса: чат создан с движком Qwen Code (привязка на бэке — Session.
  // harnessBinding.harnessKey = 'qwen-code'). Фронту ChatItemView привязка не передаётся:
  // лента рисуется ТОЛЬКО по фактам события — эта константа документирует запрос фикстуры
  const REQUESTED_HARNESS = 'qwen-code';

  it('не-эталонный движок: показаны фактические движок, версия, модель и поставщик — не запрошенные', () => {
    const html = renderItem({
      kind: 'session_started', model: 'kimi-k2-thinking', mode: 'default',
      provider: 'opencode-v2', harnessKey: 'opencode-v2', contractVersion: '1',
    });
    expect(html).toContain('data-testid="harness-route-facts"');
    expect(html).toContain('движок:');
    // фактический движок — подпись из каталога, а не сырой ключ в заголовке
    expect(html).toContain('OpenCode V2');
    expect(html).toContain('контракт');
    expect(html).toContain('kimi-k2-thinking');   // модель старта
    expect(html).toContain('opencode-v2');          // поставщик (mono)
    // запрошенный при создании движок в ленте НЕ показывается: факт важнее запроса
    expect(REQUESTED_HARNESS).toBe('qwen-code');
    expect(html).not.toContain('Qwen Code');
  });

  it('эталонный движок — плашки нет: session_started прозрачен, как раньше', () => {
    const html = renderItem({
      kind: 'session_started', model: 'claude-opus-4-8', mode: 'default',
      provider: 'claude', harnessKey: 'claude-code', contractVersion: '1',
    });
    expect(html).not.toContain('harness-route-facts');
    expect(html).not.toContain('движок:');
  });

  it('отказ виден: движок не допущен — карточка ошибки с текстом сервера, без подмены', () => {
    // отказ пилота при запуске (HarnessNotAvailable / выключенный флаг) доезжает до
    // человека текстом карточки ошибки — ErrorCard рисует item.text (ChatItemView.tsx:2661),
    // details на карточке не показываются, поэтому проверка по тексту
    const html = renderItem({
      kind: 'error', text: 'Движок Qwen Code не допущен: харнесс-пилот выключен (флаг alternate-harnesses)',
    } as ChatItem);
    expect(html).toContain('chat-error-card');
    expect(html).toContain('не допущен');
    // подмены нет: ни плашки «движок:», ни эталонной подписи как «фактического» прогона
    expect(html).not.toContain('harness-route-facts');
  });

  // D-H5F (блокер 1): служебный комментарий стоял в children плашки обычным текстом
  // (строки `//` между <Cpu/> и <span>) — рендерился дословно в ленте. Тест сверяет
  // ТОЧНЫЙ markup (критерий c1): возврат ветки — вся плашка, строка сравнивается
  // целиком по тем же токенам дизайна и тому же рендеру иконки.
  // Мутация под red-гейт: вернуть комментарий обычным текстом в children плашки.
  it('плашка без мусора: точный markup — без комментария и постороннего текста', () => {
    const html = renderItem({
      kind: 'session_started', model: 'kimi-k2-thinking', mode: 'default',
      provider: 'opencode-v2', harnessKey: 'opencode-v2', contractVersion: '1',
    });
    // Негатив: текста комментария нет. Стиль сериализуется в overflow-wrap (kebab),
    // поэтому camelCase 'overflowWrap' и формулировки комментария появляются
    // ТОЛЬКО из текстового узла
    expect(html).not.toContain('overflowWrap');
    expect(html).not.toContain('переполнят колонку');
    expect(html).not.toContain('ноль горизонтального переполнения');
    // Точный markup: плашка — единственный возврат ветки, сверяем целиком
    const cpu = renderToStaticMarkup(createElement(Cpu, {
      size: ICON_SIZE.xs, strokeWidth: ICON_STROKE, style: { flexShrink: 0 },
    }));
    // Точная серилизация React: одинарные кавычки в атрибутах экранируются в &#x27;,
    // нулевое minWidth — без единиц (0, не 0px)
    const esc = (s: string) => s.replace(/'/g, '&#x27;');
    const mono = `font-family:${esc(FONT.mono)}`;
    expect(html).toBe(
      `<div data-testid="harness-route-facts" style="align-self:stretch;display:flex;align-items:center;` +
      `flex-wrap:wrap;gap:6px;min-width:0;margin:2px 0;font-family:${esc(FONT.sans)};font-size:${FS.xs}px;` +
      `color:${C.textMuted}">${cpu}` +
      `<span style="min-width:0;overflow-wrap:anywhere">движок: ` +
      `<span style="${mono};color:${C.textSecondary}">OpenCode V2</span>` +
      ` · контракт <span style="${mono}">1</span>` +
      ` · модель <span style="${mono}">kimi-k2-thinking</span>` +
      ` · поставщик <span style="${mono}">opencode-v2</span></span></div>`,
    );
  });

  // D-H5F (блокер 2): ветка плашки уходила ранним return до проверки turnBoundaryKind —
  // пилотный чат, входящий в дерево агента, терял разделитель worktree. Плашка и
  // разделитель теперь рисуются вместе (fragment, когда заданы оба).
  // Мутация под red-гейт: вернуть плашке ранний return.
  it('плашка и разделитель worktree рисуются вместе', () => {
    const html = renderItem({
      kind: 'session_started', model: 'kimi-k2-thinking', mode: 'default',
      provider: 'opencode-v2', harnessKey: 'opencode-v2', contractVersion: '1',
      turnWorktree: { path: '/home/an/agent-tree', name: 'agent-tree' },
    }, undefined, { turnBoundaryKind: 'entered' });
    expect(html).toContain('data-testid="harness-route-facts"');
    expect(html).toContain('OpenCode V2');
    expect(html).toContain('ход в дереве агента');
    expect(html).toContain('agent-tree');
    expect(html).toContain('title="Дерево агента: /home/an/agent-tree"');
    // Порядок: плашка фактов идёт первой, за ней разделитель
    expect(html.indexOf('harness-route-facts'))
      .toBeLessThan(html.indexOf('ход в дереве агента'));
  });
});
