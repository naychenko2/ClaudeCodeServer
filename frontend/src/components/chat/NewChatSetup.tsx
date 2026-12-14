import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Lock, Plus, Users } from 'lucide-react';
import type { Session, Project, ProjectTag, Persona } from '../../types';
import { api } from '../../lib/api';
import { chatFieldsErrorText } from '../../features/chat/api';
import { expiryOptionLabel } from '../../lib/expiry';
import { updateChatFields, type ChatFieldsPatch } from '../../lib/chatUpdate';
import { ownerSettingsDeniedReason } from '../../features/projects/members/participantGate';
import { showToast } from '../../lib/toast';
import { Button } from '../ui';
import { ExpiryPicker } from './ExpiryPicker';
import { DossierOptOutRow } from './DossierOptOutRow';
import { TagPickerBody } from '../TagChip';
import { PersonaPickSheet } from './PersonaPickSheet';
import { COMPANION_LOCKED_HINT } from '../CompanionSelector';
import { buildPersonaNumbers, personaLabel, personaTitleLines } from '../../lib/personaDisplay';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { C, R, SP, FS, FONT, SHADOW, GROUP_COLORS } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../ui/icons';

// Настройка будущего чата в пустом состоянии (до первого сообщения): одна строка-ссылка
// «Время жизни: … · История решений: … · Теги: …», раскрытие по клику на всю строку
// (находка 1.1 п.1 аудита: ряд карточек конкурировал с композером и быстрыми действиями —
// «два уровня» просили один). Модели и усилия здесь нет — их выбирают в композере, второй
// путь к той же настройке только дублировал его. Значения сразу пишутся в сессию.
// Инлайн-панель вместо плавающего поповера — надёжнее на мобильном.

type Panel = 'expiry' | 'dossiers' | 'tags';

// Подпись фрагмента строки — она же заголовок тоста об отказе этой настройки: человек видит
// название того, что только что трогал (тот же заголовок, что у соседних контролов:
// ExpiryButton.tsx:38 «Время жизни», DossierOptOutButton.tsx:39 «История решений»)
const PANEL_LABEL: Record<Panel, string> = {
  expiry: 'Время жизни',
  dossiers: 'История решений',
  tags: 'Теги',
};

export function NewChatSetup({ session, project, onSessionUpdated, isMobile }: {
  session: Session;
  // Только для проектных чатов — реестр тегов проекта (per-project, у чатов вне проекта тегов нет)
  project?: Project;
  onSessionUpdated?: (s: Session) => void;
  isMobile?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);

  // Реестр тегов — optimistic state поверх project.tagRegistry (тот же паттерн, что в
  // SessionList): создание тега здесь видно сразу, не дожидаясь обновления project сверху.
  const [registryOverride, setRegistryOverride] = useState<ProjectTag[] | null>(null);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс оверрайда реестра тегов при смене проекта
  useEffect(() => { setRegistryOverride(null); }, [project?.id, project?.tagRegistry]);
  const registry = registryOverride ?? project?.tagRegistry ?? [];

  // Частичное обновление полей и выбор эндпоинта по projectId — в updateChatFields.
  // Отказ — тост с текстом из общей точки разбора (chatFieldsErrorText, features/chat/api.ts:53):
  // 409 private_chat_dossiers — причина и действие (постановка S2d-6c-F), любая другая
  // ошибка — нейтральный текст, как у соседних контролов той же настройки
  // (DossierOptOutButton.tsx:35-39, ExpiryButton.tsx:37-38). Молчать это место больше
  // не может: значение не оптимистичное, при отказе тумблер просто не двигается, и без
  // текста человек не понимает, почему. Наверх уходит только ответ бэка.
  const persist = async (next: ChatFieldsPatch, p: Panel) => {
    setSaving(true);
    try {
      onSessionUpdated?.(await updateChatFields(session, next));
    } catch (e) {
      showToast(PANEL_LABEL[p], chatFieldsErrorText(e), 'info');
    } finally {
      setSaving(false);
    }
  };

  // Участник общего проекта (QA-P1G): срок и «Не сохранять решения» — настройки владельца,
  // бэк отвечает 403 owner_settings и редактору, и читателю (OwnerSettingsGate). Тот же гейт,
  // что у кнопок шапки после дельты 1 QA-P1F (ExpiryButton.tsx:36, DossierOptOutButton.tsx:34).
  // Обычный проект (без myRole) и чат вне проекта — как раньше. «Теги» вне этого гейта: в PUT сессии
  // редактору открыты name/tags (participantGate.ts:69-70). В свёрнутом виде гейт держит ту же
  // границу: строка показывает значение, но не даёт изменить его — в панели причина видима
  // текстом (title на 360 не читается, тот же приём, что у выключенного ряда персон и селектора)
  const settingsDenied = ownerSettingsDeniedReason(project);
  const sectionDenied = (p: Panel): string | null => (p === 'tags' ? null : settingsDenied);

  const pickExpiry = (minutes: number | null) => {
    if (minutes !== (session.expiresAfterMinutes ?? null)) persist({ expiresAfterMinutes: minutes }, 'expiry');
    // Панель остаётся открытой: человек пришёл настраивать, а не только срок; закрытие — клик по строке
  };

  // Теги — мультивыбор, панель после изменения не закрывается (можно отметить несколько подряд)
  const toggleTag = (name: string) => {
    const tags = session.tags ?? [];
    const has = tags.some(t => t.toLowerCase() === name.toLowerCase());
    persist({ tags: has ? tags.filter(t => t.toLowerCase() !== name.toLowerCase()) : [...tags, name] }, 'tags');
  };

  // Новый тег: в реестр проекта (цвет — следующий из палитры по кругу) и сразу на чат
  const createTag = (name: string) => {
    if (!project) return;
    const color = GROUP_COLORS[registry.length % GROUP_COLORS.length];
    const nextRegistry = [...registry, { name, order: registry.length, color }];
    setRegistryOverride(nextRegistry);
    api.projects.updateTags(project.id, nextRegistry)
      .then(p => setRegistryOverride(p.tagRegistry ?? nextRegistry))
      .catch(() => setRegistryOverride(registry));
    const tags = session.tags ?? [];
    if (!tags.some(t => t.toLowerCase() === name.toLowerCase())) {
      persist({ tags: [...tags, name] }, 'tags');
    }
  };

  // Значения свёрнутой строки — те же подписи, что носили пилюли: свёрнутое состояние
  // скрывает контролы, а не текущие настройки («История решений» и «Теги» — только у
  // проектных чатов: личные в историю не пишутся, реестр тегов per-project)
  const parts: { label: string; value: string }[] = [
    { label: PANEL_LABEL.expiry, value: expiryOptionLabel(session.expiresAfterMinutes) },
    ...(project ? [
      { label: PANEL_LABEL.dossiers, value: session.excludeFromDossiers ? 'Не сохраняются' : 'Сохраняются' },
      { label: PANEL_LABEL.tags, value: session.tags?.length ? session.tags.join(', ') : 'Без тегов' },
    ] : []),
  ];

  // Секция раскрытой панели: заголовок + контрол или причина недоступности
  const section = (p: Panel, body: React.ReactNode, first = false) => {
    const denied = sectionDenied(p);
    return (
      <div style={{ padding: '10px 12px', borderTop: first ? 'none' : `1px solid ${C.divider}` }}>
        <div style={{ fontSize: FS.xs, fontWeight: 600, color: C.textMuted, marginBottom: 6 }}>{PANEL_LABEL[p]}</div>
        {denied ? (
          <div style={{
            display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: FS.sm, color: C.textMuted,
            lineHeight: 1.4, fontFamily: FONT.sans,
          }}>
            <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{denied}</span>
          </div>
        ) : body}
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: SP.xs, marginTop: SP.md, width: '100%' }}>
      {/* Переключатель — Button с aria-expanded (самодельный <button> гайд запрещает,
          образец — строка «План выполнен» chat-plan-toggle из Ш2). «Ссылочный» вид:
          без фона и рамки карточки — строка не должна конкурировать с композером */}
      <Button
        variant="secondary"
        size="sm"
        dataTestId="chat-settings-toggle"
        ariaExpanded={expanded}
        ariaControls="chat-settings-panel"
        disabled={saving}
        onClick={() => setExpanded(e => !e)}
        style={{
          background: 'transparent', justifyContent: 'center', gap: 6, flexWrap: 'wrap',
          maxWidth: '100%', padding: isMobile ? '8px 12px' : '7px 12px',
        }}
      >
        {parts.map((part, i) => (
          <span key={part.label} style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
            {i > 0 && <span style={{ color: C.textMuted }}>·</span>}
            <span style={{ color: C.textMuted }}>{part.label}:</span>
            <span style={{
              color: C.textSecondary, maxWidth: isMobile ? 120 : 200, overflow: 'hidden',
              textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {part.value}
            </span>
          </span>
        ))}
        <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} color={C.textMuted}
          style={{ flexShrink: 0, transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
      </Button>

      {expanded && (
        <div id="chat-settings-panel" style={{
          width: isMobile ? '100%' : 380, maxWidth: '100%',
          background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
          boxShadow: SHADOW.card, textAlign: 'left',
          maxHeight: 320, overflowY: 'auto',
        }}>
          {section('expiry', <ExpiryPicker value={session.expiresAfterMinutes} onChange={pickExpiry} />, true)}
          {project && section('dossiers', <DossierOptOutRow value={!!session.excludeFromDossiers} onChange={v => persist({ excludeFromDossiers: v }, 'dossiers')} />)}
          {project && section('tags', <TagPickerBody registry={registry} selected={session.tags ?? []} onToggle={toggleTag} onCreate={createTag} />)}
          {/* Заморозка модели: после первого хода правки цепочки и уровней чат не меняют.
              В свёрнутом виде эта строка была бы третьим элементом настройки — она здесь */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px',
            borderTop: `1px solid ${C.divider}`,
            fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted,
          }}>
            <Lock size={12} strokeWidth={2} style={{ flexShrink: 0 }} />
            <span>Модель закрепится за чатом до конца разговора</span>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Ряд лиц «С кем поговорим?» (В5, screens-chat.md Г5.1) ──────────────────────────
// Новый примитив: над пустой лентой, вплотную к полю — на телефоне с клавиатурой он
// остаётся на виду (заставка уходит под неё). Порядок: руководитель (project.defaultPersonaId)
// первым, дальше последние 4 персоны по updatedAt; выбранная всегда в ряду — не вошла,
// встанет последним слотом. Не больше ПЯТИ лиц + ячейка «Ещё»: на мобиле она разворачивает
// весь список лиц прямо на месте (R-МОБ-1 — шторка поверх экрана там не нужна), на десктопе
// открывает шторку PersonaPickSheet. Ряд живёт до первого сообщения: EmptyState
// размонтируется, когда лента непуста.
//
// Гонка (конкурентность В5, доработка В5д):
// • два быстрых выбора — запросы сериализованы (chainRef): следующий тап уходит только
//   после завершения предыдущего, поэтому у чата остаётся personaId последнего по порядку
//   тапа. Параллельные запросы отдавали чат тому, чей ответ пришёл последним: при ответе
//   первого после второго onSessionUpdated возвращал personaId чата к первому тапу;
// • отметка — только по пропсу selectedPersonaId (источник истины session.personaId):
//   при отказе сервера проп не меняется, ряд показывает прежнего. Локальной «оптимистичной»
//   копии нет: вызывающий (ChatPanel.handleCompanionChange) глотает ошибку API и резолвится
//   успешно, поэтому отметка «по резолву» уезжала на непринятую персону;
// • устаревшее: тап после старта первого хода (turnStarted) запрос не отправляет вовсе —
//   сервер бы отказал, UI показывает фактического.

// Не больше пяти лиц в ряду + ячейка «Ещё» (критерий В5 c2)
const FACE_MAX = 5;

// Таймаут звена цепочки выбора: зависший запрос (HTTP-слой держит до 30 с) не должен
// блокировать очередь выбора дольше нескольких секунд — следующий тап уходит по таймауту
export const CHAIN_TIMEOUT_MS = 5000;

export function WhoToTalkRow({ personas, leaderId, selectedPersonaId, onPickPersona, onCreateGroup, turnStarted, locked, isMobile }: {
  personas: Persona[];
  // Руководитель проекта (project.defaultPersonaId) — первое лицо ряда
  leaderId?: string | null;
  // Текущий собеседник чата (session.personaId) — источник истины для отметки
  selectedPersonaId?: string;
  // Назначение собеседника (ChatPanel.handlePersonaChange): промис — ответ сервера;
  // signal — отмена по таймауту звена: звено обязано отменить сам запрос, а не только
  // отбросить ожидание, иначе HTTP-слой держит его до 30 с и отметка едет сама
  onPickPersona: (p: Persona, signal: AbortSignal) => void | Promise<void>;
  // Создание группового чата из шторки (ChatPanel.handleCreateGroup)
  onCreateGroup?: (personaIds: string[]) => void;
  // Первый ход стартовал (в ленте есть отправленное сообщение): выбор устаревает
  turnStarted?: boolean;
  // Смена собеседника закрыта по праву (W3-F1i): ряд выключен с видимой причиной
  locked?: boolean;
  // Мобильная раскладка: «Ещё» разворачивает ряд на месте, а не шторку поверх экрана
  isMobile?: boolean;
}) {
  const [sheetOpen, setSheetOpen] = useState(false);
  // Раскрытый ряд на мобиле (R-МОБ-1): те же лица ряда, но все сразу — в потоке экрана
  const [expanded, setExpanded] = useState(false);
  // Отметка — только по пропсу selectedPersonaId (источник истины session.personaId):
  // при отказе сервера проп не меняется, ряд показывает прежнего. Локальной копии нет —
  // «оптимистичная» отметка по резолву уезжала на непринятую персону (вызывающий глотает
  // ошибку API и резолвится успешно)

  // Зеркало пропа turnStarted: асинхронные продолжения читают свежее значение
  const turnRef = useRef(turnStarted === true);
  useEffect(() => { turnRef.current = turnStarted === true; }, [turnStarted]);

  // Тап в ожидании ответа сервера: на лице — спиннер, отметка — только по пропсу
  // (инвариант «отметка не едет без подтверждения» сохранён, но тап виден отозвавшимся)
  const [pickingId, setPickingId] = useState<string | null>(null);

  // Цепочка сериализации запросов выбора: каждый тап встаёт в хвост, следующий запрос
  // уходит только после завершения (успех, отказ или таймаут) предыдущего — порядок
  // тапов сохраняется и на сервере. Звено ограничено таймаутом (CHAIN_TIMEOUT_MS):
  // зависший запрос не держит очередь дольше нескольких секунд. Таймаут не только
  // отбрасывает ожидание, но и ОТМЕНЯЕТ запрос (AbortController → signal → api.request):
  // иначе на сервер улетают два POST /persona без гарантии порядка, а отметка «едет
  // сама» после таймаута (поздний onSessionUpdated). Catch в звене — страховка:
  // вызывающий (ChatPanel) гасит отказ тостом и отклоняет промис, цепочка обязана
  // жить дальше, иначе следующий тап зависнет навсегда
  const chainRef = useRef<Promise<void>>(Promise.resolve());

  // Полный порядок лиц: руководитель первым, дальше последние по updatedAt. Пантеонные
  // персоны (каталог OmO, templateKey) в ряд не входят — как у селектора композера
  // (CompanionSelector.tsx:169): собеседником их не выбирают. Это же основа раскрытого
  // на мобиле ряда («Ещё»): там показываются ВСЕ лица, а не первые пять
  const ordered = useMemo(() => {
    const pickable = personas.filter(p => !p.templateKey);
    // Лидер ищется в ПОЛНОМ списке, а не в pickable: пантеонный руководитель
    // (project.defaultPersonaId — материализованный Ом) существует, но собеседником
    // не выбирают — первый слот ряда свободен. Молчание недопустимо: почему
    // «первого лица» нет, видно в dev-консоли (тот же приём, что у catch звена)
    const leaderInList = leaderId ? personas.find(p => p.id === leaderId) : undefined;
    const leader = leaderInList && !leaderInList.templateKey ? leaderInList : undefined;
    if (leaderId && !leader) {
      console.warn(leaderInList
        ? `[who-row] руководитель проекта — пантеонная персона «${leaderInList.name}»: в ряд не входит, первый слот свободен`
        : `[who-row] руководитель проекта (id ${leaderId}) не найден среди персон: первый слот свободен`);
    }
    const recent = pickable
      .filter(p => p.id !== leader?.id)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return [...(leader ? [leader] : []), ...recent];
  }, [personas, leaderId]);

  // В ряду — первые пять лиц; выбранная попадает в ряд всегда. Раскрытие на мобиле
  // («Ещё») показывает весь список в потоке экрана — без шторки поверх
  const faces = useMemo(() => {
    if (isMobile && expanded) return ordered;
    const pickable = personas.filter(p => !p.templateKey);
    let list = ordered.slice(0, FACE_MAX);
    const selected = selectedPersonaId ? pickable.find(p => p.id === selectedPersonaId) : undefined;
    if (selected && !list.some(p => p.id === selected.id)) {
      list = [...list.slice(0, FACE_MAX - 1), selected];
    }
    return list;
  }, [ordered, personas, isMobile, expanded, selectedPersonaId]);

  // Номер внутри группы одинаковых ролей — по полному ряду, а не по срезу «первых пяти»
  const personaNumbers = useMemo(() => buildPersonaNumbers(ordered), [ordered]);

  const pick = (p: Persona) => {
    // Первый ход стартовал — выбор устарел: сервер бы отказал, запрос не уходит
    if (turnRef.current) return;
    // Выбор из раскрытого на мобиле ряда закрывает раскрытие (R-МОБ-1): человек уже
    // определился, список всех лиц больше не нужен
    if (isMobile && expanded) setExpanded(false);
    setPickingId(p.id);
    chainRef.current = chainRef.current.then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Отмена звена: по таймауту abort'им сам запрос (signal уходит в api.request),
      // а не только отбрасываем ожидание — иначе HTTP-слой держит его до 30 с
      const ac = new AbortController();
      try {
        // Ход успел стартовать, пока тап стоял в очереди, — выбор устарел, не отправляем
        if (turnRef.current) return;
        await Promise.race([
          Promise.resolve(onPickPersona(p, ac.signal)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => { ac.abort(); reject(new Error('chain-timeout')); }, CHAIN_TIMEOUT_MS);
          }),
        ]);
      } catch (e) {
        // отказ или таймаут — ряд показывает прежнего (отметка идёт от selectedPersonaId);
        // тост-ошибка на стороне вызывающего: при отмене он видит signal.aborted и
        // называет причину («Сервер не ответил — проверьте, выбран ли нужный собеседник»).
        // Отказ виден в dev-консоли: «таймаут» и «сервер отказал» — разные
        // диагностики; отмена звена — единственная причина abort сигнала, поэтому
        // signal.aborted различает их без нового типа ошибки
        if (ac.signal.aborted) {
          console.warn('[who-row] звено выбора упало по таймауту — запрос отменён:', e);
        } else {
          console.warn('[who-row] сервер отказал в выборе собеседника:', e);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        setPickingId(prev => (prev === p.id ? null : prev));
      }
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, marginTop: 6, width: '100%' }}>
      {locked ? (
        // Причина выключенного ряда — видимым текстом (на мобиле title не читается);
        // тот же приём, что у выключенного селектора в композере (CompanionSelector)
        <div style={{
          display: 'flex', alignItems: 'center', gap: 5, maxWidth: 320,
          fontSize: FS.xs, color: C.textMuted, lineHeight: 1.3, textAlign: 'center',
        }}>
          <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
          <span>{COMPANION_LOCKED_HINT}</span>
        </div>
      ) : (
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
          <span style={{ fontSize: FS.xs, fontWeight: 600, color: C.textMuted, textTransform: 'uppercase', letterSpacing: 0.4 }}>
            С кем поговорим?
          </span>
          <span style={{ fontSize: FS.xs, color: C.textMuted }}>можно сразу писать</span>
        </div>
      )}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center', maxWidth: 480 }}>
        {faces.map(p => {
          const marked = p.id === selectedPersonaId;
          const number = personaNumbers.get(p.id);
          const lines = personaTitleLines(p, number);
          return (
            <button
              key={p.id}
              type="button"
              disabled={locked}
              data-testid="who-face"
              data-persona-id={p.id}
              aria-pressed={marked}
              aria-busy={pickingId === p.id || undefined}
              title={locked ? COMPANION_LOCKED_HINT : `Поговорить с «${personaLabel(p, number)}»`}
              onClick={() => pick(p)}
              style={{
                display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
                border: 'none', background: 'none', padding: 2, width: 64,
                cursor: locked ? 'not-allowed' : 'pointer',
                ...(locked ? { opacity: 0.6 } : {}),
              }}
            >
              {/* Аватар 40 в кольце: выбранное — кольцо C.accent и галочка 16 */}
              <span style={{
                position: 'relative', borderRadius: R.full, padding: 2,
                border: `2px solid ${marked ? C.accent : 'transparent'}`,
              }}>
                <PersonaAvatar persona={p} size={40} />
                {marked && (
                  <span style={{
                    position: 'absolute', right: -2, bottom: -2, width: 16, height: 16,
                    borderRadius: R.full, background: C.accent, border: `2px solid ${C.bgCard}`,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}>
                    <Check size={10} strokeWidth={3} style={{ color: C.onAccent, display: 'block' }} />
                  </span>
                )}
                {/* Тап в ожидании ответа: спиннер поверх аватара. Отметка (галочка)
                    при этом не едет — она только по пропсу selectedPersonaId */}
                {pickingId === p.id && (
                  <span
                    data-testid="who-face-pending"
                    aria-hidden="true"
                    style={{
                      position: 'absolute', inset: 0, borderRadius: R.full,
                      background: C.bgCard, opacity: 0.8,
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}
                  >
                    <span className="tool-spinner" style={{ width: 16, height: 16, borderWidth: 2 }} />
                  </span>
                )}
              </span>
              <span style={faceNameStyle}>{lines.primary}</span>
              {lines.secondary && (
                <span style={faceNameStyle}>{lines.secondary}</span>
              )}
            </button>
          );
        })}
        {/* «Ещё»: на мобиле — разворот ряда на месте (R-МОБ-1), на десктопе — шторка в рост */}
        <button
          type="button"
          disabled={locked}
          data-testid="who-more"
          aria-expanded={isMobile ? expanded : undefined}
          title={isMobile && expanded ? 'Свернуть список' : 'Все персоны и групповой чат'}
          onClick={() => (isMobile ? setExpanded(e => !e) : setSheetOpen(true))}
          style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4,
            border: 'none', background: 'none', padding: 2, width: 64,
            cursor: locked ? 'not-allowed' : 'pointer',
            ...(locked ? { opacity: 0.6 } : {}),
          }}
        >
          <span style={{
            width: 44, height: 44, borderRadius: R.full, margin: 2,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: C.bgWhite, border: `1px dashed ${C.border}`, color: C.textMuted,
          }}>
            {isMobile && expanded
              ? <ChevronUp size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              : <Plus size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />}
          </span>
          <span style={{ fontFamily: FONT.sans, fontSize: FS.xs, color: C.textMuted }}>
            {isMobile && expanded ? 'Свернуть' : 'Ещё'}
          </span>
        </button>
      </div>
      {/* Групповой чат на мобиле: лица развёрнуты в ряд, а мультивыбор живёт в шторке —
          вход к нему отдельной строкой, чтобы раскрытие списка не теряло эту возможность */}
      {isMobile && expanded && onCreateGroup && personas.length >= 2 && (
        <Button
          variant="secondary" size="sm"
          leftIcon={<Users size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
          onClick={() => setSheetOpen(true)}
          dataTestId="who-group"
        >
          Групповой чат
        </Button>
      )}
      {sheetOpen && (
        <PersonaPickSheet
          personas={personas}
          leaderId={leaderId}
          selectedPersonaId={selectedPersonaId}
          onClose={() => setSheetOpen(false)}
          onPick={p => { pick(p); setSheetOpen(false); }}
          onCreateGroup={onCreateGroup}
        />
      )}
    </div>
  );
}

// Подпись лица под аватаром: роль сверху, имя под ней (personaTitleLines)
const faceNameStyle: React.CSSProperties = {
  fontFamily: FONT.sans, fontSize: FS.xs, color: C.textSecondary,
  maxWidth: 64, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};
