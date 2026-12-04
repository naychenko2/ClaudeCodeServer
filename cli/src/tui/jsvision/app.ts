// JvApp — экран B (CLI-TUI-17/18): одно окно `Window` со схемой AI Home, SplitView
// [навигатор | рабочая область], TabView «Разговор / Очередь / Контекст», лента в Scroller
// (FeedView из CLI-TUI-16), композер Memo (в живом терминале — одна строка: Enter с
// Shift от Enter не отличается), очередь DataGrid, поиск/permission/навигатор на узком
// экране — Dialog. Это основной TUI клиента: runTui (index.ts) поднимает его через
// runLive(); headless-сборка start() — для тестов.
//
// Все действия экрана идут через именованные команды цикла (commands.ts) и TuiActions
// (CLI-TUI-15): «один intent — один dispatch». Снимник — через SnapshotBinding с тем же
// revision-guard; каталог — через CatalogBinding (CLI-TUI-16). Своего рисования рамки
// и hit-test'а кадра здесь нет: хром рисует библиотека.
//
// Retained-состояние: навигатор и рабочая область ни при каком resize не пересоздаются —
// узкий режим прячет панель навигатора и её разделитель (state.visible=false: reflow
// исключает скрытое поддерево, соседи заполняют освободившееся), поэтому черновик Memo,
// прокрутка ленты и фокус списков переживают 120→50→80 и смену темы. Group'а с
// absolute-детьми здесь нет; единственный оверлей — SplitView — получает явный
// position:'fill' (cover).

import {
  Button,
  Commands,
  Dialog,
  DataGrid,
  Group,
  Input,
  ListView,
  Memo,
  Scroller,
  SPINNERS,
  SplitView,
  TabView,
  Text,
  View,
  Window,
  at,
  col,
  cover,
  createApplication,
  fixed,
  grow,
  row,
  signal,
  sortRows,
  spacer,
  statusItem,
  statusLine,
} from '@jsvision/ui';
import type {
  Application,
  CapabilityProfile,
  Column,
  DispatchEvent,
  DrawContext,
  ListViewOptions,
  Size2D,
  Signal,
  StatusLine,
  Tab,
} from '@jsvision/ui';
import type { Theme } from '@jsvision/core';

import type { ProjectTransitionResult } from '../../catalog/live.ts';
import { PERSONAL_SCOPE_KEY, scopeKeyOfProjectId } from '../../catalog/store.ts';
import type { ModelOptionDto, PersonaDto, SessionStatusDto } from '../../api/types.ts';
import type { PendingMessage } from '../../protocol/serverMessages.ts';
import type { SessionSnapshot } from '../../session/snapshot.ts';
import { cellWidth, fitLine, truncateToCells } from '../cells.ts';
import { reportCommandError } from '../../terminal/commands.ts';
import type { CommandContext, CommandRegistry, ListChoice, NewChatSelection } from '../../terminal/commands.ts';
import { sanitizeForTerminal } from '../../terminal/sanitize.ts';
import type { CatalogLoader, CatalogSource, LiveScreen } from '../contracts.ts';
import { splitDraft, TuiActions } from '../actions.ts';
import { SnapshotBinding } from '../snapshot-binding.ts';
import { bindCatalog, type CatalogBinding, type ChatRow, type ScopeRow } from './catalog-adapter.ts';
import { SearchRows, SearchSession, searchFooterText, type SearchScope } from './search.ts';
import { createFeedScroller } from './feed-view.ts';
import {
  aiHomeThemes,
  chatSettingsBarRole,
  CHAT_WORKING_MARK_ROLE_KEY,
  CHAT_WORKING_ROW_ROLE_KEY,
  NAV_CHATS_HEADING_ROLE_KEY,
  NAV_PROJECTS_HEADING_ROLE_KEY,
  NAV_SECTION_DIVIDER_ROLE_KEY,
  statusRole,
  visualRole,
  type StatusRoleName,
} from './theme.ts';
import { JV_COMMAND_NAMES, JvCommands, jvKeymap, jvMenuBar, MODE_CHOICES, modeLabel, statusItemsFor, type StatusArea } from './commands.ts';
import { jvScreenShape, type JvScreenShape } from './layout.ts';

/**
 * Предельная длина имени инструмента в живой строке (CLI-W2-5): имя несёт серверный
 * кадр, но его длина не должна вытеснять командные подсказки строки за кадр.
 */
const ACTIVITY_TOOL_MAX_CELLS = 32;
const ACTIVITY_LABEL_MAX_CELLS = 24;
/**
 * Предельная длина пути в живой строке (CLI-W4-ACTIVITY): при 80 колонках строка
 * «Инструмент: Read / …» с полным путём оставляет подсказкам строки запас; длинный
 * путь усечён по ячейкам. В «Контексте» путь не показан вовсе (там сведения о ходе
 * без повторения пути) — это не второй показ того же значения.
 */
const ACTIVITY_PATH_MAX_CELLS = 48;

/** Шаг анимации индикатора ожидания (CLI-W3-4): только в ожидании, нигде больше. */
const ACK_TICK_MS = 120;

/** Строка очереди для DataGrid: серверный элемент плюс его позиция для колонки «№». */
type QueueRow = { item: PendingMessage; index: number };

/**
 * Композер: Enter экрана, а не редактора. Простой Enter не доходит до Editor.keymap
 * ('enter' → 'newLine') — он вызывает onEnter вызывающего; Enter с флагом shift идёт
 * в super и даёт строку — этот путь существует только там, где shift-флаг приходит
 * (headless-прогон и тесты): живой терминал в этой сборке Shift+Enter от Enter не
 * отличает (декодер библиотеки: CR → enter без shift; расширенный протокол клавиатуры
 * хостом не включается), поэтому в живом клиенте отправка — одна клавиша. Tab Memo
 * пропускает сам (memo.d.ts), поэтому Tab покидает композер и идёт по focusNext.
 */
class ComposerMemo extends Memo {
  // Поля назначает вызывающий ПОСЛЕ конструктора: Memo в своём конструкторе уже зовёт
  // setText→update, поэтому вызовы — только через optional-chaining.
  /** Простой Enter: отправка/постановка в очередь — решает вызывающий. */
  onEnter: (() => void) | undefined = undefined;
  /** Текст черновика изменился: вызывающий обновляет доступность jv.send. */
  onChanged: ((text: string) => void) | undefined = undefined;

  override update(): void {
    super.update();
    this.onChanged?.(this.value.peek());
  }

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    // Enter композера — только когда композер в фокусе: Memo preProcess видит клавиши
    // до цепочки фокуса, и без этого guard'а Enter списка/таблицы пропал бы здесь
    // (тот же focus-guard, что у базового Editor: editor-events.js).
    if (inner.type === 'key' && inner.key === 'enter' && !inner.shift && !inner.ctrl && !inner.alt && this.state.focused) {
      ev.handled = true;
      this.onEnter?.();
      return;
    }
    super.onEvent(ev);
  }
}

/**
 * Dialog разрешения: голые y/n — ответ (y — один раз, n — отклонить). Простой Enter —
 * отказ: он потребляется здесь явно, а не через default-кнопку библиотеки. Тот же
 * смысл, что у REPL (пустой Enter = «отклонить»), и та же гарантия, что ответ уходит
 * независимо от того, где в диалоге фокус и дошла ли клавиша до кнопки.
 * Esc и рамка-close — cancel, который вызывающий тоже трактует как deny.
 */
class PermissionDialog extends Dialog {
  /** y/n/Enter: модальный ответ без ожидания кнопки. Назначается после конструктора. */
  onAnswerKey: ((answer: 'y' | 'n') => void) | undefined = undefined;

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    if (inner.type === 'key' && !inner.ctrl && !inner.alt && !inner.shift && (inner.key === 'y' || inner.key === 'n')) {
      ev.handled = true;
      this.onAnswerKey?.(inner.key);
      return;
    }
    // Enter — отказ, всегда. Голый Enter до кнопки доходит только когда его никто не
    // съел раньше; здесь он не должен доходить ни до чего: ответ — этот шов.
    if (inner.type === 'key' && inner.key === 'enter' && !inner.ctrl && !inner.alt) {
      ev.handled = true;
      this.onAnswerKey?.('n');
      return;
    }
    super.onEvent(ev);
  }
}

/**
 * Фильтр навигатора (панель и Dialog): библиоте́чный Input не потребляет Enter/Esc, и
 * они уходят мимо него: в панели — к окну (Esc — цепочка), в Dialog'е — к самому
 * Dialog'у (Esc — закрыть слой). Статус обещает про фильтр «Enter К списку» и
 * «Esc Очистить» — обе ветки здесь: пока фильтр в фокусе, Enter переносит фокус в
 * первый непустой список, Esc снимает текст (диалог остаётся открытым). Без фокуса
 * на фильтре клавиши ведут себя как прежде.
 */
class NavFilterInput extends Input {
  /** Перенос фокуса в список. Назначает владелец фильтра. */
  onEnterTo: (() => void) | undefined = undefined;
  /** Снятие текста фильтра. Назначает владелец фильтра. */
  onClear: (() => void) | undefined = undefined;

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    if (this.state.focused && inner.type === 'key' && !inner.ctrl && !inner.alt && !inner.shift) {
      if (inner.key === 'enter' && this.onEnterTo !== undefined) {
        ev.handled = true;
        this.onEnterTo();
        return;
      }
      if (inner.key === 'escape' && this.onClear !== undefined) {
        ev.handled = true;
        this.onClear();
        return;
      }
    }
    super.onEvent(ev);
  }
}

/**
 * Dialog поиска: фокус остаётся в поле ввода (набор не рвётся), а навигация по выдаче
 * приходит сюда и уходит в SearchRows. ↑/↓/PgUp/PgDn не потребляет Input (это не motion
 * однострочного редактора), Enter он тоже не потребляет — все пять доходят до Dialog'а.
 * Ctrl+G ловит keymap цикла (глобально, и в открытом поиске тоже) — командой jv.search.scope.
 */
class SearchDialog extends Dialog {
  /** Навигация по выдаче: up/down/pageup/pagedown/enter — решение за владельцем списка. */
  onNav: ((key: 'up' | 'down' | 'pageup' | 'pagedown' | 'enter') => void) | undefined = undefined;
  /** Ctrl+G: во время модалки общий command sink цикла молчит, команду ловит сам диалог. */
  onToggleScope: (() => void) | undefined = undefined;

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    // Команда охвата приезжает из keymap уже как command-событие; commandSink цикла во время
    // модалки пропускается (event-loop: «handlers stay dormant during a modal»), поэтому
    // единственный слушатель здесь — сам диалог.
    if (inner.type === 'command' && inner.command === JvCommands.searchScope) {
      ev.handled = true;
      this.onToggleScope?.();
      return;
    }
    if (inner.type === 'key' && !inner.ctrl && !inner.alt && !inner.shift) {
      if (inner.key === 'up' || inner.key === 'down' || inner.key === 'pageup' || inner.key === 'pagedown' || inner.key === 'enter') {
        ev.handled = true;
        this.onNav?.(inner.key);
        return;
      }
    }
    super.onEvent(ev);
  }
}

/**
 * Окно экрана B: внешний вход Esc (замечание ревью e07e03a1). preProcess ставит его
 * первым в outer-sweep: пока модалки нет, сырой Esc доходит до окна раньше любой
 * view и означает «стоп хода / снятие черновика». Когда модалка открыта, scope
 * dispatch — её поддерево, и окно, как любой внешний view, клавишу не видит:
 * закрытие слоя — собственный Esc Dialog'а. В keymap Esc нет именно поэтому:
 * keymap поглощает клавишу до модального шва и не дал бы модалке закрыться.
 */
class JvWindow extends Window {
  /** Назначает владелец экрана: окно само не знает, что значит Esc. */
  onEscape: (() => void) | undefined = undefined;

  constructor(title: string) {
    super(title);
    this.preProcess = true;
  }

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    if (inner.type === 'key' && inner.key === 'escape' && !inner.ctrl && !inner.alt && !inner.shift) {
      ev.handled = true;
      this.onEscape?.();
      return;
    }
    super.onEvent(ev);
  }
}

/**
 * Ближайший диалог-предок строки: «внутри диалога» — это факт дерева (parent-цепь),
 * а не место создания view. Им рисующий различает пару поверхности: в Dialog'е —
 * её собственная (чёрным по серому), вне — окна (белым по синему).
 */
function insideDialog(view: View): boolean {
  for (let node: View | null = view.parent; node !== null; node = node.parent) {
    if (node instanceof Dialog) return true;
  }
  return false;
}

/**
 * Одна строка живого текста: рисуется из getter'а, перекрашивается на изменение сигналов.
 * Необязательный roleOf (CLI-W2-4) даёт строке статусную роль темы — цвет живой
 * строки состояния; смысл при этом всегда несёт текст строки, не цвет.
 *
 * Статусная роль берётся парой целиком (R-CLI-W4-THEME, major 2): строка ошибки
 * получает свой красный фон — белая ошибка на красном, строка «error» образца, —
 * а не fg на фоне окна; 'working' при этом не меняется (её bg и есть фон окна).
 * Base-поверхность без статусной роли — ближайший диалог: в диалогах «Настройки» и
 * «Новый чат» обычный текст чёрным по серому (R-CLI-W4-THEME, major 3), вне диалога —
 * как было, пара окна.
 */
class LiveText extends View {
  private readonly getter: () => string;
  private readonly roleOf: (() => StatusRoleName | undefined) | undefined;

  constructor(getter: () => string, roleOf?: () => StatusRoleName | undefined) {
    super();
    this.getter = getter;
    this.roleOf = roleOf;
    // Регистрация через onMount(fn) — так же, как библиотечные view (tree-rows.js):
    // библиотека не вызывает onMount как метод-хук, и override-форма не выполнялась
    // никогда — строка не подписывалась на свои сигналы и рисовалась только на полном
    // перерисовывании экрана (дефект, который вскрыл индикатор ожидания CLI-W3-4).
    this.onMount(() => { this.bind(() => this.getter()); });
  }

  override measure(): Size2D {
    return { width: 1, height: 1 };
  }

  override draw(ctx: DrawContext): void {
    const surface = insideDialog(this) ? ctx.role('dialog') : ctx.role('window');
    const status = this.roleOf?.();
    const face = status === undefined ? { fg: surface.fg, bg: surface.bg } : statusRole(ctx, status);
    // Строка очищается перед записью: пустой текст обязан снять прежний кадр, а не оставить
    // его в ячейках (на частичном repaint буфер не пересобирается с нуля). Тот же смысл,
    // что на полном перерисовывании, — и корректное очищение живой строки после конца хода.
    ctx.fill(' ', face);
    ctx.text(0, 0, this.getter(), face);
  }
}

/**
 * Строка статического текста внутри диалога: пара диалога — чёрным по серому
 * (R-CLI-W4-THEME, major 3). Библиотечный Text рисует ролью 'staticText' — основным
 * текстом экрана (белым по синему); в сером диалоге это белый текст на сером.
 * Строка диалога — на его же фоне (строки «dialog»/«settings»/«Новый чат» образца).
 * Пара staticText вне диалога не меняется: этот класс живёт только в диалогах.
 */
class DialogText extends View {
  private readonly getter: () => string;

  constructor(content: string | (() => string)) {
    super();
    this.getter = typeof content === 'function' ? content : () => content;
    this.onMount(() => { this.bind(() => this.getter()); });
  }

  override measure(): Size2D {
    return { width: 1, height: 1 };
  }

  override draw(ctx: DrawContext): void {
    const face = ctx.role('dialog');
    ctx.fill(' ', face);
    ctx.text(0, 0, fitLine(this.getter(), ctx.size.width), face);
  }
}

/**
 * Подложка рабочего окна (CLI-W4, образец «Синяя классика»): узкая крапинка desktop
 * по краям экрана. Родитель рисует фон до детей, поэтому узор виден ровно в отступе,
 * который задала форма (layout.ts windowInset): при 0 окно закрывает подложку всю —
 * крапинки нет (образец на 40). Сам узор и его цвет — роль desktop темы; здесь —
 * только рисование.
 */
class DitherStage extends Group {
  override draw(ctx: DrawContext): void {
    const desktop = ctx.role('desktop');
    const pattern = desktop.pattern ?? ' ';
    ctx.fill(pattern, { fg: desktop.fg, bg: desktop.bg });
  }
}

/** Подпись персоны в списках и в диалоге настроек: «имя · handle» — одна форма на оба места. */
function personaLabel(name: string, handle: string | null): string {
  return `${name} · ${handle ?? '—'}`;
}

/**
 * Подписи полей строки настроек (CLI-W3-5): полные — те же слова, что у вкладки «Контекст»
 * и диалога настроек; короткие — для узкой строки, те же поля в том же порядке. Разделитель
 * один на весь экран: « · », как в шапке окна и в строке статуса.
 */
const SETTINGS_LABELS_FULL = ['Модель', 'Собеседник', 'Режим'];
const SETTINGS_LABELS_SHORT = ['Мод', 'Соб', 'Режим'];
const SETTINGS_SEPARATOR = ' · ';

/**
 * Строка считается умещающейся с её же полями: statusItem рисуется с одной ячейкой
 * запаса с каждой стороны, и «текст в кадре» равно фактической отрисовке только при
 * замере вместе с полями. Без этого «умещается» расходилась бы с кадром на 2 ячейки.
 */
function statusItemFits(text: string, available: number): boolean {
  return cellWidth(text) + 2 <= available;
}

/**
 * Запас под обе подсказки области chatStatus: «Enter Настройки» 15+2 и «Ctrl+E Настройки»
 * 16+2 — ровно те тексты, что ставит statusItemsFor('chatStatus'); items StatusLine'а
 * стыкуются без зазоров, поэтому запас — сумма их натуральных ширин.
 */
const SETTINGS_HINTS_RESERVE = 35;

/**
 * Строка настроек под вкладками (CLI-W3-5): высотой в одну ячейку, живёт внутри окна под
 * TabView — модель, собеседник и режим открытого чата. Её действие — существующий диалог
 * настроек (onActivate владельца = jv.settings), ничего больше: своего диалога и своего
 * источника настроек у строки нет (текст — из currentSettingsView()).
 *
 * Строка focusable: этим держится и клавишный путь (Tab → Enter/Space), и полный текст
 * в нижней строке приложения при фокусе (область chatStatus в renderStatusItems).
 * Отметки фокуса у неё нет намеренно: её роль — одна (chatSettingsBar), а знак фокуса
 * по дизайну — смена плашки; вторая плашка этой строки — beyond-CLI-W3-7.
 */
class ChatSettingsBar extends View {
  /** Текст строки на данной внутренней ширине: формат — забота владельца, здесь — механизм. */
  private readonly lineFor: (width: number) => string;
  /** Клик / Enter / Space: владелец открывает диалог настроек. */
  private readonly onActivate: () => void;

  constructor(lineFor: (width: number) => string, onActivate: () => void) {
    super();
    this.lineFor = lineFor;
    this.onActivate = onActivate;
    this.focusable = true;
    // Подписка через onMount(fn) — тот же урок, что у LiveText (дефект CLI-W3-4):
    // override-форму onMount библиотека не вызывает, и строка не перекрашивалась бы
    // на новые снимники и на загруженный список персон.
    this.onMount(() => { this.bind(() => this.lineFor(this.textWidth())); });
  }

  override measure(): Size2D {
    return { width: 1, height: 1 };
  }

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    // Клик — down: hit-test довёл бы focus и без этого (focusable), но действие строки
    // — на down, как у кнопки: up не второй intent.
    if (inner.type === 'mouse' && inner.kind === 'down') {
      ev.handled = true;
      this.onActivate();
      return;
    }
    // Enter/Space — только на сфокусированной строке: key-события доходят до неё по
    // focus-цепи, но guard от двойной доставки (тот же, что у ComposerMemo) здесь стоит.
    if (inner.type === 'key' && !inner.ctrl && !inner.alt && !inner.shift && this.state.focused && (inner.key === 'enter' || inner.key === 'space' || inner.key === ' ')) {
      ev.handled = true;
      this.onActivate();
      return;
    }
    super.onEvent(ev);
  }

  /**
   * Ширина текста: по одной ячейке запаса с каждой стороны — строка не печатается
   * вплотную к рамке окна (тот же воздух, что у содержимого вкладок).
   */
  private textWidth(): number {
    return Math.max(0, this.bounds.width - 2);
  }

  override draw(ctx: DrawContext): void {
    const role = chatSettingsBarRole(ctx);
    const width = this.textWidth();
    const text = fitLine(this.lineFor(width), width);
    ctx.fill(' ', { fg: role.fg, bg: role.bg });
    ctx.text(1, 0, text, { fg: role.fg, bg: role.bg });
  }
}

/**
 * Статусы строки чата, означающие идущий ход (CLI-W3-7): ровно BUSY_STATES контроллера
 * (session/controller.ts:79) — working/waiting; знак один на оба — ◐ незавершённого хода.
 * «starting», «active» и завершённые идущего хода не означают. text — статусный текст
 * самой строки: смысл строки несёт знак и текст, а не только индиго-фон (тот же
 * инвариант, что у статусов ленты). В нижней полосе его нет: там только клавиши
 * области (statusItemsFor), состояние чата — не её данные.
 */
const CHAT_TURN_STATUSES: Partial<Record<SessionStatusDto, { text: string }>> = {
  working: { text: 'Идёт работа' },
  waiting: { text: 'Ждёт решения' },
};

/**
 * Внутренние поля библиотечного рендера строк, которые читает наш draw (класс ListRows
 * не экспортирован из entry пакета — доступ через структурный тип ровно по его d.ts).
 * Это не обходной путь вокруг списка: сам список — библиотечный, со своими фокусом,
 * прокруткой, активацией, кликами и колесом; заменяется только рисование видимых строк.
 */
type ListRowsInternals = {
  draw(ctx: DrawContext): void;
  displayItems(): ChatRow[];
  focused: Signal<number>;
  selected: Signal<number>;
  topItem: number;
  computeTop(focused: number, rowCount: number, range: number): number;
  state: { focused: boolean };
  bar?: { setRange(min: number, max: number, page: number): void };
};

/**
 * Список чатов (CLI-W3-7, макет ide-jv-b «Стало»): у библиотечного рендера строк нет
 * ролей и знаков по отдельной строке, а переписывать список собой — потерять его
 * проверенное поведение (на этот список опираются существующие тесты клика/Enter/фокуса).
 * Поэтому список остаётся библиотечным, а draw его rows — наш.
 *
 * Приоритет заливки (спецификация шага): фактический фокус `>` → открытый чат `●` →
 * ход `◐` → обычная строка. Знаки составляются в том же порядке; ◐ на чужой заливке
 * наследует её цвет текста, на своём индиго-фоне — свой planText. Название и дата не
 * теряются ни при какой заливке: строка режется только своей шириной (дата — правой
 * границей, имя — усечением).
 */
class ChatListView extends ListView<ChatRow> {
  constructor(opts: ListViewOptions<ChatRow>) {
    super(opts);
    const rows = this.rows as unknown as ListRowsInternals;
    rows.draw = (ctx: DrawContext): void => {
      const rowCount = ctx.size.height;
      const display = rows.displayItems();
      const range = display.length;
      rows.bar?.setRange(0, Math.max(0, range - 1), Math.max(1, rowCount - 1));
      const normal = ctx.color('listNormal');
      if (range === 0) {
        ctx.fill(' ', normal);
        ctx.text(1, 0, '<empty>', normal);
        return;
      }
      const focused = Math.max(0, Math.min(rows.focused(), range - 1));
      rows.topItem = rows.computeTop(focused, rowCount, range);
      const hasFocus = rows.state.focused;
      const selected = rows.selected();
      // Ширина текста — вся колонка строк, как у библиотечного рендера: он считает
      // colWidth = width + 1 и ставит `│` на width — вне клипа, т.е. черты нет
      // (list-rows.js:149-151). Ранняя копия сузила textWidth до width − 1 и рисовала
      // черту явно — та встала видимой вплотную к бару списка; дизайн рамок списков
      // не предусматривает (разделяют шапки и горизонтальная ─), поэтому черты нет и
      // здесь: строка занимает всю колонку текста.
      const textWidth = Math.max(0, ctx.size.width);
      for (let i = 0; i < rowCount; i += 1) {
        const index = i + rows.topItem;
        if (index >= range) {
          ctx.fillRect(0, i, ctx.size.width, 1, ' ', normal);
          continue;
        }
        const rowItem = display[index]!;
        const isFocused = index === focused && hasFocus;
        const isOpen = index === selected;
        const turn = rowItem.status === null ? undefined : CHAT_TURN_STATUSES[rowItem.status];
        const base = isFocused ? ctx.color('listFocused') : isOpen ? ctx.color('listSelected') : turn !== undefined ? visualRole(ctx, CHAT_WORKING_ROW_ROLE_KEY, 'window') : normal;
        ctx.fillRect(0, i, ctx.size.width, 1, ' ', base);
        const markColor = turn !== undefined && !isFocused && !isOpen ? visualRole(ctx, CHAT_WORKING_MARK_ROLE_KEY, 'window').fg : base.fg;
        ctx.text(1, i, `${isFocused ? '>' : ' '}${isOpen ? '●' : ' '}${turn !== undefined ? '◐' : ' '}`, { fg: markColor, bg: base.bg });
        const timeW = cellWidth(rowItem.timeText);
        // Статусный текст строки — когда умещается целиком вместе с полным именем и
        // датой: на узкой панели он опускается, а смысл хода несут ◐ и фон (знак
        // остаётся; текст — не единственный носитель, но и не вытесняющий имя).
        const statusText = turn !== undefined && cellWidth(rowItem.name) + cellWidth(turn.text) + 2 + timeW + 5 <= textWidth ? turn.text : '';
        const statusW = statusText.length > 0 ? cellWidth(statusText) + 2 : 0;
        const name = truncateToCells(rowItem.name, Math.max(0, textWidth - 5 - statusW - timeW));
        const pad = ' '.repeat(Math.max(1, textWidth - 4 - cellWidth(name) - statusW - timeW));
        ctx.text(4, i, `${name}${pad}${statusText}${statusText.length > 0 ? '  ' : ''}${rowItem.timeText}`, { fg: base.fg, bg: base.bg });
      }
    };
  }
}

/**
 * Шапка секции навигатора (CLI-W3-7): полноширинная плашка роли с именем слева и
 * счётчиком у правой границы. Живая — читает сигналы списков (счётчик = их длина,
 * имя проекта — тот же titleScopeName, что у заголовка окна): при «Личном» имени
 * проекта нет (дефект Д2). Длинное имя проекта усечением, а не вытеснением: слова
 * «Чаты ·» и счётчик остаются на любой проверяемой ширине — сокращается имя, не
 * название секции.
 */
class NavHeading extends View {
  private readonly roleKey: typeof NAV_PROJECTS_HEADING_ROLE_KEY | typeof NAV_CHATS_HEADING_ROLE_KEY;
  private readonly content: () => { name: string; count: number };

  constructor(roleKey: typeof NAV_PROJECTS_HEADING_ROLE_KEY | typeof NAV_CHATS_HEADING_ROLE_KEY, content: () => { name: string; count: number }) {
    super();
    this.roleKey = roleKey;
    this.content = content;
  }

  override measure(): Size2D {
    return { width: 1, height: 1 };
  }

  override draw(ctx: DrawContext): void {
    const role = visualRole(ctx, this.roleKey, 'window');
    const width = ctx.size.width;
    ctx.fill(' ', { fg: role.fg, bg: role.bg });
    const { name, count } = this.content();
    const countText = String(count);
    const countW = cellWidth(countText);
    // Счётчик — правая граница плашки, он не вытесняется никогда: вытесняется имя.
    ctx.text(width - countW, 0, countText, { fg: role.fg, bg: role.bg });
    const nameText = truncateToCells(name, Math.max(0, width - countW - 1));
    ctx.text(0, 0, nameText, { fg: role.fg, bg: role.bg });
  }
}

/**
 * Графическая граница секций (CLI-W3-7): строка `─` цвета --c-border, без текста —
 * разделитель списков, у которых нет рамок.
 */
class NavSectionDivider extends View {
  override measure(): Size2D {
    return { width: 1, height: 1 };
  }

  override draw(ctx: DrawContext): void {
    const role = visualRole(ctx, NAV_SECTION_DIVIDER_ROLE_KEY, 'staticText');
    ctx.fill('─', { fg: role.fg, bg: role.bg });
  }
}

/**
 * Вкладки с маркером текущей (CLI-W3-7): `▸ ` перед title активной вкладки. Имена с
 * ~x~-акселераторами не меняются; content — ровно те же объекты (страницы retained).
 */
function withActiveTabMark(base: readonly Tab[], active: number): Tab[] {
  return base.map((tab, index) => (index === active ? { ...tab, title: `▸ ${tab.title}` } : tab));
}

/**
 * Таймер анимации индикатора (CLI-W3-4): в проде — обычный setInterval; headless-тест
 * подставляет управляемый (тест сам двигает тики — «фейковые часы» без реальных пауз).
 */
export type JvTimer = {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export type JvAppOptions = {
  live: LiveScreen;
  registry: CommandRegistry;
  /** Тот же CommandContext, что читает REPL. */
  commandContext: CommandContext;
  loader: CatalogLoader;
  catalog: CatalogSource;
  viewport: Size2D;
  caps: CapabilityProfile;
  /** Часы для относительных времён списка (тест подставляет фиксированные). */
  clock?: () => Date;
  /** Пауза удалённого поиска; тест подставляет короткую (по умолчанию SEARCH_DEBOUNCE_MS). */
  searchDebounceMs?: number;
  /** Начальная тема; смена — командой jv.theme без пересоздания дерева. */
  theme?: 'light' | 'dark';
  /** Стартовое замечание ленты: первая строка при отказе наблюдателя каталога. */
  startupNotice?: string | null;
  /** Таймер анимации ожидания; тест подставляет управляемый (см. JvTimer). */
  timer?: JvTimer;
};

export class JvApp {
  private readonly options: JvAppOptions;
  private readonly actions: TuiActions;
  private readonly snapshotBinding: SnapshotBinding;
  private readonly catalogBinding: CatalogBinding;

  private app: Application | null = null;
  private stopped = false;

  // Состояние экрана — сигналы: их читают контролы, их пишет этот класс.
  private readonly draft: Signal<string>;
  private readonly snapshotSignal: Signal<SessionSnapshot>;
  private readonly busySignal: Signal<boolean>;
  private readonly queueRows: Signal<QueueRow[]>;
  private readonly statusText: Signal<string>;
  private readonly activeTab: Signal<number>;
  private readonly splitSizes: Signal<number[]>;
  private readonly navFilter: Signal<string>;
  private readonly projectsFocus: Signal<number>;
  private readonly projectsSelected: Signal<number>;
  private readonly chatsFocus: Signal<number>;
  private readonly chatsSelected: Signal<number>;
  private readonly queueFocus: Signal<number>;
  private readonly queueSelected: Signal<number>;
  private readonly queueSort: Signal<null>;
  /** Кадр вращения живой строки: двигается каждым принятым снимником, своего часа у экрана нет. */
  private readonly activityFrame: Signal<number>;
  /**
   * Индикатор ожидания до первого токена (CLI-W3-4): флаг отправки живёт от Enter до
   * первого кадра шага/потока, конца, отказа или Stop; он принадлежит чату, открытому при
   * отправке — поздний снимник другого чата его не снимает и не двигает. Состояние —
   * сигнал: живая строка subscribed на него и снимается вместе с флагом.
   */
  private readonly awaitingAck: Signal<boolean>;
  private ackSessionId: string | null = null;
  /** Кадр глифа индикатора: двигает его таймер, только пока идёт ожидание. */
  private readonly ackFrame: Signal<number>;
  /** Таймер анимации: один на экран, не на отправку; живёт только в ожидании. */
  private ackTimer: unknown = null;
  private readonly timer: JvTimer;

  private themeMode: 'light' | 'dark';
  private shape: JvScreenShape;
  private currentSize: Size2D;

  // Дерево экрана. Навигатор и рабочая область живут один раз: узкий режим их прячет,
  // не пересоздаёт (retained-требование сценария B). Подложка (DitherStage) — content
  // приложения: окно живёт в её отступе (windowInset), и в этом отступе виден узор
  // крапинки; при отступе 0 (узкий режим) окно закрывает подложку всю — крапинки нет.
  private readonly stage: DitherStage;
  private readonly window: JvWindow;
  private readonly menuBar = jvMenuBar();
  private readonly statusLine: StatusLine;
  private readonly splitView: SplitView;
  private readonly navHost: Group;
  private readonly tabs: Signal<Tab[]>;
  private readonly tabView: TabView;
  private readonly memo: ComposerMemo;
  private readonly queueGrid: DataGrid<QueueRow>;
  private readonly queueColumns: Column<QueueRow>[];
  private readonly feedScroller: Scroller;

  /** Композер и «Стоп» — кнопки той же модели команд, что меню и статус (disabled — общий). */
  private readonly sendButton: Button;
  private readonly stopButton: Button;

  /** Область с фокусом → модель статуса. Заполняется при построении; обход по parent. */
  private readonly areaOf = new Map<View, StatusArea>();
  private statusArea: StatusArea = 'composer';
  /** Последний рендер статуса был с этим busy — при его смене items перегружаются. */
  private statusBusy = false;

  private permissionOpen = false;
  private modalOpen = false;
  /** Открытый поиск: Ctrl+G бьёт в него, а не только в охват следующего Ctrl+K. */
  private activeSearch: SearchSession | null = null;
  /** Последнее нажатие Ctrl+G переживает закрытие диалога и задаёт охват следующего. */
  private searchScope: SearchScope = 'current';
  /**
   * Имена персон открытого чата (CLI-W3-5): id → запись списка. Один GET /api/personas
   * на открытие чата; кэш живёт от открытия до смены чата (смена — новый кэш и новый
   * запрос), при отказе списка кэш остаётся пустым: строка показывает укороченный id,
   * автоповтора нет. Signal, а не Map: строка настроек подписана на него и перекрашивается,
   * когда список пришёл, — без «полного перерисовывания экрана вслепую».
   */
  private readonly personaLabels: Signal<Map<string, { name: string; handle: string | null }>>;
  /** Рев-сигнал кэша: его двигает каждая замена карты (загрузка, пикер, смена чата). */
  private readonly personaRev: Signal<number>;
  /** Чат, для которого список уже запрошен (или попытан): на его кадры нового GET нет. */
  private personasSessionId: string | null = null;
  /** Строка фильтра навигатора: по ней «Esc Очистить» опознаёт фокус на фильтре. */
  private navFilterInput: Input | null = null;
  /** Программная правка черновика (clear/restore): её не считать вводом человека. */
  private applyingExternalDraft = false;
  private readonly offHandlers: Array<() => void> = [];
  private readonly offSubscriptions: Array<() => void> = [];

  constructor(options: JvAppOptions) {
    this.options = options;
    this.themeMode = options.theme ?? 'light';
    this.currentSize = { ...options.viewport };
    this.shape = jvScreenShape(this.currentSize);

    this.draft = signal('');
    this.snapshotSignal = signal(options.live.snapshot());
    this.busySignal = signal(options.live.isBusy());
    this.queueRows = signal([]);
    this.statusText = signal('');
    this.activeTab = signal(0);
    // Размеры паней — из shape.splitWeights (layout.ts): тот же источник правды, что
    // сторожит тест весов; экран не считает свою копию формулы.
    this.splitSizes = signal([...this.shape.splitWeights]);
    this.navFilter = signal('');
    this.projectsFocus = signal(0);
    this.projectsSelected = signal(-1);
    this.chatsFocus = signal(0);
    this.chatsSelected = signal(-1);
    this.queueFocus = signal(0);
    this.queueSelected = signal(-1);
    this.queueSort = signal(null);
    this.activityFrame = signal(0);
    this.awaitingAck = signal(false);
    this.ackFrame = signal(0);
    this.personaLabels = signal(new Map());
    this.personaRev = signal(0);
    this.timer = options.timer ?? {
      setInterval: (callback: () => void, ms: number): unknown => setInterval(callback, ms),
      clearInterval: (handle: unknown): void => { clearInterval(handle as ReturnType<typeof setInterval>); },
    };

    this.catalogBinding = bindCatalog({
      catalog: options.catalog,
      now: options.clock ?? (() => new Date()),
    });

    this.actions = new TuiActions({
      live: options.live,
      registry: options.registry,
      commandContext: options.commandContext,
      loader: options.loader,
      hooks: {
        clearDraft: (): void => { this.setDraftExternal(''); },
        // В этом экране кадр — следствие сигналов: отдельного планировщика кадра нет.
        // Обновление состояния (заголовок, очередь, строка статуса) — здесь.
        scheduleFrame: (): void => { this.refreshState(); },
        requestStop: (): void => { this.requestExit(); },
      },
    });
    this.snapshotBinding = new SnapshotBinding({
      live: options.live,
      onSnapshot: (snapshot: SessionSnapshot): void => { this.onSnapshot(snapshot); },
    });

    // Окно B — одно, без оконных affordance: кнопки сворачивания и zoom в нём нет по
    // постановке. Оно же держит внешний вход Esc (JvWindow). Окно — child подложки
    // (DitherStage), та — content приложения: отступ подложки (applyShape по windowInset)
    // оставляет крапинке полосу по краям экрана; окно — cover подложки, как было content.
    this.stage = new DitherStage();
    this.window = new JvWindow('AI Home');
    this.window.movable = false;
    this.window.resizable = false;
    this.window.zoomable = false;
    this.window.closable = false;
    this.window.onEscape = (): void => { this.handleEscape(); };

    this.navHost = this.buildNavigator();
    const parts = this.buildWorkspace();
    this.tabs = parts.tabs;
    this.tabView = parts.tabView;
    this.memo = parts.memo;
    this.queueGrid = parts.queueGrid;
    this.queueColumns = parts.queueColumns;
    this.feedScroller = parts.feedScroller;
    this.sendButton = parts.sendButton;
    this.stopButton = parts.stopButton;
    this.splitView = new SplitView({
      direction: 'row',
      children: [this.navHost, parts.workspace],
      sizes: this.splitSizes,
      minSize: [12, 20],
    });
    // Единственный child окна — явный 'fill' на весь content-box (Group с absolute-детьми
    // получил бы position:'fill'; здесь оверлей — сам splitView).
    this.window.add(cover(this.splitView));
    // Окно — единственный child подложки, тоже 'fill': её content-box минус отступ
    // (padding), который ставит applyShape по windowInset формы.
    this.stage.add(cover(this.window));

    this.statusLine = statusLine([
      ...statusItemsFor('composer', false),
      spacer(),
      statusItem(() => this.statusText()),
    ]);

    // Швы выбора команд (CLI-W3-6): владелец диалогов подключает свои швы к тому же
    // CommandContext, что читает реестр (тот же порядок, что startRepl в REPL: владелец
    // строки подключает свой шов, команда им пользуется). /projects, /use, /chats, /open,
    // /persona, /model, /mode без аргумента открывают выбор в этом экране; /new без
    // аргументов — форму «Новый чат». Таблица «команда → диалог/текст» — COMMAND_UI_TABLE
    // (jv/commands.ts): текстовые команды своих шов не зовут никогда.
    const commandContext = options.commandContext;
    // Таблица «команда → диалог/текст» — контракт этого экрана: её отметку ставит только
    // TUI (17cc4b83: в REPL --no-tui табличные команды остаются текстовыми, здесь — диалоги).
    commandContext.dialogTable = true;
    commandContext.openList = <T,>(request: ListChoice<T>): void => { void this.openCommandListDialog(request); };
    commandContext.openNewChat = (create: (selection: NewChatSelection) => void): void => { void this.openNewChatDialog(create); };
    // Выбор проекта (диалог /projects, /use, /open) — запрос области ДО применения
    // экранного контекста: команда передаёт явную цель очереди каталога и применяет
    // контекст только из её подтверждённого исхода. Отказанная подписка активной не
    // показывается; совпавший факт очередь пропускает без транспорта.
    commandContext.onProjectChosen = (projectId: string | null): Promise<ProjectTransitionResult> =>
      this.actions.loadScope(projectId);
    // Чат применён командой — только тогда экран выделяет его строку (не по прежнему
    // ctx.current.chat: команда могла ничего не применить).
    commandContext.onChatOpened = (chatId: string): void => { this.onChatOpened(chatId); };

    // Навигатор следует за подтверждённой областью — та же единственная публикация, что
    // у контекста (applyArea по исходу очереди), а не оптимистичный выбор строки и не
    // REST-снимок: поздний снимок прежнего выбора сюда не доходит вовсе.
    this.offSubscriptions.push(commandContext.ctx.onAreaPublished(() => { this.showConfirmedArea(); }));
    // Первый кадр — с уже подтверждённой областью: стартовые флаги (`--project`, `--chat`)
    // применяются до сборки экрана, и навигатор не должен стартовать с чужого «Личного».
    this.catalogBinding.selectScope(scopeKeyOfProjectId(commandContext.ctx.current.projectId));

    // Начальная видимость панелей — по начальной форме экрана.
    this.applyShape();
  }

  /**
   * Headless-сборка: тот же экран без TTY (тестовый harness). Порядок:
   * подписки → состояние → фокус → замечание.
   */
  start(): void {
    if (this.stopped) return;
    this.assemble(false);
  }

  /**
   * Живой запуск (CLI-TUI-18): та же сборка, но терминал берёт библиотека. `run()`
   * включает raw-mode и alternate screen ровно один раз и возвращает терминал на
   * любом выходе; SIGINT/SIGTERM/SIGHUP, SIGTSTP/SIGCONT (сворачивание и полный
   * возврат кадра) и resize делает хост библиотеки (core/host/signals.js) — своего
   * enter/exit-счёта и своих слушателей здесь нет. Resolve — по команде 'quit'
   * (Alt+X, Ctrl+D, «/quit» в композере); по сигналу процесс уже завершён хостом.
   */
  async runLive(): Promise<number> {
    if (this.stopped) return 0;
    this.assemble(true);
    const app = this.app;
    if (app === null) return 1;
    const runPromise = app.run();
    // run() назначает свой onFrame синхронно, до первого await (runApplication), —
    // поэтому обёртку ставим сразу после вызова: кадр несёт хост, а строка статуса
    // обязана следить за фокусом, как следила в headless-сборке.
    const loop = this.loop;
    const hostFrame = loop.onFrame;
    loop.onFrame = (buffer) => {
      this.syncStatusArea();
      hostFrame?.(buffer);
    };
    return await runPromise;
  }

  /** Общая сборка обоих путей: приложение → швы цикла → подписки → состояние → фокус → замечание. */
  private assemble(requireTty: boolean): void {
    if (this.app !== null) return;
    const app = createApplication({
      caps: this.options.caps,
      viewport: this.currentSize,
      theme: aiHomeThemes[this.themeMode],
      keymap: jvKeymap(),
      menuBar: this.menuBar,
      statusLine: this.statusLine,
      content: this.stage,
      // headless — без TTY (тест); live — требовать интерактивный терминал
      // (EssentialsNotMetError ловит вызывающий и предлагает --no-tui).
      requireTty,
      // Alt+1…3 — команды экрана, а не F1…F3: числовой fallback выключен.
      functionKeyFallback: 'none',
      commands: JV_COMMAND_NAMES,
    });
    this.app = app;
    // createApplication очищает layout content'а (в т.ч. padding — application.js:162);
    // рамка окна требует inset 1, поэтому padding — только после сборки. Отступ
    // подложки — тоже после: он ставит не окно, а свою форму (applyShape).
    this.window.setLayout({ padding: 1 });
    this.applyShape();

    const loop = app.loop;
    // Единственный способ отследить смену фокуса без своего dispatch-обёртывания:
    // sink кадра. syncStatusArea меняет содержимое статуса только при смене области.
    loop.onFrame = () => { this.syncStatusArea(); };
    loop.onResize = (size: Size2D) => {
      this.currentSize = { ...size };
      this.shape = jvScreenShape(size);
      this.applyShape();
    };

    this.registerHandlers();
    this.catalogBinding.subscribe();
    this.offSubscriptions.push(this.snapshotBinding.subscribe());
    this.refreshState();
    loop.focusView(this.memo);
    if (this.options.startupNotice) {
      this.options.live.presentExternal?.({ kind: 'print', text: this.options.startupNotice, style: 'error' });
    }
  }

  /**
   * Выход экрана — всегда через команду 'quit', не прямым stop(). Живой путь: run()
   * резолвится только quit-синком библиотеки (app/run.js: quitState.resolve); stop()
   * гасит цикл (dispose), но run() не резолвит — Promise.race в runTui не сходился,
   * процесс висел с мёртвым вводом (дефект Д1 живой приёмки). Наш quit-хендлер делает
   * stop(); headless-пути резолвера нет — там stop() вызывает тот же хендлер.
   * Без запущенного цикла (ещё не собран) — stop() напрямую.
   */
  private requestExit(): void {
    const loop = this.loopSafe();
    if (loop === undefined) { this.stop(); return; }
    loop.emitCommand(Commands.quit);
  }

  /** Остановить экран: снять подписки и отсоединить дерево. Идемпотентен. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // Таймер ожидания — служебный: его не остаётся после остановки экрана (CLI-W3-4).
    this.endAwaitingAck();
    for (const off of this.offHandlers.splice(0)) off();
    for (const off of this.offSubscriptions.splice(0)) off();
    this.catalogBinding.dispose();
    this.app?.loop.dispose();
  }

  /** Для теста: тот же EventLoop, что поднимает экран (dispatch/key/clip читаются напрямую). */
  get loop() {
    const app = this.app;
    if (app === null) throw new Error('JvApp ещё не запущен');
    return app.loop;
  }

  /** Индекс активной вкладки (0 «Разговор», 1 «Очередь», 2 «Контекст»). */
  get tab(): number {
    return this.activeTab.peek();
  }

  /** Активная тема. */
  get theme(): 'light' | 'dark' {
    return this.themeMode;
  }

  /** Начать сообщение: фокус в композере (тот же шаг, что кнопка «Начать сообщение» пустого состояния). */
  focusComposer(): void {
    this.tabView.select(0);
    this.loop.focusView(this.memo);
  }

  /** Текст черновика — состояние экрана; тест читает его как пользователь видит в композере. */
  get draftText(): string {
    return this.draft.peek();
  }

  // ————— построение дерева —————

  /** Навигатор: панель SplitView — свой direction сохраняется самим SplitView (grow
   * merger'ит size поверх layout панели), поэтому дети живут в самой панели. */
  private buildNavigator(): Group {
    const host = new Group();
    host.setLayout({ direction: 'col' });
    const filter = new NavFilterInput({ value: this.navFilter, placeholder: 'Проект или чат…' });
    this.navFilterInput = filter;
    const projects = new ListView<ScopeRow>({
      items: this.catalogBinding.scopes,
      getText: (row) => `${row.name} · ${row.chatCount}`,
      focused: this.projectsFocus,
      selected: this.projectsSelected,
      onSelect: (_index, row) => { void this.selectScope(row); },
    });
    // Список чатов — свой рендер строк (CLI-W3-7): та же композиция и те же сигналы
    // фокуса/выбора, что у панели и Dialog'а; знаки и заливки — его draw().
    const chats = new ChatListView({
      items: this.catalogBinding.chats,
      getText: (row) => `${row.name}  ${row.timeText}`,
      focused: this.chatsFocus,
      selected: this.chatsSelected,
      onSelect: (_index, row) => { void this.openChat(row.id); },
    });
    this.areaOf.set(filter, 'filter');
    this.areaOf.set(projects, 'projects');
    this.areaOf.set(chats, 'chats');
    // «Enter К списку» из модели статуса: ↓ в однострочном Input водит каретку, а не
    // список — без этой ветки Enter из фильтра не доходил до чатов (дефект Д2).
    filter.onEnterTo = (): void => { this.focusFirstNavList(projects, chats); };
    // Смена фильтра — тот же путь, что сужал список в прежнем экране: setFilter перечитывает
    // сигналы текущего scope; поздний сигнал стора selected не меняет.
    filter.onMount(() => {
      filter.bind(() => { this.catalogBinding.setFilter(this.navFilter()); });
    });
    // Секции навигатора (CLI-W3-7): две полноширинные шапки со счётчиками и видимая
    // граница между ними — у списков нет своих рамок, шапка и ─ и есть граница.
    // Счётчик — длина текущего (отфильтрованного) сигнала; имя чатов — тот же
    // titleScopeName, что у заголовка окна: при «Личном» имени проекта нет (дефект Д2).
    // Живая привязка шапки — тот же путь подписки, что у LiveText (onMount-метод + bind):
    // без неё шапка осталась бы с числом первого кадра.
    host.add(fixed(filter, 1));
    const projectsHeading = new NavHeading(NAV_PROJECTS_HEADING_ROLE_KEY, () => ({ name: 'Проекты', count: this.catalogBinding.scopes().length }));
    projectsHeading.onMount(() => { projectsHeading.bind(() => this.catalogBinding.scopes().length); });
    const chatsHeading = new NavHeading(NAV_CHATS_HEADING_ROLE_KEY, () => ({ name: `Чаты · ${this.titleScopeName()}`, count: this.catalogBinding.chats().length }));
    chatsHeading.onMount(() => { chatsHeading.bind(() => `${this.titleScopeName()}#${this.catalogBinding.chats().length}`); });
    host.add(fixed(projectsHeading, 1));
    host.add(grow(projects));
    host.add(fixed(new NavSectionDivider(), 1));
    host.add(fixed(chatsHeading, 1));
    host.add(grow(chats));
    return host;
  }

  /** Части рабочей области: все view живут один раз, страницы вкладок — retained. */
  private buildWorkspace(): {
    workspace: Group;
    tabs: Signal<Tab[]>;
    tabView: TabView;
    memo: ComposerMemo;
    queueGrid: DataGrid<QueueRow>;
    queueColumns: Column<QueueRow>[];
    feedScroller: Scroller;
    sendButton: Button;
    stopButton: Button;
  } {
    const workspace = new Group();
    workspace.setLayout({ direction: 'col' });

    // «Разговор»: лента (Scroller с extent-thunk из CLI-TUI-16) + живая строка шага +
    // композер + кнопки.
    const feedScroller = createFeedScroller(this.snapshotSignal);
    this.areaOf.set(feedScroller, 'feed');
    // Живая строка текущего шага (CLI-W2-5): одна retained-строка над композером, текст —
    // из snapshot.activity. tool_*-кадры не печатаются в ленту (транзиентный status без
    // event-отметки остаётся за ней, feed-view.ts), и это — единственное место экрана,
    // где ход виден как ход. Пустой активности нет — строка пустая: она не выдумывает
    // состояние за пределами хода.
    const activityLine = new LiveText(() => this.activityText(true), () => this.activityRole());
    const memo = new ComposerMemo({ value: this.draft });
    memo.onEnter = () => { void this.submitDraft(); };
    memo.onChanged = (text: string): void => {
      // Ввод черновика рвёт цепочку Ctrl+C — но только человеческий: программная
      // очистка по hook'у самой цепочки не должна её рвать, иначе «второй подряд»
      // никогда не наступил бы (первый сам же её и обнулил).
      if (!this.applyingExternalDraft) this.actions.resetInterruptChain();
      this.loopSafe()?.enableCommand(JvCommands.send, text.trim().length > 0);
    };
    this.areaOf.set(memo, 'composer');
    const sendButton = new Button('Отправить', { command: JvCommands.send, disabled: () => this.draft().trim().length === 0 });
    const stopButton = new Button('Стоп', { command: JvCommands.stop, disabled: () => !this.busySignal() });
    // Страница вкладки: TabView сбрасывает layout content-группы страницы (tab-view.js),
    // поэтому direction живёт во внутреннем контейнере, а страница — обёртка.
    // Ряд композера — фиксированные 4 строки: лента (grow) над ним. Кнопки — 2+2
    // строки в колонке шириной 12: раньше здесь был fixed(...,10) — высота кнопок
    // 10 в ряде 4 переполняла ряд, и apportion не рисовал ни кнопки, ни Memo
    // (живой PTY это и вскрыл: headless-тесты читали черновик как состояние, не кадр).
    const chatPage = new Group();
    chatPage.add(col(
      { grow: 1 },
      grow(feedScroller),
      fixed(activityLine, 1),
      row({ fixed: 4 }, grow(memo), col({ fixed: 12 }, fixed(sendButton, 2), fixed(stopButton, 2))),
    ));

    // «Очередь»: DataGrid по серверному снимку pending + действия фокусной строки.
    const queueColumns: Column<QueueRow>[] = [
      { title: '№', accessor: (row) => String(row.index + 1), width: 3, align: 'right' },
      { title: 'Сообщение', accessor: (row) => row.item.text, width: 'auto', maxWidth: 40 },
      { title: 'Добавлено', accessor: (row) => row.item.enqueuedAt.slice(11, 16), width: 8 },
    ];
    // Действия очереди — только через именованные команды (jv.queue.restore/remove):
    // активация строки эмитит команду, её делает onCommand-хендлер; onSelect здесь нет,
    // иначе один Enter дал бы и колбэк, и команду — два dispatch'а на один intent.
    const queueGrid = new DataGrid<QueueRow>({
      rows: this.queueRows,
      columns: queueColumns,
      focused: this.queueFocus,
      selected: this.queueSelected,
      sort: this.queueSort,
      command: JvCommands.queueRestore,
    });
    this.areaOf.set(queueGrid, 'queue');
    const restoreButton = new Button('↩ Вернуть в ввод', { command: JvCommands.queueRestore });
    const removeButton = new Button('× Убрать', { command: JvCommands.queueRemove });
    const queuePage = new Group();
    queuePage.add(col(
      { grow: 1 },
      fixed(new LiveText(() => this.queueSummary()), 1),
      grow(queueGrid),
      row(restoreButton, removeButton),
    ));

    // «Контекст»: живое описание выбранного хода, не вторая лента. Настройки чата
    // (собеседник/модель/режим) — здесь же (CLI-W2-5): их читает тот же снимник и DTO,
    // что видит реестр; отдельного источника «текущих настроек» у экрана нет.
    const contextPage = new Group();
    contextPage.add(col(
      { grow: 1 },
      new Text('Проект'), new LiveText(() => this.contextValue('project')),
      new Text('Чат'), new LiveText(() => this.contextValue('chat')),
      new Text('Собеседник'), new LiveText(() => this.contextValue('persona')),
      new Text('Модель'), new LiveText(() => this.contextValue('model')),
      new Text('Режим'), new LiveText(() => this.contextValue('mode')),
      // Живая строка состояния красится ролью 'working' (CLI-W2-4): во время хода
      // — цвет активности, в покое — обычный текст; смысл всегда в тексте строки.
      new Text('Состояние'), new LiveText(() => this.contextValue('state'), () => (this.busySignal.peek() ? 'working' : undefined)),
      new Text('Очередь'), new LiveText(() => this.contextValue('queue')),
    ));
    this.areaOf.set(contextPage, 'context');

    // Вкладки (CLI-W3-7): текущая помечена `▸` — знак выбранной вкладки (тот же смысл,
    // что ● открытого чата), её плашка — tabActive; неактивные — tabInactive. Signal
    // перечитывается при смене активной (bind на activeTab): content — те же Group'ы,
    // TabView ключует страницы по идентичности content, поэтому смена title не пересобирает
    // страницу и не теряет её состояние (черновик/прокрутка retained).
    const baseTabs: Tab[] = [
      { title: '~Р~азговор', content: chatPage },
      { title: '~О~чередь', content: queuePage },
      { title: '~К~онтекст', content: contextPage },
    ];
    const tabs = signal<Tab[]>(withActiveTabMark(baseTabs, this.activeTab.peek()));
    const tabView = new TabView({
      tabs,
      active: this.activeTab,
      onChange: (index: number) => { this.onTabChange(index); },
    });
    tabView.onMount(() => { tabView.bind(() => tabs.set(withActiveTabMark(baseTabs, this.activeTab()))); });
    this.areaOf.set(tabView.strip, 'tabs');
    // Колонка рабочей области: вкладки (grow) + строка настроек высотой в ячейку (CLI-W3-5).
    // Строка внутри окна и под TabView — она видна на любой вкладке и при любом resize;
    // её действие — существующий openSettingsDialog, источника настроек у неё своего нет.
    const settingsBar = new ChatSettingsBar(
      (width: number): string => {
        // Сигналы читаются вызовом (не peek): строка подписана на них сама и перекрашивается
        // на новый кадр и на загруженный список — тот же узор, что у activityText.
        this.snapshotSignal();
        this.personaRev();
        return this.chatSettingsLine(width);
      },
      (): void => { void this.openSettingsDialog(); },
    );
    this.areaOf.set(settingsBar, 'chatStatus');
    workspace.add(col({ grow: 1 }, grow(tabView), fixed(settingsBar, 1)));
    return { workspace, tabs, tabView, memo, queueGrid, queueColumns, feedScroller, sendButton, stopButton };
  }

  // ————— команды —————

  private registerHandlers(): void {
    const loop = this.loop;
    const handle = (name: string, fn: () => void): void => {
      this.offHandlers.push(loop.onCommand(name, () => { fn(); }));
    };
    handle(JvCommands.newChat, () => { void this.actions.runCommand('/new', []); });
    handle(JvCommands.search, () => { void this.openSearchDialog(); });
    // Ctrl+G: внутри открытого поиска — перезапрос его выдачи, вне — охват следующего Ctrl+K.
    handle(JvCommands.searchScope, () => {
      if (this.activeSearch !== null) {
        this.activeSearch.toggleScope();
        this.searchScope = this.activeSearch.scope;
        return;
      }
      this.searchScope = this.searchScope === 'current' ? 'global' : 'current';
    });
    handle(JvCommands.queue, () => { this.tabView.select(1); });
    // Stop во время ожидания снимает индикатор сразу при нажатии (CLI-W3-4): человек
    // отказался ждать — строка не должна жить до ответа хаба.
    handle(JvCommands.stop, () => { this.endAwaitingAck(); void this.actions.interrupt(); });
    handle(JvCommands.navigator, () => { this.openNavigator(); });
    handle(JvCommands.tabChat, () => { this.tabView.select(0); });
    handle(JvCommands.tabQueue, () => { this.tabView.select(1); });
    handle(JvCommands.tabContext, () => { this.tabView.select(2); });
    handle(JvCommands.theme, () => { this.toggleTheme(); });
    handle(JvCommands.help, () => { void this.openHelpDialog(); });
    handle(JvCommands.commands, () => { void this.openCommandsDialog(); });
    handle(JvCommands.filter, () => { this.openFilter(); });
    handle(JvCommands.settings, () => { void this.openSettingsDialog(); });
    handle(JvCommands.send, () => { void this.submitDraft(); });
    handle(JvCommands.queueRestore, () => { this.restoreFocusedRow(); });
    handle(JvCommands.queueRemove, () => { this.removeFocusedRow(); });
    handle(Commands.quit, () => { this.stop(); });
    handle(JvCommands.escape, () => { this.handleEscape(); });
    handle(JvCommands.eof, () => { void this.exitOnEof(); });
    handle(JvCommands.suspend, () => { this.raiseTstp(); });
  }

  /**
   * Ctrl+Z — тот же путь, что raiseTstp прежнего экрана: self-raise SIGTSTP. В живом
   * терминале его ловит единственный слушатель — хост библиотеки (soft-leave +
   * suspendSelf, а по SIGCONT — re-assert режимов и полный repaint последнего кадра,
   * core/host/signals.js); своего слушателя у экрана нет, мешать self-raise нечему.
   * На Windows SIGTSTP нет — жест молчит (то же, что прежде).
   */
  private raiseTstp(): void {
    if (process.platform === 'win32') return;
    process.kill(process.pid, 'SIGTSTP');
  }

  /**
   * Ctrl+D — EOF прежнего TUI: ожидающие разрешения отклоняются (тот же
   * denyPendingOnEof), затем выход. Отказ отклонения — не причина не выходить.
   * Выход идёт через команду 'quit': в живом пути это единственный способ, которым
   * runLive() возвращается (run() ждёт именно её), а наш quit-хендлер останавливает
   * экран; в headless резолвера нет — stop() делает тот же исход.
   */
  private async exitOnEof(): Promise<void> {
    try {
      await this.options.live.denyPendingOnEof?.();
    } catch {
      // Отказ отклонения не меняет исход: экран всё равно выходит.
    }
    this.requestExit();
  }

  /**
   * Внешний Esc (JvWindow) и Ctrl+C (keymap → jv.escape): существующая цепочка
   * Ctrl+C — во время хода один Interrupt, второй подряд — выход; в покой первый
   * снимает черновик, второй — выход. Модального слоя здесь нет: при открытой
   * модалке ни окно, ни commandSink её не видят — Esc закрывает её сам Dialog.
   * Подсказка «Esc Очистить» в области фильтра — ветка снятия фильтра (тот смысл,
   * что закрывала шторку фильтра в старом TUI).
   */
  private handleEscape(): void {
    if (this.navFilterInput !== null && this.loopSafe()?.getFocused() === this.navFilterInput) {
      this.navFilter.set('');
      return;
    }
    // Та же граница, что у jv.stop: Esc в ветке прерывания снимает индикатор ожидания
    // сразу при нажатии (CLI-W3-4).
    this.endAwaitingAck();
    void this.actions.interrupt();
  }

  // ————— отправка и разрешение —————

  private async submitDraft(): Promise<void> {
    const text = this.draft.peek();
    // Флаг индикатора — до await, от самого Enter (CLI-W3-4): пауза «отправил → первый
    // токен» закрывается строкой сразу, не после ответа хаба. Команде («/…») флаг не
    // ставится: команда не начинает ход (тот же разбор строки, что у submitText).
    if (text.trim() !== '' && splitDraft(text) === null) this.beginAwaitingAck();
    try {
      const outcome = await this.actions.submitText(text);
      // Отказ отправки: ход не начался — индикатор снимается сразу, строку отказа несёт
      // лента (тот же путь, что у REPL). Необработанного rejection здесь нет: submitText
      // резолвится исходом.
      if (outcome.kind === 'sent' && outcome.error !== null) this.endAwaitingAck();
      if (outcome.kind === 'help') {
        void this.openHelpDialog();
      }
    } catch {
      // submitText резолвится исходом; этот catch — страховка: флаг не должен остаться
      // ни на каком выходе отправки.
      this.endAwaitingAck();
    }
  }

  /**
   * Начать ожидание первого токена (CLI-W3-4): флаг + таймер анимации. Таймер — один на
   * экран, не на отправку: второй Enter в том же чате во время ожидания только подтверждает
   * флаг (второго таймера нет); в другом чате — переносит ожидание на него. Кадр начинается
   * с нуля: новый глиф не продолжает анимацию прежнего ожидания.
   */
  private beginAwaitingAck(): void {
    this.awaitingAck.set(true);
    this.ackSessionId = this.snapshotBinding.snapshot().sessionId;
    this.ackFrame.set(0);
    if (this.ackTimer === null) {
      // Тик двигает кадр только пока индикатор действительно виден: во время шага или
      // потока (фазу называет кадр) анимации нигде нет — «шаг 120 мс только в ожидании».
      this.ackTimer = this.timer.setInterval(() => {
        const snapshot = this.snapshotSignal.peek();
        if (this.awaitingAck.peek() && snapshot.activity === null && !snapshot.streaming && snapshot.permissionCount === 0) {
          this.ackFrame.update((n) => n + 1);
        }
      }, ACK_TICK_MS);
    }
  }

  /** Снять флаг и остановить его таймер. Идемпотентен: конец — с любой точки (кадр, отказ, Stop, stop()). */
  private endAwaitingAck(): void {
    this.awaitingAck.set(false);
    if (this.ackTimer === null) return;
    this.timer.clearInterval(this.ackTimer);
    this.ackTimer = null;
  }

  private async openPermissionDialog(): Promise<void> {
    if (this.permissionOpen || this.stopped) return;
    this.permissionOpen = true;
    const size = this.shape.permissionDialog;
    const dialog = new PermissionDialog({ title: ' Разрешение инструмента ', width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const request = this.snapshotSignal.peek().permission;
    const describe = request === null
      ? 'Инструмент просит доступ.'
      : `Инструмент: ${request.toolName}${request.toolInput === null || request.toolInput === undefined ? '' : ` · ${JSON.stringify(request.toolInput)}`}`;
    // Строки запроса — текст внутри диалога: пара диалога (R-CLI-W4-THEME, major 3).
    dialog.add(at(new DialogText('Только этот запуск; «разрешить один раз» не создаёт правила.'), 1, 1, size.width - 2, 1));
    dialog.add(at(new DialogText(describe), 1, 3, size.width - 2, 1));
    const allow = at(new Button('~y~ Разрешить один раз', { command: Commands.yes }), 1, size.height - 4, Math.floor((size.width - 4) / 2), 2);
    // default: здесь нет намеренно: Enter — наш явный шов (PermissionDialog.onEvent), а не
    // default-кнопка библиотеки. Живая приёмка (Д3) показала, что путь через кнопку в
    // терминале не сработал, а путь клавиши 'n' — работал; ответ теперь идёт тем же
    // швом, что работает. Кнопка кликабельна и без флага.
    const deny = at(new Button('~n~ Отклонить Enter', { command: Commands.no }), Math.ceil((size.width - 2) / 2), size.height - 4, Math.floor((size.width - 4) / 2), 2);
    dialog.add(allow);
    dialog.add(deny);
    dialog.onAnswerKey = (answer: 'y' | 'n') => { this.loop.endModal<string>(answer === 'y' ? 'yes' : 'no'); };
    this.statusArea = 'permission';
    this.renderStatusItems();
    // execView модально держит view, уже добавленный в дерево (event-loop.js, pattern
    // messageBox): Dialog — child окна (absolute+centered), после закрытия — снят.
    this.window.add(dialog);
    let result: string | undefined;
    try {
      result = await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.permissionOpen = false;
    }
    // Любой выход, кроме явного «y», — deny: безопасный Enter и Esc не разрешают.
    const line = result === 'yes' ? 'y' : 'n';
    await this.actions.answerPermission(line);
  }

  // ————— Dialog'ы: поиск, навигатор, справка, команды —————

  /** «Enter К списку»: фокус в первый непустой список навигатора (проекты, чаты). */
  private focusFirstNavList(projects: View, chats: View): void {
    const loop = this.loopSafe();
    if (loop === undefined) return;
    if (this.catalogBinding.scopes.peek().length > 0) { loop.focusInto(projects); return; }
    if (this.catalogBinding.chats.peek().length > 0) { loop.focusInto(chats); }
  }

  /**
   * Поиск по чатам (CS-6 на JSVision): мгновенный title-fallback из каталога, удалённый
   * запрос с debounce, Ctrl+G — охват (переживает закрытие), PgUp/PgDn — страницы и
   * nextCursor, ↑/↓ — выбор без потери фокуса композера, Enter — открыть, Esc — закрыть.
   * Состояние и запрос — в SearchSession; здесь только сборка Dialog'а и его сигналы.
   */
  private async openSearchDialog(): Promise<void> {
    if (this.modalOpen) return;
    this.modalOpen = true;
    const size = this.shape.dialog;
    const commandContext = this.options.commandContext;
    const session = new SearchSession({
      catalog: this.options.catalog,
      context: () => ({
        projectId: commandContext.ctx.current.projectId ?? null,
        projectName: commandContext.ctx.current.projectName,
      }),
      transport: (query, params, signal) => commandContext.api.searchChats(commandContext.token, params, signal),
      scope: this.searchScope,
      debounceMs: this.options.searchDebounceMs,
      now: this.options.clock,
    });
    this.activeSearch = session;

    const dialog = new SearchDialog({ title: session.title.peek(), width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const query = signal('');
    const input = at(new Input({ value: query, placeholder: 'Название или фраза…' }), 1, 1, size.width - 2, 1);
    const hintView = at(new DialogText('↑↓ выбор · PgUp/PgDn · Enter · Ctrl+G · Esc'), 1, 2, size.width - 2, 1);
    const rows = at(new SearchRows({
      items: session.rows,
      focused: session.focused,
      onActivate: (row) => { this.loop.endModal<string>('open'); void this.openChat(row.chatId); },
      onPageEnd: () => { session.requestMore(); },
    }), 1, 3, size.width - 2, Math.max(1, size.height - 6));
    const footer = searchFooterText(session);
    dialog.add(input);
    dialog.add(hintView);
    dialog.add(rows);
    // Последняя строка содержимого Dialog'а: рамка съедает по строке сверху и снизу.
    dialog.add(at(footer, 1, size.height - 3, size.width - 2, 1));
    dialog.onNav = (key) => {
      if (key === 'up') rows.move(-1);
      else if (key === 'down') rows.move(1);
      else if (key === 'pageup') rows.pageUp();
      else if (key === 'pagedown') rows.pageDown();
      else rows.activate();
    };
    dialog.onToggleScope = () => { session.toggleScope(); };
    // Живой поиск: каждая правка запроса заводит новый epoch сессии; заголовок dialog'а
    // следует за охватом (Ctrl+G меняет его без пересоздания Dialog'а).
    dialog.onMount(() => {
      dialog.bind(() => { session.setQuery(query()); });
      dialog.bind(() => { dialog.title.set(session.title()); });
    });
    this.window.add(dialog);
    try {
      await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
      this.searchScope = session.scope;
      this.activeSearch = null;
      session.dispose();
    }
  }

  private openNavigator(): void {
    if (this.shape.mode === 'compact') {
      void this.openNavigatorDialog();
      return;
    }
    this.loop.focusInto(this.navHost);
  }

  /** Ctrl+F — к фильтру (та же подсказка статуса): focusInto вернул бы прежний список. */
  private openFilter(): void {
    if (this.shape.mode === 'compact') {
      void this.openNavigatorDialog();
      return;
    }
    const filter = this.navFilterInput;
    if (filter !== null) this.loop.focusView(filter);
  }

  private async openNavigatorDialog(): Promise<void> {
    if (this.modalOpen) return;
    this.modalOpen = true;
    const size = this.shape.dialog;
    const dialog = new Dialog({ title: ' Проекты и чаты ', width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    // Два списка под равными height'ами с шапками и разделителем (CLI-W3-7 — тот же
    // визуальный язык, что у панели: разделение секций живёт и в Dialog'е на 50×24).
    // Раскладка (y — от верхнего края content'а): фильтр y=top, шапка проектов y=top+1,
    // список y=top+2..top+1+listH, разделитель y=top+2+listH, шапка чатов y=top+3+listH,
    // список y=top+4+listH..top+3+2·listH. Инвариант прежний (регресс шага — вердикт
    // 4a5cc484): последняя отрисованная строка списка чатов строго выше нижней рамки.
    // В frame-координатах (рамка Dialog'а — y=height-1, последний внутренний ряд —
    // y=height-2 от верхнего края Dialog'а) условие: top+6+2·listH ≤ height.
    // Верхний край usual-раскладки — y=1 (воздух под заголовком). На минимальном
    // height=8 шести строк с воздухом не хватает (нужен y=0) — там воздух снимается,
    // иначе список лезет на нижнюю рамку.
    const top = size.height >= 9 ? 1 : 0;
    const listH = Math.max(1, Math.floor((size.height - 6 - top) / 2));
    const input = at(new NavFilterInput({ value: this.navFilter, placeholder: 'Проект или чат…' }), 1, top, size.width - 2, 1);
    const projects = at(new ListView<ScopeRow>({
      items: this.catalogBinding.scopes,
      getText: (row) => `${row.name} · ${row.chatCount}`,
      focused: this.projectsFocus,
      selected: this.projectsSelected,
      onSelect: (_index, row) => { void this.selectScope(row); },
    }), 1, top + 2, size.width - 2, listH);
    const chats = at(new ChatListView({
      items: this.catalogBinding.chats,
      getText: (row) => `${row.name}  ${row.timeText}`,
      focused: this.chatsFocus,
      selected: this.chatsSelected,
      onSelect: (_index, row) => { this.loop.endModal<string>('open'); void this.openChat(row.id); },
    }), 1, top + 4 + listH, size.width - 2, listH);
    // Та же модель статуса, что у панели: области Dialog'а зарегистрированы на время Dialog'а
    // и сняты с ним — статус говорит про выделенную строку, а не о прежней области.
    this.areaOf.set(input, 'filter');
    this.areaOf.set(projects, 'projects');
    this.areaOf.set(chats, 'chats');
    input.onEnterTo = (): void => { this.focusFirstNavList(projects, chats); };
    // «Esc Очистить» в Dialog'е: пока фокус на фильтре, Esc снимает текст, а не закрывает
    // слой (прежний путь — Esc Dialog'а, и он закрывал диалог: дефект Д2).
    input.onClear = (): void => { this.navFilter.set(''); };
    dialog.add(input);
    const dialogProjectsHeading = at(new NavHeading(NAV_PROJECTS_HEADING_ROLE_KEY, () => ({ name: 'Проекты', count: this.catalogBinding.scopes().length })), 1, top + 1, size.width - 2, 1);
    dialogProjectsHeading.onMount(() => { dialogProjectsHeading.bind(() => this.catalogBinding.scopes().length); });
    const dialogChatsHeading = at(new NavHeading(NAV_CHATS_HEADING_ROLE_KEY, () => ({ name: `Чаты · ${this.titleScopeName()}`, count: this.catalogBinding.chats().length })), 1, top + 3 + listH, size.width - 2, 1);
    dialogChatsHeading.onMount(() => { dialogChatsHeading.bind(() => `${this.titleScopeName()}#${this.catalogBinding.chats().length}`); });
    dialog.add(dialogProjectsHeading);
    dialog.add(projects);
    dialog.add(at(new NavSectionDivider(), 1, top + 2 + listH, size.width - 2, 1));
    dialog.add(dialogChatsHeading);
    dialog.add(chats);
    this.window.add(dialog);
    try {
      await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
      for (const view of [input, projects, chats]) this.areaOf.delete(view);
    }
  }

  private async openHelpDialog(): Promise<void> {
    if (this.modalOpen) return;
    this.modalOpen = true;
    const size = this.shape.dialog;
    const dialog = new Dialog({ title: ' Справка по текущему контексту ', width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const lines = [
      'F10 / Alt+П, В, М — открыть меню',
      'Tab / Shift+Tab — следующая / предыдущая область',
      'Ctrl+K — поиск чатов · Ctrl+G — охват (текущий/все проекты) · Ctrl+U — очередь',
      'Ctrl+N — новый чат · Ctrl+E — настройки чата · Ctrl+T — сменить тему без потери состояния',
      'Строка внизу рамки: модель · собеседник · режим; клик или Enter по ней — настройки',
      'Alt+1…3 — навигатор / разговор / контекст',
      'Enter в композере — отправить; во время хода — в очередь (одна клавиша:',
      'Shift+Enter живым терминалом от Enter не отличается — перенос не обещаем)',
      '↑↓ — фокус, Enter/двойной клик — открыть (фокус и выбор различны)',
      'Фильтр навигатора: Enter — к списку, Esc — очистить',
      'Esc — закрыть слой; во время хода — остановить',
    ];
    let y = 1;
    for (const line of lines) {
      // Строка справки — текст внутри диалога: пара диалога (R-CLI-W4-THEME, major 3).
      dialog.add(at(new DialogText(line), 1, y, size.width - 2, 1));
      y += 1;
    }
    this.window.add(dialog);
    try {
      await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
    }
  }

  private async openCommandsDialog(): Promise<void> {
    if (this.modalOpen) return;
    this.modalOpen = true;
    const size = this.shape.dialog;
    const query = signal('');
    const rows = signal<Array<{ name: string; description: string }>>([]);
    const dialog = new Dialog({ title: ' Команды ', width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const input = at(new Input({ value: query, placeholder: 'Что сделать: новый, поиск, очередь…' }), 1, 1, size.width - 2, 1);
    const list = at(new ListView<{ name: string; description: string }>({
      items: rows,
      getText: (row) => `${row.name} — ${row.description}`,
      onSelect: (_index, row) => { this.loop.endModal<string>('run'); void this.actions.runCommand(row.name, []); },
    }), 1, 3, size.width - 2, size.height - 5);
    dialog.add(input);
    dialog.add(list);
    const all = () => this.options.registry
      .filter((spec) => spec.name !== '/quit' && spec.name !== '/help')
      .map((spec) => ({ name: spec.name, description: spec.description }));
    dialog.onMount(() => {
      dialog.bind(() => {
        const q = query().trim().replace(/^\//, '').toLowerCase();
        const found = all().filter((row) => row.name.toLowerCase().includes(q) || row.description.toLowerCase().includes(q));
        rows.set(found);
      });
    });
    this.window.add(dialog);
    try {
      await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
    }
  }

  /**
   * Диалог настроек чата (CLI-W2-5): текущее состояние открытого чата и действия.
   * Каждое действие — ровно один TuiActions.runCommand существующей команды («/new»,
   * «/persona», «/model», «/mode»): у экрана нет своего пути к серверу. Создать чат —
   * «/new» без аргументов (CLI-W3-6): при подключённом шве это форма «Новый чат» —
   * имя/собеседник/модель/режим выбирают в ней, и её «Создать» — ровно один /new с
   * выбранными параметрами; умолчание параметров остаётся серверному правилу (для чата
   * с персоной — AcceptEdits), диалог его не подменяет. Нет открытого чата — нет и
   * смены: действий создания, список один.
   */
  private async openSettingsDialog(): Promise<void> {
    if (this.modalOpen) return;
    // Кэш имён открытого чата живёт от его открытия до смены чата (CLI-W3-5): он заполнен
    // одним GET на открытие и обновляется пикером — явным действием человека. Диалог его
    // не инвалидирует: строка настроек и диалог читают один кэш, и закрытый без выбора
    // диалог не должен гасить имя в строке. Прежний смысл R-CLI-W2-5 («переименованную
    // персону показывать по новому списку») держит пикер: он перечитывает список всегда.
    // Цепочка шагов: отказ в пикере значения возвращает к этому диалогу — цепочку заканчивает
    // только выбор, создание или закрытие самого диалога. На любом отказе прежний выбор не
    // меняется: команды не отправлено (дефект c8f50600).
    for (;;) {
      this.modalOpen = true;
      const size = this.shape.settingsDialog;
      const settings = this.currentSettingsView();
      const dialog = new Dialog({ title: ' Настройки чата ', width: size.width, height: size.height });
      this.applyDialogChrome(dialog);
      // Строки состояния — текст внутри диалога: пара диалога, чёрным по серому
      // (R-CLI-W4-THEME, major 3; строки «dialog» образца).
      const rowAt = (text: string, y: number): void => {
        dialog.add(at(new DialogText(text), 1, y, size.width - 2, 1));
      };
      type SettingsAction = { label: string; result: 'new' | 'persona' | 'model' | 'mode' };
      const actions: SettingsAction[] = [{ label: 'Создать новый чат', result: 'new' }];
      let listTop = 3;
      if (settings === null) {
        rowAt('Открытого чата нет: менять нечего. Создайте новый.', 1);
      } else {
        // Значение влезает в строку Text'а на любой ширине диалога (дефект f27efd28):
        // Text переносит длинное значение на вторую строку, а height строки — 1, и
        // 36-символьный UUID целиком уходил за край. Полный UUID человеку бесполезен:
        // имя из уже загруженного списка, иначе — укороченный id.
        rowAt(`Собеседник: ${this.personaDisplay(settings.personaId, size.width - 2 - 'Собеседник: '.length)}`, 1);
        rowAt(`Модель: ${settings.model ?? '—'}`, 2);
        rowAt(`Режим: ${settings.mode ?? '—'}`, 3);
        actions.push(
          { label: 'Сменить собеседника', result: 'persona' },
          { label: 'Сменить модель', result: 'model' },
          { label: 'Сменить режим', result: 'mode' },
        );
        listTop = 5;
      }
      // Действия — существующий picker экрана (тот же ListView, что навигатор и поиск):
      // выбор эмитит endModal, саму команду делает вызывающий — ровно одну, после закрытия.
      const list = at(new ListView<SettingsAction>({
        items: signal(actions),
        getText: (item) => item.label,
        onSelect: (_index, item) => { this.loop.endModal<string>(item.result); },
      }), 1, listTop, size.width - 2, Math.max(1, size.height - 2 - listTop));
      dialog.add(list);
      this.window.add(dialog);
      let result: string | undefined;
      try {
        result = await this.loop.execView<string>(dialog);
      } finally {
        this.window.remove(dialog);
        this.modalOpen = false;
      }
      // Esc и закрытие без выбора — никакой команды: прежний выбор не меняется. Библиотечный
      // 'cancel' (Dialog.resolveCancel резолвит модалку им) — тот же отказ, не значение.
      if (result === undefined || result === 'cancel') return;
      if (result === 'new') { void this.actions.runCommand('/new', []); return; }
      if (result === 'persona' || result === 'model' || result === 'mode') {
        const outcome = await this.openSettingsPicker(result);
        // Отказ в пикере — возврат к диалогу: тот же чат, те же значения, ни одной команды.
        if (outcome === 'applied') return;
      }
    }
  }

  /**
   * Выбор нового значения — второй шаг диалога настроек: тот же picker (ListView в Dialog),
   * что навигатор и поиск. Варианты читаются теми же ручками, что команды «/persona» и
   * «/model» без аргумента (personas/models ApiClient), режим — константой реестра с
   * подписями MODE_CHOICES; опасный режим подписан опасным, а не молчит. Выбор — ровно
   * один runCommand; отказ (Esc, закрытие, библиотечный 'cancel', пустой список) — без команды
   * и без изменения прежнего значения: вызывающий по нему возвращается к диалогу.
   */
  private async openSettingsPicker(kind: 'persona' | 'model' | 'mode'): Promise<'applied' | 'rejected'> {
    if (this.modalOpen) return 'rejected';
    const chat = this.options.commandContext.ctx.current.chat;
    if (chat === null || chat === undefined) return 'rejected';
    const context = this.options.commandContext;
    const command = kind === 'persona' ? '/persona' : kind === 'model' ? '/model' : '/mode';
    let items: Array<{ label: string; value: string }>;
    try {
      if (kind === 'persona') {
        const personas: PersonaDto[] = await context.api.personas(context.token, context.ctx.current.projectId ?? undefined);
        // Ответ пикера обновляет кэш строк (CLI-W3-5): тот же список, что читает строку
        // настроек; смена собеседника приносит и его свежее имя. Кэш не заменяется целиком:
        // список контекста может быть уже, чем уже прочитанный (per-owner рамки), —
        // известные имена не теряются.
        const map = new Map(this.personaLabels.peek());
        for (const persona of personas) {
          map.set(persona.id, { name: persona.name, handle: persona.handle ?? null });
        }
        this.replacePersonaLabels(map);
        items = personas.map((persona) => ({ value: persona.id, label: personaLabel(persona.name, persona.handle ?? null) }));
      } else if (kind === 'model') {
        const options: ModelOptionDto[] = await context.api.models(context.token);
        items = options.map((option) => ({ value: option.value, label: option.displayName === null || option.displayName === '' ? option.value : `${option.value} · ${option.displayName}` }));
      } else {
        items = MODE_CHOICES.map((choice) => ({
          value: choice.mode,
          label: choice.danger === true ? `${choice.mode} · ${choice.label} · опасно` : `${choice.mode} · ${choice.label}`,
        }));
      }
    } catch {
      // Отказ списка вариантов — существующий путь reportCommandError: строка ленты,
      // не необработанный rejection; прежние настройки при этом не меняются.
      void this.actions.runCommand(command, []);
      return 'applied';
    }
    if (items.length === 0) {
      this.options.live.presentExternal?.({ kind: 'print', text: 'Вариантов нет: список пуст.', style: 'muted' });
      return 'rejected';
    }
    this.modalOpen = true;
    // Пикер варианта — своя форма диалога выбора (pickerDialog): список вариантов выше
    // списка действий (образец: «picker» 14 строк против «settings» 11).
    const size = this.shape.pickerDialog;
    const titles = { persona: ' Собеседник чата ', model: ' Модель чата ', mode: ' Режим прав чата ' };
    const dialog = new Dialog({ title: titles[kind], width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const list = at(new ListView<{ label: string; value: string }>({
      items: signal(items),
      getText: (item) => item.label,
      onSelect: (_index, item) => { this.loop.endModal<string>(item.value); },
    }), 1, 1, size.width - 2, size.height - 2);
    dialog.add(list);
    this.window.add(dialog);
    let value: string | undefined;
    try {
      value = await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
    }
    // Esc и закрытие без выбора — отказ. Библиотечный 'cancel' (Dialog.resolveCancel резолвит
    // модалку им, defect c8f50600) — тоже отказ, а не значение: ни команды, ни строки ошибки
    // в ленте, прежний выбор сохранён; вызывающий вернёт к диалогу.
    if (value === undefined || value === 'cancel') return 'rejected';
    // Ровно одна смена: дальше — guard реестра (trySettingsChange) и settingsChanged
    // контроллера с ответом сервера; он же поднимает новый снимник — экран обновится
    // подпиской, повторного open и второй правки здесь нет.
    await this.actions.runCommand(command, [value]);
    return 'applied';
  }

  /**
   * Диалог выбора списка команды (CLI-W3-6): тот же Dialog+ListView, что навигатор и
   * пикер настроек, — отдельной машины под «выбор проекта/чата/собеседника/модели/режима»
   * нет. Пункты, их строки и само действие выбора даёт команда (ListChoice из реестра):
   * выбор зовёт request.choose ровно один раз — тот же путь, что та же команда с
   * аргументом. Esc/закрытие без выбора — ни choose, ни запроса: прежний выбор контекста
   * и чата цел. Пока слой открыт, второй вход того же шва не открывает второй слой
   * (тот же modalOpen guard, что у остальных диалогов).
   */
  private async openCommandListDialog<T>(request: ListChoice<T>): Promise<void> {
    if (this.modalOpen) return;
    this.modalOpen = true;
    const size = this.shape.dialog;
    const title = request.title === undefined || request.title === '' ? 'Выбор' : request.title;
    const dialog = new Dialog({ title: ` ${title} `, width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const list = at(new ListView<T>({
      items: signal([...request.items]),
      getText: (item) => request.render(item),
      // Выбор действует сразу (тот же порядок, что у диалога «Команды»): choose — ровно
      // один раз для выбранного пункта, endModal — только маркер закрытия слоя.
      // Его отказ — существующий путь reportCommandError (17cc4b83): обрыв запроса смены
      // режима из /mode давал unhandledRejection вместо штатной строки отказа.
      onSelect: (_index, item) => {
        this.loop.endModal<string>('choose');
        void Promise.resolve(request.choose(item)).catch((err: unknown) => {
          reportCommandError(this.options.commandContext.renderer, err);
        });
      },
    }), 1, 1, size.width - 2, size.height - 2);
    dialog.add(list);
    this.window.add(dialog);
    try {
      await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
    }
  }

  /**
   * Форма «Новый чат» (CLI-W3-6): имя, собеседник, модель и режим — выбираемые значения;
   * «Создать» зовёт create реестра — ровно одно создание с выбранными параметрами (тот
   * же путь, что явный ввод с флагами), «Создать без параметров» — без них; create не
   * возвращает человека в форму (иначе /new без аргументов открыл бы её снова). Варианты
   * читаются теми же ручками, что команды без аргумента (personas/models), режим —
   * константой реестра с подписями MODE_CHOICES (опасный помечен). Отказ (Esc, закрытие,
   * 'cancel') — ни команды, ни запроса; выбор параметра возвращает к форме с ним показанным.
   */
  private async openNewChatDialog(create: (selection: NewChatSelection) => void): Promise<void> {
    if (this.modalOpen) return;
    // Форма держит пять действий списком — ей нужна высота списка вариантов (pickerDialog),
    // а не компактного диалога состояния (settingsDialog с четырьмя действиями).
    const size = this.shape.pickerDialog;
    const name = signal('');
    const persona = signal<{ id: string; label: string } | null>(null);
    const model = signal<{ value: string; label: string } | null>(null);
    const mode = signal<{ mode: string; label: string } | null>(null);
    type NewChatAction = { label: string; result: 'create' | 'plain' | 'persona' | 'model' | 'mode' };
    const actions: NewChatAction[] = [
      { label: 'Создать', result: 'create' },
      { label: 'Создать без параметров', result: 'plain' },
      { label: 'Выбрать собеседника', result: 'persona' },
      { label: 'Выбрать модель', result: 'model' },
      { label: 'Выбрать режим', result: 'mode' },
    ];
    // Цепочка та же, что у диалога настроек: отказ в пикере значения возвращает к форме,
    // заканчивают её только создание или закрытие самой формы.
    for (;;) {
      this.modalOpen = true;
      const dialog = new Dialog({ title: ' Новый чат ', width: size.width, height: size.height });
      this.applyDialogChrome(dialog);
      // Строки формы — текст внутри диалога: пара диалога (R-CLI-W4-THEME, major 3).
      const rowAt = (text: string, y: number): void => {
        dialog.add(at(new DialogText(text), 1, y, size.width - 2, 1));
      };
      rowAt('Имя, собеседник, модель и режим — по желанию; «Создать» — ровно один /new.', 1);
      // Имя — поле ввода (текст, не выбор из списка); значения — строки состояния
      // формы: LiveText подписан на свои сигналы и заполняется с выбором.
      dialog.add(at(new Input({ value: name, placeholder: 'Название чата…' }), 1, 2, size.width - 2, 1));
      const valueAt = (label: string, y: number, value: () => string): void => {
        dialog.add(at(new LiveText(() => `${label}: ${value()}`), 1, y, size.width - 2, 1));
      };
      valueAt('Собеседник', 3, () => persona()?.label ?? '—');
      valueAt('Модель', 4, () => model()?.label ?? '—');
      valueAt('Режим', 5, () => mode()?.label ?? '—');
      const list = at(new ListView<NewChatAction>({
        items: signal(actions),
        getText: (item) => item.label,
        onSelect: (_index, item) => { this.loop.endModal<string>(item.result); },
      }), 1, 7, size.width - 2, Math.max(1, size.height - 2 - 7));
      dialog.add(list);
      this.window.add(dialog);
      let result: string | undefined;
      try {
        result = await this.loop.execView<string>(dialog);
      } finally {
        this.window.remove(dialog);
        this.modalOpen = false;
      }
      // Esc и закрытие без действия — отказ: ни команды, ни запроса.
      if (result === undefined || result === 'cancel') return;
      if (result === 'create' || result === 'plain') {
        const selection: NewChatSelection = {};
        if (result === 'create') {
          const chatName = name.peek().trim();
          if (chatName !== '') selection.name = chatName;
          const chosenPersona = persona.peek();
          if (chosenPersona !== null) selection.personaId = chosenPersona.id;
          const chosenModel = model.peek();
          if (chosenModel !== null) selection.model = chosenModel.value;
          const chosenMode = mode.peek();
          if (chosenMode !== null) selection.mode = chosenMode.mode;
        }
        // Действо создания — путь реестра (create): ровно одна попытка POST с
        // выбранными параметрами; экран своего пути к серверу не имеет.
        create(selection);
        return;
      }
      if (result === 'persona' || result === 'model' || result === 'mode') {
        await this.openNewChatPicker(result, persona, model, mode);
      }
    }
  }

  /**
   * Выбор значения в форме нового чата: тот же пикер (ListView в Dialog), что у диалога
   * настроек. Отказ (Esc, 'cancel', пустой список) — без значения, возврат к форме;
   * выбор — заполняет строку формы и возвращает к ней: сама форма решает, когда создавать.
   */
  private async openNewChatPicker(
    kind: 'persona' | 'model' | 'mode',
    persona: Signal<{ id: string; label: string } | null>,
    model: Signal<{ value: string; label: string } | null>,
    mode: Signal<{ mode: string; label: string } | null>,
  ): Promise<void> {
    if (this.modalOpen) return;
    const context = this.options.commandContext;
    // Тот же generation-гейт, что у /open без аргумента: список грузится по контексту
    // момента запроса, и если контекст изменился, пока fetch был в полёте, поздний
    // список не открывает пикер — форма остаётся своей, запрос можно повторить уже
    // о новом контексте.
    const generation = context.ctx.nextGeneration();
    let items: Array<{ value: string; label: string }>;
    try {
      if (kind === 'persona') {
        const personas: PersonaDto[] = await context.api.personas(context.token, context.ctx.current.projectId ?? undefined);
        items = personas.map((item) => ({ value: item.id, label: personaLabel(item.name, item.handle ?? null) }));
      } else if (kind === 'model') {
        const options: ModelOptionDto[] = await context.api.models(context.token);
        items = options.map((option) => ({ value: option.value, label: option.displayName === null || option.displayName === '' ? option.value : `${option.value} · ${option.displayName}` }));
      } else {
        items = MODE_CHOICES.map((choice) => ({
          value: choice.mode,
          label: choice.danger === true ? `${choice.mode} · ${choice.label} · опасно` : `${choice.mode} · ${choice.label}`,
        }));
      }
    } catch (err) {
      // Отказ списка вариантов — существующий путь reportCommandError: строка ленты,
      // не необработанный rejection; форма при этом остаётся своей.
      reportCommandError(this.options.commandContext.renderer, err);
      return;
    }
    if (!context.ctx.isCurrent(generation)) return;
    if (items.length === 0) return;
    this.modalOpen = true;
    const size = this.shape.pickerDialog;
    const titles = { persona: ' Собеседник нового чата ', model: ' Модель нового чата ', mode: ' Режим прав нового чата ' };
    const dialog = new Dialog({ title: titles[kind], width: size.width, height: size.height });
    this.applyDialogChrome(dialog);
    const list = at(new ListView<{ value: string; label: string }>({
      items: signal(items),
      getText: (item) => item.label,
      onSelect: (_index, item) => { this.loop.endModal<string>(item.value); },
    }), 1, 1, size.width - 2, size.height - 2);
    dialog.add(list);
    this.window.add(dialog);
    let value: string | undefined;
    try {
      value = await this.loop.execView<string>(dialog);
    } finally {
      this.window.remove(dialog);
      this.modalOpen = false;
    }
    if (value === undefined || value === 'cancel') return;
    if (kind === 'persona') {
      const chosen = items.find((item) => item.value === value);
      if (chosen !== undefined) persona.set({ id: chosen.value, label: chosen.label });
    } else if (kind === 'model') {
      const chosen = items.find((item) => item.value === value);
      if (chosen !== undefined) model.set({ value: chosen.value, label: chosen.label });
    } else {
      const choice = MODE_CHOICES.find((item) => item.mode === value);
      if (choice !== undefined) mode.set({ mode: choice.mode, label: choice.danger === true ? `${choice.mode} · ${choice.label} · опасно` : `${choice.mode} · ${choice.label}` });
    }
  }

  /**
   * Поля строки настроек (CLI-W3-5): тот же источник, что у диалога настроек
   * (currentSettingsView — снимник старше DTO), и человекочитаемые значения: режим —
   * подписью из MODE_CHOICES, собеседник — именем загруженного списка. Неизвестное —
   * «—»: без чата и без загруженного списка значения не выдумываются.
   */
  private chatSettingsFields(): { model: string; persona: string; mode: string } {
    const settings = this.currentSettingsView();
    const personaId = settings?.personaId;
    return {
      model: settings?.model ?? '—',
      persona: personaId === null || personaId === undefined ? '—' : this.personaName(personaId),
      mode: settings?.mode === null || settings?.mode === undefined ? '—' : modeLabel(settings.mode),
    };
  }

  /** Имя собеседника для строки: имя из загруженного списка, иначе укороченный id (то же правило, что у диалога, но без handle — строке нет места для деталей). */
  private personaName(id: string): string {
    const record = this.personaLabels.peek().get(id);
    if (record !== undefined) return record.name;
    return `${id.slice(0, 8)}…`;
  }

  private chatSettingsText(labels: readonly string[], fields: { model: string; persona: string; mode: string }): string {
    return `${labels[0]}: ${fields.model}${SETTINGS_SEPARATOR}${labels[1]}: ${fields.persona}${SETTINGS_SEPARATOR}${labels[2]}: ${fields.mode}`;
  }

  /**
   * Текст строки на данной внутренней ширине: полные подписи → короткие подписи →
   * усечение по ячейкам (его делает draw через fitLine). Порог перехода — фактическая
   * ширина строки: у неё нет полей statusItem, она рисется на всю свою ячейку.
   */
  private chatSettingsLine(width: number): string {
    const fields = this.chatSettingsFields();
    const full = this.chatSettingsText(SETTINGS_LABELS_FULL, fields);
    if (cellWidth(full) <= width) return full;
    return this.chatSettingsText(SETTINGS_LABELS_SHORT, fields);
  }

  /**
   * Текущие настройки открытого чата — по полям, из снимника (последний принятый кадр):
   * его model/mode/personaId — состояние контроллера на момент revision (тот же источник,
   * что settings()), но пришедший через единственный канал вида с revision-guard — второго
   * обхода мимо guard'а здесь нет. Живое поле старше, неизвестное живому берётся из DTO
   * этого же чата (момент открытия или последний ответ смены): Целиком один источник —
   * дефект 11e26191, режим приходит живым кадром, собеседника тот кадр на wire не несёт
   * вовсе. Чата нет ни в снимнике, ни в контексте — null. Ничего не додумывается:
   * неизвестное в обоих источниках остаётся null.
   */
  private currentSettingsView(): { model: string | null; mode: string | null; personaId: string | null } | null {
    const snapshot = this.snapshotSignal.peek();
    const chat = this.options.commandContext.ctx.current.chat;
    if (snapshot.sessionId === null && (chat === null || chat === undefined)) return null;
    const known = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
    return {
      model: known(snapshot.model) ?? known(chat?.model),
      mode: known(snapshot.mode) ?? known(chat?.mode),
      personaId: known(snapshot.personaId) ?? known(chat?.personaId),
    };
  }

  /**
   * Значение строки «Собеседник» в диалоге настроек (дефект f27efd28): имя персоны из
   * списка, загруженного в этой цепочке диалога (её открытый вход инвалидирует кэш —
   * прошлый список не источник имени), иначе — укороченный id (8 символов + «…»):
   * 9 ячеек, влезает без усечения и на минимальной проверяемой ширине (диалог 30 →
   * внутренняя 28). Оба значения ограничиваются remaining — строка Text'а высотой 1
   * не переносит значение в скрытую область ни на одной ширине диалога.
   * Полный UUID в этой строке человеку бесполезен.
   */
  private personaDisplay(id: string | null, remaining: number): string {
    if (id === null) return '—';
    const record = this.personaLabels.peek().get(id);
    if (record !== undefined) return truncateToCells(personaLabel(record.name, record.handle), remaining);
    return truncateToCells(`${id.slice(0, 8)}…`, remaining);
  }

  /**
   * Имена собеседника для строки настроек (CLI-W3-5): ровно один GET /api/personas на
   * открытие чата — та же ручка и те же параметры, что читает пикер «Сменить собеседника».
   * Ответ принадлежит чату, для которого запрошен: перед записью в кэш он сверяется с
   * текущим sessionId — поздний ответ прежнего чата не даёт имён новому. Отказ не повторяется:
   * якорь personasSessionId ставлен до запроса, строка при отказе показывает укороченный id;
   * перечитать список может только человек — пикером.
   */
  private async loadPersonas(sessionId: string): Promise<void> {
    const context = this.options.commandContext;
    try {
      const personas: PersonaDto[] = await context.api.personas(context.token, context.ctx.current.projectId ?? undefined);
      if (this.stopped) return;
      if (this.snapshotSignal.peek().sessionId !== sessionId) return;
      const map = new Map<string, { name: string; handle: string | null }>();
      for (const persona of personas) {
        map.set(persona.id, { name: persona.name, handle: persona.handle ?? null });
      }
      this.replacePersonaLabels(map);
    } catch {
      // Отказ списка: кэш остаётся пустым — строка и диалог показывают укороченный id.
    }
  }

  /** Замена кэша с рев-сигналом: строка настроек подписана на personaRev и перекрашивается на неё. */
  private replacePersonaLabels(map: Map<string, { name: string; handle: string | null }>): void {
    this.personaLabels.set(map);
    this.personaRev.update((n) => n + 1);
    // Полный текст в нижней строке при фокусе на строке читает этот же кэш: после его
    // замены перегружаем items этой области (строка сама подписана на personaRev, а
    // statusItem — нет).
    if (this.statusArea === 'chatStatus') this.renderStatusItems();
  }

  /**
   * Живая строка состояния «Контекста» — о текущем шаге хода, а не только «модель
   * отвечает»: та же строка, что рисует строка над композером.
   */
  private stateText(): string {
    // Без пути (CLI-W4-ACTIVITY): «Контекст» сохраняет сведения о ходе, но не повторяет
    // путь — он принадлежит живой строке над композером, один показ на экран.
    const activity = this.activityText(false);
    if (activity.length > 0) return activity;
    return this.busySignal() ? 'Модель отвечает · Enter ставит в очередь' : 'Готов к сообщению';
  }

  /**
   * Текст живой строки шага (CLI-W2-5) — ровно из snapshot.activity: фазы называет кадр
   * контроллера, здесь ничего не додумывается. Имя инструмента, путь вызова и метка этапа —
   * из тех же кадров: сначала sanitizeForTerminal (OSC/CSI не должны дойти до строки), потом
   * усечение по cells (длина чужого имени не вытесняет подсказки строки). Путь (с
   * withPath — живая строка над композером) — только тот, что контроллер отдал текущему
   * вызову (Activity.toolPath в snapshot.ts): пустой после очистки — пути нет, разделителя
   * и заглушки тоже (CLI-W4-ACTIVITY). Символ вращения — библиотечный набор SPINNERS.dots,
   * его фаза — revision снимника: новый кадр вида двигает кадр строки, отдельного часа у
   * экрана нет. Нет активности — пустая строка: за пределами хода «текущего шага» нет
   * (тот же смысл, что у Activity в snapshot.ts).
   */
  private activityText(withPath: boolean): string {
    // Сигналы читаются вызовом (не peek): строка подписана на них сама и перекрашивается
    // на каждый новый кадр, а не зависит от того, перерисовалось ли что-то другое.
    const frame = this.activityFrame();
    const snapshot = this.snapshotSignal();
    const activity = snapshot.activity;
    // Индикатор ожидания до первого токена (CLI-W3-4): та же строка, что живая строка
    // шага, — от Enter до первого кадра хода и дальше по принятому ходу без шага, потока
    // и ожидающего разрешения. Условие «нет activity и нет потока» — граница вытеснения:
    // первый кадр шага или потока называет фазу сам, индикатор её не подменяет. Глиф —
    // тот же библиотечный набор SPINNERS.dots; его кадр двигает таймер ожидания
    // (ACK_TICK_MS), а не снимник: в ожидании новых снимников как раз нет.
    if (this.awaitingAck() && activity === null && !snapshot.streaming && snapshot.permissionCount === 0) {
      const waitingFrames = SPINNERS.dots;
      return `${waitingFrames[this.ackFrame() % waitingFrames.length] ?? '·'} Ждём ответа…`;
    }
    if (activity === null) return '';
    const frames = SPINNERS.dots;
    const glyph = frames[frame % frames.length] ?? '·';
    const tool = activity.toolName === undefined
      ? null
      : truncateToCells(sanitizeForTerminal(activity.toolName), ACTIVITY_TOOL_MAX_CELLS);
    // Путь текущего вызова (CLI-W4-ACTIVITY): тот же sanitize и те же cells, что у имени.
    // Пустой после очистки — «пути нет»: ни разделителя, ни заглушки. Без withPath —
    // та же строка без пути («Контекст»).
    const cleanPath = withPath && activity.toolPath !== undefined
      ? truncateToCells(sanitizeForTerminal(activity.toolPath), ACTIVITY_PATH_MAX_CELLS)
      : '';
    const pathPart = cleanPath.length > 0 ? ` / ${cleanPath}` : '';
    switch (activity.phase) {
      case 'thinking': return `${glyph} Размышление…`;
      case 'tool': return `${glyph} Инструмент${tool === null ? '' : `: ${tool}${pathPart}`}…`;
      case 'running': return `${glyph} Инструмент${tool === null ? '' : `: ${tool}${pathPart}`} выполняется…`;
      case 'progress': {
        const label = activity.label === undefined
          ? ''
          : ` · ${truncateToCells(sanitizeForTerminal(activity.label), ACTIVITY_LABEL_MAX_CELLS)}`;
        return `${glyph} Инструмент${tool === null ? '' : `: ${tool}${pathPart}`}${label}…`;
      }
      case 'completed':
        // Кадр tool_result называет свой toolUseId, а не имя: при параллельных вызовах
        // прежнее имя было бы неправдой о завершённом — строка говорит «завершён», не «какой».
        return activity.completedWith === 'error' ? `${glyph} Инструмент завершился ошибкой` : `${glyph} Инструмент завершён`;
    }
  }

  /** Цвет живой строки — роль 'working' только во время хода: смысл всегда несёт текст. */
  private activityRole(): StatusRoleName | undefined {
    return this.busySignal.peek() ? 'working' : undefined;
  }

  // ————— состояние и снимники —————

  private onSnapshot(snapshot: SessionSnapshot): void {
    this.snapshotSignal.set(snapshot);
    // Индикатор ожидания (CLI-W3-4) принадлежит чату, открытому при отправке: снимник
    // другого чата — поздний или нет — его не снимает и не двигает. Здесь снимается только
    // конец: принятый снимник того же чата без идущего хода — это конец или отказ.
    // Вытеснение первым кадром шага/потока делает условие живой строки (activityText):
    // флаг живёт до конца хода, строка сама решает, что показать.
    if (this.awaitingAck.peek() && snapshot.sessionId === this.ackSessionId && !this.options.live.isBusy()) {
      this.endAwaitingAck();
    }
    // Новый кадр вида двигает кадр живой строки: тот же ритм, что у ленты, своего часа нет.
    this.activityFrame.update((n) => n + 1);
    this.refreshState();
    if (snapshot.permissionCount > 0) void this.openPermissionDialog();
  }

  /** Перечитать производное состояние: заголовок, очередь, строка статуса, доступность команд. */
  private refreshState(): void {
    const chatName = this.options.commandContext.ctx.current.chat?.name ?? 'Новый чат';
    const scopeName = this.titleScopeName();
    // Заголовок окна — один владелец: Signal Window.title, его рисует рамка. Имя scope —
    // текущий выбранный (тот же, чьи чаты показывает навигатор): при «Личном» в нём нет
    // имени прежнего проекта (дефект Д2: шапка «QA-проект» при списке личных чатов).
    this.window.title.set(`${scopeName} · ${chatName}`);

    const busy = this.options.live.isBusy();
    this.busySignal.set(busy);
    const pending = this.snapshotBinding.snapshot().pending;
    this.queueRows.set(pending.map((item, index) => ({ item, index })));
    this.statusText.set(`${scopeName} · ${pending.length} в очереди · ${this.options.catalog.searchChats('').chatIds.length} чатов`);

    // Загрузка имён для строки настроек (CLI-W3-5): ровно одна на открытие чата — на первом
    // кадре с новым sessionId. Кадры того же чата нового GET не плодят; отказ списка не
    // повторяется (якорь ставлен до запроса). Смена чата инвалидирует кэш сразу: поздний
    // ответ прежнего чата в loadPersonas отбивается сверкой sessionId, и новый чат не
    // получает имени старого. Чата нет — загрузки нет: строка не выдумывает значения.
    const sessionId = this.snapshotBinding.snapshot().sessionId;
    if (sessionId !== null && sessionId !== this.personasSessionId) {
      this.personasSessionId = sessionId;
      this.replacePersonaLabels(new Map());
      void this.loadPersonas(sessionId);
    }

    const loop = this.loopSafe();
    if (loop === undefined) return;
    loop.enableCommand(JvCommands.stop, busy);
    loop.enableCommand(JvCommands.send, this.draft.peek().trim().length > 0);
    // Контекстная модель статуса зависит и от области, и от того, идёт ли ход:
    // смена busy перегружает items той же области («Отправить» исчезает, «Стоп» появляется).
    if (busy !== this.statusBusy) {
      this.statusBusy = busy;
      this.renderStatusItems();
    }
  }

  private renderStatusItems(): void {
    if (this.statusArea === 'chatStatus') {
      // Строка настроек в фокусе (CLI-W3-5): нижняя строка приложения — то место, где
      // значения полные. Состав строки решает фактический замер, а не пожелание: полный
      // текст с полями (48) и обе подсказки (35) дают 83 — они живут вместе только на
      // широком экране. Порядок: полный текст с подсказками модели области → короткий
      // текст с ними → текст без подсказок (полный, если влезает он один, иначе
      // короткий). Текст — первичен: без места подсказки опускаются (Ctrl+E остаётся
      // в меню и F1). Обычный statusText здесь опущен намеренно: он вытеснил бы именно
      // то, ради чего эта область существует.
      const fields = this.chatSettingsFields();
      const full = this.chatSettingsText(SETTINGS_LABELS_FULL, fields);
      const short = this.chatSettingsText(SETTINGS_LABELS_SHORT, fields);
      const width = this.currentSize.width;
      const hints = (): View[] => statusItemsFor('chatStatus', this.options.live.isBusy());
      if (statusItemFits(full, width - SETTINGS_HINTS_RESERVE)) {
        this.statusLine.setItems([statusItem(() => full), spacer(), ...hints()]);
      } else if (statusItemFits(short, width - SETTINGS_HINTS_RESERVE)) {
        this.statusLine.setItems([statusItem(() => short), spacer(), ...hints()]);
      } else {
        const text = statusItemFits(full, width) ? full : short;
        this.statusLine.setItems([statusItem(() => text)]);
      }
      return;
    }
    this.statusLine.setItems([
      ...statusItemsFor(this.statusArea, this.options.live.isBusy()),
      spacer(),
      statusItem(() => this.statusText()),
    ]);
  }

  private onTabChange(index: number): void {
    this.statusArea = index === 0 ? 'composer' : index === 1 ? 'queue' : 'context';
    this.renderStatusItems();
    // Focus — внутрь активной страницы: Tab из композера уходит по focusNext,
    // возврат к вкладке — по её hotkey/Alt+2.
    const page = this.tabs.peek()[index]?.content;
    if (page !== undefined) this.loop.focusInto(page);
  }

  /** Область с фокусом — по цепочке parent от focus'ного view; смена — перегрузка статуса. */
  private syncStatusArea(): void {
    if (this.permissionOpen) {
      if (this.statusArea !== 'permission') this.setStatusArea('permission');
      return;
    }
    let view: View | null = this.loop.getFocused();
    while (view !== null) {
      const area = this.areaOf.get(view);
      if (area !== undefined) {
        const resolved = this.areaWithFocusedRow(area);
        if (resolved !== this.statusArea) this.setStatusArea(resolved);
        return;
      }
      view = view.parent;
    }
  }

  /**
   * Модель списка говорит про выделенную строку («Enter Открыть») — она уместна только
   * когда строка есть. Пустой список (или фокус за его концом) — область навигатора,
   * а не подсказка про открытие, которой нельзя воспользоваться (дефект Д2: статус
   * оставался «проектов» при пустом списке чатов).
   */
  private areaWithFocusedRow(area: StatusArea): StatusArea {
    if (area === 'projects') {
      const index = this.projectsFocus.peek();
      return index >= 0 && index < this.catalogBinding.scopes.peek().length ? 'projects' : 'nav';
    }
    if (area === 'chats') {
      const index = this.chatsFocus.peek();
      return index >= 0 && index < this.catalogBinding.chats.peek().length ? 'chats' : 'nav';
    }
    return area;
  }

  private setStatusArea(area: StatusArea): void {
    this.statusArea = area;
    this.renderStatusItems();
  }

  // ————— действия списков и очереди —————

  private async selectScope(row: ScopeRow): Promise<void> {
    // Открытие в полёте: второй intent открытия не начинается. Навигатор здесь не
    // двигается: его область публикует подтверждённый исход очереди (showConfirmedArea),
    // иначе шапка и список показали бы проект, в который вход ещё не подтверждён.
    if (this.actions.isOpenInFlight()) return;
    // Выбор scope в списке — это ещё и выбор контекста существующей /use:
    // тот же реестр, что читает REPL. «Личное» — personal-путь реестра ('/use personal'):
    // строка личного ScopeRow несёт пустой projectId, а он в /use не «Личное» —
    // выбор молча оставил бы контекст прежнего проекта (шапка не о показанных чатах).
    const personal = row.scopeKey === PERSONAL_SCOPE_KEY;
    await this.actions.openProject(personal ? PERSONAL_SCOPE_KEY : row.projectId);
  }

  /**
   * Подтверждённая область — единственный источник для навигатора, шапки и строки
   * статуса: контекст уже применён командой из того же исхода очереди.
   */
  private showConfirmedArea(): void {
    this.catalogBinding.selectScope(scopeKeyOfProjectId(this.options.commandContext.ctx.current.projectId));
    this.refreshState();
  }

  private async openChat(chatId: string): Promise<void> {
    // Открытие в полёте и отказ — за TuiActions (isOpenInFlight, reportCommandError).
    await this.actions.openChat(chatId);
  }

  /**
   * Имя текущего scope для шапки и строки статуса — тот же выбранный, чьи чаты
   * показывает навигатор (selectedScope в catalog-adapter). «Личное» — короткая
   * подпись личного scope (та же, что в списке), а не реестровый PERSONAL_LABEL
   * с суффиксом «· чаты без проекта».
   */
  private titleScopeName(): string {
    const scopeKey = this.catalogBinding.selectedScope();
    if (scopeKey === PERSONAL_SCOPE_KEY) return 'Личное';
    const projectId = scopeKey.slice('project:'.length);
    return this.options.catalog.project(projectId)?.name ?? this.options.commandContext.ctx.current.projectName;
  }

  private onChatOpened(chatId: string): void {
    // Смена чата снимает ожидание прежнего (CLI-W3-4): тот же смысл, что у acceptedSend
    // контроллера — он гасится при смене чата; индикатор прежнего чата в новом не живёт.
    this.endAwaitingAck();
    // Открытый чат — выделенная строка своего списка (тот же смысл, что navChats.select).
    const rows = this.catalogBinding.chats.peek();
    const index = rows.findIndex((row) => row.id === chatId);
    if (index >= 0) {
      this.chatsSelected.set(index);
      this.chatsFocus.set(index);
    }
  }

  private focusedQueueRow(): QueueRow | null {
    const rows = this.queueRows.peek();
    if (rows.length === 0) return null;
    const display = sortRows([...rows], this.queueColumns, this.queueSort.peek());
    const index = Math.max(0, Math.min(display.length - 1, this.queueFocus.peek()));
    return display[index] ?? null;
  }

  private restoreFocusedRow(): void {
    const row = this.focusedQueueRow();
    if (row !== null) this.restoreRow(row);
  }

  /** ↩: текст возвращается в композер (тот же смысл, что /restore: занятый черновик сильнее). */
  private restoreRow(row: QueueRow): void {
    if (this.draft.peek().trim().length > 0) {
      this.options.live.presentExternal?.({ kind: 'print', text: 'Черновик занят: сначала отправь или очисть его — текст очереди не затёрся.', style: 'muted' });
      return;
    }
    this.setDraftExternal(row.item.text);
    // Вернувшийся текст — новый черновик: цепочка Ctrl+C начинается заново (тот
    // смысл, что был у ввода человека после /restore).
    this.actions.resetInterruptChain();
    // Композер живёт на вкладке «Разговор»: select(0) на уже открытой вкладке — no-op
    // (TabView дедупит onChange), focusView тогда находит видимый Memo.
    this.tabView.select(0);
    this.loop.focusView(this.memo);
  }

  /** Программная правка черновика: update Memo пройдёт, onChanged как «ввод человека» — нет. */
  private setDraftExternal(value: string): void {
    this.applyingExternalDraft = true;
    try {
      this.draft.set(value);
    } finally {
      this.applyingExternalDraft = false;
    }
  }

  private removeFocusedRow(): void {
    const row = this.focusedQueueRow();
    if (row === null) return;
    // Очередь — серверная: «потребитель ничего в ней не меняет и ничего не изымает»
    // (LiveSession.pendingSnapshot). Серверного API удаления очередь в этом шаге нет —
    // команда названа и диспатчится ровно один раз; эффект — честная строка ленты.
    this.options.live.presentExternal?.({ kind: 'print', text: `Реплика №${row.index + 1} остаётся в очереди: клиент её не снимает.`, style: 'muted' });
  }

  private queueSummary(): string {
    const count = this.queueRows.peek().length;
    return count === 0
      ? 'Очередь пуста. Во время работы модели Enter в композере поставит сообщение сюда.'
      : `Ожидают отправки: ${count}. Enter в композере во время хода добавляет сюда, а не запускает параллельный ход.`;
  }

  private contextValue(key: 'project' | 'chat' | 'persona' | 'model' | 'mode' | 'state' | 'queue'): string {
    const context = this.options.commandContext.ctx.current;
    if (key === 'project') return context.projectName;
    if (key === 'chat') return context.chat?.name ?? 'Новый чат';
    if (key === 'state') return this.stateText();
    if (key === 'queue') return `${this.queueRows.peek().length} сообщ.`;
    // Настройки текущего чата: то, что знает живой канал, иначе — DTO момента открытия
    // (тот же приоритет, что currentSettings() реестра). Ничего не додумывается:
    // неизвестное показано как «—».
    const settings = this.currentSettingsView();
    if (key === 'persona') return settings?.personaId ?? '—';
    if (key === 'model') return settings?.model ?? '—';
    return settings?.mode ?? '—';
  }

  // ————— форма и тема —————

  /** Применить форму B к текущему размеру: split — панели открыты, compact — панель и разделитель скрыты. */
  private applyShape(): void {
    const split = this.shape.mode === 'split';
    this.navHost.state.visible = split;
    for (const splitter of this.splitView.splitters) splitter.state.visible = split;
    if (split) {
      // Те же веса, что задала политика формы (layout.ts), — на каждый resize.
      this.splitSizes.set([...this.shape.splitWeights]);
    }
    // Отступ подложки — по windowInset формы: 1 оставляет крапинке полосу по краям
    // экрана (образец 80/120), 0 (узкий режим) — окно во всю ширину, крапинки нет.
    const inset = this.shape.windowInset;
    this.stage.setLayout({ padding: { top: 0, right: inset, bottom: 0, left: inset } });
  }

  /**
   * Хром модалки по форме экрана: тень диалога остаётся на 80/120 (образец: «центральный
   * диалог с жёсткой тенью»), на узком снимается — «на 40 крапинка и тень исчезают».
   * Библиотечный Dialog ставит castsShadow сам; здесь — только явный отказ для compact.
   */
  private applyDialogChrome(dialog: Dialog): void {
    if (this.shape.mode === 'compact') dialog.castsShadow = false;
  }

  private toggleTheme(): void {
    this.themeMode = this.themeMode === 'light' ? 'dark' : 'light';
    const theme: Theme = aiHomeThemes[this.themeMode];
    // setTheme меняет карту ролей и перекрашивает в одном кадре — дерево не пересоздаётся.
    this.loopSafe()?.setTheme(theme);
  }

  private loopSafe(): Application['loop'] | undefined {
    return this.app?.loop;
  }
}
