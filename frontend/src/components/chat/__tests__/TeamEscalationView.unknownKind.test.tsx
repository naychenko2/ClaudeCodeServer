// Снятие бюджета (фича «Снять бюджетные лимиты», 12.12.2026): вид budgetExhausted
// убран из объединения TeamEscalationKind, НО в старых транскриптах истории карточки
// этого вида лежат ВМЕСТЕ С ДЕЙСТВИЯМИ (extend/finish пришёл со старого бэка).
// Правило: незнакомый вид показывается только текстом — ни кнопок, ни поля ответа,
// ни отправок RespondTeamEscalation, даже если actions пришли в истории. У известных
// видов (feature_stalled, discussionOutcome) действия сохраняются. Рендер настоящий —
// linkedom + createRoot, тот же паттерн, что у TeamEscalationView.featureStalled.test.tsx
import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseHTML } from 'linkedom';
import type { ChatItem, TeamEscalation, TeamEscalationKind } from '../../../types';
import type { TeamEscalationChatContext } from '../contexts';
import { teamEscalationCtxMode } from '../../../lib/teamImplement';

// MarkdownContent тянет react-markdown/mermaid/подсветку — в тесте карточки нужен
// только факт «details из карточки отрисовались»; голос и аватар персоны не нужны
vi.mock('../MarkdownContent', () => ({
  MarkdownContent: (props: { text: string }) => createElement('div', null, props.text),
}));
vi.mock('../VoiceMicButton', () => ({ VoiceMicButton: () => null }));
// Пути моков — ОТКАТИТЕЛЬНО от __tests__/ (тест лежит на уровень глубже вьюхи):
// '../../lib/personas' из теста указал бы в components/lib и не подменил бы импорт
vi.mock('../../../lib/personas', () => ({
  getPersonaById: () => undefined,
  ensurePersonasLoaded: async () => {},
  usePersonasVersion: () => 0,
}));
vi.mock('../../../features/personas/PersonaAvatar', () => ({ PersonaAvatar: () => null }));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
// В linkedom нет isEventSupported('input') — шим, как в соседних тестах карточек
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react/react-dom — ПОСЛЕ стабов: canUseDOM и isEventSupported('input') вычисляются
// на загрузке react-dom (тот же порядок, что в TeamEscalationView.featureStalled.test.tsx)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

const { TeamEscalationView } = await import('../TeamEscalationView');
const { TeamEscalationContext } = await import('../contexts');

type EscalationItem = Extract<ChatItem, { kind: 'team_escalation' }>;

// Действия СТАРОЙ карточки budgetExhausted: так их слал бэкенд до снятия бюджета
const LEGACY_ACTIONS = [
  { id: 'extend', label: 'Поднять бюджет' },
  { id: 'finish', label: 'Завершить итерацию' },
];

function card(escalation: Partial<TeamEscalation> & { kind: TeamEscalationKind }): EscalationItem {
  return {
    kind: 'team_escalation',
    escalationId: 'e1',
    escalation: {
      id: 'e1', title: 'Бюджет итерации исчерпан', details: 'Продолжать нечем.',
      actions: LEGACY_ACTIONS, taskId: null, wave: 4,
      resolved: false, chosenActionId: null, ...escalation,
    },
  };
}

const mounted: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  while (mounted.length) { const r = mounted.pop()!; await act(async () => { r.unmount(); }); }
});

async function renderCard(item: EscalationItem, ctx: TeamEscalationChatContext | null) {
  const root = createRoot(doc.getElementById('root')!);
  mounted.push(root);
  await act(async () => {
    root.render(createElement(
      TeamEscalationContext.Provider, { value: ctx },
      createElement(TeamEscalationView, { item, online: true }),
    ));
  });
  return doc.getElementById('root')!;
}

const staffCtx = (calls: string[]): TeamEscalationChatContext => ({
  staff: true,
  onRespond: (id, actionId) => { calls.push(`${id}:${actionId ?? ''}`); },
});

describe('незнакомый вид карточки остановки — текст без действий', () => {
  it('старый budgetExhausted из истории: текст виден, 0 кнопок, 0 полей ответа, 0 отправок', async () => {
    // 'budgetExhausted' снят из объединения — в живом коде его нет, но в истории лежит
    const calls: string[] = [];
    const item = card({ kind: 'budgetExhausted' as TeamEscalationKind });
    const root = await renderCard(item, staffCtx(calls));
    expect(root.textContent).toContain('Бюджет итерации исчерпан');
    expect(root.textContent).toContain('Продолжать нечем.');
    expect(root.querySelectorAll('button')).toHaveLength(0);
    expect(root.querySelectorAll('textarea')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('произвольный незнакомый wire-токен с действиями в истории — так же только текст', async () => {
    const calls: string[] = [];
    const item = card({ kind: 'какой-то-новый-вид' as TeamEscalationKind });
    const root = await renderCard(item, staffCtx(calls));
    expect(root.textContent).toContain('Бюджет итерации исчерпан');
    expect(root.querySelectorAll('button')).toHaveLength(0);
    expect(root.querySelectorAll('textarea')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  // Регрессия в обе стороны: фильтр неизвестного вида НЕ должен задеть известные
  it('feature_stalled: действия сохранены и активны в штабном чате', async () => {
    const item = card({
      kind: 'feature_stalled', title: 'Фича стоит',
      actions: [{ id: 'continue', label: 'Продолжить' }],
    });
    const root = await renderCard(item, staffCtx([]));
    const btn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Продолжить');
    expect(btn).toBeTruthy();
    expect((btn as HTMLButtonElement).disabled).toBe(false);
  });

  it('discussionOutcome: действия сохранены и активны вне штаба (единая точка ctx)', async () => {
    const item = card({
      kind: 'discussionOutcome', title: 'Обсуждение кончилось без итога',
      actions: [{ id: 'startFeature', label: 'Завести фичу' }],
    });
    // ctx строится ТАК ЖЕ, как в ChatPanel (teamEscalationCtxMode — единая точка)
    const mode = teamEscalationCtxMode(false, [item]);
    expect(mode).toBe('discussion');
    const ctx: TeamEscalationChatContext | null = mode
      ? { onRespond: () => {}, coordinatorTurnActive: false, staff: mode === 'staff' }
      : null;
    const root = await renderCard(item, ctx);
    const btn = Array.from(root.querySelectorAll('button')).find(b => b.textContent === 'Завести фичу');
    expect(btn).toBeTruthy();
    expect((btn as HTMLButtonElement).disabled).toBe(false);
  });
});