// Быстрый поиск по чатам в рейле (CS-5), вариант Б принятого макета
// docs/mockups/chat-search/: лупа в ряду нейтральных иконок шапки, под шапкой — поле
// как в «Файлах» (тот же жест, та же геометрия) и тихий переключатель охвата; выдача
// плоская, на месте списка. q остаётся у владельца фильтров (FilterBar / useChatFilters):
// сюда он приходит значением и уходит патчем, своего состояния поле не держит.
//
// Состояния — ровно из макета: пустой ввод (обычный список + правило 2 символов),
// короче 2 (объяснение без запроса), загрузка (три skeleton-ряда), нет результатов
// (точечный следующий шаг), отказ (запрос сохранён, «Повторить», красный только на сбой
// → title-only список ниже). Порядок выдачи серверный: здесь ничего не пересортировывается.
import { useEffect, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Search, X, Folder, SearchX, AlertTriangle, Info, Clock } from 'lucide-react';
import type { Persona, Session } from '../types';
import { C, FONT, FS, R, SHADOW, SP, TB } from '../lib/design';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { Button, EmptyState, IconButton, PillSwitch, SkeletonRow, TextField } from './ui';
import { PersonaAvatar } from '../features/personas/PersonaAvatar';
import { personaLabel } from '../lib/personas';
import { relTime } from '../lib/gitFormat';
import { SEARCH_FALLBACK_TEXT, SEARCH_MIN_Q, type ChatSearchItem, type SearchScope } from '../features/chat/search';
import type { ChatSearchState } from '../features/chat/useChatSearch';

// === Подсветка совпадения ===
// Фрагмент сообщения: сервер уже разобрал snippet() в parts с флагом match — остаётся
// обвести помеченные части. Название: его в индексе нет (живой Session.Name), поэтому
// подсветка имени считается здесь, по живому q. Совпавших букв нет — текст без разметки:
// выдумывать подсветку незачем.
function markParts(parts: { text: string; match: boolean }[]): ReactNode {
  return parts.map((p, i) => (p.match ? <mark key={i} style={MARK}>{p.text}</mark> : <span key={i}>{p.text}</span>));
}
function markText(text: string, q: string): ReactNode {
  const needle = q.trim().toLowerCase();
  if (!needle) return text;
  const at = text.toLowerCase().indexOf(needle);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark style={MARK}>{text.slice(at, at + needle.length)}</mark>
      {text.slice(at + needle.length)}
    </>
  );
}
// Подсветка совпадения: фон accentLight + текст textHeading — смысл переживает и без
// цвета (разница с соседним текстом остаётся), значения обеих тем — из theme.css.
const MARK: CSSProperties = { background: C.accentLight, color: C.textHeading, borderRadius: R.sm, padding: '0 2px' };

// === Строка выдачи (анатомия общая с TUI и макетом): имя с подсветкой · дата (моно) ·
// фрагмент в две строки · персона · проект — только в глобальном охвате ===
export function ChatSearchResult({ item, q, selected, isMobile, showProject, persona, onOpen, onHover }: {
  item: ChatSearchItem;
  q: string;
  selected: boolean;
  isMobile: boolean;
  showProject: boolean;
  persona?: Persona;
  onOpen: (chat: Session) => void;
  onHover: (on: boolean) => void;
}) {
  const [hover, setHover] = useState(false);
  // title-совпадение: match === null, сниппета нет — строка состоит из имени и даты.
  const parts = item.match?.parts ?? [];
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={() => onOpen(item.chat)}
      onMouseEnter={() => { setHover(true); onHover(true); }}
      onMouseLeave={() => { setHover(false); onHover(false); }}
      style={{
        display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'stretch',
        width: '100%', boxSizing: 'border-box', textAlign: 'left', cursor: 'pointer',
        padding: isMobile ? `${SP.sm}px ${SP.sm}px` : `${SP.xs + 2}px ${SP.sm}px`,
        minHeight: isMobile ? TB.iconHitMobile : undefined,
        border: `1px solid ${selected ? C.accentMuted : 'transparent'}`,
        borderRadius: R.md,
        background: selected ? C.accentLight : (hover ? C.bgSelected : 'transparent'),
        boxShadow: selected ? SHADOW.focus : 'none',
        fontFamily: FONT.sans, transition: 'background 0.12s',
      }}
    >
      <span style={{ display: 'flex', alignItems: 'baseline', gap: SP.sm }}>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: FS.base, fontWeight: 600, color: C.textPrimary }}>
          {markText(item.chat.name ?? 'Новый чат', q)}
        </span>
        <span style={{ flexShrink: 0, fontFamily: FONT.mono, fontSize: FS.xxs, color: C.textMuted }}>
          {relTime(item.chat.updatedAt)}
        </span>
      </span>
      {parts.length > 0 && (
        <span style={{
          fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.35,
          display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
        }}>
          {markParts(parts)}
        </span>
      )}
      <span style={{ display: 'flex', alignItems: 'center', gap: SP.xs, fontSize: FS.xs, color: C.textMuted, minWidth: 0, overflow: 'hidden' }}>
        {persona && (
          <>
            <PersonaAvatar persona={persona} size={20} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{personaLabel(persona)}</span>
          </>
        )}
        {showProject && item.projectName && (
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: FONT.mono, fontSize: FS.xxs }}>
            · {item.projectName}
          </span>
        )}
      </span>
    </button>
  );
}

// Заголовок выдачи: сколько строк, ЧЕМ искали и всё ли получили. «названия и сообщения»
// при contentSearched=false была бы неправдой; при complete=false «больше нет» — тоже.
function ResultsHead({ count, hiddenByFilters, searchedText, partial, scopeLabel }: {
  count: number; hiddenByFilters: number; searchedText: string; partial: boolean; scopeLabel: string;
}) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: SP.sm, padding: `${SP.xs}px ${SP.sm}px`, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>
      <span>
        {count} {count === 1 ? 'чат' : 'чатов'} · {searchedText}
        {hiddenByFilters > 0 && ` · ${hiddenByFilters} скрыто фильтрами`}
        {partial && ' · возможно, не все'}
      </span>
      <span style={{ fontFamily: FONT.mono, fontSize: FS.xxs }}>{scopeLabel}</span>
    </div>
  );
}

// Разделитель проекта в глобальном охвате: имя группы и счётчик. Порядок строк
// серверный, поэтому группа — это подряд идущие строки одного проекта (пересборки нет).
function ProjectDivider({ name, count }: { name: string; count: number }) {
  return (
    <div data-testid="project-divider" style={{ display: 'flex', alignItems: 'center', gap: SP.xs, padding: `${SP.sm}px ${SP.sm}px ${SP.xs}px`, color: C.textMuted, fontSize: FS.xs, fontFamily: FONT.sans }}>
      <Folder size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
      <span style={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 700 }}>{name}</span>
      <span style={{ fontFamily: FONT.mono, fontSize: FS.xxs }}>{count}</span>
    </div>
  );
}

// === Поле поиска (вариант Б): та же строка, что в «Файлах» — лупа внутри поля слева,
// отдельный IconButton sm с крестиком справа. Крестик есть и при пустом поле: он
// закрывает поиск, а не только чистит его. Внутри поля второго крестика нет. ===
// inline — инлайн-поиск мобильной ветки хаба Г (screens-hub.md, «Чаты»): поле стоит
// В ПОТОКЕ над списком (ряд с кнопкой «Вид»), без своей полосы-подложки и границы;
// крестик не закрывает зону (её нет), а очищает запрос.
export function ChatSearchField({ q, onQ, onClose, isMobile, autoFocus, inline, placeholder, ariaLabel }: {
  q: string;
  onQ: (q: string) => void;
  onClose: () => void;
  isMobile: boolean;
  // Гейт A1: на десктопе поле получает фокус сразу, на touch — только явным тапом
  // (решает вызывающий по useListAutoFocus, не ширина).
  autoFocus: boolean;
  // Инлайн-вариант (мобильный хаб): без паддинга полосы и нижней границы, подпись
  // крестика — «Очистить поиск»
  inline?: boolean;
  // Подпись и имя поля переопределяются потребителем: в левом кармане проектном
  // (primitives.md «Левый карман») это «Поиск в проекте», а не «Поиск по чатам»
  placeholder?: string;
  ariaLabel?: string;
}) {
  return (
    <div style={{
      flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.xs,
      padding: inline ? 0 : `${SP.xs}px ${SP.md}px ${SP.sm}px`,
      borderBottom: inline ? 'none' : `1px solid ${C.border}`,
    }}>
      <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
        <Search size={ICON_SIZE.xs} strokeWidth={ICON_STROKE}
          style={{ position: 'absolute', left: SP.sm, top: '50%', transform: 'translateY(-50%)', color: C.textMuted, pointerEvents: 'none' }} />
        {/* Десктоп — 30 px, как поле в «Файлах»; на таче — 40 px (тач-цель макета) */}
        <TextField
          type="search"
          value={q}
          onChange={onQ}
          placeholder={placeholder ?? (inline ? 'Поиск по чатам' : 'Название или фраза')}
          ariaLabel={ariaLabel ?? (inline ? 'Поиск по чатам' : 'Поиск по названиям чатов и сообщениям')}
          inputMode="search"
          autoFocus={autoFocus}
          style={{ height: isMobile ? 40 : 30, fontSize: isMobile ? FS.md : FS.sm, paddingLeft: 28 }}
        />
      </div>
      <IconButton size={isMobile ? 'lg' : 'sm'}
        title={inline ? 'Очистить поиск' : 'Закрыть поиск (Esc)'}
        ariaLabel={inline ? 'Очистить поиск' : undefined}
        onClick={onClose}>
        <X size={isMobile ? ICON_SIZE.sm : ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      </IconButton>
    </div>
  );
}

// === Охват: PillSwitch из кита с тихой подписью состояния. Проектный — дефолт;
// глобальный читается, но не кричит: без акцентных заливок и бейджей. На мобиле
// сегменты — TB.iconHitMobile (40 px). ===
// Охват — намерение человека, а не SearchScope: свой projectId знает вызывающий
// (у него он в замыкании хука). Какие охваты доступны этому списку, решает тоже
// вызывающий: у списка проекта это «проект | все», у глобального — «личные | все».
export type ScopeChoice = 'project' | 'personal' | 'global';
const SCOPE_LABEL: Record<ScopeChoice, string> = {
  project: 'Этот проект', personal: 'Только мои чаты', global: 'Все проекты',
};

export function ChatSearchScopeSwitch({ value, options, onScope, isMobile }: {
  value: ScopeChoice;
  options: ScopeChoice[];
  onScope: (s: ScopeChoice) => void;
  isMobile: boolean;
}) {
  return (
    <div style={{
      flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.sm,
      padding: `0 ${SP.md}px ${SP.sm}px`,
    }}>
      <PillSwitch<ScopeChoice>
        value={value}
        options={options.map(v => ({ value: v, label: SCOPE_LABEL[v] }))}
        onChange={onScope}
        isMobile={isMobile}
      />
      <span style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>
        {value === 'global' ? 'явно включён' : 'по умолчанию'}
      </span>
    </div>
  );
}

// === Блок-состояние (короче 2 символов / отказ): короткое объяснение и следующий шаг.
// role: status — обычный подсказочный текст, alert — сбой (красный только здесь) ===
function StateBlock({ icon, title, text, actions, role, danger }: {
  icon: ReactNode; title: string; text: ReactNode; actions?: ReactNode; role: 'status' | 'alert'; danger?: boolean;
}) {
  return (
    <div role={role} aria-live={role === 'alert' ? 'assertive' : 'polite'} style={{
      display: 'flex', flexDirection: 'column', gap: SP.sm, alignItems: 'flex-start',
      padding: `${SP.md}px ${SP.md}px`, margin: `${SP.sm}px ${SP.sm}px 0`,
      border: `1px solid ${danger ? C.dangerBorder : C.borderLight}`, borderRadius: R.md,
      background: danger ? C.dangerBg : C.bgPanel,
    }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
        <span style={{ color: danger ? C.danger : C.textMuted, flexShrink: 0, display: 'flex' }}>{icon}</span>
        <span style={{ fontSize: FS.base, fontWeight: 700, color: danger ? C.dangerText : C.textHeading }}>{title}</span>
      </span>
      <span style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.4 }}>{text}</span>
      {actions && <span style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap' }}>{actions}</span>}
    </div>
  );
}

// Подсказка пустого ввода: правило запуска, над обычным списком (список остаётся
// рабочим — поиск открыт не для того, чтобы потерять чаты).
export function ChatSearchEmptyHint({ isMobile }: { isMobile: boolean }) {
  return (
    <div style={{
      padding: `${SP.sm}px ${SP.md}px`, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans,
      borderBottom: `1px solid ${C.borderLight}`,
    }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: SP.xs }}>
        <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
        Введите от {SEARCH_MIN_Q} символов — поищем в названиях чатов и содержимом сообщений.
        {isMobile ? '' : ' ↑↓ выбор, Enter открыть, Esc свернуть.'}
      </span>
    </div>
  );
}

// Строки выдачи: блоки в серверном порядке. В глобальном охвате между группами
// проектов — разделитель; порядок не пересобирается, группы это подрядные прогоны.
type Block =
  | { kind: 'group'; name: string; count: number }
  | { kind: 'row'; item: ChatSearchItem; index: number };

// Чат без проекта: сервер отдаёт projectName = null (ChatSearchService.cs), но имя у
// группы обязано быть — пустой разделитель в «Искать во всех проектах» читается как
// сбой. Макет (docs/mockups/chat-search) называет эту группу «Личное».
const PERSONAL_GROUP_NAME = 'Личное';

function blocksOf(items: ChatSearchItem[], isGlobal: boolean): Block[] {
  const out: Block[] = [];
  // Индекс блока-заголовка текущего прогона: его счётчик дописывается на месте —
  // он и есть длина прогона, отдельного подсчёта по всему списку нет.
  let groupAt = -1;
  let lastName: string | null = null;
  items.forEach((item, index) => {
    if (isGlobal) {
      const name = item.projectName ?? PERSONAL_GROUP_NAME;
      if (name !== lastName) {
        lastName = name;
        groupAt = out.length;
        out.push({ kind: 'group', name, count: 1 });
      } else {
        const head = out[groupAt];
        if (head && head.kind === 'group') head.count++;
      }
    }
    out.push({ kind: 'row', item, index });
  });
  return out;
}

// === Зона поиска целиком (принятый вариант Б): поле + охват + содержимое на месте списка ===
// Здесь живёт только то, что относится к зоне: активная строка выдачи и её клавиатура.
// q — у владельца фильтров, охват — у вызывающего, ответ — у хука.
export function ChatSearchResults({
  state, q, scope, scopeChoice, scopeOptions, projectName, personas, isMobile, autoFocusField,
  onQ, onClose, onScope, onOpenChat, onClearQuery, onRetry, renderFallback,
}: {
  state: ChatSearchState;
  q: string;
  // Текущий охват — для текстов выдачи (имя проекта в строке «совпадений нет …»).
  // Его держит вызывающий: он же строит по нему запрос.
  scope: SearchScope;
  scopeChoice: ScopeChoice;
  scopeOptions: ScopeChoice[];
  // Имя текущего проекта — для честного текста охвата. У глобального списка его нет:
  // там охват уже широкий, и «расширьте охват» было бы советом в пустоту.
  projectName: string | null;
  personas: Persona[];
  isMobile: boolean;
  autoFocusField: boolean;
  onQ: (q: string) => void;
  onClose: () => void;
  onScope: (s: ScopeChoice) => void;
  onOpenChat: (chat: Session) => void;
  onClearQuery: () => void;
  onRetry: () => void;
  // title-only: обычный список области — при пустом вводе и при отказе поиска
  renderFallback: () => ReactNode;
}) {
  const [selected, setSelected] = useState(0);
  const isGlobal = scopeChoice === 'global';
  const items = state.items;
  const scopeName = isGlobal
    ? 'во всех проектах'
    : scope.projectId && projectName ? `в проекте «${projectName}»` : 'в твоих личных чатах';

  // Сменились запрос, охват или состояние — другая выдача: активная строка снова
  // первая (↑↓ начинается сверху, а не с того, что осталось от прошлого q).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- выбор относится к текущей выдаче, её ключ меняется здесь
    setSelected(0);
  }, [q, isGlobal, state.status]);

  const activeIndex = items.length ? Math.min(selected, items.length - 1) : -1;
  const personaOf = (id?: string | null) => (id ? personas.find(p => p.id === id) : undefined);

  // Клавиатура поля (контракт макета): ↑/↓ — активная строка, Enter — открыть,
  // Esc — сначала сброс непустого запроса, затем сворачивание зоны. Ловим на обёртке:
  // keydown всплывает от input, а в ките поля нет своего onKeyDown — он не для этого.
  const onFieldKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSelected(i => Math.min(i + 1, items.length - 1)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setSelected(i => Math.max(i - 1, 0)); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      const item = items[activeIndex];
      if (item) onOpenChat(item.chat);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (q.trim()) onClearQuery(); else onClose();
    }
  };

  const searchedText = state.contentSearched ? 'названия и сообщения' : 'только названия';

  const content: ReactNode = (() => {
    if (state.status === 'short') {
      return (
        <StateBlock role="status" icon={<Info size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          title="Ещё один символ"
          text={<>Запрос «{q.trim()}» слишком короткий. Серверный поиск ещё не запускался.</>} />
      );
    }
    if (state.status === 'loading') {
      return (
        <div role="status" aria-live="polite" style={{ padding: `${SP.sm}px 0` }}>
          {[0, 1, 2].map(i => <SkeletonRow key={i} isMobile={isMobile} />)}
          <div style={{ padding: `${SP.sm}px ${SP.md}px 0`, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>
            Ищем в названиях и сообщениях…
          </div>
        </div>
      );
    }
    if (state.status === 'error') {
      return (
        <>
          <StateBlock role="alert" danger icon={<AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            title="Поиск не выполнен"
            text={SEARCH_FALLBACK_TEXT}
            actions={
              <>
                <Button variant="secondary" size="sm" onClick={onRetry}>Повторить</Button>
                <Button variant="ghost" size="sm" onClick={onClearQuery}>Очистить запрос</Button>
              </>
            } />
          {/* Красный — только на сбой поиска; сами чаты никуда не делись: ниже обычный
              список, который чатит по названию (title-only, прежний предикат). */}
          {renderFallback()}
        </>
      );
    }
    if (state.status === 'none') {
      // Пусто после осей фильтра при непустом ответе сервера — это не «ничего нет»,
      // это «нашлось, но скрыто»: называть надо то и другое.
      const hidden = state.rawCount > 0;
      return (
        <EmptyState
          compact inline
          icon={<SearchX size={ICON_SIZE.lg} strokeWidth={2} />}
          title={hidden ? 'Нашлось, но скрыто фильтрами' : 'Ничего не найдено'}
          subtitle={hidden
            ? <>По запросу «{q.trim()}» сервер нашёл {state.rawCount}; текущие фильтры списка не пропускают ни одного.</>
            : <>По запросу «{q.trim()}» совпадений нет {scopeName}. Проверьте фразу{isGlobal ? '.' : ' или расширьте охват.'}</>}
          action={
            <span style={{ display: 'flex', gap: SP.sm, flexWrap: 'wrap', justifyContent: 'center' }}>
              {!isGlobal && (
                <Button variant="secondary" size="sm" dataTestId="search-go-global" onClick={() => onScope('global')}>
                  Искать во всех проектах
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={onClearQuery}>Очистить</Button>
            </span>
          }
        />
      );
    }
    if (state.status === 'results') {
      const hiddenByFilters = state.rawCount - items.length;
      return (
        <>
          <ResultsHead
            count={items.length}
            hiddenByFilters={hiddenByFilters > 0 ? hiddenByFilters : 0}
            searchedText={searchedText}
            partial={!state.complete}
            scopeLabel={isGlobal ? 'все проекты' : (projectName ?? SCOPE_LABEL[scopeChoice].toLowerCase())}
          />
          <div role="listbox" aria-label="Результаты поиска">
            {blocksOf(items, isGlobal).map((b, i) => b.kind === 'group'
              ? <ProjectDivider key={`g:${b.name}:${i}`} name={b.name} count={b.count} />
              : (
                <ChatSearchResult
                  key={b.item.chat.id}
                  item={b.item}
                  q={q}
                  selected={b.index === activeIndex}
                  isMobile={isMobile}
                  showProject={isGlobal}
                  persona={personaOf(b.item.chat.personaId)}
                  onOpen={onOpenChat}
                  onHover={(on) => { if (on) setSelected(b.index); }}
                />
              ))}
          </div>
          {/* Частичный ответ называется честно: «больше нет» — не про этот случай */}
          {!state.complete && (
            <div style={{ padding: `${SP.sm}px ${SP.md}px`, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>
              Возможны и другие совпадения — индекс догоняет или ответ усечён потолком.
            </div>
          )}
        </>
      );
    }
    // idle: пустой ввод — обычная лента и правило запуска
    return (
      <>
        <ChatSearchEmptyHint isMobile={isMobile} />
        {renderFallback()}
      </>
    );
  })();

  return (
    <>
      <div onKeyDown={onFieldKey}>
        <ChatSearchField q={q} onQ={onQ} onClose={onClose} isMobile={isMobile} autoFocus={autoFocusField} />
      </div>
      <ChatSearchScopeSwitch value={scopeChoice} options={scopeOptions} onScope={onScope} isMobile={isMobile} />
      <div
        // Скролл выдачи сбрасывает выбранную строку к первой (макет, «Состояния»)
        onScroll={() => setSelected(0)}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', background: C.bgWhite, padding: `0 ${SP.xs}px ${SP.sm}px` }}
      >
        {content}
      </div>
    </>
  );
}
