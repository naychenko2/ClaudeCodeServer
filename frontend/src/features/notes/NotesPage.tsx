import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { MessageCircle, Plus } from 'lucide-react';
import type { AuthState, NoteDetail, NoteSemanticHit, NoteSummary } from '../../types';
import { NewNoteDialog } from './NewNoteDialog';
import {
  subsystemTabValue, HubHeader, PillSwitch, C, FONT, ISLAND, R, TB, CHAT_MAX_W,
  api, useNotes, ensureNotesLoaded, existingTitleSet, bumpNotes, isFavorite, FAVORITE_TAG,
  useOnline, OfflineError, createNoteOffline,
  parseHash, navPush, navReplace, getNav,
  Button, IslandScaffold, ConfirmDialog, PageCanvas, ICON_SIZE, Chip,
  PanelZone, notesPanels, zoneOf, NOTES_KEYS, useIsMobile, useWindowWidth, useListAutoFocus,
  FLAGS, useFeature, useWikiOpenRequest, consumeOpenWikiPage, requestOpenWikiPage, useWikiTree,
  useWikiSettings, useWikiReplacementDot,
} from 'aihome_shell/kit';
import type { NavSnapshot, WikiSectionDto } from 'aihome_shell/kit';
import type { HubTabValue } from 'aihome_shell/kit';
import { NotesList } from './NotesList';
import { NoteView } from './NoteView';
import { NotesGraph, type GraphStats } from './NotesGraph';
import { GraphSettingsBody } from './graph/GraphSettingsBody';
import { useGraphSettings } from './graph/graphSettings';
import { WikiTab, defaultSectionKey } from './wiki/WikiTab';
import { WikiZonePanel } from './wiki/WikiUnifiedChrome';
import { WIKI_SUBTAB_PANEL } from './wiki/wikiTabs';
import { WikiEmpty } from './wiki/WikiEmpty';
import { resolveWikiScope, useWikiPanelScope } from './wiki/wikiPanelScope';
import { useWikiRailCounts } from './wiki/useWikiRailCounts';
import { OVERRIDE_TEXT } from './wiki/wikiLabels';
import { WikiUnifiedTree, useEnsureWikiTree } from './wiki/WikiUnifiedTree';
import { CollapseGroup, IconSearch, IconPlus, IconCalendarDay, SourceDot } from './shared';
// Поле ввода на мобиле — цель 44 и текст FS.lg (primitives.md «Инлайн-поиск»,
// «Текстовое поле»): ниже 16 iOS увеличивает страницу при фокусе
import { FIELD } from '../../lib/design';

type Mode = 'notes' | 'graph' | 'wiki';

const NO_SECTIONS: WikiSectionDto[] = [];

// --- Чипы-фильтры списка: патчат операторы (tag:/status:) в строке поиска ---

const TAGS_COLLAPSED = 8;   // тегов в свёрнутом виде (остальные — за «+N»)
const FAVORITE_TOKEN = `tag:${FAVORITE_TAG}`;   // чип «Избранное» — обычный оператор поиска

// Есть ли токен-оператор в запросе (регистронезависимо, по словам)
function hasToken(query: string, token: string): boolean {
  return query.toLowerCase().split(/\s+/).includes(token.toLowerCase());
}

// Добавить/убрать токен, сохранив остальной текст запроса. exclusivePrefix —
// взаимоисключающая группа (status:): при установке другие её токены снимаются.
function toggleToken(query: string, token: string, exclusivePrefix?: string): string {
  let parts = query.split(/\s+/).filter(Boolean);
  const had = parts.some(p => p.toLowerCase() === token.toLowerCase());
  parts = parts.filter(p => p.toLowerCase() !== token.toLowerCase());
  if (!had) {
    if (exclusivePrefix)
      parts = parts.filter(p => !p.toLowerCase().startsWith(exclusivePrefix.toLowerCase()));
    parts.push(token);
  }
  return parts.join(' ');
}

const filterCap: React.CSSProperties = {
  fontSize: 10, fontWeight: 600, letterSpacing: '.05em', textTransform: 'uppercase',
  color: C.textMuted, fontFamily: FONT.sans, marginBottom: 4,
};

// Правый сайдбар связей внутри заметки уместен только на широком экране: список
// слева + контент + связи справа. Ниже этого порога (планшет/раскладной Galaxy
// Fold развёрнут ~716px) три колонки не помещаются — связи показываем снизу под
// контентом, а список слева остаётся (десктопная раскладка, порог 699).
const NOTE_CONN_SIDEBAR_MIN = 1000;

export function NotesPage({ auth, onLogout, onHubTab }: {
  auth: AuthState;
  onLogout: () => void;
  onHubTab: (t: HubTabValue) => void;
}) {
  const isMobile = useIsMobile();
  const windowWidth = useWindowWidth();
  // «Планшет»: раскладка десктопная (список слева), но правому сайдбару связей уже
  // мало места — показываем связи под контентом заметки.
  const connectionsBelow = !isMobile && windowWidth < NOTE_CONN_SIDEBAR_MIN;
  const notes = useNotes();
  const online = useOnline();
  // Вкладка «Вики» — только при флаге llmWiki (dark launch): при выключенном флаге
  // страница заметок ровно такая, какой была — ни вкладки, ни переключателя на десктопе
  const wikiEnabled = useFeature(FLAGS.llmWiki);
  // Единая раскладка (ADR-038, F1): дерево слева, рельса и панель справа, шторки на 360;
  // только вместе с вики
  const wikiUnified = wikiEnabled;
  // Теги всех заметок по частоте — чипы-фильтры списка (клик = оператор tag: в поиске).
  // Тег избранного среди них не показываем: у него свой чип над группой фильтров.
  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of notes)
      for (const t of n.tags)
        if (t.trim().toLowerCase() !== FAVORITE_TAG) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'));
  }, [notes]);
  const favoriteCount = useMemo(() => notes.filter(n => isFavorite(n.tags)).length, [notes]);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const hasCommentRoots = notes.some(n => n.annotation && !n.annotation.isReply);
  // Режим МОБИЛЬНОЙ ветки: там панелей нет, разделами по-прежнему рулит переключатель.
  // На десктопе режим задаёт открытая панель графа (см. graphPanelOpen ниже).
  const [mobileMode, setMobileMode] = useState<Mode>('notes');
  // Десктопный режим «Вики»: граф на десктопе — панель (своего mode у него нет), поэтому
  // второй режим — отдельный флаг, а не третье значение mobileMode
  const [wikiOn, setWikiOn] = useState(false);
  // Открытая в центре страница вики — для выделения строки единого дерева (ADR-038, F2)
  const [openedWiki, setOpenedWiki] = useState<{ section: string; page: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  // Активные фильтры-операторы в запросе — бейдж на свёрнутой группе «Фильтры»
  const activeFilterCount = useMemo(
    () => query.split(/\s+/).filter(p => /^(tag|status):/i.test(p)).length,
    [query]);
  // Диалог создания: null — закрыт; поля — préfill (создание из «+» на папке)
  const [newDialog, setNewDialog] = useState<{ source?: string; folder?: string } | null>(null);
  const [mobileView, setMobileView] = useState<'list' | 'note'>('list');
  // Настройки графа подняты сюда: сайдбар в режиме «Граф» показывает и правит их
  const [graphSettings, setGraphSettings] = useGraphSettings('cc_graph_global');
  const [graphStats, setGraphStats] = useState<GraphStats | null>(null);

  // Раздел живёт на рельсе панелей: список заметок и настройки графа — две
  // отдельные панели. Ширина, сворачивание и раскладка — в состоянии зон
  // (прежние sidebarMode + общая на все разделы ширина больше не нужны).
  const { zones, close: closePanel, openIn: openPanelIn } = notesPanels.use();
  // На десктопе режим раздела определяется тем, открыта ли панель графа: она и
  // есть «вход в граф», а центр показывает то, чем сейчас управляют слева.
  const graphPanelOpen = zoneOf(zones, 'notesGraph') != null;
  // Единое дерево «заметки + вики» (ADR-038, F2): на десктопе заменяет и список заметок, и дерево
  // разделов вики. Дерево вики грузим сами — центральный WikiTab смонтирован не всегда
  const unifiedLeft = wikiUnified && !isMobile && !graphPanelOpen;
  useEnsureWikiTree(unifiedLeft);
  const wikiTree = useWikiTree();
  // Панели вики — панели зон раздела (W3): рельсу, раскладку и ширину держит стор notesPanels,
  // своего состояния открытости здесь нет. Раздел для follow — выбранный в дереве или в WikiTab,
  // до этого — по умолчанию
  const [wikiSection, setWikiSection] = useState<string | null>(null);
  const wikiPanelsOn = wikiUnified && !isMobile;
  const wikiSections = wikiTree?.sections ?? NO_SECTIONS;
  const wikiStarted = wikiTree?.initialized === true && wikiSections.length > 0;
  const wikiFollowKey = wikiSection ?? defaultSectionKey(wikiSections);
  // Числа рельсы «Здоровья» считаются по тому же разделу, что показывает панель
  const [healthScope] = useWikiPanelScope('wikiHealth');
  const healthScoped = resolveWikiScope(healthScope, { followKey: wikiFollowKey, sectionKeys: wikiSections.map(x => x.key) });
  const railCounts = useWikiRailCounts(healthScoped === 'all' ? null : healthScoped, wikiPanelsOn && wikiStarted);
  const replacementDot = useWikiReplacementDot();
  // Подсказка «Решений» на рельсе (J-F1, QA b0065470): при включённом «Применять неспорное
  // само» очередь решает судья — «вашего» убираем; при явной ручной очереди — прежний текст.
  // Снимка настроек ещё нет — режим неизвестен: нейтральная форма, лишнего запроса ради
  // подсказки рельса не поднимаем (тот же приём, что у панели «Входящих»).
  const wikiSettings = useWikiSettings();
  const inboxWaitText = wikiSettings?.autoApplyEnabled === false ? 'ждут вашего решения' : 'ждут решения';
  const railBadges = useMemo<ComponentProps<typeof PanelZone>['railBadges']>(() => {
    if (!wikiPanelsOn || !wikiStarted) return undefined;
    return {
      ...(railCounts.inbox ? { wikiInbox: { primary: railCounts.inbox, primaryTone: 'accent' as const, hint: `${railCounts.inbox} ${inboxWaitText}` } } : null),
      ...(railCounts.health ? { wikiHealth: { primary: railCounts.health, primaryTone: 'warning' as const, hint: `${railCounts.health} проблемы` } } : null),
      ...(replacementDot ? { wikiJournal: { dot: 'info' as const, hint: OVERRIDE_TEXT.dotTitle } } : null),
    };
  }, [wikiPanelsOn, wikiStarted, railCounts.inbox, railCounts.health, replacementDot, inboxWaitText]);

  // Вернуться к заметкам из любого режима: снять панель графа, вкладку «Вики» и мобильный
  // режим. Ссылка стабильна — функцию слушает эффект AI-хаба, и пересоздание
  // переподписывало бы его каждый рендер.
  const goToNotes = useCallback(() => {
    setMobileMode('notes');
    setWikiOn(false);
    closePanel('notesGraph');
  }, [closePanel]);

  // Выбор заметки открывает заметку независимо от активной вкладки: снимаем режим «Вики» —
  // десктопный флаг и мобильный режим ветки (иначе центр продолжал бы рисовать WikiTab
  // при выставленном selectedId — мёртвый клик, доработка S5d, major ревью). Стабильна
  // (без deps): её слушает эффект диплинка, пересоздание переподписывало бы его каждый рендер.
  const selectNote = useCallback((id: string) => {
    setMobileMode('notes');
    setWikiOn(false);
    setOpenedWiki(null);
    setSelectedId(id); setMobileView('note'); navPush({ screen: 'notes', note: id });
  }, []);

  useEffect(() => { void ensureNotesLoaded(); }, []);

  // Диплинк #/notes/{id}
  useEffect(() => {
    const t = parseHash();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- диплинк из хэша #/notes/{id} при монтировании
    if (t?.screen === 'notes' && t.noteId) { setSelectedId(t.noteId); setMobileView('note'); }
  }, []);

  // Back/forward браузера внутри вкладки «Заметки» — синхронизируем открытую заметку из истории
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as NavSnapshot | null;
      if (s?.screen === 'notes') {
        // История указывает на заметку — показываем заметку: снимаем режим «Вики» тем же
        // порядком, что selectNote (экран обязан совпадать с тем, на что указывает история)
        if (s.note) { setMobileMode('notes'); setWikiOn(false); }
        setSelectedId(s.note ?? null);
        setMobileView(s.note ? 'note' : 'list');
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Открытие заметки по заголовку (из [[wikilink]] в файлах/чате). Заголовок в
  // sessionStorage; ждём загрузки списка (deps: notes, selectNote) и открываем по совпадению.
  useEffect(() => {
    // Открытие заметки извне (чат/файл) — тем же selectNote: заметка открывается
    // независимо от активной вкладки, тот же инвариант
    const consume = () => {
      // По id (из графа сайдбара FileViewer) — приоритетнее
      const id = sessionStorage.getItem('cc_pending_note_id');
      if (id) { sessionStorage.removeItem('cc_pending_note_id'); selectNote(id); return; }
      const title = sessionStorage.getItem('cc_pending_note_title');
      if (!title) return;
      const n = notes.find(x => x.title.trim().toLowerCase() === title.trim().toLowerCase());
      if (n) { sessionStorage.removeItem('cc_pending_note_title'); selectNote(n.id); }
    };
    consume();
    window.addEventListener('cc-open-note', consume);
    return () => window.removeEventListener('cc-open-note', consume);
  }, [notes, selectNote]);

  // Синхронизация офлайн-заметки сменила её id (localKey/старый serverId → серверный):
  // если открыта эта заметка — переключаемся на новый id.
  useEffect(() => {
    const onRemap = (e: Event) => {
      const { from, to } = (e as CustomEvent<{ from: string[]; to: string }>).detail;
      setSelectedId(cur => (cur && from.includes(cur) ? to : cur));
    };
    window.addEventListener('cc-note-remapped', onRemap);
    return () => window.removeEventListener('cc-note-remapped', onRemap);
  }, []);

  const existingTitles = useMemo(() => existingTitleSet(notes), [notes]);

  // Поиск: точный (по заголовку/тексту/тегам, серверный) или «по смыслу» (Dify RAG).
  const [semanticAvailable, setSemanticAvailable] = useState(false);
  const [searchMode, setSearchMode] = useState<'exact' | 'semantic'>('exact');
  useEffect(() => { api.notes.caps().then(c => setSemanticAvailable(c.semantic)).catch(() => {}); }, []);

  const [results, setResults] = useState<NoteSummary[] | null>(null);
  const [semanticHits, setSemanticHits] = useState<NoteSemanticHit[] | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // AI-хаб: «Поиск по смыслу» из палитры — переключаем режим и ставим фокус в поиск
  const searchShouldFocus = useListAutoFocus();
  useEffect(() => {
    const onRun = (e: Event) => {
      if ((e as CustomEvent<{ action?: string }>).detail?.action !== 'note.semantic') return;
      goToNotes();
      if (semanticAvailable) setSearchMode('semantic');
      if (searchShouldFocus) setTimeout(() => searchInputRef.current?.focus(), 50);
    };
    window.addEventListener('cc-ai-run', onRun);
    return () => window.removeEventListener('cc-ai-run', onRun);
  }, [semanticAvailable, goToNotes, searchShouldFocus]);
  useEffect(() => {
    const q = query.trim();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- часть debounce-эффекта: очистка результатов на пустом запросе
    if (!q) { setResults(null); setSemanticHits(null); return; }
    // Офлайн — фильтруем кэшированный список локально (серверный поиск/семантика недоступны)
    if (!online) {
      const ql = q.toLowerCase();
      setResults(notes.filter(n => n.title.toLowerCase().includes(ql) || n.tags.some(t => t.toLowerCase().includes(ql))));
      setSemanticHits(null);
      return;
    }
    const t = setTimeout(() => {
      if (searchMode === 'semantic' && semanticAvailable)
        api.notes.semantic(q).then(r => setSemanticHits(r.results)).catch(() => setSemanticHits([]));
      else
        api.notes.list(undefined, q).then(setResults).catch(() => {});
    }, searchMode === 'semantic' ? 450 : 250);
    return () => clearTimeout(t);
  }, [query, searchMode, semanticAvailable, online, notes]);
  const listed = results ?? notes;
  const showSemantic = searchMode === 'semantic' && query.trim().length > 0;

  // Источники и теги для фильтров графа — из списка заметок
  const graphSources = useMemo(() => {
    const m = new Map<string, string>();
    notes.forEach(n => m.set(n.source, n.sourceLabel));
    return [...m.entries()].map(([key, label]) => ({ key, label }));
  }, [notes]);
  const graphTags = useMemo(() => {
    const s = new Set<string>();
    notes.forEach(n => n.tags.forEach(t => s.add(t)));
    return [...s].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [notes]);

  // Возврат к списку (удаление/кнопка «назад» на мобилке): снимаем выбор и
  // откатываем запись истории с note к списку (детерминированно, как в «Чатах»).
  const clearNote = () => { setSelectedId(null); setMobileView('list'); if (getNav()?.note) navReplace({ screen: 'notes' }); };

  // Клик по [[wikilink]]: найти заметку по заголовку, иначе предложить создать
  // (в два шага: диалог подтверждения → создание)
  const [wikilinkTarget, setWikilinkTarget] = useState<string | null>(null);
  const onWikilink = (target: string) => {
    const name = target.split('/').pop()!.split('#')[0].trim().toLowerCase();
    const found = notes.find(n => n.title.trim().toLowerCase() === name);
    if (found) { selectNote(found.id); return; }
    setWikilinkTarget(target);
  };
  const createFromWikilink = (target: string) => {
    setWikilinkTarget(null);
    const title = target.split('/').pop()!.split('#')[0].trim();
    const source = selectedId ? notes.find(n => n.id === selectedId)?.source ?? 'personal' : 'personal';
    void api.notes.create({ title, source })
      .then(n => { bumpNotes(); selectNote(n.id); })
      .catch(async e => {
        if (e instanceof OfflineError) {
          const localKey = await createNoteOffline({ title, source });
          bumpNotes(); selectNote(localKey);
        }
      });
  };

  // Дневниковая заметка на сегодня (get-or-create по локальной дате устройства)
  const openDaily = () => {
    const d = new Date();
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    void api.notes.daily(iso).then(n => { bumpNotes(); goToNotes(); selectNote(n.id); });
  };

  const askClaude = (note: NoteDetail) => {
    sessionStorage.setItem('cc_pending_chat_prompt', `Про мою заметку «${note.title}»:\n\n${note.content}\n\n`);
    // Событие для уже смонтированного композера + переключение на «Чаты»
    window.dispatchEvent(new Event('cc-compose-prefill'));
    onHubTab('chats');
  };

  // Управление разделом. На мобиле панелей нет, и переключатель там полный:
  // сегменты «Дерево · Граф · Вики» (макет hub.html, segNotes; Х6) — вид раздела
  // на месте, стек таба не растёт. На десктопе список и граф — панели рельсы,
  // граф не режим, поэтому десктопный переключатель — «Заметки | Вики» и только
  // при включённом флаге. listMode — показывать ли поиск и фильтры списка.
  const modeOptions: { value: Mode; label: string }[] = isMobile
    ? [
        { value: 'notes' as Mode, label: 'Дерево' },
        { value: 'graph' as Mode, label: 'Граф' },
        // в spread контекст аннотации не доходит — значения приводятся к Mode явно
        ...(wikiEnabled ? [{ value: 'wiki' as Mode, label: 'Вики' }] : []),
      ]
    : [
        { value: 'notes', label: 'Заметки' },
        ...(wikiEnabled ? [{ value: 'wiki' as Mode, label: 'Вики' }] : []),
      ];
  // Значение переключателя на десктопе: при открытой панели графа — ни один сегмент
  // (PillSwitch: value вне options не подсвечивает ничего — честная картина, «Заметки»
  // не выглядят выбранными при открытом графе)
  const switcherValue: Mode = isMobile ? mobileMode : graphPanelOpen ? 'graph' : wikiOn ? 'wiki' : 'notes';
  const switchMode = useCallback((v: Mode) => {
    if (isMobile) { setMobileMode(v); return; }
    setWikiOn(v === 'wiki');
    // Центр показывает одно: вход в «Вики» или возврат к «Заметкам» закрывает панель графа
    closePanel('notesGraph');
  }, [isMobile, closePanel]);

  // Запрос «Открыть хронику» из шапки чата (OPEN-1): страницу открывает сам WikiTab —
  // запрос живёт в сторе вики до его монтирования. Задача страницы — переключить на
  // «Вики»: при монтировании и по появлению запроса (тот же switchMode, что у клика по
  // сегменту: на десктопе он ещё и закрывает панель графа — центр показывает одно).
  // При выключенном флаге запрос снимается: вики на странице нет, и запрос не должен
  // остаться, когда флаг включится позже.
  const openWikiReq = useWikiOpenRequest();
  useEffect(() => {
    if (!openWikiReq) return;
    if (!wikiEnabled) { consumeOpenWikiPage(); return; }
    switchMode('wiki');
  }, [openWikiReq, wikiEnabled, switchMode]);
  const sidebarControls = ({ withModeSwitch, listMode }: { withModeSwitch: boolean; listMode: boolean }) => (
    <div style={{ padding: '10px 10px 9px', borderBottom: `1px solid ${C.border}`, display: 'flex', flexDirection: 'column', gap: 8, flex: 'none' }}>
      {withModeSwitch && (
        <PillSwitch<Mode>
          fill
          isMobile={isMobile}
          value={switcherValue} onChange={switchMode}
          options={modeOptions}
        />
      )}
      {listMode && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.md, height: isMobile ? FIELD.heightMobile : 30, padding: '0 8px', color: C.textMuted }}>
          <IconSearch />
          {/* Само поле — то, что получает фокус по тапу — занимает всю высоту рамки:
              alignSelf stretch, внутри рамки 44 поле ≥ 40. Без растяжения собственный
              бокс поля равен высоте контента (23 px при шрифте 16), и рамка 44
              тач-цель не поднимала (вердикт 1a5a0e5a, п.2) */}
          <input
            type="search"
            autoComplete="off"
            ref={searchInputRef}
            value={query} onChange={e => setQuery(e.target.value)}
            placeholder="Поиск…"
            title="Операторы: tag:идея source:Личный"
            style={{ flex: 1, minWidth: 0, alignSelf: 'stretch', border: 'none', outline: 'none', background: 'transparent', fontFamily: FONT.sans, fontSize: isMobile ? FIELD.fontSizeMobile : 12.5, color: C.textHeading }}
          />
          {semanticAvailable && (
            <button
              onClick={() => setSearchMode(m => m === 'exact' ? 'semantic' : 'exact')}
              title={searchMode === 'semantic' ? 'Поиск по смыслу (семантический) — включён' : 'Точный поиск по тексту — включён; клик = по смыслу'}
              style={{
                fontSize: 10, fontWeight: 600, border: 'none', borderRadius: 5, padding: '3px 6px',
                cursor: 'pointer', fontFamily: FONT.sans, flex: 'none',
                background: searchMode === 'semantic' ? C.accent : C.bgSelected,
                color: searchMode === 'semantic' ? C.onAccent : C.textMuted,
              }}>смысл</button>
          )}
        </div>
      )}
      {/* Избранное — тот же оператор tag:, но чип вынесен из свёрнутой группы фильтров:
          ради одного клика фича и делалась, за раскрытием «Фильтров» она бы потерялась */}
      {listMode && favoriteCount > 0 && (
        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
          <Chip
            variant="toggle" large={isMobile} minHeight={isMobile ? 40 : undefined}
            selected={hasToken(query, FAVORITE_TOKEN)}
            onClick={() => setQuery(toggleToken(query, FAVORITE_TOKEN))}
          >
            ★ Избранное · {favoriteCount}
          </Chip>
        </div>
      )}
      {/* Фильтры списка — свёрнутая группа (бейдж показывает активные, когда закрыта).
          Чипы патчат операторы в строке поиска, текст запроса сохраняется.
          «Теги» — по всем заметкам; «Комментарии» — только заметки-комментарии к документам */}
      {listMode && (allTags.length > 0 || hasCommentRoots) && (
        <CollapseGroup
          defaultOpen={false}
          title={<span style={{ fontSize: 12, fontWeight: 500 }}>Фильтры</span>}
          tail={activeFilterCount > 0 ? (
            <span style={{
              fontSize: 10.5, fontWeight: 700, color: C.onAccent, background: C.accent,
              borderRadius: 9, padding: '0 6px', flexShrink: 0,
            }}>{activeFilterCount}</span>
          ) : undefined}
        >
          {allTags.length > 0 && (
            <div style={{ marginBottom: 8 }}>
              <div style={filterCap}>Теги</div>
              <div style={{
                display: 'flex', gap: 5, flexWrap: 'wrap',
                // Тегов может быть очень много: раскрытый список живёт в своей
                // скролл-области, а не растягивает сайдбар
                ...(tagsExpanded ? { maxHeight: 150, overflowY: 'auto' as const } : {}),
              }}>
                {(tagsExpanded ? allTags : allTags.slice(0, TAGS_COLLAPSED)).map(([tag, count]) => {
                  const token = `tag:${tag}`;
                  return (
                    <Chip key={tag} variant="toggle" maxW="100%" large={isMobile} minHeight={isMobile ? 40 : undefined}
                      selected={hasToken(query, token)}
                      onClick={() => setQuery(toggleToken(query, token))}
                    >
                      #{tag} · {count}
                    </Chip>
                  );
                })}
                {allTags.length > TAGS_COLLAPSED && (
                  <Chip variant="toggle" selected={false} large={isMobile} minHeight={isMobile ? 40 : undefined}
                    onClick={() => setTagsExpanded(v => !v)}
                  >
                    {tagsExpanded ? 'Свернуть' : `+${allTags.length - TAGS_COLLAPSED}`}
                  </Chip>
                )}
              </div>
            </div>
          )}
          {hasCommentRoots && (
            <div>
              <div style={filterCap}>
                <MessageCircle size={10} strokeWidth={2.5} style={{ verticalAlign: -1, marginRight: 4 }} />
                Комментарии к документам
              </div>
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {([
                  ['status:open', 'Открытые', notes.filter(n => n.annotation && !n.annotation.isReply && n.annotation.status === 'open').length],
                  ['status:resolved', 'Решённые', notes.filter(n => n.annotation && !n.annotation.isReply && n.annotation.status === 'resolved').length],
                  ['status:orphaned', 'Сироты', null],
                ] as const).map(([token, label, count]) => (
                  <Chip key={token} variant="toggle" large={isMobile} minHeight={isMobile ? 40 : undefined}
                    selected={hasToken(query, token)}
                    onClick={() => setQuery(toggleToken(query, token, 'status:'))}
                  >
                    {count != null && count > 0 ? `${label} · ${count}` : label}
                  </Chip>
                ))}
              </div>
            </div>
          )}
        </CollapseGroup>
      )}
      {/* Тач-цели на мобиле — не меньше TB.iconHitMobile (40 px): высота обеих кнопок,
          ширина — иконочной («Дневниковая заметка»): без подписи её ширина держится
          только на паддингах. На десктопе размеры те же, что и были */}
      <div style={{ display: 'flex', gap: 6 }}>
        <button onClick={() => setNewDialog({})}
          style={{ ...newBtn, flex: 1, justifyContent: 'center', ...(isMobile ? { minHeight: TB.iconHitMobile } : {}) }}>
          <IconPlus />Новая
        </button>
        <button onClick={openDaily} title="Дневниковая заметка на сегодня"
          style={{ ...newBtn, background: 'transparent', color: C.textSecondary, border: `1px solid ${C.border}`,
            ...(isMobile ? { minWidth: TB.iconHitMobile, minHeight: TB.iconHitMobile, justifyContent: 'center' } : {}) }}>
          <IconCalendarDay />
        </button>
      </div>
    </div>
  );

  // Сайдбар в режиме «Граф»: статистика + полный набор настроек (фильтры, группы,
  // отображение, силы). Настройки — из поднятого сюда состояния graphSettings.
  const graphSidebar = (
    <div style={{ padding: '10px 12px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 10, fontSize: 12, color: C.textSecondary }}>
        {graphStats ? (
          <>
            <span style={{ fontWeight: 600, color: C.textPrimary }}>{graphStats.shown}</span>
            <span>{graphStats.shown === graphStats.total ? 'заметок' : `из ${graphStats.total}`}</span>
            <span style={{ color: C.textMuted }}>· {graphStats.edges} связей</span>
          </>
        ) : <span style={{ color: C.textMuted }}>Граф связей</span>}
      </div>
      <GraphSettingsBody
        settings={graphSettings}
        onChange={setGraphSettings}
        sources={graphSources}
        tags={graphTags}
        localMode={false}
      />
      <div style={{ fontSize: 10.5, color: C.textMuted, lineHeight: 1.6, marginTop: 14, paddingTop: 12, borderTop: `1px solid ${C.border}` }}>
        Колесо/щипок — зум, тяни узел — сдвинуть, двойной клик по фону — показать весь граф. Наведи на узел — подсветятся соседи.
      </div>
    </div>
  );

  // --- Содержимое режима «Заметки» ---
  const listPane = showSemantic
    ? <SemanticResults hits={semanticHits} selectedId={selectedId} onSelect={selectNote} />
    : <NotesList notes={listed} selectedId={selectedId} onSelect={selectNote} isMobile={isMobile}
        filtered={results !== null}
        // При поиске дерево сменяется плоским списком «заметка · папка»
        // (макет hub.html#notes, screens-hub.md) — только на мобиле
        flatWhenFiltered={isMobile}
        onMoved={(oldId, newId) => { if (selectedId === oldId) { setSelectedId(newId); navReplace({ screen: 'notes', note: newId }); } }}
        onCreateInFolder={(source, folder) => setNewDialog({ source, folder })}
        onDeleted={ids => { if (selectedId && ids.includes(selectedId)) clearNote(); }}
        onIdsRemapped={map => {
          const hit = selectedId && map.find(m => m.oldId === selectedId);
          if (hit) { setSelectedId(hit.newId); navReplace({ screen: 'notes', note: hit.newId }); }
        }} />;

  // Мобильный сайдбар: управление сверху с переключателем, ниже — список или
  // настройки графа (панелей на мобиле нет — там всё те же два режима)
  const sidebar = (
    <>
      {sidebarControls({ withModeSwitch: true, listMode: mobileMode === 'notes' })}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {mobileMode === 'notes' ? listPane : graphSidebar}
      </div>
    </>
  );

  // Панели рельсы: «Заметки» (поиск, фильтры, список) и «Граф» (статистика и
  // настройки карты связей). Заголовок каждой рисует PanelShell.
  const zonePanels = {
    notesList: unifiedLeft ? (
      // Единая раскладка: одно дерево — заметки и страницы вики вперемешку, переключателя
      // режимов нет; страница вики открывается в центре запросом в стор вики
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
        {sidebarControls({ withModeSwitch: false, listMode: true })}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <WikiUnifiedTree
            sections={wikiTree?.sections ?? NO_SECTIONS} notes={listed} query={query}
            selectedNoteId={wikiOn ? null : selectedId} selectedPage={wikiOn ? openedWiki : null}
            // Чип панелей вики идёт за разделом выбранной заметки; у узла «Другие заметки» ключа
            // нет (null) — раздел чипа не меняется
            onSelectNote={(id, sectionKey) => { if (sectionKey) setWikiSection(sectionKey); selectNote(id); }}
            onOpenPage={(section, page) => {
              setOpenedWiki({ section, page });
              requestOpenWikiPage({ section, path: page });
            }}
          />
        </div>
      </div>
    ) : (
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgWhite }}>
        {sidebarControls({ withModeSwitch: wikiEnabled && !wikiPanelsOn, listMode: true })}
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>{listPane}</div>
      </div>
    ),
    notesGraph: (
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', background: C.bgWhite }}>
        {graphSidebar}
      </div>
    ),
    // Панели вики: без флага и на мобиле контента нет (null) — набор allowedKeys при этом
    // статичный, а сохранённая раскладка (открытая панель) переживает выключение флага
    ...Object.fromEntries((['inbox', 'journal', 'health', 'settings'] as const).map(tab => [
      WIKI_SUBTAB_PANEL[tab],
      wikiPanelsOn
        ? <WikiZonePanel tab={tab} followKey={wikiFollowKey} sections={wikiSections} started={wikiStarted} />
        : null,
    ])),
  };

  // Центральная зона: заметка/пустое состояние или граф. Десктоп (hero-стиль
  // «как календарь и чаты»): центр без общего острова — заметка сама рисует
  // заголовок на холсте + тело-остров; граф оборачивается в остров здесь.
  // Что показывать в центре: на мобиле — выбранный режим, на десктопе — граф, пока
  // открыта его панель (она и есть вход в карту связей), иначе «Вики», если включён
  // десктопный режим вкладки
  const mode: Mode = isMobile ? mobileMode : (graphPanelOpen ? 'graph' : wikiOn ? 'wiki' : 'notes');
  const centerPane = mode === 'wiki'
    ? <WikiTab unified={wikiUnified} onSectionChange={setWikiSection}
        // На 360 шторка показывает то же единое дерево, что левая зона десктопа; поиск и фильтры — над ним
        drawerTree={wikiUnified && isMobile ? close => (
          <>
            {sidebarControls({ withModeSwitch: false, listMode: true })}
            <WikiUnifiedTree
              sections={wikiTree?.sections ?? NO_SECTIONS} notes={listed} query={query}
              selectedNoteId={null} selectedPage={openedWiki}
              onSelectNote={selectNote}
              onOpenPage={(section, page) => {
                setOpenedWiki({ section, page });
                requestOpenWikiPage({ section, path: page });
                close();
              }}
            />
          </>
        ) : undefined} />
    : mode === 'graph'
    ? <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden',
        ...(!isMobile ? { background: C.bgMain, border: `1px solid ${ISLAND.border}`, borderRadius: ISLAND.radius, boxShadow: ISLAND.shadow } : {}) }}>
        <NotesGraph selectedId={selectedId} onSelectNode={id => { goToNotes(); selectNote(id); }}
          maxNodes={isMobile ? 40 : undefined}
          // На телефоне граф только смотрится и открывает заметки: без
          // перетаскивания узлов и щипка (screens-hub.md, строка «graph»)
          viewOnly={isMobile}
          settings={graphSettings} onSettingsChange={setGraphSettings}
          hidePanel={false} onStats={setGraphStats} />
      </div>
    : selectedId
      ? <NoteView key={selectedId} noteId={selectedId} existingTitles={existingTitles} onWikilink={onWikilink}
          onAskClaude={askClaude} onSelectNote={selectNote} onTag={setQuery} isMobile={isMobile}
          connectionsBelow={connectionsBelow}
          onBack={isMobile ? clearNote : undefined}
          hero={!isMobile}
          onDeleted={clearNote} />
      // Приветствие раздела — в стиле хаба «Персон»: заголовок как у Календаря,
      // кнопка создания — справа от него, общим Button (как «Проект» и «Задача»)
      : wikiPanelsOn && wikiTree?.initialized === false
      // Ничего не выбрано и вики пуста: вместо приветствия «Заметок» — пояснение, что вики наполнится сама
      ? <WikiEmpty onOpenSettings={() => openPanelIn('right', 'wikiSettings')} />
      : <div style={{ height: '100%', overflowY: 'auto' }}>
          {/* Ширина колонки — как у центра раздела «Проекты» (CHAT_MAX_W) */}
          <div style={{ maxWidth: CHAT_MAX_W, margin: '0 auto', padding: '28px 32px 60px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
              <div style={{ flex: 1, minWidth: 0, fontFamily: FONT.serif, fontSize: 28, fontWeight: 500, color: C.textHeading, lineHeight: 1.28, letterSpacing: '-0.01em' }}>
                Заметки
              </div>
              <Button variant="primary" size="md" glow onClick={() => setNewDialog({})}
                leftIcon={<Plus size={ICON_SIZE.sm} strokeWidth={2} />}>
                Заметка
              </Button>
            </div>
            <div style={{ fontSize: 14, color: C.textMuted, lineHeight: 1.65, maxWidth: 560 }}>
              Записывай мысли, планы и итоги разговоров. Заметки можно связывать между собой,
              находить поиском и смотреть на карте связей. {notes.length
                ? 'Выбери заметку слева или создай новую.'
                : 'Создай первую — или попроси ассистента законспектировать разговор прямо в заметку.'}
            </div>
          </div>
        </div>;

  const body = isMobile ? (
    // Мобайл: один экран за раз — сайдбар (список/фильтры) ↔ граф ↔ «Вики» ↔ заметка
    mode === 'graph' || mode === 'wiki'
      ? <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: C.bgPanel }}>
          {sidebarControls({ withModeSwitch: true, listMode: false })}
          <div style={{ flex: 1, minHeight: 0, background: C.bgMain }}>{centerPane}</div>
        </div>
      : (mobileView === 'list' || !selectedId)
        ? <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: C.bgPanel }}>{sidebar}</div>
        // Возврат к списку — стрелкой/заголовком в тулбаре заметки (onBack), как у файлов
        : <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>{centerPane}</div>
  ) : (
    // Десктоп: рельса панелей по краям | центр на холсте (hero-стиль: заметка сама
    // рисует заголовок на холсте + тело-остров, граф — остров). Сворачивание,
    // ширина и перенос панели между сторонами — механика зон, своего сайдбара и
    // гамбургера разделу больше не нужно.
    <IslandScaffold
      left={<PanelZone side="left" panelStack={notesPanels} allowedKeys={NOTES_KEYS} panels={zonePanels} />}
      right={<PanelZone side="right" panelStack={notesPanels} allowedKeys={NOTES_KEYS} panels={zonePanels}
        hat={wikiPanelsOn ? 'Вики' : undefined} hatTitle={wikiPanelsOn ? 'Панели вики' : undefined} railBadges={railBadges} />}
      centerBare
      // Компенсация перекоса зон — только для приветствия: у него колонка
      // фиксированной ширины, и без компенсации оно уезжает вслед за центром, стоит
      // открыть панель с одной стороны. Заметка и граф резиновые (тянутся на всю
      // колонку) — им компенсировать нечего, ширина не передаётся
      centerContentWidth={mode === 'notes' && !selectedId ? CHAT_MAX_W : undefined}
      center={<div style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{centerPane}</div>}
    />
  );

  return (
    <PageCanvas>
      <HubHeader value={subsystemTabValue('notes')} onTab={onHubTab} auth={auth} onLogout={onLogout} />
      <div style={{ flex: 1, minHeight: 0 }}>
        {body}
      </div>
      {newDialog && <NewNoteDialog defaults={newDialog} onClose={() => setNewDialog(null)} onCreated={id => { setNewDialog(null); bumpNotes(); selectNote(id); }} />}
      {wikilinkTarget && (
        <ConfirmDialog
          title="Создать заметку?"
          subtitle={<>Заметки «<strong style={{ color: C.textPrimary, fontWeight: 600 }}>{wikilinkTarget}</strong>» ещё нет.</>}
          confirmLabel="Создать"
          onConfirm={() => createFromWikilink(wikilinkTarget)}
          onCancel={() => setWikilinkTarget(null)}
        />
      )}
    </PageCanvas>
  );
}

const newBtn: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 5, background: C.accent, color: C.onAccent,
  border: 'none', borderRadius: R.md, padding: '7px 12px', fontSize: 13, fontWeight: 500,
  cursor: 'pointer', fontFamily: FONT.sans, flex: 'none',
};

// Результаты семантического поиска: заметка + score + сниппет чанка
function SemanticResults({ hits, selectedId, onSelect }: {
  hits: NoteSemanticHit[] | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  if (hits === null)
    return <div style={{ padding: '20px 12px', color: C.textMuted, fontSize: 13, fontFamily: FONT.sans }}>Ищу по смыслу…</div>;
  if (hits.length === 0)
    return <div style={{ padding: '20px 12px', color: C.textMuted, fontSize: 13, fontFamily: FONT.sans }}>Ничего близкого не нашлось</div>;
  return (
    <div style={{ padding: '8px 8px 20px' }}>
      {hits.map(h => (
        <button key={h.id} onClick={() => onSelect(h.id)}
          style={{
            width: '100%', textAlign: 'left', border: 'none', cursor: 'pointer',
            padding: '7px 8px', borderRadius: R.md, fontFamily: FONT.sans, marginBottom: 2,
            background: h.id === selectedId ? C.accentMuted : 'transparent',
          }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <SourceDot source={h.source} size={7} />
            <span style={{ flex: 1, fontSize: 12.5, fontWeight: 500, color: C.textPrimary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{h.title}</span>
            <span style={{ fontSize: 10, fontFamily: FONT.mono, color: C.accent }}>{Math.round(h.score * 100)}%</span>
          </span>
          <span style={{ display: 'block', fontSize: 11, color: C.textMuted, marginTop: 2, lineHeight: 1.4,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.snippet}</span>
        </button>
      ))}
    </div>
  );
}

