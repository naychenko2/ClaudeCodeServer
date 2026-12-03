// Именованные команды экрана B (CLI-TUI-17): один intent для MenuBar, StatusItem,
// Button и keymap. Каждый вход вызывает только TuiActions (CLI-TUI-15) и именованные
// команды нашего реестра (runCommand) — у экрана нет своего пути к LiveSession/CommandRegistry.
//
// Enabled/disabled — общее: состояние команд живёт в реестре команд цикла (enableCommand),
// его читают и меню, и статус, и кнопки (greping — механизм библиотеки), а не каждое
// место свои проверки. Здесь — имена, меню, клавиши и модель статуса как данные;
// применение — в app.ts.

import { Attr, Commands, createKeymap, item, menuBar, separator, statusItem, StatusItemView, subMenu } from '@jsvision/ui';
import type { DrawContext, Keymap, MenuBar, MenuItem, Style, View } from '@jsvision/ui';

import { STATUS_KEYCAP_ROLE_KEY, visualRole } from './theme.ts';

/** Имена команд экрана. Библиотечные (quit/yes/no/cancel) — через Commands. */
export const JvCommands = {
  newChat: 'jv.new',
  search: 'jv.search',
  /** Ctrl+G — охват поиска: текущий контекст ↔ все проекты; запоминается до следующего Ctrl+K. */
  searchScope: 'jv.search.scope',
  queue: 'jv.queue',
  stop: 'jv.stop',
  navigator: 'jv.navigator',
  tabChat: 'jv.tab.chat',
  tabQueue: 'jv.tab.queue',
  tabContext: 'jv.tab.context',
  theme: 'jv.theme',
  help: 'jv.help',
  commands: 'jv.commands',
  filter: 'jv.filter',
  send: 'jv.send',
  queueRestore: 'jv.queue.restore',
  queueRemove: 'jv.queue.remove',
  /** Диалог настроек чата (CLI-W2-5): текущее состояние и действия — только через runCommand. */
  settings: 'jv.settings',
  /** Цепочка Ctrl+C (keymap) и внешнего Esc (preProcess окна): стоп хода / снятие черновика / выход. */
  escape: 'jv.escape',
  /** Ctrl+D — EOF прежнего TUI: отклонить ожидающие разрешения и выйти. */
  eof: 'jv.eof',
  /** Ctrl+Z — сворачивание прежнего TUI: self-raise SIGTSTP (в живом пути его ловит хост). */
  suspend: 'jv.suspend',
  quit: Commands.quit,
} as const;

/** Все команды экрана — для seed реестра цикла: disabled работает по имени. */
export const JV_COMMAND_NAMES: readonly string[] = Object.values(JvCommands);

/**
 * Таблица «команда → диалог/текст» (CLI-W3-6, правило владельца 04.12): единственное
 * описание UI-поведения каждой слэш-команды реестра и каждого экранного имени этого
 * файла. Её сверяет с реестром и JV_COMMAND_NAMES тест (0 непокрытых имён) — расхождение
 * описания и кода краснеет как тест, а не живёт в комментарии.
 *
 * - 'dialog' — без аргумента команда открывает выбор (тот же общий picker/Dialog, что
 *   навигатор и пикер настроек); выбор отправляет ровно ту же команду с выбранным
 *   значением; Esc — ни команды, ни запроса.
 * - 'text' — печать списка/числа, выбора нет; прямой путь с аргументом сохранён.
 * - 'none' — выбираемого значения нет: диалога нет ни при каком шве.
 * - 'screen' — экранное имя (JV_COMMAND_NAMES): не слэш-команда, его UI — контролы и
 *   клавиши экрана; если оно зовёт слэш-команду, та описана своей строкой.
 */
export type CommandUiKind = 'dialog' | 'text' | 'none' | 'screen';

export type CommandUiEntry = {
  name: string;
  kind: CommandUiKind;
  /** Для 'dialog' — что отправляет выбор; для 'text'/'none' — причина; для 'screen' — что делает имя. */
  why: string;
};

export const COMMAND_UI_TABLE: readonly CommandUiEntry[] = [
  { name: '/projects', kind: 'dialog', why: 'выбор — /use <id> (тот же путь, что /use без аргумента)' },
  { name: '/use', kind: 'dialog', why: 'выбор применяет контекст (тот же путь, что /use <id>)' },
  { name: '/chats', kind: 'dialog', why: 'выбор — /open <id> (тот же путь, что /open без аргумента)' },
  { name: '/open', kind: 'dialog', why: 'выбор открывает чат (тот же путь, что /open <id>)' },
  { name: '/new', kind: 'dialog', why: 'форма «Новый чат»: имя, собеседник, модель, режим; выбор — /new с выбранными параметрами' },
  { name: '/persona', kind: 'dialog', why: 'выбор — /persona <id>' },
  { name: '/model', kind: 'dialog', why: 'выбор — /model <значение>' },
  { name: '/mode', kind: 'dialog', why: 'выбор — /mode <режим>; опасный режим помечен' },
  { name: '/personas', kind: 'text', why: 'список только для просмотра' },
  { name: '/talk', kind: 'text', why: 'решение владельца (04.12); прямой путь с аргументом сохранён' },
  { name: '/history', kind: 'text', why: 'аргумент — число, не выбор из списка' },
  { name: '/queue', kind: 'text', why: 'просмотр; выбора для отправки нет — при живом канале ещё вкладка «Очередь»' },
  { name: '/stop', kind: 'none', why: 'выбираемого значения нет' },
  { name: '/restore', kind: 'none', why: 'выбираемого значения нет' },
  { name: '/help', kind: 'none', why: 'выбираемого значения нет' },
  { name: '/quit', kind: 'none', why: 'выбираемого значения нет' },
  // Экранные имена — не слэш-команды (их учитываем при сверке отдельно): UI каждого —
  // контрол или клавиша экрана, а не диалог реестра.
  { name: JvCommands.newChat, kind: 'screen', why: 'экранное действие «Новый чат» (Ctrl+N): зовёт /new без аргументов — её форму описывает строка /new' },
  { name: JvCommands.search, kind: 'screen', why: 'диалог поиска чатов (Ctrl+K): экранная модалка, не слэш-команда' },
  { name: JvCommands.searchScope, kind: 'screen', why: 'охват поиска (Ctrl+G): меняет охват открытого поиска' },
  { name: JvCommands.queue, kind: 'screen', why: 'вкладка «Очередь» (Ctrl+U): просмотр, не слэш-команда' },
  { name: JvCommands.stop, kind: 'screen', why: 'кнопка/меню «Прервать ход»: зовёт цепочку Ctrl+C экрана' },
  { name: JvCommands.navigator, kind: 'screen', why: 'навигатор (Alt+1): панель или её Dialog' },
  { name: JvCommands.tabChat, kind: 'screen', why: 'вкладка «Разговор» (Alt+2/Alt+Р)' },
  { name: JvCommands.tabQueue, kind: 'screen', why: 'вкладка «Очередь» (Alt+3/Alt+О)' },
  { name: JvCommands.tabContext, kind: 'screen', why: 'вкладка «Контекст» (Alt+К)' },
  { name: JvCommands.theme, kind: 'screen', why: 'смена темы (Ctrl+T)' },
  { name: JvCommands.help, kind: 'screen', why: 'справка по контексту (F1): экранная модалка' },
  { name: JvCommands.commands, kind: 'screen', why: 'диалог «Команды» (меню): список реестра, выбор зовёт runCommand' },
  { name: JvCommands.filter, kind: 'screen', why: 'фильтр навигатора (Ctrl+F)' },
  { name: JvCommands.send, kind: 'screen', why: 'кнопка «Отправить»: тот же submitText композера' },
  { name: JvCommands.queueRestore, kind: 'screen', why: 'вернуть реплику очереди в ввод (Enter в DataGrid)' },
  { name: JvCommands.queueRemove, kind: 'screen', why: 'убрать реплику из вида очереди (Del): клиент очередь не снимает' },
  { name: JvCommands.settings, kind: 'screen', why: 'диалог настроек чата (Ctrl+E): существующая модалка, действия зовут /persona, /model, /mode, /new' },
  { name: JvCommands.escape, kind: 'screen', why: 'цепочка Ctrl+C: стоп хода / снятие черновика / выход' },
  { name: JvCommands.eof, kind: 'screen', why: 'Ctrl+D: отклонить ожидания и выйти' },
  { name: JvCommands.suspend, kind: 'screen', why: 'Ctrl+Z: self-raise SIGTSTP' },
  { name: JvCommands.quit, kind: 'screen', why: 'библиотечный quit (Alt+X): выход экрана' },
];

/**
 * Клавиши экрана. Alt+Р/О/К — здесь, а не через hotkey вкладок TabView: горячая клавиша
 * TabView действует, только когда вкладка владеет фокусом (tab-view.d.ts), а в макете
 * Alt+Р/О/К работают из любой области. Keymap поглощает клавишу до view — двойного
 * срабатывания нет. Alt+П/В/М и F10 — сам MenuBar.
 *
 * Esc — НЕ в keymap: keymap поглощает клавишу до модального шва и не дал бы модалке
 * закрыться (замечание ревью e07e03a1). Его внешний вход — preProcess окна экрана
 * (JvWindow в app.ts): при открытой модалке окно клавишу не видит и слой закрывает
 * собственный Esc Dialog'а. Ctrl+C — здесь, а не к jv.stop: цепочка обязана работать
 * и в покое (первый снимает черновик, второй подряд — выход), а jv.stop в покое
 * намеренно disabled (его greying общий с кнопкой «Стоп» и меню). Библиотека маппит
 * Ctrl+C в copy — наша связка сильнее; copy остаёт Ctrl+Shift+C. Ctrl+D — EOF прежнего
 * TUI: jv.eof (отклонить ожидающие разрешения и выйти), Alt+X — обычный quit; Ctrl+Z —
 * jv.suspend (self-raise SIGTSTP, его ловит слушатель хоста).
 */
export function jvKeymap(): Keymap {
  return createKeymap({
    'ctrl+n': JvCommands.newChat,
    'ctrl+k': JvCommands.search,
    'ctrl+g': JvCommands.searchScope,
    'ctrl+u': JvCommands.queue,
    'ctrl+t': JvCommands.theme,
    'ctrl+f': JvCommands.filter,
    'ctrl+e': JvCommands.settings,
    'alt+1': JvCommands.navigator,
    'alt+2': JvCommands.tabChat,
    'alt+3': JvCommands.tabContext,
    'alt+р': JvCommands.tabChat,
    'alt+о': JvCommands.tabQueue,
    'alt+к': JvCommands.tabContext,
    'alt+x': JvCommands.quit,
    'f1': JvCommands.help,
    'ctrl+c': JvCommands.escape,
    'ctrl+d': JvCommands.eof,
    'ctrl+z': JvCommands.suspend,
  });
}

/** Меню B — ровно три раздела макета ide-jv-b, с F10 и однозначными ~x~-акселераторами. */
export function jvMenuItems(): MenuItem[] {
  return [
    subMenu('~П~роект', [
      item('~Н~овый чат', JvCommands.newChat, 'Ctrl+N'),
      item('На~с~тройки чата', JvCommands.settings, 'Ctrl+E'),
      item('На~й~ти проект или чат', JvCommands.search, 'Ctrl+K'),
      item('~О~чередь сообщений', JvCommands.queue, 'Ctrl+U'),
      separator(),
      item('Прервать ~х~од', JvCommands.stop, 'Esc'),
      item('~В~ыход', JvCommands.quit, 'Alt+X'),
    ]),
    subMenu('~В~ид', [
      item('~П~роекты и чаты', JvCommands.navigator, 'Alt+1'),
      item('~Р~азговор', JvCommands.tabChat, 'Alt+Р'),
      item('~К~онтекст', JvCommands.tabContext, 'Alt+3'),
      separator(),
      item('Сменить ~т~ему', JvCommands.theme, 'Ctrl+T'),
    ]),
    subMenu('По~м~ощь', [
      item('~С~правка по контексту', JvCommands.help, 'F1'),
      item('~К~оманды', JvCommands.commands),
    ]),
  ];
}

export function jvMenuBar(): MenuBar {
  return menuBar(jvMenuItems());
}

/**
 * Подписи режимов прав для диалога настроек (CLI-W2-5): ровно label из MODE_META
 * веба (frontend/src/lib/modes.tsx) — один смысл одними словами в двух клиентах;
 * полные описания режима остаются в /mode и README, строка списка держит имя.
 * «Опасно» — ровно та отметка, что ставит веб (bypass), и она стоит сразу после
 * имени: строка умещается в узкий Dialog целиком с отметкой, а не с описанием.
 */
export const MODE_CHOICES: ReadonlyArray<{ mode: string; label: string; danger?: boolean }> = [
  { mode: 'default', label: 'Спросить' },
  { mode: 'acceptEdits', label: 'Авто-правки' },
  { mode: 'plan', label: 'План' },
  { mode: 'auto', label: 'Авто' },
  { mode: 'dontAsk', label: 'Только разрешённое' },
  { mode: 'bypass', label: 'Без ограничений', danger: true },
];

/**
 * Подпись режима по его id (CLI-W3-5): ровно label из MODE_CHOICES — тот же список, что
 * читает пикер настроек; знак «опасно» в строке рамки не дублируется (там нет места
 * отметке, а режим виден по имени). Значение вне списка остаётся как есть: оно настоящее,
 * просто не описано здесь; unknown-значение поля называет «—» сам владелец строки.
 */
export function modeLabel(mode: string): string {
  return MODE_CHOICES.find((choice) => choice.mode === mode)?.label ?? mode;
}

/**
 * Пункт нижней полосы с чернильной плашкой клавиши (CLI-W3-7, макет «Стало»):
 * `~…~`-часть подписи рисуется плашкой statusKeycap (on-nav-ink на nav-ink), подпись —
 * на тёплой плашке statusBar. Статусный статус-бар был чернильной плашкой целиком —
 * теперь клавиша отделена от подписи плашкой, а не тоном текста. Состояния — ровно
 * библиотечные: pressed/enabled ставит StatusLine (wireEnablement), грининг — тот же;
 * нажатая/выбранная плашка statusSelected гасит плашку клавиши (клавиша становится
 * текстом выбора — как в макете :hover/:focus). Чужая тема (defaultTheme) не имеет
 * statusKeycap — visualRole откатывает к staticText: плашка остаётся, цвет — темы.
 */
class KeycapStatusItem extends StatusItemView {
  override draw(ctx: DrawContext): void {
    const base = ctx.color('statusBar');
    const selected = ctx.color('statusSelected');
    const dimFg = ctx.role('shadow').fg;
    const keycap = visualRole(ctx, STATUS_KEYCAP_ROLE_KEY, 'staticText');
    const enabled = this.command === undefined || this.isEnabled(this.command);
    const style = this.pressed ? (enabled ? selected : { fg: dimFg, bg: selected.bg }) : enabled ? base : { fg: dimFg, bg: base.bg };
    const raw = typeof this.text === 'function' ? this.text() : this.text;
    const segments = tildeParts(raw);
    const width = segments.reduce((sum, seg) => sum + seg.text.length, 0) + 2;
    ctx.fillRect(0, 0, width, 1, ' ', style);
    for (const seg of segments) {
      if (!seg.hot || !enabled) {
        ctx.text(1 + seg.col, 0, seg.text, style);
        continue;
      }
      if (this.pressed) {
        ctx.text(1 + seg.col, 0, seg.text, revealAccent({ fg: selected.fg, bg: selected.bg }, ctx.revealAccelerators));
        continue;
      }
      const keyStyle = revealAccent(keycap, ctx.revealAccelerators);
      ctx.fillRect(1 + seg.col, 0, seg.text.length, 1, ' ', keyStyle);
      ctx.text(1 + seg.col, 0, seg.text, keyStyle);
    }
  }
}

/**
 * Разбор ~…~-сегментов — ровно тот же алгоритм, что у библиотечного tildeSegments
 * (внутренний модуль, entry его не экспортирует): позиции сегментов — по тексту без
 * маркеров, поэтому плашки стоят ровно там, где measure() родителя отвела место.
 */
function tildeParts(label: string): Array<{ text: string; hot: boolean; col: number }> {
  const segments: Array<{ text: string; hot: boolean; col: number }> = [];
  let hot = false;
  let col = 0;
  let current = '';
  let startCol = 0;
  const flush = (): void => {
    if (current.length > 0) {
      segments.push({ text: current, hot, col: startCol });
      current = '';
    }
  };
  for (const ch of label) {
    if (ch === '~') {
      flush();
      hot = !hot;
      continue;
    }
    if (current.length === 0) startCol = col;
    current += ch;
    col += 1;
  }
  flush();
  return segments;
}

/** Подчёркивание/жирный клавиши при revealed-оверлее — ровно тот же приём, что у accentStyle. */
function revealAccent<T extends Style>(base: T, reveal: boolean): T {
  return reveal ? { ...base, attrs: (base.attrs ?? Attr.none) | Attr.bold | Attr.underline } : base;
}

/** Пункт статуса с ключем-плашкой: та же сигнатура, что у statusItem. */
function keycapItem(text: string | (() => string), command?: string, key?: string): View {
  return new KeycapStatusItem(text, command, key);
}

/**
 * Модель контекстной строки статуса — по образцу statusModel() макета (ide-jv-core.js):
 * набор подсказок зависит от области с фокусом и от того, идёт ли ход. Пассивные подсказки
 * без command — текст; команды — те же имена JvCommands, их greying и активация —
 * за реестром цикла. Во время хода «Отправить» нет: Enter ставит в очередь.
 */
export type StatusArea = 'projects' | 'chats' | 'filter' | 'feed' | 'composer' | 'tabs' | 'queue' | 'context' | 'nav' | 'permission' | 'chatStatus';

// Пункт с чернильной плашкой клавиши (CLI-W3-7): любой пункт полосы с клавишей —
// команда это или пассивная подсказка — рисуется одинаково: клавиша на плашке,
// подпись на тёплом фоне. Пункт без клавиши (statusText справа) остаётся statusItem'ом.
function hintItem(text: string, command?: string, key?: string): View {
  return text.includes('~') ? keycapItem(text, command, key) : statusItem(text, command, key);
}

export function statusItemsFor(area: StatusArea, busy: boolean): View[] {
  const common = hintItem('~F1~ Справка', JvCommands.help, 'F1');
  const models: Record<StatusArea, View[]> = {
    projects: [hintItem('~↑↓~ Выбор'), hintItem('~Enter~ Открыть'), hintItem('~Ctrl+F~ Фильтр', JvCommands.filter, 'Ctrl+F'), common],
    chats: [hintItem('~↑↓~ Выбор'), hintItem('~Enter~ Открыть'), hintItem('~Ctrl+K~ Поиск', JvCommands.search, 'Ctrl+K'), common],
    filter: [hintItem('~Enter~ К списку'), hintItem('~Esc~ Очистить'), common],
    // Клавиши ленты (CLI-W3-2): PgUp/PgDn — из любого фокуса; ↑↓/Home/End — когда
    // фокус на ленте (в композере они остаются клавишами редактора). FeedScroller, feed-view.ts.
    feed: [hintItem('~PgUp/Dn~ Листать'), hintItem('~↑↓/Home/End~ Края'), hintItem('~Ctrl+K~ Поиск', JvCommands.search, 'Ctrl+K'), common],
    // «Стоп» во время хода — команда, а не подсказка: её кликают из статуса и она та же,
    // что у меню и кнопки. Её greying — за реестром цикла (enableCommand).
    // «Shift+Enter Строка» здесь нет намеренно: живой терминал в этой сборке Shift+Enter
    // от Enter не отличает (декодер библиотеки даёт enter без shift, расширенный протокол
    // клавиатуры хостом не включается) — обещать перенос, которого нет, значило бы
    // врать про клавишу. Отправка — одна клавиша Enter; см. README, «Полноэкранный режим».
    // Полоса во время хода — по образцу «Синяя классика» (w4-borland.html, сцена chat):
    // «Alt+1 Чаты · Enter В очередь · Esc Стоп · Ctrl+U Очередь · F1 Справка». Alt+1 здесь
    // намеренно: на узком экране это единственный путь к спискам, и при 40 из полосы
    // остаются именно Enter/Esc/Alt+1 (остальное не умещается — Section «40 колонок»).
    composer: busy
      ? [hintItem('~Alt+1~ Чаты', JvCommands.navigator, 'Alt+1'), hintItem('~Enter~ В очередь'), hintItem('~Esc~ Стоп', JvCommands.stop, 'Esc'), hintItem('~Ctrl+U~ Очередь', JvCommands.queue, 'Ctrl+U'), common]
      : [hintItem('~Enter~ Отправить'), hintItem('~Ctrl+K~ Поиск', JvCommands.search, 'Ctrl+K'), common],
    tabs: [hintItem('~Ctrl+PgUp/Dn~ Вкладки'), hintItem('~Alt+Р/О/К~ Вкладки'), common],
    queue: [hintItem('~Enter~ Вернуть в ввод'), hintItem('~Del~ Убрать'), hintItem('~Alt+2~ Разговор', JvCommands.tabChat, 'Alt+2'), common],
    context: [hintItem('~Alt+2~ Разговор', JvCommands.tabChat, 'Alt+2'), hintItem('~Alt+1~ Навигатор', JvCommands.navigator, 'Alt+1'), common],
    nav: [hintItem('~Alt+2~ Разговор', JvCommands.tabChat, 'Alt+2'), common],
    // Подсказки permission — пассивные: пока модальный Dialog открыт, команды ограничены
    // его поддеревом (event/types.d.ts) и statusItem их всё равно бы не вызвал.
    permission: [hintItem('~y~ Разрешить один раз'), hintItem('~n/Enter~ Отклонить')],
    // Строка настроек (CLI-W3-5): Enter/Space — клавиши самой строки (её onEvent),
    // поэтому первая подсказка пассивная; Ctrl+E — общая команда, её statusItem вызывает
    // и кликом по подсказке. Полный текст значений и порядок строки собирает владелец
    // экрана (app.ts) по фактическому замеру: когда обе подсказки не умещаются рядом с
    // текстом, он опускает их — здесь нет состояния чата, и не должно быть.
    chatStatus: [hintItem('~Enter~ Настройки'), hintItem('~Ctrl+E~ Настройки', JvCommands.settings, 'Ctrl+E')],
  };
  return models[area];
}
