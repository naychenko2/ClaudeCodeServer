// Ф2: чистая модель фичей-ссылки в шапке чата (без DOM). Привязка — только keyChat (R-Б1);
// кромка — пять тонов и доля принятых (Д4); слова состояния — общий словарь тега.
// Мок FeatureIndexFeature/FeatureRun — как в FeatureBanner.test.

import { describe, expect, it, vi } from 'vitest';
import { C } from '../../../lib/design';
import { featureChatLinkModel } from './featureChatCardModel';
import type { FeatureIndexFeature } from '../../../types/featureIndex';
import type { FeatureRun } from '../../../types/featureRun';

const { personaMap } = vi.hoisted(() => ({ personaMap: new Map<string, string>([['p-kira', 'Кира'], ['p-gleb', 'Глеб'], ['p-alex', 'Александр']]) }));
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, getPersonaById: (id: string) => (personaMap.has(id) ? { id, name: personaMap.get(id) } : undefined) };
});

function feat(over: Partial<FeatureIndexFeature> = {}): FeatureIndexFeature {
  return {
    featureId: 'f1', title: 'Правда о прогрессе', projectId: 'p1',
    bucket: 'running', state: 'running', attention: null,
    rail: [], chips: ['open'],
    stepsAccepted: 0, stepsTotal: 0, loops: 0,
    now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 0,
    ...over,
  } as FeatureIndexFeature;
}

function run(over: Partial<FeatureRun> = {}): FeatureRun {
  return {
    featureId: 'f1', state: 'running',
    epic: { id: 'f1', title: 'Фича', status: 'todo' },
    steps: [], reviews: [], qa: [], final: null, merge: null,
    verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
    progress: 0, ready: false, now: [], attention: null, closed: false, summary: null,
    ...over,
  } as FeatureRun;
}

const sp = (accepted: number, total: number) => ({
  planState: 'cut' as const, total, accepted, review: 0, work: 0, notCreated: 0, withdrawn: 0, unlinkedReworks: 0,
});
// Числа строки индекса (фолбэк без run): те же поля, что отдаёт бэк в features/index.
const indexProgress = { stepsAccepted: 5, stepsTotal: 30, stepsReview: 2, stepsWork: 3, stepsNotCreated: 20, planState: 'cut' as const };

describe('featureChatLinkModel: привязка — только keyChat (R-Б1)', () => {
  it('ключевой чат: isKey по keyChat.chatId, имя — keyChat.title (не feature.title, не keySessionId)', () => {
    const m = featureChatLinkModel(
      feat({
        title: 'Имя индекса', keySessionId: 's-me',
        keyChat: { chatId: 's-me', featureId: 'f1', title: 'Имя эпика из привязки', source: 'start' },
      }),
      null, 's-me',
    );
    expect(m.isKey).toBe(true);
    expect(m.title, 'имя ключевого чата берётся из keyChat.title').toBe('Имя эпика из привязки');
    expect(m.ariaLabel, 'назначение ключевого чата отличается от обычной ссылки').toContain('ключевой чат фичи');
  });

  it('keySessionId без keyChat — не ключевой: обычная ссылка с именем индекса (front не пересчитывает привязку)', () => {
    const m = featureChatLinkModel(feat({ keySessionId: 's-me' }), null, 's-me');
    expect(m.isKey, 'isKey по keySessionId — запрещённый пересчёт').toBe(false);
    expect(m.title).toBe('Правда о прогрессе');
    expect(m.ariaLabel).toContain('открыть страницу фичи');
  });

  it('keyChat на другом чате — этот чат не ключевой', () => {
    const m = featureChatLinkModel(
      feat({ keyChat: { chatId: 's-other', featureId: 'f1', title: 'Имя эпика', source: 'chain' } }),
      null, 's-me',
    );
    expect(m.isKey).toBe(false);
    expect(m.title).toBe('Правда о прогрессе');
  });
});

describe('featureChatLinkModel: кромка — пять тонов и доля принятых (Д4)', () => {
  const cases: [string, Partial<FeatureIndexFeature>, { color: string }][] = [
    ['идёт', {}, { color: C.info }],
    ['ждёт тебя', { state: 'waiting', attention: { kind: 'wait', since: null, reason: null, personaId: null, sessionId: 's-x', taskId: null } }, { color: C.warning }],
    ['ждёт согласия на мерж', { state: 'merge_pending' }, { color: C.warning }],
    ['стоит', { state: 'stopped' }, { color: C.warning }],
    ['пауза', { state: 'paused', holdReason: 'manual' }, { color: C.plan }],
    ['очередь', { state: 'paused', holdReason: 'queue' }, { color: C.plan }],
    ['смержена', { state: 'merged', bucket: 'merged' }, { color: C.success }],
    ['закрыта без мержа', { state: 'closed', bucket: 'closed' }, { color: C.textMuted }],
  ];
  for (const [name, over, want] of cases) {
    it(`${name}: цвет заполнения — тон состояния`, () => {
      const m = featureChatLinkModel(feat(over), null, 's-me');
      expect(m.edge.color).toBe(want.color);
    });
  }

  it('доля — из run.stepProgress (6/44 → 14%); фолбэк — числа индекса (5/30 → 17%)', () => {
    expect(featureChatLinkModel(feat(), run({ stepProgress: sp(6, 44) }), 's-me').edge.percent).toBe(14);
    expect(featureChatLinkModel(feat({ ...indexProgress }), null, 's-me').edge.percent).toBe(17);
  });

  it('смержена — полная кромка (100%), даже когда числа меньше', () => {
    const m = featureChatLinkModel(
      feat({ state: 'merged', bucket: 'merged', ...indexProgress }),
      run({ state: 'merged', summary: { mergedAt: '2026-10-19T12:00:00Z', durationMinutes: 913, tasks: 14, steps: 12, loops: 1 } }),
      's-me',
    );
    expect(m.edge.percent).toBe(100);
    expect(m.count).toBe('12 шагов');
  });

  it('закрыта без мержа — фактическая доля, не искусственные 100%', () => {
    const m = featureChatLinkModel(feat({ state: 'closed', bucket: 'closed', ...indexProgress }), null, 's-me');
    expect(m.edge.percent).toBe(17);
  });

  it('закрыта без мержа с итогом бэка (R-Ф2, Major 1): 1 из 2 → 50%, а не однотонная кромка', () => {
    // Реальная фикстура: бэк отдаёт всем терминальным состояниям run с summary
    // (FeatureProjector: terminal → TerminalState), и closed без мержа тоже. Прежняя
    // кодша при summary оставляла sp=null → percent=null → сплошная кромка «полной
    // готовности» при 1 принятом из 2. summary — только счёт; доля — из корзин/индекса.
    const m = featureChatLinkModel(
      feat({
        state: 'closed', bucket: 'closed',
        stepsAccepted: 1, stepsTotal: 2, stepsReview: 0, stepsWork: 0, stepsNotCreated: 0, planState: 'cut',
        summary: { mergedAt: '2026-12-01T10:00:00Z', durationMinutes: 40 },
      }),
      run({ state: 'closed', closed: true, summary: { mergedAt: '2026-12-01T10:00:00Z', durationMinutes: 40, tasks: 3, steps: 2, loops: 0 } }),
      's-me',
    );
    expect(m.edge.percent, 'однотонная кромка вместо фактической доли').toBe(50);
    expect(m.count, 'счёт закрытой с итогом — «N шагов»').toBe('2 шага');
  });

  it('нет данных о шагах (ни run, ни новых полей индекса) — percent null: однотонная кромка, готовность не объявлена', () => {
    const m = featureChatLinkModel(feat(), null, 's-me');
    expect(m.edge.percent).toBeNull();
    expect(m.count).toBeNull();
    expect(m.ariaLabel, 'счёт не объявляется').not.toContain('Прогресс');
  });
});

describe('featureChatLinkModel: доступное имя и слова состояния (общий словарь)', () => {
  it('aria: полное имя → назначение → состояние → точный счёт', () => {
    const m = featureChatLinkModel(feat({ ...indexProgress }), run({ stepProgress: sp(6, 44) }), 's-me');
    expect(m.stateWord).toBe('идёт');
    expect(m.count).toBe('6 из 44');
    expect(m.ariaLabel).toBe('Фича «Правда о прогрессе» — открыть страницу фичи. Состояние: идёт. Прогресс: 6 из 44');
  });

  it('слова состояний — выход единой точки правды тега (FeatureStatusTag), своего словаря нет', () => {
    const words: [Partial<FeatureIndexFeature>, string][] = [
      [{}, 'идёт'],
      [{ state: 'waiting' }, 'ждёт вас'],
      [{ state: 'merge_pending' }, 'ждёт согласия на мерж'],
      [{ state: 'stopped' }, 'стоит'],
      [{ state: 'paused', holdReason: 'manual' }, 'на паузе'],
      [{ state: 'merged', bucket: 'merged' }, 'смержена'],
      [{ state: 'closed', bucket: 'closed' }, 'закрыта без мержа'],
      [{ state: 'not_started' }, 'не начата'],
      [{ state: 'draft' }, 'черновик'],
    ];
    for (const [over, word] of words) {
      expect(featureChatLinkModel(feat(over), null, 's-me').stateWord, `state=${over.state}`).toBe(word);
    }
  });
});

describe('featureChatLinkModel: действие тревоги (прежний маршрут)', () => {
  it('ждут в ЭТОМ чате: «Ответить здесь», цель — этот чат', () => {
    const m = featureChatLinkModel(feat({
      state: 'waiting',
      attention: { kind: 'wait', since: null, reason: 'нужен ответ', personaId: 'p-kira', sessionId: 's-me', taskId: 't-1' },
    }), null, 's-me');
    expect(m.action).toEqual({ label: 'Ответить здесь', sessionId: 's-me', toMerge: false });
  });

  it('тревога в ДРУГОМ чате: «Ответить» с id чата', () => {
    const m = featureChatLinkModel(feat({
      state: 'waiting',
      attention: { kind: 'wait', since: null, reason: 'нужен ответ', personaId: 'p-kira', sessionId: 's-alex', taskId: 't-1' },
    }), null, 's-me');
    expect(m.action).toEqual({ label: 'Ответить', sessionId: 's-alex', toMerge: false });
  });

  it('«К мержу» — ведёт на страницу (toMerge)', () => {
    const m = featureChatLinkModel(feat({ state: 'merge_pending' }), null, 's-me');
    expect(m.action).toEqual({ label: 'К мержу', sessionId: null, toMerge: true });
  });

  it('стоит в своём чате — действия нет (инвариант: «Перезапустить шаг» уже в ленте)', () => {
    const m = featureChatLinkModel(feat({
      state: 'stopped',
      attention: { kind: 'stopped', since: null, reason: null, personaId: 'p-kira', sessionId: 's-me', taskId: 't-1' },
    }), null, 's-me');
    expect(m.action).toBeNull();
  });
});
