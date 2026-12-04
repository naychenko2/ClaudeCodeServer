// Экран B (CLI-TUI-17): headless-кадры и поведение на реальных адаптерах (живой
// CatalogStore, настоящий CommandRegistry, FeedBackedRenderer → FakeLive). Сценарии —
// по образцу ide-jv-b: одиночный клик лишь меняет focused; Enter/двойной клик
// активируют; Memo Enter отправляет/ставит в очередь, Shift+Enter добавляет строку;
// вкладки retained; в permission безопасный Enter = deny; theme без сброса дерева.

import test from 'node:test';
import assert from 'node:assert/strict';

import { PERSONAL_SCOPE_KEY, projectScopeKey } from '../src/catalog/store.ts';
import type { SessionStatusDto } from '../src/api/types.ts';
import type { PendingMessage } from '../src/protocol/serverMessages.ts';
import { createCommandRegistry } from '../src/terminal/commands.ts';
import { COMMAND_UI_TABLE, JV_COMMAND_NAMES, JvCommands } from '../src/tui/jsvision/commands.ts';
import { cellWidth } from '../src/tui/cells.ts';
import { STATUS_ROLE_KEYS, aiHomeThemes } from '../src/tui/jsvision/theme.ts';
import { makeJvHarness, type JvHarness } from './helpers/jsvision-harness.ts';

/** Кадр очереди — тот же PendingMessage, что приносит сервер. */
function pendingMsg(id: string, text: string): PendingMessage {
  return {
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-11-30T11:00:00.000Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  };
}

/**
 * Дать завершиться цепочке промисов (fetch → команда → снимник) и deferred-пейнту
 * цикла: микротask'ов может быть несколько, поэтому ждём макротask — он гарантированно
 * после всех накопившихся микротaskов.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Дождаться строки в кадре — а не паузы: цепочка выбора (fetch → смена → отказ → лента
 * → кадр) длиннее одного макротаска, и «подождать settle()» держит тест на скорости
 * машины. Не дождёмся за потолок — false: тест краснеет сам, а не висит.
 */
async function waitForFrame(h: JvHarness, needle: string, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (h.frameText().includes(needle)) return true;
    await settle();
  }
  return h.frameText().includes(needle);
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** Цвет ячейки кадра (1-based, как locate): доказательство «роль темы дорисована до экрана». */
function cellColor(h: JvHarness, x: number, y: number): { fg: string; bg: string } {
  const cell = h.app.loop.renderRoot.buffer().rows()[y - 1]![x - 1]!;
  return { fg: String(cell.fg), bg: String(cell.bg) };
}

test('120×40: один Window, SplitView с разделителем, три вкладки', () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const f = h.frameText();
    assert.equal(count(f, '╔'), 1, 'окно в кадре должно быть ровно одно');
    // Presence of the SplitView's navigator: its section labels and the project list.
    assert.ok(f.includes('Проекты') && f.includes('AI Home'), 'нет панели навигатора SplitView');
    for (const tab of ['Разговор', 'Очередь', 'Контекст']) {
      assert.ok(f.includes(tab), `вкладка «${tab}» не в кадре`);
    }
  } finally {
    h.app.stop();
  }
});

test('80×24: та же форма B', () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    const f = h.frameText();
    assert.equal(count(f, '╔'), 1);
    assert.ok(f.includes('Проекты') && f.includes('AI Home'), 'нет панели навигатора SplitView');
    for (const tab of ['Разговор', 'Очередь', 'Контекст']) {
      assert.ok(f.includes(tab), `вкладка «${tab}» не в кадре`);
    }
  } finally {
    h.app.stop();
  }
});

test('50×24: SplitView-навигатора нет; Alt+1 открывает Dialog навигатора', () => {
  const h = makeJvHarness({ width: 50, height: 24 });
  try {
    const f = h.frameText();
    // Compact: панель навигатора (и её разделитель) скрыты — её меток в кадре нет.
    assert.ok(!f.includes('Проекты'), 'в compact режиме панель навигатора SplitView видна');
    h.key('1', { alt: true });
    const opened = h.frameText();
    assert.ok(opened.includes('Проекты и чаты'), 'Alt+1 не открыл Dialog навигатора');
    assert.ok(opened.includes('AI Home'), 'в Dialog нет списка проектов');
  } finally {
    h.app.stop();
  }
});

test('permission: безопасный Enter = deny (не allow)', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.live.publish({ permissionCount: 1, permission: { toolName: 'Bash', toolInput: { command: 'npm run lint:design' } } });
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Разрешение инструмента'), 'Dialog разрешения не открылся по снимку');
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.permissionAnswers, ['n'], 'Enter должен отвечать deny — безопасный исход');
  } finally {
    h.app.stop();
  }
});

test('одиночный клик — только focus; два Enter одного действия — ровно один open', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('AI Home');
    assert.ok(project !== null, 'проект AI Home не в списке');
    h.doubleClick(project!.x, project!.y); // двойной клик активирует проект
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Проектный чат'), 'после активации проекта его чаты не появились');

    const chat = h.locate('Проектный чат');
    assert.ok(chat !== null);
    h.click(chat!.x, chat!.y); // одиночный клик — только focus
    assert.equal(h.log.opened.length, 0, 'одиночный клик открыл чат');

    h.key('enter');
    h.key('enter'); // второй intent того же действия — пока первый в полёте
    await settle();
    assert.deepEqual(h.log.opened, ['c10'], 'два Enter дали не ровно один open');
  } finally {
    h.app.stop();
  }
});

test('двойной клик по строке чата — ровно один open', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('AI Home');
    h.doubleClick(project!.x, project!.y);
    await settle();
    const chat = h.locate('Второй проектный');
    assert.ok(chat !== null);
    h.doubleClick(chat!.x, chat!.y);
    await settle();
    assert.deepEqual(h.log.opened, ['c11'], 'двойной клик дал не ровно один open');
  } finally {
    h.app.stop();
  }
});

test('Memo: пустой Enter — 0 send; Enter с текстом — ровно 1 send и чистый черновик', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.app.focusComposer();
    h.key('enter');
    assert.equal(h.log.sends.length, 0, 'пустой Enter что-то отправил');
    h.typeText('Привет');
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.sends, ['Привет']);
    assert.equal(h.app.draftText, '', 'черновик не очищен после отправки');
  } finally {
    h.app.stop();
  }
});

test('во время хода: Enter даёт ровно один вызов, сообщение видно в очереди DataGrid', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('AI Home');
    h.doubleClick(project!.x, project!.y);
    await settle();
    h.app.focusComposer();
    h.live.setBusy(true);
    h.live.publish({ pending: [pendingMsg('q1', 'Второе')] });
    await settle();
    h.typeText('Второе');
    h.key('enter');
    await settle();
    assert.equal(h.log.sends.length, 1, 'во время хода Enter дал не ровно один вызов');
    h.key('о', { alt: true }); // вкладка «Очередь»
    const f = h.frameText();
    assert.ok(f.includes('Второе'), 'сообщение очереди не в DataGrid');
    assert.ok(f.includes('Ожидают отправки: 1'), 'сводка очереди не верна');
  } finally {
    h.app.stop();
  }
});

test('Shift+Enter — 0 send и +1 строка черновика', () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.app.focusComposer();
    h.typeText('Первая');
    h.key('enter', { shift: true });
    h.typeText('Вторая');
    assert.equal(h.log.sends.length, 0, 'Shift+Enter отправил текст');
    assert.equal(h.app.draftText, 'Первая\nВторая', 'Shift+Enter не добавил строку');
  } finally {
    h.app.stop();
  }
});

test('DataGrid restore/remove — только через именованные команды, ровно один dispatch', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('AI Home');
    h.doubleClick(project!.x, project!.y);
    await settle();
    h.live.publish({ pending: [pendingMsg('q1', 'Очередное')] });
    await settle();
    h.key('о', { alt: true });
    const row = h.locate('Очередное');
    assert.ok(row !== null, 'строка очереди не в кадре');
    h.click(row!.x, row!.y); // focus строки
    h.key('enter'); // активация → jv.queueRestore: ровно один вызов
    assert.equal(h.app.draftText, 'Очередное', 'restore не вернул текст в черновик');

    // remove — по кнопке: одна строка ленты, без второго dispatch. Restore открыл
    // «Разговор» (текст возвращается в композер) — к кнопке возвращаемся на вкладку.
    h.key('о', { alt: true });
    const remove = h.locate('× Убрать');
    assert.ok(remove !== null, 'кнопка удаления очереди не в кадре');
    h.click(remove!.x, remove!.y);
    await settle();
    // Отклик действия — строка ленты: она видна на «Разговоре» (одна лента, не вторая).
    h.key('р', { alt: true });
    const f = h.frameText();
    assert.equal(count(f, 'остаётся в очереди'), 1, 'remove дал не ровно один отклик');
  } finally {
    h.app.stop();
  }
});

test('cycle вкладок, resize 120→50→80 и смена темы: черновик и прокрутка ленты сохранены', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Длинная лента: лента открыта у конца (CLI-W3-2), поднялись выше конца колесом
    // и запомним первую видимую строку — именно такая позиция обязана пережить цикл.
    const feed: Array<{ kind: 'print'; text: string; style: 'plain' }> = [];
    for (let i = 0; i < 40; i += 1) feed.push({ kind: 'print', text: `строка-ленты-${i + 1}`, style: 'plain' });
    h.live.publish({ feed });
    await settle();
    for (let i = 0; i < 3; i += 1) h.wheel(60, 15, 'up');
    await settle();
    // CLI-W3-3: строки ленты без маркера «› » — тонок сам текст строки.
    const token = (line: string): string => /(строка-ленты-\d+)/.exec(line)?.[1] ?? '';
    const scrolled = h.frame();
    const firstFeedToken = scrolled.map(token).find((t) => t.length > 0) ?? '';
    assert.ok(firstFeedToken.length > 0, 'после прокрутки в ленте нет ни одной строки');
    assert.ok(!scrolled.some((row) => row.includes('строка-ленты-40')), 'после ↑ колесом конец ленты всё ещё виден — позиция не выше конца');

    h.app.focusComposer();
    h.typeText('черновик');

    // Cycle: «Разговор»→«Контекст»→«Очередь»→«Разговор» — все три страницы retained.
    for (const tab of ['к', 'о', 'р']) h.key(tab, { alt: true });
    h.resize(50, 24);
    h.resize(80, 24);
    h.key('t', { ctrl: true }); // light→dark
    await settle();

    assert.equal(h.app.draftText, 'черновик', 'cycle/resize/смена темы затёрли черновик');
    const after = h.frame();
    const stillFeedToken = after.map(token).find((t) => t.length > 0) ?? '';
    // Та же первая видимая строка ленты: прокрутка не сбилась (ширина кадра меняется —
    // сравнивается содержимое ленты, не вся строка кадра).
    assert.equal(stillFeedToken, firstFeedToken, 'прокрутка ленты сбилась при cycle/resize/теме');
    assert.equal(h.app.theme, 'dark', 'Ctrl+T не сменил тему');
  } finally {
    h.app.stop();
  }
});

test('поздний снимок старого чата не меняет ленту и заголовок нового', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('AI Home');
    h.doubleClick(project!.x, project!.y);
    await settle();
    const chat = h.locate('Проектный чат');
    h.click(chat!.x, chat!.y);
    h.key('enter');
    await settle();
    assert.ok(h.frameText().includes('Проектный чат'), 'заголовок не о новом чате');
    h.live.publishStale(); // кадр older revision с чужим содержимым
    await settle();
    const f = h.frameText();
    assert.ok(!f.includes('СТАРЫЙ-КАДР'), 'поздний снимок старого чата попал в ленту');
    assert.ok(f.includes('Проектный чат'), 'поздний снимок изменил заголовок');
  } finally {
    h.app.stop();
  }
});

test('отказ action закрывается сообщением в ленте, без unhandled rejection', async () => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => { seen.push(reason); };
  process.on('unhandledRejection', onRejection);
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Открытие чата, которого сервер не отдаёт (404 в fake-fetch): отказ — строка ленты.
    const chat = h.locate('Другой личный');
    assert.ok(chat !== null);
    h.click(chat!.x, chat!.y);
    h.key('enter');
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('! '), 'отказ открытия не стал строкой ленты');
    await settle();
    assert.equal(seen.length, 0, `unhandled rejection: ${JSON.stringify(seen.map(String))}`);
  } finally {
    process.off('unhandledRejection', onRejection);
    h.app.stop();
  }
});

test('Stop через StatusItem — ровно один interrupt', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.live.setBusy(true);
    h.live.publish({}); // новый кадр: статусная модель «во время хода» с item «Esc Стоп»
    await settle();
    const item = h.locate('Esc Стоп');
    assert.ok(item !== null, 'context-dependent статус не показал «Esc Стоп» во время хода');
    h.click(item!.x, item!.y);
    await settle();
    assert.equal(h.log.interrupts, 1, 'клик StatusItem дал не ровно один interrupt');
  } finally {
    h.app.stop();
  }
});

test('команды экрана зарегистрированы в реестре цикла (enabled/disabled — общий)', () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Disabled по состоянии: во время покоя jv.stop выключен, jv.send — при пустом черновике.
    assert.equal(h.app.loop.isCommandEnabled(JvCommands.stop), false, 'jv.stop не должен быть enabled в покое');
    assert.equal(h.app.loop.isCommandEnabled(JvCommands.send), false, 'jv.send не должен быть enabled при пустом черновике');
    h.app.focusComposer();
    h.typeText('x');
    assert.equal(h.app.loop.isCommandEnabled(JvCommands.send), true, 'jv.send не включился при непустом черновике');
  } finally {
    h.app.stop();
  }
});

// ── доработка CLI-TUI-18: дефекты живой приёмки (8cf46456) ─────────────────────

test('навигатор: «Enter К списку» из фильтра ведёт фокус к первому непустому списку, Enter открывает чат', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.key('1', { alt: true }); // Alt+1 — фокус в навигатор (его фильтр)
    h.key('enter'); // «Enter К списку»: ↓ в однострочном Input водит каретку, не список
    await settle();
    const frame = h.frameText();
    assert.ok(frame.includes('Enter Открыть'), 'после Enter из фильтра статус не о списке');
    h.key('enter'); // первый непустой список — проекты, первая строка — «Личное»
    await settle();
    assert.ok(h.frameText().includes('Личный чат'), 'выбор «Личного» не показал его чаты');
    h.key('enter'); // фокус остался на списке проектов — следующий Enter снимает выбор
    await settle();
    // Цепочка фокуса навигатора: проекты → чаты («Недавних» больше нет, CLI-W2-3).
    h.key('tab'); // Tab от списка проектов — сразу к списку чатов
    h.key('enter'); // Enter по фокусной строке чата — открытие
    await settle();
    assert.deepEqual(h.log.opened, ['c1'], 'Enter по строке чата не открыл её');
    const opened = h.frameText();
    assert.ok(opened.includes('Личное · Личный чат'), 'шапка не о открытом чате');
    assert.ok(opened.includes('Enter Открыть'), 'статус не о выделенной строке чата');
    assert.ok(!opened.includes('Ctrl+F Фильтр'), 'модель проектов при выделенной строке чата');
  } finally {
    h.app.stop();
  }
});

test('навигатор: чат открывается и двойным кликом в Dialog’е на 50 колонках', async () => {
  const h = makeJvHarness({ width: 50, height: 24 });
  try {
    h.key('1', { alt: true }); // компактная форма — Dialog «Проекты и чаты»
    await settle();
    assert.ok(h.frameText().includes('Проекты и чаты'), 'Alt+1 не открыл Dialog');
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'чата нет в Dialog’е');
    h.doubleClick(chat!.x, chat!.y);
    await settle();
    assert.deepEqual(h.log.opened, ['c1'], 'двойной клик в Dialog’е не открыл чат');
    assert.ok(!h.frameText().includes('Проекты и чаты'), 'открытие из Dialog’а не закрыло сам Dialog');
  } finally {
    h.app.stop();
  }
});

test('навигатор: «Личное» — personal-выбор реестра; шапка и статус без имени прежнего проекта', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('AI Home');
    assert.ok(project !== null);
    h.doubleClick(project!.x, project!.y); // контекст — проект «AI Home»
    await settle();
    assert.ok(h.frameText().includes('AI Home · Новый чат'), 'шапка не о выбранном проекте');
    const personal = h.locate('Личное');
    assert.ok(personal !== null, '«Личного» нет в списке проектов');
    h.doubleClick(personal!.x, personal!.y); // выбор «Личного» — /use personal, а не отказ
    await settle();
    // Выбор дошёл до реестра (тот же ContextStore, что читает REPL): пустой id личного
    // ScopeRow в /use — «Проект не найден», и контекст остался бы о прежнем проекте.
    assert.equal(h.context.current.projectId, null, 'выбор «Личного» не применился в контексте');
    assert.ok(h.frameText().includes('Личное · Новый чат'), 'шапка осталась о прежнем проекте при списке личных чатов');
    // Строка списка проектов «AI Home · 2» в кадре есть всегда — проверяем именно
    // шапку и строку статуса, а не весь кадр.
    const lines = h.frame();
    const titleLine = lines.find((line) => line.includes('· Новый чат')) ?? '';
    assert.ok(!titleLine.includes('AI Home'), 'имя прежнего проекта осталось в шапке');
    const statusLineText = lines.find((line) => line.includes('в очереди')) ?? '';
    assert.ok(statusLineText.includes('Личное'), 'строка статуса не о «Личном»');
    assert.ok(!statusLineText.includes('AI Home'), 'имя прежнего проекта осталось в статусе');
    assert.ok(h.frameText().includes('Личный чат'), 'чаты «Личного» не показаны');
  } finally {
    h.app.stop();
  }
});

test('статус: пустой список чатов — область навигатора, а не «Enter Открыть» без строки', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const project = h.locate('Мастерская');
    assert.ok(project !== null);
    h.doubleClick(project!.x, project!.y); // «Мастерская» — один чат
    await settle();
    h.key('tab'); // фокус к списку чатов: там есть строка — модель чатов законна
    await settle();
    assert.ok(h.frameText().includes('Enter Открыть'), 'модель чатов при непустом списке');
    // Пустой список при фокусе на списке: «Личное» без фильтра — два чата; с фильтром,
    // не имеющим чата, — пуст. Текст ставится в буфер сигнала напрямую (тот же путь,
    // что печать Input), не трогая фокус.
    (h.app as unknown as { navFilter: { set(v: string): void } }).navFilter.set('нет-такого');
    await settle();
    const f = h.frameText();
    assert.ok(!f.includes('Enter Открыть'), 'подсказка открытия при пустом списке');
    assert.ok(f.includes('Alt+2 Разговор'), 'модель навигатора не показалась при пустом списке');
  } finally {
    h.app.stop();
  }
});

test('фильтр: «Esc Очистить» в Dialog’е снимает текст, Dialog остаётся открытым', async () => {
  const h = makeJvHarness({ width: 50, height: 24 });
  try {
    h.key('1', { alt: true });
    await settle();
    h.typeText('нет-такого'); // фокус после Alt+1 — на фильтре Dialog’а
    await settle();
    assert.ok(h.frameText().includes('Проекты и чаты'), 'фильтр закрыл Dialog раньше времени');
    h.key('escape');
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Проекты и чаты'), 'Esc закрыл Dialog вместо «Очистить»');
    assert.ok(f.includes('AI Home'), 'текст фильтра не снялся — список остался пустым');
  } finally {
    h.app.stop();
  }
});

test('композер: «Shift+Enter Строка» из статуса снята (живой терминал её не выполняет; поведение — в тесте Shift+Enter)', () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.app.focusComposer();
    const f = h.frameText();
    assert.ok(f.includes('Enter Отправить'), 'модель статуса композера не показана');
    assert.ok(!f.includes('Shift+Enter'), 'подсказка переноса, которого живой терминал не даёт');
  } finally {
    h.app.stop();
  }
});

// ── доработка CLI-TUI-19 (финальное ревью dffa5720) ─────────────────────────────

test('навигатор без «Недавних» (120 колонок): раздела нет, чаты по активности, Enter открывает', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const f = h.frameText();
    assert.ok(!f.includes('Недавние'), 'в навигаторе остался раздел «Недавние»');
    assert.ok(f.includes('Проекты') && f.includes('Чаты'), 'у навигатора пропала своя секция');

    // Порядок чатов «Личного» — по активности (тот же compareRows, что в сторе):
    // «Личный чат» (29.11) строкой выше «Другого личного» (28.11).
    const first = h.locate('Личный чат');
    const second = h.locate('Другой личный');
    assert.ok(first !== null && second !== null, 'личных чатов нет в кадре');
    assert.ok(first.y < second.y, 'чаты не по updated_at по убыванию');

    h.key('1', { alt: true }); // фокус на фильтре навигатора
    h.key('enter');            // «Enter К списку» — первый непустой: проекты («Личное»)
    await settle();
    h.key('tab');              // цепочка фокуса: проекты → чаты, без промежуточной секции
    h.key('enter');            // Enter по фокусной строке чата — существующий openChat
    await settle();
    assert.deepEqual(h.log.opened, ['c1'], 'Enter по строке чата не открыл её');
    assert.ok(h.frameText().includes('Личное · Личный чат'), 'шапка не о открытом чате');
  } finally {
    h.app.stop();
  }
});

test('навигатор без «Недавних» (50 колонок): в Dialog две секции, чаты по активности, открытие закрывает Dialog', async () => {
  const h = makeJvHarness({ width: 50, height: 24 });
  try {
    h.key('1', { alt: true }); // компактная форма — Dialog «Проекты и чаты»
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Проекты и чаты'), 'Alt+1 не открыл Dialog');
    assert.ok(!f.includes('Недавние'), 'в Dialog остался раздел «Недавние»');
    assert.ok(f.includes('Чаты'), 'в Dialog нет своей секции чатов');

    // Тот же порядок по активности и в Dialog: первый чат «Личного» — свежий.
    const first = h.locate('Личный чат');
    const second = h.locate('Другой личный');
    assert.ok(first !== null && second !== null, 'личных чатов нет в Dialog');
    assert.ok(first.y < second.y, 'чаты в Dialog не по updated_at по убыванию');

    h.doubleClick(first.x, first.y);
    await settle();
    assert.deepEqual(h.log.opened, ['c1'], 'двойной клик в Dialog не открыл чат');
    assert.ok(!h.frameText().includes('Проекты и чаты'), 'открытие из Dialog не закрыло сам Dialog');
  } finally {
    h.app.stop();
  }
});

test('guard открытия: пока первый /use в полёте, второй выбор не трогает список и шапку', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let useCalls = 0;
  const h = makeJvHarness({
    width: 120, height: 40,
    // A-выбор («AI Home») идёт через реальный /use → GET /api/projects: он на gate,
    // пока тест его не поднимет — «открытие в полёте» на настоящем реестре.
    gateFetch: (url) => {
      if (/\/api\/projects$/.test(url)) { useCalls += 1; return gate; }
      return null;
    },
  });
  try {
    const a = h.locate('AI Home');
    assert.ok(a !== null);
    h.doubleClick(a.x, a.y); // A: реестр на gate — область ещё не подтверждена
    await settle();
    // Навигатор публикуется только подтверждённым исходом очереди: пока /use A в
    // полёте, список и шапка остаются прежними (оптимистичного переключения нет).
    assert.ok(!h.frameText().includes('Проектный чат'), 'навигатор переключился на A до подтверждения');

    const b = h.locate('Мастерская');
    assert.ok(b !== null);
    h.doubleClick(b.x, b.y); // B: пока A в полёте — intent подавлен ДО побочных эффектов
    await settle();
    assert.ok(!h.frameText().includes('Чат мастерской'), 'список чатов переключился на B от подавленного intent');

    release();
    await settle();
    const after = h.frameText();
    assert.ok(after.includes('AI Home · Новый чат'), 'шапка не о A после завершения его /use');
    assert.ok(after.includes('Проектный чат'), 'список не о A после release');
    assert.equal(h.context.current.projectId, 'p1', 'контекст не о A');
    assert.equal(useCalls, 1, 'подавленный intent дошёл до реестра');
  } finally {
    h.app.stop();
  }
});

// ── CLI-W2-4: цветовые роли и конкурентность смены темы ─────────────────────────

test('тема: 100 переключений light/dark не пересоздают дерево и не плодят слушателей; поздний кадр тему не откатывает', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const loop = h.app.loop;
    const renderRoot = loop.renderRoot;
    const rootView = (renderRoot as unknown as { rootView: unknown }).rootView;
    const listenersBefore = h.live.listenerCount();
    const frameBefore = h.frameText();

    for (let i = 0; i < 100; i += 1) h.key('t', { ctrl: true });
    await settle();

    // Чётное число — исходная тема; цикл, render root и дерево — те же объекты:
    // setTheme меняет карту ролей, а не конструкцию (мутация «пересобрать дерево
    // при смене темы» краснит ровно эту проверку).
    assert.equal(h.app.theme, 'light', 'чётное число переключений не вернуло исходную тему');
    assert.equal(h.app.loop, loop, 'смена темы пересоздала цикл');
    assert.equal(h.app.loop.renderRoot, renderRoot, 'смена темы пересоздала render root');
    assert.equal((h.app.loop.renderRoot as unknown as { rootView: unknown }).rootView, rootView, 'смена темы пересоздала дерево');
    assert.equal(h.live.listenerCount(), listenersBefore, 'смена темы приплодила слушателей');
    assert.equal(h.frameText(), frameBefore, '100 переключений изменили кадр');

    // Поздний кадр старого снимника не меняет выбранную тему.
    h.key('t', { ctrl: true });
    await settle();
    assert.equal(h.app.theme, 'dark', 'Ctrl+T не сменил тему');
    h.live.publishStale();
    await settle();
    assert.equal(h.app.theme, 'dark', 'поздний снимок откатил выбранную тему');
    // Зонд — «П» из «Помощь»: не хоткей-буква (та красится hotkey-ролью), а обычный
    // текст плашки.
    const menu = h.locate('Помощь');
    assert.ok(menu !== null, 'меню нет в кадре');
    const dark = aiHomeThemes.dark;
    const cell = cellColor(h, menu.x, menu.y);
    assert.equal(cell.fg, dark.menuBar.fg, 'тёмная тема: текст меню не onNavInk');
    assert.equal(cell.bg, dark.menuBar.bg, 'тёмная тема: плашка меню не navInk');
  } finally {
    h.app.stop();
  }
});

test('статусные роли дорисованы до экрана: маркеры «! » «✓ » «· » в цветах ролей темы, working — на вкладке «Контекст»', async () => {
  const h = makeJvHarness({ width: 120, height: 40, theme: 'light' });
  try {
    const light = aiHomeThemes.light;
    h.live.presentExternal({ kind: 'print', text: 'Чат создан', style: 'success' });
    h.live.presentExternal({ kind: 'print', text: 'Отказ хода', style: 'error' });
    h.live.presentExternal({ kind: 'status', text: 'Связь потеряна', style: 'error', event: true });
    h.live.presentExternal({ kind: 'status', text: 'Связь восстановлена', style: 'muted', event: true });
    await settle();
    const f = h.frameText();
    // Маркер остаётся текстом строки при любом тоне — цвет добавляется, не заменяет.
    assert.ok(f.includes('✓ Чат создан'), 'success-строка не с маркером «✓ »');
    assert.ok(f.includes('! Отказ хода'), 'error-строка не с маркером «! »');
    assert.ok(f.includes('· Связь потеряна'), 'status-событие не с маркером «· »');
    assert.ok(f.includes('· Связь восстановлена'), 'status-событие пропало из ленты');
    const at = (text: string): { x: number; y: number } => {
      const pos = h.locate(text);
      assert.ok(pos !== null, `«${text}» нет в кадре`);
      return pos;
    };
    const successPos = at('Чат создан');
    assert.equal(cellColor(h, successPos.x, successPos.y).fg, light[STATUS_ROLE_KEYS.success].fg, 'success-строка не в цвете роли statusSuccessText');
    const failurePos = at('Отказ хода');
    assert.equal(cellColor(h, failurePos.x, failurePos.y).fg, light[STATUS_ROLE_KEYS.error].fg, 'error-строка не в цвете роли statusErrorText');
    // Статусная роль — парой целиком (R-CLI-W4-THEME, major 2): белая ошибка на красном
    // фоне своей роли (row «statusErrorText, dangerText»), а не белым по фону окна;
    // маркер «! » при этом остаётся текстом строки — без цвета строка различима им.
    assert.equal(cellColor(h, failurePos.x, failurePos.y).bg, light[STATUS_ROLE_KEYS.error].bg, 'error-строка не на красном фоне своей роли');
    const severePos = at('Связь потеряна');
    assert.equal(cellColor(h, severePos.x, severePos.y).fg, light[STATUS_ROLE_KEYS.error].fg, 'error-status не в цвете роли statusErrorText');
    assert.equal(cellColor(h, severePos.x, severePos.y).bg, light[STATUS_ROLE_KEYS.error].bg, 'error-status не на красном фоне своей роли');
    const plainPos = at('Связь восстановлена');
    assert.equal(cellColor(h, plainPos.x, plainPos.y).fg, light.windowInactive.fg, 'обычный status не приглушённый текст');

    // Живая строка состояния — роль 'working': цвет активности при тексте,
    // описывающем состояние.
    h.live.setBusy(true);
    h.live.publish({});
    await settle();
    h.key('3', { alt: true }); // вкладка «Контекст»
    await settle();
    const statePos = at('Модель отвечает');
    assert.equal(cellColor(h, statePos.x, statePos.y).fg, light[STATUS_ROLE_KEYS.working].fg, 'строка состояния не в цвете роли statusWorkingText');
  } finally {
    h.app.stop();
  }
});

// ── CLI-W2-5: живая строка активности, настройки чата, конкурентность смены ──────────

/** Предельная длина имени и пути в живой строке — те же константы, что держит экран. */
const ACTIVITY_TOOL_MAX = 32;
const ACTIVITY_PATH_MAX = 48;

test('activity: живая строка показывает ход и sanitized/усечённый инструмент; терминальные кадры очищают её; tool_* добавляют 0 строк ленты', async () => {
  // Кадр 140 шире обычного: блок длинного пути требует, чтобы неусечённая строка (90
  // ячеек) вмещалась в панель целиком — иначе «нет усечения» неотличимо от отсечения краем.
  const h = makeJvHarness({ width: 140, height: 40 });
  try {
    // Транзиентные status-строки tool_* — те же, что печатает контроллер в ходе:
    // в ленту они не входят (event-отметки нет), активность — в живой строке.
    h.live.setBusy(true);
    h.live.publish({
      feed: [
        { kind: 'status', text: 'Ход · claude-sonnet-5-5 · default', style: 'muted' },
        { kind: 'status', text: 'Размышление…', style: 'plain' },
        { kind: 'status', text: 'Инструмент: Read…', style: 'plain' },
      ],
      activity: { phase: 'tool', toolName: 'Read' },
    });
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Инструмент: Read'), 'живая строка не показывает текущий инструмент');
    assert.ok(!f.includes('· Инструмент: Read'), 'транзиентная status-строка инструмента попала в ленту');
    assert.ok(!f.includes('· Размышление…'), 'транзиентная status-строка размышления попала в ленту');

    // Санитизация: OSC/CSI имени до строки не доходят.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Bash\u001b[31m' } });
    await settle();
    const f2 = h.frameText();
    assert.ok(f2.includes('Инструмент: Bash'), 'имя после санитизации не стало текстом');
    assert.ok(!f2.includes('[31m'), 'CSI имени остался в строке');

    // Усечение: длинное имя ограничено и помечено; метка этапа — тоже.
    h.live.publish({ activity: { phase: 'progress', toolName: 'o'.repeat(60), label: 'этап ' + 'л'.repeat(40) } });
    await settle();
    const line = h.frame().find((row) => row.includes('Инструмент: o')) ?? '';
    assert.ok(line.length > 0, 'усечённое имя не в строке');
    const toolPart = /^(o+)/.exec(line.slice(line.indexOf('Инструмент: ') + 12))?.[1] ?? '';
    assert.ok(toolPart.length <= ACTIVITY_TOOL_MAX, `имя не усечено (${toolPart.length} ячеек)`);
    assert.ok(line.includes('…'), 'усечение не помечено');

    // Путь текущего вызова (CLI-W4-ACTIVITY): одна строка «Инструмент: Read / путь»,
    // без дубликата и без записи в ленту.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' } });
    await settle();
    const fPath = h.frameText();
    assert.ok(fPath.includes('Инструмент: Read / cli/README.md'), 'путь текущего вызова не в живой строке');
    assert.equal(fPath.split('Инструмент: Read / cli/README.md').length - 1, 1, 'строка инструмента продублирована на экране');
    assert.ok(!fPath.includes('· Инструмент: Read /'), 'строка инструмента с путём попала в ленту');

    // «Контекст» сохраняет сведения о ходе, но не повторяет путь: он один на экран.
    h.key('к', { alt: true });
    await settle();
    const fCtx = h.frameText();
    assert.ok(fCtx.includes('Инструмент: Read'), 'вкладка «Контекст» не показывает текущий шаг');
    assert.ok(!fCtx.includes('cli/README.md'), '«Контекст» повторяет путь вызова');
    h.key('р', { alt: true });
    await settle();
    assert.ok(h.frameText().includes('Инструмент: Read / cli/README.md'), 'возврат в «Разговор» потерял строку с путём');

    // Новый вызов без пути — только имя: ни разделителя, ни заглушки.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read' } });
    await settle();
    const fNo = h.frameText();
    assert.ok(fNo.includes('Инструмент: Read'), 'имя без пути пропало из строки');
    assert.ok(!fNo.includes('Инструмент: Read /'), 'разделитель пути появился при отсутствии пути');

    // Небезопасный путь: управляющие символы вычищаются до текста.
    h.live.publish({ activity: { phase: 'running', toolName: 'Read', toolPath: 'cli\u001b[31m/README.md' } });
    await settle();
    const fSan = h.frameText();
    assert.ok(fSan.includes('Инструмент: Read / cli/README.md'), 'путь после санитизации не стал текстом');
    assert.ok(!fSan.includes('[31m'), 'CSI пути остался в строке');

    // Путь из одних управляющих символов — «пути нет»: ни разделителя, ни пустого хвоста.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: '\u001b[31m' } });
    await settle();
    const fEmpty = h.frameText();
    assert.ok(fEmpty.includes('Инструмент: Read'), 'имя пропало из-за пустого после очистки пути');
    assert.ok(!fEmpty.includes('Инструмент: Read /'), 'пустой после очистки путь оставил разделитель');

    // Длинный путь усечён по ячейкам и помечен (тот же приём, что у имени).
    // Срез — по длине фактического префикса строки, не по магическому смещению.
    // Кадр 140: панель строки при 120 держит 83 ячейки, неусечённая строка (90)
    // обрезалась бы её краем и «отсутствие усечения» выглядело отсечением; при 140 она
    // влезает целиком — длина сегмента мерится сама, а не край панели.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: 'docs/' + 'п'.repeat(60) + '.md' } });
    await settle();
    const pathPrefix = 'Инструмент: Read / ';
    const linePath = h.frame().find((row) => row.includes(pathPrefix)) ?? '';
    assert.ok(linePath.length > 0, 'длинный путь не усечён в строке');
    // Сегмент пути — непрерывный токен сразу за префиксом (путь теста без пробелов):
    // до первого пробела — за ним только дополнение строки и рамка панели.
    const shownTail = linePath.slice(linePath.indexOf(pathPrefix) + pathPrefix.length).split(/\s/)[0] ?? '';
    // Фазовое многоточие ('tool' заканчивает строку «…» сама) снимается отдельно от метки
    // усечения: после него остаётся весь показанный путь, включая 'docs/'.
    assert.ok(shownTail.endsWith('…'), 'строка не заканчивается фазовым многоточием');
    const shownPath = shownTail.slice(0, -1);
    assert.ok(shownPath.startsWith('docs/'), 'показанный путь не начинается с «docs/»');
    // Вход — 68 ячеек; показан ровно лимит: 47 содержимого + метка. Ровная длина и есть
    // факт усечения: без неё сегмент был бы длиннее лимита (мутация это и ловит).
    assert.equal(cellWidth(shownPath), ACTIVITY_PATH_MAX, `путь не усечён по лимиту (${cellWidth(shownPath)} ячеек)`);
    // Своя метка усечения на конце пути — двойное «…» (метка + фаза), а не одно фазовое.
    assert.ok(shownPath.endsWith('…'), 'усечение пути не помечено своей «…» (отличить от фазового)');

    // tool_result: строка говорит «завершён» без имени и без пути — кадр их не называет.
    h.live.publish({ activity: { phase: 'completed', completedWith: 'ok' } });
    await settle();
    const fDone = h.frameText();
    assert.ok(fDone.includes('Инструмент завершён'), 'завершённый шаг не показан');
    assert.ok(!fDone.includes('cli/README.md') && !fDone.includes('docs/п'), 'путь прежнего вызова остался в строке завершения');

    // Терминальный кадр хода (result) снимает активность (controller: «за пределами хода
    // текущего шага нет»): строка очищается, событие остаётся в ленте.
    h.live.setBusy(false);
    h.live.publish({ feed: [{ kind: 'status', text: 'Итог: success · 1.0 с', style: 'muted', event: true }], activity: null });
    await settle();
    const f3 = h.frameText();
    assert.ok(f3.includes('· Итог: success'), 'итог хода не в ленте');
    assert.ok(!f3.includes('Инструмент'), 'живая строка сохранила шаг после конца хода');
  } finally {
    h.app.stop();
  }
});

// Сценарий c1 (CLI-W4-ACTIVITY): один реальный send → ожидание → одна строка
// инструмента с путём → конец хода. Отправка ровно одна, строка ровно одна,
// записей в ленту строка не добавляет.
test('activity: один send — ожидание, затем ровно одна строка «Инструмент: Read / путь», после конца — ноль', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    const feedBefore = h.live.snapshot().feed.length;
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.sends, ['Привет'], 'отправка была не одной');
    assert.ok(h.frameText().includes(ACK_TEXT), 'ожидание до первого кадра не показано');

    // Первый кадр шага с явным путём: вытесняет ожидание, одна строка, без записей в ленту.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' } });
    await settle();
    const f = h.frameText();
    assert.equal(count(f, 'Инструмент: Read / cli/README.md'), 1, 'строка инструмента заняла не один слот');
    assert.ok(!f.includes(ACK_TEXT), 'ожидание осталось рядом с фазой шага');
    assert.equal(h.live.snapshot().feed.length, feedBefore, 'строка инструмента добавила запись в ленту');

    // Новый вызов без пути — имя без разделителя (тот же слот, по-прежнему один).
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read' } });
    await settle();
    const f2 = h.frameText();
    assert.ok(f2.includes('Инструмент: Read') && !f2.includes('Инструмент: Read /'), 'имя без пути получило разделитель');

    // Конец хода: строк инструмента ноль.
    h.live.publish({ activity: null });
    await settle();
    assert.ok(!h.frameText().includes('Инструмент'), 'после конца хода осталась строка инструмента');
  } finally {
    h.app.stop();
  }
});

// Доработка 00201d74: второй tool_use того же id контроллер сливает в ту же активность
// (фазу сохраняет, путь добавляет, status-строку не печатает, в ленту не входит).
// Стык через экран: строка инструмента — по-прежнему ровно одна, с путём.
test('activity: обновление шага повтором кадра — одна строка «Инструмент: Read / путь», лента не тронута', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    await openPersonalChat(h);
    h.live.setBusy(true);
    const feedBefore = h.live.snapshot().feed.length;

    // Кадр 1 (ранняя карточка сервера): имя без пути + его транзиентная status-строка.
    h.live.publish({
      feed: [...h.live.snapshot().feed, { kind: 'status', text: 'Инструмент: Read…', style: 'plain' }],
      activity: { phase: 'tool', toolName: 'Read' },
    });
    await settle();
    let f = h.frameText();
    assert.ok(f.includes('Инструмент: Read'), 'первый кадр не стал живой строкой');
    assert.ok(!f.includes('· Инструмент: Read'), 'транзиентная status-строка попала в ленту');

    // Кадр 2 того же id: контроллер не диспатчит повтор — он обновляет активность на
    // месте (тот же кадр вида, без новых строк). Экран обязан показать ровно одну строку с путём.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' } });
    await settle();
    f = h.frameText();
    assert.equal(count(f, 'Инструмент: Read / cli/README.md'), 1, 'строка с путём не одна на экране');
    assert.ok(!f.includes('· Инструмент: Read'), 'повтор кадра добавил строку в ленту');
    assert.equal(h.live.snapshot().feed.length, feedBefore + 1, 'повтор кадра дал запись в ленту снимника');

    // Повторный кадр того же состояния (контроллер поднимает тот же снимник): строка
    // не наслаивается второй раз — с путём она остаётся ровно одна.
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' } });
    await settle();
    f = h.frameText();
    assert.equal(count(f, 'Инструмент: Read / cli/README.md'), 1, 'повтор того же шага наслоил строку');
  } finally {
    h.app.stop();
  }
});

test('settings: вкладка «Контекст» показывает persona/model/mode; смена идёт только командой и применяется живым видом', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    h.key('к', { alt: true });
    await settle();
    let f = h.frameText();
    assert.ok(f.includes('Собеседник') && f.includes('pers-kira'), 'вкладка не показывает собеседника');
    assert.ok(f.includes('Режим') && f.includes('default'), 'вкладка не показывает режим');
    assert.ok(f.includes('Модель'), 'у вкладки нет строки модели');

    // Диалог настроек: текущие значения и действия (Ctrl+E).
    h.key('e', { ctrl: true });
    await settle();
    f = h.frameText();
    assert.ok(f.includes('Настройки чата'), 'Ctrl+E не открыл диалог настроек');
    // Список персон загружен на открытии чата (один GET, CLI-W3-5): строка — именем.
    assert.ok(f.includes('Собеседник: Кира · kira') && f.includes('Режим: default'), 'диалог не показывает текущие настройки');

    // Режим: существующий picker; опасный режим подписан, умолчание не меняется.
    const modeAction = h.locate('Сменить режим');
    assert.ok(modeAction !== null, 'у диалога нет действия смены режима');
    h.doubleClick(modeAction.x, modeAction.y);
    await settle();
    f = h.frameText();
    assert.ok(f.includes('Режим прав чата'), 'picker режима не открылся');
    assert.ok(f.includes('bypass') && f.includes('опасно'), 'опасный режим не подписан');
    assert.ok(f.includes('auto · Авто'), 'режим auto нельзя выбрать из списка');
    const accept = h.locate('acceptEdits');
    assert.ok(accept !== null, 'в списке нет режима');
    h.doubleClick(accept.x, accept.y);
    await settle();
    assert.deepEqual(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode'), ['PUT /api/chats/c1/mode'], 'смена режима дала не ровно один запрос');
    assert.ok(h.frameText().includes('acceptEdits'), 'новый режим не в вкладке «Контекст»');

    // Модель: варианты — существующий GET /api/models; смена — один PUT и живой вид.
    h.key('e', { ctrl: true });
    await settle();
    const modelAction = h.locate('Сменить модель');
    assert.ok(modelAction !== null, 'у диалога нет действия смены модели');
    h.doubleClick(modelAction.x, modelAction.y);
    await settle();
    const modelRow = h.locate('claude-haiku-4-5');
    assert.ok(modelRow !== null, 'список моделей не из каталога сервера');
    h.doubleClick(modelRow.x, modelRow.y);
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1').length, 1, 'смена модели дала не ровно один запрос');
    assert.ok(h.frameText().includes('claude-haiku-4-5'), 'новая модель не в вкладке');

    // Собеседник: варианты — существующий GET /api/personas; смена — один POST.
    h.key('e', { ctrl: true });
    await settle();
    const personaAction = h.locate('Сменить собеседника');
    assert.ok(personaAction !== null, 'у диалога нет действия смены собеседника');
    h.doubleClick(personaAction.x, personaAction.y);
    await settle();
    const maya = h.locate('Майя');
    assert.ok(maya !== null, 'список персон не из сервера');
    h.doubleClick(maya.x, maya.y);
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'POST /api/chats/c1/persona').length, 1, 'смена собеседника дала не ровно один запрос');
    assert.ok(h.frameText().includes('pers-maya'), 'новый собеседник не в вкладке');
  } finally {
    h.app.stop();
  }
});

test('settings: отказ сохраняет прежний выбор и не даёт unhandled rejection; повторный Enter — одна команда; диалог без выбора не трогает сервер', async () => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => { seen.push(reason); };
  process.on('unhandledRejection', onRejection);
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();

    // Открыть и закрыть без выбора — ни одного запроса к серверу.
    h.key('e', { ctrl: true });
    await settle();
    assert.ok(h.frameText().includes('Настройки чата'), 'диалог не открылся');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог');
    assert.equal(h.log.requests.filter((r) => r.startsWith('PUT') || r.startsWith('POST')).length, 0, 'закрытие без выбора дало запрос к серверу');

    // Открыть picker режима и отказаться (Esc): прежний выбор («default») остался,
    // ни одной команды и запроса, в ленте нет библиотечного 'cancel' как значения;
    // цепочка ведёт к диалогу настроек (тот же шаг, что до открытия пикера).
    h.key('e', { ctrl: true });
    await settle();
    const modeAction = h.locate('Сменить режим');
    assert.ok(modeAction !== null);
    const cmdBefore = h.log.commands.length; // открытие чата — своя команда, её не считаем
    h.doubleClick(modeAction.x, modeAction.y);
    await settle();
    assert.ok(h.frameText().includes('Режим прав чата'), 'picker не открылся');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Режим прав чата'), 'Esc не закрыл picker');
    assert.ok(h.frameText().includes('Настройки чата'), 'отказ в пикере не вернул к диалогу');
    assert.equal(h.log.commands.length, cmdBefore, `отказ в пикере дал команды: ${JSON.stringify(h.log.commands.slice(cmdBefore))}`);
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length, 0, 'отказ изменил режим');
    assert.ok(!h.frameText().includes('Неизвестный режим'), 'отказ дал ошибку в ленте');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог');
    h.key('к', { alt: true });
    await settle();
    assert.ok(h.frameText().includes('default'), 'отказ изменил показанный режим');

    // Двойной клик и немедленный Enter по той же строке — ровно одна смена.
    // Строку выбираем клавиатурой (фокус после открытия списка — на нём), а не мышью:
    // в этом окне имя режима есть и в строке «Режим: …» самого диалога — locate по нему
    // не различает строку состояния и пункт выбора.
    h.key('e', { ctrl: true });
    await settle();
    const modeAction2 = h.locate('Сменить режим');
    assert.ok(modeAction2 !== null);
    h.click(modeAction2.x, modeAction2.y); // focus строки
    h.key('enter'); // активация → picker режима
    await settle();
    assert.ok(h.frameText().includes('Режим прав чата'), 'picker режима не открылся');
    const accept = h.locate('Авто-правки');
    assert.ok(accept !== null, 'в списке нет режима');
    h.click(accept.x, accept.y); // focus строки
    h.key('enter'); // подтверждение
    h.key('enter'); // второй intent того же подтверждения
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length, 1, 'двойное подтверждение дало не одну смену');

    await settle();
    assert.equal(seen.length, 0, `unhandled rejection: ${JSON.stringify(seen.map(String))}`);
  } finally {
    process.off('unhandledRejection', onRejection);
    h.app.stop();
  }
});

// ── CLI-W2-5 доработка: отказ в пикере значения и строка собеседника (дефекты c8f50600, 11e26191) ──

test('settings: Esc в каждом из трёх пикеров значения — отказ: 0 команд, 0 запросов, «cancel» в ленте нет', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    // Открытие чата — свои команды; чтение списков (GET /personas, GET /models) — штатная
    // часть пикера. Считаем прирост команд и запросов СМЕНЫ (PUT/POST) после каждого отказа.
    const cmdBase = h.log.commands.length;
    const changeRequests = (): number => h.log.requests.filter((r) => r.startsWith('PUT') || r.startsWith('POST')).length;
    const reqBase = changeRequests();

    for (const action of ['Сменить собеседника', 'Сменить модель', 'Сменить режим']) {
      h.key('e', { ctrl: true });
      await settle();
      const item = h.locate(action);
      assert.ok(item !== null, `у диалога нет действия: ${action}`);
      h.doubleClick(item.x, item.y);
      await settle();
      const title = action === 'Сменить собеседника' ? 'Собеседник чата' : action === 'Сменить модель' ? 'Модель чата' : 'Режим прав чата';
      assert.ok(h.frameText().includes(title), `picker не открылся: ${action}`);
      h.key('escape');
      await settle();
      const f = h.frameText();
      assert.ok(!f.includes(title), `Esc не закрыл picker: ${action}`);
      // Цепочка предсказуема: отказ возвращает к диалогу, тот же чат, те же значения.
      assert.ok(f.includes('Настройки чата'), `отказ в пикере не вернул к диалогу: ${action}`);
      // Тот же собеседник, что и до отказа: значение не изменилось. Имя — по списку,
      // загруженному на открытии этого чата (один GET, CLI-W3-5): он живёт до смены чата,
      // поэтому одинаково во всех трёх цепочках.
      const shown = 'Собеседник: Кира · kira';
      assert.ok(f.includes(shown) && f.includes('Режим: default'), `отказ изменил показанные значения: ${action}`);
      // Библиотечный 'cancel' не стал значением: ни строки команды, ни ошибки «не найдена/неизвестный».
      assert.ok(!f.includes('cancel'), `"cancel" попал в кадр: ${action}`);
      assert.ok(!f.includes('не найдена') && !f.includes('Неизвестный режим'), `отказ дал ошибку в ленте: ${action}`);
      assert.equal(h.log.commands.length, cmdBase, `отказ в пикере дал команды: ${JSON.stringify(h.log.commands.slice(cmdBase))}`);
      assert.equal(changeRequests(), reqBase, `отказ в пикере дал запросы смены: ${JSON.stringify(h.log.requests.filter((r) => r.startsWith('PUT') || r.startsWith('POST')))}`);
      // Возврат к диалогу закрыт Esc — тоже без команды и запроса.
      h.key('escape');
      await settle();
      assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог');
      assert.equal(h.log.commands.length, cmdBase, `закрытие диалога дало команды: ${JSON.stringify(h.log.commands.slice(cmdBase))}`);
      assert.equal(changeRequests(), reqBase, `закрытие диалога дало запросы смены: ${JSON.stringify(h.log.requests.filter((r) => r.startsWith('PUT') || r.startsWith('POST')))}`);
    }
  } finally {
    h.app.stop();
  }
});

test('settings: собеседника знает только DTO чата — строка «Собеседник» заполнена, не пуста', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    // Состояние дефекта 11e26191: живой канал знает режим (так его делает session_started —
    // собеседника этот кадр на wire не несёт вовсе), а DTO этого же чата его имеет.
    h.live.setSettingsForTest({ model: null, mode: 'plan', personaId: null });
    h.key('e', { ctrl: true });
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Настройки чата'), 'Ctrl+E не открыл диалог');
    // Значение берётся из DTO чата (живой кадр собеседника не несёт), имя — из списка,
    // загруженного на открытии этого чата (один GET, CLI-W3-5).
    assert.ok(f.includes('Собеседник: Кира · kira'), 'строка «Собеседник» пуста при personaId в DTO чата');
    // Живое значение остаётся живым: режим из канала не подменяется DTO.
    assert.ok(f.includes('Режим: plan'), 'живой режим не показан');
  } finally {
    h.app.stop();
  }
});

// Дефект f27efd28: «Собеседник: » + 36-символьный UUID переносился на вторую строку
// Text'а высотой 1 и уходил из кадра. Терминалы 34/46/48 дают диалоги 32/38/38
// (compact: 38, при экране уже — width−2; internal 30/36/36): рамка Dialog'а
// занимает по клетке с каждой стороны. Под новой политикой имён (CLI-W3-5) список
// загружен на открытии чата: известный id показывается именем, неизвестный — укороченным
// id; оба значения обязаны умещаться в строку.
test('settings: длинный id — именем загруженного списка; id вне списка — укороченным; оба целиком в кадре при любой ширине диалога', async () => {
  const LONG_ID = '3ad87afa-4d2e-4c1b-9f8a-7e6d5c4b3a21'; // 36 символов, живая форма
  const UNKNOWN_ID = 'ffffffff-1111-4222-8888-0123456789ab'; // нет ни в одном списке
  for (const width of [34, 46, 48]) {
    const h = makeJvHarness({ width, height: 18 });
    try {
      h.key('1', { alt: true });
      await settle();
      const chat = h.locate('Личный чат');
      assert.ok(chat !== null, `Alt+1 не открыл список чатов (width ${width})`);
      h.doubleClick(chat.x, chat.y);
      await settle();
      // Живое состояние: собеседник чата — персона с длинным id из загруженного на открытии списка.
      h.live.setSettingsForTest({ model: null, mode: 'default', personaId: LONG_ID });
      h.key('e', { ctrl: true });
      await settle();
      const f = h.frameText();
      // Маркер открытого диалога — его действие: при внутренней ширине 28 заголовок
      // « Настройки чата » обрезан рамкой (чужая визуальная деталь, вне этой задачи).
      assert.ok(f.includes('Сменить собеседника'), `Ctrl+E не открыл диалог (width ${width})`);
      assert.ok(f.includes('Собеседник: Лев · lev'), `имя не показано для известного id (width ${width})`);
      assert.ok(!f.includes(LONG_ID), `полный id попал в кадр (width ${width})`);
      // Пикер читает список вариантов (тот же GET, что его пикер); отказ — возврат к диалогу.
      const action = h.locate('Сменить собеседника');
      assert.ok(action !== null, `у диалога нет действия смены (width ${width})`);
      h.doubleClick(action.x, action.y);
      await settle();
      assert.ok(h.frameText().includes('Кира · kira'), `пикер не открылся (width ${width})`);
      h.key('escape');
      await settle();
      const f2 = h.frameText();
      assert.ok(f2.includes('Сменить собеседника'), `отказ не вернул к диалогу (width ${width})`);
      assert.ok(f2.includes('Собеседник: Лев · lev'), `имя не сохранено после отказа (width ${width})`);
      assert.ok(!f2.includes(LONG_ID), `полный id вернулся после имени (width ${width})`);
      // Закрытие цепи и значение вне списка: строка — укороченным id, целиком в строке
      // рамки, полного значения в кадре нет (суть дефекта f27efd28).
      h.key('escape');
      await settle();
      h.live.setSettingsForTest({ model: null, mode: 'default', personaId: UNKNOWN_ID });
      h.key('e', { ctrl: true });
      await settle();
      const f3 = h.frameText();
      assert.ok(f3.includes('Сменить собеседника'), `второй Ctrl+E не открыл диалог (width ${width})`);
      assert.ok(f3.includes(`Собеседник: ${UNKNOWN_ID.slice(0, 8)}…`), `укороченный id не в кадре (width ${width})`);
      assert.ok(!f3.includes(UNKNOWN_ID), `полный неизвестный id попал в кадр (width ${width})`);
    } finally {
      h.app.stop();
    }
  }
});

// R-CLI-W4-THEME (major 3): обычный текст внутри диалога — чёрным по серому (пара
// диалога), а не белым по синему; пары текста вне диалога не меняются. Строки «dialog»
// и «settings»/«Новый чат» образца w4-borland.html.
test('текст внутри диалога — чёрным по серому; текстовые пары вне диалога не изменены', async () => {
  const h = makeJvHarness({ width: 80, height: 24, theme: 'light' });
  try {
    const pairOf = (role: string): { fg: string; bg: string } => {
      const value = (aiHomeThemes.light as unknown as Record<string, { fg: string; bg: string }>)[role];
      assert.ok(value !== undefined, `роли ${role} нет в карте темы`);
      return value;
    };
    const dialogPair = pairOf('dialog');
    const staticPair = pairOf('staticText');
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();

    // Диалог «Настройки чата»: строки состояния — пара диалога.
    h.key('e', { ctrl: true });
    await settle();
    assert.ok(dialogOpen(h, ' Настройки чата '), 'диалог настроек не открылся');
    const valueAt = h.locate('Собеседник: Кира · kira');
    assert.ok(valueAt !== null, 'в диалоге нет строки значения');
    const valueCell = cellColor(h, valueAt.x, valueAt.y);
    assert.equal(valueCell.fg, dialogPair.fg, 'текст диалога не fg пары диалога (чёрный)');
    assert.equal(valueCell.bg, dialogPair.bg, 'текст диалога не bg пары диалога (серый)');
    h.key('escape');
    await settle();

    // Форма «Новый чат»: живые значения (LiveText) — та же пара диалога.
    runInComposer(h, '/new');
    await settle();
    assert.ok(dialogOpen(h, ' Новый чат '), 'форма нового чата не открылась');
    const formAt = h.locate('Режим: —');
    assert.ok(formAt !== null, 'в форме нет строки значения');
    const formCell = cellColor(h, formAt.x, formAt.y);
    assert.equal(formCell.fg, dialogPair.fg, 'текст формы не fg пары диалога');
    assert.equal(formCell.bg, dialogPair.bg, 'текст формы не bg пары диалога');
    h.key('escape');
    await settle();

    // Вне диалога пары не тронуты: подписи вкладки «Контекст» — основной текст экрана
    // (staticText), он же фон окна.
    h.key('3', { alt: true });
    await settle();
    const labelAt = h.locate('Состояние');
    assert.ok(labelAt !== null, 'на вкладке контекста нет подписи поля');
    const labelCell = cellColor(h, labelAt.x, labelAt.y);
    assert.equal(labelCell.fg, staticPair.fg, 'подпись вне диалога потеряла fg staticText');
    assert.equal(labelCell.bg, staticPair.bg, 'подпись вне диалога потеряла bg staticText');
  } finally {
    h.app.stop();
  }
});

// Политика имён (CLI-W3-5): кэш имени живёт от открытия чата до его смены. Прежний смысл
// R-CLI-W2-5 («переименованную персону показывать по новому списку») держит пикер: он
// перечитывает список всегда; диалог сам кэш не инвалидирует — закрытый без выбора диалог
// не должен гасить имя в строке настроек.
test('settings line: имя живо, пока открыт чат; повторный диалог — то же имя и ни одного нового запроса', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    const personas = (): number => h.log.requests.filter((r) => r.startsWith('GET /api/personas')).length;
    assert.equal(personas(), 1, 'открытие чата дало не ровно один запрос списка');
    assert.ok(h.frameText().includes('Собеседник: Кира'), 'строка не показала имя');
    h.key('e', { ctrl: true });
    await settle();
    assert.ok(h.frameText().includes('Собеседник: Кира · kira'), 'диалог не показал имя');
    h.key('escape');
    await settle();
    // Повторный вход того же чата: имя живёт до его смены — и нового запроса диалог не делает.
    h.key('e', { ctrl: true });
    await settle();
    assert.ok(h.frameText().includes('Собеседник: Кира · kira'), 'повторный диалог потерял имя');
    assert.equal(personas(), 1, 'повторный диалог дал лишний запрос списка');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог');
  } finally {
    h.app.stop();
  }
});

// Смена чата — граница кэша: новый чат не получает имени старого, и для него свой запрос.
test('settings line: смена чата — новый список и ни одного имени прежнего в строке', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    assert.ok(h.frameText().includes('Собеседник: Кира'), 'первый чат не показал имя');
    const project = h.locate('AI Home');
    assert.ok(project !== null);
    h.doubleClick(project.x, project.y);
    await settle();
    const projectChat = h.locate('Проектный чат');
    assert.ok(projectChat !== null);
    h.doubleClick(projectChat.x, projectChat.y);
    await settle();
    const f = h.frameText();
    // Проектный чат не имеет настроек: строка остаётся — со значениями «—», не с именем
    // прежнего чата и не с выдуманными значениями.
    assert.ok(f.includes('Модель: — · Собеседник: — · Режим: —'), `новый чат унаследовал значения прежнего: ${f.split('\n').find((line) => line.includes('Собеседник')) ?? ''}`);
    assert.ok(!f.includes('Собеседник: Кира'), 'имя прежнего чата осталось в строке');
    const personas = h.log.requests.filter((r) => r.startsWith('GET /api/personas')).length;
    assert.equal(personas, 2, 'смена чата не дала нового запроса списка');
  } finally {
    h.app.stop();
  }
});

// Хвосты финала W2: текст справки F1 менялся (строка про диалог настроек Ctrl+E), а
// открытия/закрытия и наличия этой строки ничем не мерили.
test('help: F1 открывает справку, строка «Ctrl+E — настройки» в ней, Esc закрывает; справка не даёт команд', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const cmdBase = h.log.commands.length;
    h.key('f1');
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Справка по текущему контексту'), 'F1 не открыл справку');
    // Менявшаяся строка: внутренняя ширина диалога 42, проверяется часть, гарантированно
    // входящая в видимую ширину Text'а (длиннее — обрезается, а не переносится).
    assert.ok(f.includes('Ctrl+E — настройки'), 'в справке нет строки про диалог настроек');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Справка по текущему контексту'), 'Esc не закрыл справку');
    assert.equal(h.log.commands.length, cmdBase, `справка дала команды: ${JSON.stringify(h.log.commands.slice(cmdBase))}`);
  } finally {
    h.app.stop();
  }
});

test('settings: вторая смена пока первая в полёте — отбита до запроса: один PUT и явная строка, не молчание', async () => {
  let releasePut: () => void = () => {};
  const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
  const h = makeJvHarness({
    width: 120, height: 40,
    gateFetch: (url) => (/\/api\/chats\/c1\/mode$/.test(url) ? putGate : null),
  });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();

    // Первая смена режима — её PUT на gate, «в полёте».
    h.key('e', { ctrl: true });
    await settle();
    const modeAction = h.locate('Сменить режим');
    assert.ok(modeAction !== null);
    h.click(modeAction.x, modeAction.y);
    h.key('enter');
    await settle();
    const accept = h.locate('Авто-правки');
    assert.ok(accept !== null);
    h.click(accept.x, accept.y);
    h.key('enter');
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length, 1, 'первая смена не ушла на сервер');

    // Вторая смена того же чата, пока первая в полёте: guard реестра отбивает её ДО fetch.
    h.key('e', { ctrl: true });
    await settle();
    const modeAction2 = h.locate('Сменить режим');
    assert.ok(modeAction2 !== null);
    h.click(modeAction2.x, modeAction2.y);
    h.key('enter');
    await settle();
    const pick2 = h.locate('Авто-правки');
    assert.ok(pick2 !== null);
    h.click(pick2.x, pick2.y);
    h.key('enter');
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length, 1, 'вторая смена тоже ушла на сервер');
    assert.ok(h.frameText().includes('Смена настроек этого чата уже выполняется'), 'отказ второй смены молчит');

    releasePut();
    await settle();
    // Первая смена применилась: живой вид говорит новый режим.
    assert.ok(h.frameText().includes('acceptEdits'), 'ответ первой смены не применился');
  } finally {
    releasePut();
    h.app.stop();
  }
});

test('settings: создание через диалог — форма «Новый чат», её «Создать без параметров» — один POST; старый снимник чата не меняет новый', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();
    h.live.setBusy(true);
    h.live.publish({ activity: { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' } });
    await settle();
    assert.ok(h.frameText().includes('Инструмент: Read / cli/README.md'), 'живая строка хода с путём не появилась');
    // Снимник прежнего чата — с его активностью (и её путём) и собеседником: он станет поздним.
    const staleOfC1 = h.live.snapshot();

    h.key('e', { ctrl: true });
    await settle();
    const create = h.locate('Создать новый чат');
    assert.ok(create !== null, 'у диалога нет действия создания');
    h.doubleClick(create.x, create.y);
    await settle();
    // CLI-W3-6: создание ведёт к форме «Новый чат» (тот же путь, что /new без аргументов),
    // и её «Создать без параметров» — ровно одна попытка POST.
    assert.ok(dialogOpen(h, ' Новый чат '), 'действие создания не открыло форму нового чата');
    const plain = h.locate('Создать без параметров');
    assert.ok(plain !== null, 'у формы нет действия «Создать без параметров»');
    h.doubleClick(plain.x, plain.y);
    await settle();
    assert.deepEqual(h.log.opened, ['c1', 'c-created'], 'создание дало не ровно одно открытие созданного чата');
    assert.equal(h.log.requests.filter((r) => r === 'POST /api/chats').length, 1, 'создание дало не ровно один POST');

    // Новый чат: его настроек нет; поздний снимник прежнего (с его активностью) не применяется.
    h.key('к', { alt: true });
    await settle();
    const f = h.frameText();
    assert.ok(!f.includes('pers-kira'), 'настройки прежнего чата перешли в новый');
    assert.ok(!f.includes('Инструмент: Read'), 'активность прежнего чата осталась в новом');
    assert.ok(!f.includes('cli/README.md'), 'путь прежнего вызова перешёл в новый чат');
    h.live.publishLate(staleOfC1);
    await settle();
    assert.ok(!h.frameText().includes('Инструмент: Read'), 'поздний снимник прежнего чата вернул его активность');
    assert.ok(!h.frameText().includes('cli/README.md'), 'поздний снимник прежнего чата вернул его путь');
    assert.ok(!h.frameText().includes('pers-kira'), 'поздний снимник прежнего чата вернул его собеседника');
  } finally {
    h.app.stop();
  }
});

// ── CLI-W2-3 доработка: высота списков в compact Dialog (вердикт 4a5cc484) ──────────

/** 12 личных чатов вместо двух: «Чат-01» — свежайший, порядок списка по updated_at. */
function twelvePersonalChats() {
  const base = new Date('2026-11-29T10:00:00.000Z').getTime();
  return Array.from({ length: 12 }, (_unused, i) => ({
    id: `w23c${String(i + 1)}`,
    name: `Чат-${String(i + 1).padStart(2, '0')}`,
    projectId: null,
    updatedAt: new Date(base - i * 3600000).toISOString(),
  }));
}

test('высота списков Dialog: 12 чатов — последняя строка списка выше нижней рамки (Dialog 13 и 14)', async () => {
  // Терминалы 23 и 24 → Dialog 13 и 14 (формула jvScreenShape «на 10 ниже экрана»,
  // CLI-W4: «диалог поверх ленты» образца): при прежней формуле (height-4)/2 последняя
  // отрисованная строка списка вставала ровно на линию рамки — эта проверка её и ловит
  // (в данных harness было два чата, регресс проходил).
  for (const termHeight of [23, 24]) {
    const dialogHeight = termHeight - 10;
    const h = makeJvHarness({ width: 50, height: termHeight });
    try {
      const epoch = h.store.beginScopeLoad(PERSONAL_SCOPE_KEY);
      assert.ok(h.store.applyScope(PERSONAL_SCOPE_KEY, epoch, twelvePersonalChats()), 'замена личного scope не прошла');
      h.key('1', { alt: true });
      await settle();

      const title = h.locate('Проекты и чаты');
      assert.ok(title !== null, 'Alt+1 не открыл Dialog');
      const frame = h.frame();
      const bottomRow = (title.y - 1) + dialogHeight - 1;
      assert.ok(bottomRow < frame.length, 'Dialog не целиком в кадре');
      // Маркер — правый нижний угол самого Dialog'а ('╝'). Прежний '┘' был нижним углом
      // рамки вкладок, который при 19-строковом терминале ровно совпадал с нижней строкой
      // Dialog'а; строка настроек (CLI-W3-5) развела эти две рамки, и мерить надо свою.
      assert.ok(frame[bottomRow]!.includes('╝'), 'нижней рамки Dialog на ожидаемой строке нет');

      const chatRows: number[] = [];
      for (let r = 0; r < frame.length; r += 1) {
        if (frame[r]!.includes('Чат-')) chatRows.push(r);
      }
      assert.ok(chatRows.length > 0, 'в Dialog нет ни одной строки чатов');
      // Инвариант: последняя отрисованная строка списка — строго выше строки рамки,
      // и сама строка рамки — чистая рамка, без текста списка.
      assert.ok(Math.max(...chatRows) < bottomRow, `последняя строка списка на рамке или ниже (Dialog ${dialogHeight})`);
      assert.ok(!frame[bottomRow]!.includes('Чат-'), 'строка чата нарисована по рамке Dialog');
    } finally {
      h.app.stop();
    }
  }
});

// ── CLI-W3-2: прокрутка ленты (FeedScroller). Репро CLI-W3-1 закрыт: PgUp/PgDn —
// клавиши ленты из любого фокуса (preProcess-фаза FeedScroller), ↑/↓/Home/End — при
// фокусе на ленте, в композере они остаются клавишами редактора; у нижнего края
// лента следует за новыми строками, выше — маркер «↓ новые сообщения».

/** Длинная лента настоящим путём внешних строк (тот же presentExternal контроллера). */
function longFeed(h: JvHarness, n: number): void {
  for (let i = 1; i <= n; i += 1) h.live.presentExternal({ kind: 'print', text: `строка ${i}`, style: 'plain' });
}

test('CLI-W3-2: PgUp/PgDn с фокуса композера листают ленту, фокус и черновик не тронуты', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    longFeed(h, 60);
    await settle();
    // Лента открыта у конца (составлена из длинной ленты): конец виден без ввода.
    const bottom = h.frame();
    assert.ok(bottom.some((row) => row.includes('строка 60')), 'setup: конец ленты не виден');
    // Черновик в композере — его сохранность проверяется после клавиш.
    h.typeText('черновик');
    h.key('pageup');
    await settle();
    const up = h.frame();
    assert.notDeepStrictEqual(up, bottom, 'PgUp с фокуса композера не сдвинул ленту');
    assert.ok(!up.some((row) => row.includes('строка 60')), 'PgUp не ушёл от конца ленты');
    // Фокус остался на композере: набранный символ вошёл в черновик, прежний цел.
    h.key('х');
    assert.ok(h.app.draftText.startsWith('черновик'), `черновик потерян или изменён: «${h.app.draftText}»`);
    h.key('pagedown');
    await settle();
    assert.ok(h.frame().some((row) => row.includes('строка 60')), 'PgDn не вернул к концу ленты');
    assert.ok(h.app.draftText.startsWith('черновик'), 'черновик пострадал от прокрутки');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-2: Home/End в композере остаются клавишами редактора — лента не двигается', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    longFeed(h, 60);
    await settle();
    h.typeText('черновик');
    const before = h.frame();
    h.key('home');
    h.key('end');
    await settle();
    assert.deepEqual(h.frame(), before, 'Home/End из композера сдвинули ленту');
    assert.equal(h.app.draftText, 'черновик', 'Home/End изменили черновик');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-2: фокус на ленте — ↑/↓ по строке, Home/End к краям', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    longFeed(h, 60);
    await settle();
    const pos = h.locate('строка 60');
    assert.ok(pos !== null, 'конец ленты не найден в кадре — клик поставить негде');
    h.click(pos.x, pos.y); // фокус на ленте (hit-test → ближайший focusable — FeedScroller)
    h.key('up');
    await settle();
    const upOne = h.frame();
    assert.ok(!upOne.some((row) => row.includes('строка 60')), '↑ не сдвинула ленту на строку');
    assert.ok(upOne.some((row) => row.includes('строка 59')), '↑ сдвинула больше чем на строку');
    h.key('home');
    await settle();
    const top = h.frame();
    assert.ok(top.some((row) => row.includes('строка 1 ')), 'Home не привёл к началу ленты');
    h.key('end');
    await settle();
    assert.ok(h.frame().some((row) => row.includes('строка 60')), 'End не вернул к концу ленты');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-2: колесо над лентой работает и при фокусе композера', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    longFeed(h, 60);
    await settle();
    const pos = h.locate('строка 60');
    assert.ok(pos !== null, 'конец ленты не найден в кадре');
    const before = h.frame();
    h.wheel(pos.x, pos.y, 'up');
    await settle();
    const after = h.frame();
    assert.notDeepStrictEqual(after, before, 'колесо при фокусе композера не сдвинуло ленту');
    assert.ok(!after.some((row) => row.includes('строка 60')), 'колесо не ушло от конца');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-2: выше конца новые сообщения не двигают якорь, маркер «↓ новые сообщения» появляется; End снимает', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    longFeed(h, 60);
    await settle();
    h.key('pageup');
    await settle();
    const anchored = h.frame();
    // Новое сообщение пришедшее, пока человек читает выше конца: якорь (первая
    // видимая строка ленты) не прыгает; маркер занимает последнюю строку области.
    h.live.presentExternal({ kind: 'print', text: 'строка 61', style: 'plain' });
    await settle();
    const held = h.frame();
    // CLI-W3-3: якорь ищется по тексту строки: маркера «› » в ленте больше нет.
    const firstFeedRow = (rows: string[]): string =>
      rows.map((r) => /(строка \d+)/.exec(r)?.[1]).find((t) => t !== undefined) ?? '';
    assert.equal(firstFeedRow(held), firstFeedRow(anchored), 'новое сообщение сдвинуло видимый якорь выше конца');
    assert.ok(held.some((row) => row.includes('↓ новые сообщения')), 'маркер «↓ новые сообщения» не появился');
    // Возврат к концу — End в ленте (фокус на ленте): последняя строка видна, маркера нет.
    // Клик по первой видимой строке ленты: hit-test поднимается к focusable-родителю.
    const visible = /(строка \d+)/.exec(held.join('\n'))?.[1] ?? '';
    const pos = h.locate(visible);
    assert.ok(visible.length > 0 && pos !== null, 'строки ленты нет в кадре — клик поставить негде');
    h.click(pos.x, pos.y);
    h.key('end');
    await settle();
    const back = h.frame();
    assert.ok(back.some((row) => row.includes('строка 61')), 'End не довёл до последней строки');
    assert.ok(!back.some((row) => row.includes('↓ новые сообщения')), 'End не снял маркер');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-2: у нижнего края лента следует за новыми строками', async () => {
  const h = makeJvHarness({ width: 80, height: 24 });
  try {
    longFeed(h, 60);
    await settle();
    assert.ok(h.frame().some((row) => row.includes('строка 60')), 'setup: конец ленты не виден');
    h.live.presentExternal({ kind: 'print', text: 'строка 61', style: 'plain' });
    await settle();
    assert.ok(h.frame().some((row) => row.includes('строка 61')), 'лента не проследовала за новым сообщением у конца');
    assert.ok(!h.frame().some((row) => row.includes('↓ новые сообщения')), 'маркер появился у нижнего края');
  } finally {
    h.app.stop();
  }
});

// ── CLI-W3-4: индикатор ожидания до первого токена ─────────────────────────────────

const ACK_TEXT = 'Ждём ответа';

/** Открыть «Личный чат» двойным кликом — тот же путь навигатора, что в живом экране. */
async function openPersonalChat(h: JvHarness): Promise<void> {
  const chat = h.locate('Личный чат');
  assert.ok(chat !== null, 'setup: «Личный чат» не найден в навигаторе');
  h.doubleClick(chat.x, chat.y);
  await settle();
}

/** Строка индикатора над композером: строка кадра с текстом или null. */
function ackLineOf(h: JvHarness): string | null {
  return h.frame().find((row) => row.includes(ACK_TEXT)) ?? null;
}

test('ack: индикатор от Enter до первого кадра хода; первый activity-кадр заменяет его фазой; терминальный — строка пуста', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    // Лента открытого чата: header + empty-state — их столько и до отправки. Индикатор
    // не должен добавить в неё ни строки: он живёт только в своём слоте над композером.
    const feedBefore = h.live.snapshot().feed.length;
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();

    // Момент отправки: хба ещё нет — строка над композером говорит об ожидании.
    const ack1 = ackLineOf(h);
    assert.ok(ack1 !== null, 'в момент отправки индикатора в кадре нет');
    assert.ok(ack1.includes(ACK_TEXT), 'строка ожидания не называет ожидание');
    assert.deepEqual(h.log.sends, ['Привет'], 'ради индикатора отправка пропущена');
    assert.equal(count(h.frameText(), ACK_TEXT), 1, 'индикатор занял не один слот');
    assert.equal(h.live.snapshot().feed.length, feedBefore, 'индикатор добавил строку в ленту');
    // Позиция: ровно строкой выше ряда композера (первая строка кнопки «Отправить» —
    // верх ряда; слот живой строки — непосредственно над ним), без новых строк где-либо.
    const composerRow = h.locate('Отправить');
    const ackPos = h.locate(ACK_TEXT);
    assert.ok(composerRow !== null && ackPos !== null, 'нет опоры для проверки позиции');
    assert.equal(ackPos.y + 1, composerRow.y, 'индикатор не над композером');

    // Принятый ход без шага, потока и разрешения: ожидание продолжается до первого кадра.
    h.live.setBusy(true);
    h.live.publish({});
    await settle();
    assert.ok(ackLineOf(h) !== null, 'после принятия до первого кадра индикатор пропал');

    // Первый activity-кадр: фазу называет кадр, индикатор её не подменяет.
    h.live.publish({ activity: { phase: 'thinking' } });
    await settle();
    const f2 = h.frameText();
    assert.ok(f2.includes('Размышление…'), 'первый activity-кадр не стал фазой в строке');
    assert.ok(!f2.includes(ACK_TEXT), 'индикатор остался во время шага');

    // Терминальный кадр (конец хода): строка пустая — ни фазы, ни ожидания.
    h.live.setBusy(false);
    h.live.publish({ activity: null, feed: [{ kind: 'status', text: 'Итог: success · 1.0 с', style: 'muted', event: true }] });
    await settle();
    const f3 = h.frameText();
    assert.ok(!f3.includes(ACK_TEXT), 'индикатор остался после конца хода');
    assert.ok(!f3.includes('Размышление'), 'фаза осталась после конца хода');
  } finally {
    h.app.stop();
  }
});

test('ack: глиф меняется между тиками управляемых часов; после конца хода тиков нет', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();
    const frame1 = ackLineOf(h);
    assert.ok(frame1 !== null, 'setup: индикатора нет');
    // Первый тик управляемых часов (шаг 120 мс): тот же текст, другой глиф.
    h.timer.advance(120);
    await settle();
    const frame2 = ackLineOf(h);
    assert.ok(frame2 !== null, 'после первого тика индикатор пропал');
    assert.equal(frame2.slice(-ACK_TEXT.length), frame1.slice(-ACK_TEXT.length), 'текст строки изменился тиком');
    assert.notEqual(frame2, frame1, 'глиф не меняется между тиками');

    // Конец хода (терминальный кадр без шага): индикатор снят, таймера нет.
    h.live.setBusy(true);
    h.live.publish({});
    h.live.setBusy(false);
    h.live.publish({ activity: null });
    await settle();
    assert.equal(ackLineOf(h), null, 'индикатор остался после конца хода');
    assert.equal(h.timer.activeCount(), 0, 'таймер анимации остался после конца хода');
    // 500 мс фиктивного времени: ничего не живёт — кадр не двигается.
    const held = h.frameText();
    h.timer.advance(500);
    await settle();
    assert.equal(h.frameText(), held, 'после конца хода тики продолжались');
  } finally {
    h.app.stop();
  }
});

test('ack: отказ отправки и Stop во время ожидания снимают индикатор, без unhandled rejection', async () => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => { seen.push(reason); };
  process.on('unhandledRejection', onRejection);
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();
    assert.ok(ackLineOf(h) !== null, 'setup: индикатора нет');

    // Stop во время принятого хода без кадров: индикатор снят сразу при нажатии.
    h.live.setBusy(true);
    h.live.publish({});
    await settle();
    assert.ok(ackLineOf(h) !== null, 'setup: в принятом ходе индикатор пропал');
    h.key('c', { ctrl: true }); // первая в ходе — Interrupt (тот же путь keymap, что в живом)
    await settle();
    assert.equal(ackLineOf(h), null, 'Stop во время ожидания не снял индикатор');
    assert.equal(h.log.interrupts, 1, 'Stop дал не ровно один interrupt');
    // Тиков больше нет: 500 мс фиктивного времени ничего не двигают.
    const held = h.frameText();
    h.timer.advance(500);
    await settle();
    assert.equal(h.frameText(), held, 'после Stop тики продолжались');
    assert.equal(h.timer.activeCount(), 0, 'таймер анимации остался после Stop');

    // Отказ отправки: индикатор снят, в ленте — строка отказа, rejection нет.
    h.live.sendError = new Error('транспорт оборвался');
    h.app.focusComposer();
    h.typeText('Второе');
    h.key('enter');
    await settle();
    assert.equal(ackLineOf(h), null, 'отказ отправки оставил индикатор');
    const f = h.frameText();
    assert.ok(f.includes('транспорт оборвался'), 'отказ отправки не стал строкой ленты');
    await settle();
    assert.equal(seen.length, 0, `unhandled rejection: ${JSON.stringify(seen.map(String))}`);
  } finally {
    process.off('unhandledRejection', onRejection);
    h.app.stop();
  }
});

test('ack: два Enter — один таймер; поздний снимник прежнего чата индикатора нового не трогает', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    h.app.focusComposer();
    h.typeText('Первое');
    h.key('enter');
    await settle();
    // Быстрый второй Enter в том же чате, пока первое ещё ждёт: второго таймера нет.
    h.typeText('Второе');
    h.key('enter');
    await settle();
    assert.equal(h.timer.activeCount(), 1, 'два Enter дали два таймера');
    assert.deepEqual(h.log.sends, ['Первое', 'Второе'], 'второй Enter не отправил текст');
    assert.equal(count(h.frameText(), ACK_TEXT), 1, 'ожидание заняло больше одного слота');

    // Ход c1 принят, кадров ещё нет — его вид (с его sessionId) станет поздним в новом
    // чате: снимник берётся ДО смены — после неё live держит уже новый чат.
    h.live.setBusy(true);
    h.live.publish({});
    await settle();
    const lateOfC1 = h.live.snapshot();
    assert.equal(lateOfC1.sessionId, 'c1', 'setup: поздний снимник взят не у прежнего чата');

    // Смена чата: ожидание прежнего в новый не переходит. («Другой личный» брать нельзя —
    // в harness это 404-ветка отказа открытия.)
    const project = h.locate('AI Home');
    assert.ok(project !== null);
    h.click(project.x, project.y);
    h.key('enter'); // активация проекта: его чаты становятся списком
    await settle();
    const chat2 = h.locate('Проектный чат');
    assert.ok(chat2 !== null);
    h.click(chat2.x, chat2.y);
    h.key('enter');
    await settle();
    assert.equal(ackLineOf(h), null, 'индикатор прежнего чата перешёл в новый');

    // Отправка в новом чате: его ожидание. Поздний снимник прежнего (проходит
    // revision-guard, старше по номеру) не снимает и не двигает его: индикатор принадлежит
    // чату отправки, а не тому, чей кадр пришёл последним. (Снимник с живой активностью
    // старого чата — это уже его текущий вид, не «поздний кадр»: вытеснение индикатора
    // фазой проверяет первый тест этого блока на снимниках своего чата.)
    h.app.focusComposer();
    h.typeText('Новое');
    h.key('enter');
    await settle();
    const ackNew = ackLineOf(h);
    assert.ok(ackNew !== null, 'ожидания нового чата нет');
    h.live.publishLateOf(lateOfC1);
    await settle();
    h.live.publishLateOf({ ...lateOfC1, feed: [...lateOfC1.feed, { kind: 'print', text: 'ПОЗДНЯЯ СТРОКА', style: 'plain' }] });
    await settle();
    const after = ackLineOf(h);
    assert.ok(after !== null, 'поздний снимник прежнего чата снял индикатор нового');
    assert.equal(after, ackNew, 'поздний снимник прежнего чата изменил индикатор нового');
    assert.equal(h.timer.activeCount(), 1, 'поздний снимник прежнего чата тронул таймер нового');
  } finally {
    h.app.stop();
  }
});

/**
 * Глиф индикатора: строка — `${глиф} Ждём ответа…`, глиф стоит за два символа до текста
 * (между ним пробел). Им меряют фазу анимации: тест проверяет «во время вытеснения
 * тики кадр не двигали».
 */
function ackGlyphOf(h: JvHarness): string | null {
  const line = ackLineOf(h);
  if (line === null) return null;
  const i = line.indexOf(ACK_TEXT);
  return i >= 2 ? line[i - 2] ?? null : null;
}

test('ack: флаг ставит Enter, а не ответ хаба: пока ответ не разрешён — индикатор в кадре', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    // Управляемая задержка ответа (доработка д1): хаб ответит только когда разрешит тест.
    let release: () => void = () => {};
    h.live.sendGate = new Promise<void>((resolve) => { release = resolve; });
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();
    // Запрос ушёл (log.sends), ответа нет: паузу «отправил → первый токен» закрывает
    // индикатор в момент Enter, а не после разрешения хаба.
    assert.deepEqual(h.log.sends, ['Привет'], 'запрос не дошёл до хаба');
    const ack = ackLineOf(h);
    assert.ok(ack !== null, 'пока ответ хаба не разрешён, индикатора в кадре нет');
    assert.ok(ack.includes(ACK_TEXT), 'строка ожидания не называет ожидание');
    // Разрешение ответа ожидание не заканчивает: первого кадра хода не было.
    release();
    await settle();
    assert.ok(ackLineOf(h) !== null, 'разрешённый ответ закончил ожидание без хода');
  } finally {
    h.app.stop();
  }
});

test('ack: поток вытесняет индикатор, а тики во время вытеснения кадр не двигают', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    let release: () => void = () => {};
    h.live.sendGate = new Promise<void>((resolve) => { release = resolve; });
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();
    const glyphBefore = ackGlyphOf(h);
    assert.ok(glyphBefore !== null, 'setup: до потока индикатора нет');

    // Потоковый кадр: фазу называет он, индикатор её не подменяет (доработка д2).
    h.live.setBusy(true);
    h.live.publish({ streaming: true, streamTail: 'начало ответа' });
    await settle();
    assert.equal(ackLineOf(h), null, 'индикатор остался во время потока');

    // 240 мс вытеснения: анимация за кадром, которого нет, не идёт — после конца
    // потока индикатор возвращается тем же кадром, что был до вытеснения.
    h.timer.advance(240);
    h.live.publish({ streaming: false });
    await settle();
    assert.ok(ackLineOf(h) !== null, 'индикатор не вернулся после конца потока');
    assert.equal(ackGlyphOf(h), glyphBefore, 'анимация шла во время потока');
    release();
  } finally {
    h.app.stop();
  }
});

test('ack: ожидающее разрешение вытесняет индикатор, а тики во время вытеснения кадр не двигают', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    await openPersonalChat(h);
    let release: () => void = () => {};
    h.live.sendGate = new Promise<void>((resolve) => { release = resolve; });
    h.app.focusComposer();
    h.typeText('Привет');
    h.key('enter');
    await settle();
    const glyphBefore = ackGlyphOf(h);
    assert.ok(glyphBefore !== null, 'setup: до разрешения индикатора нет');

    // Ожидающее разрешение: просит инструмент, а не модель — «Ждём ответа» здесь ложь.
    h.live.setBusy(true);
    h.live.publish({ permissionCount: 1, permission: { toolName: 'Bash', toolInput: { command: 'ls' } } });
    await settle();
    assert.ok(h.frameText().includes('Разрешение инструмента'), 'setup: Dialog разрешения не открылся');
    assert.equal(ackLineOf(h), null, 'индикатор остался при ожидающем разрешении');

    // 240 мс ожидания ответа инструмента: анимация стоит; deny — и индикатор
    // возвращается тем же кадром, что был до вытеснения.
    h.timer.advance(240);
    h.key('n');
    await settle();
    assert.ok(ackLineOf(h) !== null, 'индикатор не вернулся после ответа на разрешение');
    assert.equal(ackGlyphOf(h), glyphBefore, 'анимация шла во время разрешения');
    release();
  } finally {
    h.app.stop();
  }
});

// ── CLI-W3-5: статус-строка внизу рамки и клик в настройки ──────────────────────

/** Строка настроек под вкладками: строка кадра с подписью поля. */
function settingsLineOf(h: JvHarness): string | undefined {
  return h.frame().find((line) => line.includes('Модель:') || line.includes('Мод: '));
}

test('строка настроек: после открытия чата в нижней строке рамки модель, собеседник и режим; неизвестное — «—», не выдуманное', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Открытого чата нет: строка есть, но значений не выдумывает.
    const emptyLine = settingsLineOf(h);
    assert.ok(emptyLine !== undefined, 'внизу рамки нет строки настроек');
    assert.ok(emptyLine.includes('Модель: — · Собеседник: — · Режим: —'), `строка без чата: ${emptyLine}`);

    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    // Живые настройки: model 'opus', mode 'plan' — подпись из MODE_CHOICES, собеседник pers-kira.
    h.live.setSettingsForTest({ model: 'opus', mode: 'plan', personaId: 'pers-kira' });
    await settle();
    const bar = settingsLineOf(h);
    assert.ok(bar !== undefined, 'строка пропала после открытия чата');
    assert.ok(bar.includes('Модель: opus'), `в строке нет модели: ${bar}`);
    assert.ok(bar.includes('Собеседник: Кира'), `в строке нет собеседника: ${bar}`);
    assert.ok(bar.includes('Режим: План'), `в строке нет подписи режима: ${bar}`);
  } finally {
    h.app.stop();
  }
});

test('строка настроек: ровно 1 GET /api/personas на открытие чата; отказ списка — короткий id без автоповтора; кадры не плодят', async () => {
  // Свой транспорт: log.requests пишет встроенный fetch harness, а он заменён —
  // поэтому счётчик свой, ровно той же формы «METHOD путь».
  const requests: string[] = [];
  const h = makeJvHarness({
    width: 120, height: 40,
    fetchImpl: async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const target = String(url);
      const path = target.slice(target.indexOf('/api') >= 0 ? target.indexOf('/api') : 0);
      requests.push(`${String(init?.method ?? 'GET').toUpperCase()} ${path}`);
      if (/\/api\/personas/.test(target)) {
        return { ok: false, status: 500, text: () => Promise.resolve('[]'), headers: new Headers() } as Response;
      }
      const body = /\/api\/chats\//.test(target)
        ? { id: 'c1', name: 'Личный чат', projectId: null, status: 'active', mode: 'default', personaId: 'pers-kira' }
        : [];
      return { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)), headers: new Headers() } as Response;
    },
  });
  const personaRequests = (): number => requests.filter((r) => r.startsWith('GET /api/personas')).length;
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    assert.equal(personaRequests(), 1, 'открытие чата дало не ровно один запрос списка');
    const bar = settingsLineOf(h);
    assert.ok(bar !== undefined && bar.includes('Собеседник: pers-kir…'), `строка при отказе списка: ${bar}`);
    // Новые кадры того же чата — нового запроса нет («несколько кадров не плодят GET»).
    h.live.publish();
    h.live.publish();
    await settle();
    assert.equal(personaRequests(), 1, 'кадры дали лишний запрос списка');
    // Открытие и закрытие диалога — тоже без автоповтора.
    h.key('e', { ctrl: true });
    await settle();
    h.key('escape');
    await settle();
    assert.equal(personaRequests(), 1, 'диалог дал автоповтор списка');
  } finally {
    h.app.stop();
  }
});

// Конкурентность: ответ списка принадлежит чату, для которого запрошен. Первый запрос
// держится на gate («в полёте»), чат за это время меняется, поздний ответ не должен
// перечеркнуть имя нового.
test('строка настроек: поздний ответ списка прежнего чата не даёт имени новому', async () => {
  let releaseFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let personaCalls = 0;
  const h = makeJvHarness({
    width: 120, height: 40,
    fetchImpl: async (url: RequestInfo | URL): Promise<Response> => {
      const target = String(url);
      if (/\/api\/personas/.test(target)) {
        personaCalls += 1;
        // Имя фиксировано до gate: поздний ответ обязан быть именно прежним списком.
        const name = personaCalls === 1 ? 'ПЕРВАЯ' : 'ВТОРАЯ';
        if (personaCalls === 1) await firstGate;
        const body = [{ id: 'pers-kira', name, handle: 'kira', projectId: null }];
        return { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)), headers: new Headers() } as Response;
      }
      const id = /\/api\/chats\/([^/?]+)$/.exec(target)?.[1] ?? 'c1';
      const body = { id, name: 'Чат', projectId: null, status: 'active', mode: 'default', personaId: 'pers-kira' };
      return { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)), headers: new Headers() } as Response;
    },
  });
  try {
    const first = h.locate('Личный чат');
    assert.ok(first !== null, 'личного чата нет в навигаторе');
    h.doubleClick(first.x, first.y);
    await settle();
    // Его запрос списка — в полёте на gate.
    const second = h.locate('Другой личный');
    assert.ok(second !== null, 'второго личного чата нет в навигаторе');
    h.doubleClick(second.x, second.y);
    await settle();
    let bar = settingsLineOf(h);
    assert.ok(bar !== undefined && bar.includes('Собеседник: ВТОРАЯ'), `имено нового чата нет: ${bar}`);
    // Поздний ответ прежнего чата приходит после смены: сверка с sessionId обязана его отбить.
    releaseFirst();
    await settle();
    bar = settingsLineOf(h);
    assert.ok(bar !== undefined && bar.includes('Собеседник: ВТОРАЯ'), `поздний ответ прежнего чата дал имя: ${bar}`);
    assert.ok(!bar.includes('ПЕРВАЯ'), `поздний ответ прежнего чата перечеркнул имя нового: ${bar}`);
  } finally {
    releaseFirst();
    h.app.stop();
  }
});

test('строка настроек: клик открывает «Настройки чата», повторный клик — одного диалога, Esc — без команд и запросов; Enter — тот же диалог', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    const bar = h.locate('Модель: —');
    assert.ok(bar !== null, 'строки настроек нет в кадре');
    h.click(bar.x, bar.y);
    await settle();
    assert.equal(count(h.frameText(), 'Настройки чата'), 1, 'клик не открыл ровно один диалог');
    // Клик при открытом диалоге: scope модального шва — её поддерево, строка клавишу
    // не видит; повторного диалога нет (тот же guard, что у modalOpen).
    h.click(bar.x, bar.y);
    await settle();
    assert.equal(count(h.frameText(), 'Настройки чата'), 1, 'повторный клик открыл второй диалог');
    const cmdBase = h.log.commands.length;
    const changeBase = h.log.requests.filter((r) => r.startsWith('PUT') || r.startsWith('POST')).length;
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог');
    assert.equal(h.log.commands.length, cmdBase, `закрытие диалога дало команды: ${JSON.stringify(h.log.commands.slice(cmdBase))}`);
    assert.equal(h.log.requests.filter((r) => r.startsWith('PUT') || r.startsWith('POST')).length, changeBase, 'закрытие диалога дало запросы смены');
    // Enter на сфокусированной строке (фокус после закрытия модалки вернулся на неё —
    // тот же путь, что у списка): тот же диалог, ровно один.
    h.key('enter');
    await settle();
    assert.equal(count(h.frameText(), 'Настройки чата'), 1, 'Enter не открыл ровно один диалог');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог после Enter');
    assert.equal(h.log.commands.length, cmdBase, `Enter/Esc дали команды: ${JSON.stringify(h.log.commands.slice(cmdBase))}`);
  } finally {
    h.app.stop();
  }
});

// Ширины взяты по факту: при 40 внутренняя ширина текста строки 36 ячеек (окно 40 −
// рамка 2 − поля 2), при 50 — 46. Полный текст этих значений — 46 ячеек + поля 2 = 48:
// при 50 он умещается в нижнюю строку один (без подсказки, которой рядом нет места:
// 48+17 > 50), при 40 не умещается нигде — и там, и в строке остаётся короткий вариант.
test('строка настроек: ширины 40 и 50 — текст внутри рамки; при 40 короткие подписи; при фокусе нижняя строка даёт полный текст, где он вмещается', async () => {
  for (const width of [40, 50]) {
    const h = makeJvHarness({ width, height: 22 });
    try {
      h.key('1', { alt: true });
      await settle();
      const chat = h.locate('Личный чат');
      assert.ok(chat !== null, `Alt+1 не открыл список чатов (width ${width})`);
      h.doubleClick(chat.x, chat.y);
      await settle();
      const frame = h.frame();
      const barIndex = frame.findIndex((line) => line.includes('Модель:') || line.includes('Мод: '));
      assert.ok(barIndex >= 0, `при ${width} нет строки настроек`);
      const bar = frame[barIndex]!;
      // Границы окна: левая и правая рамки той же строки — за них текст не выходит.
      assert.equal(bar[0], '║', `при ${width} строка вышла за левую рамку: ${bar}`);
      assert.equal(bar[width - 1], '║', `при ${width} строка вышла за правую рамку: ${bar}`);
      if (width === 40) {
        // Узкий экран: полные подписи в 36 ячеек текста не умещаются — строка короткие.
        assert.ok(bar.includes('Мод: ') && !bar.includes('Модель:'), `при 40 строка не сократила подписи: ${bar}`);
      } else {
        assert.ok(bar.includes('Модель: — · Собеседник: Кира · Режим: Спросить'), `при 50 полные подписи не сложались: ${bar}`);
      }
      // Клик по строке — фокус на ней (и открытый диалог, который тут же закрывается
      // без выбора): после закрытия фокус вернулся на строку, и нижняя строка
      // приложения даёт полный текст (46+2=48) — он вмещается в 50 один; при 40 он
      // не вмещается нигде, и строка держит короткий вариант без усечения.
      h.click(3, barIndex + 1);
      await settle();
      h.key('escape');
      await settle();
      const statusLine = h.frame()[h.frame().length - 1]!;
      if (width === 50) {
        assert.ok(statusLine.includes('Модель: — · Собеседник: Кира · Режим: Спросить'), `при 50 фокус не дал полного текста в статусе: ${statusLine}`);
      } else {
        assert.ok(statusLine.includes('Мод: — · Соб: Кира · Режим: Спросить'), `при 40 статус не дал полного короткого текста: ${statusLine}`);
        assert.ok(!statusLine.includes('Спросить…'), `при 40 статус усёк значение: ${statusLine}`);
      }
    } finally {
      h.app.stop();
    }
  }
});

// ── CLI-W3-6: команды → диалоги по таблице реестра ────────────────────────────────────

/**
 * Набрать слэш-команду в композере и выполнить Enter'ом — путь, которым её набирает
 * человек. Фокус — через focusComposer экрана: после клика по строке списка он держится
 * на списке, и клавиши набора до композера не дошли бы (тот же шаг, что в существующих
 * тестах композера).
 */
function runInComposer(h: JvHarness, line: string): void {
  h.app.focusComposer();
  h.typeText(line);
  h.key('enter');
}

/**
 * Открыт ли Dialog с таким заголовком: строка его.title — рамка '═' с маркером закрытия
 * '[×]' и заголовком внутри. Меню («Проект · Вид · Помощь»), заголовок окна и строка
 * статуса таких строк не дают — иначе проверка модалки путала бы хром экрана с диалогом.
 */
function dialogOpen(h: JvHarness, title: string): boolean {
  return h.frame().some((line) => line.includes('[×]') && line.includes(title));
}

test('CLI-W3-6 c1: таблица покрывает весь реестр и все экранные имена — 0 непокрытых', () => {
  const registryNames = new Set(createCommandRegistry().map((spec) => spec.name));
  const screenNames = new Set(JV_COMMAND_NAMES);
  const tableNames = new Set(COMMAND_UI_TABLE.map((entry) => entry.name));

  const uncoveredRegistry = [...registryNames].filter((name) => !tableNames.has(name));
  const uncoveredScreen = [...screenNames].filter((name) => !tableNames.has(name));
  // Печатается и при нуле: «0 непокрытых» — факт прогона, а не молчание теста.
  console.log(`непокрытых имён реестра: ${uncoveredRegistry.length}, экранных имён: ${uncoveredScreen.length}`);
  assert.deepEqual(uncoveredRegistry, [], 'в таблице нет записей реестра');
  assert.deepEqual(uncoveredScreen, [], 'в таблице нет экранных имён');
  assert.equal(tableNames.size, COMMAND_UI_TABLE.length, 'в таблице дублирующихся имён быть не может');

  // Каждое имя описано ровно один раз и в своей категории: экранные имена помечены
  // «не слэш-команда» ('screen'), реестровые — диалогом, текстом или «нет выбираемого».
  for (const entry of COMMAND_UI_TABLE) {
    const isRegistryName = registryNames.has(entry.name);
    const isScreenName = screenNames.has(entry.name);
    assert.ok(isRegistryName !== isScreenName, `${entry.name}: имя не из реестра и не из экранных`);
    if (isScreenName) {
      assert.equal(entry.kind, 'screen', `${entry.name}: экранное имя обязано быть помечено «не слэш-команда»`);
      continue;
    }
    assert.ok(['dialog', 'text', 'none'].includes(entry.kind), `${entry.name}: категория вне таблицы`);
    assert.ok(entry.why.length > 0, `${entry.name}: строка без причины`);
  }
  // Состав категорий — ровно строки задачи: восемь диалогов, четыре текста, четыре без диалога.
  const byKind = (kind: string) => COMMAND_UI_TABLE.filter((entry) => entry.kind === kind).map((entry) => entry.name);
  assert.deepEqual(byKind('dialog'), ['/projects', '/use', '/chats', '/open', '/new', '/persona', '/model', '/mode']);
  assert.deepEqual(byKind('text'), ['/personas', '/talk', '/history', '/queue']);
  assert.deepEqual(byKind('none'), ['/stop', '/restore', '/help', '/quit']);
});

test('CLI-W3-6 c2: /projects без аргумента — диалог проектов с «Личное»; выбор — путь /use; Esc — ничего не меняется', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const reqBase = h.log.requests.length;
    runInComposer(h, '/projects');
    await settle();
    const f = h.frameText();
    assert.ok(dialogOpen(h, ' Проект '), 'диалог проектов не открылся');
    assert.ok(f.includes('Мастерская · 1 чат(ов)'), 'в диалоге нет списка проектов');
    assert.ok(f.includes('Личное'), 'в диалоге нет «Личного»');
    // До выбора — ровно GET каталога команды, ни одной команды применения, контекст прежний.
    assert.equal(h.log.requests.filter((r) => r === 'GET /api/projects').length, 1, '/projects сделал не один GET');
    assert.equal(h.context.current.projectId, null, 'контекст изменился до выбора');
    const cmdBase = h.log.commands.length;

    // Пункт «Мастерская» — в диалоге, не в строке навигатора: у строки навигатора
    // другой формат («1 чат»), и locate по строке диалога ('1 чат(ов)') берёт окно.
    const row = h.locate('Мастерская · 1 чат(ов)');
    assert.ok(row !== null, 'проект нельзя выбрать');
    assert.ok(dialogOpen(h, ' Проект '), 'пункт найден вне диалога');
    h.doubleClick(row.x, row.y);
    await settle();
    // Выбор — ровно тот же путь, что /use <id>: применённый контекст и полный текст итога.
    assert.equal(h.context.current.projectId, 'p2', 'выбор не применил проект');
    assert.ok(h.frameText().includes('Проект выбран: Мастерская · p2'), 'итог выбора не назван');
    assert.equal(h.log.requests.length, reqBase + 1, 'выбор породил второй запрос');
    assert.equal(h.log.commands.length, cmdBase, 'выбор породил лишнюю команду реестра');
    assert.ok(!dialogOpen(h, ' Проект '), 'диалог не закрылся выбором');
    // …и та же смена области навигатора (17cc4b83): прежде выбор менял ContextStore,
    // а загрузчик оставался в прежней области. Без второго запроса каталога.
    assert.deepEqual(h.log.setProject, ['p2'], 'выбор проекта не переключил область навигатора');
    assert.equal(h.log.requests.length, reqBase + 1, 'смена области навигатора дала второй запрос');

    // Тот же диалог ещё раз и Esc: ни применения, ни лишнего запроса — прежний выбор цел.
    runInComposer(h, '/projects');
    await settle();
    assert.ok(dialogOpen(h, ' Проект '), 'повторный /projects не открыл диалог');
    h.key('escape');
    await settle();
    assert.ok(!dialogOpen(h, ' Проект '), 'Esc не закрыл диалог');
    assert.equal(h.context.current.projectId, 'p2', 'Esc изменил выбранный проект');
    assert.equal(h.log.requests.length, reqBase + 2, 'закрытие без выбора дало запрос сверх GET диалога');
    // Из команд — только сама /projects: выбора, который бы что-то применил, не было.
    assert.deepEqual(h.log.commands.slice(cmdBase), [{ name: '/projects', args: [] }], 'закрытие без выбора дало лишнюю команду');

    // «Личное» — тот же путь, что /use 0: и контекст, и область навигатора (17cc4b83).
    runInComposer(h, '/projects');
    await settle();
    assert.ok(dialogOpen(h, ' Проект '), 'диалог проектов не открылся');
    const personalRow = h.locate('Личное · чаты без проекта');
    assert.ok(personalRow !== null, '«Личное» нельзя выбрать');
    h.doubleClick(personalRow.x, personalRow.y);
    await settle();
    assert.equal(h.context.current.projectId, null, 'выбор «Личного» не применил контекст');
    assert.deepEqual(h.log.setProject, ['p2', null], 'выбор «Личного» не переключил область навигатора');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3 (двойник) c2: явная /use — одна смена области на действие, не две', async () => {
  // applyProjectChoice уже уведомляет экран (onProjectChosen → actions.loadScope), а
  // TuiActions.runCommand звал загрузчик ещё раз: каждое /use давало ДВЕ смены области,
  // то есть два Leave/Join на транспорте. Одно действие — один вызов загрузчика.
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    runInComposer(h, '/use 1'); // p1
    await settle();
    assert.equal(h.context.current.projectId, 'p1', '/use 1 не применил контекст');
    assert.deepEqual(h.log.setProject, ['p1'], `одно действие дало ${h.log.setProject.length} смены области`);

    runInComposer(h, '/use 2'); // p2
    await settle();
    assert.equal(h.context.current.projectId, 'p2', '/use 2 не применил контекст');
    assert.deepEqual(h.log.setProject, ['p1', 'p2'], 'смена области на действие не одна');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 c2: /chats без аргумента — диалог чатов; выбор — ровно один open; Esc — чат не открыт', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    runInComposer(h, '/chats');
    await settle();
    const f = h.frameText();
    assert.ok(dialogOpen(h, ' Чат '), 'диалог чатов не открылся');
    assert.ok(f.includes('Личный чат · active'), 'в диалоге нет чатов текущего контекста');
    const openBase = h.log.opened.length;
    assert.equal(openBase, 0, 'до выбора чата было открытие');

    const row = h.locate('Другой личный · active');
    assert.ok(row !== null, 'чат нельзя выбрать');
    h.doubleClick(row.x, row.y);
    await settle();
    assert.deepEqual(h.log.opened, ['c2'], 'выбор дал не ровно один open');
    assert.equal(h.context.current.chat?.id, 'c2', 'выбранный чат не стал открытым');
    assert.ok(!dialogOpen(h, ' Чат '), 'диалог не закрылся выбором');

    // Повторный диалог и Esc: второго open и изменения чата нет.
    runInComposer(h, '/chats');
    await settle();
    assert.ok(dialogOpen(h, ' Чат '), 'повторный /chats не открыл диалог');
    h.key('escape');
    await settle();
    assert.deepEqual(h.log.opened, ['c2'], 'Esc открыл чат');
    assert.equal(h.context.current.chat?.id, 'c2', 'Esc сменил открытый чат');
  } finally {
    h.app.stop();
  }
});

// Выбор в диалоге команды идёт через openCommandListDialog: его отказ обязан идти тем же
// путём reportCommandError, что отказ любой другой команды (17cc4b83). Прежний `void
// request.choose(item)` оставлял обрыв запроса смены режима unhandledRejection — без строки
// отказа в ленте.
test('CLI-W3 rework (17cc4b83): отказ смены режима из диалога /mode — строка ленты, не unhandled rejection', async () => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => { seen.push(reason); };
  process.on('unhandledRejection', onRejection);
  // Свой транспорт не пишет в log.requests harness'а — попытки смены считает сам тест.
  let putMode = 0;
  const h = makeJvHarness({
    width: 120, height: 40,
    fetchImpl: async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT' && /\/mode$/.test(target)) {
        putMode += 1;
        // Тот же отказ, что даёт живой сервер: текст из тела, статус 500.
        return {
          ok: false, status: 500,
          text: () => Promise.resolve(JSON.stringify({ error: 'смена режима оборвалась' })),
          headers: new Headers(),
        } as Response;
      }
      const chatMatch = /\/api\/chats\/([^/?]+)$/.exec(target);
      if (method === 'GET' && chatMatch !== null) {
        // Тот же ответ, что у встроенной подставы harness'а: чат открывается по своему DTO.
        const id = chatMatch[1] ?? '';
        const body = id === 'c1'
          ? { id: 'c1', name: 'Личный чат', projectId: null, status: 'active', mode: 'default', personaId: 'pers-kira' }
          : id === 'c2'
            ? { id: 'c2', name: 'Другой личный', projectId: null, status: 'active' }
            : id === 'c10'
              ? { id: 'c10', name: 'Проектный чат', projectId: 'p1', status: 'active' }
              : { id: 'c11', name: 'Второй проектный', projectId: 'p1', status: 'active' };
        return { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)), headers: new Headers() } as Response;
      }
      return { ok: true, status: 200, text: () => Promise.resolve('[]'), headers: new Headers() } as Response;
    },
  });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();

    runInComposer(h, '/mode');
    const opened = await waitForFrame(h, ' Режим прав ');
    assert.ok(opened, 'диалог режимов не открылся');
    const row = h.locate('acceptEdits');
    assert.ok(row !== null, 'режим нельзя выбрать');
    h.doubleClick(row.x, row.y);
    const refused = await waitForFrame(h, 'смена режима оборвалась');
    // Ровно одна попытка смены и её отказ — штатная строка ленты (тот же путь, что у /new).
    assert.ok(refused, 'отказ выбора не стал строкой ленты');
    assert.equal(putMode, 1, 'отказанный PUT mode повторился сам');
    await settle();
    assert.equal(seen.length, 0, `unhandled rejection: ${JSON.stringify(seen.map(String))}`);
  } finally {
    process.off('unhandledRejection', onRejection);
    h.app.stop();
  }
});

test('CLI-W3-6 c2: /model без аргумента — диалог каталога с «сейчас»; выбор — ровно один PUT; Esc — настройки целы', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();

    runInComposer(h, '/model');
    await settle();
    const f = h.frameText();
    assert.ok(dialogOpen(h, ' Модель '), 'диалог моделей не открылся');
    assert.ok(f.includes('claude-sonnet-5-5'), 'в диалоге нет каталога моделей');
    const putBase = h.log.requests.filter((r) => r.startsWith('PUT')).length;
    assert.equal(putBase, 0, 'до выбора модели был PUT');

    const row = h.locate('claude-haiku-4-5');
    assert.ok(row !== null, 'модель нельзя выбрать');
    h.doubleClick(row.x, row.y);
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1').length, 1, 'выбор дал не ровно один PUT');
    assert.ok(h.frameText().includes('Модель: claude-haiku-4-5'), 'смена модели не названа');

    // Повторный диалог и Esc: прежняя выбранная модель цела, нового PUT нет.
    runInComposer(h, '/model');
    await settle();
    assert.ok(h.frameText().includes('claude-haiku-4-5 · сейчас'), 'текущая модель не помечена в диалоге');
    h.key('escape');
    await settle();
    assert.ok(!dialogOpen(h, ' Модель '), 'Esc не закрыл диалог');
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1').length, 1, 'закрытие без выбора дало второй PUT');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 c2: /mode без аргумента — диалог режимов, опасный помечен; выбор — ровно один PUT mode; Esc — режим цел', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();

    runInComposer(h, '/mode');
    await settle();
    const f = h.frameText();
    assert.ok(dialogOpen(h, ' Режим прав '), 'диалог режимов не открылся');
    assert.ok(f.includes('bypass · опасно'), 'опасный режим не помечен');
    const putBase = h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length;
    assert.equal(putBase, 0, 'до выбора режима был PUT mode');

    const row = h.locate('acceptEdits');
    assert.ok(row !== null, 'режим нельзя выбрать');
    h.doubleClick(row.x, row.y);
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length, 1, 'выбор дал не ровно один PUT mode');
    assert.ok(h.frameText().includes('Режим: acceptEdits'), 'смена режима не названа');

    runInComposer(h, '/mode');
    await settle();
    h.key('escape');
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'PUT /api/chats/c1/mode').length, 1, 'закрытие без выбора дало второй PUT mode');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 c2: /persona без аргумента — диалог собеседников; выбор — ровно один POST; Esc — собеседник цел', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();

    runInComposer(h, '/persona');
    await settle();
    const f = h.frameText();
    assert.ok(dialogOpen(h, ' Собеседник '), 'диалог собеседников не открылся');
    assert.ok(f.includes('Майя · maya'), 'в диалоге нет персон контекста');
    const postBase = h.log.requests.filter((r) => r === 'POST /api/chats/c1/persona').length;
    assert.equal(postBase, 0, 'до выбора собеседника был POST');

    const row = h.locate('Майя · maya');
    assert.ok(row !== null, 'персону нельзя выбрать');
    h.doubleClick(row.x, row.y);
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'POST /api/chats/c1/persona').length, 1, 'выбор дал не ровно один POST');
    // Ровно строка смены («Собеседник: <имя> · <id>») — не общее «Собеседник:»: команда
    // сама печатает «Собеседник чата · …» перед диалогом, и общая проверка была бы
    // истинна даже когда смена не названа.
    assert.ok(h.frameText().includes('Собеседник: Майя · pers-maya'), 'смена собеседника не названа');

    runInComposer(h, '/persona');
    await settle();
    h.key('escape');
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'POST /api/chats/c1/persona').length, 1, 'закрытие без выбора дало второй POST');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 c2: /new без аргументов — форма «Новый чат»; «Создать без параметров» — один POST; Esc — ни команды, ни POST', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    runInComposer(h, '/new');
    await settle();
    const f = h.frameText();
    assert.ok(dialogOpen(h, ' Новый чат '), 'форма нового чата не открылась');
    assert.ok(f.includes('Создать без параметров'), 'у формы нет создания без параметров');
    assert.ok(f.includes('Выбрать собеседника'), 'у формы нет выбора собеседника');
    const postBase = h.log.requests.filter((r) => r.startsWith('POST')).length;
    assert.equal(postBase, 0, 'до действия формы был POST');

    // Выбор параметра возвращает к форме с ним показанным — сама форма решает, когда создавать.
    const personaAction = h.locate('Выбрать собеседника');
    assert.ok(personaAction !== null);
    h.doubleClick(personaAction.x, personaAction.y);
    await settle();
    assert.ok(h.frameText().includes('Собеседник нового чата'), 'пикер собеседника не открылся');
    const maya = h.locate('Майя · maya');
    assert.ok(maya !== null);
    h.doubleClick(maya.x, maya.y);
    await settle();
    assert.ok(dialogOpen(h, ' Новый чат '), 'пикер не вернул к форме');
    assert.ok(h.frameText().includes('Собеседник: Майя · maya'), 'выбранный параметр не показан в форме');
    assert.equal(h.log.requests.filter((r) => r.startsWith('POST')).length, 0, 'выбор параметра создал чат');

    // «Создать» — ровно один POST с выбранным параметром: тело создания несёт personaId.
    const create = h.locate('Создать');
    assert.ok(create !== null);
    h.doubleClick(create.x, create.y);
    await settle();
    const posts = h.log.requests.filter((r) => r === 'POST /api/chats');
    assert.equal(posts.length, 1, 'создание дало не ровно один POST');
    assert.ok(h.frameText().includes('Чат создан'), 'создание не названо');
    assert.deepEqual(h.log.opened, ['c-created'], 'созданный чат не открылся ровно один раз');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 c3: текстовые команды не открывают модалок; /history 5 печатает как прежде', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // История — до открытия чата: живой путь читает её при open и сидит ленту (CLI-W3-2).
    h.live.setHistoryForTest([{ kind: 'text', text: 'прежняя строка', personaId: null, parentToolUseId: null, timestamp: null, delegationTaskId: null, model: null }]);
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null);
    h.doubleClick(chat.x, chat.y);
    await settle();
    for (const line of ['/personas', '/talk', '/history 5', '/queue', '/help']) {
      runInComposer(h, line);
      await settle();
      for (const title of [' Проект ', ' Чат ', ' Модель ', ' Новый чат ']) {
        assert.ok(!dialogOpen(h, title), `${line} открыл модалку «${title.trim()}» (таблица: текст)`);
      }
    }
    // /history 5 — та же печать снимка, что была: строка истории в ленте.
    assert.ok(h.frameText().includes('прежняя строка'), '/history 5 не напечатал историю');
    // /personas и /talk — текстовые списки персон (та же печать, что у REPL-пути).
    assert.ok(h.frameText().includes('Кира'), 'текстовый список персон не напечатан');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 rework: поздний список /chats после смены контекста не открывает диалог чата', async () => {
  // GET чатов в полёте: ответ придёт только когда тест поднимет gate.
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = makeJvHarness({
    width: 120, height: 40,
    gateFetch: (url) => (/\/api\/chats$/.test(url) ? gate : null),
  });
  try {
    runInComposer(h, '/chats');
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'GET /api/chats').length, 1, 'запрос чатов не ушёл');
    assert.ok(!dialogOpen(h, ' Чат '), 'диалог открылся до ответа');
    // Пока GET в полёте, человек выбирает проект — то же изменение состояния, что делает
    // выбор в навигаторе (тот же ContextStore и своё поколение).
    h.context.apply(h.context.nextGeneration(), { projectId: 'p1', projectName: 'AI Home', chat: null, history: [] });
    release!();
    await settle();
    // Поздний список — список о покинутом контексте: поверх нового он не открывает диалог
    // и не делает из него никакого действия (тот же generation-гейт, что у /open).
    assert.ok(!dialogOpen(h, ' Чат '), 'поздний список открыл диалог чата поверх нового контекста');
    assert.deepEqual(h.log.opened, [], 'поздний список открыл чат');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 rework: повторный /chats, пока первый не доделан, — одного слоя и один запрос', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Два вызова до конца первого открытия (первый ещё в полёте): второй отбивается
    // in-flight защитой — тот же смысл, что openInFlight для /open.
    runInComposer(h, '/chats');
    runInComposer(h, '/chats');
    await settle();
    assert.equal(h.log.requests.filter((r) => r === 'GET /api/chats').length, 1, 'повторный вызов дал второй GET того же списка');
    assert.deepEqual(h.log.commands, [{ name: '/chats', args: [] }], 'повторный вызов дошёл до реестра вторым слоем');
    assert.ok(dialogOpen(h, ' Чат '), 'первый диалог чатов не открылся');
    // Выбор живого слоя работает как прежде.
    const row = h.locate('Другой личный · active');
    assert.ok(row !== null, 'чат нельзя выбрать');
    h.doubleClick(row.x, row.y);
    await settle();
    assert.deepEqual(h.log.opened, ['c2'], 'выбор живого диалога не открыл чат');
    // После конца первого вызова защита снята: команда работает снова.
    runInComposer(h, '/chats');
    await settle();
    assert.ok(dialogOpen(h, ' Чат '), 'после закрытия /chats не открыл диалог снова');
    assert.equal(h.log.requests.filter((r) => r === 'GET /api/chats').length, 2, 'вызов после конца дал не второй GET');
    h.key('escape');
    await settle();
  } finally {
    h.app.stop();
  }
});

// ── CLI-W3-7: визуальный язык — активные чаты, панели, цвет (макет ide-jv-b «Стало»).
// Цвета читаются из карты aiHomeThemes (как в тесте темы), а не литералами: правка
// карты краснит эти тесты. Маркеры и шапки — текстовые проверки кадра.

/** Пара роли из карты темы (тот же читатель, что в tui-jsvision-theme). */
function rolePair(mode: 'light' | 'dark', role: string): { fg: string; bg: string } {
  const theme = aiHomeThemes[mode] as unknown as Record<string, { fg: string; bg: string }>;
  const value = theme[role];
  assert.ok(value !== undefined, `роли ${role} нет в карте темы`);
  return { fg: value.fg, bg: value.bg };
}

/**
 * Пять строк p1 со всеми проверяемыми статусами: working/waiting — идущий ход,
 * starting/active/finished — нет. Порядок по updatedAt: working первой.
 */
function statusRows(): Array<{ id: string; name: string; projectId: string; status: SessionStatusDto; updatedAt: string }> {
  const base = new Date('2026-11-29T10:00:00.000Z').getTime();
  const mk = (i: number, status: SessionStatusDto) => ({
    id: `w37c${i}`, name: `Чат ${status}`, projectId: 'p1', status,
    updatedAt: new Date(base - i * 3600000).toISOString(),
  });
  return [mk(1, 'working'), mk(2, 'waiting'), mk(3, 'active'), mk(4, 'finished'), mk(5, 'starting')];
}

for (const mode of ['light', 'dark'] as const) {
  test(`CLI-W3-7 c2 (${mode}): строка хода — фон/знак/подпись; открытая строка в фокусе и без`, async () => {
    // 50×30: Dialog 20 строк (формула «на 10 ниже экрана») — в его список чатов
    // помещаются все пять проверяемых статусов; на 24 строках терминала их было бы
    // меньше списка и часть строк ушла бы за прокрутку.
    const h = makeJvHarness({ width: 50, height: 30, theme: mode });
    try {
      const epoch = h.store.beginScopeLoad(projectScopeKey('p1'));
      assert.ok(h.store.applyScope(projectScopeKey('p1'), epoch, statusRows()), 'замена p1 не прошла');
      // Открыть проект и его чаты в Dialog'е (тот же путь, что существующий тест
      // открытия двойным кликом на 50 колонках).
      h.key('1', { alt: true });
      await settle();
      const project = h.locate('AI Home');
      assert.ok(project !== null, 'проект AI Home не в списке Dialog');
      h.doubleClick(project.x, project.y);
      await settle();

      const working = rolePair(mode, 'chatWorkingRow');
      const workingMark = rolePair(mode, 'chatWorkingMark');

      const frame = h.frame();
      const rowOf = (name: string): { x: number; y: number; line: string } => {
        const at = h.locate(name);
        assert.ok(at !== null, `строки «${name}» нет в кадре`);
        return { x: at.x, y: at.y, line: frame[at.y - 1]! };
      };

      // working вне фокуса и выбора: индиго-фон имени, ◐ своего цвета, подпись строки.
      const w = rowOf('Чат working');
      assert.ok(w.line.includes('◐'), 'у строки хода нет знака ◐');
      assert.ok(w.line.includes('Идёт работа'), 'у строки хода нет подписи «Идёт работа»');
      const wColor = cellColor(h, w.x, w.y);
      assert.equal(wColor.bg, working.bg, 'фон строки хода не chatWorkingRow');
      assert.equal(wColor.fg, working.fg, 'текст строки хода не chatWorkingRow');
      const wMark = cellColor(h, w.line.indexOf('◐') + 1, w.y);
      assert.equal(wMark.fg, workingMark.fg, 'знак хода не chatWorkingMark на своём фоне');
      assert.equal(wMark.bg, working.bg, 'знак хода не на фоне строки');

      // waiting: та же заливка, своя подпись.
      const q = rowOf('Чат waiting');
      assert.ok(q.line.includes('◐'), 'у ожидающей строки нет знака ◐');
      assert.ok(q.line.includes('Ждёт решения'), 'у ожидающей строки нет подписи «Ждёт решения»');
      assert.equal(cellColor(h, q.x, q.y).bg, working.bg, 'фон ожидающей строки не chatWorkingRow');

      // starting/active/finished — не идущий ход: ни знака, ни подписи, ни индиго-фона.
      for (const name of ['Чат active', 'Чат finished', 'Чат starting']) {
        const plain = rowOf(name);
        assert.ok(!plain.line.includes('◐'), `${name}: завершённое/не-ходовое состояние получило ◐`);
        assert.ok(!plain.line.includes('Идёт работа') && !plain.line.includes('Ждёт решения'), `${name}: получило подпись хода`);
        assert.notEqual(cellColor(h, plain.x, plain.y).bg, working.bg, `${name}: получило фон строки хода`);
      }

      // Дата строки хода не потерялась под заливкой и подписью.
      assert.ok(w.line.includes('29.11') || w.line.includes('вчера'), 'строка хода потеряла дату');
    } finally {
      h.app.stop();
    }
  });

  test(`CLI-W3-7 c2 (${mode}): открытая строка в фокусе и без — приоритет заливки и знаков`, async () => {
    // Открытие проверяется на панели 120×40: в Dialog'е открытие закрывает слой,
    // а открытая строка должна оставаться в списке.
    const h = makeJvHarness({ width: 120, height: 40, theme: mode });
    try {
      const project = h.locate('AI Home');
      assert.ok(project !== null, 'проект AI Home не в панели');
      h.doubleClick(project.x, project.y);
      await settle();

      const focusedRole = rolePair(mode, 'listFocused');
      const selectedRole = rolePair(mode, 'listSelected');

      const chat = h.locate('Проектный чат');
      assert.ok(chat !== null, 'строк чатов проекта нет в кадре');
      h.click(chat.x, chat.y); // фокус на строке хода
      h.key('enter'); // открыть чат — строка становится выбранной, фокус остаётся
      await settle();
      const frameAfter = h.frame();
      // После открытия имя чата есть и в заголовке окна: строку списка ищет маркер хода.
      const at = h.locate('◐Проектный чат');
      assert.ok(at !== null, 'открытая строка пропала из списка');
      const openLine = frameAfter[at.y - 1]!;
      assert.ok(openLine.includes('>'), 'в фокусной строке нет маркера >');
      assert.ok(openLine.includes('●'), 'в открытой строке нет маркера ●');
      assert.ok(openLine.includes('◐'), 'открытая строка потеряла знак хода');
      const openColor2 = cellColor(h, at.x, at.y);
      assert.equal(openColor2.bg, focusedRole.bg, 'открытая строка в фокусе не на listFocused');
      // Знак на чужой заливке наследует её цвет текста (не planText).
      const openMark = cellColor(h, openLine.indexOf('◐') + 1, at.y);
      assert.equal(openMark.fg, focusedRole.fg, '◐ на фокусной заливке не наследует её цвет');

      // Открытая строка без фокуса: фон listSelected, ● и ◐ остаются, > уходит.
      h.key('tab'); // фокус уходит из списка
      const after = h.frame();
      const still = h.locate('◐Проектный чат');
      assert.ok(still !== null);
      const leftLine = after[still.y - 1]!;
      assert.ok(leftLine.includes('●'), 'открытая строка без фокуса потеряла ●');
      assert.ok(leftLine.includes('◐'), 'открытая строка без фокуса потеряла знак хода');
      assert.ok(!leftLine.includes('>'), 'маркер > остался без фокуса');
      assert.equal(cellColor(h, still.x, still.y).bg, selectedRole.bg, 'открытая строка без фокуса не на listSelected');
      // И дата не потерялась ни при одной из заливок.
      assert.ok(openLine.includes('вчера') || openLine.includes('29.11'), 'открытая строка в фокусе потеряла дату');
      assert.ok(leftLine.includes('вчера') || leftLine.includes('29.11'), 'открытая строка без фокуса потеряла дату');
    } finally {
      h.app.stop();
    }
  });
}

for (const mode of ['light', 'dark'] as const) {
  test(`CLI-W3-7 c3 (${mode}): шапки секций со счётчиками, разделитель, ▸ вкладки, > за фокусом`, () => {
    for (const [width, height] of [[120, 40], [80, 24]] as const) {
      const h = makeJvHarness({ width, height, theme: mode });
      try {
        const frame = h.frame();
        const joined = frame.join('\n');
        // Шапки: имена секций и счётчики (счётчик — длина текущего списка).
        assert.ok(joined.includes('Проекты'), `${width}×${height}: нет шапки «Проекты»`);
        assert.ok(joined.includes('Чаты ·'), `${width}×${height}: нет шапки «Чаты ·»`);
        assert.ok(/Проекты\s+3/.test(joined), `${width}×${height}: у шапки проектов нет счётчика`);
        assert.ok(/Чаты · Личное\s+2/.test(joined), `${width}×${height}: у шапки чатов нет счётчика`);
        // Видимый разделитель секций.
        assert.ok(frame.some((row) => row.includes('──────')), `${width}×${height}: нет разделителя секций`);
        // Текущая вкладка помечена ▸ (ровно одна).
        assert.equal(count(joined, '▸'), 1, `${width}×${height}: маркер ▸ не один`);
        assert.ok(frame.some((row) => row.includes('▸ ') && row.includes('Разговор')), `${width}×${height}: ▸ не на активной вкладке`);

        // Фокус следует за >: ↑ по списку чатов переносит маркер, ● (выбора) нет.
        const heading = h.locate('Чаты ·');
        assert.ok(heading !== null);
        const firstChat = h.locate('Личный чат');
        assert.ok(firstChat !== null, 'нет первой строки чатов');
        h.click(firstChat.x, firstChat.y);
        const afterDown = h.frame();
        const focusedLine = afterDown[firstChat.y - 1]!;
        assert.ok(focusedLine.includes('>'), 'после клика на строке нет маркера >');
        h.key('down');
        const moved = h.frame();
        const nextLine = moved[firstChat.y]!; // следующая строка списка
        assert.ok(nextLine.includes('>'), 'маркер > не следует за фокусом после ↓');
        assert.ok(!moved[firstChat.y - 1]!.includes('>'), '> остался на прежней строке');
        assert.ok(!nextLine.includes('●'), 'у неоткрытой строки появился ●');
      } finally {
        h.app.stop();
      }
    }
  });
}

// ── CLI-W3-7 доработка (вердикт 20c668e8): нет видимой правой границы строк,
// тесты реальной ширины панели, поведенческий тест плашки клавиши, переезд ▸,
// раскладка Dialog высотой 8 (top = 0).

test('CLI-W3-7 rework c1: строки чатов без правой границы — ни вертикальной черты у бара списка (120/80/50)', async () => {
  for (const [width, height] of [[120, 40], [80, 24], [50, 24]] as const) {
    const h = makeJvHarness({ width, height });
    try {
      if (width === 50) {
        // В compact-режиме список чатов живёт в Dialog'е навигатора — та же проверка там.
        h.key('1', { alt: true });
        await settle();
      }
      // Открытие проекта загружает его чаты: строка чата с баром есть во всех трёх формах.
      const projectAt = h.locate('AI Home');
      assert.ok(projectAt !== null, `${width}×${height}: проекта нет в кадре`);
      h.doubleClick(projectAt.x, projectAt.y);
      await settle();
      const frame = h.frame();
      // Черта нашего раннего рисования стояла ровно перед баром (list-rows.js:149-151 —
      // библиотечная черта вне клипа). Её нет: ни одного «│» вплотную перед глифом бара.
      assert.ok(
        !frame.some((row) => /[│][▲▼▓▒█]/.test(row)),
        `${width}×${height}: вертикальная черта стоит вплотную к индикатору прокрутки`,
      );
      // Та же структура, что у библиотечного списка проектов: строка заканчивается
      // текстом/пробелом у колонки бара, а не чертой.
      // Строка списка проектов — с счётчиком ('AI Home · 2'); заголовок окна после
      // выбора тоже называет проект ('AI Home · …'), его брать нельзя.
      const projectRow = frame.find((row) => row.includes('AI Home · 2'));
      assert.ok(projectRow !== undefined, `${width}×${height}: строки проекта нет в кадре`);
      const barAt = /[▲▼▓▒█]/.exec(projectRow);
      assert.ok(barAt !== null && barAt.index > 0, `${width}×${height}: у строки projects нет бара — сравнение не с чем`);
      assert.notEqual(projectRow[barAt.index - 1], '│', `${width}×${height}: у строки projects черта стоит перед баром`);
      const chatRow = frame.find((row) => row.includes('Проектный чат'));
      assert.ok(chatRow !== undefined, `${width}×${height}: строки чатов нет в кадре`);
      const chatBar = /[▲▼▓▒█]/.exec(chatRow);
      assert.ok(chatBar !== null && chatBar.index > 0, `${width}×${height}: у строки чатов нет бара — сравнение не с чем`);
      assert.notEqual(chatRow[chatBar.index - 1], '│', `${width}×${height}: у строки чатов стоит черта перед баром`);
    } finally {
      h.app.stop();
    }
  }
});

for (const mode of ['light', 'dark'] as const) {
  test(`CLI-W3-7 rework c2 (${mode}): обычная строка хода в панели 120×40 и 80×24 — ◐, фон, имя, дата; статусного текста нет`, async () => {
    for (const [width, height] of [[120, 40], [80, 24]] as const) {
      const h = makeJvHarness({ width, height, theme: mode });
      try {
        // Строка хода без фокуса и без выбора: фокус остаётся на списке проектов
        // (двойной клик выбирает проект, чат не открыт) — это и есть обычная строка.
        const project = h.locate('AI Home');
        assert.ok(project !== null, `${width}×${height}: проекта нет в панели`);
        h.doubleClick(project.x, project.y);
        await settle();
        const frame = h.frame();
        const working = rolePair(mode, 'chatWorkingRow');
        const workingMark = rolePair(mode, 'chatWorkingMark');
        for (const name of ['Проектный чат', 'Второй проектный']) {
          // Ищем начало имени: на узкой панели имя усечено («Второй проект…») — строка
          // от этого не перестаёт быть строкой хода.
          const nameWord = name.split(' ')[0] ?? name;
          const at = h.locate(nameWord);
          assert.ok(at !== null, `${width}×${height}: строки «${name}» нет в кадре`);
          const line = frame[at.y - 1]!;
          assert.ok(line.includes('◐'), `${width}×${height}: у строки хода нет знака ◐`);
          // Статусный текст измеряется по строке, а не по кадру: на 80×24 в кадре есть
          // «Ждёт решения» строки очереди (свой статус), и он не имеет отношения к строке чата.
          // левая рамка окна и полоса крапинки перед ней — не часть строки (CLI-W4)
          const inner = line.replace(/^[░║│]+/, '');
          const rowText = inner.slice(0, inner.search(/[▲▼▓▒█]/));
          // Структура строки хода в панели: знаки + имя (усечение длиной допустимо) +
          // воздух + дата. Статусного текста между именем и датой нет — это зафиксировано
          // структурно: на реальной ширине панели он не умещается вместе с именем, а смысл
          // хода несут ◐ и фон (вердикт ревьюера принят, компромисс допустим).
          const body = rowText.replace(/^[\s>●◐]+/, '');
          const dateMatch = /(29\.11|28\.11|вчера)$/.exec(body);
          assert.ok(dateMatch !== null, `${width}×${height}: строка хода потеряла дату`);
          const beforeDate = body.slice(0, dateMatch.index).replace(/\s+$/, '');
          const nameOk = beforeDate === name || (beforeDate.endsWith('…') && name.startsWith(beforeDate.slice(0, -1)));
          assert.ok(nameOk, `${width}×${height}: между именем и датой появился текст строки хода или имя потеряно`);
          const color = cellColor(h, at.x, at.y);
          assert.equal(color.bg, working.bg, `${width}×${height}: фон строки хода не chatWorkingRow`);
          assert.equal(color.fg, working.fg, `${width}×${height}: текст строки хода не chatWorkingRow`);
          const mark = cellColor(h, line.indexOf('◐') + 1, at.y);
          assert.equal(mark.fg, workingMark.fg, `${width}×${height}: знак хода не chatWorkingMark`);
          assert.ok(line.includes(nameWord), `${width}×${height}: строка потеряла имя`);
        }
      } finally {
        h.app.stop();
      }
    }
  });
}

test('CLI-W3-7 rework c2: в Dialog 46 (50×24) статусный текст строк хода есть', async () => {
  // Тот же Dialog, что в существующем тесте строки хода: там текст доказан — эта проба
  // держит границу явно: в Dialog'е текст есть, в панели той же темы его нет.
  const h = makeJvHarness({ width: 50, height: 24 });
  try {
    const epoch = h.store.beginScopeLoad(projectScopeKey('p1'));
    assert.ok(h.store.applyScope(projectScopeKey('p1'), epoch, statusRows()), 'замена p1 не прошла');
    h.key('1', { alt: true });
    await settle();
    const project = h.locate('AI Home');
    assert.ok(project !== null, 'проект AI Home не в списке Dialog');
    h.doubleClick(project.x, project.y);
    await settle();
    const frame = h.frame();
    const rowOf = (name: string): string => {
      const at = h.locate(name);
      assert.ok(at !== null, `строки «${name}» нет в кадре`);
      return frame[at.y - 1]!;
    };
    assert.ok(rowOf('Чат working').includes('Идёт работа'), 'в Dialog нет подписи «Идёт работа»');
    assert.ok(rowOf('Чат waiting').includes('Ждёт решения'), 'в Dialog нет подписи «Ждёт решения»');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-7 rework c3: плашка клавиши в нижней полосе — тёплый фон, клавиша ровно на своей плашке (состав как у tildeSegments)', () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const frame = h.frame();
    const statusBarRow = frame.length - 1; // нижняя полоса — последняя строка кадра
    const line = frame[statusBarRow]!;
    const at = line.indexOf('Enter Отправить');
    assert.ok(at >= 0, 'в нижней полосе нет подсказки «Enter Отправить»');
    const keycap = rolePair('light', 'statusKeycap');
    const base = rolePair('light', 'statusBar');
    // Клавиша — на своей плашке: весь сегмент «Enter» (5 клеток) в цветах statusKeycap.
    for (let x = at; x < at + 'Enter'.length; x += 1) {
      const color = cellColor(h, x + 1, statusBarRow + 1);
      assert.equal(color.bg, keycap.bg, `клетка «${line[x]}» клавиши не на плашке statusKeycap`);
      assert.equal(color.fg, keycap.fg, `текст клавиши «${line[x]}» не statusKeycap`);
    }
    // Плашка ровно ширины клавиши: клетка перед ней и клетка после неё — тёплый фон
    // подписи, не чернильная плашка (т.е. ширина и состав = сегменты tildeParts).
    assert.notEqual(cellColor(h, at, statusBarRow + 1).bg, keycap.bg, 'плашка началась раньше клавиши');
    assert.equal(cellColor(h, at + 'Enter'.length + 1, statusBarRow + 1).bg, base.bg, 'плашка кончилась позже клавиши');
    // Подпись — на тёплом фоне statusBar (клавиша отделена плашкой, а не тоном текста).
    const labelColor = cellColor(h, at + 'Enter '.length + 1, statusBarRow + 1);
    assert.equal(labelColor.bg, base.bg, 'подпись не на фоне statusBar');
    assert.equal(labelColor.fg, base.fg, 'текст подписи не statusBar');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-7 rework c4: после Alt+О маркер ▸ ровно один и на новой активной вкладке', () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    const before = h.frame().join('\n');
    assert.equal(count(before, '▸'), 1, 'в начальном состоянии ▸ не один');
    assert.ok(before.includes('▸ Разговор'), 'в начальном состоянии ▸ не на активной вкладке');
    h.key('о', { alt: true });
    const after = h.frame().join('\n');
    assert.equal(count(after, '▸'), 1, 'после Alt+О ▸ не один');
    assert.ok(after.includes('▸ Очередь'), 'после Alt+О ▸ не на новой активной вкладке');
    assert.ok(!after.includes('▸ Разговор'), 'после Alt+О ▸ остался на прежней вкладке');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-7 rework c5: Dialog навигатора высотой 8 (top=0) — шапки и разделитель на месте, последняя строка списка выше нижней рамки', async () => {
  // Терминал 12 → Dialog 8 (lower jvScreenShape, layout.ts:61,73): верхний «воздух»
  // снимается (top=0) — иначе список встал бы на нижнюю рамку.
  const dialogHeight = 8;
  const h = makeJvHarness({ width: 50, height: dialogHeight + 4 });
  try {
    h.key('1', { alt: true });
    await settle();
    const title = h.locate('Проекты и чаты');
    assert.ok(title !== null, 'Alt+1 не открыл Dialog');
    const frame = h.frame();
    const bottomRow = (title.y - 1) + dialogHeight - 1;
    assert.ok(bottomRow < frame.length, 'Dialog не целиком в кадре');
    assert.ok(frame[bottomRow]!.includes('╝'), 'нижней рамки Dialog на ожидаемой строке нет');
    const joined = frame.join('\n');
    assert.ok(joined.includes('Проекты'), 'нет шапки «Проекты»');
    assert.ok(joined.includes('Чаты ·'), 'нет шапки «Чаты ·»');
    assert.ok(frame.some((row) => row.includes('──────')), 'нет разделителя секций');
    const chatRows: number[] = [];
    for (let r = 0; r < frame.length; r += 1) {
      if (frame[r]!.includes('Личный чат')) chatRows.push(r);
    }
    assert.ok(chatRows.length > 0, 'в Dialog нет ни одной строки чатов');
    assert.ok(Math.max(...chatRows) < bottomRow, 'последняя строка списка на рамке или ниже');
    assert.ok(!frame[bottomRow]!.includes('Личный чат'), 'строка чата нарисована по рамке Dialog');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-7 c3: на 50×24 разделение секций живёт в Dialog навигатора (Alt+1), имя проекта не вытесняет шапку', async () => {
  const h = makeJvHarness({ width: 50, height: 24 });
  try {
    // Длинное имя проекта: шапка «Чаты ·» и счётчик должны остаться, вытесняется имя.
    const epoch = h.store.beginProjectsLoad();
    assert.ok(h.store.applyProjects(epoch, [
      { id: 'p1', name: 'Очень длинное имя проекта для проверки усечения', sessionCount: 2 },
    ]), 'замена проектов не прошла');
    h.key('1', { alt: true });
    await settle();
    const frame = h.frame();
    const joined = frame.join('\n');
    assert.ok(joined.includes('Проекты'), 'в Dialog нет шапки «Проекты»');
    assert.ok(joined.includes('Чаты ·'), 'в Dialog нет слова «Чаты ·»');
    assert.ok(frame.some((row) => row.includes('──────')), 'в Dialog нет разделителя секций');
    // Счётчики при длинном имени остаются.
    assert.ok(/Проекты\s+\d/.test(joined), 'у шапки проектов пропал счётчик');
    const chatsHeading = frame.find((row) => row.includes('Чаты ·'));
    assert.ok(chatsHeading !== undefined, 'шапка чатов пропала целиком');
    // Имя проекта в этом тесте без цифр: цифра на строке шапки — её счётчик.
    assert.ok(/\d/.test(chatsHeading), 'у шапки чатов пропал счётчик');
  } finally {
    h.app.stop();
  }
});

test('CLI-W3-6 c3: прямой ввод с аргументом идёт прежним путём без диалога: /use 1, /open c10, /model, /new Имя --model x', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    runInComposer(h, '/use 1');
    await settle();
    assert.equal(h.context.current.projectId, 'p1', '/use 1 не применил контекст');
    assert.ok(!dialogOpen(h, ' Проект '), '/use 1 открыл диалог');

    // Чат той же области: открытие не меняет проект контекста (явный запрос области
    // совпадёт с фактом и не даст транспорта), а /new остаётся в проекте p1.
    runInComposer(h, '/open c10');
    await settle();
    assert.deepEqual(h.log.opened, ['c10'], '/open c10 дал не ровно один open');
    assert.ok(!dialogOpen(h, ' Чат '), '/open c10 открыл диалог');
    assert.equal(h.context.current.projectId, 'p1', '/open чата той же области сменил проект');

    runInComposer(h, '/model claude-haiku-4-5');
    await settle();
    assert.equal(
      h.log.requests.filter((r) => r === 'PUT /api/projects/p1/sessions/c10').length,
      1,
      '/model с значением дал не ровно один PUT проектного чата',
    );
    assert.ok(!dialogOpen(h, ' Модель '), '/model с аргументом открыл диалог');

    runInComposer(h, '/new Прямой чат --model opus');
    await settle();
    assert.ok(!dialogOpen(h, ' Новый чат '), '/new с аргументами открыл форму');
    const posts = h.log.requests.filter((r) => r === 'POST /api/projects/p1/sessions');
    assert.equal(posts.length, 1, '/new с аргументами дал не ровно один POST');
    // «Чат создан» прежнего чата снимается сменой чата (закон ленты): меряется факт —
    // тело создания с флагом и открытый ровно один раз созданный чат.
    assert.ok(h.log.opened.includes('c-created-proj'), 'созданный чат не открылся');
    assert.equal(h.log.opened.filter((id) => id === 'c-created-proj').length, 1, 'созданный чат открылся не один раз');
  } finally {
    h.app.stop();
  }
});

// ── CLI-W4-LAYOUT: раскладка «Синей классики» (образец w4-borland.html) ──────────────
// 80×24 и 120×40 — левый навигатор; окно отставлено на ячейку, в зазоре — крапинка;
// рамка двойная с x=1. 40×24 — ни панели, ни крапинки, ни тени; Alt+1 — списки поверх
// ленты; строки кадра ≤40 ячеек. F10 — меню (MenuBar сам), F1 — справка (jvKeymap).

for (const [width, height] of [[80, 24], [120, 40]] as const) {
  test(`CLI-W4 c1 (${width}×${height}): левый навигатор, крапинка по краям, двойная рамка с x=1`, async () => {
    const h = makeJvHarness({ width, height, theme: 'light' });
    try {
      const f = h.frame();
      assert.equal(f[1]![0], '░', `${width}×${height}: на левом краю нет крапинки`);
      assert.equal(f[1]![width - 1], '░', `${width}×${height}: на правом краю нет крапинки`);
      assert.equal(f[1]![1], '╔', `${width}×${height}: двойная рамка окна не на месте (x=1)`);
      const nav = h.locate('Проекты');
      assert.ok(nav !== null, `${width}×${height}: навигатора нет в кадре`);
      assert.ok(nav.x - 1 < width / 2, `${width}×${height}: навигатор не слева`);
    } finally {
      h.app.stop();
    }
  });
}

test('CLI-W4 c1: F10 открывает меню, F1 — справку по контексту', async () => {
  const h = makeJvHarness({ width: 80, height: 24, theme: 'light' });
  try {
    h.key('f10');
    await settle();
    assert.ok(h.frameText().includes('Настройки чата'), 'F10 не открыл меню');
    h.key('escape');
    await settle();
    h.key('f1');
    await settle();
    assert.ok(dialogOpen(h, ' Справка по текущему контексту '), 'F1 не открыл справку');
  } finally {
    h.app.stop();
  }
});

test('CLI-W4-THEME доработка (B1): F10 → ↓ — фон подсвеченной строки попапа отличается от полосы меню; Enter берёт второй пункт', async () => {
  const h = makeJvHarness({ width: 80, height: 24, theme: 'light' });
  try {
    h.key('f10');
    await settle();
    h.key('down');
    await settle();
    // Второй пункт «Проект» — «Настройки чата» (commands.ts:157): библиотека
    // закрашивает подсвеченную строку попапа menuSelected без какого-либо знака
    // (popup.js:112-115) — отличить её от полосы можно только цветом пары.
    const item = h.locate('Настройки чата');
    assert.ok(item !== null, 'второй пункт меню «Настройки чата» не в кадре');
    const bar = cellColor(h, 1, 1); // полоса меню залита menuBar по всей первой строке (menubar.js:76)
    assert.equal(bar.bg, aiHomeThemes.light.menuBar.bg, 'первая строка кадра — не полоса меню');
    const cell = cellColor(h, item.x, item.y);
    assert.notEqual(cell.bg, bar.bg, 'фон подсвеченной строки попапа совпадает с фоном полосы меню');
    // Дальше — фактическое действие: Enter после ↓ активирует второй пункт —
    // открывается диалог настроек (тот же, что Ctrl+E).
    h.key('enter');
    await settle();
    assert.ok(dialogOpen(h, ' Настройки чата '), 'Enter после ↓ не активировал второй пункт меню');
  } finally {
    h.app.stop();
  }
});

test('CLI-W4 c1: 40×24 — ни панели, ни крапинки; Alt+1 — списки поверх ленты, без тени; строки ≤40', async () => {
  const h = makeJvHarness({ width: 40, height: 24, theme: 'light' });
  try {
    const f = h.frame();
    assert.ok(f.every((row) => row.length <= 40), 'строка кадра шире 40 ячеек');
    assert.ok(!f.some((row) => row.includes('░')), 'на 40 в кадре есть крапинка');
    assert.equal(f[1]![0], '╔', 'рамка окна не во всю ширину');
    assert.ok(h.locate('Проекты') === null, 'боковая панель есть на 40');

    h.key('1', { alt: true });
    await settle();
    assert.ok(dialogOpen(h, ' Проекты и чаты '), 'Alt+1 не открыл списки');
    const f2 = h.frame();
    const y = f2.findIndex((row) => row.includes('Проекты и чаты'));
    assert.ok(y >= 0, 'заголовка Dialog нет');
    const right0 = f2[y]!.lastIndexOf('╗');
    assert.ok(right0 >= 0, 'правой рамки Dialog нет');
    // Тени нет (образец narrow): полоса тени — на строку ниже верхнего края (геометрия
    // drawDropShadow); её ячейка — фон окна, не тень.
    const cell = cellColor(h, right0 + 2, y + 2);
    assert.equal(cell.bg, aiHomeThemes.light.window.bg, 'за рамкой Dialog на 40 — тень');
  } finally {
    h.app.stop();
  }
});

test('CLI-W4 c2: 80→40→80 сохраняет черновик, курсор списка и якорь ленты; повторное Alt+1 — один слой', async () => {
  const h = makeJvHarness({ width: 80, height: 24, theme: 'light' });
  try {
    longFeed(h, 60);
    await settle();
    h.app.focusComposer();
    h.typeText('черновик W4');
    await settle();
    h.key('pageup');
    await settle();
    const firstFeedRow = (rows: string[]): string =>
      rows.map((r) => /(строка \d+)/.exec(r)?.[1]).find((t) => t !== undefined) ?? '';
    const anchorBefore = firstFeedRow(h.frame());
    assert.ok(anchorBefore !== '', 'якорь ленты не установлен');

    // Курсор на строке списка: Alt+1 → Enter (к списку) → ↓ — строка «AI Home» красится
    // listFocused (знак фокуса списка — цветом, глифа у библиотечного списка нет).
    h.key('1', { alt: true });
    await settle();
    h.key('enter');
    await settle();
    h.key('down');
    await settle();
    const cursorBg = (needle: string): string => {
      const f = h.frame();
      const y = f.findIndex((r) => r.includes(needle));
      if (y < 0) return '';
      return cellColor(h, f[y]!.indexOf(needle) + 1, y + 1).bg;
    };
    assert.equal(cursorBg('AI Home'), aiHomeThemes.light.listFocused.bg, 'курсор списка не с выбранной строки');

    // 40: черновик жив; повторное Alt+1 при открытом слое не плодит второй Dialog.
    h.resize(40, 24);
    await settle();
    assert.equal(h.app.draftText, 'черновик W4', 'на 40 черновик затёрся');
    h.key('1', { alt: true });
    await settle();
    assert.equal(h.frame().filter((r) => r.includes('Проекты и чаты')).length, 1, 'повторное Alt+1 открыло второй слой');

    // Закрытие слоя (Tab с фильтра на список — Esc на фильтре намеренно «Очистить»):
    // фокус возвращается живому view, а не остаётся на снятом.
    h.key('tab');
    await settle();
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Проекты и чаты'), 'Esc не закрыл слой');

    // 80: та же подтверждённая картина — черновик, якорь и позиция курсора не тронуты;
    // ↓ двигает курсор с сохранённой строки («AI Home» → «Мастерская»).
    h.resize(80, 24);
    await settle();
    assert.equal(h.app.draftText, 'черновик W4', '80→40→80 затёр черновик');
    assert.equal(firstFeedRow(h.frame()), anchorBefore, '80→40→80 сбил якорь ленты');
    h.key('1', { alt: true });
    await settle();
    h.key('down');
    await settle();
    assert.equal(cursorBg('Мастерская'), aiHomeThemes.light.listFocused.bg, 'курсор после 80→40→80 не с сохранённой строки');
    assert.notEqual(cursorBg('AI Home'), aiHomeThemes.light.listFocused.bg, 'курсор не сдвинулся с сохранённой позиции');
  } finally {
    h.app.stop();
  }
});

test('CLI-W4 c1: тень диалога остаётся на 80 (образец: «жёсткая тень»)', async () => {
  const h = makeJvHarness({ width: 80, height: 24, theme: 'light' });
  try {
    const chat = h.locate('Личный чат');
    assert.ok(chat !== null, 'личного чата нет в навигаторе');
    h.doubleClick(chat.x, chat.y);
    await settle();
    h.key('e', { ctrl: true });
    await settle();
    assert.ok(dialogOpen(h, ' Настройки чата '), 'диалог настроек не открылся');
    const f = h.frame();
    const y = f.findIndex((row) => row.includes('Настройки чата'));
    assert.ok(y >= 0);
    const right0 = f[y]!.lastIndexOf('╗');
    assert.ok(right0 >= 0);
    // Полоса тени — на строку ниже верхнего края (геометрия drawDropShadow).
    const cell = cellColor(h, right0 + 2, y + 2);
    assert.equal(cell.bg, aiHomeThemes.light.shadow.bg, 'справа от диалога на 80 нет тени');
  } finally {
    h.app.stop();
  }
});
