// F24: поля настройки этапа — имя со счётчиком, присутствие, промпт со счётчиком и ошибкой,
// модели «как у специальности»/«своя», радио-карточки молчания, порог с ошибкой, MCP «не выдан персоне».
// Шаг 2F: флаг требований фичи (requireRequirements) — «Требования: по ситуации / запросить список»
// у interview|cut, пустое значение — «по ситуации», у прочих ролей контрола нет.
// Фича 446f75cc: блок «Тексты этапа» (переименованный промпт + «Оркестратору после доклада»
// с общим текстом и вариантами по исходам, счётчики N/600) и предпросмотр подсказки —
// макет stage-texts-v2 (варианты — WorkflowStageOutcomeFields.test.ts).
// Статический рендер (паттерн WorkflowStageSettings.test); конкурентность предпросмотра
// водится раннером reportHintPreview напрямую — он чистый, без DOM.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WorkflowStage } from './types';
import type { Persona } from '../personas/types';
import type { ReportHintPreviewRequest } from './reportHintPreview';

vi.stubGlobal('window', Object.assign(new EventTarget(), {
  innerWidth: 1280, innerHeight: 900,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));
vi.mock('../../lib/breakpoints', async orig => ({ ...(await orig<object>()), useIsMobile: () => false }));
vi.mock('../../lib/models', async orig => ({ ...(await orig<object>()), useModels: () => [] }));
vi.mock('../../lib/presets', async orig => ({ ...(await orig<object>()), usePresets: () => [] }));
vi.mock('../../lib/modelTiers', async orig => ({
  ...(await orig<object>()), useTierModels: () => ({ strong: 'Opus 5.5', medium: 'Sonnet 5.5', weak: 'Flash' }),
}));
// request() мокаем (та же схема, что в workflowTemplateModel.test.ts): тест задаёт поведение
// сервера предпросмотра и считает обращения; живых запросов в тесте нет.
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../lib/offline', async orig => ({ ...(await orig<object>()), request }));

const { StageFields, mcpNotGranted, ReportHintPreviewResult } = await import('./WorkflowStageFields');
const { templateSnapshot, canSave, normalizeForSave } = await import('./workflowEditorLogic');
const { buildPreviewRequest, createReportHintPreviewRunner } = await import('./reportHintPreview');
const { workflowTemplatesApi } = await import('./api');
// Интерактивные сценарии предпросмотра водятся поверх fakeDom (паттерн
// WorkflowStageOutcomeFields.test): stage живёт в useState хоста, правка идёт через
// onChange — так же, как в редакторе.
const { installFakeDom, uninstallFakeDom, mount, textNodes, findNodeByAttr, reactProps } = await import(
  '../../components/chat/__tests__/fakeDom');

const noop = () => {};
const base: WorkflowStage = { role: 'review', presence: 'on', after: ['cut'] };
const cut: WorkflowStage = { role: 'cut', presence: 'on' };
const html = (stage: WorkflowStage, extra: Record<string, unknown> = {}, stages: WorkflowStage[] = [cut, stage]) =>
  renderToStaticMarkup(createElement(StageFields, {
    stage, stages, index: stages.indexOf(stage), readOnly: false, specialties: [], personas: [], mcpChoices: [],
    onChange: noop, onRenameId: noop, onRemove: noop, ...extra,
  })).replace(/<!-- -->/g, '');

describe('поля этапа', () => {
  it('имя: «— необязательно» и счётчик «0 / 40»; при общей паре роль+линия — «— обязательно», «14 / 40»', () => {
    const h = html(base);
    expect(h).toContain('— необязательно');
    expect(h).toContain('0 / 40');
    const a: WorkflowStage = { role: 'qa', presence: 'on', id: 'qa-plan', title: 'Проверка плана' };
    const b: WorkflowStage = { role: 'qa', presence: 'optional', id: 'qa', after: ['qa-plan'] };
    const h2 = html(a, {}, [a, b]);
    expect(h2).toContain('— обязательно');
    expect(h2).toContain('14 / 40');
  });

  it('присутствие: Всегда / По решению / Нет', () => {
    const h = html({ ...base, role: 'qa' });
    for (const t of ['Всегда', 'По решению', 'Нет']) expect(h).toContain(t);
  });

  it('промпт: счётчик «212 / 4000»; сверх лимита — ошибка «…на 120» и красный счётчик', () => {
    expect(html({ ...base, prompt: 'x'.repeat(212) })).toContain('212 / 4000');
    const over = html({ ...base, prompt: 'x'.repeat(4120) });
    expect(over).toContain('4120 / 4000');
    expect(over).toContain('на 120');
  });

  it('модели: пустая — «как у специальности · Opus 5.5», своя — «Medium · своя»', () => {
    const h = html({ ...base, tierMedium: 'sonnet' });
    expect(h).toContain('как у специальности · Opus 5.5');
    expect(h).toContain('Medium · своя');
    expect(h).not.toContain('Strong · своя');
  });

  it('усилие: под каждой из трёх моделей EffortPicker; пустое — «не задано», выбранное — подпись уровня', () => {
    const h = html(base);
    // Считаем именно контролы EffortPicker: слово «Усилие» встречается и в aria-label,
    // поэтому считаем по aria-label триггеров, а не по всему тексту.
    expect((h.match(/aria-label="Усилие этапа/g) ?? []).length).toBe(3);
    expect(h).toContain('не задано');
    const h2 = html({ ...base, effortStrong: 'xhigh' });
    expect(h2).toContain('Очень высокий');
  });

  it('уровень по умолчанию: Strong/Medium/Weak/как у спец.', () => {
    const h = html(base);
    for (const t of ['Strong', 'Medium', 'Weak', 'как у спец.']) expect(h).toContain(t);
  });

  it('порог: подсказка «Пусто — как в проекте: 20 мин»; вне диапазона — «От 5 до 240 минут»', () => {
    expect(html(base)).toContain('Пусто — как в проекте: 20 мин');
    expect(html(base)).not.toContain('От 5 до 240 минут');
    expect(html({ ...base, stallMinutes: 300 })).toContain('От 5 до 240 минут');
  });

  it('молчание: три радио-карточки, выбранная — aria-checked=true', () => {
    const h = html({ ...base, stallPolicy: 'stop-alert' });
    for (const t of ['Подтолкнуть и сообщить', 'Только сообщить', 'Остановить и сообщить']) expect(h).toContain(t);
    // Радио-карточки теперь в двух группах: варианты исходов (счёт в
    // WorkflowStageOutcomeFields.test) и политика молчания. Политики считаем после
    // ПОСЛЕДНЕГО вхождения подписи группы («Что делать» там дважды: aria-label и
    // подпись) — до неё стоят карточки вариантов.
    const stallPart = h.slice(h.lastIndexOf('Что делать'));
    expect((stallPart.match(/role="radio"/g) ?? []).length).toBe(3);
    expect((stallPart.match(/aria-checked="true"/g) ?? []).length).toBe(1);
  });

  it('запреты: чипы с «×» и поле «+ Инструмент»', () => {
    const h = html({ ...base, disallowedTools: ['Edit', 'Write'] });
    expect(h).toContain('Edit');
    expect(h).toContain('Убрать «Write»');
    expect(h).toContain('+ Инструмент');
  });

  it('MCP: сетка видна при суженном списке; ключ с выключенной привязкой персоны — «не выдан персоне»', () => {
    const persona = {
      id: 'p1', name: 'Глеб', bindings: [{ id: 'b', type: 'tool', target: 'mcp:higgsfield', mode: 'off' }],
    } as unknown as Persona;
    const stage = { ...base, personaId: 'p1', mcpAllow: ['tasks'] };
    const h = html(stage, { personas: [persona], mcpChoices: ['tasks', 'higgsfield'] });
    expect(h).toContain('не выдан персоне');
    expect(h).toContain('data-mcp-key="tasks"');
    expect(html(base, { mcpChoices: ['tasks'] })).not.toContain('data-mcp-key');
    expect(mcpNotGranted(persona, 'higgsfield')).toBe(true);
    expect(mcpNotGranted(persona, 'tasks')).toBe(false);
  });

  it('снимок dirty учитывает defaultTier', () => {
    const t = (tier: 'strong' | null) => templateSnapshot({
      id: 'g', name: 'n', version: 1, stages: [{ ...cut, defaultTier: tier }],
    });
    expect(t('strong')).not.toBe(t(null));
  });

  it('снимок dirty учитывает ячейки усилия этапа', () => {
    const t = (effort: string | null) => templateSnapshot({
      id: 'g', name: 'n', version: 1, stages: [{ ...cut, effortStrong: effort }],
    });
    expect(t('xhigh')).not.toBe(t(null));
    expect(t(null)).toBe(t(null));
  });

  it('порог 300 блокирует «Сохранить», 30 — нет; defaultTier уходит в тело сохранения', () => {
    const tpl = (n: number) => ({ id: 'g', name: 'n', version: 1, stages: [{ ...cut, stallMinutes: n, defaultTier: 'weak' as const }] });
    expect(canSave(tpl(300))).toBe(false);
    expect(canSave(tpl(30))).toBe(true);
    expect(normalizeForSave(tpl(30)).stages[0].defaultTier).toBe('weak');
  });

  // ─── Шаг 2F: флаг требований фичи (requireRequirements) ───

  // Сегмент InlineSegmented: нажатие видно по aria-pressed на самой кнопке;
  // стили кнопки (min-height и пр.) — в её открывающем теге.
  const buttonTag = (h: string, label: string): string => {
    const i = h.indexOf(`>${label}</button>`);
    return i < 0 ? '' : h.slice(h.lastIndexOf('<button', i), i);
  };
  const pressedOf = (h: string, label: string): string | null =>
    /aria-pressed="(true|false)"/.exec(buttonTag(h, label))?.[1] ?? null;

  it('требования: у interview и cut выбор есть; пустое значение и false — «по ситуации», true — «запросить список»', () => {
    const iv: WorkflowStage = { role: 'interview', presence: 'on' };
    const h = html(iv);
    expect(h).toContain('Требования');
    expect(pressedOf(h, 'По ситуации')).toBe('true');
    expect(pressedOf(h, 'Запросить список')).toBe('false');
    const hTrue = html({ ...iv, requireRequirements: true });
    expect(pressedOf(hTrue, 'Запросить список')).toBe('true');
    expect(pressedOf(hTrue, 'По ситуации')).toBe('false');
    expect(pressedOf(html({ ...iv, requireRequirements: false }), 'По ситуации')).toBe('true');
    // cut — тот же контрол: нарезка уточняет список на своём результате
    const hc = html({ role: 'cut', presence: 'on', requireRequirements: true });
    expect(hc).toContain('Требования');
    expect(pressedOf(hc, 'Запросить список')).toBe('true');
  });

  it('требования: тач-цель — высота сегментов ≥40 и на десктопе (отклонение c3: было 32)', () => {
    const h = html({ role: 'interview', presence: 'on' });
    // Сегменты поля «Требования» с пропом touch: min-height 40 даже на десктопе
    // (замер Веры, c3-requirements.qa.spec.ts: boundingBox ≥40×40 при вьюпорте 1280).
    expect(buttonTag(h, 'По ситуации')).toContain('min-height:40px');
    expect(buttonTag(h, 'Запросить список')).toContain('min-height:40px');
    // Прочие компактные InlineSegmented формы (исполнитель, уровень) остаются
    // на дефолте кита 32 — touch это проп конкретного поля, не сдвиг кита.
    expect(buttonTag(h, 'Специальность')).toContain('min-height:32px');
    expect(buttonTag(h, 'Strong')).toContain('min-height:32px');
  });

  it('требования: не привязаны к включению этапа — контрол есть и у выключенного (presence=off)', () => {
    const h = html({ role: 'interview', presence: 'off', requireRequirements: true });
    expect(pressedOf(h, 'Запросить список')).toBe('true');
  });

  it('требования: у прочих ролей контрола нет — флаг не отправляется; чужой флаг из записи canSave ловит', () => {
    for (const role of ['plan', 'review', 'step']) {
      const h = html({ role, presence: 'on' });
      expect(h).not.toContain('Требования');
      expect(h).not.toContain('Запросить список');
    }
    // Чужой флаг (битая/старая запись) не доходит до сервера: stageErrors блокирует «Сохранить»
    const tpl = { id: 'g', name: 'n', version: 1, stages: [{ role: 'plan', presence: 'on', requireRequirements: true }] };
    expect(canSave(tpl)).toBe(false);
    // interview/cut с флагом (true и false) — легальны
    expect(canSave({ ...tpl, stages: [{ role: 'interview', presence: 'on', requireRequirements: true }] })).toBe(true);
    expect(canSave({ ...tpl, stages: [{ role: 'cut', presence: 'on', requireRequirements: false }] })).toBe(true);
  });

  it('снимок dirty знает флаг требований; normalizeForSave проносит его в тело сохранения', () => {
    const snap = (v: boolean | null) => templateSnapshot({
      id: 'g', name: 'n', version: 1, stages: [{ role: 'interview', presence: 'on', requireRequirements: v }],
    });
    expect(snap(true)).not.toBe(snap(null));
    expect(snap(false)).not.toBe(snap(null));
    expect(snap(null)).toBe(snap(null));
    const tpl = { id: 'g', name: 'n', version: 1, stages: [{ role: 'cut', presence: 'on', requireRequirements: true }] };
    expect(normalizeForSave(tpl).stages[0].requireRequirements).toBe(true);
  });
});

// ── Фича 446f75cc: блок «Тексты этапа» и предпросмотр подсказки оркестратору ──

describe('тексты этапа: переименование и второе поле', () => {
  it('блок собран: заголовок «Тексты этапа», два поля со счётчиками 4000 и 600', () => {
    const h = html(base);
    expect(h).toContain('Тексты этапа');
    expect(h).toContain('Исполнителю при постановке');
    expect(h).toContain('Оркестратору после доклада');
    expect(h).not.toContain('Промпт этапа');
    expect(h).toContain('0 / 4000');
    expect(h).toContain('0/600');
  });

  it('первое поле: новая подпись и пояснение, счётчик 4000 и placeholder сохранены', () => {
    const h = html({ ...base, prompt: 'x'.repeat(63) });
    expect(h).toContain('63 / 4000');
    expect(h).toContain('Текст появится после правил в разделе «Этап». Правила останутся в силе');
    expect(h).toContain('Что добавить к правилам этого этапа');
  });

  it('блок вариантов: подзаголовок про единственный текст, общий текст и выбор «Редактировать текст для…»', () => {
    const h = html(base);
    expect(h).toContain('Для каждого исхода используется один текст: свой или общий. Рекомендуем 300–500 знаков.');
    expect(h).toContain('Общий текст');
    expect(h).toContain('Что сверить перед следующим действием…');
    expect(h).toContain('Если нет и своего текста, останутся только стандартные правила.');
    expect(h).toContain('Редактировать текст для…');
    // Подсказки прежнего одиночного поля (stage-texts-v1) в блоке нет.
    expect(h).not.toContain('Если оставить поле пустым, останется стандартная подсказка');
    expect(h).not.toContain('Например, какие доказательства проверить');
  });

  it('merge: без второго поля и предпросмотра — одно прежнее поле', () => {
    const h = html({ role: 'merge', presence: 'on' });
    expect(h).toContain('Исполнителю при постановке');
    expect(h).not.toContain('Оркестратору после доклада');
    expect(h).not.toContain('Предпросмотр');
    expect(h).not.toContain('Тексты этапа');
  });

  it('режим чтения: тексты readonly, но доступных изменений черновика нет; просмотр не запрещён', () => {
    const h = html({ ...base, onReportPrompt: 'сверь снимки' }, { readOnly: true });
    // три TextArea в readonly (исполнителю + общий + открытый вариант): текст
    // выделяется, но не правится (React SSR печатает атрибут как readOnly="");
    // кнопки правки черновика (очистка варианта) в режиме чтения нет
    expect((h.match(/readOnly/g) ?? []).length).toBe(3);
    expect(h).not.toContain('Очистить вариант');
    expect(h).not.toContain('Убрать этап');
    // предпросмотр только читает: выбор и кнопка остаются живыми
    expect(h).toContain('Предпросмотр');
    expect(h).not.toContain('aria-disabled');
  });
});

describe('счётчик общего текста: пороги 500 и 600', () => {
  const hintHtml = (v: string) => html({ ...base, onReportPrompt: v });

  it('одни пробелы — «0/600»; длина считается после обрезки краёв', () => {
    expect(hintHtml('   ')).toContain('0/600');
    expect(hintHtml(`  ${'а'.repeat(10)}  `)).toContain('10/600');
  });

  it('500 — без предупреждений; 501 — предупреждение в тоне warningText у строки и счётчика', () => {
    const ok = hintHtml('а'.repeat(500));
    expect(ok).toContain('500/600');
    expect(ok).not.toContain('Лучше уложиться');
    expect(ok).not.toContain('Достигнут лимит');
    const w = hintHtml('а'.repeat(501));
    expect(w).toContain('501/600');
    expect(w).toContain('Лучше уложиться в 500 знаков. Сохранить можно.');
    expect(w).toContain('color:var(--c-warning-text)');
  });

  it('600 — «Достигнут лимит. Сохранить можно.»; ошибки нет', () => {
    const h = hintHtml('а'.repeat(600));
    expect(h).toContain('600/600');
    expect(h).toContain('Достигнут лимит. Сохранить можно.');
    expect(h).not.toContain('Сократите текст');
  });

  it('601 — «Лишних знаков: 1» и состояние ошибки; ввод не обрезан', () => {
    const full = 'а'.repeat(601);
    const h = hintHtml(full);
    expect(h).toContain('601/600');
    expect(h).toContain('Сократите текст до 600 знаков. Лишних знаков: 1.');
    expect(h).toContain(full); // вставку не обрезают
    expect(h).toContain('aria-invalid="true"');
    expect(h).toContain('var(--c-danger-border)');
  });
});

describe('предпросмотр: примеры, тело запроса и вывод ответа', () => {
  const req = (over: Partial<ReportHintPreviewRequest> = {}): ReportHintPreviewRequest => ({
    role: 'review', stageId: 'review', title: null, lane: null, onReportPrompt: 'сверь текст', outcome: 'done', ...over,
  });
  // Промисы раннера разрешаются в микрозадачах; macrotask-разрядка их гарантированно вылавливает.
  const flush = () => new Promise<void>(r => setTimeout(r, 0));

  beforeEach(() => { request.mockReset(); });

  // c1: секция живёт только у ролей с исходами; выбор примера равен списку вариантов роли
  // (таблица контракта §2 — те же ключи, что у «Редактировать текст для…»).
  it('секция предпросмотра по ролям: у merge, interview, cut, design, plan секции нет', () => {
    for (const role of ['merge', 'interview', 'cut', 'design', 'plan']) {
      const h = html({ role, presence: 'on' });
      expect(h, `у роли ${role} секции нет`).not.toContain('Посмотреть пример для исхода');
      expect(h).not.toContain('Предпросмотр');
    }
  });

  it('выбор примера равен списку вариантов роли; блок подписан «Пример, не реальная доставка»', () => {
    // step: Сдан шаг · Сдана доработка — те же ключи, что у вариантов роли.
    const hStep = html({ role: 'step', presence: 'on' });
    expect(hStep).toContain('Посмотреть пример для исхода…');
    expect(hStep).toContain('Пример, не реальная доставка');
    expect(hStep).toContain('Предпросмотр');
    expect(hStep).toContain('value="done"');
    expect(hStep).toContain('value="rework_done"');
    expect(hStep).not.toContain('value="accepted"');
    expect(hStep).not.toContain('value="returned"');
    expect(hStep).not.toContain('value="search"');
    expect(hStep).toContain('Сдан шаг');
    expect(hStep).toContain('Сдана доработка');
    // Поиск (review с режимом поиска): единственный ключ «Поиск завершён».
    const hSearch = html({ role: 'review', presence: 'on', noVerdict: true });
    expect(hSearch).toContain('value="search"');
    expect(hSearch).toContain('Поиск завершён');
    expect(hSearch).not.toContain('value="accepted"');
    expect(hSearch).not.toContain('value="returned"');
    // review (не поиск), qa и final: четыре вердикта — те же, что у вариантов роли.
    for (const role of ['review', 'qa', 'final']) {
      const h = html({ role, presence: 'on' });
      for (const v of ['value="accepted"', 'value="accepted_with_remarks"', 'value="returned"', 'value="no_verdict"']) {
        expect(h, `${role}: ${v}`).toContain(v);
      }
      expect(h).not.toContain('value="done"');
      expect(h).not.toContain('value="search"');
    }
  });

  // c1: ответ сервера показан ЦЕЛИКОМ — исход, источник, выключенная доставка,
  // сокращение сводки серверными числами и причина без хода (контракт §5, §8.3).
  it('секция предпросмотра по ролям и ответ как есть: исход, источник, доставка, сокращение, причина', () => {
    const response = {
      text: 'Задача 18, возвращено.\nСверь обязательные замечания.',
      outcome: 'returned', source: 'outcome', deliveryEnabled: false,
      truncated: true, goalsShown: 2, goalsTotal: 6, noTurnReason: 'result_card',
    };
    const h = renderToStaticMarkup(createElement(ReportHintPreviewResult, {
      text: 'Задача 18, возвращено.\nСверь обязательные замечания.', response,
    }));
    expect(h).toContain('Пример для оркестратора · Только чтение');
    expect(h).toContain('Возвращено');
    expect(h).toContain('Источник: из исхода');
    expect(h).toContain('Доставка выключена. Оркестратору ничего не будет доставлено.');
    expect(h).toContain('Сводка сокращена: показаны 2 из 6 целей. Полный список — в карточке задачи.');
    expect(h).toContain('Нового хода не будет: результат показывается карточкой.');
    expect(h).toContain('Задача 18, возвращено.');
    // Источник «из общего» и «без текста» (base); сокращение без чисел — пометка §8.3.
    const h2 = renderToStaticMarkup(createElement(ReportHintPreviewResult, {
      text: 'общий текст', response: { text: 'общий текст', outcome: 'accepted', source: 'stage' },
    }));
    expect(h2).toContain('Источник: из общего');
    expect(h2).toContain('Принято');
    const h3 = renderToStaticMarkup(createElement(ReportHintPreviewResult, {
      text: 'стандартная подсказка',
      response: { text: 'стандартная подсказка', outcome: 'accepted', source: 'base', truncated: true },
    }));
    expect(h3).toContain('Источник: без текста');
    expect(h3).toContain('Сводка сокращена. Полный список — в карточке задачи.');
    expect(h3).not.toContain('Доставка выключена');
    // Причина «нет пути доставки» (interview-случай контракта).
    const h4 = renderToStaticMarkup(createElement(ReportHintPreviewResult, {
      text: 'x', response: { text: 'x', noTurnReason: 'no_delivery_path' },
    }));
    expect(h4).toContain('Нового хода не будет: у этапа нет пути доставки.');
  });

  it('до запроса — подсказка, что задача не создастся', () => {
    expect(html(base)).toContain('Выберите исход и нажмите «Предпросмотр». Задача не создастся.');
  });

  it('один POST на нажатие: тело из черновика, Prompt не передаётся, шаблон не сохраняется', async () => {
    request.mockResolvedValue({ text: 'текст подсказки' });
    const saveSpy = vi.spyOn(workflowTemplatesApi, 'saveTemplate');
    const runner = createReportHintPreviewRunner(r => workflowTemplatesApi.reportHintPreview(r), () => {});
    runner.note('k1');
    const stage: WorkflowStage = { ...base, prompt: 'секретный текст исполнителю', onReportPrompt: 'сверь текст' };
    expect(runner.run(buildPreviewRequest(stage, 'done'))).toBe(true);
    // повторный клик при загрузке не шлёт второй запрос
    expect(runner.run(buildPreviewRequest(stage, 'done'))).toBe(false);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, opts] = request.mock.calls[0] as [string, { method?: string; body?: string }];
    expect(url).toBe('/workflow-templates/report-hint-preview');
    expect(opts.method).toBe('POST');
    // Тело — контракт v1 §5: outcome вместо sample, словарь вариантов объектом, goals 0.
    expect(JSON.parse(opts.body!)).toEqual({
      role: 'review', stageId: 'review', title: null, lane: null,
      noVerdict: null, show: null, onReportPrompt: 'сверь текст', onReportPromptsByOutcome: {},
      outcome: 'done', goals: 0,
    });
    expect(JSON.stringify(opts.body)).not.toContain('секретный текст исполнителю');
    expect(saveSpy).not.toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it('пустое поле допускает стандартный пример: тело уходит с пустым onReportPrompt', async () => {
    request.mockResolvedValue({ text: 'стандартная подсказка' });
    const runner = createReportHintPreviewRunner(r => workflowTemplatesApi.reportHintPreview(r), () => {});
    runner.note('k1');
    expect(runner.run(buildPreviewRequest({ ...base, onReportPrompt: null }, 'done'))).toBe(true);
    await flush();
    const body = JSON.parse(((request.mock.calls[0] as [string, { body?: string }])[1].body!));
    expect(body.onReportPrompt).toBe('');
    // Кнопка при пустом поле не отключена: пустой текст допускает стандартный пример.
    // (Подписи источника — «из исхода / из общего / без текста» — сторожит c1-тест ответа.)
    expect(html(base)).not.toContain('aria-disabled');
    const h = renderToStaticMarkup(createElement(ReportHintPreviewResult, {
      text: 'стандартная подсказка',
      response: { text: 'стандартная подсказка', source: 'base' },
    }));
    expect(h).toContain('стандартная подсказка');
  });

  it('смена примера не шлёт запрос; ответ только у последней версии, запоздалые игнорируются', async () => {
    const resolvers: Array<(v: { text: string }) => void> = [];
    const rejecters: Array<(e: Error) => void> = [];
    const fetchText = vi.fn(() => new Promise<{ text: string }>((res, rej) => {
      resolvers.push(res); rejecters.push(rej);
    }));
    const runner = createReportHintPreviewRunner(fetchText, () => {});
    runner.note('k1');
    runner.run(req({ onReportPrompt: 'старый текст' })); // запрос 1
    runner.note('k2'); // смена текста сбросила ответ и аннулировала запрос 1; запроса нет
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(runner.view()).toEqual({ status: 'idle' });
    runner.run(req({ onReportPrompt: 'новый текст', outcome: 'returned' })); // запрос 2
    expect(fetchText).toHaveBeenCalledTimes(2);
    // ответы приходят в обратном порядке: сначала свежий, потом старый
    resolvers[1]({ text: 'свежий результат' });
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'свежий результат', response: { text: 'свежий результат' } });
    resolvers[0]({ text: 'устаревший результат' });
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'свежий результат', response: { text: 'свежий результат' } });
    // запоздалая ошибка старого запроса тоже игнорируется
    rejecters[0](new Error('сеть'));
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'свежий результат', response: { text: 'свежий результат' } });
  });

  it('пустой ответ и отказ — повтор той же кнопкой; допустимый черновик можно сохранить', async () => {
    let calls = 0;
    const fetchText = vi.fn(async () => {
      calls++;
      if (calls === 1) return { text: '   ' }; // пустой ответ
      if (calls === 2) throw new Error('сеть'); // отказ
      return { text: 'третья попытка' };
    });
    const runner = createReportHintPreviewRunner(fetchText, () => {});
    runner.note('k1');
    runner.run(req());
    await flush();
    expect(runner.view()).toEqual({ status: 'failed' });
    runner.run(req({ onReportPrompt: 'ввод не потерян' })); // повтор
    await flush();
    expect(runner.view()).toEqual({ status: 'failed' });
    runner.run(req({ onReportPrompt: 'ввод не потерян' }));
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'третья попытка', response: { text: 'третья попытка' } });
    expect(fetchText).toHaveBeenCalledTimes(3);
    // сбой предпросмотра не блокирует сохранение допустимого черновика
    const draft = { id: 'g', name: 'n', version: 1, stages: [{ ...cut, onReportPrompt: 'ввод не потерян' }] };
    expect(canSave(draft)).toBe(true);
  });

  it('ответ выводится целиком простым текстом, без разбора', () => {
    const text = '### Подсказка по докладу\nФича 12 «Мобильное меню». Задача 18, шаг сдан.\n<b>не разметка</b> — длинный идентификатор: 446f75cc349646ad9b6dc40e2659b2cf';
    const h = renderToStaticMarkup(createElement(ReportHintPreviewResult, { text, response: { text } }));
    expect(h).toContain('Пример для оркестратора · Только чтение');
    expect(h).not.toContain('<b>');
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    expect(h).toContain(escaped);
  });
});

// ─── c2: гонка предпросмотра — интерактивно, через весь StageFields ───
// Сценарий карточки: смена любого текста реакции, режима или примера убирает старый
// результат; ответ на прежний черновик, пришедший позже нового, не показывается;
// при ошибке — повтор той же кнопкой, правки целы; запрос закрыт, пока есть вариант
// длиннее 600. Мутация «убрать словарь из ключа черновика» краснит ровно этот тест:
// без словаря note() не сбрасывает ответ, запрос 1 не аннулируется и повторная
// кнопка не шлёт запрос 2.

type FNode = NonNullable<ReturnType<typeof findNodeByAttr>>;
let cur: WorkflowStage;

function PreviewHost({ initial }: { initial: WorkflowStage }) {
  const [stage, setStage] = useState(initial);
  return createElement(StageFields, {
    stage, stages: [{ role: 'cut', presence: 'on' }, stage], index: 1, readOnly: false,
    specialties: [], personas: [], mcpChoices: [],
    onChange: (next: WorkflowStage) => { cur = next; setStage(next); },
    onRenameId: noop, onRemove: noop,
  });
}

describe('гонка предпросмотра — интерактивно', () => {
  it('запоздалый ответ предпросмотра не перекрывает новый', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    request.mockImplementation(() => new Promise(res => { resolvers.push(res); }));
    const initial: WorkflowStage = {
      role: 'review', presence: 'on', id: 'check',
      onReportPromptsByOutcome: { accepted: 'первая редакция' },
    };
    cur = initial;
    installFakeDom();
    const m = mount(createElement(PreviewHost, { initial }));
    const domFlush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
    // Клик с защитой: у aria-disabled-кнопки onClick не навешан (ui-кит) — клик «в никуда».
    const click = (n: FNode) => {
      const fn = reactProps(n)?.onClick as ((e?: unknown) => void) | undefined;
      act(() => { fn?.({}); });
    };
    const type = (n: FNode, v: string) =>
      act(() => { (reactProps(n)!.onChange as (e: { target: { value: string } }) => void)({ target: { value: v } }); });
    const btn = () => findNodeByAttr(m.container, 'data-testid', 'report-hint-preview')!;
    const allText = () => textNodes(m.container).join('');
    const variantField = () => findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: Принято')!;
    const commonField = () => findNodeByAttr(m.container, 'aria-label', 'Оркестратору после доклада: общий текст')!;
    const sampleSelect = () => findNodeByAttr(m.container, 'aria-label', 'Пример исхода')!;

    // 1. Первый клик — запрос 1 в полёте.
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(allText()).toContain('Готовим пример…');

    // 2. Правка словаря вариантов убирает старый результат и аннулирует запрос 1:
    // статус возвращается к исходной подсказке, а не остаётся «Готовим пример…».
    await type(variantField(), 'вторая редакция');
    await domFlush();
    expect(allText()).not.toContain('Готовим пример…');
    expect(allText()).toContain('Выберите исход и нажмите «Предпросмотр»');
    expect(cur.onReportPromptsByOutcome!.accepted).toBe('вторая редакция');

    // 3. Второй клик — запрос 2 (разблокирован: ключ черновика сменился).
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(2);

    // 4. Ответы приходят в обратном порядке: сначала свежий, потом запоздалый старый.
    act(() => { resolvers[1]({ text: 'свежий результат', outcome: 'returned', source: 'outcome' }); });
    await domFlush();
    expect(allText()).toContain('свежий результат');
    act(() => { resolvers[0]({ text: 'устаревший результат', outcome: 'accepted', source: 'outcome' }); });
    await domFlush();
    expect(allText()).toContain('свежий результат');
    expect(allText()).not.toContain('устаревший результат');

    // 5. Смена примера убирает старый результат (Select — тот же event-формат, что у полей).
    type(sampleSelect(), 'returned');
    await domFlush();
    expect(allText()).not.toContain('свежий результат');
    expect(allText()).toContain('Выберите исход и нажмите «Предпросмотр»');

    // 6. Готовим новый ответ; правка ОБЩЕГО текста убирает результат.
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(3);
    act(() => { resolvers[2]({ text: 'третий результат', outcome: 'returned', source: 'stage' }); });
    await domFlush();
    expect(allText()).toContain('третий результат');
    await type(commonField(), 'общий текст');
    await domFlush();
    expect(allText()).not.toContain('третий результат');

    // 7. Запрос закрыт, пока есть вариант длиннее 600: кнопка aria-disabled,
    // клик — без запроса; ввод при этом не обрезан (правки целы).
    const over = 'а'.repeat(601);
    await type(variantField(), over);
    await domFlush();
    expect(allText()).toContain('Предпросмотр недоступен, пока текст длиннее 600 знаков.');
    // Вставку не обрезают: значение поля — все 601 знак (value — у props, не в тексте).
    expect(reactProps(variantField())!.value).toBe(over);
    expect(btn().getAttribute('aria-disabled')).toBe('true');
    expect(request).toHaveBeenCalledTimes(3);
    // Кнопка закрыта: ни обработчика, ни запроса от клика.
    expect(reactProps(btn())!.onClick).toBeUndefined();
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(3);
    expect(cur.onReportPromptsByOutcome!.accepted).toBe(over);

    // 8. Сократили вариант — кнопка снова живая; ответ приходит.
    await type(variantField(), 'исправлено');
    await domFlush();
    expect(btn().getAttribute('aria-disabled')).toBe(null);
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(4);
    act(() => { resolvers[3]({ text: 'четвёртый результат', outcome: 'returned', source: 'outcome' }); });
    await domFlush();
    expect(allText()).toContain('четвёртый результат');

    // 9. Смена режима поиска (noVerdict) убирает старый результат: режим переключается
    // (запись варианта пустая после очистки — конфликт не требуется) и ответ сбрасывается.
    click(findNodeByAttr(m.container, 'data-testid', 'clear-outcome')!);
    await domFlush();
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(5);
    act(() => { resolvers[4]({ text: 'пятый результат', outcome: 'search', source: 'outcome' }); });
    await domFlush();
    expect(allText()).toContain('пятый результат');
    click(findNodeByAttr(m.container, 'aria-label', 'Режим поиска')!);
    await domFlush();
    expect(cur.noVerdict).toBe(true);
    expect(allText()).not.toContain('пятый результат');
    expect(allText()).toContain('Выберите исход и нажмите «Предпросмотр»');

    // 10. Отказ: «Не удалось загрузить пример», повтор ТОЙ ЖЕ кнопкой, правки целы.
    request.mockImplementation(() => Promise.reject(new Error('сеть')));
    click(btn());
    await domFlush();
    expect(allText()).toContain('Не удалось загрузить пример. Нажмите «Предпросмотр» ещё раз.');
    // Правки не потеряны: режим поиска и общий текст на месте.
    expect(cur.noVerdict).toBe(true);
    expect(cur.onReportPrompt).toBe('общий текст');
    request.mockImplementation(() => new Promise(res => { resolvers.push(res); }));
    click(btn());
    await domFlush();
    expect(request).toHaveBeenCalledTimes(7); // 1–5 выше + отказ и повтор
    act(() => { resolvers[5]({ text: 'шестой результат', outcome: 'search', source: 'outcome' }); });
    await domFlush();
    expect(allText()).toContain('шестой результат');

    act(() => m.root.unmount());
    uninstallFakeDom();
  });
});
