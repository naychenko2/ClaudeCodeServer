// Предпросмотр подсказки оркестратору (фича 446f75cc, F1, контракт v1 §5): тело
// запроса собирается из черновика; примеры по роли и режиму — таблица контракта §2;
// раннер возвращает ответ ЦЕЛИКОМ, держит один запрос в полёте и применяет только
// последнюю версию. Раннер чистый (без DOM) — водится напрямую, как в
// WorkflowStageFields.test.ts; текст собирает сервер, заглушек у клиента нет (И11).
import { describe, expect, it, vi } from 'vitest';
import type { WorkflowStage } from './types';
import {
  buildPreviewRequest, createReportHintPreviewRunner, previewOutcomesFor,
  type ReportHintPreviewRequest, type ReportHintPreviewResponse,
} from './reportHintPreview';

// Промисы раннера разрешаются в микрозадачах; macrotask-разрядка их гарантированно
// вылавливает (тот же приём, что в WorkflowStageFields.test.ts).
const flush = () => new Promise<void>(r => setTimeout(r, 0));

const stage = (over: Partial<WorkflowStage> = {}): WorkflowStage => ({
  role: 'review', presence: 'on', ...over,
});

// Тело запроса для тестов раннера: обязательны только role и outcome.
const req = (over: Partial<ReportHintPreviewRequest> = {}): ReportHintPreviewRequest => ({
  role: 'review', outcome: 'returned', ...over,
});

describe('предпросмотр: тело запроса и ответ (контракт §5)', () => {
  it('тело запроса — все поля контракта из черновика, Prompt исполнителю не передаётся', () => {
    const review = stage({
      id: 'review-main', title: 'Проверка', noVerdict: true,
      onReportPrompt: 'сверь текст', onReportPromptsByOutcome: { search: 'поиск завершён, проверка нужна' },
    });
    expect(buildPreviewRequest(review, 'search', 6)).toEqual({
      role: 'review', stageId: 'review-main', title: 'Проверка', lane: null,
      noVerdict: true, show: null, onReportPrompt: 'сверь текст',
      onReportPromptsByOutcome: { search: 'поиск завершён, проверка нужна' },
      outcome: 'search', goals: 6,
    });
    // Дефолты: нет id — роль; пустой черновик — словарь {} и goals 0; title/lane пустые → null.
    const minimal = buildPreviewRequest(
      { role: 'step', presence: 'on', prompt: 'секретный текст исполнителю' } as WorkflowStage, 'done');
    expect(minimal).toEqual({
      role: 'step', stageId: 'step', title: null, lane: null, noVerdict: null, show: null,
      onReportPrompt: '', onReportPromptsByOutcome: {}, outcome: 'done', goals: 0,
    });
    expect(JSON.stringify(minimal)).not.toContain('секретный текст исполнителю');
    // Копия словаря из черновика: правка тела запроса не мутирует черновик.
    const draft: WorkflowStage = stage({ onReportPromptsByOutcome: { returned: 'верни' } });
    const built = buildPreviewRequest(draft, 'returned');
    built.onReportPromptsByOutcome!['returned'] = 'изменено';
    expect(draft.onReportPromptsByOutcome).toEqual({ returned: 'верни' });
  });

  it('список примеров по роли и режиму — таблица контракта §2', () => {
    expect(previewOutcomesFor('step')).toEqual([
      { value: 'done', label: 'Сдан шаг' },
      { value: 'rework_done', label: 'Сдана доработка' },
    ]);
    // Поиск без оценки: один ключ, даже если список кандидатов пуст.
    expect(previewOutcomesFor('review', true)).toEqual([{ value: 'search', label: 'Поиск завершён' }]);
    const verdict = [
      { value: 'accepted' as const, label: 'Принято' },
      { value: 'accepted_with_remarks' as const, label: 'Принято с замечаниями' },
      { value: 'returned' as const, label: 'Возвращено' },
      { value: 'no_verdict' as const, label: 'Закрыто без решения' },
    ];
    // review не-поиск (NoVerdict false или не задан), qa (включая qa-plan) и final.
    expect(previewOutcomesFor('review')).toEqual(verdict);
    expect(previewOutcomesFor('review', null)).toEqual(verdict);
    expect(previewOutcomesFor('review', false)).toEqual(verdict);
    expect(previewOutcomesFor('qa')).toEqual(verdict);
    expect(previewOutcomesFor('final')).toEqual(verdict);
    // Предпросмотра нет: cut, design, plan (общий текст без вариантов — §8.2),
    // interview (исходов и предпросмотра нет вовсе), merge (только исполнителю).
    for (const role of ['cut', 'design', 'plan', 'interview', 'merge']) {
      expect(previewOutcomesFor(role)).toEqual([]);
    }
  });
});

describe('раннер предпросмотра: один запрос, последняя версия, ответ целиком', () => {
  it('раннер возвращает ответ целиком: text и все поля подписи сервера', async () => {
    const answer: ReportHintPreviewResponse = {
      text: '### Подсказка по докладу\nЗадача 18, возвращено.',
      outcome: 'returned', source: 'outcome', deliveryEnabled: false,
      truncated: false, goalsShown: 2, goalsTotal: 6, noTurnReason: null,
    };
    const runner = createReportHintPreviewRunner(async () => answer, () => {});
    runner.note('k1');
    expect(runner.run(req())).toBe(true);
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: answer.text, response: answer });
  });

  it('повторный run в полёте даёт false: второй запрос не шлётся', async () => {
    const resolvers: Array<(v: ReportHintPreviewResponse) => void> = [];
    const fetchText = vi.fn(() => new Promise<ReportHintPreviewResponse>(res => { resolvers.push(res); }));
    const runner = createReportHintPreviewRunner(fetchText, () => {});
    runner.note('k1');
    expect(runner.run(req())).toBe(true);
    expect(runner.run(req({ outcome: 'accepted' }))).toBe(false); // повторный клик при загрузке
    expect(fetchText).toHaveBeenCalledTimes(1);
    resolvers[0]({ text: 'ответ' });
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'ответ', response: { text: 'ответ' } });
    // После ответа следующий run снова допускается.
    expect(runner.run(req())).toBe(true);
  });

  // Мутация «убрать сверку seq» красит ровно этот тест (c3): без сверки запоздавший
  // ответ первого запроса перезаписывает результат свежего.
  it('раннер отбрасывает устаревший ответ: два run, ответ первого приходит последним и не показывается', async () => {
    const resolvers: Array<(v: ReportHintPreviewResponse) => void> = [];
    const rejecters: Array<(e: Error) => void> = [];
    const fetchText = vi.fn(() => new Promise<ReportHintPreviewResponse>((res, rej) => {
      resolvers.push(res); rejecters.push(rej);
    }));
    const runner = createReportHintPreviewRunner(fetchText, () => {});
    runner.note('k1');
    expect(runner.run(req({ outcome: 'done' }))).toBe(true); // запрос 1
    runner.note('k2'); // смена ключа черновика сдвигает seq: запрос 1 аннулирован, run разблокирован
    expect(runner.run(req({ outcome: 'returned' }))).toBe(true); // запрос 2
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(runner.view()).toEqual({ status: 'loading' });
    // Ответы приходят в обратном порядке: сначала свежий, потом устаревший.
    const fresh: ReportHintPreviewResponse = { text: 'свежий результат', outcome: 'returned', source: 'outcome' };
    resolvers[1](fresh);
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'свежий результат', response: fresh });
    resolvers[0]({ text: 'устаревший результат', outcome: 'done', source: 'outcome' });
    await flush();
    // Устаревший не показывается: применяется только последняя версия.
    expect(runner.view()).toEqual({ status: 'ready', text: 'свежий результат', response: fresh });
    // Запоздалая ошибка старого запроса тоже игнорируется.
    rejecters[0](new Error('сеть'));
    await flush();
    expect(runner.view()).toEqual({ status: 'ready', text: 'свежий результат', response: fresh });
  });

  it('отказ промиса → failed без необработанного исключения; пустой ответ — тот же отказ', async () => {
    const runner = createReportHintPreviewRunner(async () => { throw new Error('сеть'); }, () => {});
    runner.note('k1');
    expect(runner.run(req())).toBe(true);
    await flush();
    expect(runner.view()).toEqual({ status: 'failed' });
    // Пустой или пробельный text — тот же отказ: повтор той же кнопкой, черновик цел.
    const empty = createReportHintPreviewRunner(async () => ({ text: '   ' }), () => {});
    empty.note('k1');
    empty.run(req());
    await flush();
    expect(empty.view()).toEqual({ status: 'failed' });
  });
});