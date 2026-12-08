// Ч3 (фича b1bbcf43, шаг Ч3): композер-остров на телефоне. Окружение — node + linkedom,
// как в MobileSheet.test: размеры читаются по inline-стилю, клики — el.click().
// Инварианты шага: двойной тап «Отправить» — одно сообщение (замок sendLockRef);
// «Без ограничений» в шторке режимов и в шторке «+» — только через подтверждение;
// во время хода при пустом поле «Стоп», с текстом — «Отправить следом»; цели ряда ≥ 40.
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { SessionTeamImplement } from '../../../features/team/types';
import { TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP } from '../../../lib/teamImplement';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// oninput сбрасываем, getComputedStyle и Selection-шим ставим как в Composer.history.test:
// без них autoResize/подсказка поля ведут себя иначе, чем в рабочем тесте соседа
(doc as unknown as { oninput?: unknown }).oninput = null;
const proto = (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype;
Object.defineProperty(proto, 'selectionStart', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[0] ?? this.value.length; } });
Object.defineProperty(proto, 'selectionEnd', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[1] ?? this.value.length; } });
Object.defineProperty(proto, 'setSelectionRange', { configurable: true, value: function (this: { _sel?: [number, number] }, s: number, e: number) { this._sel = [s, e]; } });
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// toast-модуль шлёт тосты через new CustomEvent(...) из глодла; без стаба это Node-событие,
// и linkedom-овский dispatchEvent падает на eventPhase (паттерн CommitMobile/ServicesMobile)
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
// Заметочная затравка «Спросить Claude про это» читает sessionStorage на монтировании
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react/react-dom грузятся ПОСЛЕ заглушек окружения — иначе event system захватывает
// не тот документ и onChange поля не срабатывает (так же устроен Composer.history.test)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

// SignalR на монтировании цепляет хаб — в node-тесте сети нет: мокаем модуль целиком
// plain-объектом (Proxy-фабрика в vitest ломает загрузку: модуль-thenable). Набор имён —
// как в ChatPanel.feedDays.test
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
  };
});

// Композер импортируется после заглушек окружения
const { Composer } = await import('../../Composer');

// — хелперы —

const styleOf = (el: Element | null): string => (el ? el.getAttribute('style') ?? '' : '');
const num = (style: string, prop: string): number =>
  Number(style.match(new RegExp(`(?:^|[^-])${prop}:\\s*([\\d.]+)px`))?.[1] ?? 0);

// Полный набор пропсов взрослого композера на мобиле; каждый кейс переопределяет своё
const baseProps = (over: Record<string, unknown> = {}) => ({
  sessionId: 's1',
  onSend: vi.fn(),
  onStop: vi.fn(),
  onAttach: vi.fn(),
  isGenerating: false,
  mode: 'default' as const,
  onModeChange: vi.fn(),
  attachments: [] as string[],
  onRemoveAttachment: vi.fn(),
  isMobile: true,
  ...over,
});

const roots: Root[] = [];
async function renderComposer(props: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  const propsBuilt = baseProps(props);
  await act(async () => {
    root.render(createElement(Composer, propsBuilt));
  });
  roots.push(root);
  return { root, props: propsBuilt };
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // #root живёт В body — body целиком не стираем, только лишнее вокруг него
  // (порталы шторок unmount убирает сам)
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
});

// — поиск элементов —

const sendBtn = () => doc.querySelector('button[data-composer-send]') as HTMLElement | null;
const stopBtn = () => doc.querySelector('button[data-state="stop"]') as HTMLElement | null;
const plusBtn = () => doc.querySelector('button[data-composer-row-plus]') as HTMLElement | null;
const modeBtn = () => doc.querySelector('button[data-composer-row-mode]') as HTMLElement | null;
const modeRow = (m: string) => doc.querySelector(`button[data-mode-row="${m}"]`) as HTMLElement | null;
const byText = (text: string) =>
  (Array.from(doc.body.querySelectorAll('button')) as HTMLElement[])
    .find(b => (b.textContent ?? '').includes(text)) ?? null;
// Ввод — через сеттер прототипа (value-tracker React), как в Composer.history.test:
// прямое присваивание .value трекер не видит и onChange не срабатывает. Присваивание —
// вне act, диспатч — внутри: иначе React успевает перезаписать значение своим стейтом
const typeInto = async (value: string) => {
  const ta = doc.querySelector('textarea')!;
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLTextAreaElement: { prototype: Record<string, unknown> } }).HTMLTextAreaElement.prototype, 'value',
  );
  if (desc && typeof (desc as { set?: unknown }).set === 'function') (desc as { set: (v: string) => void }).set.call(ta, value);
  else (ta as unknown as { value: string }).value = value;
  await act(async () => { ta.dispatchEvent(new win.Event('input', { bubbles: true })); });
};

describe('Ч3: двойной тап Отправить — одно сообщение (c1)', () => {
  it('два клика в одном батче шлют одну реплику', async () => {
    const { props } = await renderComposer();
    await typeInto('привет');
    const btn = sendBtn()!;
    expect(btn).toBeTruthy();
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(props.onSend).toHaveBeenCalledTimes(1);
    expect(props.onSend).toHaveBeenCalledWith('привет', []);
  });

  it('после сброса поля новый тап шлёт снова (замок не залипает)', async () => {
    const { props } = await renderComposer();
    await typeInto('первое');
    await act(async () => { sendBtn()!.click(); });
    expect(props.onSend).toHaveBeenCalledTimes(1);
    // Поле после отправки пусто, кнопка серая; новый текст — новая отправка
    await typeInto('второе');
    await act(async () => { sendBtn()!.click(); });
    expect(props.onSend).toHaveBeenCalledTimes(2);
  });
});

describe('Ч3: во время хода — «Стоп» и «Отправить следом» (c2)', () => {
  it('пустое поле при ходе: «Стоп», тап вызывает onStop', async () => {
    const { props } = await renderComposer({ isGenerating: true });
    const stop = stopBtn()!;
    expect(stop).toBeTruthy();
    expect(stop.getAttribute('aria-label')).toBe('Остановить');
    await act(async () => { stop.click(); });
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });

  it('текст в поле при ходе: «Отправить следом», тап шлёт в очередь', async () => {
    const { props } = await renderComposer({ isGenerating: true });
    await typeInto('в очередь');
    const btn = sendBtn()!;
    expect(btn.getAttribute('aria-label')).toBe('Отправить следом');
    expect(btn.getAttribute('data-state')).toBe('follow');
    await act(async () => { btn.click(); });
    expect(props.onSend).toHaveBeenCalledWith('в очередь', []);
  });
});

describe('Ч3: «Без ограничений» — только через подтверждение (c2)', () => {
  it('шторка режимов: тап по bypass не включает, диалог «Включить режим» включает', async () => {
    const { props } = await renderComposer();
    await act(async () => { modeBtn()!.click(); });
    const row = modeRow('bypass')!;
    expect(row).toBeTruthy();
    await act(async () => { row.click(); });
    // Режим не сменился без подтверждения
    expect(props.onModeChange).not.toHaveBeenCalled();
    // Диалог подтверждения открылся
    const confirm = byText('Включить режим');
    expect(confirm).toBeTruthy();
    await act(async () => { confirm!.click(); });
    expect(props.onModeChange).toHaveBeenCalledWith('bypass');
  });

  it('шторка «+»: тот же инвариант на разделе «Ход»', async () => {
    const { props } = await renderComposer();
    await act(async () => { plusBtn()!.click(); });
    const row = modeRow('bypass')!;
    expect(row).toBeTruthy();
    await act(async () => { row.click(); });
    expect(props.onModeChange).not.toHaveBeenCalled();
    const confirm = byText('Включить режим');
    expect(confirm).toBeTruthy();
    await act(async () => { confirm!.click(); });
    expect(props.onModeChange).toHaveBeenCalledWith('bypass');
  });

  it('неопасный режим включается сразу, без диалога', async () => {
    const { props } = await renderComposer();
    await act(async () => { modeBtn()!.click(); });
    await act(async () => { modeRow('acceptEdits')!.click(); });
    expect(props.onModeChange).toHaveBeenCalledWith('acceptEdits');
    // Диалог не открывался: после закрытия шторки его кнопки нет
    expect(byText('Включить режим')).toBeNull();
  });
});

describe('Ч3д: замок режима — модалка из нижнего ряда (доработка по ревью)', () => {
  // Э8: REST-гидратация до первого события team_implement — замок считается сам из
  // savedMode (teamImplementModeLocked). Ровно этот путь на мобиле давал недостижимую
  // модалку: до правки она жила внутри modeButton, а губа с ним на телефоне не рендерится
  const teamImplLocked = (): SessionTeamImplement => ({
    stage: 'planning',
    waveNumber: 0,
    plannedWaves: 0,
    autoWaves: false,
    stopped: false,
    executorPersonaIds: [],
    budget: { tasksUsed: 0, wavesUsed: 0, runsUsed: 0, retriesUsed: 0, wakeupsUsed: 0, maxTasks: 0, maxWaves: 0, maxRuns: 0, maxRetries: 0, maxWakeups: 0, maxWavesAfter: 0, maxTasksAfter: 0 },
    coordinatorNoCode: true,
    planVersion: 0,
    savedMode: 'plan',
  });

  it('тап по «Заблокирован» открывает модалку с пояснением штаба (c1)', async () => {
    const { props } = await renderComposer({ teamImplement: teamImplLocked() });
    const btn = modeBtn()!;
    expect(btn).toBeTruthy();
    expect(btn.textContent).toContain('Заблокирован');
    // Замок — не смена режима: тап открывает пояснение, onModeChange молчит
    await act(async () => { btn.click(); });
    expect(props.onModeChange).not.toHaveBeenCalled();
    // Признак именно МОДАЛКИ замка — её заголовок, а не текст тултипа: тот же текст
    // рендерится и в шторке «Режим прав» (lockedReason), поэтому проверка по тексту
    // не отличала бы модалку от шторки (дельта Р-Ч3д). Шторка режимов при этом закрыта
    const h2s = Array.from(doc.querySelectorAll('h2')).map(h => h.textContent);
    expect(h2s).toContain('Штаб планирует');
    expect(h2s).not.toContain('Режим прав');
    // Пояснение в DOM — отдельным узлом общего дерева (c2), не из нерендерящейся губы
    expect(doc.body.textContent).toContain(TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP);
  });

  it('модалка не открывается по тапу без замка, режим меняется как раньше (c2)', async () => {
    const { props } = await renderComposer();
    await act(async () => { modeBtn()!.click(); });
    // Без замка тап открывает шторку режима, а не пояснение замка
    expect(doc.body.textContent).not.toContain(TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP);
    await act(async () => { modeRow('acceptEdits')!.click(); });
    expect(props.onModeChange).toHaveBeenCalledWith('acceptEdits');
  });
});

describe('Ч3/ДР-2: цели нижнего ряда ≥ 40, ряд без чипов контекста', () => {
  it('ряд: «+», режим, «Отправить» — каждая цель не меньше 40×40; отправка есть в пустом поле', async () => {
    await renderComposer();
    const row = doc.querySelector('[data-composer-row]')!;
    expect(row).toBeTruthy();
    for (const btn of [plusBtn(), modeBtn(), sendBtn()]) {
      expect(btn).toBeTruthy();
      expect(num(styleOf(btn), 'height')).toBeGreaterThanOrEqual(40);
    }
    // ДР-2 (К3): чипы контекста («Где»/«Чем») ушли в строку контекста — в ряду их
    // нет; ряд держит только цели, поэтому подпись режима не прячется под чипом
    expect(doc.querySelector('[data-composer-row-context]')).toBeNull();
    expect(doc.querySelector('[data-chip-where]')).toBeNull();
    expect(doc.querySelector('[data-chip-answer]')).toBeNull();
  });

  it('«Разговор без рук» и микрофон — свои цели ряда (ДР-2, К3)', async () => {
    // Микрофон рисуется только при поддержке Web Speech (detectSpeechSupport читает
    // window) — в node-окружении её объявляем сами
    const w = win as unknown as { SpeechRecognition?: unknown };
    w.SpeechRecognition = function SpeechRecognition() {};
    try {
      await renderComposer({ onToggleVoiceMode: vi.fn() });
      const talk = doc.querySelector('button[aria-label="Режим разговора"]') as HTMLElement | null;
      const mic = doc.querySelector('button[aria-label="Голосовой ввод"]') as HTMLElement | null;
      // «Разговор без рук» больше не теряется: раньше на мобиле его в ряду не было вовсе
      expect(talk).toBeTruthy();
      expect(num(styleOf(talk), 'width'), 'цель «Разговор без рук»').toBeGreaterThanOrEqual(40);
      expect(num(styleOf(talk), 'height'), 'цель «Разговор без рук»').toBeGreaterThanOrEqual(40);
      // Микрофон — отдельной целью, а не подменой «Отправить» при пустом поле
      expect(mic).toBeTruthy();
      expect(num(styleOf(mic), 'height'), 'цель микрофона').toBeGreaterThanOrEqual(40);
      expect(sendBtn(), 'отправка в пустом поле остаётся на месте').toBeTruthy();
    } finally {
      delete w.SpeechRecognition;
    }
  });
});

// — Ч5д: ход штаба на мобиле идёт через гейты handleSend (доработка по ревью R-Ч5) —

const teamPersona = (id: string, name: string) => ({ id, ownerId: 'u1', name, handle: id });

// Открыть шторку «Обсудить с командой» и выбрать первого участника:
// без участника кнопка запуска задизейблена (дискуссия требует хотя бы одного)
const openTeamSheet = async () => {
  const teamBtn = doc.querySelector('[data-composer-row-team]') as HTMLElement | null;
  expect(teamBtn).toBeTruthy();
  await act(async () => { teamBtn!.click(); });
  const row = doc.querySelector('[data-team-row="p1"]') as HTMLElement | null;
  expect(row).toBeTruthy();
  await act(async () => { row!.click(); });
};

describe('Ч5д: ход штаба на мобиле — гейты и отказ', () => {
  it('execBlocked не пускает ход штаба: onSend молчит, шторка открыта, текст цел (c4)', async () => {
    const { props } = await renderComposer({
      isProjectChat: true,
      personas: [teamPersona('p1', 'Вера'), teamPersona('p2', 'Глеб')],
      project: { id: 'pr1', capabilities: { exec: { available: false, reason: 'устройство офлайн' } } },
    });
    await openTeamSheet();
    await typeInto('обсудим план');
    await act(async () => { (doc.querySelector('[data-testid="team-start"]') as HTMLElement).click(); });
    expect(props.onSend).not.toHaveBeenCalled();
    // Шторка осталась открытой, текст в поле цел
    expect(doc.querySelector('[data-testid="team-start"]')).toBeTruthy();
    expect((doc.querySelector('textarea') as HTMLTextAreaElement).value).toBe('обсудим план');
  });

  it('отказ отправки: тост-ошибка, шторка открыта, текст цел (c2)', async () => {
    const onSend = vi.fn(() => { throw new Error('сеть отвалилась'); });
    const { props } = await renderComposer({
      isProjectChat: true,
      personas: [teamPersona('p1', 'Вера')],
      onSend,
    });
    const toasts: Array<{ title: string; body: string; kind?: string }> = [];
    const onToast = (e: Event) => { toasts.push((e as CustomEvent).detail); };
    win.addEventListener('cc-local-toast', onToast);
    try {
      await openTeamSheet();
      await typeInto('обсудим план');
      await act(async () => { (doc.querySelector('[data-testid="team-start"]') as HTMLElement).click(); });
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(toasts.length).toBe(1);
      expect(toasts[0].kind).toBe('error');
      // Шторка открыта, текст цел
      expect(doc.querySelector('[data-testid="team-start"]')).toBeTruthy();
      expect((doc.querySelector('textarea') as HTMLTextAreaElement).value).toBe('обсудим план');
    } finally {
      win.removeEventListener('cc-local-toast', onToast);
    }
  });
});
