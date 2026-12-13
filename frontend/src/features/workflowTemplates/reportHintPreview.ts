// Предпросмотр подсказки оркестратору после доклада (фича 446f75cc, разрез f7f0b82b §1):
// примеры-исходы, тело запроса и раннер с защитой от устаревших ответов. Модуль чистый:
// ни DOM, ни React — компонент wiring'ит состояние сам, тесты водят раннер напрямую.
//
// Текст собирает СЕРВЕР (POST api/workflow-templates/report-hint-preview → { text }): у
// клиента нет ни заглушек, ни своего генератора (И11) — ответ показывается как есть,
// без разбора. Предпросмотр ни во что не пишет: ни шаблон, ни ход.

import type { WorkflowStage } from './types';

// Примеры-исходы для предпросмотра (контракт sample: done|returned|accepted|search).
// Выбор — образец текста, а не настройка исхода задачи.
export type ReportHintSample = 'done' | 'returned' | 'accepted' | 'search';

export const PREVIEW_SAMPLES: readonly { value: ReportHintSample; label: string }[] = [
  { value: 'done', label: 'Шаг сдан' },
  { value: 'returned', label: 'Возврат на доработку' },
  { value: 'accepted', label: 'Проверка пройдена' },
  { value: 'search', label: 'Поиск завершён' },
];

// Исходный пример выбора: «Шаг сдан» (макет stage-texts-v1, docs/mockups/feature-workflows).
export const DEFAULT_PREVIEW_SAMPLE: ReportHintSample = 'done';

// Тело POST /api/workflow-templates/report-hint-preview (контракт разреза f7f0b82b §1:
// { role, stageId, title?, lane?, onReportPrompt, sample }). Промпт этапа (текст
// исполнителю, WorkflowStage.prompt) сюда НЕ уходит — предпросмотр касается только
// подсказки оркестратору.
export interface ReportHintPreviewRequest {
  role: string;
  stageId: string;
  title?: string | null;
  lane?: string | null;
  onReportPrompt: string;
  sample: ReportHintSample;
}

// Тело из ЧЕРНАВИКА: роль, идентификатор, название и линия этапа, текст и пример — всё
// в текущем состоянии формы, а не сохранённом шаблоне. Пустой id этапа = его роль —
// то же, что editor выдаёт в строке «Id этапа».
export function buildPreviewRequest(stage: WorkflowStage, sample: ReportHintSample): ReportHintPreviewRequest {
  return {
    role: (stage.role ?? '').trim(),
    stageId: (stage.id ?? '').trim() || (stage.role ?? '').trim(),
    title: (stage.title ?? '').trim() || null,
    lane: (stage.lane ?? '').trim() || null,
    onReportPrompt: stage.onReportPrompt ?? '',
    sample,
  };
}

// Состояние блока предпросмотра. 'idle' — до первого запроса; 'loading' — запрос в полёте;
// 'ready' — пришёл ответ сервера; 'failed' — отказ или пустой ответ (оба показывают
// «Не удалось загрузить пример…» и повтор той же кнопкой, черновик при этом сохраняется).
export type ReportHintPreviewView =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; text: string }
  | { status: 'failed' };

// Отправка запроса к серверу; отказ приходит rejection'ом промиса. Возврат — тело { text }.
export type ReportHintPreviewFetcher = (
  req: ReportHintPreviewRequest,
) => Promise<{ text?: string | null } | null | undefined>;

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
// черновика, включая ошибки» (конкурентность шага front).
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
          view = text.trim() === '' ? { status: 'failed' } : { status: 'ready', text };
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