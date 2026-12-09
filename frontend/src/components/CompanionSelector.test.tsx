// Ш8: селектор собеседника один — в композере. Его триггер несёт data-testid=companion-selector
// во всех формах (никого не выбрано / выбрана персона / выбран .md-агент / закрыто по праву),
// поэтому тест СЧИТАЕТ его в реальном рендере: в штатном композере ровно один, ребёнку
// (childFeatures) и без права смены — ни одного. Гейты не ослаблены: при companionLocked
// единственный триггер выключен с видимой причиной и выбор не происходит; в общем проекте
// (isSharedProject → sharedProject, п.17 карты — включая владельца) глобальные персоны
// из списка убраны.
// Окружение — node + linkedom, как в __tests__/Composer.childFeatures.test.tsx: тот же
// композер и те же заглушки транспорта/хуков; здесь без замера полосы — ширина не проверяется.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';
import { parseHTML } from 'linkedom';
import type { AgentInfo, Persona, Project } from '../types';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document
// (тот же шим, что в Composer.childFeatures.test.tsx:24)
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// Открытое меню «⋯» ищет прокручиваемых предков через getComputedStyle — в linkedom его нет
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', getPropertyValue: () => '' }));
// Пустый localStorage → useActionVisibility берёт дефолт: цикл и дерево свёрнуты в «⋯»
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
// Наблюдатель высоты поля (Composer) читает entries[0].target — без записи он падает
vi.stubGlobal('ResizeObserver', class {
  cb: (entries: unknown[]) => void;
  constructor(cb: (entries: unknown[]) => void) { this.cb = cb; }
  observe(el: unknown) { this.cb([{ target: el }]); }
  unobserve() {}
  disconnect() {}
});
Object.defineProperty((win as unknown as { HTMLElement: { prototype: object } }).HTMLElement.prototype, 'clientWidth', { get: () => 0 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react/react-dom — ПОСЛЕ стабов: canUseDOM вычисляется на загрузке react-dom
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

// Стор контекста чата подписывается на SignalR на уровне модуля: в node относительный
// '/hubs/session' не резолвится (HttpConnection бросает при импорте) — транспорт заглушён
vi.mock('../lib/signalr', () => ({
  onMessage: () => () => {},
  onReconnected: () => () => {},
}));
vi.mock('../hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ hasSpeech: false, isListening: false, recSeconds: 0, startMic: () => {}, stopMic: () => {} }),
}));
vi.mock('../hooks/useHandsFree', () => ({
  useHandsFree: () => ({
    phase: 'off', active: false, buffer: '', barren: 0, warned: false, seq: 0,
    start: () => {}, stop: () => {}, abort: () => {},
  }),
}));
vi.mock('../hooks/useMicLevel', () => ({
  useMicLevel: () => ({ reportMicDead: () => {}, reportCycleEnd: () => {}, reportEngineHeard: () => {}, reportCycleStart: () => {} }),
}));

const { CompanionSelector, COMPANION_LOCKED_HINT, COMPANION_SELECTOR_TESTID } = await import('./CompanionSelector');
const { Composer } = await import('./Composer');

const PERSONA = {
  id: 'per-1', ownerId: 'u-1', name: 'Светлана', role: 'Дизайнер', handle: 'designer',
  scope: 'project', projectId: 'proj1',
} as Persona;
// Глобальная персона: в общем проекте (sharedProject) её в списке нет — её даёт композеру
// только не-участник; здесь она нужна, чтобы проверка «убрана» не была вакуумом
const GLOBAL_PERSONA = {
  id: 'per-2', ownerId: 'u-1', name: 'Артём', role: 'DevOps', handle: 'artem', scope: 'global',
} as Persona;
const AGENT = { fileName: 'scout', name: 'Разведчик', description: 'Ищет по репозиторию' } as AgentInfo;

const SEL = `[data-testid="${COMPANION_SELECTOR_TESTID}"]`;
const countSel = () => doc.querySelectorAll(SEL).length;
const textOf = () => doc.getElementById('root')!.textContent ?? '';
// Узел триггера: querySelector отдаёт Element — клик и атрибуты читаем на HTMLElement
function selEl(): HTMLElement {
  const el = doc.querySelector(SEL);
  expect(el, 'триггера под data-testid нет').not.toBeNull();
  return el as HTMLElement;
}

// Рендер держит дерево до конца кейса: после unmount в DOM нечего считать. Снимает его
// afterEach — без снятия следующий кейс увидел бы прошлое дерево
let detach: (() => void) | null = null;
afterEach(() => { const f = detach; detach = null; if (f) f(); });

function render(node: ReactElement): void {
  const prev = detach; detach = null; if (prev) prev();
  const root = createRoot(doc.getElementById('root')!);
  act(() => { root.render(node); });
  detach = () => act(() => { root.unmount(); });
}
// Клик и состояние после него — через await act, как в Composer.childFeatures.test.tsx:135
async function click(el: HTMLElement) {
  await act(async () => { el.click(); });
  await act(async () => {});
}

type SelProps = Parameters<typeof CompanionSelector>[0];
function renderSelector(props: Partial<SelProps>): void {
  render(createElement(CompanionSelector, {
    personas: [PERSONA], agents: [], selectedPersona: null, selectedAgentName: null,
    onSelect: () => {}, ...props,
  }));
}

describe('CompanionSelector: ровно один триггер с data-testid во всех формах', () => {
  it('никто не выбран — один', () => {
    renderSelector({});
    expect(countSel(), 'триггера нет или их больше одного').toBe(1);
  });

  it('выбрана персона — один', () => {
    renderSelector({ selectedPersona: PERSONA });
    expect(countSel()).toBe(1);
  });

  it('выбран .md-агент — один', () => {
    renderSelector({ agents: [AGENT], selectedAgentName: 'scout' });
    expect(countSel()).toBe(1);
  });

  it('нечего выбирать (пустые списки) — селектора нет вовсе', () => {
    renderSelector({ personas: [] });
    expect(countSel(), 'селектор без выбора').toBe(0);
  });
});

describe('CompanionSelector: закрыто по праву (companionLocked)', () => {
  it('триггер под testid выключен, причина видима текстом, клик ничего не меняет', async () => {
    render(createElement(CompanionSelector, {
      personas: [PERSONA], agents: [], selectedPersona: null, selectedAgentName: null,
      onSelect: () => {}, locked: true,
    }));
    const btn = selEl();
    expect(btn.getAttribute('disabled'), 'триггер при locked не выключен').not.toBeNull();
    expect(textOf(), 'причины смены в разметке нет').toContain(COMPANION_LOCKED_HINT);
    // Мутация «вернуть выбор при locked» (обычный триггер вместо выключенного) краснит
    // всё ниже: disabled нет, а после клика открылся бы список персон
    await click(btn);
    expect(textOf(), 'при locked открылся список персон').not.toContain('Светлана');
    expect(countSel(), 'после клика по выключенному триггеру их стало больше').toBe(1);
  });
});

describe('CompanionSelector: общий проект (isMember → sharedProject) — глобальные вне списка', () => {
  it('sharedProject: своей команды достаточно, глобальная персона из списка убрана', async () => {
    render(createElement(CompanionSelector, {
      personas: [PERSONA, GLOBAL_PERSONA], agents: [], selectedPersona: null, selectedAgentName: null,
      onSelect: () => {}, sharedProject: true,
    }));
    await click(selEl());
    expect(textOf(), 'в общем проекте в списке есть глобальная персона').not.toContain('Артём');
    expect(textOf(), 'своей команды в общем проекте не видно').toContain('Светлана');
  });

  it('не общий проект: та же глобальная персона в списке есть', async () => {
    render(createElement(CompanionSelector, {
      personas: [PERSONA, GLOBAL_PERSONA], agents: [], selectedPersona: null, selectedAgentName: null,
      onSelect: () => {},
    }));
    await click(selEl());
    expect(textOf(), 'вне общего проекта глобальная персона скрыта').toContain('Артём');
  });
});

// ——— Композер: единственный селектор и его гейты (тот же рендер, что в childFeatures-тесте) ———

// Переопределяются только те пропсы, которые в ComposerProps и так необязательны:
// расшаривать Partial<> по всему набору нельзя — обязательные пропсы стали бы undefined
type ComposerOverrides = {
  childFeatures?: string[];
  canPickCompanion?: boolean;
  onCompanionChange?: (() => void) | undefined;
  companionLocked?: boolean;
  project?: Project | null;
  personas?: Persona[];
};

function renderComposer(props: ComposerOverrides & { sessionId: string }): void {
  render(createElement(Composer, {
    onSend: () => {}, onStop: () => {}, onAttach: () => {}, onRemoveAttachment: () => {}, isGenerating: false,
    mode: 'default', onModeChange: () => {}, attachments: [], skills: [],
    model: 'sonnet', onModelChange: () => {},
    onToggleWorkLoop: () => {}, onToggleVoiceMode: () => {}, onToggleWorktree: () => {},
    personas: [PERSONA], agents: [], selectedPersona: null, selectedAgentName: null,
    canPickCompanion: true, onCompanionChange: () => {},
    ...props,
  }));
}

describe('Composer: селектор собеседника один, гейты не ослаблены', () => {
  it('взрослому с правом смены — ровно один companion-selector в композере', () => {
    renderComposer({ sessionId: 'adult-1' });
    expect(countSel(), 'селекторов больше одного или нет вовсе').toBe(1);
  });

  it('ребёнку (childFeatures) — ни одного', () => {
    renderComposer({ sessionId: 'kid-1', childFeatures: ['text', 'attachFromSubject', 'voiceInput'] });
    expect(countSel(), 'селектор показан ребёнку').toBe(0);
  });

  it('без права смены (canPickCompanion=false или нет колбэка) — ни одного', () => {
    renderComposer({ sessionId: 'adult-2', canPickCompanion: false });
    expect(countSel(), 'селектор без canPickCompanion').toBe(0);
    renderComposer({ sessionId: 'adult-3', onCompanionChange: undefined });
    expect(countSel(), 'селектор без обработчика смены').toBe(0);
  });

  it('закрытому по праву (companionLocked): один и тот же триггер выключен с причиной', () => {
    renderComposer({ sessionId: 'adult-4', companionLocked: true });
    expect(countSel(), 'при locked селекторов больше одного').toBe(1);
    expect(selEl().getAttribute('disabled'), 'при locked триггер не выключен').not.toBeNull();
    expect(textOf(), 'при locked нет причины в разметке').toContain(COMPANION_LOCKED_HINT);
  });
});

// Хвост Ч4 (п.17 карты): sharedProject — «проект общий», а не «я участник». У ВЛАДЕЛЬЦА
// общего проекта (myRole='owner') глобальные персоны убраны так же, как у участника.
// Мутация «вернуть sharedProject={isMember}» в Composer краснит первый кейс: owner не
// участник, и Артём вернулся бы в список
const SHARED_OWNER = { id: 'proj-shared', name: 'Общий', myRole: 'owner' } as Project;

describe('Composer: владелец общего проекта — глобальные персоны убраны (п.17 карты)', () => {
  it('владелец (myRole=owner): группы «Глобальные» нет, пояснение есть, команда проекта на месте', async () => {
    renderComposer({
      sessionId: 'owner-1', project: SHARED_OWNER,
      personas: [PERSONA, GLOBAL_PERSONA],
    });
    await click(selEl());
    expect(textOf(), 'у владельца общего проекта в списке есть глобальная персона').not.toContain('Артём');
    expect(textOf(), 'нет пояснения, почему группы «Глобальные» нет').toContain('Глобальные персоны в общем проекте недоступны');
    expect(textOf(), 'своей команды в общем проекте не видно').toContain('Светлана');
  });

  it('личный проект (myRole нет): глобальная персона на месте', async () => {
    renderComposer({ sessionId: 'own-1', personas: [PERSONA, GLOBAL_PERSONA] });
    await click(selEl());
    expect(textOf(), 'в личном проекте глобальная персона скрыта').toContain('Артём');
    expect(textOf(), 'в личном проекте пояснение про общий проект не к месту').not.toContain('в общем проекте недоступны');
  });
});
