// Именованные команды экрана B (CLI-TUI-17): один intent для MenuBar, StatusItem,
// Button и keymap. Каждый вход вызывает только TuiActions (CLI-TUI-15) и именованные
// команды нашего реестра (runCommand) — у экрана нет своего пути к LiveSession/CommandRegistry.
//
// Enabled/disabled — общее: состояние команд живёт в реестре команд цикла (enableCommand),
// его читают и меню, и статус, и кнопки (greping — механизм библиотеки), а не каждое
// место свои проверки. Здесь — имена, меню, клавиши и модель статуса как данные;
// применение — в app.ts.

import { Commands, createKeymap, item, menuBar, separator, statusItem, subMenu } from '@jsvision/ui';
import type { Keymap, MenuBar, MenuItem, View } from '@jsvision/ui';

/** Имена команд экрана. Библиотечные (quit/yes/no/cancel) — через Commands. */
export const JvCommands = {
  newChat: 'jv.new',
  search: 'jv.search',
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
  /** Esc вне модалки: стоп хода или снятие черновика (цепочка — за TuiActions). */
  escape: 'jv.escape',
  quit: Commands.quit,
} as const;

/** Все команды экрана — для seed реестра цикла: disabled работает по имени. */
export const JV_COMMAND_NAMES: readonly string[] = Object.values(JvCommands);

/**
 * Клавиши экрана. Alt+Р/О/К — здесь, а не через hotkey вкладок TabView: горячая клавиша
 * TabView действует, только когда вкладка владеет фокусом (tab-view.d.ts), а в макете
 * Alt+Р/О/К работают из любой области. Keymap поглощает клавишу до view — двойного
 * срабатывания нет. Alt+П/В/М и F10 — сам MenuBar; Esc — не в keymap: его читают
 * Dialog (modal) и цепочка Ctrl+C.
 */
export function jvKeymap(): Keymap {
  return createKeymap({
    'ctrl+n': JvCommands.newChat,
    'ctrl+k': JvCommands.search,
    'ctrl+u': JvCommands.queue,
    'ctrl+t': JvCommands.theme,
    'ctrl+f': JvCommands.filter,
    'alt+1': JvCommands.navigator,
    'alt+2': JvCommands.tabChat,
    'alt+3': JvCommands.tabContext,
    'alt+р': JvCommands.tabChat,
    'alt+о': JvCommands.tabQueue,
    'alt+к': JvCommands.tabContext,
    'alt+x': JvCommands.quit,
    'f1': JvCommands.help,
  });
}

/** Меню B — ровно три раздела макета ide-jv-b, с F10 и однозначными ~x~-акселераторами. */
export function jvMenuItems(): MenuItem[] {
  return [
    subMenu('~П~роект', [
      item('~Н~овый чат', JvCommands.newChat, 'Ctrl+N'),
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
 * Модель контекстной строки статуса — по образцу statusModel() макета (ide-jv-core.js):
 * набор подсказок зависит от области с фокусом и от того, идёт ли ход. Пассивные подсказки
 * без command — текст; команды — те же имена JvCommands, их greying и активация —
 * за реестром цикла. Во время хода «Отправить» нет: Enter ставит в очередь.
 */
export type StatusArea = 'projects' | 'chats' | 'filter' | 'feed' | 'composer' | 'tabs' | 'queue' | 'context' | 'nav' | 'permission';

export function statusItemsFor(area: StatusArea, busy: boolean): View[] {
  const common = statusItem('~F1~ Справка', JvCommands.help, 'F1');
  const models: Record<StatusArea, View[]> = {
    projects: [statusItem('↑↓ Выбор'), statusItem('Enter Открыть'), statusItem('~Ctrl+F~ Фильтр', JvCommands.filter, 'Ctrl+F'), common],
    chats: [statusItem('↑↓ Выбор'), statusItem('Enter Открыть'), statusItem('~Ctrl+K~ Поиск', JvCommands.search, 'Ctrl+K'), common],
    filter: [statusItem('Enter К списку'), statusItem('Esc Очистить'), common],
    feed: [statusItem('PgUp/Dn Листать'), statusItem('End Вниз'), statusItem('~Ctrl+K~ Поиск', JvCommands.search, 'Ctrl+K'), common],
    // «Стоп» во время хода — команда, а не подсказка: её кликают из статуса и она та же,
    // что у меню и кнопки. Её greying — за реестром цикла (enableCommand).
    composer: busy
      ? [statusItem('Enter В очередь'), statusItem('Esc Стоп', JvCommands.stop, 'Esc'), statusItem('~Ctrl+U~ Очередь', JvCommands.queue, 'Ctrl+U'), common]
      : [statusItem('Enter Отправить'), statusItem('Shift+Enter Строка'), statusItem('~Ctrl+K~ Поиск', JvCommands.search, 'Ctrl+K'), common],
    tabs: [statusItem('Ctrl+PgUp/Dn Вкладки'), statusItem('Alt+Р/О/К Вкладки'), common],
    queue: [statusItem('Enter Вернуть в ввод'), statusItem('Del Убрать'), statusItem('~Alt+2~ Разговор', JvCommands.tabChat, 'Alt+2'), common],
    context: [statusItem('~Alt+2~ Разговор', JvCommands.tabChat, 'Alt+2'), statusItem('~Alt+1~ Навигатор', JvCommands.navigator, 'Alt+1'), common],
    nav: [statusItem('~Alt+2~ Разговор', JvCommands.tabChat, 'Alt+2'), common],
    // Подсказки permission — пассивные: пока модальный Dialog открыт, команды ограничены
    // его поддеревом (event/types.d.ts) и statusItem их всё равно бы не вызвал.
    permission: [statusItem('y Разрешить один раз'), statusItem('n/Enter Отклонить')],
  };
  return models[area];
}
