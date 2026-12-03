// Жизненный цикл экрана B (CLI-TUI-18) на новом harness: подписка ровно одна;
// замечание старта до первого кадра; Ctrl+C/Esc — существующая цепочка; resync —
// только текущее поколение (поздний кадр старого не применяется, дубля подписки нет,
// черновик и серверная очередь совпадают со снимником); состояние после SIGCONT
// сохраняется. Enter/exit терминала и сигналы процесса — дело хоста JSVision, их
// сторожит pty-smoke (счёт ?1049h/?1049l и коды выхода), здесь — состояние экрана.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { PendingMessage } from '../src/protocol/serverMessages.ts';
import { JvCommands } from '../src/tui/jsvision/commands.ts';
import { makeJvHarness } from './helpers/jsvision-harness.ts';

/** Строка очереди для DataGrid — тот же PendingMessage, что приносит сервер. */
function pendingMsg(id: string, text: string): PendingMessage {
  return {
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-11-30T11:00:00.000Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  };
}

/**
 * Дать завершиться цепочке промисов (снимник → состояние → deferred-пейнт цикла):
 * ждём макротask — он гарантированно после всех накопившихся микротaskов.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Индекс фокуса очереди — то же Signal, что держит DataGrid (приватное поле экрана). */
function queueFocus(app: object): { peek(): number } {
  return (app as unknown as { queueFocus: { peek(): number } }).queueFocus;
}

// ── вход/выход экрана: ровно одна подписка, идемпотентный stop ─────────────────

test('lifecycle: start/stop — подписка ровно одна; повторные start/stop не добавляют ни подписки, ни отписки', () => {
  const h = makeJvHarness({ width: 120, height: 40, lazy: true });
  try {
    assert.equal(h.live.listenerCount(), 0, 'до start() экран уже подписан на живую сессию');
    h.app.start();
    assert.equal(h.live.listenerCount(), 1, 'start() подписал не ровно один раз');
    h.app.start();
    assert.equal(h.live.listenerCount(), 1, 'повторный start() дал вторую подписку');
    h.app.stop();
    assert.equal(h.live.listenerCount(), 0, 'stop() не отписал от снимников');
    h.app.stop();
    assert.equal(h.live.listenerCount(), 0, 'повторный stop() тронул подписку второй раз');
  } finally {
    h.app.stop();
  }
});

// ── стартовое замечание: отказ каталога — строка ленты, экран живёт ────────────

test('lifecycle: замечание старта — в первом же кадре; экран с ним живёт и штатно выходит', async () => {
  const h = makeJvHarness({ width: 120, height: 40, lazy: true, startupNotice: 'Каталог не поднят: нет связи' });
  try {
    h.app.start();
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Каталог не поднят: нет связи'), 'замечание не в первом кадре');
    assert.ok(f.includes('Проекты') && f.includes('Разговор'), 'отказ каталога убрал экран');
    // Экран с замечанием — обычный: ввод работает, выход — Ctrl+D (EOF прежнего TUI).
    h.app.focusComposer();
    h.typeText('привет');
    h.key('enter');
    await settle();
    assert.deepEqual(h.log.sends, ['привет'], 'экран с замечанием не живёт обычным вводом');
    h.key('d', { ctrl: true });
    await settle();
    assert.equal(h.live.listenerCount(), 0, 'Ctrl+D не вышел из экрана');
  } finally {
    h.app.stop();
  }
});

// ── Ctrl+C/Esc: решения существующей цепочки, вход — keymap экрана ─────────────

test('lifecycle: Ctrl+C в ходе — первый прерывает, второй подряд выходит (один Interrupt)', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.live.setBusy(true); // начался ход: цепочка «подряд» считается в ходе
    h.key('c', { ctrl: true });
    await settle();
    assert.equal(h.log.interrupts, 1, 'первый Ctrl+C в ходе не прервал ход');
    assert.equal(h.live.listenerCount(), 1, 'первый Ctrl+C вышел из экрана');
    h.key('c', { ctrl: true });
    await settle();
    assert.equal(h.log.interrupts, 1, 'второй Ctrl+C подряд повторил Interrupt вместо выхода');
    assert.equal(h.live.listenerCount(), 0, 'второй Ctrl+C подряд не вышел из экрана');
  } finally {
    h.app.stop();
  }
});

test('lifecycle: в покое первый Ctrl+C снимает черновик, второй подряд выходит; Esc в ходе — Stop', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.app.focusComposer();
    h.typeText('черновик');
    assert.equal(h.app.draftText, 'черновик', 'черновик не набрался');
    h.key('c', { ctrl: true });
    await settle();
    assert.equal(h.app.draftText, '', 'первый Ctrl+C в покое не снял черновик');
    assert.equal(h.live.listenerCount(), 1, 'первый Ctrl+C в покое вышел');
    h.key('c', { ctrl: true });
    await settle();
    assert.equal(h.live.listenerCount(), 0, 'второй Ctrl+C подряд не вышел');
  } finally {
    h.app.stop();
  }
  const h2 = makeJvHarness({ width: 120, height: 40 });
  try {
    // «Esc Стоп» в статусе и «Прервать ход» в меню обещают именно это.
    h2.live.setBusy(true);
    h2.key('escape');
    await settle();
    assert.equal(h2.log.interrupts, 1, 'Esc во время хода не остановил ход');
  } finally {
    h2.app.stop();
  }
});

test('lifecycle: выход по Ctrl+C/«/quit» идёт командой quit — живой run() резолвится только её sink’ом (Д1)', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Живой путь: run() резолвится quit-синком библиотеки; прямой stop() (loop.dispose)
    // run() не резолвит — процесс висел с мёртвым вводом (дефект Д1 живой приёмки).
    // Headless это видно по dispatch команды: без неё — выход не живым путём.
    let quitDispatched = 0;
    const off = h.app.loop.onCommand(JvCommands.quit, () => { quitDispatched += 1; });
    try {
      h.app.focusComposer();
      h.typeText('черновик');
      h.key('c', { ctrl: true }); // первый в покое — снять черновик
      await settle();
      assert.equal(quitDispatched, 0, 'первый Ctrl+C уже решил выход');
      h.key('c', { ctrl: true }); // второй подряд — выход
      await settle();
      assert.equal(quitDispatched, 1, 'второй Ctrl+C не вышел через команду quit');
      assert.equal(h.live.listenerCount(), 0, 'выход через quit не остановил экран');
    } finally {
      off();
    }
  } finally {
    h.app.stop();
  }
  const h2 = makeJvHarness({ width: 120, height: 40 });
  try {
    let quitDispatched = 0;
    const off = h2.app.loop.onCommand(JvCommands.quit, () => { quitDispatched += 1; });
    try {
      h2.app.focusComposer();
      h2.typeText('/quit');
      h2.key('enter'); // та же гарантия для «/quit» в композере
      await settle();
      assert.equal(quitDispatched, 1, '«/quit» в композере не вышел через команду quit');
      assert.equal(h2.live.listenerCount(), 0, '«/quit» не остановил экран');
    } finally {
      off();
    }
  } finally {
    h.app.stop();
  }
});

test('lifecycle: Esc диалога закрывает слой и не зовёт Interrupt; Esc в ходе — ровно один Interrupt (вход — JvWindow.onEscape, не keymap)', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.key('e', { ctrl: true }); // диалог настроек
    await settle();
    assert.ok(h.frameText().includes('Настройки чата'), 'диалог настроек не открылся');
    h.key('escape');
    await settle();
    assert.ok(!h.frameText().includes('Настройки чата'), 'Esc не закрыл диалог');
    assert.equal(h.log.interrupts, 0, 'Esc диалога позвал Interrupt — цепочка хода тронута слоем');
    // Тот же Esc в ходе — существующая цепочка: ровно один Interrupt.
    h.live.setBusy(true);
    h.key('escape');
    await settle();
    assert.equal(h.log.interrupts, 1, 'Esc в ходе не остановил ход');
  } finally {
    h.app.stop();
  }
});

test('lifecycle: permission — глобальный вход Esc не сломал безопасный ответ (Esc и Enter = deny, y = allow)', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.live.publish({ permissionCount: 1, permission: { toolName: 'Bash', toolInput: { command: 'npm test' } } });
    await settle();
    assert.ok(h.frameText().includes('Разрешение инструмента'), 'Dialog разрешения не открылся по снимку');
    // keymap читается до модального поддеревa: собственный Esc Dialog'а обходится,
    // снятие модалки делает jv.escape — исход тот же: deny.
    h.key('escape');
    await settle();
    assert.deepEqual(h.log.permissionAnswers, ['n'], 'Esc не стал отказом (безопасный исход)');
  } finally {
    h.app.stop();
  }
  const h2 = makeJvHarness({ width: 120, height: 40 });
  try {
    h2.live.publish({ permissionCount: 1, permission: { toolName: 'Bash', toolInput: null } });
    await settle();
    h2.key('y');
    await settle();
    assert.deepEqual(h2.log.permissionAnswers, ['y'], 'голая y не ответила «разрешить один раз»');
  } finally {
    h2.app.stop();
  }
});

test('lifecycle: после ответа разрешения лента продолжает обновляться новыми снимками (Д6)', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.live.setBusy(true);
    h.live.publish({ permissionCount: 1, permission: { toolName: 'Write', toolInput: null } });
    await settle();
    assert.ok(h.frameText().includes('Разрешение инструмента'), 'карточка не открылась');
    h.key('n');
    await settle();
    assert.deepEqual(h.log.permissionAnswers, ['n'], 'ответ не ушёл');
    assert.ok(!h.frameText().includes('Разрешение инструмента'), 'карточка осталась после ответа');
    // Следующий ход: снимник с его строками — они обязаны дойти до ленты.
    h.live.setBusy(true);
    h.live.publish({ feed: [
      { kind: 'print', text: 'Вы: долгий ход', style: 'plain' },
      { kind: 'status', text: 'Итог: success · 1.0 с', style: 'muted', event: true },
    ] });
    await settle();
    const f = h.frameText();
    assert.ok(f.includes('Вы: долгий ход'), 'реплика после ответа разрешения не вошла в ленту');
    assert.ok(f.includes('Итог: success'), 'итог хода не в ленте');
  } finally {
    h.app.stop();
  }
});

// ── resync: применяется только текущее поколение ───────────────────────────────

test('lifecycle: resync сохраняет черновик, очередь и прокрутку ленты; поздний кадр старого поколения не применяется', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    // Длинная лента: прокрутим к середине и запомним первую видимую строку.
    const feed: Array<{ kind: 'print'; text: string; style: 'plain' }> = [];
    for (let i = 0; i < 30; i += 1) feed.push({ kind: 'print', text: `строка-ленты-${i + 1}`, style: 'plain' });
    h.live.publish({ feed });
    await settle();
    for (let i = 0; i < 8; i += 1) h.wheel(60, 15, 'down');
    await settle();
    // CLI-W3-3: строки ленты без маркера «› » — тонок сам текст строки.
    const token = (line: string): string => /(строка-ленты-\d+)/.exec(line)?.[1] ?? '';
    const firstFeedToken = h.frame().map(token).find((t) => t.length > 0) ?? '';
    assert.ok(firstFeedToken.length > 0, 'после прокрутки в ленте нет ни одной строки');

    // Черновик в композере и открытая вкладка «Очередь» с серверным снимком.
    h.app.focusComposer();
    h.typeText('мой черновик');
    h.key('о', { alt: true });
    h.live.publish({ pending: [pendingMsg('q1', 'реплика очереди')] });
    await settle();
    assert.ok(h.frameText().includes('реплика очереди'), 'серверная очередь не в кадре');
    const focusBefore = queueFocus(h.app).peek();

    // Снимник текущего поколения после разрыва: та же сверенная лента, та же очередь.
    h.live.publish({ epoch: 1 });
    await settle();
    // Поздняя работа прежнего поколения: кадр older revision — на него экран не реагирует.
    h.live.publishStale();
    await settle();

    h.key('р', { alt: true }); // возврат к «Разговору»
    await settle();
    const f = h.frame();
    assert.ok(!f.join('\n').includes('СТАРЫЙ-КАДР'), 'поздний кадр старого поколения перетёр ленту');
    const stillFeedToken = f.map(token).find((t) => t.length > 0) ?? '';
    assert.equal(stillFeedToken, firstFeedToken, 'resync сбил прокрутку ленты');
    assert.equal(h.app.draftText, 'мой черновик', 'resync затёр черновик');
    assert.equal(queueFocus(h.app).peek(), focusBefore, 'resync сдвинул фокус очереди');
    assert.equal(h.live.listenerCount(), 1, 'resync дал вторую подписку на живую сессию');

    // Очередь экрана — та же, что текущий снимник.
    h.key('о', { alt: true });
    await settle();
    assert.ok(h.frameText().includes('реплика очереди'), 'очередь расходится со снимником');
  } finally {
    h.app.stop();
  }
});

// ── SIGCONT: состояние экрана после возврата не теряется ───────────────────────

test('lifecycle: состояние после SIGCONT (reflow+полный кадр хоста) сохранено; Ctrl+Z снова сворачивает', async () => {
  const h = makeJvHarness({ width: 120, height: 40 });
  try {
    h.app.focusComposer();
    h.typeText('мой черновик');
    h.key('о', { alt: true });
    h.live.publish({ pending: [pendingMsg('q1', 'реплика очереди')] });
    await settle();
    assert.ok(h.frameText().includes('реплика очереди'), 'очередь не в кадре');

    // Путь хоста (core/host/signals.js): suspend — soft-leave, continue — re-assert
    // режимов и полный repaint последнего кадра. Часть экрана — состояние, пережившее
    // reflow: тот же сжатый/широкий round-trip, который делает resync после resume.
    h.resize(50, 24);
    const narrow = h.frameText();
    assert.ok(!narrow.includes('Проекты'), 'на узком экране открыта панель навигатора');
    h.resize(120, 40);
    await settle();
    // Возврат к «Разговору»: черновик виден в композере той же вкладки.
    h.key('р', { alt: true });
    await settle();
    assert.ok(h.frameText().includes('мой черновик'), 'черновик потерян после resume');
    h.key('о', { alt: true });
    await settle();
    assert.ok(h.frameText().includes('реплика очереди'), 'очередь потеряна после resume');

    // Жест сворачивания жив: Ctrl+Z поднимает SIGTSTP процесса (в живом пути его
    // ловит слушатель хоста и останавливает процесс). Подставный слушатель теста
    // перехватывает default-действие (остановить реальный процесс теста нельзя) и
    // фиксирует сам raise; своего слушателя у экрана нет — он бы мешал raise.
    let raised = 0;
    const intercept = (): void => { raised += 1; };
    process.on('SIGTSTP', intercept);
    try {
      h.key('z', { ctrl: true });
      await settle();
      assert.equal(raised, 1, 'Ctrl+Z не поднял SIGTSTP');
      assert.equal(process.listenerCount('SIGTSTP'), 1, 'у экрана появился свой слушатель SIGTSTP');
    } finally {
      process.off('SIGTSTP', intercept);
    }
  } finally {
    h.app.stop();
  }
});
