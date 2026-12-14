import { Fragment, useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, type ReactNode } from 'react';
import type { Project } from '../types';
import { canRunTurn } from '../lib/projectCapabilities';
import { AlertTriangle, AudioLines, Ban, ArrowUp, Check, ChevronDown, CornerUpLeft, Eye, EyeOff, FolderGit2, Lock, Mic, Paperclip, Plus, RefreshCw, ShieldCheck, Users, VolumeX, Unplug, WifiOff, X } from 'lucide-react';
import { C, R, FS, FONT, MODAL_W, SHADOW, SP, Z, composerLip } from '../lib/design';
import { type RateWindow, RATE_COLORS, windowLabel, fmtReset } from '../lib/rateLimit';
import { SkillsDropdown } from './SkillsDropdown';
import { MentionsDropdown } from './MentionsDropdown';
import { CompanionSelector, type CompanionSelection } from './CompanionSelector';
import { ToolbarOverflowMenu, type OverflowItem } from './ToolbarOverflowMenu';
import { useToolbarOverflow } from '../hooks/useToolbarOverflow';
import {
  pickLayout, STRIP_BUTTON_NOMINAL, STRIP_LEFT_NOMINAL, STRIP_MENU_NOMINAL,
  STRIP_PILL_NOMINAL, STRIP_RIGHT_MAX, type StripForm,
} from '../lib/composerStrip';
import { useActionVisibility } from '../hooks/useActionVisibility';
import { ComposerModelPicker } from './ComposerModelPicker';
import { USAGE } from '../lib/models';
// Проективный каталог пикера модели (F1) — type-only: рантайм-связь не нужна
import type { ModelCatalog } from '../lib/modelCatalog';
import { TeamDrawer, TeamSheetMobile } from '../features/team/TeamDrawer';
import {
  DEFAULT_TEAM_SETTINGS, buildTeamTurnText, teamMechanic,
  type TeamChatKind, type TeamMechanicId, type TeamMechanicSettings,
} from '../features/team/teamMechanics';
import { TeamImplementBadge } from '../features/team/TeamImplementBadge';
import { teamImplementModeLocked, TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP } from '../lib/teamImplement';
import { setLastMechanic } from '../lib/lastMechanic';
import { TOUCH_CALLOUT_GUARD } from '../lib/pointer';
import { type Mode, MODE_META, MODES, ModeIcon, isDangerMode } from '../lib/modes';
import { DangerModeConfirm } from './DangerModeConfirm';
import { QuickPhrasesDialog, QuickPhrasesIcon, QuickPhrasesMenu } from './QuickPhrases';
import { useAssistantName } from './chat/contexts';
import { Waveform, fmtRecTime, VoiceRecordingRow } from './chat/VoiceRecordingRow';
import { VoiceSheet } from './chat/VoiceSheet';
import { HandsFreePage } from '../pages/HandsFreePage';
import { HANDS_FREE_HASH } from '../lib/tabStack';
import { beginSelfNav } from '../lib/selfNav';
import { getDraft, setDraft } from '../lib/drafts';
import { middleEllipsis } from '../lib/paths';
import { dativeName } from '../lib/russianName';
import { showToast } from '../lib/toast';
import { composerExecBlocked, isParticipant, isSharedProject, ownerSettingsDeniedReason, participantComposerGate, participantComposerText, participantSendTitle } from '../features/projects/members/participantGate';
import { Button, Chip, FileTypeTile, IconButton, Menu, MenuItem, MenuSep, Modal, Notice } from './ui';
import { plusButtonTitle, shortcutOverflowItems, useCreateShortcuts } from './chat/composerShortcuts';
import { SLOT_COMPOSER_CHIP, useSlot } from '../lib/subsystems/registry';
import type { ComposerChipCtx } from '../lib/subsystems/registry';
import { modeDraftText, modeSubmitButton, nextModeDraft, nextPrefill, type ModeDraftState, type PrefillState } from '../lib/composerActionMemory';
import { getGenDraftText, setGenDraftText } from '../lib/genDrafts';
import { ComposerActionRow, ComposerBottomRow } from './chat/ComposerActionRow';
import { ComposerPlusSheet, MobileButtonsConfigSheet } from './chat/ComposerPlusSheet';
import { GenerationSheet, type GenKind } from './generation/GenerationSheet';
import { PermissionModeSheet } from './chat/PermissionModeSheet';
import { AttachPicker } from './chat/AttachPicker';
import { ACTION_MODE_ID, actionComposerMode, type ActionModeCtx } from '../lib/chatContext/actionMode';
import { rememberAction, takePreset, useActionMemoryVersion } from '../lib/chatContext/actionMemory';
import { getKindApi } from '../lib/chatContext/registry';
import { composerSurfaceFor } from '../lib/chatContext/surface';
import { useChatContext } from '../lib/chatContext/store';
import { useActionRun } from '../lib/chatContext/useActionRun';
import type { ActionPreset, ContextKindCtx } from '../lib/chatContext/types';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';
import { useVoiceInput } from '../hooks/useVoiceInput';
import { useHandsFree, type SpeechPhase } from '../hooks/useHandsFree';
import { useMicLevel } from '../hooks/useMicLevel';
import { primeAudio } from '../lib/tts';
import { isMicKeyboardFallback } from '../lib/voiceInput';
import { talkDiag, talkDiagSave } from '../lib/talkDiag';
import { VOICE_STYLE_TALK, VOICE_STYLE_DIGEST, type VoiceStyle } from '../lib/voiceStyle';
import type { SkillInfo, AgentInfo, Persona, WorkLoopState, SessionTeamImplement } from '../types';

export interface ComposerProps {
  // ADR-041 ред. 8 (разрез §14.5): детский набор возможностей штатного композера —
  // ChildModeAllowList.ComposerFeatures ("text", "attachFromSubject", "voiceInput", "askUserAnswer").
  // При наличии показывается только то, чей ключ в списке (default-deny: неизвестный ключ —
  // тоже скрыто): поле текста, «+» (родитель открывает папку предмета), кнопка голосового
  // ввода. Всё вне списка — модель и поставщик, режимы, «/» и «@», цикл «до готово»,
  // отдельное дерево, команда, быстрые фразы, режим разговора — скрыто. askUserAnswer —
  // ответы на «вопросы с кнопками» AskUserQuestion: они живут в ленте (AskQuestionView, Б19),
  // в композере у этого ключа нет своей кнопки. Не задан — взрослый композер без изменений.
  childFeatures?: string[];
  // Подписи чипов вложений вместо имени файла из пути (детский вариант: у PDF путь ведёт на извлечённый .txt)
  attachmentLabels?: Record<string, string>;
  // Ключ чата — под него хранится черновик недовведённого текста
  sessionId: string;
  // ADR-016 §3.4: проект чата — для гейта отправки (exec) и баннера «устройство офлайн».
  // Не передаётся — гейт отключён (старый путь вызова)
  project?: Project | null;
  onSend: (text: string, attachments: string[], opts?: { auto?: boolean }) => void;
  onStop: () => void;
  onAttach: () => void;
  isGenerating: boolean;
  mode: Mode;
  onModeChange: (mode: Mode) => void;
  // false → провайдер модели не поддерживает режим «План» — прячем его из списка
  planAvailable?: boolean;
  // Постоянные разрешения чата: инструменты, которые выполняются без вопроса
  // («Всегда разрешать …» в карточке запроса). Живут в меню режима прав — там же,
  // где выбирают, о чём вообще спрашивать. Пустой список — блока в меню нет вовсе
  autoAllowTools?: string[];
  onRevokeAutoAllow?: (tool: string) => void | Promise<void>;
  attachments: string[];
  // Чипы перед вложениями: снимок холста чата картинки (ADR-018 §3)
  leadingChips?: ReactNode;
  onRemoveAttachment: (path: string) => void;
  // Вставка/перетаскивание любых файлов (скриншот, pdf, документ) — File-объекты
  // для загрузки и отправки. Что делать с картинками у модели без зрения — решает родитель
  onAttachFiles?: (files: File[]) => void;
  isMobile?: boolean;
  // Офлайн: показываем заглушку вместо полей, но НЕ размонтируем компонент —
  // иначе теряется набранный черновик при кратком пропадании сети
  offline?: boolean;
  skills?: SkillInfo[];
  // Единый селектор «собеседника» (персона или .md-агент Claude); смена доступна
  // и по ходу разговора. hasMessages оставлен в пропсах для совместимости.
  personas?: Persona[];
  agents?: AgentInfo[];
  selectedPersona?: Persona | null;
  selectedAgentName?: string | null;
  onCompanionChange?: (sel: CompanionSelection) => void;
  canPickCompanion?: boolean;
  // W3-F1i: смена собеседника закрыта по праву (чужой чат общего проекта — W3-B4b):
  // селектор выключен с видимой подсказкой; родитель при блокировке и запрос не шлёт
  companionLocked?: boolean;
  hasMessages?: boolean;
  // Выбор модели прямо в полосе контролов (слева от собеседника). Провайдер любой —
  // смену провайдера у начатого чата родитель проводит миграцией, см. chatStarted.
  model?: string | null;
  // Проекция каталога ЛОКАЛЬНОГО проекта (F1): пикер модели читает строки и подписи
  // только из неё. Не передаётся — глобальный каталог (личный чат, серверный проект)
  modelCatalog?: ModelCatalog | null;
  onModelChange?: (model: string) => void;
  chatStarted?: boolean;
  // Усилие рассуждения (--effort). Родитель не передаёт onEffortChange, если провайдер
  // модели усилие не поддерживает (caps.supportsEffort) — тогда пикера просто нет.
  effort?: string | null;
  onEffortChange?: (effort: string) => void;
  // Групповой чат: id участников (упоминаются первыми в @автокомплите; в группе
  // @упоминания работают независимо от флага persona-mentions)
  participantIds?: string[] | null;
  // Создание нового группового чата из селектора собеседника (флаг persona-group-chats)
  onCreateGroup?: (personaIds: string[]) => void;
  // Собеседник чата: его голосом петля разговора произносит реплики о себе
  // («Слушаю.», «Выключаю разговор») — иначе они звучали бы не тем голосом, что ответ
  voicePersonaId?: string;
  // Цикл «до готово» (флаг work-loop): текущее состояние (live с фолбэком на Session.workLoop);
  // null — цикл выключен. Тумблер виден при заданном onToggleWorkLoop.
  // Promise — чтобы автопилот с «до готово» мог дождаться включения цикла до отправки
  workLoop?: WorkLoopState | null;
  onToggleWorkLoop?: () => void | Promise<void>;
  // Режим «Командная реализация»: состояние (live с фолбэком
  // на Session.teamImplement); null — режим выключен. Бейдж виден при заданных обработчиках
  teamImplement?: SessionTeamImplement | null;
  // Пульс волны (Э2): эфемерный, бейдж сам подтянет список задач при открытии поповера.
  // Без pulse бейдж работает как раньше — обратная совместимость со старым бэком
  teamWavePulse?: import('../types').TeamWavePulse | null;
  onToggleTeamImplementAuto?: () => void | Promise<void>;
  onDisableTeamImplement?: () => void | Promise<void>;
  // «Остановить» прогон: режим остаётся включённым, новые волны не стартуют
  onStopTeamImplement?: () => void | Promise<void>;
  // Включение режима из карточки механики «Запустить фичу командой»: состав (пустой =
  // вся команда проекта) и авто-волны. Без обработчика карточка ничего не делает
  onEnableTeamImplement?: (opts: { autoWaves: boolean; executorPersonaIds: string[] }) => void | Promise<void>;
  // Чат — ключевой чат фичи (curator/key в индексе фич, режима штаба нет). Рабочие
  // механики-одноходовки в нём скрыты, как и в штабе (ADR-043 П9); undefined — обычный чат
  isFeatureKeyChat?: boolean;
  // Фича, к которой привязан штаб (B1): id эпика из REST-снимка сессии — строка «Фича»
  // в поповере бейджа. Читается из Session.teamImplement, а не из live-состояния:
  // live-событие team_implement поле не несёт
  teamFeatureId?: string | null;
  // Чат внутри проекта: вне проекта у режима нет команды по умолчанию
  isProjectChat?: boolean;
  // Онбординг-интервью (Session.onboardingKind): команды в чате ещё нет, поэтому
  // раскрывашка «Обсудить с командой» не показывается вовсе
  onboarding?: boolean;
  // Отдельное git worktree чата: имя ветки (null — чат в основном дереве проекта).
  // Тумблер виден при заданном onToggleWorktree (только проектный чат с git).
  // Само имя ветки здесь НЕ показываем — оно живёт в git-баре над композером
  // (ProjectGitBar), в композере остаётся только управление
  worktreeBranch?: string | null;
  onToggleWorktree?: () => void | Promise<void>;
  // Голосовой режим чата: короткий формат ответа + озвучка. Кнопка видна при заданном
  // onToggleVoiceMode; включённое состояние показываем цветом-токеном, а не только иконкой.
  // Она же запускает режим разговора (hands-free) — отдельного тумблера озвучки больше нет
  // Значение ЯВНОЕ, а не «переключи сам»: запрошенное состояние знает только композер
  // (он же ведёт петлю), и второй источник правды в ChatPanel инвертировал бы режим
  // после провалившегося PUT или смены чата
  voiceMode?: boolean;
  onToggleVoiceMode?: (next: boolean) => void | Promise<void>;
  // Стиль озвучки — не настройка, выводится из ширины экрана в ChatPanel
  // (см. lib/voiceStyle.ts). Кнопка от него не зависит: разговор без рук работает на
  // любом устройстве, стиль решает только, что читается вслух — весь ответ или пересказ
  voiceStyle?: VoiceStyle;
  // Модель ждёт решения человека (permission_request / ask_question): режим разговора
  // по нему выходит из петли — голосом на такое не ответишь
  awaitingResponse?: boolean;
  // Фаза озвучки ответа; владелец — ChatPanel (он зовёт speak). Петля открывает микрофон
  // только когда фаза вернулась в idle — иначе она услышит собственный голос
  speechPhase?: SpeechPhase;
  // Зеркало «петля разговора активна» наверх: ChatPanel гейтит по нему поточную
  // озвучку хода (стриминг нужен только в talk-режиме). Значение приходит от самой
  // петли, второй источник правды не заводим
  onHandsFreeActiveChange?: (active: boolean) => void;
  // Оборвать играющую озвучку (владелец — ChatPanel): тап по кнопке разговора начинает
  // с неё, иначе микрофон откроется под чтение предыдущего ответа
  onStopSpeech?: () => void;
  // Барж-ин: погасить озвучку ТЕКУЩЕГО хода до следующей отправки
  // (владелец флага подавления — ChatPanel, обе точки озвучки там)
  onBargeSuppress?: () => void;
  // Краткий контекст последних реплик чата — для механики «Панель экспертов»
  // с настройкой «Приложить контекст чата» (собирает ChatPanel из ленты)
  chatContext?: string;
  // Подсказка следующего сообщения: текст от сервера после хода,
  // null — подсказки нет. Чип виден при пустом поле; принятие — тап / → / Tab
  promptSuggestion?: string | null;
  // Худшее окно лимита подписки (worstWindow) — для полоски-индикатора по кромке
  // композера. Полоска видна при level !== 'normal' (warn/danger).
  rateWindow?: RateWindow;
  // «Стоп» вернул прерванное сообщение в композер (фича «честная очередь»). Подставляется
  // только в ПУСТОЕ поле — набранный черновик важнее. seq меняется на каждое событие.
  // append (LS-2): текст дописывается в конец черновика, а не подменяет поле
  // (поток отказа возвращает реплику, не затирая набранное)
  restore?: { text: string | null; attachedPaths: string[] | null; mode: string | null; append?: boolean; seq: number } | null;
  // Замена всего списка вложений при restore (родитель владеет attachedFiles).
  onReplaceAttachments?: (paths: string[]) => void;
  // Сигнал «поставь курсор в поле»: растущее число (на стене — фокус колонки).
  // Именно счётчик, а не boolean: повторный запрос на то же значение не сработал бы.
  focusSignal?: number;
  // Цвет aurora-сияния при озвучке ответа: цвет говорящей персоны, иначе фирменный
  // цвет проекта чата (projectMainColor). Кто говорит, решает ChatPanel — там же
  // берётся цвет кольца у её аватара в ленте, чтобы свет и кольцо не разъезжались.
  // Не задан (чат вне проекта, говорит голос инстанса) — accent (токен auroraUser)
  auroraColorHex?: string;
  // Чат-исполнитель задачи: поле ввода в тоне панели, название задачи в подсказке поля и
  // бейдж «к постановщику» справа — чтобы с одного взгляда было видно, что пишешь не в основной чат.
  // title = null — задача ещё не подгрузилась; onOpenParent нет — постановщик неизвестен
  executorTask?: { title: string | null; onOpenParent?: () => void } | null;
  // Листание отправленных запросов (Ф1): тексты сообщений пользователя текущего чата в
  // порядке ленты — строит ChatPanel из useSession.items (всё загруженное окно, не окно
  // ленты). Только текст: вложения не восстанавливаются. Не задан — листания нет.
  userHistory?: string[];
  // Ранняя страница запросима (useSession.earlierRequestable): по ↑ на старейшем
  // загруженном запросе можно попросить ещё одну страницу
  canLoadEarlier?: boolean;
  // Запрос ранней страницы в полёте (useSession.isEarlierLoading): повторные ↑ не
  // дублируют запрос
  isLoadingEarlier?: boolean;
  // Запрос ранней страницы (useSession.loadEarlier): зовётся только по ↑ на старейшем,
  // никогда заранее или циклом
  onLoadEarlier?: () => Promise<void> | void;
}

// Раскладка полосы контролов — номиналы блоков и лестница ступеней живут в
// lib/composerStrip (чистый модуль под юнит-тестом). Порядок деградации подписей
// правой группы: усилие → собеседник → модель. Изменение внешнего вида пилюль или
// формы правой группы правится ТАМ и в макете парой (см. lib/composerStrip).

// Гасим нативный touch-callout / контекстное меню на иконочных кнопках: на планшете
// long-press по SVG-иконке внутри кнопки иначе вызывает меню браузера
// «Скачать/Поделиться/Печать» и перебивает onClick (голосовой ввод не стартует).
// Щит общий — им же закрыты кнопки рельс, поднимающие плашку по удержанию.
const iconBtnGuard = TOUCH_CALLOUT_GUARD;

// Заголовок группы внутри меню «＋» («Создать») — та же разметка и стиль, что у заголовков
// групп «⋯» (sectionTitle в ToolbarOverflowMenu): доступный heading, не пункт меню
const plusGroupTitleStyle: React.CSSProperties = {
  fontFamily: FONT.mono, fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6,
  color: C.textMuted, padding: '6px 10px 4px',
};

// Бейдж-кнопка внутри поля ввода: ⇥ у подсказки следующего сообщения и «к постановщику»
// у чата-исполнителя. Один стиль на обе, чтобы не разъехались
function FieldBadge({ onClick, title, style, children }: {
  onClick: () => void; title: string; style?: React.CSSProperties; children: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      style={{
        pointerEvents: 'auto', flexShrink: 0, cursor: 'pointer', whiteSpace: 'nowrap',
        border: `1px solid ${C.border}`, borderRadius: R.sm, background: 'transparent',
        color: C.textMuted, fontSize: 11, fontWeight: 600, lineHeight: 1,
        padding: '3px 7px', fontFamily: 'inherit',
        ...style,
      }}
    >
      {children}
    </button>
  );
}

// Получить имя файла из пути
function basename(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').pop() ?? filePath;
}

// SVG стоп
function StopIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
      <rect x="2" y="2" width="12" height="12" rx="2" fill="currentColor" />
    </svg>
  );
}

// Aurora-сияние — свет над верхней кромкой карточки композера (режим разговора):
// три полупрозрачные ленты градиента дрейфуют каждая в своём ритме (keyframes —
// index.css, .cc-aurora*), слой лежит ЗА непрозрачной карточкой и ограничен её
// верхней зоной — наружу торчит только верхний ореол, размытый blur'ом (filter
// в классе). Дышит от голоса: прозрачность = f(--amp), переменную пишет
// useMicLevel в rAF
function Aurora({ color, bandRef, lift }: { color: string; bandRef: React.RefObject<HTMLDivElement | null>; lift: number }) {
  // Фокусы лент — у верхней кромки И у центра: свет клубится над серединой
  // карточки, к боковым кромкам градиенты гаснут (лево/право — чисто, ширина
  // ленты 90% в index.css). Стопы на 92%: гаснет совсем медленно — максимум света
  const bands: Array<{ cls: string; style: React.CSSProperties }> = [
    { cls: 'band-1', style: { background: `radial-gradient(ellipse 62% 55% at 40% 80%, ${color}, transparent 92%)` } },
    { cls: 'band-2', style: { background: `radial-gradient(ellipse 70% 48% at 60% 76%, ${color}, transparent 92%)` } },
    { cls: 'band-3', style: { background: `radial-gradient(ellipse 55% 60% at 50% 58%, ${color}, transparent 88%)` } },
  ];
  return (
    // lift — подъём над верхней губой: слой целиком уезжает вверх, его низ прячется за губой
    <div ref={bandRef} className="cc-aurora" style={{ zIndex: 0, transform: lift ? `translateY(${-lift}px)` : undefined }}>
      {bands.map(b => <div key={b.cls} className={`cc-aurora-band ${b.cls}`} style={b.style} />)}
    </div>
  );
}

// Цвет проекта приезжает непрозрачным hex (#AABBCC) — лентам нужна альфа для
// мягкого затухания градиентов. Переводим в rgba, альфу берём как у токена
// auroraUser (одинаковая плотность света у «моего» голоса и голоса, который звучит).
// Нестандартный формат — пропускаем насквозь, слой просто станет плотнее
function withAuroraAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// Сегментированная пилюля активного режима — «склейка» кнопки-тумблера с её значением
// (вариант A из docs/mockups/composer-toggle-chip-merge.html). Грамматика полосы:
// выключенный режим — прежняя круглая кнопка в левом ряду, включённый — пилюля в группе
// состояния, чей ведущий сегмент-иконка и есть та самая кнопка (иконка и действие
// прежние, порядок пилюль повторяет порядок кнопок). Опасная зона НЕ расширяется:
// действие живёт только на сегменте ~28px, значение пассивно (подробности в title).
//
// Склейку используют цикл «до готово» и командная механика. Дерево чата — осознанное
// ИСКЛЮЧЕНИЕ (круглый тумблер без значения, см. worktreeButton): его значение живёт
// в git-баре над композером. Не «унифицировать» пилюлю дерева обратно!
function ModePill({
  isMobile,
  icon,
  leadTitle,
  onLeadClick,
  leadDisabled = false,
  valueTitle,
  maxWidth,
  value,
  trailing = null,
  // Этап 2: компактная форма пилюли механики. В полной форме не задано
  compact = false,
  // Короткое имя в компактной форме — рендерится только если ≤4 символов.
  // Длина известна из данных, не из DOM, поэтому на сходимость бюджета не влияет
  shortNameInCompact,
  // Полное имя сущности (механики и т.п.) — обязательное для aria-label в компактной
  // форме, где длинное имя скрыто из виду и без aria-label скринридер остался бы с
  // role="group" без имени (находка QA 2026-08-24). Не путать с коротким именем —
  // aria-label говорит человеку полное имя, чтобы объявление включало контекст
  name,
  // Действие компактного сегмента ✕. Отдельный проп — обходимся без хака с
  // «достать onClick из children», это было бы непрозрачно для будущих правок
  onTrailingClick,
  trailingTitle,
  // Тон пилюли: 'active' — accent (по умолчанию), 'muted' — приглушённые токены
  // (для пассивных/ждущих фаз, например ожидание цикла «до готово»). Новых цветов
  // не вводим — фон C.bgInset, текст и иконка C.textMuted
  tone = 'active',
}: {
  isMobile?: boolean;
  icon: ReactNode;
  leadTitle: string;
  onLeadClick?: () => void;
  leadDisabled?: boolean;
  valueTitle?: string;
  maxWidth?: number;
  value?: ReactNode;
  trailing?: ReactNode;
  compact?: boolean;
  shortNameInCompact?: string;
  name?: string;
  onTrailingClick?: () => void;
  trailingTitle?: string;
  tone?: 'active' | 'muted';
}) {
  // Высота пилюли. На компактной форме + мобила — сегменты 36×36 (тач-цель)
  const h = isMobile ? 30 : 28;
  const segW = compact && isMobile ? 36 : h;
  const xSegW = compact && isMobile ? 36 : 26;
  // Тон: палитра приглушённого состояния собирается из существующих токенов —
  // фон утопленный, акцент уступает приглушённому тексту
  const pillBg = tone === 'muted' ? C.bgInset : C.accentLight;
  const pillFg = tone === 'muted' ? C.textMuted : C.accent;
  const pillHover = tone === 'muted' ? C.border : C.accentMuted;
  const pillSeparator = tone === 'muted' ? C.border : C.accentMuted;
  const pillXbg = tone === 'muted' ? C.border : C.accentMuted;
  const pillXactive = tone === 'muted' ? C.bgInset : C.accentSoft;

  // Компактная пилюля: сегмент ✕ на постоянной заливке accentMuted — единственный
  // способ различить сегменты в тёмной теме, где волосяная граница accentMuted на
  // accentLight визуально исчезает. Полная форма — старая волосяная граница
  return (
    <span
      role={compact ? 'group' : undefined}
      // aria-label в компактной форме ВСЕГДА по ПОЛНОМУ имени механики — короткое имя
      // может быть пустым или обрезанным, и тогда скринридер читал бы «Активна механика»
      // безымянно (находка QA 2026-08-24). Раньше условие было инвертированным: имя
      // объявлялось, только если оно и так видно глазами — а когда пилюля осталась из
      // иконки и ✕, role="group" оставался без имени
      aria-label={compact && name ? `Активна механика «${name}»` : undefined}
      style={{
        display: 'inline-flex', alignItems: 'stretch',
        height: compact && isMobile ? 36 : h,
        maxWidth: maxWidth ?? '100%',
        borderRadius: R.pill, overflow: 'hidden', flexShrink: 0,
        background: pillBg,
      }}
    >
      <button
        type="button"
        title={leadTitle}
        aria-label={leadTitle}
        onClick={leadDisabled ? undefined : onLeadClick}
        disabled={leadDisabled}
        onMouseEnter={e => { if (!leadDisabled && onLeadClick) e.currentTarget.style.background = pillHover; }}
        onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
        onFocus={e => { e.currentTarget.style.outline = `2px solid ${pillFg}`; e.currentTarget.style.outlineOffset = '-2px'; }}
        onBlur={e => { e.currentTarget.style.outline = 'none'; }}
        // Тач у компактной пилюли: hover недоступен — нужен активный фон. CSS :active на
        // inline-стилях не работает, поэтому фон переключаем через pointer events
        onPointerDown={e => { if (!leadDisabled && onLeadClick) (e.currentTarget as HTMLElement).style.background = pillHover; }}
        onPointerUp={e => { (e.currentTarget as HTMLElement).style.background = 'transparent'; }}
        onPointerCancel={e => { (e.currentTarget as HTMLElement).style.background = 'transparent'; }}
        style={{
          width: segW, flexShrink: 0, border: 'none', padding: 0,
          borderRight: compact ? 'none' : `1px solid ${pillSeparator}`,
          background: 'transparent', color: pillFg,
          cursor: leadDisabled || !onLeadClick ? 'default' : 'pointer',
          opacity: leadDisabled ? 0.4 : 1,
          display: 'flex', alignItems: 'center', justifyContent: 'center', outline: 'none',
          transition: 'background 0.15s, opacity 0.15s',
          touchAction: 'manipulation', WebkitTouchCallout: 'none',
        }}
      >
        {icon}
      </button>
      {/* value-блок только в полной форме. В компактной: либо shortName (≤4 символов),
          либо ничего — длинное имя обрезать нельзя (многоточие съедает почти столько
          же, сколько половина слова, и огрызок не читается, см. спек) */}
      {!compact && value != null && (
        <span
          title={valueTitle}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0,
            padding: '0 9px',
            color: pillFg,
            fontSize: FS.xs, fontWeight: 600, whiteSpace: 'nowrap',
          }}
        >
          {value}
          {trailing}
        </span>
      )}
      {compact && shortNameInCompact && (
        <span
          style={{
            display: 'inline-flex', alignItems: 'center', minWidth: 0,
            padding: '0 2px 0 7px',
            color: pillFg,
            fontSize: FS.xs, fontWeight: 600, whiteSpace: 'nowrap',
          }}
        >
          {shortNameInCompact}
        </span>
      )}
      {compact && (
        <button
          type="button"
          aria-label={trailingTitle}
          title={trailingTitle}
          onClick={onTrailingClick}
          // :active на тач-цели: временная заливка pillXactive, иначе hover-эквивалента нет
          onPointerDown={e => { (e.currentTarget as HTMLElement).style.background = pillXactive; }}
          onPointerUp={e => { (e.currentTarget as HTMLElement).style.background = pillXbg; }}
          onPointerCancel={e => { (e.currentTarget as HTMLElement).style.background = pillXbg; }}
          style={{
            width: xSegW, flexShrink: 0, border: 'none', padding: 0,
            background: pillXbg, color: pillFg, cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            transition: 'background 0.15s',
            touchAction: 'manipulation', WebkitTouchCallout: 'none',
          }}
        >
          <X size={12} strokeWidth={ICON_STROKE} />
        </button>
      )}
    </span>
  );
}

// Плашка упёршегося лимита подписки (danger) над карточкой композера: окно, что
// происходит и когда сброс — текстом, без наведения. Перерасход тоже danger (см.
// rateLevel), но сообщения при нём уходят — говорим «идёт перерасход», а не «не уйдёт».
function RateLimitNotice({ w }: { w: RateWindow }) {
  const reset = fmtReset(w.resetsAt);
  return (
    <Notice
      tone="danger"
      icon={Ban}
      title={`${windowLabel(w.limitType)}: ${w.isUsingOverage ? 'лимит исчерпан, идёт перерасход' : 'лимит достигнут'}`}
      style={{ margin: `0 ${SP.sm}px ${SP.xs}px` }}
    >
      {reset && <>Сброс {reset}.</>}
    </Notice>
  );
}

// Полоска-прогресс лимита подписки по верхней кромке карточки композера — только warn:
// ширина заливки = доля окна, дорожка под ней показывает, сколько осталось. Упёршийся
// лимит (danger) рисуется плашкой RateLimitNotice над карточкой — тонкую полоску там
// легко проглядеть. Absolute внутри карточки — не сдвигает ленту и композер.
// Детали — в поповере: hover на desktop, tap на mobile.
const RATE_STRIPE_H = 3;
function RateStripe({ w, isMobile }: { w: RateWindow; isMobile?: boolean }) {
  const [open, setOpen] = useState(false);
  const c = RATE_COLORS[w.level];
  const reset = fmtReset(w.resetsAt);
  const detail = `${windowLabel(w.limitType)} — ${w.pct}%${reset ? ` · сброс ${reset}` : ''}`;
  // Без процента (warn пришёл одним статусом allowed_warning) долю не знаем — полоса целиком
  const fillPct = w.hasUtil ? w.pct : 100;
  // desktop — hover; mobile — tap с overlay для закрытия по нажатию вне
  const hostEvents = isMobile
    ? { onClick: () => setOpen(o => !o) }
    : { onMouseEnter: () => setOpen(true), onMouseLeave: () => setOpen(false) };
  return (
    <>
      {open && isMobile && (
        <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: Z.dropdown - 1 }} />
      )}
      <div
        {...hostEvents}
        title={detail}
        style={{
          // Высота хит-зоны = верхний padding карточки (mobile 8 / desktop 7), чтобы
          // зона hover/tap полоски не залезала на первую строку поля ввода
          position: 'absolute', top: 0, left: 0, right: 0, height: isMobile ? 8 : 7,
          zIndex: 3, cursor: 'pointer',
        }}
      >
        {/* Маска повторяет скругление верхних углов карточки — полоска садится по кромке */}
        <div style={{
          position: 'absolute', top: 0, left: 0, right: 0, height: R.xxl,
          borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl,
          overflow: 'hidden', pointerEvents: 'none',
        }}>
          {/* Дорожка — тот же цвет заливки, приглушённый: c.bg (warningBg) в тёмной теме
              сливается с карточкой, и полоска читалась обрубком, а не «осталось столько» */}
          <div style={{ height: RATE_STRIPE_H, background: `color-mix(in srgb, ${c.fill} 22%, transparent)` }}>
            <div style={{ height: '100%', width: `${fillPct}%`, background: c.fill }} />
          </div>
        </div>
        {open && (
          <div style={{
            position: 'absolute', bottom: 'calc(100% + 8px)', left: isMobile ? 6 : 10, zIndex: Z.dropdown,
            background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
            boxShadow: SHADOW.dropdown, padding: '8px 11px', width: 'max-content',
            maxWidth: 'min(300px, calc(100vw - 24px))',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontFamily: FONT.sans, fontSize: 12.5, color: c.text, lineHeight: 1.35 }}>
              <span style={{ flexShrink: 0, display: 'flex', color: c.text }}>
                <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              </span>
              <span>{detail}</span>
            </div>
            {/* Стрелка вниз к полоске */}
            <span style={{
              position: 'absolute', top: '100%', left: isMobile ? 14 : 18, width: 10, height: 10,
              marginTop: -5, background: C.bgWhite,
              borderRight: `1px solid ${C.border}`, borderBottom: `1px solid ${C.border}`,
              transform: 'rotate(45deg)',
            }} />
          </div>
        )}
      </div>
    </>
  );
}

// Мобильный остров (Ч3): плашка лимита подписки НАД ПОЛЕМ с остатком и временем сброса.
// warn — строка в карточке над полем (неинтерактивная: все данные в тексте, шторка «Лимит
// подписки» — поверхность Г-спеки, в Ч3 её нет); danger на мобиле рисует RateLimitNotice
// над карточкой — обе не блокируют отправку, как на десктопе
function MobileRateRow({ w }: { w: RateWindow }) {
  const c = RATE_COLORS[w.level];
  const reset = fmtReset(w.resetsAt);
  return (
    <div data-rate-row="" style={{
      display: 'flex', alignItems: 'center', gap: 6, minWidth: 0,
      margin: `0 2px ${SP.xs}px`, padding: '7px 9px', borderRadius: R.md,
      background: c.bg, border: `1px solid ${c.border}`,
    }}>
      <AlertTriangle size={16} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: c.text }} />
      <span style={{
        fontSize: FS.sm, color: c.text, fontWeight: 600, minWidth: 0,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {`${windowLabel(w.limitType)}: ${w.hasUtil ? `${w.pct}%` : 'почти исчерпан'}${reset ? ` · сброс ${reset}` : ''}`}
      </span>
    </div>
  );
}

// Строка состояния озвучки НАД полем ввода — общая для обоих стилей. Поле остаётся
// полем: в голосовом режиме без петли человек продолжает печатать, и подменять его
// плашкой нельзя. Действий у строки нет намеренно: продолжение разговора висело здесь
// кнопкой, дублирующей кнопку режима в композере строкой ниже — тот же обработчик и то
// же состояние. Строка только напоминает, что ответы будут озвучены.
function VoiceStatusRow({ icon, text, isMobile }: {
  icon: ReactNode;
  text: string;
  isMobile?: boolean;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8,
      padding: isMobile ? '7px 10px 0' : '6px 10px 0',
    }}>
      {icon}
      <span style={{ fontSize: FS.sm, color: C.textMuted, fontWeight: 600, flex: 1, minWidth: 0 }}>
        {text}
      </span>
    </div>
  );
}

// --- Листание отправленных запросов (Ф1): чистая часть ---
// Состояние просмотра живёт в refs компонента (HistoryBrowse); индекс — в userHistory,
// draft — черновик, который был в поле на старте просмотра (↓ за новейшим возвращает его),
// requestedText — текст поля на момент последнего запроса страницы (поздняя страница
// применяется только когда поле с тех пор не менялось).
interface HistoryBrowse {
  index: number;
  draft: string;
  requestedText: string | null;
}

// Визуальная строка каретки в textarea: measureHeight меряет высоту текста (px),
// lineHeight — высоту одной строки. В префикс на позицию каретки ставится маркер
// нулевой ширины — он падает на ту же визуальную строку, что и каретка (с soft-wrap
// длина строки не выводится из \n: только измерением). Когда измерение недоступно
// (среды без layout — высоты не считаются): счёт по явным \n — без переноса он
// точен, с переносом консервативен: ↑ в конце перенесённого абзаца краем не считается.
export function caretVisualLines(
  value: string, selStart: number, measureHeight: (text: string) => number, lineHeight: number,
): { first: boolean; last: boolean } {
  const byLogicalLines = () => {
    const upto = (s: string) => (s.match(/\n/g)?.length ?? 0) + 1;
    const caret = upto(value.slice(0, selStart));
    const total = Math.max(upto(value), caret);
    return { first: caret === 1, last: caret === total };
  };
  if (!(lineHeight > 0) || value.length === 0) return byLogicalLines();
  const hPrefix = measureHeight(value.slice(0, selStart) + '\u200b');
  const hTotal = measureHeight(value);
  if (!Number.isFinite(hPrefix) || !Number.isFinite(hTotal) || hPrefix <= 0 || hTotal <= 0) return byLogicalLines();
  // Допуск 0.1 строки — на округление высоты в браузере: пограничная строка не должна
  // сдвигать номер каретки
  const caretLine = Math.max(1, Math.ceil(hPrefix / lineHeight - 0.1));
  const totalLines = Math.max(caretLine, Math.ceil(hTotal / lineHeight - 0.1));
  return { first: caretLine === 1, last: caretLine === totalLines };
}

// Стрелка без модификаторов и не в IME-составлении: Shift+↑ расширяет выделение (нативное
// поведение поля), стрелки состава IME принадлежат меню кандидатов
function isPlainArrowKey(e: React.KeyboardEvent<HTMLTextAreaElement>, key: 'ArrowUp' | 'ArrowDown'): boolean {
  return e.key === key && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.nativeEvent.isComposing;
}

function AdultComposer({
  sessionId,
  voicePersonaId,
  onSend,
  onStop,
  onAttach,
  isGenerating,
  mode,
  onModeChange,
  planAvailable = true,
  autoAllowTools,
  onRevokeAutoAllow,
  attachments,
  leadingChips,
  onRemoveAttachment,
  onAttachFiles,
  isMobile,
  offline,
  skills = [],
  personas = [],
  agents = [],
  selectedPersona = null,
  selectedAgentName = null,
  onCompanionChange,
  canPickCompanion,
  companionLocked,
  model,
  modelCatalog = null,
  onModelChange,
  chatStarted,
  effort,
  onEffortChange,
  participantIds = null,
  onCreateGroup,
  workLoop = null,
  onToggleWorkLoop,
  teamImplement = null,
  teamWavePulse = null,
  onToggleTeamImplementAuto,
  onDisableTeamImplement,
  onStopTeamImplement,
  onEnableTeamImplement,
  isFeatureKeyChat = false,
  teamFeatureId = null,
  isProjectChat = false,
  // ADR-016 §3.4: проект чата — для гейта отправки. Если exec недоступна
  // (например, локальный проект с офлайн-устройством), поле ввода блокируется
  // и показывается баннер с причиной. Не передаётся — гейт отключён (старый путь)
  project = null,
  onboarding = false,
  worktreeBranch = null,
  onToggleWorktree,
  voiceMode = false,
  onToggleVoiceMode,
  voiceStyle = VOICE_STYLE_TALK,
  awaitingResponse = false,
  speechPhase = 'idle',
  onHandsFreeActiveChange,
  onStopSpeech,
  onBargeSuppress,
  chatContext,
  promptSuggestion = null,
  rateWindow,
  restore = null,
  onReplaceAttachments,
  focusSignal,
  auroraColorHex,
  childFeatures,
  executorTask = null,
  userHistory,
  canLoadEarlier = false,
  isLoadingEarlier = false,
  onLoadEarlier,
}: ComposerProps) {
  // Детский набор (ADR-041 ред. 8): фича показывается, только если её ключ в списке
  // (default-deny). childSet === null — взрослый композер: ни один гейт ниже не действует.
  const childSet = childFeatures ? new Set(childFeatures) : null;
  const childHas = (k: string) => childSet?.has(k) ?? false;
  const asstName = useAssistantName();
  const addressee = dativeName(asstName);
  // Черновик per-session. Composer смонтирован с key={sessionId} (см. ChatPanel), поэтому
  // смена чата = полное перемонтирование, и text заново инициализируется из getDraft(sessionId).
  // Здесь — только write-through: сохраняем набранный текст в стор черновиков этого чата,
  // чтобы он пережил переключение и возвращение.
  const [text, setText] = useState(() => getDraft(sessionId));
  // Состояние листания отправленных запросов (Ф1, ↑/↓): индекс в userHistory + снимок
  // черновика. Ref, а не state: в поле показывается text, само листание не рисуется.
  // Сбрасывается: отправка (resetInput), смена чата (полное перемонтирование по key),
  // новый ввод (onChange). Состояние объявлено здесь, логика — у handleKeyDown.
  const historyBrowseRef = useRef<HistoryBrowse | null>(null);
  // Длина userHistory прошлого рендера: прирост = пришла ранняя страница
  const histLenRef = useRef(0);
  useEffect(() => {
    // Просматриваемый текст — не черновик: просмотренное сообщение не должно при
    // переключении чата записать черновик того чата (там свой черновик или пустое поле)
    if (historyBrowseRef.current) return;
    setDraft(sessionId, text);
  }, [sessionId, text]);
  // Режим поля ввода — выбранное run-действие основного объекта контекста («Нарисовать», «Песня»):
  // его текст уходит мимо агента через onSubmit и хранится отдельно от черновика чата
  const modeCtx: ActionModeCtx = { projectId: project?.id ?? null, sessionId };
  const turnContext = useChatContext(sessionId);
  useActionMemoryVersion();
  const kindCtx: ContextKindCtx = { projectId: project?.id ?? null, sessionId, isMobile: !!isMobile };
  const surface = composerSurfaceFor({
    primary: turnContext.primary, refs: turnContext.refs,
    api: turnContext.primary ? getKindApi(turnContext.primary.kind) : null, ctx: kindCtx,
  });
  const actionsOn = surface.surface === 'actions';
  // Метка вида («Отмечено: 2 ✕») — в панели кнопок поля, только на компьютере: на телефоне место нужно кнопке запуска
  const kindNote = actionsOn && !isMobile && turnContext.primary
    ? getKindApi(turnContext.primary.kind)?.note?.(kindCtx, turnContext.primary) ?? null : null;
  // Одна точка запуска с панелью «Контекст»: подпись, цена и run читаются из useActionRun
  const actionRun = useActionRun(sessionId, kindCtx);
  // Предвыбор вертикали применяет один хост поля, и вне рендера: затравка текста уходит в поле режима
  const [preset, setPreset] = useState<{ key: string; value: ActionPreset } | null>(null);
  const actionsKey = actionsOn ? surface.objectKey : null;
  useEffect(() => {
    if (!actionsOn || !turnContext.primary) return;
    const taken = takePreset(sessionId, surface.objectKey, turnContext.primary.by, surface.actions);
    if (!taken) return;
    setPreset({ key: `${surface.objectKey}:${taken.actionId}:${Date.now()}`, value: taken });
    if (taken.params) Object.entries(taken.params).forEach(([k, v]) => { if (typeof v !== 'boolean') actionRun.setParam(k, v); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- предвыбор появляется вместе с объектом
  }, [actionsKey, sessionId]);
  const actionMode = actionsOn && surface.action && actionRun.action
    ? actionComposerMode({ action: surface.action, run: actionRun, objectKey: surface.objectKey, preset })
    : null;
  const slotChips = useSlot<ComposerChipCtx>(SLOT_COMPOSER_CHIP);
  // Ярлыки «Картинка», «Звук», «Видео» (create видов контекста) превращают «＋» в меню; без них «＋» прикрепляет сразу
  const stripShortcuts = useCreateShortcuts(project?.id ?? null, sessionId);
  const [plusMenu, setPlusMenu] = useState<DOMRect | null>(null);
  // Мобильный остров (Ч3): шторка «+» и шторка «Режим прав» — обе открываются
  // из нижнего ряда; шторка режимов ещё и из раздела «Ход» шторки «+». Живут ВНУТРИ
  // Composer, а Composer перемонтируется по key=sessionId при смене чата — поэтому
  // открытая шторка чужого чата исчезает вместе с ним и не применяет режим к чужой сессии
  const [mobilePlusOpen, setMobilePlusOpen] = useState(false);
  const [mobileModeSheet, setMobileModeSheet] = useState(false);
  const [mobileAttachPicker, setMobileAttachPicker] = useState(false);
  // Ч6: шторка «Генерация» — открывается пунктом «Генерация» из раздела «Ход» шторки «+»
  const [mobileGenOpen, setMobileGenOpen] = useState(false);
  // Ч7: шторка «Голос» (пункт «Голос» в разделе «Ход» шторки «+») и экран «Разговор
  // без рук» — полноэкранный оверлей поверх чата. Петля при этом остаётся в Composer:
  // экран её view, источник правды — useHandsFree выше по коду
  const [mobileVoiceSheet, setMobileVoiceSheet] = useState(false);
  const [mobileHandsFree, setMobileHandsFree] = useState(false);
  // M2-B2: шторка «Настроить кнопки» (пункт «Настроить кнопки» раздела «Действия»
  // шторки «+»). Подтверждение переключения дерева — НЕ здесь: оно живёт в вызывающем
  // (ChatPanel.openWorktreeConfirm), иначе мобильный путь открывал бы ВТОРОЕ окно
  const [mobileButtonsOpen, setMobileButtonsOpen] = useState(false);
  // Ч6: «Сгенерировать» в шторке «Генерация» — заводим черновик выбранного вида тем же
  // create-API, что и ярлыки «Картинка/Звук/Видео» (черновик становится основным объектом);
  // промпт ложится в поле — человек продолжит в панели «Контекст» или отправит репликой.
  // Прямой запуск с промптом (идущая карточка в ленте) — quote→startJob-цепочка
  // контекстного механизма; шторка её не дублирует (см. отчёт Ч6).
  // Результат по факту (дефект 7a0472f9): тост «Черновик создан» — только после того,
  // как create.run вернул true; при отказе (false) причину человек видит на месте — её
  // тостует стор мутации вида, а неожиданное отклонение ловится здесь и не уходит
  // в необработанное
  const handleGenerate = async (kind: GenKind, text: string): Promise<void> => {
    const api = getKindApi(kind);
    if (!api?.create) {
      const label = kind === 'image' ? 'картинку' : kind === 'audio' ? 'звук' : 'видео';
      showToast('Генерация', `Пока нельзя создать: ${label}`, 'error');
      return;
    }
    setText(text);
    try {
      const ok = await api.create.run({ projectId: project?.id ?? null, sessionId, isMobile: true });
      if (!ok) return; // причина отказа — на месте, сторами мутаций вида
      showToast(api.create.title, 'Черновик создан — продолжите в панели «Контекст»');
    } catch (e) {
      showToast('Генерация', (e as Error)?.message || 'Не удалось создать черновик', 'error');
    }
  };
  // Меню с якорем само Esc не ловит
  useEffect(() => {
    if (!plusMenu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPlusMenu(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [plusMenu]);
  // Выбранное run-действие — режим поля, «Чат» — его отсутствие
  const modeId = actionMode ? ACTION_MODE_ID : null;
  const activeMode = actionMode;
  const [modeText, setModeText] = useState('');
  useEffect(() => {
    activeMode?.onTextChange?.(modeCtx, modeText);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- сообщаем только смену текста или режима
  }, [modeText, modeId, sessionId]);
  // Затравка поля режима (например, промпт последнего запуска картинки) — правила в
  // nextPrefill. Считаем от значения поля этого рендера, а не в updater'е setModeText:
  // updater с записью в ref StrictMode зовёт дважды
  const modePrefill = activeMode?.prefill?.(modeCtx) ?? null;
  const prefillKey = modePrefill ? `${modeId}:${modePrefill.key}` : null;
  const prefillRef = useRef<PrefillState>({ key: null, auto: null });
  // Черновик элемента (draftKey режима): сперва смена элемента, затем затравка — одним
  // эффектом, чтобы затравка видела уже подменённое поле (nextModeDraft)
  const draftKey = activeMode?.draftKey?.(modeCtx) ?? null;
  const draftRef = useRef<ModeDraftState>({ key: null });
  useEffect(() => {
    const d = nextModeDraft(draftRef.current, draftKey, modeText, prefillRef.current.auto, getGenDraftText);
    draftRef.current = d.state;
    const r = nextPrefill(prefillRef.current, prefillKey ? { key: prefillKey, text: modePrefill!.text } : null, d.field);
    prefillRef.current = r.state;
    if (r.field !== modeText) setModeText(r.field);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- подставляем только на новый повод или элемент
  }, [prefillKey, draftKey]);
  // Набранное — черновиком своего элемента на каждой правке. Кадр смены элемента пропускаем:
  // в поле ещё текст прежнего, его подменит эффект выше
  const draftWriteKey = useRef<string | null>(null);
  useEffect(() => {
    if (draftWriteKey.current !== draftKey) { draftWriteKey.current = draftKey; return; }
    setGenDraftText(draftKey, modeDraftText(modeText, prefillRef.current.auto));
  }, [modeText, draftKey]);
  // Преднастройка из раздела «Заметки»: «Спросить Claude про это» кладёт контекст
  // заметки в sessionStorage — забираем при появлении композера и по событию
  // (на случай, если чат уже открыт и композер смонтирован).
  // sessionId в deps: в воркспейсе смена чата НЕ ремоунтит композер (ChatPanel без key
  // по сессии), а затравка нового чата (startChatInProject при открытом чате того же
  // проекта) кладётся в sessionStorage до переключения — без повторного consume она бы
  // молча терялась. Реплика ложится ПОСЛЕ набранного, а не вместо: замена стирала
  // бы набранное (ревью R-Хв, MAJOR-1), а «prev ? prev : pending» теряло реплику
  // (ревью R-Ч2) — сложение держит оба. То же правило задокументировано у
  // prefillComposer в startChat.ts.
  // По событию поле получает фокус — спека плана (screens-chat.md) требует
  // «фокус в композере»; при mount текст кладётся без фокуса, чтобы клавиатура
  // не поднималась сама собой.
  // Повторная одна и та же затравка не дублируется: второй клик «Поправь план»
  // (тот же текст) не кладёт в поле вторую копию и не плодит разделители
  // (ревью R-Хв-2). Дедуп — по СОДЕРЖИМОМУ поля, а не по ref с прошлой затравкой
  // (ревью R-Хв-4): пользователь стёр поле — та же затравка снова ложится;
  // затравка в поле уже есть — не дублируется. Фокус по событию вызывается
  // всегда, включая подавленный дубль. Смена чата (key=session.id, ChatPanel)
  // перемонтирует композер: поле нового чата — отдельный черновик, условия
  // дедупа сбрасываются сами.
  useEffect(() => {
    const consume = (focus: boolean) => {
      const pending = sessionStorage.getItem('cc_pending_chat_prompt');
      if (!pending) return;
      sessionStorage.removeItem('cc_pending_chat_prompt');
      // Черновик из одних пробелов пуст — то же правило, что у гейта restore ниже:
      // висячего разделителя перед репликой не возникает (ревью R-Хв-2)
      setText(prev => (prev.includes(pending) ? prev : prev.trim() ? `${prev}\n${pending}` : pending));
      if (focus) textareaRef.current?.focus();
    };
    consume(false);
    const onPrefill = () => consume(true);
    window.addEventListener('cc-compose-prefill', onPrefill);
    return () => window.removeEventListener('cc-compose-prefill', onPrefill);
  }, [sessionId]);
  // Возврат прерванного сообщения по «Стоп» (фича «честная очередь», событие composer_restore).
  // Без append — только в ПУСТОЕ поле: набранный черновик пользователя важнее серверного
  // restore. С append (LS-2, поток отказа ручной отправки) текст дописывается в конец
  // черновика: набранное пока человек не затирается (инвариант: текст ручной реплики
  // не теряется), правило сложения то же, что у затравки «Спросить Claude про это» выше.
  // Гейт читает сохранённый черновик ЭТОГО чата — тот же источник, что и гейт режима
  // в ChatPanel: живое значение инпута равно ему здесь всегда (эффект синхронизации
  // черновика выше объявлен раньше и пишет его в том же коммите до этого эффекта),
  // поэтому режим и текст не могут разойтись. Режим здесь НЕ восстанавливаем —
  // restore-mode целиком ставит ChatPanel (единый владелец, спора за setMode нет).
  // text=null — прерван авто/агентский ход, восстанавливать нечего: композер не трогаем.
  // Защиты от повторного применения здесь нет и не нужно: команда разовая — ChatPanel гасит
  // её в сторе сразу после того, как её отработали оба владельца (см. consumeComposerRestore),
  // поэтому второй раз тот же restore до этого эффекта просто не доходит. Прежние ref-гарды
  // (applied-seq со сбросом при смене чата) как раз и воскрешали текст: seq — per-session
  // счётчик, сброс на переключении чата снимал фильтр с уже применённой команды.
  // Последний ход отправлен петлёй разговора, а не руками. Живёт рядом с эффектом
  // восстановления, потому что нужен только ему
  const loopSentRef = useRef(false);
  useEffect(() => {
    const r = restore;
    if (!r || r.seq === 0) return;
    // Гейт «черновик важнее» — только у замены (LS-2): append дописывается в конец
    // непустого черновика и его не пропускает
    if (!r.append && getDraft(sessionId).trim()) return;
    if (r.text == null) return;                      // нечего восстанавливать
    // Ход отправлен голосом и прерван выходом из разговора: возвращать сказанное в поле
    // нельзя. Человек этот текст не печатал и на экран не смотрит, а непустое поле подменит
    // кнопку режима на «Отправить» — войти в разговор снова будет нечем
    if (loopSentRef.current) { loopSentRef.current = false; return; }
    if (r.append) {
      const txt = r.text;
      // Правило Composer.tsx:930 (затравка «Спросить Claude про это»): непустой
      // черновик не стирается, реплика ложится после разделителя «\n»; черновик
      // из одних пробелов считается пустым — тот же гейт, что и у замены
      setText(prev => (prev.trim() ? `${prev}\n${txt}` : txt));
      if (r.attachedPaths && r.attachedPaths.length > 0) {
        // Вложения добавляются без дублей: текущие сохраняются, тот же путь
        // повторно не докладывается (список по-прежнему владеет ChatPanel)
        const add = r.attachedPaths.filter(p => !attachments.includes(p));
        if (add.length > 0) onReplaceAttachments?.([...attachments, ...add]);
      }
    } else {
      setText(r.text);
      if (r.attachedPaths && r.attachedPaths.length > 0 && onReplaceAttachments) {
        onReplaceAttachments(r.attachedPaths);
      }
    }
    textareaRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restore?.seq, sessionId]);

  // Внешний запрос фокуса (колонка «Стены» стала активной). Ждём кадр: композер
  // в этот момент ещё проявляется, а фокус на скрытом поле браузер игнорирует.
  useEffect(() => {
    if (!focusSignal) return;
    const id = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [focusSignal]);

  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // Гейт хода (ADR-016 §3.4): локальный проект с офлайн-устройством. Пересчёт по
  // смене project.capabilities или project.deviceId. Используем и в баннере, и в handleSend
  const execGate = useMemo(() => canRunTurn(project), [project?.capabilities, project?.deviceId]);
  // Прямой ввод человека при закрытом гейте получает честный отказ, а не очередь: ждать
  // устройство умеет только фоновая работа (ADR-016 §5). Кнопка видно недоступна
  // Участник общего проекта: ходы запускает только владелец (бэк, S1-7a), поэтому отправка
  // выключена у любого участника — читателю по роли, редактору до включения его ходов
  const participantGate = useMemo(() => participantComposerGate(project), [project?.myRole, project?.ownerDisplayName, project?.ownerUsername]);
  const isMember = isParticipant(project);
  // Проект общий (п.17 карты): глобальные персоны в выборе собеседника убраны у ВСЕХ,
  // включая владельца — не «я участник», а «проект общий»
  const isShared = isSharedProject(project);
  const execBlocked = composerExecBlocked(project, execGate.available, participantGate);
  const execDeviceOffline = project?.device?.online === false;
  // «Голос» — настройка чата, только владелец проекта (QA-P1F, зеркало бэкового
  // OwnerSettingsGate): участнику общего проекта кнопка режима разговора неактивна
  // с этой причиной; обычный проект и чат вне проекта — без изменений
  const voiceDeniedReason = ownerSettingsDeniedReason(project);
  // Опасный режим (bypass) ждёт подтверждения в модалке перед применением
  const [pendingMode, setPendingMode] = useState<Mode | null>(null);
  // Штаб «Командной реализации» думает (Э8): стадии интервью/планирования держат чат
  // в план-режиме, селектор показывает «план» и заблокирован — независимо от того,
  // что сейчас лежит в mode (после разблокировки значение снова приходит с бэкенда)
  const modeLocked = teamImplement ? teamImplementModeLocked(teamImplement) : false;
  const displayMode: Mode = modeLocked ? 'plan' : mode;
  // Пояснение залоченного селектора: десктоп — статичный каллаут в потоке (Майя ловила
  // перекрытие композера всплывающим пузырём), мобила — нижняя шторка (hover недоступен)
  const [lockInfoOpen, setLockInfoOpen] = useState(false);
  // Autocomplete скиллов
  const [showSkillsDropdown, setShowSkillsDropdown] = useState(false);
  const [skillQuery, setSkillQuery] = useState('');
  const skillWordStartRef = useRef(0);
  // Autocomplete @упоминаний персон: у взрослого — включён всегда; у детского набора — выключен
  // (списка персон ребёнку нет). isGroupChat нужен для ранжирования участников
  const isGroupChat = (participantIds?.length ?? 0) > 1;
  const mentionsActive = !childSet;
  const [showMentions, setShowMentions] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const mentionWordStartRef = useRef(0);
  // Словарь персон по id для поповера бейджа (Э2): исполнители задач волны резолвятся
  // через lookup. Строим через useMemo — массив personas меняется нечасто (при смене
  // чата), дешевле пересчёта на каждый ререндер поповера
  const personasById = useMemo(() => {
    const m: Record<string, Persona> = {};
    for (const p of personas) m[p.id] = p;
    return m;
  }, [personas]);
  // Кого можно упомянуть: персоны контекста, кроме персоны самого чата;
  // в групповом чате участники группы идут первыми
  const mentionable = (() => {
    if (!mentionsActive) return [];
    const base = personas.filter(p => p.id !== selectedPersona?.id);
    if (!isGroupChat) return base;
    const rank = (p: Persona) => participantIds!.includes(p.id) ? 0 : 1;
    return [...base].sort((a, b) => rank(a) - rank(b));
  })();
  // Раскрывашка «Обсудить с командой»: выбранная механика + её настройки живут здесь
  // (TeamDrawer — контролируемый компонент), тема пишется в само поле композера
  // Быстрые фразы: rect кнопки-триггера (открытый попап) и модалка правки набора
  const [phrasesAnchor, setPhrasesAnchor] = useState<DOMRect | null>(null);
  const [phrasesEditOpen, setPhrasesEditOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamMech, setTeamMech] = useState<TeamMechanicId | null>(null);
  const [teamSettings, setTeamSettings] = useState<TeamMechanicSettings>(DEFAULT_TEAM_SETTINGS);
  // «Обсудить с командой» — взрослая механика: у детского набора её нет вовсе
  const canDiscuss = !!sessionId && !onboarding && !childSet;
  // Контекст чата для меню механик (ADR-043 П9): штаб / ключевой чат фичи / обычный —
  // единственный вход скрытия рабочих одноходовок. teamImplement приходит уже
  // нормализованным (ChatPanel отдаёт null при выключенном режиме)
  const teamChatKind: TeamChatKind = teamImplement ? 'staff' : isFeatureKeyChat ? 'key' : 'normal';
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Флаг «последнее изменение text пришло из голосовой диктовки». В useEffect по text
  // проверяется: если стоит — докручиваем textarea до конца. Флаг, а не ветка в эффекте
  // изменения text: ручная правка середины поле вниз дёргать не должна, а режим разговора
  // поле вовсе не пишет (там ветка handsFreeRef.onRecognized)
  const voiceScrollPendingRef = useRef(false);
  const modeRef = useRef<HTMLDivElement>(null);
  // Замеры полосы контролов: по ним решается, сколько кнопок влезает в одну строку
  const stripRef = useRef<HTMLDivElement>(null);
  const fixedLeftRef = useRef<HTMLDivElement>(null);
  const badgesRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);

  // Ширина САМОЙ полосы, а не окна. Ступени раскладки губы раньше считались от isMobile
  // (ширина окна ≤600), и на планшете, телефоне в ландшафте и в сплите получалось так:
  // окно широкое → «десктопный» режим, а губа рядом со списком чатов узкая → пикеры
  // разворачивались в полные подписи, кнопки не сворачивались, и строка вылезала за край.
  // 0 — ещё не померили: до первого замера считаем полосу просторной, чтобы компактная
  // форма не мигала на первом кадре. offline в зависимостях — в офлайне полосы нет в DOM,
  // и наблюдателя надо переподписать на вернувшийся узел.
  const [stripWidth, setStripWidth] = useState(0);
  useEffect(() => {
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const read = () => setStripWidth(el.clientWidth);
    const ro = new ResizeObserver(read);
    ro.observe(el);
    read();
    return () => ro.disconnect();
  }, [offline]);
  // Флаги активных пилюль — нужны pickLayout выше, до modeButton и трёх пикеров правой
  // группы. Сама полоса состояния рендерится позже, но компактность пилюли механики,
  // видимость чипа «Авто» и увод бейджей в «⋯» считаются строго от этих трёх флагов
  const hasTP = !!teamMech;
  const hasKR = !!teamImplement && !!onToggleTeamImplementAuto && !!onDisableTeamImplement;
  const hasLoop = !!workLoop?.active && !!onToggleWorkLoop;

  // Ширина полосы раскладки: форма правой группы + свёрнутые формы бейджей по бюджету.
  // До первого замера (stripWidth === 0) возвращаем «середину» (B / C-m), чтобы первый
  // кадр не мигнул «слова → иконки» после ResizeObserver — промах на ступень тут
  // незаметен, а двойной ререндер A→C бросается в глаза
  // leftBudget — сумма ширин видимых левых кнопок + зазоры. Приоритет «сначала правые
  // сжимаются»: пока левая держится, правая учитывает её в бюджете и сжимается раньше,
  // чем выбросила бы левые в «⋯» (useToolbarOverflow держит их формой forceAllVisible).
  // Лёгкий массив ключей ниже не зависит от button-нод (те создаются в JSX позже по
  // условиям) и нужен только для счёта видимых элементов через useActionVisibility
  // Стабильный порядок: до useToolbarOverflow и других условных хуков
  const composerVis = useActionVisibility('composer', ['slash', 'loop', 'worktree']);
  const collapsibleKeyCount = (['attach', 'slash', 'loop', 'worktree', 'discuss'] as const)
    .filter(k => composerVis.isVisible(k)).length;
  const leftButtonW = STRIP_BUTTON_NOMINAL[isMobile ? 'm' : 'd'];
  const stripGap = isMobile ? 6 : 4;
  const leftBudget = collapsibleKeyCount > 0
    ? collapsibleKeyCount * (leftButtonW + stripGap) - stripGap
    : 0;
  const layout = pickLayout(stripWidth, hasTP, hasKR, hasLoop, !!isMobile, leftBudget);
  const rightForm: StripForm = layout.rightForm;
  // Подписи правой группы теряются по лестнице: уровень усилия в плашке модели (с формы B),
  // собеседник (с B2), модель (только в C)
  const compactStrip = rightForm === 'C';
  const widePickers = rightForm === 'A-wide';
  // У ребёнка правой группы нет вовсе (ни модели, ни собеседника — см. рендер полосы):
  // её номинал в бюджете — фантом, который на узкой полосе выталкивает «＋» из ряда.
  // Ребёнку — честный ноль; взрослому — как раньше
  const rightWidth = childSet ? 0 : layout.rightWidth;
  const compactTeamPill = layout.compactTeamPill;
  const autoChipVisible = layout.autoChipVisible;
  const loopInMenu = layout.loopInMenu;
  const krInMenu = layout.krInMenu;
  // Плашка «модель · усилие» получает maxTriggerWidth = model + effort по форме (из таблицы
  // номиналов — STRIP_RIGHT_MAX, см. lib/composerStrip). B2/C-форма у собеседника — компактная,
  // companionLabel=null передаём чтобы CompanionSelector не пытался выставить maxWidth на
  // короткой форме (там собственный compactStyle)
  const rightMax = STRIP_RIGHT_MAX[rightForm];
  // Номиналы пилюль в выбранной форме — нужны и teamPill (для maxWidth),
  // и useToolbarOverflow (сумма). Бейджи, ушедшие в «⋯», дают 0 — кнопка «⋯»
  // учитывается отдельно хуком через свой счёт
  const dKey = isMobile ? 'm' : 'd';
  const tpPillW = STRIP_PILL_NOMINAL.teamPill[compactTeamPill ? 'compact' : 'full'][dKey];
  const krBadgeW = STRIP_PILL_NOMINAL.teamImplementBadge[autoChipVisible ? 'full' : 'noauto'][dKey];
  const loopPillW = STRIP_PILL_NOMINAL.loopPill[dKey];

  // Режим разговора активен — зеркало фазы петли для колбэков движка распознавания.
  // Объявлено ДО useVoiceInput: маршрут распознанного текста (буфер петли или поле ввода)
  // и признак quiet читаются синхронно, в момент события движка
  const talkActiveRef = useRef(false);
  // Колбэки петли доступны только после её объявления (ниже) — держим ссылку
  const handsFreeRef = useRef<{ onRecognized: (t: string) => void; onCycleEnd: () => void; onCycleError: (c: string) => void; onMisheard: () => void } | null>(null);
  // Буфер петли на момент конца цикла: пустой буфер после cycleEnded = бесплодный
  // цикл (движок не отдал ни слова). Читается в onEnd ниже для детектора конфликта
  // амплитуды; ref обновляется эффектом ниже, где буфер уже известен
  const talkBufferRef = useRef('');

  // Голосовой ввод целиком в хуке: распознанное дописываем к тексту, а при мёртвом
  // движке просто ставим фокус — диктовать будет системный ввод клавиатуры.
  // В режиме разговора текст идёт в буфер петли (иначе появление текста в поле сделало бы
  // из кнопки режима «Отправить» и намусорило в черновике), а тосты ведёт сама петля
  const { hasSpeech, isListening, recSeconds, startMic, stopMic } = useVoiceInput({
    onResult: chunk => {
      if (talkActiveRef.current) handsFreeRef.current?.onRecognized(chunk);
      else {
        setText(prev => (prev ? prev + ' ' + chunk : chunk));
        // Диктовка идёт без фокуса в поле, поэтому браузер не подтягивает вид к каретке —
        // сами уводим textarea в конец, чтобы человек видел хвост распознанного.
        // Прокрутку делает отдельный эффект по text (см. voiceScrollPendingRef ниже):
        // он срабатывает ПОСЛЕ коммита нового текста в DOM, поэтому scrollHeight считается
        // уже по свежему содержимому. requestAnimationFrame здесь гонку проигрывал:
        // его колбэл мог выполниться раньше коммита, и scrollHeight брался по старому тексту.
        voiceScrollPendingRef.current = true;
      }
    },
    onKeyboardFallback: () => textareaRef.current?.focus(),
    // Движок реально слышит звук — снимает подозрение раннего детектора конфликта
    onHeard: () => { if (talkActiveRef.current) reportEngineHeardRef.current?.(); },
    // Движок захватил аудио: до этого момента детектору судить не о чем
    onCycleStart: () => { if (talkActiveRef.current) reportCycleStartRef.current?.(); },
    onEnd: () => {
      if (!talkActiveRef.current) return;
      // Бесплодный цикл: буфер петли пуст — движок не услышал ни слова. Корм
      // детектора конфликта амплитуды (наш getUserMedia голос слышит, движок —
      // нет → второй захват перехватил микрофон)
      reportCycleEndRef.current?.(talkBufferRef.current.trim() === '');
      handsFreeRef.current?.onCycleEnd();
    },
    onError: code => {
      if (!talkActiveRef.current) return;
      // micDead — смерть движка: канарейке амплитуды важно знать о ней (конфликт
      // захватов?), самому автомату её передаст onCycleError ниже
      if (code === 'mic-dead') reportMicDeadRef.current?.();
      handsFreeRef.current?.onCycleError(code);
    },
    quiet: () => talkActiveRef.current,
  });

  // Автозапуск «Обсудить с командой» — чат открыт через «Созвать команду» из центра
  // команды: раскрываем панель механик
  useEffect(() => {
    if (!sessionId || !canDiscuss) return;
    if (sessionStorage.getItem('cc_auto_discuss') === sessionId) {
      sessionStorage.removeItem('cc_auto_discuss');
      // eslint-disable-next-line react-hooks/set-state-in-effect -- одноразовое открытие «Команды» по флагу из sessionStorage
      setTeamOpen(true);
    }
  }, [sessionId, canDiscuss]);

  // Закрытие меню режимов (и каллаута лока, Э8) по клику вне него
  useEffect(() => {
    if (!modeMenuOpen && !lockInfoOpen) return;
    const onDown = (e: MouseEvent) => {
      if (modeRef.current && !modeRef.current.contains(e.target as Node)) {
        setModeMenuOpen(false);
        setLockInfoOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [modeMenuOpen, lockInfoOpen]);

  // Низ мобильного меню режимов — по позиции кнопки (fixed во всю ширину чуть выше неё).
  // Меряем в layout-эффекте: читать ref в рендере нельзя, а число без изменений
  // не триггерит ререндер (setState с тем же значением выходит сразу).
  const [modeMenuBottom, setModeMenuBottom] = useState(80);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- меряем каждый рендер, пока меню открыто: позиция кнопки плавает от высоты композера
  useLayoutEffect(() => {
    if (!modeMenuOpen || !isMobile) return;
    const r = modeRef.current?.getBoundingClientRect();
    setModeMenuBottom(r ? window.innerHeight - r.top + 6 : 80);
  });

  const hasText = (activeMode ? modeText : text).trim().length > 0;

  // Обновление состояния autocomplete при каждом изменении текста
  const updateSkillDropdown = useCallback((newText: string, cursorPos: number) => {
    // Ищем слово под курсором: от курсора назад до пробела/переноса
    let wordStart = cursorPos - 1;
    while (wordStart >= 0 && newText[wordStart] !== ' ' && newText[wordStart] !== '\n') wordStart--;
    wordStart++;
    const word = newText.slice(wordStart, cursorPos);
    if (!childSet && skills.length > 0 && word.startsWith('/')) {
      skillWordStartRef.current = wordStart;
      setSkillQuery(word.slice(1));
      setShowSkillsDropdown(true);
    } else {
      setShowSkillsDropdown(false);
    }
    // @упоминание персоны — тот же принцип, что и /скилл
    if (mentionable.length > 0 && word.startsWith('@')) {
      mentionWordStartRef.current = wordStart;
      setMentionQuery(word.slice(1));
      setShowMentions(true);
    } else {
      setShowMentions(false);
    }
  }, [skills.length, mentionable.length]);

  const handleMentionSelect = useCallback((p: Persona) => {
    const wordStart = mentionWordStartRef.current;
    const before = text.slice(0, wordStart);
    const after = text.slice(wordStart + 1 + mentionQuery.length); // +1 за @
    const inserted = '@' + p.handle + ' ';
    const newText = before + inserted + after.trimStart();
    setText(newText);
    setShowMentions(false);
    setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        const pos = (before + inserted).length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    }, 0);
  }, [text, mentionQuery]);

  const handleSkillSelect = useCallback((skill: SkillInfo) => {
    const wordStart = skillWordStartRef.current;
    const before = text.slice(0, wordStart);
    const after = text.slice(wordStart + 1 + skillQuery.length); // +1 за /
    const inserted = '/' + skill.name + (skill.argumentHint ? ' ' : ' ');
    const newText = before + inserted + after.trimStart();
    setText(newText);
    setShowSkillsDropdown(false);
    setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        const pos = (before + inserted).length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    }, 0);
  }, [text, skillQuery]);

  const handleSlashButton = useCallback(() => {
    const el = textareaRef.current;
    const pos = el ? (el.selectionStart ?? text.length) : text.length;
    const before = text.slice(0, pos);
    const after = text.slice(pos);
    const needSpace = before.length > 0 && before[before.length - 1] !== ' ' && before[before.length - 1] !== '\n';
    const inserted = (needSpace ? ' ' : '') + '/';
    const newText = before + inserted + after;
    setText(newText);
    const newPos = pos + inserted.length;
    updateSkillDropdown(newText, newPos);
    setTimeout(() => {
      if (el) { el.focus(); el.setSelectionRange(newPos, newPos); }
    }, 0);
  }, [text, updateSkillDropdown]);

  // Авторазмер textarea под содержимое (до 200px, дальше — скролл внутри поля).
  // Поле всегда занимает свою строку во всю ширину композера, поэтому подгонять
  // раскладку под длину текста больше не нужно.
  const autoResize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    // Прямая DOM-мутация осознанно: высота поля не должна гонять ререндер на каждый ввод
    // eslint-disable-next-line react-hooks/immutability -- стиль DOM-узла из эффекта, не рендер-данные
    el.style.height = 'auto';
    // Пустое поле не меряем: Chrome включает в scrollHeight перенесённый плейсхолдер, и в
    // узком поле («Чат» на мобиле, длинное имя ассистента) пустое поле вставало на две-три
    // строки. Высота 'auto' — это rows=1, дотянутая до minHeight режима
    if (!el.value) return;
    // Текст укладывается в высоту 'auto' — её и оставляем. scrollHeight браузер округляет до
    // целого, а 'auto' у одной строки дробная (22,5 + 12 = 34,5): на зуме 110/125 % явные
    // 35px на первой букве меняли высоту композера на долю пикселя, и прыгали лента и верхняя
    // губа. Допуск в пиксель — то самое округление
    if (el.scrollHeight <= el.clientHeight + 1) return;
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  }, []);

  // isListening в зависимостях не для красоты: на время записи textarea размонтирована
  // (вместо неё полоса с волной), распознанные куски копятся в text вхолостую — ref пустой.
  // Возвращается поле уже НОВЫМ узлом, без inline-высоты прошлого, то есть в одну строку
  // при большом тексте; text при этом не меняется, и по нему эффект не сработал бы.
  // Слушаем видимое значение поля, а не text: у режима подсистемы свой буфер modeText, и
  // смена режима, prefill промпта и очистка после отправки меняют value без события ввода —
  // иначе поле держало бы высоту прошлого буфера.
  // Режим в зависимостях отдельно от значения: у режима подсистемы minHeight 78 и другая
  // ширина поля, авторазмер пустого поля пишет inline-высоту 78px — при смене режима с
  // одинаковыми буферами (оба пустые после отправки промпта) value не меняется, и «Чат»
  // остался бы растянутым на три строки
  const fieldValue = activeMode ? modeText : text;
  const fieldModeId = activeMode ? modeId : null;
  useEffect(() => {
    autoResize();
  }, [fieldValue, fieldModeId, isListening, autoResize]);

  // Голосовая диктовка: после коммита нового текста уводим textarea в конец.
  // Эффект стоит ПОСЛЕ useEffect [fieldValue, autoResize] выше — React выполняет эффекты
  // одного рендера в порядке объявления, поэтому к моменту срабатывания этого autoResize
  // уже обновил высоту и scrollHeight соответствует новому содержимому. Сбрасываем флаг
  // сразу, чтобы повторный запуск эффекта (напр. при быстром апдейте text из иной ветки)
  // поле не дёргал вниз
  useEffect(() => {
    if (!voiceScrollPendingRef.current) return;
    voiceScrollPendingRef.current = false;
    autoResize();
    const el = textareaRef.current;
    // Пишем не в сам ref, а в scrollTop DOM-узла: прокрутка поля к концу — императивная
    // операция, декларативного эквивалента у неё нет
    // eslint-disable-next-line react-hooks/immutability
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, autoResize]);

  const resetInput = () => {
    // Отправка завершает просмотр (Ф1): послать просмотренное как есть — это решение,
    // а не черновик; следующий ↑ начинает просмотр заново, с новой истории
    historyBrowseRef.current = null;
    setText('');
    setDraft(sessionId, '');
    if (textareaRef.current) {
      // eslint-disable-next-line react-hooks/immutability -- сброс высоты DOM-узла из обработчика отправки
      textareaRef.current.style.height = '34px';
    }
  };

  // Замок двойной отправки (Ч3, конкурентность): пока предыдущий handleSend не дошёл
  // до конца (включая await внутри — onEnableTeamImplement, onToggleWorkLoop), повторный
  // тап по «Отправить» второй ход не шлёт. Десктоп получает тот же замок — двойной
  // клик по кнопке или Enter+клик шлёт одно сообщение
  const sendLockRef = useRef(false);
  // overrideText — отправка мимо поля ввода (режим разговора шлёт свой буфер): текст
  // берётся из аргумента, а resetInput() НЕ зовётся, иначе петля затирала бы недописанный
  // черновик пользователя вместе с высотой поля.
  // mechOverride — механика хода от вызывающего (мобильная шторка Ч5д передаёт выбранную
  // в ней): иначе берётся teamMech из состояния.
  // Возвращает, ушёл ли ход: петля разговора по false возвращается слушать
  const handleSend = async (overrideText?: string, mechOverride?: TeamMechanicId | null): Promise<boolean> => {
    // Двойной тап по «Отправить» — одно сообщение: второй вызов в полёте отклоняется
    if (sendLockRef.current) return false;
    sendLockRef.current = true;
    try {
      return await handleSendUnlocked(overrideText, mechOverride);
    } finally {
      sendLockRef.current = false;
    }
  };
  const handleSendUnlocked = async (overrideText?: string, mechOverride?: TeamMechanicId | null): Promise<boolean> => {
    // ADR-016 §3.4: локальный проект с недоступной exec (устройство офлайн/нет
    // харнеса). Причину уже показал баннер над полем, здесь только гасим Enter
    if (execBlocked) return false;
    // Режим подсистемы: текст — её, агенту ничего не уходит. Отказ вклада (исключение) —
    // текст остаётся в поле
    if (activeMode && overrideText === undefined) {
      const mt = modeText.trim();
      if (!mt) return false;
      try {
        await activeMode.onSubmit(modeCtx, mt);
        setModeText('');
        return true;
      } catch {
        return false;
      }
    }
    const t = (overrideText ?? text).trim();
    // Обычная отправка руками снимает пометку голосового хода: её текст человек писал сам,
    // и вернуть его в поле при прерывании — правильное поведение
    if (overrideText === undefined) loopSentRef.current = false;

    // Механика хода: выбранная в состоянии (раскрывашка/пилюля) либо override вызывающего
    // (мобильная шторка Ч5д передаёт выбранную в ней)
    const mech = mechOverride ?? teamMech;

    // Режим «Командная реализация»: обвязки нет — включаем режим на сессии и отправляем
    // тему обычным сообщением, дальше чат работает штабом (планирование → волны → проверка)
    if (mech === 'implementMode') {
      if (!t) { setTeamOpen(true); return false; }
      // Вне проекта команды нет — состав обязателен (подсказка в зоне настроек)
      if (!isProjectChat && teamSettings.participants.length === 0) { setTeamOpen(true); return false; }
      // Режим уже включён — сообщение уходит как новая вводная, не пересобирая состояние
      if (!teamImplement && onEnableTeamImplement) {
        try {
          await onEnableTeamImplement({
            autoWaves: teamSettings.modeAutoWaves,
            executorPersonaIds: teamSettings.participants.map(p => p.id),
          });
        } catch {
          // Включение не удалось (причину уже показал тост) — вводную НЕ отправляем
          // обычным сообщением (M11): текст остаётся в поле, механика не сбрасывается,
          // человек может повторить или разобраться с причиной отказа
          return false;
        }
      }
      setLastMechanic(sessionId, 'implementMode');
      // Отказ отправки (onSend бросил) — шторка/раскрывашка остаются открытыми,
      // текст цел в поле: человек может повторить или разобраться с причиной
      try {
        await onSend(t, attachments);
      } catch {
        showToast('Командная реализация', 'Не удалось отправить — текст сохранён в поле', 'error');
        return false;
      }
      setTeamMech(null);
      setTeamOpen(false);
      setTeamSettings(DEFAULT_TEAM_SETTINGS);
      if (overrideText === undefined) resetInput();
      return true;
    }

    // Командный ход: текст поля — тема, обвязка собирается buildTeamTurnText
    if (mech) {
      // Валидация: тема обязательна везде, кроме QA-цикла и ревью/красной команды
      // (они работают по текущему диффу/контексту); дискуссии и командной реализации
      // нужен хотя бы один участник (подсказка — в зоне настроек)
      const topicOptional = mech === 'qa' || mech === 'review' || mech === 'redteam';
      if (!t && !topicOptional) { setTeamOpen(true); return false; }
      if ((mech === 'discuss' || mech === 'implement') && teamSettings.participants.length === 0) { setTeamOpen(true); return false; }
      // Автопилот работает только через цикл «до готово»: включаем work-loop ДО отправки
      // (PUT /chats/{id}/loop), только если он ещё не активен. Включение может не удаться
      // (чат занят, 4xx/5xx, обрыв) — тогда ход НЕ отправляем (как с «Командной реализацией»
      // выше): иначе человек думает, что автопилот работает, а ушёл один обычный ход
      if (mech === 'autopilot' && !workLoop?.active && onToggleWorkLoop) {
        try {
          await onToggleWorkLoop();
        } catch {
          return false;
        }
      }
      setLastMechanic(sessionId, mech);
      // Отказ отправки (onSend бросил) — шторка/раскрывашка остаются открытыми,
      // текст цел в поле, тост-ошибка: контракт Ч5д, повтор возможен
      try {
        await onSend(buildTeamTurnText(mech, t, teamSettings, chatContext), [], { auto: true });
      } catch {
        showToast('Командный ход', 'Не удалось отправить — текст сохранён в поле', 'error');
        return false;
      }
      setTeamMech(null);
      setTeamOpen(false);
      setTeamSettings(DEFAULT_TEAM_SETTINGS);
      if (overrideText === undefined) resetInput();
      return true;
    }

    if (!t && attachments.length === 0) return false;
    onSend(t, attachments);
    if (overrideText === undefined) resetInput();
    return true;
  };

  // Ч5д: мобильный ход штаба идёт через ТЕ ЖЕ гейты, что и десктопный — handleSend
  // (sendLockRef: замок двойного тапа) → handleSendUnlocked (execBlocked, ветка
  // activeMode, валидация темы/участников). Механика уже выбрана в шторке (состояние
  // teamMech); null — дискуссия по умолчанию. При успехе ветка mech сама закрывает
  // шторку и чистит поле; при отказе возвращается false — шторка открыта, текст цел,
  // тост-ошибку вешает сама ветка
  const startTeamDiscussion = async (): Promise<boolean> => {
    return await handleSend(undefined, teamMech ?? 'discuss');
  };

  // Хвост выхода из разговора. ДВЕ разновидности — прерывание хода в них НЕ одно и то же:
  // полный exitTalk — «человек явно сказал прекрати» (кнопка, голосовое «стоп»): прерываем
  //   ход и гасим режим;
  // quietExitTalk — размонтирование (уход в другой чат/раздел): ход живёт на сервере и
  //   фронта не требует, обычный уход из чата его никогда не прерывал. Гасим ТОЛЬКО
  //   режим (PUT voiceMode=false), озвучка «в пустоту» не играёт — её гейтит живой чат.
  // Реализации пишутся в refs эффектом (не в рендере): cleanup размонтирования и колбэки
  // хука всегда дёргают свежую версию, а объявлены выше useHandsFree, куда уходят как
  // onVoiceExit
  const exitTalkRef = useRef<(() => void) | null>(null);
  const exitTalk = useCallback(() => { exitTalkRef.current?.(); }, []);
  const quietExitTalkRef = useRef<(() => void) | null>(null);
  const quietExitTalk = useCallback(() => { quietExitTalkRef.current?.(); }, []);

  // Режим разговора: автомат петли (слушаю → окно отмены → отправка → ход → озвучка →
  // снова слушаю). Объявлен строго ВЫШЕ раннего return по offline — иначе на пропадании
  // связи число хуков разъезжается
  const handsFree = useHandsFree({
    isGenerating,
    awaitingResponse,
    speechPhase,
    offline: !!offline,
    isListening,
    startMic,
    stopMic,
    // Помечаем ход как голосовой: если его прервут выходом из разговора, бэкенд пришлёт
    // composer_restore, и сказанное вернулось бы в поле ввода (см. эффект восстановления)
    onSend: (t) => { loopSentRef.current = true; return handleSend(t); },
    onStop,
    activeRef: talkActiveRef,
    // Голосовая команда выхода («стоп»): петля уже погашена редьюсером, здесь только
    // общий хвост выхода — прерывание хода и PUT voiceMode=false (Р3)
    onVoiceExit: exitTalk,
    // Барж-ин: подавление озвучки перебитого хода ведёт ChatPanel (обе точки озвучки там)
    onBargeSuppress,
    voicePersonaId,
  });
  useEffect(() => { handsFreeRef.current = handsFree; });
  const talkActive = handsFree.active;
  // Вслух идёт пересказ, а не весь ответ. Признак СТИЛЯ (то есть устройства), а не
  // состояния озвучки и не отдельного режима кнопки: на поведение кнопки он не влияет
  const digestVoice = voiceStyle === VOICE_STYLE_DIGEST;
  // Диагностика петли: фазы и старт/стоп. Дамп сохраняется при остановке —
  // его можно вытащить с телефона через window.__talkDiag() или localStorage
  useEffect(() => { talkDiag('loop: фаза', handsFree.phase); }, [handsFree.phase]);
  useEffect(() => {
    if (talkActive) talkDiag('loop: START петли разговора');
    else { talkDiag('loop: STOP петли разговора'); talkDiagSave(); }
  }, [talkActive]);
  // Зеркало буфера петли: onEnd движка читает его синхронно, чтобы решить,
  // был ли цикл бесплодным (пустой буфер = ни слова не распознано)
  useEffect(() => { talkBufferRef.current = handsFree.buffer; });
  // Зеркало петли для ChatPanel: поточная озвучка хода гейтится по нему. Ref, а не
  // пропс-значение: значение живёт у родителя, оттуда же приходит с гейтом голосового
  // режима — здесь только честно сообщаем текущее состояние петли
  useEffect(() => { onHandsFreeActiveChange?.(talkActive); }, [talkActive, onHandsFreeActiveChange]);

  // Aurora-сияние: живёт в карточке композера при активной петле разговора И при
  // озвучке ответа в голосовом режиме без петли. Цвет — по фазе петли, дыхание —
  // амплитуда голоса (см. useMicLevel). Поток амплитуды открыт только в
  // микрофонных фазах петли — та же эхо-дисциплина
  const auroraVisible = talkActive || (voiceMode && speechPhase !== 'idle');
  const auroraRef = useRef<HTMLDivElement>(null);
  // Над карточкой стоит верхняя губа (строка контекста, ChatPanel): сияние встаёт от
  // её верхней кромки, а не от кромки карточки — иначе свет ложится на саму губу.
  // Сдвиг = расстояние от верха губы до верха карточки; меряем живьём, потому что
  // высота губы на телефоне плавает, а между ней и карточкой бывает раскрывашка команды
  const [auroraLift, setAuroraLift] = useState(0);
  useLayoutEffect(() => {
    const card = auroraVisible ? auroraRef.current?.parentElement : null;
    const stack = card?.closest<HTMLElement>('[data-composer-stack]');
    if (!card || !stack) { setAuroraLift(0); return; }
    const measure = () => {
      const lip = stack.querySelector<HTMLElement>('[data-context-row]');
      setAuroraLift(lip ? Math.max(0, Math.round(card.getBoundingClientRect().top - lip.getBoundingClientRect().top)) : 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(stack);
    return () => ro.disconnect();
  }, [auroraVisible]);
  // Луп дыхания живёт всё время видимости сияния (пульсы звуков должны дышать и в
  // фазах хода/озвучки), поток амплитуды — только в микрофонных фазах петли,
  // речевой псевдо-паттерн — пока играет озвучка ответа (микрофон закрыт, честной
  // амплитуды нет). Вне петли озвучка видна по speechPhase
  const auroraMicActive = talkActive && (handsFree.phase === 'listening' || handsFree.phase === 'pending');
  const auroraSpeechActive = talkActive ? handsFree.phase === 'speaking' : speechPhase !== 'idle';
  const {
    reportMicDead: reportMicDeadToAurora,
    reportCycleEnd: reportCycleEndToAurora,
    reportEngineHeard: reportEngineHeardToAurora,
    reportCycleStart: reportCycleStartToAurora,
  } = useMicLevel({
    active: auroraVisible,
    micActive: auroraMicActive,
    speechActive: auroraSpeechActive,
    targetRef: auroraRef,
    // Конфликт пойман на лету: поток амплитуды уже погашен детектором, петле
    // остаётся сказать человеку, что не расслышали, и открыть микрофон заново
    onEarlyConflict: () => { if (talkActiveRef.current) handsFreeRef.current?.onMisheard(); },
  });
  // useVoiceInput объявлен ВЫШЕ и его onError уже позвал канарейку — держим
  // актуальную ссылку для объявления ниже по файлу, не копию на момент рендера
  const reportMicDeadRef = useRef(reportMicDeadToAurora);
  useEffect(() => { reportMicDeadRef.current = reportMicDeadToAurora; });
  const reportCycleEndRef = useRef(reportCycleEndToAurora);
  useEffect(() => { reportCycleEndRef.current = reportCycleEndToAurora; });
  const reportEngineHeardRef = useRef(reportEngineHeardToAurora);
  useEffect(() => { reportEngineHeardRef.current = reportEngineHeardToAurora; });
  const reportCycleStartRef = useRef(reportCycleStartToAurora);
  useEffect(() => { reportCycleStartRef.current = reportCycleStartToAurora; });

  // Отсчёт окна отмены (2 секунды) — только для подписи в полосе ввода; сам таймер
  // ведёт автомат петли
  const [pendingLeft, setPendingLeft] = useState(0);
  useEffect(() => {
    if (handsFree.phase !== 'pending') return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- визуальный отсчёт окна отмены
    setPendingLeft(2);
    const id = setInterval(() => setPendingLeft(v => Math.max(0, v - 1)), 1000);
    return () => clearInterval(id);
  }, [handsFree.phase]);

  // ЗАПРОШЕННОЕ значение голосового режима: PUT летит асинхронно, и второй тап должен
  // сверяться с ним, а не с пропом. Иначе двойной тап оставлял бы режим включённым на
  // сервере при выключенной петле — чат отвечает коротко и вслух, хотя человек «всё выключил»
  const voiceModeWantedRef = useRef(voiceMode);
  useEffect(() => { voiceModeWantedRef.current = voiceMode; }, [voiceMode]);

  // Реализации хвостов выхода: пишутся в refs эффектом (не в рендере), чтобы cleanup
  // размонтирования и колбэки хука всегда дёргали свежую версию — с актуальными
  // фазой петли и пропсами
  useEffect(() => {
    const disableVoiceMode = () => {
      if (!voiceModeWantedRef.current) return;
      voiceModeWantedRef.current = false;
      void Promise.resolve(onToggleVoiceMode?.(false)).catch(() => {
        // Сервер остался во включённом состоянии — ref обязан это отражать, иначе
        // следующий тап пошлёт то же самое значение и режим залипнет (тост уже показан)
        voiceModeWantedRef.current = true;
      });
    };
    exitTalkRef.current = () => {
      if (isGenerating || handsFree.phase === 'sending' || handsFree.phase === 'waiting') onStop();
      disableVoiceMode();
    };
    quietExitTalkRef.current = disableVoiceMode;
  }, [isGenerating, handsFree.phase, onStop, onToggleVoiceMode]);

  // Честное гашение режима при уходе из чата/раздела: Composer размонтируется вместе с
  // петлёй (смена чата — key, другой раздел — уходит вся страница), и без PUT здесь
  // режим оставался бы «наполовину живым» — кнопка подсвечена, озвучка ходит, а слушает
  // никто. Гасим ТОЛЬКО живую петлю: режим, включённый без петли (только озвучка),
  // человек не выключал. Ход при этом НЕ прерываем — см. quietExitTalk. Активность на
  // момент выхода читается из talkActiveRef: его пишет сам хук петли (useEffect), и на
  // размонтировании значение ещё живо
  useEffect(() => {
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- это не DOM-ref, а булево зеркало фазы петли: хук пишет его useEffect'ом, и при размонтировании (cleanup идёт ДО эффектов хука) значение ещё не сброшено — читать здесь корректно
      if (talkActiveRef.current) quietExitTalk();
    };
  }, [quietExitTalk]);

  // Тап по кнопке режима. Синхронная часть жеста (прайминг аудио и старт микрофона) идёт
  // ДО любого await: политика autoplay и разрешение микрофона живут только внутри жеста
  const handleVoiceButton = () => {
    talkDiag('tap: кнопка режима разговора', { talkActive, voiceStyle });
    if (talkActive) {
      // В разговоре у кнопки ОДИН смысл — «прекрати»: заткнуть чтение, прервать ход,
      // выйти из режима. Разбирать, в какой фазе мы сейчас, человеку на ходу некогда,
      // а других кнопок в этот момент на экране нет
      onStopSpeech?.();
      handsFree.stop();
      // Тап при активной петле выключает и сам голосовой режим (Р3): прерывание хода
      // (если идёт) и PUT — общим хвостом выхода
      exitTalk();
      return;
    }
    if (!hasSpeech || isMicKeyboardFallback()) {
      talkDiag('tap: отказ — hasSpeech', hasSpeech, 'keyboardFallback', isMicKeyboardFallback());
      showToast('Разговор', 'Распознавание речи на этом устройстве недоступно');
      return;
    }
    if (workLoop?.active) {
      showToast('Разговор', 'Идёт цикл «до готово» — разговор запустится после него');
      return;
    }
    // Во время хода место кнопки режима занимает «Стоп» генерации, так что штатно сюда
    // не попасть — гейт страхует гонку (ход стартовал между отрисовкой и тапом)
    if (isGenerating) {
      showToast('Разговор', 'Идёт ответ — дождитесь его или остановите ход');
      return;
    }
    if (awaitingResponse) {
      showToast('Разговор', 'Сначала ответьте на вопрос в ленте — голосом на него не ответить');
      return;
    }
    if (teamMech) {
      showToast('Разговор', 'Сначала снимите командную механику — она отправляет ход по-своему');
      return;
    }
    // Режим озвучки персистится на чате, поэтому ответ читается вслух и без петли:
    // тап по кнопке разговора означает «хватит читать, говорю я». Без обрыва микрофон
    // открылся бы под играющий синтез и кусок ответа ушёл бы в чат репликой человека
    onStopSpeech?.();
    primeAudio();
    handsFree.start();
    startMic();
    // PUT уходит следом за жестом. Провал гасит петлю: эффект озвучки в ChatPanel
    // гейтится voiceMode, и без флага на сервере петля крутилась бы молча
    if (!voiceModeWantedRef.current) {
      voiceModeWantedRef.current = true;
      void Promise.resolve(onToggleVoiceMode?.(true))
        .catch(() => {
          voiceModeWantedRef.current = false;
          handsFree.abort('Не удалось включить голосовой режим — разговор выключен');
        });
    }
  };

  // === Ч7 (screens-chat.md «Разговор без рук»): экран — view петли выше ===
  // Петля живёт в Composer (useHandsFree), экран её не дублирует и не обходит: только
  // показывает фазу и зовёт те же start/stop. Маршрут #/hands-free puts hash в историю —
  // таббар гасит shouldHideTabbar (HIDE_TABBAR), App-навигацию hash не трогает.
  const closeHandsFreeHash = () => {
    if (window.location.hash === HANDS_FREE_HASH) {
      beginSelfNav(window.location.hash); // M2-E2д-5: собственный обход — popstate не отменяет незавершённый вход
      window.history.back();
    }
  };
  // Вход из шторки «Голос»: если петля выключена — запускаем тем же жестом, что и кнопка
  // режима (прайминг аудио, микрофон, PUT голосового режима), затем открываем экран
  const openHandsFree = () => {
    setMobileVoiceSheet(false);
    if (!talkActive) handleVoiceButton();
    setMobileHandsFree(true);
    window.location.hash = HANDS_FREE_HASH;
  };
  // Пауза: петля выключена, голосовой режим остаётся — ответы по-прежнему озвучиваются
  const pauseHandsFree = () => {
    if (talkActive) {
      onStopSpeech?.();
      handsFree.stop();
    }
  };
  // Продолжить: петля запускается заново (тот же жест, что у кнопки режима)
  const resumeHandsFree = () => {
    if (!talkActive) handleVoiceButton();
  };
  // Завершить: петля выключена и голосовой режим погашен (exitTalk — прерывание хода,
  // если идёт), экран закрыт, hash возвращён. Устаревший ответ после этого не озвучится:
  // ChatPanel гейтит озвучку handsFreeActive, а экран — finishedRef (HandsFreePage)
  const finishHandsFree = () => {
    if (talkActive) {
      onStopSpeech?.();
      handsFree.stop();
    }
    exitTalk();
    setMobileHandsFree(false);
    closeHandsFreeHash();
  };
  // Крестик шапки: свернуть экран, разговор продолжается в фоне (петля жива, композер
  // под экраном показывает talk-состояние). Вернуться — из шторки «Голос»
  const collapseHandsFree = () => {
    setMobileHandsFree(false);
    closeHandsFreeHash();
  };
  // Внешняя навигация при открытом экране (browser back, переход из хаба): hash ушёл —
  // экран закрываем, чтобы оверлей не висел поверх чужого раздела
  useEffect(() => {
    if (!mobileHandsFree) return;
    const onHash = () => {
      if (window.location.hash !== HANDS_FREE_HASH) setMobileHandsFree(false);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [mobileHandsFree]);

  // Вставка файла из буфера (скриншот, документ) → отдаём File-объекты родителю на загрузку.
  // Копирование обычного текста тоже кладёт записи в items, поэтому берём только kind==='file'
  // и не гасим событие, если файлов нет — иначе сломалась бы вставка текста
  const handlePaste = (e: React.ClipboardEvent) => {
    if (!onAttachFiles) return;
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) { e.preventDefault(); onAttachFiles(files); }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!onAttachFiles) return;
    const files = Array.from(e.dataTransfer.files);
    setDragOver(false);
    if (files.length) { e.preventDefault(); onAttachFiles(files); }
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!onAttachFiles) return;
    if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDragOver(true); }
  };

  // Подсказка следующего сообщения: дисмисс крестиком живёт до прихода новой подсказки
  const [suggestionDismissed, setSuggestionDismissed] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс «скрыто» при приходе новой подсказки
  useEffect(() => { setSuggestionDismissed(false); }, [promptSuggestion]);
  // Подсказка — следующее сообщение агенту: в режиме подсистемы («Картинка») поле держит
  // свой текст, и подсказка легла бы поверх промпта модели
  // Подсказка следующего сообщения — взрослая возможность (key в детском наборе нет)
  const suggestionVisible = !childSet && !!promptSuggestion && !activeMode && text.trim() === '' && !suggestionDismissed && !isGenerating && !isListening;
  const acceptSuggestion = useCallback(() => {
    if (!promptSuggestion) return;
    setText(promptSuggestion);
    setTimeout(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); el.setSelectionRange(promptSuggestion.length, promptSuggestion.length); }
    }, 0);
  }, [promptSuggestion]);

  // --- Листание отправленных запросов (Ф1): ↑ к старым, ↓ к новым, только с края поля ---
  // Листание есть только в обычном режиме чата: у режима подсистемы свой буфер (modeText),
  // а история запросов — история чата. На мобиле листания нет (там стрелки — навигация
  // экранной клавиатуры). У читающего участника поля ввода нет (disabled) — обработчик не
  // достигается вовсе. Открытые меню @ и / владеют стрелками: их capture-листенеры на
  // document preventDefault-ят их раньше, но до textarea событие всё равно доходит —
  // поэтому снимаем открытые меню своим гейтом: при открытом меню композер не решает ничего.
  // readerOnly объявлен ниже (у контролов), а historyEnabled считается сейчас —
  // читающего участника гейтим прямо по participantGate: у него поле disabled,
  // обработчик не достигается, но и стейт листания заводить не нужно
  const historyEnabled = !!userHistory && userHistory.length > 0 && !activeMode && !isMobile
    && !showSkillsDropdown && !showMentions
    && !(participantGate.blocked && participantGate.role === 'reader');

  // Параметры поля для замера визуальных строк: тот же computed style, что браузер
  // применяет к тексту. В средах без layout высоты не считаются — fallback на явные \n
  // (см. caretVisualLines). Замер — императивный DOM-сонда, рендер-данных не создаёт
  const caretLinesNow = (el: HTMLTextAreaElement): { first: boolean; last: boolean } => {
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight);
    if (!(lh > 0)) return caretVisualLines(el.value, el.selectionStart ?? 0, () => NaN, 0);
    const measure = (t: string): number => {
      const probe = document.createElement('span');
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      probe.style.whiteSpace = 'pre-wrap';
      probe.style.wordBreak = 'break-word';
      probe.style.font = cs.font;
      probe.style.lineHeight = cs.lineHeight;
      // Ширина текстовой области: бокс textarea минус горизонтальные паддинги
      const w = el.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      if (w > 0) probe.style.width = `${w}px`;
      probe.textContent = t;
      document.body.appendChild(probe);
      const h = probe.offsetHeight;
      probe.remove();
      return typeof h === 'number' ? h : NaN;
    };
    return caretVisualLines(el.value, el.selectionStart ?? 0, measure, lh);
  };

  // Подставить текст в поле и увести каретку в конец — то же действие, что при возврате
  // прерванного сообщения (restore выше): продолжение пишут с конца
  const showHistoryText = (t: string) => {
    setText(t);
    setTimeout(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); el.setSelectionRange(t.length, t.length); }
    }, 0);
  };

  // Одна страница по запросу, никогда заранее и не циклом: в полёте (isLoadingEarlier) —
  // повторный ↑ не дублирует; отказ (ничего не пришло) оставляет текст и позицию —
  // следующий ↑ спросит заново
  const requestEarlierPage = () => {
    if (!onLoadEarlier || !canLoadEarlier || isLoadingEarlier) return;
    if (historyBrowseRef.current) historyBrowseRef.current.requestedText = text;
    void onLoadEarlier();
  };

  // Приход ранней страницы: сдвиг индекса просмотра на добавленные записи — поле НЕ
  // трогаем: поздний результат не меняет его ни после ввода, ни после отправки.
  // Сдвигаем только когда поле с момента запроса не менялось (requestedText)
  useEffect(() => {
    const prevLen = histLenRef.current;
    const len = userHistory?.length ?? 0;
    histLenRef.current = len;
    const b = historyBrowseRef.current;
    if (!b || len <= prevLen) return;
    if (b.requestedText !== null && b.requestedText !== text) return; // поле изменилось за время полёта
    b.index += len - prevLen;
  }, [userHistory, text]);

  const browseHistoryKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!historyEnabled) return false;
    const up = isPlainArrowKey(e, 'ArrowUp');
    const down = isPlainArrowKey(e, 'ArrowDown');
    if (!up && !down) return false;
    // Не currentTarget синтетического события: в тестовой среде (linkedom) он не
    // заполняется; textareaRef — тот же узел, обработчик навешен только на него
    const el = textareaRef.current;
    if (!el) return false;
    // Выделение — нативное поведение поля (стрелки двигают границу выделения)
    if ((el.selectionStart ?? 0) !== (el.selectionEnd ?? 0)) return false;
    const b = historyBrowseRef.current;
    if (up) {
      // ↑ листает только с верхней визуальной строки (в т.ч. при soft-wrap) — и при
      // старте просмотра, и внутри него: ↑ внутри подставленного многострочного
      // запроса остаётся перемещением каретки, просмотр сохраняется
      if (!caretLinesNow(el).first) return false;
      if (!b) {
        historyBrowseRef.current = { index: userHistory!.length - 1, draft: text, requestedText: null };
        showHistoryText(userHistory![userHistory!.length - 1]);
        return true;
      }
      if (b.index > 0) {
        b.index -= 1;
        showHistoryText(userHistory![b.index]);
        return true;
      }
      // Старейший загруженный: ↑ не очищает поле; можно попросить одну страницу
      requestEarlierPage();
      return true;
    }
    if (!b) return false; // ↓ вне просмотра — нативное поведение
    // ↓ внутри просмотра — только с нижней визуальной строки: ↓ по середине
    // подставленного запроса остаётся перемещением каретки
    if (!caretLinesNow(el).last) return false;
    if (b.index < userHistory!.length - 1) {
      b.index += 1;
      showHistoryText(userHistory![b.index]);
      return true;
    }
    // За новейшим — исходный черновик; просмотр закончен
    historyBrowseRef.current = null;
    showHistoryText(b.draft);
    return true;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Принятие подсказки: → или Tab при пустом поле. Tab при открытых дропдаунах @ и /
    // до textarea не доходит — их capture-листенеры на document перехватывают раньше
    if (suggestionVisible && (e.key === 'ArrowRight' || e.key === 'Tab')) {
      e.preventDefault();
      acceptSuggestion();
      return;
    }
    // Esc — скрыть подсказку до прихода следующей
    if (suggestionVisible && e.key === 'Escape') {
      e.preventDefault();
      setSuggestionDismissed(true);
      return;
    }
    // Листание отправленных запросов: только ↑/↓ без модификаторов у края поля
    if (browseHistoryKey(e)) {
      e.preventDefault();
      return;
    }
    // На мобиле Enter переносит строку, отправка — только кнопкой (десктоп: Enter отправляет)
    if (e.key === 'Enter' && !e.shiftKey && !isMobile) {
      e.preventDefault();
      void handleSend();
    }
  };

  // Столбец кнопок справа от поля: авторазмер тянет карточку вниз, и когда поле
  // выросло выше столбца кнопок, ряд (фразы · микрофон · «отправить») ложится
  // вертикально у правого края — поле получает ширину карточки целиком. Высоту
  // мерит ResizeObserver: авторазмер пишет её прямо в DOM без ререндеров, здесь
  // единственный ререндер — смена режима при пересечении порога. Переключение
  // ОДНОСТОРОННЕЕ (защёлка): смена раскладки уширяет поле, текст перезакладывается
  // в меньше строк, и двусторонний порог качал бы режим туда-сюда у граничного
  // текста. Обратно в ряд — только когда поле опустело: текст ушёл в чат
  // (resetInput) или стёрт вручную. Иначе столбец из кнопок остался бы висеть
  // у однострочного поля, растянув карточку по своей высоте
  const [tallInput, setTallInput] = useState(false);
  const sideBtnH = isMobile ? 36 : 32;
  // Иконки нижней губы — высоты её пикеров (28): ряд губы тогда совпадает с верхней,
  // где чипы тоже 28. На телефоне цель под палец остаётся 36
  const lipBtn = isMobile ? 36 : 28;
  const sendBtnH = isMobile ? 38 : 34;
  const columnNeed = (1 + (hasSpeech ? 1 : 0)) * (sideBtnH + 6) + sendBtnH;
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let cur = tallInput;
    const ro = new ResizeObserver(entries => {
      if (cur) return; // защёлка: назад — только через опустевшее поле (эффект ниже)
      const h = (entries[0].target as HTMLElement).offsetHeight;
      if (h >= columnNeed) { cur = true; setTallInput(true); }
    });
    ro.observe(el);
    return () => ro.disconnect();
    // talkActive/isListening: поле подменяется зонами разговора/записи — по
    // возврату textarea наблюдатель переподписывается на свежий узел
  }, [talkActive, isListening, tallInput, columnNeed]);
  // Сброс защёлки: поле пустое — столбца у однострочного поля быть не должно. Смотрим на
  // видимое значение поля, а не на text: высоту набирал и буфер режима (промпт картинки,
  // в том числе подставленный prefill'ом), а при уходе из режима пустой text не меняется —
  // столбец оставался у однострочного «Чата». Смена режима сбрасывает защёлку всегда:
  // поле показывает другой буфер, и ResizeObserver перемерит его заново
  const latchModeRef = useRef(fieldModeId);
  useEffect(() => {
    const modeChanged = latchModeRef.current !== fieldModeId;
    latchModeRef.current = fieldModeId;
    if (modeChanged || fieldValue === '') setTallInput(false);
  }, [fieldValue, fieldModeId]);
  // Столбец только при живом textarea: в разговоре и записи поле низкое, кнопки — ряд
  const columnRight = tallInput && !talkActive && !isListening;

  // Полоска лимита закрывает верх белого поля — содержимое сдвигаем вниз на половину её
  // толщины, чтобы оно стояло по центру видимой части. Высота карточки при этом та же.
  // На мобиле полоски нет (Ч3): warn рисует MobileRateRow над полем, сдвиг не нужен
  const stripeShift = rateWindow?.level === 'warn' && !isMobile ? RATE_STRIPE_H / 2 : 0;
  // Стили контейнера — поле всегда активно (доступно для ввода и во время генерации)
  const containerStyle: React.CSSProperties = {
    position: 'relative',
    // Исполнитель — тон панели, а не белый: отличие от основного чата. Содержимое не
    // бледнеет и тень остаётся — иначе поле читалось бы как выключенное
    background: executorTask ? C.bgPanel : C.bgWhite,
    border: `1px solid ${dragOver || hasText || activeMode ? C.accent : C.border}`,
    borderRadius: R.xxl,
    padding: isMobile
      ? `${8 + stripeShift}px 10px ${8 - stripeShift}px`
      : `${7 + stripeShift}px 8px ${7 - stripeShift}px`,
    // Своей тени у поля нет: сверху оно лежит на верхней губе, снизу — на нижней,
    // а подъём над холстом дают сами губы. Кольцо остаётся только на перетаскивании
    boxShadow: dragOver ? SHADOW.focus : 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 0,
    transition: 'border-color 0.15s, box-shadow 0.15s, background 0.15s',
  };

  // Анимация трёх точек
  const dotsStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minHeight: 34,
    padding: '0 4px',
  };

  // --- Контролы (переиспользуются в обеих раскладках) ---

  const closePlus = () => setPlusMenu(null);
  // Ш11: «Прикрепить файл» — отдельно сверху; ниже разделитель и группа «Создать» с
  // create-ярлыками. Пункты — только title: второй подписью (hint) до выбора их не делают,
  // hint человек прочитает в тосте сразу после выбора (общий onSelect в composerShortcuts)
  const plusItems = (
    <>
      <MenuItem icon={<Paperclip size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} isMobile={isMobile}
        label="Прикрепить файл" onClick={() => { closePlus(); onAttach(); }} />
      {stripShortcuts.length > 0 && (
        <>
          <MenuSep />
          <div role="heading" aria-level={2} style={plusGroupTitleStyle}>Создать</div>
          {stripShortcuts.map(sc => (
            <MenuItem key={sc.key} icon={sc.icon} isMobile={isMobile}
              label={sc.title}
              onClick={() => { closePlus(); sc.onSelect(); }} />
          ))}
        </>
      )}
    </>
  );
  // «＋»: у ребёнка — только вложение из папки предмета (key "attachFromSubject"): меню
  // create-ярлыков и «с компьютера мимо папки» ему нет — onAttach родителя открывает папку
  // предмета. У взрослого — как раньше: с ярлыками «Картинка/Звук/Видео» это меню, без них — прикрепляет сразу
  const attachAsMenu = !childSet && stripShortcuts.length > 0;
  const attachButton = !childSet || childHas('attachFromSubject') ? (
    <button
      onClick={attachAsMenu
        ? (e) => setPlusMenu((e.currentTarget as HTMLElement).getBoundingClientRect())
        : onAttach}
      title={childSet ? 'Прикрепить файл' : plusButtonTitle(stripShortcuts)}
      aria-haspopup={attachAsMenu ? 'menu' : undefined}
      style={{
        width: lipBtn, height: lipBtn, borderRadius: R.pill, border: 'none', background: 'none',
        cursor: 'pointer', color: C.textMuted, display: 'flex', alignItems: 'center',
        justifyContent: 'center', flexShrink: 0,
      }}
    >
      <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  ) : null;
  // Меню «＋»: на десктопе карточка у кнопки, на телефоне шторка — как у переключателя полос
  const plusMenuNode = plusMenu && (isMobile
    ? <Modal title="Добавить" onClose={closePlus}><div style={{ display: 'flex', flexDirection: 'column' }}>{plusItems}</div></Modal>
    : <Menu anchor={plusMenu} onClose={closePlus} minWidth={260} maxWidth={340} maxHeight={260}>{plusItems}</Menu>);

  const slashButton = !childSet && skills.length > 0 ? (
    <button
      onClick={handleSlashButton}
      title="Выбрать скилл"
      style={{
        width: lipBtn, height: lipBtn, borderRadius: R.pill, border: 'none', background: 'none',
        cursor: 'pointer', color: C.textMuted, display: 'flex', alignItems: 'center',
        justifyContent: 'center', flexShrink: 0,
        fontFamily: FONT.mono, fontSize: 16, fontWeight: 600, lineHeight: 1,
        paddingBottom: 1,
      }}
    >
      /
    </button>
  ) : null;

  // Кнопка «Обсудить с командой» — тоггл раскрывашки механик. Пока механика выбрана,
  // кнопка «переехала» в пилюлю состояния (teamPill) и из ряда убирается
  const discussButton = canDiscuss && !teamMech ? (
    <button
      onClick={() => setTeamOpen(o => !o)}
      title="Обсудить с командой"
      style={{
        width: lipBtn, height: lipBtn, borderRadius: R.pill, border: 'none',
        background: teamOpen ? C.accentLight : 'none',
        cursor: 'pointer', color: teamOpen ? C.accent : C.textMuted,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        transition: 'color 0.15s, background 0.15s',
      }}
    >
      <Users size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  ) : null;

  // Пилюля выбранной командной механики — склейка кнопки «Обсудить с командой» с её
  // чипом: сегмент-иконка открывает раскрывашку настроек (бывшая кнопка), ✕ снимает
  // режим (бывший крестик чипа) — оба действия как раньше, просто в одном контуре
  const teamMechMeta = teamMech ? teamMechanic(teamMech) : null;
  // Подсказка обычного (однострочного) поля. «Написать Вере…»: имя в дательном; не
  // склоняется однозначно — фраза без имени
  const readerOnly = participantGate.blocked && participantGate.role === 'reader';
  const basePlaceholder = readerOnly ? 'Только просмотр'
    : teamMechMeta ? teamMechMeta.placeholder
    : executorTask ? 'Написать исполнителю…'
    : addressee ? `Написать ${addressee}…` : 'Написать сообщение…';
  // Своим слоем рисуем только в пустом однострочном поле: у режимов поле высокое, и их
  // подсказка в несколько строк задумана
  const placeholderOverlay = !activeMode && !suggestionVisible && text === '';
  const TeamMechIcon = teamMechMeta?.icon;
  const teamPill = teamMechMeta && TeamMechIcon ? (
    <ModePill
      isMobile={isMobile}
      icon={<TeamMechIcon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
      leadTitle={`Командная механика «${teamMechMeta.name}» — настройки`}
      onLeadClick={() => setTeamOpen(o => !o)}
      valueTitle={`Активна механика «${teamMechMeta.name}». Иконка — настройки, ✕ — снять режим`}
      // Короткое имя из словаря механик (teamMechanics.ts) — полное вываливалось бы за
      // границы пилюли на узкой ширине; расшифровка — в leadTitle/valueTitle выше
      // maxWidth по номиналу: длинное имя (или иная подпись в словаре) не должно
      // превышать бюджет, иначе расчёт useToolbarOverflow разойдётся с фактом и
      // полоса вылезет за край. Номинал — общая ширина пилюли (включая сегмент-иконку
      // и крестик); сегмент уменьшит полезную зону для текста сам, overflow:hidden
      // ModePill обрежет длинное имя без эллипсиса (так и задумано в дизайне).
      // Этап 2: в компактной форме имя уходит (value=null), maxWidth — номинал
      // выбранной формы (full/compact). Опция короткого имени (≤4) рисуется отдельным
      // спаном в ModePill, чтобы КР/КС/QA оставались читаемыми на узкой полосе
      maxWidth={tpPillW}
      compact={compactTeamPill}
      value={compactTeamPill ? null : teamMechMeta.shortName}
      shortNameInCompact={
        compactTeamPill && teamMechMeta.shortName.length <= 4 ? teamMechMeta.shortName : undefined
      }
      // Полное имя — для aria-label в компактной форме (см. ModePill). shortName
      // оставляем визуальным якорем (≤4 символов), а диктору — длинное имя
      name={teamMechMeta.name}
      onTrailingClick={() => setTeamMech(null)}
      trailingTitle={`Снять механику «${teamMechMeta.name}»`}
      trailing={
        <button
          // Полная форма: ✕ остаётся в value-блоке, как было в этапе 1. Заголовок тот же
          title={`Снять механику «${teamMechMeta.name}»`}
          aria-label={`Снять механику «${teamMechMeta.name}»`}
          onClick={() => setTeamMech(null)}
          style={{
            border: 'none', background: 'none', color: C.accent, cursor: 'pointer',
            width: 18, height: 18, borderRadius: R.full, padding: 0, flexShrink: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <X size={12} strokeWidth={ICON_STROKE} />
        </button>
      }
    />
  ) : null;

  // Цикл «до готово»: выключен — круглая кнопка в ряду, включён — пилюля в группе
  // состояния, чей сегмент-иконка и есть кнопка (клик останавливает цикл, без confirm).
  // При провале onToggleWorkLoop сам показывает тост и бросает (для guard'а в handleSend) —
  // тумблерные кнопки ход не отправляют, им остаётся только не уронить необработанный reject
  const loopActive = !!workLoop?.active;
  const toggleWorkLoopSafe = onToggleWorkLoop
    ? () => { void Promise.resolve(onToggleWorkLoop()).catch(() => {}); }
    : undefined;
  const loopButton = !childSet && onToggleWorkLoop && !loopActive ? (
    <button
      onClick={toggleWorkLoopSafe}
      title="Цикл «до готово»: агент работает итерациями, пока не отчитается о завершении, затем верификационный ход"
      style={{
        width: lipBtn, height: lipBtn, borderRadius: R.pill, border: 'none',
        background: 'none',
        cursor: 'pointer', color: C.textMuted,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        transition: 'color 0.15s, background 0.15s',
      }}
    >
      <RefreshCw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  ) : null;
  // Пилюля цикла «до готово» НЕ рендерится, если она ушла в «⋯» (loopInMenu) — там её
  // место занимает строка-свитч с тем же действием (toggleWorkLoopSafe)
  const loopPill = !childSet && !loopInMenu && onToggleWorkLoop && loopActive && workLoop ? (
    <ModePill
      isMobile={isMobile}
      icon={<RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
      leadTitle="Остановить цикл «до готово»"
      onLeadClick={toggleWorkLoopSafe}
      // Фаза ожидания рисуется приглушённой: координатор делегировал задачу и не
      // тратит итерации, застывший N/M выглядел бы как зависание
      tone={workLoop.phase === 'waiting' ? 'muted' : 'active'}
      valueTitle={workLoop.phase === 'verifying'
        ? 'Цикл «до готово»: верификационный ход'
        : workLoop.phase === 'waiting'
          ? 'Цикл «до готово»: ожидание исполнителя'
          : `Цикл «до готово»: итерация ${workLoop.iteration} из ${workLoop.maxIterations}`}
      value={workLoop.phase === 'verifying'
        ? (isMobile ? 'Проверка' : 'Цикл: верификация')
        : workLoop.phase === 'waiting'
          ? (isMobile ? 'Ожидание' : 'Цикл: ожидание исполнителя')
          : (isMobile ? `${workLoop.iteration}/${workLoop.maxIterations}` : `Цикл: итерация ${workLoop.iteration}/${workLoop.maxIterations}`)}
    />
  ) : null;

  // Режим «Командная реализация»: бейдж стадии + чип «Авто». Если бейдж целиком ушёл
  // в «⋯» (krInMenu на предельной ступени) — здесь его не рендерим, в «⋯» будет строка
  // с sublabel состояния
  const teamImplementBadge = !childSet && !krInMenu && teamImplement && onToggleTeamImplementAuto && onDisableTeamImplement ? (
    <TeamImplementBadge
      state={teamImplement}
      chatMode={mode}
      isMobile={isMobile}
      pulse={teamWavePulse}
      sessionId={sessionId}
      personas={personasById}
      featureId={teamFeatureId}
      onToggleAuto={onToggleTeamImplementAuto}
      onDisable={onDisableTeamImplement}
      onStop={onStopTeamImplement}
      // Этап 2: на ступени «без Авто» чип рядом с бейджем не рисуем — переключатель
      // авто-волн переезжает в поповер (строка-свитч). Иначе действие терялось бы
      showAutoChip={autoChipVisible}
    />
  ) : null;

  // Отдельное git worktree чата — круглая кнопка-тумблер в ряду: активное состояние
  // показывает только заливка accent (как у discussButton), БЕЗ имени ветки рядом.
  // Это осознанное ИСКЛЮЧЕНИЕ из склеенной грамматики режимов (цикл и команда таскают
  // значение в пилюле состояния): у дерева значение живёт в git-баре над композером
  // (ProjectGitBar — там же дифф и «Опубликовать»), дублировать его в полосе не нужно.
  // Дерево ХОДА (turnWorktree) здесь тоже не показываем — оно в том же баре.
  // Не «унифицировать» склейку дерева обратно!
  const worktreeActive = !!worktreeBranch;
  // Гейт безопасности: пока идёт ход, дерево чата переключать нельзя — процесс хода
  // работает в нём прямо сейчас
  const worktreeToggleDisabled = isGenerating;
  const worktreeButtonTitle = worktreeToggleDisabled
    ? 'Пока идёт ход, дерево чата переключать нельзя'
    : worktreeActive
      ? `Чат работает в отдельном дереве (ветка ${worktreeBranch}) — нажми, чтобы вернуть в проект`
      : 'Отдельное дерево: чат работает в изолированном git worktree на своей ветке';
  const worktreeButton = !childSet && onToggleWorktree ? (
    <button
      onClick={worktreeToggleDisabled ? undefined : onToggleWorktree}
      disabled={worktreeToggleDisabled}
      title={worktreeButtonTitle}
      style={{
        width: lipBtn, height: lipBtn, borderRadius: R.pill, border: 'none',
        background: worktreeActive ? C.accentLight : 'none',
        cursor: worktreeToggleDisabled ? 'default' : 'pointer',
        color: worktreeActive ? C.accent : C.textMuted,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        opacity: worktreeToggleDisabled ? 0.4 : 1,
        transition: 'color 0.15s, background 0.15s, opacity 0.15s',
      }}
    >
      <FolderGit2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  ) : null;

  // Строка «Отдельное дерево» мобильного «+»: во время хода — выключена с причиной.
  // Конкурентность здесь НЕ держим намеренно: onToggleWorktree в бою приходит как
  // () => void (ChatPanel открывает свою модалку — запрос уходит оттуда), замок по
  // промису ничего не защищал бы. Риск двойного вызова живёт в модалке ChatPanel —
  // за шагом S1
  const worktreeSheetReason = isGenerating
    ? 'Пока идёт ход, дерево чата переключать нельзя'
    : null;

  // Режим разговора — СВОЯ ветка полосы ввода (ветку ручной записи ниже не трогаем:
  // там красная точка, таймер и подтверждение вставки, здесь — фазы петли)
  const loopArea = (
    <div style={{ ...dotsStyle, gap: 10 }}>
      {handsFree.phase === 'listening' ? (
        <>
          <span style={{ fontSize: FS.sm, color: C.accent, fontWeight: 600, flexShrink: 0 }}>слушаю</span>
          <Waveform />
          {/* Подсказка голосовой команды: единственный способ выйти из разговора
              без касаний. С самого старта — человеку без экрана нужно знать о ней
              ДО первого затыкания, а не после. Формулировка — глагол действия
              («выключу»), а не обрывок «выход»: сразу ясно, ЧТО произойдёт */}
          <span
            title="Голосом: «стоп», «хватит», «отбой», «конец связи», «выключи разговор» — разговор выключится без касаний"
            style={{ fontSize: FS.xs, color: C.textMuted, flexShrink: 0, whiteSpace: 'nowrap' }}
          >
            скажите «стоп» — выключу
          </span>
        </>
      ) : handsFree.phase === 'pending' ? (
        <>
          <span style={{
            flex: 1, minWidth: 0, fontSize: FS.base, color: C.textPrimary,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {handsFree.buffer}
          </span>
          <span style={{ fontSize: 13, color: C.accent, fontWeight: 600, fontFamily: FONT.mono, flexShrink: 0 }}>
            {pendingLeft > 0 ? `${pendingLeft}…` : 'отправляю'}
          </span>
        </>
      ) : (
        <span style={{ fontSize: FS.sm, color: C.textMuted, fontWeight: 600 }}>
          {handsFree.phase === 'speaking' ? 'отвечает…' : handsFree.phase === 'sending' ? 'отправляю…' : 'думает…'}
        </span>
      )}
    </div>
  );

  // Ч7 (screens-composer.md «Голосовой ввод»): мобильный композер целиком становится
  // строкой записи — во всю ширину, с таймером и парой «Отмена»/«Готово» по 48. Десктоп
  // оставляет компактный ряд «точка+таймер+волна» в поле, а ✕/✓ — в правой группе
  const mobileRecording = !!isMobile && !childSet && isListening && !talkActive;
  // Поле текста — key "text": без него в детском наборе поля нет вовсе (default-deny);
  // взрослый (childSet === null) — всегда. Зоны разговора/записи у ребёнка не достигаются
  const inputArea = (!childSet || childHas('text')) ? (talkActive ? loopArea : isListening ? (
    mobileRecording ? (
      <VoiceRecordingRow
        seconds={recSeconds}
        onCancel={() => stopMic(false)}
        onDone={() => stopMic(true)}
        isMobile
        style={{ width: '100%' }}
      />
    ) : (
    <div style={{ ...dotsStyle, gap: 10 }}>
      <span style={{ width: 9, height: 9, borderRadius: '50%', background: C.danger, animation: 'pulsedot 1s ease-in-out infinite', flexShrink: 0 }} />
      <span style={{ fontSize: 13, color: C.dangerText, fontWeight: 600, fontFamily: FONT.mono, flexShrink: 0, minWidth: 34 }}>{fmtRecTime(recSeconds)}</span>
      <Waveform />
    </div>
    )
  ) : (
    <div style={{ flex: 1, minWidth: 0, width: isMobile ? '100%' : undefined, display: 'flex', alignItems: 'center' }}>
    {/* Обёртка нужна ghost-слою подсказки: он позиционируется поверх ПУСТОГО textarea
        (подсказка видна только при пустом поле, совмещать с текстом юзера не нужно) */}
    <div data-composer-input="" style={{ position: 'relative', flex: 1, minWidth: 0, display: 'flex', alignItems: 'center' }}>
      <textarea
        autoComplete="off"
        ref={textareaRef}
        className={placeholderOverlay ? 'cc-composer-input cc-ph-overlay' : 'cc-composer-input'}
        value={fieldValue}
        onChange={(e) => {
          if (activeMode) { setModeText(e.target.value); return; }
          // Новый ввод завершает просмотр (Ф1): набранное становится черновиком,
          // поздняя страница на него уже не влияет
          historyBrowseRef.current = null;
          setText(e.target.value);
          updateSkillDropdown(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        disabled={readerOnly}
        onKeyDown={handleKeyDown}
        onInput={autoResize}
        onPaste={handlePaste}
        // Пока видна ghost-подсказка, обычный плейсхолдер прячем — тексты бы наложились
        placeholder={activeMode ? activeMode.placeholder(modeCtx) : suggestionVisible ? '' : basePlaceholder}
        rows={1}
        style={{
          flex: 1,
          width: '100%',
          minWidth: 0, // иначе flex-item не сжимается меньше content и наезжает на send-кнопку при длинном submitLabel
          border: 'none',
          outline: 'none',
          resize: 'none',
          fontSize: isMobile ? 16 : 15, // 16px — чтобы iOS не зумил при фокусе
          color: C.textPrimary,
          background: 'transparent',
          // Режим действия — 118 px поля целиком (макет): строка чипов, одна-две строки текста и кнопка запуска
          // Мобильный остров (Ч3): цель поля на телефоне — 40 (primitives: любая
          // интерактивная цель меньше 40 — находка замера)
          minHeight: actionMode ? 40 : activeMode ? 78 : isMobile ? 40 : 34,
          // Мобильный остров (Ч3): потолок поля — 6 строк (6 × 24 + 12 px паддинга),
          // дальше прокрутка внутри поля
          maxHeight: isMobile ? 156 : 200,
          lineHeight: '1.5',
          padding: isMobile ? '6px 8px' : '6px 4px',
          fontFamily: 'inherit',
          overflowY: 'auto',
          boxSizing: 'border-box',
        }}
      />
      {placeholderOverlay && (
        // Подсказка пустого поля — своим слоем, в одну строку с многоточием (нативную
        // прячет .cc-ph-overlay). Геометрия — как у ghost-подсказки ниже
        <div aria-hidden style={{
          position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
          padding: isMobile ? '0 8px' : '0 4px', pointerEvents: 'none', boxSizing: 'border-box',
          fontSize: isMobile ? 16 : 15, lineHeight: '1.5', color: C.textMuted, minWidth: 0,
        }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
            {basePlaceholder}
          </span>
        </div>
      )}
      {suggestionVisible && promptSuggestion && (
        // Ghost text как в Claude Code Desktop: серый текст подсказки в самом поле
        // + бейдж-клавиша ⇥ (тап — принять; на десктопе также → / Tab).
        // pointerEvents:none у слоя — тап по полю ставит фокус как обычно.
        // ВАЖНО: позиционируется ТОЛЬКО над textarea (left/right через те же отступы
        // что у textarea), а не inset:0 — иначе ghost закрывал send-кнопку и переключатель
        // режима, при длинном submitLabel «✦ Изменить · ≈ $0.15» и длинном имени модели
        // они визуально наезжали на подсказку
        <div style={{
          position: 'absolute', top: 0, bottom: 0,
          left: 0, right: 0,
          display: 'flex', alignItems: 'center', gap: 8,
          padding: isMobile ? '0 8px' : '0 4px', pointerEvents: 'none', boxSizing: 'border-box',
          fontSize: isMobile ? 16 : 15, lineHeight: '1.5', color: C.textMuted, minWidth: 0,
        }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
            {promptSuggestion}
          </span>
          <FieldBadge onClick={acceptSuggestion} title="Вставить подсказку (→ или Tab)">⇥</FieldBadge>
        </div>
      )}
    </div>
    {/* Исполнитель: переход к чату-постановщику — тем же бейджем, что ⇥, прижат вправо.
        На мобиле подпись съедала поле ввода до «Написа…» — там только иконка */}
    {executorTask?.onOpenParent && (
      <FieldBadge onClick={executorTask.onOpenParent} title="Открыть чат, из которого поставлена задача"
        style={isMobile
          ? { marginLeft: SP.xs, padding: '5px 7px', display: 'inline-flex', alignItems: 'center' }
          : { marginLeft: SP.sm }}>
        {isMobile ? <CornerUpLeft size={14} aria-label="к постановщику" /> : 'к постановщику'}
      </FieldBadge>
    )}
    </div>
  )) : null;

  // Постоянные разрешения чата. Живут в меню режима прав: там человек решает, о чём
  // его спрашивают, — значит и «уже не спрашивают про Bash» должно быть видно здесь,
  // а не в отдельном закутке. Пустой список = блока нет и счётчика на плашке нет.
  const autoAllow = autoAllowTools ?? [];
  const autoAllowTitle = autoAllow.length > 0 ? ` · без вопроса: ${autoAllow.join(', ')}` : '';

  // Селектор режимов (⚡📋❓) — взрослый: у детского набора его нет
  const modeButton: React.ReactNode = childSet ? null : (
    <div ref={modeRef} style={{ position: 'relative', flexShrink: 0 }}>
      <button
        onClick={() => {
          // Штаб планирует (Э8) — селектор не открывается, клик/тап раскрывает пояснение:
          // на десктопе — статичный каллаут в потоке, на мобиле — нижняя шторка (Modal)
          if (modeLocked) { setLockInfoOpen(o => !o); return; }
          setModeMenuOpen(o => !o);
        }}
        // В сжатом виде подпись скрыта — значение уносим в тултип, как у модели и усилия
        title={modeLocked ? TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP : `Режим работы: ${MODE_META[displayMode].label}${autoAllowTitle}`}
        // Фон только на наведении/открытии: полоса лежит на тени карточки композера,
        // и залитые плашки разрезали бы её пятнами
        onMouseEnter={e => { if (!modeMenuOpen && !modeLocked) e.currentTarget.style.background = C.accentLight; }}
        onMouseLeave={e => { if (!modeMenuOpen && !modeLocked) e.currentTarget.style.background = 'transparent'; }}
        style={{
          // Сжатый вид — иконка + шеврон без подписи. Высота остаётся тач-размером
          // мобилы (36) только на мобиле: на планшете полоса десктопная, сжата лишь ширина
          ...(compactStrip
            ? { height: isMobile ? 36 : 28, padding: '0 6px', justifyContent: 'center', gap: 3 }
            : { height: 28, padding: '0 10px' }),
          borderRadius: R.md, border: 'none',
          background: modeMenuOpen ? C.bgSelected : 'transparent',
          color: modeLocked ? C.textMuted : displayMode === 'bypass' ? C.danger : C.textSecondary,
          fontSize: 12.5, fontWeight: 600, cursor: modeLocked ? 'default' : 'pointer', whiteSpace: 'nowrap',
          display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0,
          transition: 'background 0.15s',
        }}
      >
        <ModeIcon mode={displayMode} />
        {/* В сжатом виде прячем только подпись (длинные названия распирают строку) —
            шеврон остаётся, как у модели, усилия и собеседника. Название — в тултипе. */}
        {!compactStrip && MODE_META[displayMode].label}
        {/* Счётчик постоянных разрешений: без него «Bash разрешён навсегда» виден
            только тому, кто откроет меню, — то есть невидим. Показываем и в сжатом
            виде: это не подпись, а состояние прав чата */}
        {autoAllow.length > 0 && (
          <span style={{
            flexShrink: 0, padding: '0 5px', borderRadius: R.max,
            background: C.accentLight, color: C.accent,
            fontSize: FS.xs, fontWeight: 700, lineHeight: '16px',
          }}>
            {autoAllow.length}
          </span>
        )}
        {modeLocked ? (
          <Lock size={10} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, opacity: 0.6 }} />
        ) : (
          <ChevronDown size={compactStrip ? 10 : ICON_SIZE.xs} strokeWidth={ICON_STROKE}
            style={{ flexShrink: 0, opacity: 0.55, transform: modeMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
        )}
      </button>
      {modeMenuOpen && !modeLocked && (
        <div style={{
          // Десктоп: absolute от кнопки (вправо). Мобил: fixed во всю ширину (left/right 16px),
          // bottom — чуть выше кнопки по getBoundingClientRect, чтобы меню не уезжало за край
          // экрана, когда кнопка сместилась из-за переноса строк.
          ...(isMobile
            ? { position: 'fixed' as const, left: 16, right: 16, bottom: modeMenuBottom }
            : { position: 'absolute' as const, bottom: 'calc(100% + 6px)', left: 0, minWidth: 248 }),
          maxWidth: 'calc(100vw - 32px)',
          // Список постоянных разрешений может быть длинным — меню не должно
          // вырастать за экран (особенно на мобиле, где оно прижато к композеру)
          maxHeight: '60vh', overflowY: 'auto',
          background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl,
          boxShadow: SHADOW.dropdown, padding: 5, zIndex: Z.dropdown,
        }}>
          {MODES.filter(m => m !== 'plan' || planAvailable).map(m => {
            const active = m === mode;
            const danger = MODE_META[m].danger;
            return (
              <button key={m} onClick={() => { setModeMenuOpen(false); if (isDangerMode(m) && m !== mode) setPendingMode(m); else onModeChange(m); }}
                style={{
                  width: '100%', display: 'flex', alignItems: 'flex-start', gap: 9,
                  padding: isMobile ? '11px 11px' : '8px 9px',
                  borderRadius: R.md, border: 'none', background: active ? C.accentLight : 'transparent',
                  cursor: 'pointer', textAlign: 'left',
                }}
                onMouseEnter={e => { if (!active) e.currentTarget.style.background = C.accentLight; }}
                onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent'; }}
              >
                <span style={{ color: danger ? C.danger : active ? C.accent : C.textMuted, display: 'flex', marginTop: 1, flexShrink: 0 }}><ModeIcon mode={m} /></span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 600, color: danger ? C.danger : C.textHeading }}>
                    <span>{MODE_META[m].label}</span>
                    {danger && <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
                  </span>
                  <span style={{ display: 'block', fontSize: 11.5, color: C.textMuted, marginTop: 1, lineHeight: 1.35 }}>{MODE_META[m].desc}</span>
                </span>
                {active && (
                  <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.accent} style={{ flexShrink: 0, marginTop: 2 }} />
                )}
              </button>
            );
          })}
          {autoAllow.length > 0 && (
            <div style={{ marginTop: SP.xs, paddingTop: SP.xs, borderTop: `1px solid ${C.borderLight}` }}>
              <div style={{
                display: 'flex', alignItems: 'center', gap: 5, padding: '7px 9px 0',
                fontFamily: FONT.sans, fontSize: FS.xs, fontWeight: 700, color: C.textMuted,
                textTransform: 'uppercase', letterSpacing: 0.4,
              }}>
                <ShieldCheck size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
                Всегда разрешено в этом чате
              </div>
              <div style={{ padding: '3px 9px 0', fontSize: FS.xs, color: C.textMuted, lineHeight: 1.35 }}>
                Эти инструменты выполняются без вопроса, пока разрешение не снять.
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.xs, padding: `${SP.sm}px 9px ${SP.xs}px` }}>
                {autoAllow.map(tool => (
                  <span key={tool} style={{
                    display: 'inline-flex', alignItems: 'center', gap: SP.xs, maxWidth: '100%',
                    padding: '2px 3px 2px 9px', borderRadius: R.max,
                    background: C.bgPanel, border: `1px solid ${C.border}`,
                  }}>
                    <span style={{
                      minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
                    }}>
                      {tool}
                    </span>
                    <IconButton
                      size={isMobile ? 'sm' : 'xs'}
                      tone="danger"
                      title={`Снять разрешение для «${tool}»`}
                      onClick={() => { void onRevokeAutoAllow?.(tool); }}
                    >
                      <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    </IconButton>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );

  // Пояснение лока (Э8), десктоп: статичный каллаут В ПОТОКЕ (не всплывающий пузырь) —
  // рендерится отдельной строкой под полосой контролов, а не поповером у кнопки, чтобы
  // не перекрывать поле ввода композера (Майя ловила это на макете)
  const lockInfoCallout = lockInfoOpen && (
    <div style={{
      marginTop: 6, padding: '8px 10px', borderRadius: R.lg,
      background: C.bgSelected, border: `1px solid ${C.border}`,
      display: 'flex', alignItems: 'flex-start', gap: 7,
    }}>
      <Lock size={12} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0, marginTop: 2 }} />
      <span style={{ flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4 }}>
        {TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP}
      </span>
      <button
        onClick={() => setLockInfoOpen(false)}
        aria-label="Закрыть"
        style={{ flexShrink: 0, background: 'none', border: 'none', cursor: 'pointer', color: C.textMuted, padding: 2, display: 'flex' }}
      >
        <X size={12} strokeWidth={ICON_STROKE} />
      </button>
    </div>
  );

  // Быстрые фразы: попап у кнопки слева от микрофона. Якорь — rect самой кнопки
  // (Menu развернёт карточку вверх, композер стоит у нижней кромки)
  // Быстрые фразы — взрослая возможность: у детского набора её нет (key в allow-list нет)
  const phrasesButton: React.ReactNode = childSet ? null : (
    <button
      type="button"
      onClick={e => setPhrasesAnchor(e.currentTarget.getBoundingClientRect())}
      onContextMenu={(e) => e.preventDefault()}
      title="Быстрые фразы: готовое сообщение уходит одним нажатием"
      aria-label="Быстрые фразы"
      style={{
        ...iconBtnGuard,
        width: isMobile ? 36 : 32, height: isMobile ? 36 : 32, borderRadius: R.pill, border: 'none',
        background: 'none', cursor: 'pointer', color: C.textMuted,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        transition: 'color 0.15s, background 0.15s',
      }}
    >
      <QuickPhrasesIcon />
    </button>
  );

  // Голосовой ввод (диктовка) — key "voiceInput": без него в детском наборе кнопки нет.
  // Ч7: в мобильном нижнем ряду микрофон встаёт на месте «Отправить» — цель 40 (минимум
  // хит-зоны каркаса Г), десктопная правая группа оставляет 32
  const micButton = hasSpeech && (!childSet || childHas('voiceInput')) ? (
    <button
      type="button"
      onClick={startMic}
      onContextMenu={(e) => e.preventDefault()}
      title="Голосовой ввод"
      aria-label="Голосовой ввод"
      style={{
        ...iconBtnGuard,
        width: isMobile ? 40 : 32, height: isMobile ? 40 : 32, borderRadius: R.pill, border: 'none',
        background: 'none', cursor: 'pointer', color: C.textMuted,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        transition: 'color 0.15s, background 0.15s',
      }}
    >
      <Mic size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  ) : null;

  // Кнопка режима разговора — ОДНА на всё: занимает место «Отправить» при пустом поле,
  // запускает петлю (сказал → пауза → отправка → ответ вслух → снова слушаю) и выключает
  // её вместе с голосовым режимом. Отдельного тумблера озвучки (Volume2/VolumeX) больше нет.
  // Три состояния читаются цветом: выключено — нейтральная плашка, режим включён без петли —
  // светлый accent, петля активна — заливка accent
  // Режим разговора (петля «сказал → ответ вслух») — взрослый: у детского набора его нет.
  // Голосовой ввод (диктовка) — отдельная кнопка micButton, key "voiceInput"
  const voiceButton = !childSet && onToggleVoiceMode ? (
    <button
      type="button"
      // «Голос» — настройка только владельца проекта (QA-P1F): участнику неактивна
      // с причиной в подсказке; при выключенной кнопке петля не стартует вовсе
      disabled={!!voiceDeniedReason}
      onClick={handleVoiceButton}
      onContextMenu={(e) => e.preventDefault()}
      title={voiceDeniedReason
        ? `Режим разговора: ${voiceDeniedReason}`
        : talkActive
          ? 'Разговор идёт: говори — отвечу вслух. Нажми, чтобы выключить'
          : voiceMode
            ? 'Голосовой режим включён. Нажми — начнём разговор без рук'
            : digestVoice
              ? 'Режим разговора: говори — отвечу вслух коротким пересказом, ответ останется на экране'
              : 'Режим разговора: говори — отвечу вслух и снова буду слушать'}
      aria-label="Режим разговора"
      aria-pressed={voiceMode}
      style={{
        ...iconBtnGuard,
        // ДР-2 (К3): цель ряда 40 — «Разговор без рук» на телефоне не уже соседей
        width: isMobile ? 40 : 34, height: isMobile ? 40 : 34, borderRadius: R.pill, border: 'none',
        background: talkActive ? C.accent : voiceMode ? C.accentLight : C.bgSelected,
        color: talkActive ? C.onAccent : voiceMode ? C.accent : C.textMuted,
        cursor: voiceDeniedReason ? 'default' : 'pointer',
        opacity: voiceDeniedReason ? 0.4 : 1,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        transition: 'background 0.15s, color 0.15s, opacity 0.15s',
      }}
    >
      <AudioLines size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  ) : null;

  // Кнопка разговора в АКТИВНОЙ петле: всегда «остановить», в любой фазе. Отдельная от
  // voiceButton, потому что и вид, и смысл другие — не тумблер режима, а аварийный выход
  // (глушит чтение, прерывает ход, выходит из режима). Стиль повторяет «Стоп» генерации:
  // одинаковое действие должно выглядеть одинаково
  const talkStopButton = !childSet && onToggleVoiceMode ? (
    <button
      type="button"
      onClick={handleVoiceButton}
      onContextMenu={(e) => e.preventDefault()}
      title="Остановить разговор: прерву ответ и выйду из режима"
      aria-label="Остановить разговор"
      style={{
        ...iconBtnGuard,
        width: isMobile ? 38 : 34, height: isMobile ? 38 : 34, borderRadius: R.pill, border: 'none',
        background: C.navActive, color: C.onNavActive, boxShadow: `inset 0 0 0 1px ${C.navActiveEdge}`, cursor: 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
      }}
    >
      <StopIcon />
    </button>
  ) : null;

  // Во время записи mic+send заменяются на отмену (✕) и подтверждение (✓)
  const cancelRecBtn = (
    <button type="button" onClick={() => stopMic(false)} onContextMenu={(e) => e.preventDefault()} title="Отменить запись"
      style={{ ...iconBtnGuard, width: isMobile ? 36 : 32, height: isMobile ? 36 : 32, borderRadius: R.pill, border: 'none', background: C.dangerBg, color: C.danger, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  );
  const confirmRecBtn = (
    <button type="button" onClick={() => stopMic(true)} onContextMenu={(e) => e.preventDefault()} title="Готово — вставить текст"
      style={{ ...iconBtnGuard, width: isMobile ? 38 : 34, height: isMobile ? 38 : 34, borderRadius: R.pill, border: 'none', background: C.success, color: C.onAccent, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <Check size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
    </button>
  );

  // QA-цикл, ревью-консилиум и красная команда отправляются и без темы
  // (работают по текущему диффу/контексту)
  const canSend = hasText || attachments.length > 0
    || teamMech === 'qa' || teamMech === 'review' || teamMech === 'redteam';
  // Кнопка строки режима: при пустом поле — запуск вклада emptySubmit, если он есть
  // Идущий запуск и серое действие гасят кнопку и у моста чипов: их знает useActionRun, не режим
  const actionHold = actionsOn && (actionRun.state === 'running' || !!actionRun.action?.disabledReason);
  const modeSubmit = activeMode ? modeSubmitButton(activeMode, modeCtx, hasText, execBlocked || actionHold) : null;
  // Отказ вклада (исключение) причину уже показал сам — поле не трогаем
  const runEmptySubmit = async (run: () => Promise<void> | void) => {
    try { await run(); } catch { /* причина уже показана вкладом */ }
  };
  const stopButton = (
    <button
      type="button"
      onClick={onStop}
      onContextMenu={(e) => e.preventDefault()}
      aria-label="Остановить"
      data-state="stop"
      title="Остановить"
      style={{
        ...iconBtnGuard,
        width: isMobile ? 40 : 34,
        height: isMobile ? 40 : 34,
        borderRadius: R.pill,
        border: 'none',
        // Пара активной вкладки хаба: в светлой — чернильный круг, в тёмной — приподнятый, а не белое пятно
        background: C.navActive,
        color: C.onNavActive,
        boxShadow: `inset 0 0 0 1px ${C.navActiveEdge}`,
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <StopIcon />
    </button>
  );

  // «Стоп» показываем, только когда чат активен и в поле ничего не введено.
  // Как только появился текст — кнопка становится «Отправить» (даже во время генерации):
  // реплика встаёт в очередь следом за идущим ходом («Отправить следом»)
  const sendButton = isGenerating && !canSend ? stopButton : (
    <button
      type="button"
      onClick={() => void handleSend()}
      onContextMenu={(e) => e.preventDefault()}
      disabled={!canSend || execBlocked}
      data-composer-send
      data-state={isGenerating ? 'follow' : 'send'}
      aria-label={isMobile
        ? (isGenerating ? 'Отправить следом' : 'Отправить')
        : undefined}
      title={execBlocked
        ? (participantGate.blocked ? participantSendTitle(participantGate) : `Не отправится: ${execGate.reason ?? 'ход сейчас недоступен'}`)
        : isMobile
          ? (isGenerating ? 'Отправить следом' : 'Отправить')
          : 'Отправить (Enter) · Shift+Enter — новая строка'}
      style={{
        ...iconBtnGuard,
        width: isMobile ? 40 : 34,
        height: isMobile ? 40 : 34,
        borderRadius: R.pill,
        border: 'none',
        background: canSend && !execBlocked ? C.accent : C.bgSelected,
        color: canSend && !execBlocked ? C.onAccent : C.textMuted,
        cursor: canSend && !execBlocked ? 'pointer' : 'not-allowed',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        transition: 'background 0.15s, color 0.15s',
      }}
    >
      <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
    </button>
  );

  // Мобильный остров (Ч3, каркас В): нижний ряд [+ · режим · слот Ч7 · Отправить] вместо
  // губы с кнопками. Правая группа поля (фразы, микрофон, разговор) в ряд не входит:
  // голос переезжает в шторку «Голос» (Ч7). Ч7: микрофон 40 встаёт в ряд на месте
  // «Отправить», пока поле пустое — диктовка ближе большого пальца, чем отправка,
  // которой при пустом поле всё равно нечего нажимать. Запись (mobileRecording) —
  // композер целиком строка записи, нижний ряд в этом состоянии скрыт.
  // Слоты ряда: talkActive — «Остановить разговор», запись — null (ряд скрыт), режим
  // действия — null (кнопку запуска рисует mode bar), иначе — микрофон либо отправка
  const mobileIsland = !!isMobile && !childSet;
  // ДР-2 (К3): отправка в ряду есть ВСЕГДА — при пустом поле выключенная («Отправить»
  // неактивна без текста, спека composer `idle`); микрофон больше не подменяет её,
  // а стоит своей целью рядом. Пока идёт разговор — «Остановить разговор».
  const mobileSendRight = talkActive
    ? talkStopButton
    : mobileRecording
      ? null
      : activeMode
        ? null
        : sendButton;

  // Единый селектор собеседника (персона или .md-агент). Доступен и в начатом чате:
  // смена по ходу разговора разрешена (персона-слой пересобирается каждый ход).
  const companionSelector = !childSet && canPickCompanion && (personas.length > 0 || agents.length > 0) && onCompanionChange ? (
    <CompanionSelector
      personas={personas}
      agents={agents}
      selectedPersona={selectedPersona ?? null}
      selectedAgentName={selectedAgentName ?? null}
      onSelect={onCompanionChange}
      // W3-F1i: правовой блок смены (чужой чат общего проекта) — триггер выключен
      // с видимой подсказкой; выбор через этот селектор невозможен вовсе
      locked={companionLocked}
      sharedProject={isShared}
      isMobile={isMobile}
      wide={widePickers}
      compact={compactStrip}
      // Лестница деградации: собеседник теряет подпись вторым — после усилия.
      // B: усилие уже иконкой, собеседник ещё с подписью; с B2 собеседник тоже
      // иконкой. compact=false — обычный стиль без подписи у собеседника,
      // compactCompanion=true — схлопнуть только триггер собеседника
      compactCompanion={rightForm === 'B2'}
      // Потолок ширины подписи собеседника по форме (выводится из STRIP_RIGHT_MAX):
      // A-wide=270, A/B=140, B2/C=null (собеседник компактный, отдельный compactStyle)
      maxLabelWidth={rightMax.companionLabel ?? undefined}
      onCreateGroup={onCreateGroup}
    />
  ) : null;

  // Сворачиваемые кнопки полосы — в порядке показа. Не влезли → уезжают в «⋯» с конца
  // (то есть справа налево). Режим прав не сворачиваем: он и так крайний слева, а внутри
  // меню его собственный список выбора выглядел бы вложенным меню.
  // eslint-disable-next-line react-hooks/refs -- кнопки не refs: taint от onClick-обработчиков, читающих refs только в событиях
  const collapsible = [
    // Запись attach — по факту кнопки: без ключа attachFromSubject её нет ни в ряду, ни в меню
    attachButton && { key: 'attach', node: attachButton, item: { key: 'attach', icon: <Plus size={16} strokeWidth={ICON_STROKE} />, label: 'Прикрепить файл', sublabel: 'Добавить файл к сообщению', onClick: onAttach } },
    slashButton && { key: 'slash', node: slashButton, item: { key: 'slash', icon: <span style={{ fontFamily: FONT.mono, fontSize: 15, fontWeight: 700, lineHeight: 1 }}>/</span>, label: 'Вставить скилл', sublabel: 'Список навыков через «/»', onClick: handleSlashButton } },
    loopButton && { key: 'loop', node: loopButton, item: { key: 'loop', icon: <RefreshCw size={16} strokeWidth={ICON_STROKE} />, label: 'Цикл «до готово»', sublabel: 'Повторять итерациями, пока не готово', toggle: loopActive, onClick: () => toggleWorkLoopSafe?.() } },
    worktreeButton && { key: 'worktree', node: worktreeButton, item: { key: 'worktree', icon: <FolderGit2 size={16} strokeWidth={ICON_STROKE} />, label: 'Отдельное дерево', sublabel: worktreeToggleDisabled ? (worktreeActive ? `Включено · ${worktreeBranch} · идёт ход…` : 'Пока идёт ход, недоступно') : (worktreeActive ? `Включено · ${worktreeBranch}` : 'Чат в изолированном git worktree'), toggle: worktreeActive, disabled: worktreeToggleDisabled, onClick: () => { if (!worktreeToggleDisabled) void onToggleWorktree?.(); } } },
    discussButton && { key: 'discuss', node: discussButton, item: { key: 'discuss', icon: <Users size={16} strokeWidth={ICON_STROKE} />, label: 'Обсудить с командой', sublabel: 'Выбрать механику совместной работы', toggle: teamOpen, onClick: () => setTeamOpen(o => !o) } },
  ].filter(Boolean) as { key: string; node: React.ReactNode; item: OverflowItem }[];
  const shownCollapsible = collapsible.filter(c => composerVis.isVisible(c.key));

  // Пилюли активных режимов — сумма номиналов в ФАКТИЧЕСКОЙ форме (этап 2). Бейджи,
  // ушедшие в «⋯», дают 0 — кнопка «⋯» отдельно учитывается ниже (useToolbarOverflow
  // резервирует menuW только если в «⋯» что-то реально есть)
  const badgesWidth =
    (teamPill && !compactTeamPill ? tpPillW : 0)
    + (teamImplementBadge && !krInMenu ? krBadgeW : 0)
    + (loopPill && !loopInMenu ? loopPillW : 0);

  // === Видимость кнопок губы ===
  // «⋯» стоит в полосе ВСЕГДА, тумблеры внутри решают, что показывать рядом с ним.
  // Скрытые пользователем в ряд не встают и в подсчёте ширины не участвуют — они
  // живут пунктами меню; показанные сворачиваются по ширине, как раньше.
  // По умолчанию снаружи — «Прикрепить» и «Обсудить с командой»; скилл, цикл и
  // отдельное дерево живут в «⋯» (у режимов и так есть пилюли состояния).
  // composerVis и shownCollapsible объявлены выше (перед pickLayout): они нужны
  // бюджету правой группы, чтобы правая сжималась первой

  const visibleCount = useToolbarOverflow({
    stripRef,
    // У ребёнка нет ни modeButton, ни бейджей, ни правой группы: несжимаемых блоков в его
    // полосе нет вовсе — резервировать их номиналы значит выталкивать «＋» на узкой ширине
    leftBlock: childSet ? 0 : STRIP_LEFT_NOMINAL[isMobile ? 'm' : 'd'],
    badgesWidth,
    rightWidth,
    // Считаем только показанные: скрытых в ряду нет вовсе
    count: shownCollapsible.length,
    // Всегда включено (как в шапке FileViewer): решает замер полосы, а не ширина окна.
    // Гейт по isMobile оставлял планшет и телефон в ландшафте вовсе без сворачивания —
    // кнопки с flexShrink:0 выдавливали строку за край губы
    enabled: true,
    itemWidth: STRIP_BUTTON_NOMINAL[isMobile ? 'm' : 'd'],
    gap: isMobile ? 6 : 4,
    menuWidth: STRIP_MENU_NOMINAL[isMobile ? 'm' : 'd'],
    // Приоритет «сначала сжатие правых»: пока правая группа ещё держит подписи (форма
    // A-wide/A/B/B2) — левая полоса остаётся в ряду целиком, а правая группа сама
    // сжимается по собственной лестнице. Только когда правая ушла в полностью иконочную
    // форму C — левые начинают уезжать в «⋯» по обычному бюджету
    // Ребёнку сворачивать не во что: меню «⋯» ему не строится, а его кнопки — только
    // разрешённые набором, они обязаны оставаться в ряду
    forceAllVisible: !!childSet || rightForm !== 'C',
  });
  // Запасной клапан переполнения badgesRef отключён (этап 2): раньше он ловил обрезку
  // через overflow:hidden на самом блоке (scrollWidth > clientWidth). После снятия
  // overflow:hidden и перехода на бюджет из pickLayout признак «scrollWidth > clientWidth»
  // срабатывать перестал — клапан должен был молча выключиться. Здесь намеренно ничего
  // не пишем: пилюли в полосе подбираются бюджетом, обрезки «в никуда» не должно быть.
  // Флаг `badgesOverflowed` сохранён как локально используемый ниже — теперь он
  // отражает «пилюля ушла в «⋯»» (loopInMenu/krInMenu), а не замер DOM

  // Пилюли активных режимов не сворачиваются в обычном смысле — их состав подбирается
  // pickLayout (этап 2). В «⋯» дублируем их строками-свитчами ПО ФАКТУ свёрнутости
  // (loopInMenu / krInMenu / collapsedAny), а не по измерению scrollWidth (после снятия
  // overflow:hidden тот признак срабатывать перестал — клапан бы молча выключился).
  // Команда — когда механика выбрана, но в полосе её нет (например, кнопка «Обсудить»
  // уехала в «⋯» обычным ходом сворачивания — её значение короткое, sublabel —
  // единственное место, где оно видно, а дубль в существующее меню ничего не стоит)
  // Подпись строки цикла в меню «⋯»: три фазы — ожидание, итерация, верификация.
  // В фазе ожидания номер итерации НЕ показываем: он не растёт, и застывшая цифра
  // читается как зависание. Тернарник из трёх веток плохо читается — вынесено рядом.
  // phase допускает null: пилюля активна, а событие work_loop ещё не пришло
  const workLoopSublabel = (phase: 'working' | 'waiting' | 'verifying' | null, iteration: number, maxIterations: number) =>
    phase === 'verifying' ? 'Включено · верификация'
      : phase === 'waiting' ? 'Включено · ожидание исполнителя'
      : `Включено · итерация ${iteration}/${maxIterations}`;

  const activeModeItems = ([
    loopInMenu && loopActive && workLoop != null && onToggleWorkLoop && { key: 'loop-on',
      icon: <RefreshCw size={16} strokeWidth={ICON_STROKE} />, label: 'Цикл «до готово»',
      sublabel: workLoopSublabel(workLoop.phase, workLoop.iteration, workLoop.maxIterations),
      toggle: true, onClick: () => toggleWorkLoopSafe?.() },
    // Этап 2: бейдж «Командная реализация» в «⋯» как строка-свитч. Клик открывает тот же
    // поповер (выключение с подтверждением остаётся там, где было). Toggle отражает
    // состояние авто-волн (визуальный индикатор на правом краю меню). Если чип «Авто»
    // видим в полосе — на бейдже уже есть его копия, эту строку не рисуем (autoState
    // приходит из бейджа)
    krInMenu && teamImplement && { key: 'team-impl-on',
      icon: <Users size={16} strokeWidth={ICON_STROKE} />, label: 'Командная реализация',
      sublabel: teamImplement.autoWaves ? 'авто-волны включены' : 'авто-волны выключены',
      toggle: true,
      // Этап 2: клик в «⋯» открывает ТОТ ЖЕ поповер, что и клик по бейджу в полосе —
      // через window event. Подтверждение выключения остаётся в поповере, выключение
      // одним тапом НЕ делаем (у него есть подтверждение — действие должно жить там же)
      onClick: () => { window.dispatchEvent(new CustomEvent('cc-team-impl-open-info')); } },
    // Этап 2: дубль «Обсудить с командой» в «⋯» — ТОЛЬКО когда механика выбрана И её
      // пилюля в полосе свёрнута до компактной (полная форма показывает имя — дубль лишний).
      // Без выбранной механики — НЕ рисуем: клавиша «discuss» уже ушла в «⋯» как обычная
      // collapsed-кнопка (см. collapsible), а добавлять ещё один «Обсудить» с toggle=true
      // было бы ложью для ассистивных технологий (диктор сказал бы «включено» при
      // невыбранной механике) и для тултипа «⋯» («есть включённые режимы» — находка
      // QA 2026-08-24). Условие именно «факт компактности пилюли», а не измерение DOM
      // (спека, раздел «Риски»)
      (teamMech && compactTeamPill) && { key: 'discuss-on', icon: <Users size={16} strokeWidth={ICON_STROKE} />,
        label: 'Обсудить с командой',
        sublabel: `Включено · ${teamMechMeta?.name ?? ''}`,
        toggle: true, onClick: () => setTeamMech(null) },
  ].filter(Boolean) as OverflowItem[]);
  // Глазик-спутник строки: показывает, стоит ли кнопка в самой полосе, и переключает
  // это по клику (меню не закрывается — набор выставляется одним заходом)
  const visAction = (key: string) => ({
    icon: composerVis.isVisible(key)
      ? <Eye size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
      : <EyeOff size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />,
    title: composerVis.isVisible(key) ? 'Убрать в меню' : 'Показывать кнопкой в ряду',
    onClick: () => composerVis.toggle(key),
  });
  // В «⋯» — ВСЕ кнопки ряда: клик по строке выполняет действие, глазик справа решает,
  // стоит ли кнопка в самой полосе. Не влезшие по ширине и скрытые пользователем
  // отличаются только состоянием глаза — отдельных секций не нужно
  const stripKeys = new Set(shownCollapsible.slice(0, visibleCount).map(c => c.key));
  const hiddenItems: OverflowItem[] = [
    ...collapsible.map(c => ({ ...c.item, action: visAction(c.key) })),
    // create-ярлыки («Картинка/Звук/Видео») — взрослый состав меню: у детского набора их нет
    ...(!childSet ? shortcutOverflowItems(stripShortcuts, stripKeys.has('attach')) : []),
    ...activeModeItems,
  ];

  // Индикатор на «⋯» означает «живое состояние спрятано»: считаем только по строкам,
  // которых в самой полосе сейчас нет: в hiddenItems теперь входит ВЕСЬ ряд
  // (ради глазиков), проверка «есть toggle» без этого гейта горела бы и тогда, когда
  // включённая кнопка стоит на виду
  const menuOnlyActive = hiddenItems.some(i => i.toggle && !stripKeys.has(i.key));

  // Right-click по губе (desktop) открывает то же «Ещё» — но ВСЕГДА в полном составе,
  // независимо от того, что реально спрятано шириной: жест должен быть путём ко всем
  // кнопкам, а не только к тем, что не влезли. Счётчик counter отличает открытия
  const [ctxOpen, setCtxOpen] = useState(0);
  const ctxAnchorRef = useRef<DOMRect | null>(null);

  // Офлайн: заглушка вместо полей. Компонент остаётся смонтированным, поэтому
  // набранный текст (text) сохраняется до возврата в онлайн. Ранний return строго
  // ПОСЛЕ всех хуков (useToolbarOverflow и пр.) — иначе число хуков между рендерами
  // расходится и React падает с «Rendered fewer hooks than expected».
  if (offline) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
        padding: '14px', borderRadius: 14, background: C.bgPanel,
        border: `1px solid ${C.border}`, color: C.textMuted, fontSize: 13, fontWeight: 600,
      }}>
        <WifiOff size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
        Отправка недоступна офлайн
      </div>
    );
  }

  return (
    // Приём файла ловит вся обёртка, а не только белая карточка: полоса контролов под
    // ней визуально часть композера, и промах по ней иначе открывал бы файл в браузере
    // (SPA перезагрузилась бы вместе с черновиком). Оверлей-подсказку рисует карточка.
    // dragleave от детей игнорируем по relatedTarget — иначе подсказка мигает при движении
    <div
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
    >
      {/* Баннер закрытого гейта хода (ADR-016 §3.4): у локального проекта с недоступной
          exec говорим, что сообщение не уйдёт и что с этим делать. Кнопка отправки при
          этом недоступна, Enter гасится в handleSend */}
      {participantGate.blocked && (
        <Notice
          tone="info"
          icon={Eye}
          data-composer-participant-gate
          style={{ margin: `0 ${SP.sm}px ${SP.xs}px` }}
        >
          {participantComposerText(participantGate)}
        </Notice>
      )}
      {execBlocked && !participantGate.blocked && (
        <Notice
          data-composer-exec-gate
          icon={Unplug}
          title={execDeviceOffline
            ? 'Сообщение не отправится, пока устройство проекта не в сети'
            : 'Сообщение сейчас не отправится'}
          style={{ margin: `0 ${SP.sm}px ${SP.xs}px` }}
        >
          {!execDeviceOffline && execGate.reason && <>{execGate.reason.replace(/\.$/, '')}. </>}
          Включите компьютер проекта и запустите на нём агента устройства.
          Задачи и отложенные сообщения дождутся устройства сами.
        </Notice>
      )}
      {rateWindow?.level === 'danger' && <RateLimitNotice w={rateWindow} />}
      {/* Раскрывашка «Обсудить с командой» — над полем композера. На мобиле (Ч5)
          её заменяет шторка TeamSheetMobile: два оверлея на один teamOpen не рисуем */}
      {canDiscuss && !mobileIsland && (
        <TeamDrawer
          open={teamOpen}
          mech={teamMech}
          chat={teamChatKind}
          settings={teamSettings}
          candidates={mentionable}
          availableSkills={skills.map(s => s.name)}
          isProjectChat={isProjectChat}
          chatMode={mode}
          implementActive={!!teamImplement}
          isMobile={isMobile}
          onPick={id => { setTeamMech(id); textareaRef.current?.focus(); }}
          onSettings={setTeamSettings}
          onClose={() => setTeamOpen(false)}
          onResetModes={!execBlocked && skills.some(s => s.name === 'oh-my-claudecode:cancel')
            ? () => {
                // Тихий ход: чистит state зависших OMC-режимов (autopilot/ultraqa/ralph).
                // Признака «было ли что чистить» на фронте нет — тост нейтральный
                onSend('/oh-my-claudecode:cancel', [], { auto: true });
                showToast('Командные режимы', 'Запрос на сброс отправлен');
                setTeamOpen(false);
              }
            : undefined}
        />
      )}
      {/* Ч5/Ч5д: мобильная шторка «Обсудить с командой» — вход из кнопки «Команда»
          нижнего ряда, из пилюли механики и из пункта «⋯» (та же шторка с выбором
          механики); запуск — startTeamDiscussion через гейты handleSend */}
      {mobileIsland && (
        <TeamSheetMobile
          open={teamOpen}
          candidates={mentionable}
          selectedIds={teamSettings.participants.map(p => p.id)}
          mech={teamMech}
          availableSkills={skills.map(s => s.name)}
          onPickMech={id => setTeamMech(id)}
          onToggle={p => setTeamSettings(s => ({
            ...s,
            participants: s.participants.some(x => x.id === p.id)
              ? s.participants.filter(x => x.id !== p.id)
              : [...s.participants, { id: p.id, handle: p.handle, name: p.name, role: p.role }],
          }))}
          text={text}
          onStart={startTeamDiscussion}
          onClose={() => setTeamOpen(false)}
        />
      )}
    {/* Обёртка карточки ввода: держит её вместе с aurora-нимбом. Нимб — сиблинг
        ЗА карточкой: тело прячет непрозрачный фон самой карточки, наружу торчит
        только ореол. Порядок слоёв решают z-уровни в общем контексте обёртки:
        карточка z:2 > нимб z:0 (карточка глушит нимб телом, наружу — только
        верхний ореол). Губа контролов снизу — z:AUTO и НЕ создаёт стокинг-контекст:
        её попапы (модель/усилие/«⋯», Z.dropdown) выстреливают в общий контекст
        поверх карточки; опаковый фон губы при этом рисуется под карточкой (DOM
        идёт раньше неё), а нижний вылет нимба гасится собственным bottom-стопом */}
    <div style={{ position: 'relative' }}>
      {auroraVisible && (
        <Aurora
          // Я говорю (listening/pending) — оранжевый accent (токен auroraUser в
          // обеих темах = accent). Весь цикл ответа AI (ход + озвучка) и озвучка
          // вне петли — цвет проекта («голос проекта», альфу накладываем поверх
          // hex — см. withAuroraAlpha); вне проекта — тоже accent (как «я говорю»)
          color={talkActive && (handsFree.phase === 'listening' || handsFree.phase === 'pending') || !auroraColorHex
            ? C.auroraUser
            : withAuroraAlpha(auroraColorHex, 1)}
          bandRef={auroraRef}
          lift={auroraLift}
        />
      )}
      <div data-composer-card="" style={{ ...containerStyle, position: 'relative', zIndex: 2 }}>
      {/* Перетаскивание файла над композером: подсказка поверх карточки.
          pointerEvents:none — иначе слой перехватил бы drop у самой карточки */}
      {dragOver && (
        <div style={{
          position: 'absolute', inset: 0, zIndex: 4, pointerEvents: 'none',
          borderRadius: R.xxl, background: C.accentLight,
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
          color: C.textHeading, fontSize: FS.base, fontWeight: 600, textAlign: 'center', padding: '0 12px',
        }}>
          <Paperclip size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.accent }} />
          Отпустите — прикрепим к сообщению
        </div>
      )}
      {/* Полоска-прогресс лимита подписки по кромке карточки (warn; danger — плашкой выше).
          На мобиле (Ч3) её заменяет MobileRateRow над полем */}
      {rateWindow?.level === 'warn' && !mobileIsland && <RateStripe w={rateWindow} isMobile={isMobile} />}
      {/* Dropdown скиллов (показывается над полем ввода при /query) */}
      {showSkillsDropdown && skills.length > 0 && (
        <SkillsDropdown
          skills={skills}
          query={skillQuery}
          onSelect={handleSkillSelect}
          onClose={() => setShowSkillsDropdown(false)}
          anchorRef={textareaRef as React.RefObject<HTMLElement | null>}
          isMobile={isMobile}
        />
      )}
      {/* Dropdown @упоминаний персон (при @query, флаг persona-mentions) */}
      {showMentions && mentionable.length > 0 && (
        <MentionsDropdown
          personas={mentionable}
          query={mentionQuery}
          onSelect={handleMentionSelect}
          onClose={() => setShowMentions(false)}
          anchorRef={textareaRef as React.RefObject<HTMLElement | null>}
          isMobile={isMobile}
        />
      )}
      {/* Плашка «разговор на паузе»: голосовой режим включён (ответы озвучиваются),
          а петли разговора нет — она не переживает смену чата/раздела/F5. Отдельная
          строка НАД полем ввода, а не замена его: поле обязано оставаться полем —
          и тесты, и человек продолжают печатать в голосовом режиме без петли */}
      {/* Строка обязательна, а не декоративна: режим переживает F5 и смену чата, и без
          напоминания единственными признаками включённой озвучки остаются оттенок кнопки
          и сияние в момент речи — включил утром, вернулся вечером, ответ заговорил.
          Текст следует за стилем: он объясняет, что именно прозвучит, а выбирать тут
          нечего — стиль выводится из ширины экрана */}
      {/* У детского набора строки нет: режимом разговора ребёнок не управляет (key "voiceMode"
          в allow-list нет) — напоминать о режиме, которого ребёнку не дали, нечестно */}
      {!childSet && voiceMode && !talkActive && !workLoop?.active && !teamMech && (
        <VoiceStatusRow
          icon={digestVoice
            ? <AudioLines size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />
            : <VolumeX size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} color={C.textMuted} style={{ flexShrink: 0 }} />}
          text={digestVoice
            ? 'Вслух — короткий пересказ, ответ на экране целиком'
            : 'Разговор на паузе — ответы всё ещё озвучиваются'}
          isMobile={isMobile}
        />
      )}
      {/* Чипы вложений */}
      {(attachments.length > 0 || !!leadingChips) && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: SP.sm,
            // Поле карточки (7–10 px) уже есть: по бокам — как у строки действий (SP.xxs),
            // иначе чипы стоят на 10 px правее «Чат / Нарисовать» и плейсхолдера
            padding: `${SP.xs}px ${SP.xxs}px`,
          }}
        >
          {leadingChips}
          {/* Плитку типа кладём в подпись, а не в leading: leading обрезает содержимое
              кругом под аватар и срезал бы углы квадратной плитки */}
          {attachments.map((filePath) => {
            const name = basename(filePath);
            return (
              <Chip key={filePath} title={name} touch={isMobile} onRemove={() => onRemoveAttachment(filePath)} removeLabel={`Убрать вложение ${name}`}>
                <FileTypeTile name={name} />
                {middleEllipsis(name, isMobile ? 22 : 30)}
              </Chip>
            );
          })}
        </div>
      )}

      {/* Чипы подсистем (слот composer-chip): вклад сам решает, рисоваться ли.
          У детского набора их нет: ни одной подсистемной фичи в allow-list нет */}
      {!childSet && slotChips.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: SP.sm, padding: `0 ${SP.xxs}px` }}>
          {slotChips.map(c => (
            <Fragment key={c.name}>{c.render?.({ projectId: project?.id ?? null, sessionId, isMobile: !!isMobile, modeId: activeMode ? modeId : null })}</Fragment>
          ))}
        </div>
      )}

      {/* В белой рамке — только сам ввод: поле, микрофон и «отправить».
          Выросшее выше столбца кнопок поле разворачивает правую группу
          вертикально (columnRight) — кнопки прижимаются к низу, «отправить»
          остаётся в правом нижнем углу, поле забирает ширину карточки */}
      {actionsOn && !talkActive && !isListening && (
        <ComposerActionRow
          actions={surface.actions}
          selectedId={surface.action?.id ?? null}
          onSelect={id => { rememberAction(sessionId, surface.objectKey, id); textareaRef.current?.focus(); }}
          question={surface.action?.question && actionRun.answer !== null
            ? { value: actionRun.answer, onChange: v => actionRun.setParam(surface.action!.question!.param, v) }
            : null}
          isMobile={!!isMobile}
        />
      )}
      {activeMode?.hint && !talkActive && (
        <div data-composer-mode-hint="" style={{ padding: `${SP.xxs}px ${SP.sm}px 0` }}>{activeMode.hint(modeCtx)}</div>
      )}
      {/* Мобильный остров (Ч3): лимит-плашка над полем */}
      {mobileIsland && rateWindow?.level === 'warn' && <MobileRateRow w={rateWindow} />}
      <div style={{ display: 'flex', alignItems: columnRight ? 'flex-end' : 'center', gap: 6 }}>
        {inputArea}
        {mobileIsland ? null : (
        <div style={{ display: 'flex', flexDirection: columnRight ? 'column' : 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {/* Три ветки правой группы. В петле — ВСЕГДА одна кнопка «остановить», в любой
              фазе (решение владельца): один жест глушит чтение, прерывает ход и выходит
              из режима. Разбираться, что означает кнопка сейчас, на ходу невозможно.
              Вне петли кнопка режима стоит на месте «Отправить» при пустом поле —
              порядок «стоп → отправить» внутри sendButton не меняется */}
          {talkActive
            ? talkStopButton
            : isListening
              ? <>{cancelRecBtn}{confirmRecBtn}</>
              : activeMode
                ? null
                : <>{phrasesButton}{micButton}{!canSend && !isGenerating && voiceButton ? voiceButton : sendButton}</>}
        </div>
        )}
      </div>
      {/* Мобильный остров (Ч3): нижний ряд — «+», режим прав, слот Ч7, отправка.
          Режим зафиксирован штабом — тап открывает пояснение (Modal), не шторку.
          Ч7: во время записи композер целиком строка записи — нижний ряд скрыт */}
      {mobileIsland && !mobileRecording && (
        <ComposerBottomRow
          onPlus={() => setMobilePlusOpen(true)}
          plusDot={loopActive}
          mode={displayMode}
          modeLocked={modeLocked}
          onMode={() => { if (modeLocked) { setLockInfoOpen(true); return; } setMobileModeSheet(true); }}
          right={mobileSendRight}
          // Ч5: «Команда» — только в проектном чате с командой; механика выбрана — заливка
          team={canDiscuss && isProjectChat && mentionable.length > 0
            ? { active: !!teamMech, onClick: () => setTeamOpen(true) }
            : null}
          // ДР-2 (К3): ряд из шести целей по спеке композера — «Разговор без рук»
          // (наушники) своей кнопкой и микрофон отдельно от «Отправить». Чипы
          // «Где»/«Чем» отсюда ушли в строку контекста (губу) — там они не спорят
          // с подписью режима прав
          talk={voiceButton}
          mic={talkActive || mobileRecording || activeMode ? null : micButton}
        />
      )}
      {/* Режим действия: третья строка — метка вида слева, запуск справа */}
      {activeMode && !talkActive && !isListening && (
        <div data-composer-mode-bar="" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, padding: `0 ${SP.xxs}px ${SP.xxs}px` }}>
          {kindNote && (
            <span data-composer-note="" style={{ display: 'inline-flex', minWidth: 0 }}>
              <Chip title={kindNote.hint} onRemove={kindNote.clear} maxW={220}>{kindNote.label}</Chip>
            </span>
          )}
          <span style={{ flex: 1 }} />
          <span data-composer-send={modeSubmit!.kind === 'empty' ? 'empty' : ''} style={{ display: 'inline-flex', minWidth: 0, flexShrink: 1 }}>
            <Button size="sm" pill variant="primary" disabled={modeSubmit!.disabled}
              title={actionsOn && !hasText ? actionRun.blocked ?? undefined : undefined}
              onClick={() => { if (modeSubmit!.run) void runEmptySubmit(modeSubmit!.run); else void handleSend(); }} style={{ minWidth: 0 }}>
              {modeSubmit!.label ?? <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />}
            </Button>
          </span>
        </div>
      )}
      </div>
    </div>

    {/* Полоса контролов — ПОД рамкой композера, на собственной «губе»: на десктопе
        чат живёт на холсте с дудл-паттерном, и без опаковой плашки фон просвечивал бы
        прямо под кнопками. Губа ПРИМЫКАЕТ к карточке композера (стиль Claude Desktop):
        отрицательный margin заводит её верх под карточку (карточка positioned с
        zIndex:2 и рисуется поверх губы), скруглены только нижние углы. Строка всегда
        одна: на узком экране пикеры справа схлопнуты в иконки, а левые кнопки по мере
        нехватки места уезжают справа налево в «⋯» (см. useToolbarOverflow).
        zIndex тут ЗАПРЕЩЁН: стокинг-контекст запер бы попапы губы (Z.dropdown)
        под карточкой — «композер над попапами». Губа и так ниже карточки: она
        стоит в DOM раньше и обе позиционированы в одном контексте обёртки */}
    {/* Мобильный остров (Ч3): губы с кнопками и пикерами на телефоне у взрослого нет —
        её место занял нижний ряд [+ · режим · слот Ч4 · Отправить] в карточке */}
    {!mobileIsland && (
    <div ref={stripRef} className={isMobile ? undefined : 'cc-ghost-zone'} onContextMenu={isMobile ? undefined : e => {
      // Правый клик по губе (desktop) — полное меню всех кнопок ряда у курсора
      e.preventDefault();
      ctxAnchorRef.current = new DOMRect(e.clientX, e.clientY, 0, 0);
      setCtxOpen(c => c + 1);
    }} style={{
      position: 'relative',
      display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 4,
      flexWrap: 'nowrap', minWidth: 0,
      ...(isMobile
        ? { marginTop: 7, padding: '0 2px' }
        // Нижняя губа (геометрия — composerLip). Тень снизу — как у панелей-островов: губа стоит с ними
        // на одной линии, и обрыв без тени рядом с их мягким низом виден
        : composerLip('bottom')),
    }}>
      <div ref={fixedLeftRef} style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 4, flexShrink: 0 }}>
        {modeButton}
      </div>
      {/* Ghost-заглушение сворачиваемого ряда (только десктоп — класс гасится вне
          hover-media): спан-обёртки кнопок остаются «своими» для арифметики
          useToolbarOverflow, заглушку несёт каждая. В ряду — только показанные
          пользователем, из них по ширине помещается visibleCount */}
      {shownCollapsible.slice(0, visibleCount).map(c => (
        <span key={c.key} className={isMobile ? undefined : 'cc-ghost-actions'} style={{ display: 'flex', flexShrink: 0 }}>{c.node}</span>
      ))}
      {/* Скрытое ctx-меню правого клика: без триггера, открывается внешним сигналом.
          Живёт отдельно от «⋯»: тот показывает состав ряда, а жест обязан давать
          доступ ко ВСЕМ кнопкам независимо от ширины полосы */}
      {/* Ребёнку — ни ctx-меню, ни «⋯»: в его единственном пункте был бы дубль «Прикрепить
          файл» и глазик видимости — ключей этих контролов в детском allow-list нет */}
      {!childSet && !isMobile && hiddenItems.length > 0 && (
        <ToolbarOverflowMenu items={hiddenItems} title="Все действия"
          renderTrigger={() => null}
          openTrigger={{ counter: ctxOpen, anchor: ctxAnchorRef.current }} />
      )}
      {!childSet && hiddenItems.length > 0 && (
        // Этап 2: triggerTitle динамический — если в меню есть активные (toggle=true)
        // строки, подсказываем, что внутри живое состояние, а не просто свёрнутые
        // кнопки. Иначе «Ещё» безобидно, но человек думает, что там пусто
        <ToolbarOverflowMenu
          isMobile={isMobile}
          items={hiddenItems}
          title="Ещё"
          indicator={menuOnlyActive}
          triggerSize={isMobile ? undefined : 28}
          triggerTitle={menuOnlyActive
            ? 'Ещё · есть включённые режимы'
            : 'Ещё'}
        />
      )}
      <div ref={badgesRef} style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 4, flexShrink: 0 }}>
        {/* Порядок — по приоритету важности: пилюля механики (меняет смысл «Отправить»
            прямо сейчас), бейдж КР (живое состояние идущего хода), цикл «до готово»
            (у него есть полноценный дубль строкой в «⋯»). Обрезка справа уезжала
            бы первой в самую важную пилюлю — потому здесь и flexShrink:0, и без
            overflow:hidden: состав подбирается бюджетом (этап 2), а не подрезкой. */}
        {teamPill}
        {teamImplementBadge}
        {loopPill}
      </div>
      {/* Правая группа: «модель · усилие» → собеседник, прижаты к правому краю.
          У детского набора её нет вовсе: ни модели, ни поставщика, ни собеседника */}
      {!childSet && (onModelChange || companionSelector) && (
        <div ref={rightRef} style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: isMobile ? 6 : 4, flexShrink: 0 }}>
          {onModelChange && (
            <ComposerModelPicker
              value={model}
              onChange={onModelChange}
              // F1: проекция каталога локального проекта (null — глобальный каталог)
              catalog={modelCatalog}
              participant={isMember}
              started={chatStarted}
              isMobile={isMobile}
              compact={compactStrip}
              // У чата с персоной своё назначение модели — пункт «По умолчанию» подписывается им
              usage={selectedPersona ? USAGE.chatPersona : USAGE.chatNew}
              // Усилие живёт в той же плашке: подпись уровня снимается с формы B
              effort={effort}
              onEffortChange={onEffortChange}
              showEffortLabel={rightMax.effort !== null}
              maxTriggerWidth={rightMax.model === null ? undefined : rightMax.model + (rightMax.effort ?? 0)}
            />
          )}
          {companionSelector}
        </div>
      )}
    </div>
    )}

    {/* Десктоп-только: на мобиле пояснение лока — нижняя шторка (Modal отдельным
        узлом рядом со шторкой режима) */}
    {!isMobile && lockInfoCallout}

    {/* Быстрые фразы: попап списка (клик по фразе = обычная отправка мимо поля ввода,
        черновик в поле остаётся нетронутым) и модалка правки набора */}
    {phrasesAnchor && (
      <QuickPhrasesMenu
        anchor={phrasesAnchor}
        onClose={() => setPhrasesAnchor(null)}
        onPick={text => void handleSend(text)}
        onEdit={() => setPhrasesEditOpen(true)}
      />
    )}

    {phrasesEditOpen && <QuickPhrasesDialog onClose={() => setPhrasesEditOpen(false)} />}

    {plusMenuNode}

    {/* Мобильный остров (Ч3): шторка «+» «Добавить и ход» — вложения, фото, файл
        проекта, раздел «Ход»: цикл и строки режимов (общий блок с шторкой режимов) */}
    {mobilePlusOpen && (
      <ComposerPlusSheet
        projectId={onReplaceAttachments ? project?.id ?? null : null}
        loopActive={loopActive}
        onToggleLoop={toggleWorkLoopSafe}
        onAttach={() => { setMobilePlusOpen(false); onAttach(); }}
        onPickPhoto={files => { setMobilePlusOpen(false); onAttachFiles?.(files); }}
        onPickProjectFile={() => { setMobilePlusOpen(false); setMobileAttachPicker(true); }}
        mode={mode}
        modeLocked={modeLocked}
        planAvailable={planAvailable}
        onModePick={m => {
          if (isDangerMode(m) && m !== mode) { setPendingMode(m); return; }
          setMobilePlusOpen(false);
          onModeChange(m);
        }}
        // Ч6: «Генерация» — шторка «+» уступает место шторке «Генерация»
        onOpenGeneration={() => { setMobilePlusOpen(false); setMobileGenOpen(true); }}
        // Ч7: «Голос» — шторка «+» уступает место шторке «Голос»
        onOpenVoice={() => { setMobilePlusOpen(false); setMobileVoiceSheet(true); }}
        // M2-B2, раздел «Действия»: фразы (попап у позиции «+»), команды (прежний
        // путь «/»), дерево (проброс onToggleWorktree как есть — подтверждение
        // в обеих направлениях на стороне ChatPanel), настройка кнопок
        onOpenPhrases={() => {
          setMobilePlusOpen(false);
          // Якорь попапа — позиция кнопки «+»: шторка к этому моменту закрыта,
          // кнопка в DOM. В тестовом окружении rect может отсутствовать — фолбэк
          // у нижней кромки экрана (Menu в anchor-режиме развернётся вверх)
          const el = document.querySelector('[data-composer-row-plus]');
          const rect = (el as HTMLElement | null)?.getBoundingClientRect?.();
          const vh = window.innerHeight || 780;
          setPhrasesAnchor(rect && typeof rect.top === 'number' ? rect : ({
            top: vh - 96, bottom: vh - 56, left: 8, right: 48, width: 40, height: 40,
          } as DOMRect));
        }}
        // Без скиллов каталог пуст — как у десктопной slashButton, входа нет
        onOpenCommands={skills.length > 0 ? () => {
          setMobilePlusOpen(false);
          // Вставка «/» и каталог скиллов — тот же путь, что у десктопной slashButton;
          // выбор скилла возвращает фокус и каретку к аргументу (handleSkillSelect)
          handleSlashButton();
        } : undefined}
        worktreeBranch={worktreeBranch ?? null}
        worktreeBlockedReason={worktreeSheetReason}
        // Проброс как есть (контракт ChatPanel — () => void): строка закрывает шторку
        // и зовёт обработчик. Своего ConfirmDialog здесь быть НЕ должно — иначе
        // получается ВТОРОЕ окно подтверждения поверх модалки ChatPanel
        onToggleWorktree={onToggleWorktree ? () => { setMobilePlusOpen(false); onToggleWorktree(); } : undefined}
        onOpenCustomize={() => { setMobilePlusOpen(false); setMobileButtonsOpen(true); }}
        onClose={() => setMobilePlusOpen(false)}
      />
    )}
    {/* M2-B2: шторка «Настроить кнопки» — видимость и порядок раздела «Действия»
        мобильного «+» (стор cc_mobile_composer_actions, десктоп не трогает) */}
    {mobileButtonsOpen && (
      <MobileButtonsConfigSheet onClose={() => setMobileButtonsOpen(false)} />
    )}
    {/* Ч6: шторка «Генерация» — вид сегментами, промпт, «Сгенерировать» 48 */}
    {mobileGenOpen && (
      <GenerationSheet
        onClose={() => setMobileGenOpen(false)}
        onGenerate={handleGenerate}
      />
    )}
    {/* Ч7: шторка «Голос» — голосовой режим ответа (поле сессии), голос озвучки
        (стиль выводится из устройства, не настраивается) и вход в «Разговор без рук» */}
    {mobileVoiceSheet && (
      <VoiceSheet
        voiceMode={voiceMode}
        onToggleVoiceMode={next => { void Promise.resolve(onToggleVoiceMode?.(next)).catch(() => {}); }}
        voiceDeniedReason={voiceDeniedReason}
        voiceStyleLabel={digestVoice ? 'Полный ответ, вслух — пересказ' : 'Короткий ответ, читается вслух'}
        onOpenHandsFree={openHandsFree}
        onClose={() => setMobileVoiceSheet(false)}
      />
    )}
    {/* Ч7: «Разговор без рук» — полноэкранный оверлей поверх чата. Петля остаётся в
        Composer (useHandsFree): экран — её view, источник правды не обходится. Маршрут
        #/hands-free в HIDE_TABBAR: таббар гасит shouldHideTabbar */}
    {mobileHandsFree && (
      <HandsFreePage
        phase={handsFree.phase}
        buffer={handsFree.buffer}
        voiceMode={voiceMode}
        micDenied={!hasSpeech || isMicKeyboardFallback()}
        onRetryMic={() => { startMic(); }}
        onPause={pauseHandsFree}
        onResume={resumeHandsFree}
        onFinish={finishHandsFree}
        onClose={collapseHandsFree}
        speechPhase={speechPhase}
      />
    )}
    {/* Э8: пояснение замка режима на мобиле — нижняя шторка (Modal): hover недоступен
        на тач, поэтому тап открывает Modal вместо статичного каллаута десктопа.
        Вне modeButton намеренно: на телефоне губа с modeButton не рендерится
        (mobileIsland), а нижний ряд зовёт эту шторку тапом по «Заблокирован» —
        рендер пояснения не должен зависеть от modeButton (доработка Ч3д) */}
    {lockInfoOpen && isMobile && (
      <Modal title="Штаб планирует" onClose={() => setLockInfoOpen(false)} width={MODAL_W.confirm}>
        <p style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5, margin: 0 }}>
          {TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP}
        </p>
      </Modal>
    )}
    {/* Шторка «Режим прав»: вход из нижнего ряда. Опасный режим — через подтверждение:
        шторка остаётся открытой поверх диалога, «Включить режим» включает и закрывает всё */}
    {mobileModeSheet && (
      <PermissionModeSheet
        value={mode}
        onPick={m => {
          if (isDangerMode(m) && m !== mode) { setPendingMode(m); return; }
          setMobileModeSheet(false);
          onModeChange(m);
        }}
        locked={modeLocked}
        lockedReason={TEAM_IMPLEMENT_MODE_LOCKED_TOOLTIP}
        planAvailable={planAvailable}
        autoAllow={autoAllow}
        onRevoke={tool => { void onRevokeAutoAllow?.(tool); }}
        onClose={() => setMobileModeSheet(false)}
      />
    )}
    {/* «Файл проекта»: пикер файлов проекта поверх шторки «+» — выбор добавляет путь
        к вложениям через onReplaceAttachments (список владеет ChatPanel) */}
    {mobileAttachPicker && project && (
      <AttachPicker
        projectId={project.id}
        selected={attachments}
        onToggle={path => {
          const next = attachments.includes(path)
            ? attachments.filter(p => p !== path)
            : [...attachments, path];
          onReplaceAttachments?.(next);
        }}
        onClose={() => setMobileAttachPicker(false)}
      />
    )}

    {pendingMode && (
      <DangerModeConfirm
        mode={pendingMode}
        assistantName={asstName}
        onConfirm={() => { onModeChange(pendingMode); setPendingMode(null); setMobileModeSheet(false); setMobilePlusOpen(false); }}
        onCancel={() => setPendingMode(null)}
        />
    )}
    </div>
  );
}

export function Composer(props: ComposerProps) {
  // Ф1g: детская оболочка удалена — детский композера больше нет, ребёнок идёт через
  // штатный Composer с childFeatures (Ф1c/Ф1j)
  return <AdultComposer {...props} />;
}
