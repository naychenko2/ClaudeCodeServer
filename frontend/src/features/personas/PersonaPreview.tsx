import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Book, CheckSquare, ChevronRight, Layers, MessageSquare, PowerOff, Volume2, Zap } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button, IconButton } from '../../components/ui';
import type { Persona, PersonaBinding, PersonaMemoryEntry, Session, TtsVoiceInfo } from '../../types';
import { api } from '../../lib/api';
import { previewVoice, isSpeaking, VoicePreviewError } from '../../lib/tts';
import { C, FONT, FS, R, SP, TB } from '../../lib/design';
import { modelLabel, modelProvider, useModelLabel } from '../../lib/models';
import { effortLabel } from '../../lib/effort';
import { effortSourceLabel, tierOriginText, usePreview } from '../../lib/presets';
import { ensureTasksLoaded, useTasks } from '../../lib/tasks';
import { useContainerWidth } from '../../hooks/useContainerWidth';
import { specialtyLabel, specialtyOf, useSpecialtyCatalog } from '../../lib/specialties';
import { relativeTime } from '../projects/projectUtil';
import { SectionLabel } from '../tasks/bits';
import { PersonaAvatar } from './PersonaAvatar';
import { PlayingBars } from './PlayingBars';
import { bindingsCounter } from './bindingMeta';
import { useBindingLabels } from './useBindingLabels';
import { PersonaActivityFeed } from './PersonaActivityFeed';
import { usePersonasActivity } from './personasActivity';
import { isGlobalPersona, zoneLabel as personaZoneLabel } from '../../lib/personaZone';

// Режим «Обзор» студии персоны: read-only визитка со сводкой — кто это,
// как настроена (модель/возможности/память), её характер и недавние разговоры.
// Редактирование живёт в соседнем виде «Профиль» (PersonaForm), сюда не входит.
// Развёрнутых превью соседних вкладок здесь нет — вместо них блок «Разделы персоны»:
// карточка-навигатор со счётчиком ведёт в саму вкладку (F11).

// Порог раскладки контентной зоны — по ширине КОНТЕЙНЕРА: 380 (визитка) + 28 (зазор)
// + 300 (лента) = 708. Уже — колонки переносятся, лента встаёт под визитку и получает
// потолок прокрутки, иначе выдавливает характер и правила за экран.
const STACK_W = 708;
const STACKED_FEED_MAX_H = 280;

// Подписи возможностей персоны (ключи как в PersonaForm.TOOL_OPTIONS)
const TOOL_TITLES: Record<string, string> = {
  tasks: 'Задачи',
  notes: 'Заметки',
  web: 'Веб',
};

// Метаданные триггеров/действий — общие с вкладкой «Проактивность» (./automationMeta)

// Порог, после которого длинный характер сворачивается с «Показать полностью»
const CHARACTER_CLAMP_CHARS = 420;
const CHARACTER_CLAMP_LINES = 7;
const CHARACTER_COLLAPSED_MAX = 176; // px ≈ 7 строк при line-height 1.6 / 14.5px

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

export function PersonaPreview({ persona, accent, zoneLabel, onOpenSession, onTalk, talking, onEditProfile, onOpenKnowledge, onOpenTasks, onOpenAutomation, onOpenMemory, onOpenSpecialties, isMobile }: {
  persona: Persona;
  // Цвет персоны (уже разрезолвленный из палитры) — тот же, что в тулбаре
  accent: string;
  // Зона персоны для чипа «Зона» («Глобальная» / «Проект · Название»); родитель знает
  // имя проекта, здесь списка проектов нет
  zoneLabel?: string;
  // Открыть существующий чат персоны (навигация — у родителя: хаб или проект)
  onOpenSession: (s: Session) => void;
  // Начать новый разговор (та же кнопка, что «Поговорить» в тулбаре). Возврат —
  // промис создания чата: по его концу снимается блокировка от двойного тапа.
  // onTalk не задан — кнопок начала чата нет вовсе (гейт по роли, W3-F1c: читателю
  // чат с персоной откажет бэк, фронт не обещает).
  onTalk?: () => void | Promise<void>;
  talking?: boolean;
  // Перейти в вид «Профиль» (подсказка при пустом характере)
  onEditProfile?: () => void;
  // Перейти во вкладку «Знания» (секция привязок, фича persona-bindings)
  onOpenKnowledge?: () => void;
  // Перейти во вкладку «Задачи» (поручения персоне-исполнителю)
  onOpenTasks?: () => void;
  // Перейти во вкладку «Проактивность» (правила автоматизации)
  onOpenAutomation?: () => void;
  // Перейти во вкладку «Память» (долгая память персоны)
  onOpenMemory?: () => void;
  // Перейти на экран «Специальности» (мостик T9 — «Специальность: … →»)
  onOpenSpecialties?: () => void;
  isMobile?: boolean;
}) {
  // Двойной тап «Написать» — один чат (Х7, конкурентность): блокировка по ref, а не
  // по пропсу talking — второй тап приходит раньше первого рендера с talking=true,
  // и состояние его бы не поймало. Снимаем по концу промиса старта чата.
  const talkInFlight = useRef(false);
  const handleTalk = () => {
    if (talkInFlight.current) return;
    talkInFlight.current = true;
    const release = () => { talkInFlight.current = false; };
    try {
      const r = onTalk?.();
      if (r && typeof (r as Promise<void>).then === 'function') {
        (r as Promise<void>).then(release, release);
      } else {
        release();
      }
    } catch {
      release();
    }
  };
  const modelName = useModelLabel(persona.model);
  // Явно заданные модели персоны на локальном провайдере: там флаг «Облегчённый контекст»
  // не действует (ADR-042) — профиль применяется всегда
  const personaLocalModel = [persona.model, persona.tierStrong, persona.tierMedium, persona.tierWeak]
    .some(m => !!m && modelProvider(m).startsWith('local'));

  // Каталог специальностей — имя роли для подстроки источника усилия (мостик ниже
  // пользуется тем же каталогом)
  const specialtyCatalog = useSpecialtyCatalog();

  // Пара «модель · усилие» и источник усилия (Ш6, макет tier-effort-cell-v1): из
  // серверного резолва места chat-persona — клиент ячейки персоны не пересчитывает.
  // Пока превью грузится (или запрос не удался), показывается модель персоны.
  const personaPreview = usePreview({ kind: 'persona', personaId: persona.id });

  // Лента «Активность» — та же, что в хабе персон, но для одной этой персоны;
  // справа на десктопе (см. PersonasHub). На мобиле не грузим (пустой массив —
  // usePersonasActivity короткое замыкание без сети), там остаётся «Недавние разговоры» ниже.
  const [activityExpanded, setActivityExpanded] = useState(false);
  const { items: activityItems, loading: activityLoading } = usePersonasActivity(isMobile ? [] : [persona]);

  // Сводка задач персоны-исполнителя (реальные задачи из общего стора)
  const allTasks = useTasks();
  useEffect(() => { void ensureTasksLoaded(); }, []);
  const taskCounts = useMemo(() => {
    const mine = allTasks.filter(t => t.personaId === persona.id);
    return { total: mine.length, active: mine.filter(t => t.status === 'inProgress').length };
  }, [allTasks, persona.id]);

  // Привязки «Знания и правила»; тихий fail → пусто
  const [bindings, setBindings] = useState<PersonaBinding[] | null>(null);
  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка привязок персоны
    setBindings(null);
    api.personas.bindings(persona.id)
      .then(list => { if (alive) setBindings(list); })
      .catch(() => { if (alive) setBindings([]); });
    return () => { alive = false; };
  }, [persona.id]);
  const bindingLabelOf = useBindingLabels(bindings);

  // Недавние разговоры: best-effort, тихий fail → пустой список
  const [chats, setChats] = useState<Session[] | null>(null);
  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка недавних чатов персоны
    setChats(null);
    api.personas.chats(persona.id)
      .then(list => { if (alive) setChats([...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))); })
      .catch(() => { if (alive) setChats([]); });
    return () => { alive = false; };
  }, [persona.id]);

  // Сводка памяти — только когда память включена (иначе не запрашиваем)
  const [memory, setMemory] = useState<PersonaMemoryEntry[] | null>(null);
  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка сводки памяти персоны
    setMemory(null);
    if (!persona.memoryEnabled) return;
    api.personas.memory(persona.id)
      .then(list => { if (alive) setMemory(list); })
      .catch(() => { if (alive) setMemory([]); });
    return () => { alive = false; };
  }, [persona.id, persona.memoryEnabled]);

  // === Голос персоны: подпись из каталога + прослушивание без захода в профиль ===
  // Каталог нужен только за human-подписью (ключ вроде madi_ru человеку не говорит ничего)
  // и флагом «синтез настроен»; тихий fail оставляет подпись сырым ключом.
  const [voiceCatalog, setVoiceCatalog] = useState<TtsVoiceInfo[] | null>(null);
  const [ttsConfigured, setTtsConfigured] = useState(true);
  const [voicePlaying, setVoicePlaying] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    // Флаг — на каждом монтировании: в dev React прогоняет эффекты дважды, и второй
    // экземпляр без этого считал бы себя мёртвым и выбрасывал полученный каталог
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    void (async () => {
      try {
        const res = await api.tts.voices();
        if (!alive.current) return;
        setVoiceCatalog(res.voices);
        setTtsConfigured(res.configured);
      } catch { /* подпись останется ключом — не повод ронять карточку */ }
    })();
  }, []);

  // Тот же путь примерки, что в пикере голоса: без фолбэка на голос браузера (он был бы
  // ложью — человек решил бы, что персона так и звучит) и с гейтом на идущую озвучку хода
  const listenVoice = async () => {
    if (voicePlaying) return; // нажатие — оплаченный запрос, очередь тут ни к чему
    if (isSpeaking()) { setVoiceError('Идёт озвучка ответа — дождитесь конца или остановите её'); return; }
    setVoiceError(null);
    setVoicePlaying(true);
    try {
      const v = persona.voice;
      await previewVoice(v?.voice ?? '', v?.role, v?.voice ? v.speed ?? undefined : undefined);
    } catch (e) {
      if (alive.current) setVoiceError(e instanceof VoicePreviewError ? e.message : 'Не удалось послушать голос');
    } finally {
      if (alive.current) setVoicePlaying(false);
    }
  };

  // Раскрытие длинного характера
  const [expanded, setExpanded] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс раскрытия характера при смене персоны
  useEffect(() => { setExpanded(false); }, [persona.id]);
  // Раскрытие длинной инструкции роли (в секции «Правила»)
  const [instrOpen, setInstrOpen] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс раскрытия инструкции роли при смене персоны
  useEffect(() => { setInstrOpen(false); }, [persona.id]);

  // Характер: слот контракта (P1), для legacy-персон — старый единый systemPrompt
  const character = (persona.contract?.character ?? persona.systemPrompt ?? '').trim();
  const characterLong = character.length > CHARACTER_CLAMP_CHARS
    || character.split('\n').length > CHARACTER_CLAMP_LINES;

  // Подпись возможностей: полный набор/пусто у tools=null — «Задачи · Заметки · Веб»
  const toolKeys = persona.tools ?? Object.keys(TOOL_TITLES);
  const toolsText = toolKeys.length === 0
    ? 'Только чат'
    : Object.keys(TOOL_TITLES).filter(k => toolKeys.includes(k)).map(k => TOOL_TITLES[k]).join(' · ');

  // Подпись памяти для карточки-навигатора считается на месте (см. sections ниже)

  const shownChats = (chats ?? []).slice(0, 5);
  const moreChats = (chats?.length ?? 0) - shownChats.length;

  // === Hero: идентичность ===
  // Мобильный профиль (screens-hub.md, строка persona): аватар 72, имя PT Serif,
  // роль под ним — без большого портрета и без акцентной роли главной строкой.
  // Десктоп не меняется: роль — serif-заголовок цвета персоны, имя под ней.
  const hero = (
    <div style={{ display: 'flex', gap: 18, alignItems: isMobile ? 'center' : 'flex-start', flexDirection: isMobile ? 'column' : 'row' }}>
      <div style={{ flexShrink: 0, alignSelf: isMobile ? 'center' : 'flex-start' }}>
        <PersonaAvatar persona={persona} size={isMobile ? 72 : 80} />
      </div>
      {isMobile ? (
        <div style={{
          flex: 1, minWidth: 0, width: '100%',
          display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center', textAlign: 'center',
        }}>
          <div style={{
            fontFamily: FONT.serif, fontSize: 20, fontWeight: 600,
            color: C.textHeading, lineHeight: 1.25, letterSpacing: '-0.01em', overflowWrap: 'break-word',
          }}>
            {persona.name}
          </div>
          {(persona.role?.trim() || persona.description?.trim()) && (
            <div style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
              {[persona.role?.trim(), persona.description?.trim()].filter(Boolean).join(' · ')}
            </div>
          )}
          <div style={{ fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans }}>@{persona.handle}</div>
        </div>
      ) : (
        <div style={{
          flex: 1, minWidth: 0,
          display: 'flex', flexDirection: 'column', gap: 6,
        }}>
          <div style={{
            fontFamily: FONT.serif, fontSize: 26, fontWeight: 600,
            color: accent, lineHeight: 1.25, letterSpacing: '-0.01em', overflowWrap: 'break-word',
          }}>
            {persona.role?.trim() || persona.name}
          </div>
          <div style={{
            display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', minWidth: 0,
          }}>
            {persona.role?.trim() && (
              <span style={{ fontSize: 15, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans }}>
                {persona.name}
              </span>
            )}
            <span style={{ fontSize: 12.5, color: C.textMuted, fontFamily: FONT.sans }}>@{persona.handle}</span>
          </div>
          {persona.description?.trim() && (
            <div style={{ fontSize: 13.5, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
              {persona.description}
            </div>
          )}
        </div>
      )}
    </div>
  );

  // === Приветствие — как первая реплика персоны (бабл с мини-аватаром) ===
  const greeting = persona.greeting?.trim() ? (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginTop: 18 }}>
      <PersonaAvatar persona={persona} size={26} />
      <div style={{
        background: `${accent}14`, border: `1px solid ${accent}2E`,
        borderRadius: `4px ${R.modal}px ${R.modal}px ${R.modal}px`,
        padding: '9px 14px', fontSize: 13.5, color: C.textPrimary, fontFamily: FONT.sans,
        lineHeight: 1.5, minWidth: 0,
      }}>
        {persona.greeting}
      </div>
    </div>
  ) : null;

  // Подпись доступа к файлам/инструментам (профиль P6)
  const accessText = persona.access === 'readOnly'
    ? 'Только чтение'
    : persona.access === 'custom'
      ? `Свой список${persona.disallowedTools?.length ? ` (${persona.disallowedTools.length})` : ''}`
      : 'Полный';

  // === Настройки: факты, у которых нет своей вкладки (остальное — в навигаторе) ===
  // Факт «Модель» (Ш6): пара «модель · усилие» из ответа превью и приглушённая
  // подстрока «усилие — из … · уровень — у …». Усилие показывается как есть
  // (effortApplied — готовое значение хода), на клиенте ничего не пересчитывается.
  const personaSpecialtyKey = specialtyOf(persona);
  const personaSpecialtyName = personaSpecialtyKey !== 'none'
    ? specialtyLabel(specialtyCatalog, personaSpecialtyKey) : undefined;
  const modelFactValue = personaPreview
    ? `${modelLabel(personaPreview.model)} · «${effortLabel(personaPreview.effortApplied)}»`
    : persona.effort ? `${modelName} · ${effortLabel(persona.effort)}` : modelName;
  // Подстрока «уровень — …»: tierOriginText на неизвестный источник возвращает null —
  // тогда часть не включаем, «null» в строку не интерполируется (хвост ревью Ш6)
  const tierOriginSub = personaPreview?.tierOrigin ? tierOriginText(personaPreview.tierOrigin) : null;
  const modelFactSub = personaPreview
    ? [
        `усилие — ${effortSourceLabel(personaPreview.effortSource, personaSpecialtyName)}`,
        tierOriginSub ? `уровень — ${tierOriginSub}` : null,
      ].filter(Boolean).join(' · ')
    : undefined;
  const facts: { label: string; value: string; sub?: string; title?: string }[] = [
    { label: 'Модель', value: modelFactValue, sub: modelFactSub },
    // На локальной модели облегчённый контекст включается всегда, флаг не действует (ADR-042) —
    // подпись говорит об этом, чтобы «выкл» не читалось как «полный контекст»
    { label: 'Облегчённый контекст', value: personaLocalModel ? 'вкл (на локальной модели)' : persona.lightContext ? 'вкл' : 'выкл', title: personaLocalModel ? 'На локальной модели включается всегда, независимо от переключателя' : undefined },
    { label: 'Доступ', value: accessText },
    { label: 'Возможности', value: toolsText },
    { label: 'Зона', value: zoneLabel ?? (isGlobalPersona(persona) ? 'Глобальная' : personaZoneLabel(persona, {}, true)) },
  ];
  // Подпись голоса: label из каталога, «…» пока он едет, сырой ключ — если голос выпал
  // из белого списка. Нестандартная скорость — рядом, как «Модель · усилие» выше
  const voiceKey = persona.voice?.voice;
  const voiceSpeed = persona.voice?.speed;
  const voiceSpeedNote = voiceSpeed == null ? ''
    : voiceSpeed < 0.95 ? ' · медленно'
    : voiceSpeed > 1.05 ? ' · быстро' : '';
  const voiceLabel = !voiceKey
    ? 'По умолчанию'
    : voiceCatalog === null ? '…'
    : voiceCatalog.find(v => v.voice === voiceKey)?.label ?? voiceKey;
  const voiceValue = voiceKey ? `${voiceLabel}${voiceSpeedNote}` : voiceLabel;

  const factsRow = (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 12 }}>Настройки</SectionLabel>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
        {facts.map(f => (
          <div key={f.label} title={f.title ?? [f.value, f.sub].filter(Boolean).join(' · ')} style={factChip}>
            <span style={factLabel}>{f.label}</span>
            <span style={factValue}>{f.value}</span>
            {/* Приглушённая подстрока (источник усилия / уровень) — чип «Модель»
                становится выше соседей, но грид фактов и так выравнивает ряд
                по самому высокому (см. комментарий чипа «Голос» ниже) */}
            {f.sub && <span style={factSub}>{f.sub}</span>}
          </div>
        ))}
        {/* Голос — ещё один факт, но с ушами: послушать можно прямо из карточки, не
            заходя в «Профиль». Кнопка — АБСОЛЮТОМ внутри чипа: в потоке 28px делали бы
            чип выше соседних (у тех один текст), а грид фактов вытягивает ряд по самому
            высокому. На мобиле чип разворачивается во всю ширину — кнопка тач-размера
            (lg) иначе съедала бы подпись, и берёт paddingRight у значения */}
        <div
          style={{
            ...factChip, position: 'relative',
            ...(isMobile ? { gridColumn: '1 / -1' } : null),
          }}
          title={voiceValue}
        >
          <span style={factLabel}>Голос</span>
          <span style={{ ...factValue, paddingRight: isMobile ? 48 : 36 }}>
            {voiceValue}
          </span>
          <IconButton
            title={ttsConfigured ? 'Послушать голос' : 'Озвучка не настроена'}
            ariaLabel={voiceKey ? `Послушать голос: ${voiceLabel}` : 'Послушать голос по умолчанию'}
            size={isMobile ? 'lg' : 'sm'}
            disabled={voicePlaying || !ttsConfigured}
            onClick={() => void listenVoice()}
            style={{ position: 'absolute', right: 5, top: '50%', transform: 'translateY(-50%)' }}
          >
            {voicePlaying
              ? <PlayingBars height={ICON_SIZE.xs} />
              : <Volume2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
          </IconButton>
        </div>
      </div>
      {voiceError && (
        <div style={{ marginTop: 8, fontSize: FS.xs, color: C.danger }}>{voiceError}</div>
      )}
    </div>
  );

  // === Сводка «что выключено» (фича persona-tool-gates): Off-Tool-привязки — чтобы
  // владелец не удивлялся, почему персона вдруг не пользуется частью возможностей ===
  const offToolBindings = (bindings ?? []).filter(b => b.type === 'tool' && b.mode === 'off');
  const gatesSection = offToolBindings.length > 0 ? (
    <div style={{
      display: 'flex', alignItems: 'flex-start', gap: 10,
      background: C.warningBg, border: `1px solid ${C.warning}`, borderRadius: R.xl,
      padding: '10px 14px', fontFamily: FONT.sans,
    }}>
      <PowerOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ color: C.warningText, flexShrink: 0, marginTop: 1 }} />
      <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: C.warningText, lineHeight: 1.5 }}>
        <span style={{ fontWeight: 600 }}>
          Выключено {offToolBindings.length} {plural(offToolBindings.length, 'инструмент', 'инструмента', 'инструментов')}:
        </span>{' '}
        {offToolBindings.map(bindingLabelOf).join(', ')}.
        {onOpenKnowledge && (
          <>
            {' '}
            <button type="button" onClick={onOpenKnowledge} style={{ ...linkBtn, marginTop: 0 }}>
              Настроить →
            </button>
          </>
        )}
      </div>
    </div>
  ) : null;

  // === Характер (read-only, длинный — сворачивается с fade) ===
  const characterSection = (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 10 }}>Характер</SectionLabel>
      {character ? (
        <>
          <div style={{ position: 'relative' }}>
            <div style={{
              fontSize: 14.5, lineHeight: 1.6, color: C.textPrimary, fontFamily: FONT.sans,
              whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
              maxHeight: characterLong && !expanded ? CHARACTER_COLLAPSED_MAX : undefined,
              overflow: 'hidden',
            }}>
              {character}
            </div>
            {characterLong && !expanded && (
              <div aria-hidden style={{
                position: 'absolute', left: 0, right: 0, bottom: 0, height: 56, pointerEvents: 'none',
                background: `linear-gradient(transparent, ${C.bgMain})`,
              }} />
            )}
          </div>
          {characterLong && (
            <button type="button" onClick={() => setExpanded(v => !v)} style={linkBtn}>
              {expanded ? 'Свернуть' : 'Показать полностью'}
            </button>
          )}
        </>
      ) : (
        <div style={{ fontSize: 13, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5 }}>
          Характер не задан — персона отвечает как обычный ассистент.
          {onEditProfile && (
            <>
              {' '}
              <button type="button" onClick={onEditProfile} style={{ ...linkBtn, marginTop: 0 }}>
                Задать в профиле →
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );

  // === Специальность (мостик T9 на экран «Специальности») ===
// Показывается рядом с «Правилами» как единая точка входа: человек увидел роль персоны и
// сразу прыгнул на вкладку с её правилами. Без специальности / с 'none' мостика нет —
// «Любой специальности» отвечает сама карточка на вкладке.
const specialtyBridge = (specialtyOf(persona) !== 'none' && onOpenSpecialties)
  ? (() => {
    const label = specialtyLabel(specialtyCatalog, specialtyOf(persona));
    return (
      <div style={section}>
        <SectionLabel style={{ marginBottom: 8 }}>Специальность</SectionLabel>
        <button type="button" onClick={onOpenSpecialties} data-testid="persona-specialty-open" style={{
          ...linkBtn, display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '7px 10px', minHeight: isMobile ? TB.iconHitMobile : undefined, background: C.bgWhite,
          border: `1px solid ${C.border}`, borderRadius: R.lg,
          fontSize: 13, fontWeight: 600, color: C.textHeading, marginTop: 0,
        }}>
          <span>Специальность: {label} →</span>
        </button>
      </div>
    );
  })()
  : null;

// === Правила (контракт роли, read-only): тон / всегда / никогда / формат / инструкция ===
  const contract = persona.contract;
  const hasRules = !!contract && !!(
    contract.tone?.trim() || contract.mustDo?.length || contract.mustNot?.length
    || contract.outputFormat?.trim() || contract.instructions?.trim()
  );
  const rulesSection = hasRules ? (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 12 }}>Правила</SectionLabel>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {contract!.tone?.trim() && (
          <div style={ruleText}><span style={ruleKey}>Тон: </span>{contract!.tone}</div>
        )}
        {contract!.mustDo && contract!.mustDo.length > 0 && (
          <div>
            <div style={ruleSub}>Всегда</div>
            <ul style={ruleList}>
              {contract!.mustDo.map((r, i) => <li key={i} style={ruleLi}>{r}</li>)}
            </ul>
          </div>
        )}
        {contract!.mustNot && contract!.mustNot.length > 0 && (
          <div>
            <div style={ruleSub}>Никогда</div>
            <ul style={ruleList}>
              {contract!.mustNot.map((r, i) => <li key={i} style={ruleLi}>{r}</li>)}
            </ul>
          </div>
        )}
        {contract!.outputFormat?.trim() && (
          <div style={ruleText}><span style={ruleKey}>Формат ответов: </span>{contract!.outputFormat}</div>
        )}
        {contract!.instructions?.trim() && (
          <div>
            <div style={ruleSub}>Инструкция</div>
            <div style={{
              ...ruleText, whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
              maxHeight: instrOpen ? undefined : 44, overflow: 'hidden',
            }}>
              {contract!.instructions}
            </div>
            <button type="button" onClick={() => setInstrOpen(v => !v)} style={linkBtn}>
              {instrOpen ? 'Свернуть' : 'Показать инструкцию'}
            </button>
          </div>
        )}
      </div>
    </div>
  ) : null;

  // === Разделы персоны: навигатор во вкладки вместо их развёрнутых превью (F11) ===
  // Счётчик несёт ровно ту информацию, ради которой раньше разворачивали секцию.
  const automationRules = persona.automationRules ?? [];
  const enabledRulesCount = automationRules.filter(r => r.enabled).length;
  const sections: { key: string; label: string; icon: ReactNode; counter: string; onOpen?: () => void }[] = [
    {
      key: 'knowledge', label: 'Умения',
      icon: <Book size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
      counter: bindings === null ? '…' : bindings.length === 0 ? 'нет привязок' : bindingsCounter(bindings),
      onOpen: onOpenKnowledge,
    },
    {
      key: 'automation', label: 'Проактивность',
      icon: <Zap size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
      counter: automationRules.length === 0
        ? 'нет правил'
        : enabledRulesCount === automationRules.length
          ? `${automationRules.length} ${plural(automationRules.length, 'правило', 'правила', 'правил')}`
          : `${automationRules.length} ${plural(automationRules.length, 'правило', 'правила', 'правил')} · ${enabledRulesCount} активно`,
      onOpen: onOpenAutomation,
    },
    {
      key: 'memory', label: 'Память',
      icon: <Layers size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
      counter: !persona.memoryEnabled
        ? 'выключена'
        : memory === null
          ? '…'
          : memory.length === 0
            ? 'пока пусто'
            : `${memory.length} ${plural(memory.length, 'запись', 'записи', 'записей')}`,
      onOpen: onOpenMemory,
    },
    {
      key: 'tasks', label: 'Задачи',
      icon: <CheckSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />,
      counter: taskCounts.total === 0
        ? 'нет поручений'
        : taskCounts.active > 0
          ? `${taskCounts.active} в работе · ${taskCounts.total} всего`
          : `${taskCounts.total} всего`,
      onOpen: onOpenTasks,
    },
  ];
  // Мобильный профиль (Х7): вкладки студии заменены строками 48 со счётчиком —
  // разделы ведёт сюда же карточка, тулбар вкладок на мобиле не рисует.
  // Десктоп оставляет сетку карточек-навигатора.
  const sectionsNav = isMobile ? (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 12 }}>Разделы персоны</SectionLabel>
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        {sections.map(s => (
          <button
            key={s.key}
            type="button"
            onClick={s.onOpen}
            title={`${s.label}: ${s.counter}`}
            style={{
              width: '100%', minHeight: 48, boxSizing: 'border-box',
              display: 'flex', alignItems: 'center', gap: SP.md,
              padding: `${SP.xs}px ${SP.md}px`,
              background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
              cursor: s.onOpen ? 'pointer' : 'default', fontFamily: FONT.sans,
              textAlign: 'left',
            }}
          >
            <span style={navCardIcon}>{s.icon}</span>
            <span style={{ flex: 1, minWidth: 0, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>
              {s.label}
            </span>
            <span style={{
              flexShrink: 0, maxWidth: '45%', fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              {s.counter}
            </span>
            <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
          </button>
        ))}
      </div>
    </div>
  ) : (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 12 }}>Разделы персоны</SectionLabel>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10 }}>
        {sections.map(s => (
          <button
            key={s.key}
            type="button"
            onClick={s.onOpen}
            title={`${s.label}: ${s.counter}`}
            onMouseEnter={e => { e.currentTarget.style.borderColor = accent; }}
            onMouseLeave={e => { e.currentTarget.style.borderColor = C.border; }}
            style={navCard(!!s.onOpen)}
          >
            <span style={navCardIcon}>{s.icon}</span>
            <span style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
              <span style={{ display: 'block', fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>
                {s.label}
              </span>
              <span style={{
                display: 'block', fontSize: 11.5, color: C.textMuted,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>
                {s.counter}
              </span>
            </span>
            <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
          </button>
        ))}
      </div>
    </div>
  );

  // === Недавние разговоры ===
  const chatsSection = (
    <div style={section}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, marginBottom: 12 }}>
        <SectionLabel>Недавние разговоры</SectionLabel>
        {chats !== null && chats.length > 0 && (
          <span style={{ fontSize: 11.5, color: C.textMuted, fontFamily: FONT.sans, flexShrink: 0 }}>
            {chats.length} {plural(chats.length, 'чат', 'чата', 'чатов')}
          </span>
        )}
      </div>

      {chats === null ? (
        <div style={{ fontSize: 13, color: C.textMuted, fontFamily: FONT.sans, padding: '6px 0' }}>Загружаю…</div>
      ) : shownChats.length === 0 ? (
        <div style={{
          border: `1px dashed ${C.dashed}`, borderRadius: R.xl, padding: '22px 16px',
          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center',
        }}>
          <span style={{ fontSize: 13, color: C.textMuted, fontFamily: FONT.sans }}>
            Разговоров ещё не было
          </span>
          {onTalk && (
            <button type="button" onClick={handleTalk} disabled={talking} style={{
              background: accent, color: C.onAccent, border: 'none', borderRadius: R.lg,
              padding: '8px 16px', fontSize: 13, fontWeight: 600, fontFamily: FONT.sans,
              cursor: talking ? 'default' : 'pointer', opacity: talking ? 0.6 : 1,
            }}>
              {talking ? 'Создаём…' : 'Начать первый разговор'}
            </button>
          )}
        </div>
      ) : (
        <>
          <div style={{ background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl, overflow: 'hidden' }}>
            {shownChats.map((s, i) => (
              <button
                key={s.id}
                type="button"
                onClick={() => onOpenSession(s)}
                title="Открыть чат"
                style={{
                  display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer',
                  background: 'transparent', border: 'none', padding: '11px 14px',
                  borderTop: i > 0 ? `1px solid ${C.borderLight}` : 'none',
                  fontFamily: FONT.sans, boxSizing: 'border-box',
                }}
                onMouseEnter={e => { e.currentTarget.style.background = C.bgSelected; }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                  <span style={{
                    flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 600, color: C.textHeading,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {s.name?.trim() || 'Без названия'}
                  </span>
                  <span style={{ fontSize: 11.5, color: C.textMuted, flexShrink: 0 }}>
                    {relativeTime(s.updatedAt)}
                  </span>
                </div>
                {s.lastMessage?.trim() && (
                  <div style={{
                    marginTop: 3, fontSize: 12.5, color: C.textSecondary, lineHeight: 1.45,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {s.lastMessage}
                  </div>
                )}
              </button>
            ))}
          </div>
          {moreChats > 0 && (
            <div style={{ marginTop: 8, fontSize: 12, color: C.textMuted, fontFamily: FONT.sans, textAlign: 'center' }}>
              и ещё {moreChats} {plural(moreChats, 'разговор', 'разговора', 'разговоров')}
            </div>
          )}
        </>
      )}
    </div>
  );

  // Колонка-визитка: базис 380 — ниже 708 в контейнере уезжает во всю ширину, лента
  // встаёт под ней. «Недавние разговоры» остаются только на мобиле (на десктопе их
  // накрывает лента активности)
  const mainColumn = (
    <div style={{ flex: '1 1 380px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div>
        {hero}
        {/* Начало чата — после описания, до фактов и настроек. Нет onTalk (роль закрыла
            чат с персоной) — кнопки нет вовсе, пустого ряда в колонке не остаётся.
            Мобильный профиль (Х7): «Написать» — единственная главная кнопка 48
            (Button size lg на мобиле); десктоп сохраняет «Поговорить» */}
        {onTalk && (isMobile ? (
          <div style={{ marginTop: 18 }}>
            <Button
              variant="primary" size="lg" fullWidth
              leftIcon={<MessageSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
              disabled={talking}
              onClick={handleTalk}
            >
              {talking ? 'Создаём…' : 'Написать'}
            </Button>
          </div>
        ) : (
          <button type="button" onClick={handleTalk} disabled={talking} style={{
            width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
            background: accent, color: C.onAccent, border: 'none', borderRadius: R.xl,
            padding: '11px 16px', fontSize: 14, fontWeight: 600, fontFamily: FONT.sans,
            cursor: talking ? 'default' : 'pointer', opacity: talking ? 0.6 : 1,
            marginTop: 18,
          }}>
            <MessageSquare size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
            {talking ? 'Создаём…' : 'Поговорить'}
          </button>
        ))}
        {greeting}
      </div>
      {factsRow}
      {sectionsNav}
      {characterSection}
      {rulesSection}
      {specialtyBridge}
      {gatesSection}
      {isMobile && chatsSection}
    </div>
  );

  // Раскладка — по ширине КОНТЕЙНЕРА: колонки получают базис и переносятся сами,
  // когда обе не помещаются (порог 708 получается арифметикой, без JS-порогов по окну).
  const [gridRef, gridWidth] = useContainerWidth<HTMLDivElement>();
  const stacked = gridWidth !== null && gridWidth < STACK_W;

  return (
    <div style={{ height: '100%', overflowY: 'auto' }}>
      <div style={{
        maxWidth: isMobile ? 680 : 1020, margin: '0 auto', boxSizing: 'border-box',
        padding: isMobile ? '20px 16px 32px' : '26px 32px 40px',
      }}>
        <div ref={gridRef} style={isMobile || activityExpanded ? undefined : previewGrid}>
          {(isMobile || !activityExpanded) && mainColumn}
          {!isMobile && (
            <aside style={activityExpanded
              ? { maxWidth: 760, margin: '0 auto', width: '100%' }
              : { flex: '1 1 300px', minWidth: 0 }}>
              <PersonaActivityFeed
                personas={[persona]}
                items={activityItems}
                loading={activityLoading}
                expanded={activityExpanded}
                onToggleExpanded={() => setActivityExpanded(v => !v)}
                onOpenSession={onOpenSession}
                onOpenPersonaView={(_id, view) => { if (view === 'memory') onOpenMemory?.(); }}
                // В стопке лента стоит под визиткой во всю ширину — без потолка она
                // отжимает характер и правила за нижнюю кромку
                scrollMaxHeight={stacked && !activityExpanded ? STACKED_FEED_MAX_H : undefined}
              />
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

// Строка-раскладка визитки на десктопе: визитка и лента активности с базисами —
// переносятся сами, когда вдвоём не помещаются (тот же приём, что hubGrid в PersonasHub)
const previewGrid: React.CSSProperties = {
  display: 'flex', gap: 28, alignItems: 'flex-start', flexWrap: 'wrap',
};

// Плоская секция с разделителем сверху — тот же паттерн, что в PersonaForm
const section: React.CSSProperties = {
  borderTop: `1px solid ${C.borderLight}`, paddingTop: 20,
};

const factChip: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 3,
  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
  padding: '8px 13px', fontFamily: FONT.sans, minWidth: 0,
};

// Подпись и значение чипа факта — общие для текстовых фактов и чипа «Голос»
const factLabel: React.CSSProperties = {
  fontSize: FS.xs, fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase',
  color: C.textMuted,
};
const factValue: React.CSSProperties = {
  fontSize: FS.base, fontWeight: 600, color: C.textHeading,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};

// Приглушённая подстрока чипа (источник усилия / уровень): тот же приём, что у
// значения — в узком чипе текст ужимается многоточием, полный состав несёт title
const factSub: React.CSSProperties = {
  fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.4,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};

const linkBtn: React.CSSProperties = {
  background: 'transparent', border: 'none', color: C.accent, cursor: 'pointer',
  fontSize: 13, fontWeight: 600, fontFamily: FONT.sans, padding: 0, marginTop: 8,
};

// Карточка-навигатор блока «Разделы персоны»: иконка вкладки + название + счётчик + шеврон.
// Иконка та же, что у вкладки, куда карточка ведёт — вход читается как та же сущность.
function navCard(clickable: boolean): React.CSSProperties {
  return {
    display: 'flex', alignItems: 'center', gap: SP.sm + 2,
    background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
    padding: '11px 13px', cursor: clickable ? 'pointer' : 'default',
    fontFamily: FONT.sans, textAlign: 'left', transition: 'border-color 0.15s',
    minWidth: 0, boxSizing: 'border-box',
  };
}
const navCardIcon: React.CSSProperties = {
  width: 30, height: 30, borderRadius: R.md, flexShrink: 0,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  background: C.bgSelected, color: C.textSecondary,
};

// Стили секции «Правила» — read-only текст в тоне соседних секций превью
const ruleText: React.CSSProperties = {
  fontSize: 14, lineHeight: 1.55, color: C.textPrimary, fontFamily: FONT.sans,
};
const ruleKey: React.CSSProperties = {
  fontWeight: 600, color: C.textHeading,
};
const ruleSub: React.CSSProperties = {
  fontSize: 12, fontWeight: 600, letterSpacing: '0.03em', textTransform: 'uppercase',
  color: C.textMuted, fontFamily: FONT.sans, marginBottom: 6,
};
const ruleList: React.CSSProperties = {
  margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 4,
};
const ruleLi: React.CSSProperties = {
  fontSize: 14, lineHeight: 1.5, color: C.textPrimary, fontFamily: FONT.sans,
};
