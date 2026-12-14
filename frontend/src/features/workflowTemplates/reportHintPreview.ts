// Предпросмотр подсказки оркестратору после доклада (фича 446f75cc, контракт v1
// «Контракт JSON — подсказки по исходам доклада (v1)» §5): примеры-исходы по роли
// и режиму, тело запроса, ответ сервера ЦЕЛИКОМ и раннер с защитой от устаревших
// ответов. Модуль чистый: ни DOM, ни React — компонент wiring'ит состояние сам,
// тесты водят раннер напрямую.
//
// Текст собирает СЕРВЕР (POST api/workflow-templates/report-hint-preview): у клиента
// нет ни заглушек, ни своего генератора (И11) — ответ показывается как есть, без
// разбора; исход, источник и числа («показаны 2 из 6 целей») подписывает сервер,
// клиент их не вычисляет (§8.3 контракта). Предпросмотр ни во что не пишет: ни
// шаблон, ни журнал, ни задача, ни ход.

import type { WorkflowStage } from './types';
import { reportOutcomeKeys, reportOutcomeName } from './workflowTemplateModel';

// Исход доклада (контракт §5): полный набор ключей таблицы §2. Допустимость — по роли
// и режиму этапа (previewOutcomesFor); для step и rework_done ключ задаёт роль
// синтетической задачи примера (done → step, rework_done → rework).
export type ReportOutcome =
  | 'done' | 'rework_done' | 'search'
  | 'accepted' | 'accepted_with_remarks' | 'returned' | 'no_verdict';

// ─── Примеры по роли и режиму (контракт §2) ───
// Пустой список — у этапов, которым предпросмотр не показывается: cut, design, plan
// (общий текст без вариантов — §8.2) и interview (исходов и предпросмотра нет вовсе).
// merge — только исполнителю, ни общего текста реакции, ни примера.
export function previewOutcomesFor(role: string, noVerdict?: boolean | null):
  readonly { value: ReportOutcome; label: string }[] {
  return reportOutcomeKeys(role, noVerdict)
    .map(k => ({ value: k as ReportOutcome, label: reportOutcomeName(k) }));
}

// ─── Старый статический список (макет stage-texts-v1) ───
// Остался, пока UI не переработан в F2/F3: WorkflowStageFields.tsx рисует по нему
// Select, а его тесты сверяют состав. Новый UI берёт примеры из previewOutcomesFor.
export type ReportHintSample = 'done' | 'returned' | 'accepted' | 'search';

export const PREVIEW_SAMPLES: readonly { value: ReportHintSample; label: string }[] = [
  { value: 'done', label: 'Шаг сдан' },
  { value: 'returned', label: 'Возврат на доработку' },
  { value: 'accepted', label: 'Проверка пройдена' },
  { value: 'search', label: 'Поиск завершён' },
];

// Исходный пример выбора: «Шаг сдан» (макет stage-texts-v1, docs/mockups/feature-workflows).
export const DEFAULT_PREVIEW_SAMPLE: ReportHintSample = 'done';

// Тело POST /api/workflow-templates/report-hint-preview (контракт §5). Все поля,
// кроме role, необязательны — дефолты добирает сервер. Старый формат с sample
// сервер всё ещё понимает (sample — псевдоним outcome), новый клиент шлёт outcome.
// Промпт этапа (текст исполнителю, WorkflowStage.prompt) сюда НЕ уходит —
// предпросмотр касается только подсказки оркестратору.
export interface ReportHintPreviewRequest {
  role: string;
  stageId?: string | null;
  title?: string | null;
  lane?: string | null;
  noVerdict?: boolean | null;
  show?: boolean | null;
  onReportPrompt?: string | null;
  onReportPromptsByOutcome?: Record<string, string> | null;
  outcome: ReportOutcome;
  // Число целей проверки в примере, 0–12, по умолчанию 0 (§5): сервер создаёт
  // синтетические задачи с id из 32 и SHA из 40 знаков.
  goals?: number | null;
}

// Тело из ЧЕРНАВИКА: роль, идентификатор, название и линия этапа, режим поиска,
// показ результата, тексты реакции (общий и словарь вариантов), исход примера и
// число целей — всё в текущем состоянии формы, а не сохранённом шаблоне. Пустой
// id этапа = его роль — то же, что editor выдаёт в строке «Id этапа».
export function buildPreviewRequest(
  stage: WorkflowStage,
  outcome: ReportOutcome,
  goals?: number | null,
): ReportHintPreviewRequest {
  return {
    role: (stage.role ?? '').trim(),
    stageId: (stage.id ?? '').trim() || (stage.role ?? '').trim(),
    title: (stage.title ?? '').trim() || null,
    lane: (stage.lane ?? '').trim() || null,
    noVerdict: stage.noVerdict ?? null,
    show: stage.show ?? null,
    onReportPrompt: stage.onReportPrompt ?? '',
    onReportPromptsByOutcome: { ...(stage.onReportPromptsByOutcome ?? {}) },
    outcome,
    goals: goals ?? 0,
  };
}

// Ответ сервера ЦЕЛИКОМ (контракт §5; старое поле text сохранено). Числа goalsShown
// и goalsTotal — серверные: клиент их не вычисляет; если чисел нет, клиент пишет
// «Сводка сокращена. Полный список — в карточке задачи.» (§8.3).
export interface ReportHintPreviewResponse {
  text?: string | null;
  outcome?: string | null;
  // Источник текста (приоритет контракта §3): 'outcome' → 'stage' → 'base' → 'stale'.
  source?: string | null;
  // Фактическое значение Tasks:ReportHints:Enabled: выключенная доставка ≠ пустому
  // полю — пример остаётся, рядом подпись, что ничего не будет доставлено (§8.2).
  deliveryEnabled?: boolean | null;
  // Блок ушёл за потолок: сводка сокращена, goalsShown < goalsTotal.
  truncated?: boolean | null;
  goalsShown?: number | null;
  goalsTotal?: number | null;
  // Причина отсутствия нового хода: 'result_card' (plan, design — результат показывается
  // карточкой) | 'no_delivery_path' (interview); иначе null.
  noTurnReason?: string | null;
}

// Состояние блока предпросмотра. 'idle' — до первого запроса; 'loading' — запрос в полёте;
// 'ready' — пришёл ответ сервера (целиком: text для показа, response — все поля подписи);
// 'failed' — отказ или пустой ответ (оба показывают «Не удалось загрузить пример…»
// и повтор той же кнопкой, черновик при этом сохраняется).
export type ReportHintPreviewView =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; text: string; response: ReportHintPreviewResponse }
  | { status: 'failed' };

// Отправка запроса к серверу; отказ приходит rejection'ом промиса. Возврат — тело
// ответа целиком (см. ReportHintPreviewResponse).
export type ReportHintPreviewFetcher = (
  req: ReportHintPreviewRequest,
) => Promise<ReportHintPreviewResponse | null | undefined>;

export interface ReportHintPreviewRunner {
  // Вызывается при каждом рендере компонента с ключом текущего черновика (всё, что входит
  // в запрос, плюс пример). Смена ключа — ответ стирается, запоздавшие ответы и ошибки
  // старых запросов аннулируются.
  note(key: string): void;
  // Текущий вид. После note() с другим ключом — 'idle': старый ответ не показывается,
  // даже если черновик позже вернулся к тому же содержимому.
  view(): ReportHintPreviewView;
  // Запустить запрос; false — запрос уже в полёте (повторный клик не шлёт второй).
  run(req: ReportHintPreviewRequest): boolean;
}

// Раннер с версией запроса: каждый run и каждая смена черновика сдвигают счётчик, ответ
// применяется только к последней версии — «только последняя версия запроса текущего
// черновика, включая ошибки» (конкурентность шага F1).
export function createReportHintPreviewRunner(
  fetchText: ReportHintPreviewFetcher,
  onDone: () => void,
): ReportHintPreviewRunner {
  let seq = 0;
  let key: string | null = null;
  let view: ReportHintPreviewView = { status: 'idle' };
  return {
    note(next: string) {
      if (next === key) return;
      key = next;
      seq++; // ответы полёта принадлежат прежнему черновику — аннулированы
      view = { status: 'idle' };
    },
    view() {
      return view;
    },
    run(req: ReportHintPreviewRequest) {
      if (view.status === 'loading') return false; // повторный клик при загрузке — без второго запроса
      const id = ++seq;
      view = { status: 'loading' };
      onDone();
      fetchText(req).then(
        resp => {
          if (id !== seq) return; // проверка актуальности: старый запрос уже проиграл
          const text = typeof resp?.text === 'string' ? resp.text : '';
          // Пустой ответ — тот же отказ: повтор без потери ввода.
          view = text.trim() === ''
            ? { status: 'failed' }
            : { status: 'ready', text, response: resp ?? {} };
          onDone();
        },
        () => {
          if (id !== seq) return;
          view = { status: 'failed' };
          onDone();
        },
      );
      return true;
    },
  };
}