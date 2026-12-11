import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Info, Pencil, Trash2, SignalHigh, SignalMedium, SignalLow, CornerDownRight } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import type { Persona, PersonaAccess, PersonaContract, PersonaGender, PersonaMemoryEntry, PersonaMemoryType, PersonaScope, PersonaSpecialty, PersonaWorkingFocus, Project, UpdatePersonaDto } from '../../types';
import { api } from '../../lib/api';
import { specialtyLabel, specialtyOf, useSpecialtyCatalog } from '../../lib/specialties';
import { PersonaVoicePicker } from './PersonaVoicePicker';
import { ReturnInheritDialog, SwitchSpecialtyInheritDialog, SwitchSpecialtyOwnDialog } from './PersonaInheritDialogs';
import { PersonaAccessGroup } from './PersonaAccessGroup';
import { PersonaModelsGroup } from './PersonaModelsGroup';
import { accessDiff, accessMode as readAccessMode, describeAccessDiff, describeAccessGroup, claimTierReset, clearedTiers, effortCellView, ownTierCount, settleTierReset, takeReturn, tiersModeAction, tierCellView, toInherited, toOwn, type AccessGroup, type TierKey, type TierResetOutcome } from './personaInheritModel';
import { createVoicePayload } from './voicePayload';
import { PersonaPromptTab, SECTIONS_RESET_TEXT, SECTIONS_RESET_TITLE, sectionsResetNeedsConfirm } from './PersonaPromptTab';
import { applySections, emptyState, hasOverLimit, toOverrides, type PromptSectionsState } from './promptSectionsModel';
 import { Field, FieldLabel, TextField, TextArea, Toggle, Button, SegmentedControl, Select, Menu, MenuItem, Notice, WaitingIndicator, ConfirmDialog, EffortPicker } from '../../components/ui';
import { useAiJob, runAiJob, resetAiJob } from '../../lib/aiJobStore';
import { ImageGenNote, isImageGenQueued } from '../../components/ImageGenNote';
import { PillSwitch } from '../../components/Toolbar';
import { RoutePicker } from '../../components/RoutePicker';
import { useModels, useModelCaps, modelProvider, modelLabel, USAGE } from '../../lib/models';
import { parseTier, useTierModels, TIER_TITLE, type ModelTierKey } from '../../lib/modelTiers';
import {
  formatEffectiveLine, invalidateEffectiveLines, routeDisplayLabel,
  usePresets, usePreview, useSpecialtySettings, type EffectiveLineContext,
} from '../../lib/presets';
import { useTaskPreview } from '../tasks/useTaskPreview';
import { effectiveSpecialtyRecord } from '../../lib/specialties';
import { effortLabel, effortsForProvider } from '../../lib/effort';
import { AGENT_COLORS, agentDotColor } from '../../components/AgentSelector';
import { bumpPersonas } from '../../lib/personas';
import { C, FONT, FS, R, SHADOW, SP } from '../../lib/design';
import { useIsMobile } from '../../lib/breakpoints';
import { SectionLabel } from '../tasks/bits';
import { PersonaAvatar } from './PersonaAvatar';
import { AvatarCropDialog, type AvatarCropResult } from './AvatarCropDialog';

// Slug для @handle — общий хелпер, зеркалящий backend Slugify (см. lib/slug)
import { slugify as slugifyHandle } from '../../lib/slug';
import { NO_AUTOFILL } from '../../lib/noAutofill';
import { PersonaZoneSelect } from './PersonaZoneSelect';
import { isProjectPersona, isSpherePersona } from '../../lib/personaZone';
import { canPersona, personaProject, personaRole, type PersonaAction } from './personaRights';
import { useSpheres } from '../../lib/useSpheres';
import { useFeature, FLAGS } from '../../lib/featureFlags';

// Плейсхолдер пустого слота контракта, когда его значение приходит от специальности
// (запись реестра задаёт слот — персона наследует его в промпте).
const INHERITED_HINT = 'Наследуется от специальности';

// Императивный API формы для тулбара-родителя: сохранить / удалить.
export interface PersonaFormHandle {
  save: () => Promise<void>;
  remove: () => void;
}

// Состояние формы, которое родитель отражает в кнопках тулбара
export interface PersonaFormStatus {
  canSave: boolean;
  saving: boolean;
  dirty: boolean;
}

// Предзаполнение формы создания из шаблона персоны (см. personaTemplates.ts)
export interface PersonaFormInitial {
  name?: string;
  role?: string;
  description?: string;
  contract?: PersonaContract;
  greeting?: string;
  color?: string;
  tools?: string[];
  // Профиль доступа из шаблона (напр. Ревьюер — только чтение)
  access?: PersonaAccess;
  // Дефолтная модель/усилие из шаблона (алиасы 'opus'|'sonnet'|'haiku'; effort 'high')
  model?: string;
  effort?: string;
  // Специальность (функциональная роль) из шаблона — предзаполняет селектор
  specialty?: PersonaSpecialty;
}

interface PersonaFormProps {
  persona?: Persona | null;
  projects: Project[];
  onSaved: (p: Persona) => void;
  onDelete?: (p: Persona) => void;
  // Предзаполнение при создании (выбор шаблона); для существующей персоны игнорируется
  initial?: PersonaFormInitial;
  // Родитель подписывается на состояние формы, чтобы включать/выключать кнопки тулбара
  onStatus?: (s: PersonaFormStatus) => void;
  // Живой цвет персоны — чтобы тулбар/полоса перекрашивались мгновенно при выборе цвета
  onColorChange?: (color: string) => void;
  // Клик по «Открыть память →» в summary-карточке памяти — родитель переключит вид на «Память»
  onOpenMemory?: () => void;
  // Переход во вкладку «Знания» из плашки-переадресации (фича persona-bindings)
  onOpenKnowledge?: () => void;
  // «Отменить» футера формы — тот же выход из правки, что кнопка тулбара-родителя:
  // родитель передаёт один и тот же обработчик и в тулбар, и в форму
  onCancelEdit?: () => void;
  // Дефолты зоны при создании (persona=null): для проектной панели персон —
  // сразу «Проект» + id текущего проекта, чтобы персона создавалась проектной.
  defaultScope?: PersonaScope;
  defaultProjectId?: string;
  defaultSphereId?: string;
}

// Подсказка выключенных полей зоны и денег (W3-F1e) — с F29 (макет P3) не повторяется
// у каждого поля: для участника в начале секции «Поведение и контекст» одна плашка Notice

// ── Сброс уровней персоны: отправка и решение по исходу (F28) ─────────────────────────
// Вынесено из тела формы отдельными функциями, чтобы путь сброса был проверяем тестом:
// форма перемонтируется родителем по смене персоны, и «ответ мой» определяется живостью
// экземпляра, а не сравнением id.

// Живость экземпляра формы: после размонтирования (родитель сменил персону) — false.
export function useMountedRef(): { current: boolean } {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => { ref.current = false; };
  }, []);
  return ref;
}

// Отправка сброса уровней: захват права на отправку (пока идёт первая, вторая не уходит)
// и сам PUT. null — не отправляли, право занято. Отказ не бросается наружу, а становится
// исходом: текст ошибки должен дойти до формы целиком.
export async function runTierReset(
  flag: { current: boolean },
  put: () => Promise<unknown>,
  onSend?: () => void,
): Promise<TierResetOutcome | null> {
  if (!claimTierReset(flag)) return null;
  onSend?.();
  try {
    const saved = await put();
    return { ok: true, saved };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Не удалось сбросить уровни' };
  }
}

// Полный путь сброса: отправка → решение по исходу (успех / отказ / умерший экземпляр) →
// показ ошибки или применение ответа. apply=false у умершего экземпляра: ответ чужой
// персоны не трогает ни форму, ни родителя.
export async function performTierReset(deps: {
  flag: { current: boolean };
  put: () => Promise<unknown>;
  isAlive: () => boolean;
  setError: (message: string | null) => void;
  onApplied: (saved: unknown) => void;
}): Promise<boolean> {
  try {
    const outcome = await runTierReset(deps.flag, deps.put, () => deps.setError(null));
    if (!outcome) return false;
    const settled = settleTierReset(outcome, deps.isAlive());
    if (settled.error) deps.setError(settled.error);
    if (!settled.apply) return true;
    deps.onApplied(settled.saved);
    return true;
  } finally {
    deps.flag.current = false;
  }
}

// Инлайн-форма создания/редактирования персоны (без Modal-обёртки).
// Редизайн «Студия-профиль»: ОДНА центрированная колонка с плоскими секциями,
// разделёнными тонкой линией (паттерн TaskEditForm/FeatureFlagsModal),
// character-first (идентичность → характер → поведение → память). Кнопки действий
// (сохранить/удалить) живут в тулбаре РОДИТЕЛЯ: форма экспонирует save()/remove() через
// ref и сообщает своё состояние через onStatus. С F29 (макет P24) в конце формы — ещё и
// свой футер «Отменить / Сохранить»: save() та же, что у тулбара, «Отменить» — тот же
// обработчик, что кнопка тулбара (parent передаёт его и туда, и сюда через onCancelEdit).
export const PersonaForm = forwardRef<PersonaFormHandle, PersonaFormProps>(function PersonaForm(
  { persona, projects, onSaved, onDelete, initial, onStatus, onColorChange, onOpenMemory, onCancelEdit, defaultScope, defaultProjectId, defaultSphereId }, ref,
) {
  const isEdit = !!persona;
  // Гейт по роли (W3-F1e, разрез §2/§3.4): роль читается только через personaRights — по
  // persona.projectId. Нет роли (обычный проект / старый бэк) = owner: старый бэк разрешал
  // вызывающему всё. Создание (persona=null) не гейтится: зона выбирается при создании,
  // бэк держит правило W3-B3a.
  const projectRole = persona ? personaRole(persona, projects) : null;
  // Проект персоны — контекст матрицы: в проекте-предмете роль «editor» получает
  // надбавку куратора (ADR-041 ред. 7, решение 72); обычный проект — null-контекст.
  const subjectProject = persona ? personaProject(persona, projects) : null;
  const can = (a: PersonaAction) => canPersona(projectRole, a, subjectProject);
  // Читатель: форма только для чтения — editCard ему закрыт, и больше в форме писать нечего
  const readOnlyForm = !can('editCard');
  // Модель и уровни (model/modelTier/tierStrong|Medium|Weak/усилие) — с КП-Б1 право
  // куратора проекта-предмета (ADR-041 ред. 72); в обычном проекте закрыты обоим
  // участникам — как 403 owner_settings на PUT этих полей на бэке
  const modelFieldsLocked = !can('editModelTier');
  // Зона и права (Scope/ProjectId/SphereId, профиль доступа, специальность, инструменты) —
  // только владелец, и в обычном проекте, и в проекте-предмете
  const zoneFieldsLocked = !can('editZoneAccess');
  // Удаление — Configure: ни редактору, ни читателю «Удалить» не рисуется (и в мобильной
  // «Опасной зоне», и в императивном remove для тулбара-родителя)
  const canDelete = can('delete');
  const isMobile = useIsMobile();
  const models = useModels();

  const [name, setName] = useState(persona?.name ?? initial?.name ?? '');
  // Ручной @handle. При создании авто-подставляется из имени, пока пользователь не тронул поле.
  const [handle, setHandle] = useState(persona?.handle ?? '');
  const [handleEdited, setHandleEdited] = useState(false);
  const [role, setRole] = useState(persona?.role ?? initial?.role ?? '');
  const [description, setDescription] = useState(persona?.description ?? initial?.description ?? '');
  // Контракт характера (P1) по слотам. Legacy-персона (без contract) — её systemPrompt
  // предзаполняет слот «Характер» и при сохранении переезжает в контракт.
  const legacyMigrated = !!persona && !persona.contract && !!(persona.systemPrompt ?? '').trim();
  const [character, setCharacter] = useState(
    persona ? (persona.contract?.character ?? persona.systemPrompt ?? '') : (initial?.contract?.character ?? ''));
  const [tone, setTone] = useState(persona ? (persona.contract?.tone ?? '') : (initial?.contract?.tone ?? ''));
  // «Всегда»/«Никогда» — textarea «строка = пункт»
  const [mustDo, setMustDo] = useState(
    ((persona ? persona.contract?.mustDo : initial?.contract?.mustDo) ?? []).join('\n'));
  const [mustNot, setMustNot] = useState(
    ((persona ? persona.contract?.mustNot : initial?.contract?.mustNot) ?? []).join('\n'));
  const [outputFormat, setOutputFormat] = useState(
    persona ? (persona.contract?.outputFormat ?? '') : (initial?.contract?.outputFormat ?? ''));
  const [speechExamples, setSpeechExamples] = useState<string[]>(
    (persona ? persona.contract?.speechExamples : initial?.contract?.speechExamples) ?? []);
  // Полный регламент роли (длинный markdown) — для «тяжёлых» ролей вроде пантеона OmO
  const [instructions, setInstructions] = useState(
    persona ? (persona.contract?.instructions ?? '') : (initial?.contract?.instructions ?? ''));
  // Пустая инструкция свёрнута в кнопку «+ инструкция» — раскрытие по клику
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  // Явная модель персоны: поля в форме больше нет (модель задаётся ячейками уровней),
  // но значение по-прежнему возит форма — сохраняется как есть, а старые значения
  // переносит в ячейки уровней миграция стора персон
  const [model] = useState(persona?.model ?? initial?.model ?? '');
  // Уровень модели ('' — не задан): слот, которым персона работает, когда явной модели нет.
  // Пустое значение — унаследованный уровень: специальность → место. Выбор живёт в строке
  // «Уровень по умолчанию» секции «Модели» (Ф1); ячейки tierStrong/Medium/Weak — свои
  // модели персоны по уровням, это отдельная настройка
  const [modelTier, setModelTier] = useState<ModelTierKey | ''>(parseTier(persona?.modelTier));
  // Свои модели по уровням (ADR-007 §2): модель или пресет в ячейке; пусто — наследуется
  // (специальность → «Модели по умолчанию»). Блок свёрнут, пока ничего не задано
  const [tierStrong, setTierStrong] = useState(persona?.tierStrong ?? '');
  const [tierMedium, setTierMedium] = useState(persona?.tierMedium ?? '');
  const [tierWeak, setTierWeak] = useState(persona?.tierWeak ?? '');
  // Свои усилия по уровням (пара «модель + усилие» в ячейке тира); пусто —
  // наследуется: ячейка специальности → «Усилие по умолчанию» персоны → дефолт CLI
  const [effortStrong, setEffortStrong] = useState(persona?.effortStrong ?? '');
  const [effortMedium, setEffortMedium] = useState(persona?.effortMedium ?? '');
  const [effortWeak, setEffortWeak] = useState(persona?.effortWeak ?? '');
  // Точечный сброс уровней персоны (план model-settings-reset.md, шаг 3) — отдельный
  // busy от общего сохранения формы, бьёт сразу PUT'ом, не дожидаясь кнопки «Сохранить»
  const [tiersResetBusy, setTiersResetBusy] = useState(false);
  // Группа «Модели»: «Своё» (true) или «Как у специальности». Пока задана хоть одна ячейка —
  // «Своё»; пустые ячейки при выбранном «Своём» — тоже допустимое состояние (ещё не заполнили).
  // Ячейка своя, если задана модель ИЛИ усилие — то же правило, что у ownTierCount
  // (QA qa-1: персона с одним усилием без моделей открывалась в «Как у специальности»)
  const [tiersOwn, setTiersOwn] = useState(ownTierCount({
    tierStrong: persona?.tierStrong, tierMedium: persona?.tierMedium, tierWeak: persona?.tierWeak,
    effortStrong: persona?.effortStrong, effortMedium: persona?.effortMedium, effortWeak: persona?.effortWeak,
  }) > 0);
  const [pendingTiersInherit, setPendingTiersInherit] = useState(false);
  const [effort, setEffort] = useState(persona?.effort ?? initial?.effort ?? '');
  // Специальность (функциональная роль) для оркестрации — конвейер/брифинг/статус/память.
  // Ключ строкой: встроенный из каталога или запись реестра (specialtyKey сильнее).
  const [specialty, setSpecialty] = useState<string>(
    persona ? specialtyOf(persona) : (initial?.specialty ?? 'none'));
  // Каталог специальностей: null — ещё грузится или сервер недоступен
  const specialtyCatalog = useSpecialtyCatalog();
  // Отложенная смена специальности: ждёт подтверждения перезаписи прав шаблоном
  const [pendingSpecialty, setPendingSpecialty] = useState<string | null>(null);
  const [pendingSpecialtyInherit, setPendingSpecialtyInherit] = useState<string | null>(null);
  // Вкладки формы: «Основное» / «Промпт» (P2b)
  const [tab, setTab] = useState<'main' | 'prompt'>('main');
  // Секции промпта «от специальности»: состояние привязано к personaId (смена персоны сбрасывает
  // черновики), ответ GET prompt-sections принимает только applySections
  const [sectionsState, setSectionsState] = useState<PromptSectionsState>(() => emptyState(persona?.id ?? ''));
  const [sectionsError, setSectionsError] = useState<string | null>(null);
  // Счётчик перечитывания: растёт после успешного сохранения
  const [sectionsReload, setSectionsReload] = useState(0);
  // Смена специальности со своими секциями ждёт подтверждения
  const [pendingSectionsReset, setPendingSectionsReset] = useState<string | null>(null);
  // Плашка «права подставлены из шаблона» после подстановки
  const [templateNote, setTemplateNote] = useState<string | null>(null);
  const [scope, setScope] = useState<PersonaScope>(persona?.scope ?? defaultScope ?? 'global');
  const [projectId, setProjectId] = useState(persona?.projectId ?? defaultProjectId ?? '');
  const [sphereId, setSphereId] = useState(persona?.sphereId ?? defaultSphereId ?? '');
  const spheresOn = useFeature(FLAGS.spheres);
  const spheres = useSpheres(spheresOn);
  const isProjectZone = isProjectPersona({ scope });
  const isSphereZone = isSpherePersona({ scope });
  const [greeting, setGreeting] = useState(persona?.greeting ?? initial?.greeting ?? '');
  const [color, setColor] = useState(persona?.avatar?.color ?? initial?.color ?? 'orange');
  // Возможности персоны: массив включённых ключей. null у персоны = все включены.
  const [tools, setTools] = useState<string[]>(
    persona ? (persona.tools ?? ALL_TOOL_KEYS) : (initial?.tools ?? ALL_TOOL_KEYS));
  // Профиль доступа (P6) + свой список запретов (для custom, через запятую)
  const [access, setAccess] = useState<PersonaAccess>(
    persona ? (persona.access ?? 'full') : (initial?.access ?? 'full'));
  const [disallowedText, setDisallowedText] = useState(
    (persona?.disallowedTools ?? []).join(', '));
  // Группа прав «как у специальности» (true) или «своё» (false). Источник — persona.inheritsAccess
  // с сервера; новая персона наследует, пока человек не выбрал «Своё»
  const [inheritsAccess, setInheritsAccess] = useState<boolean>(
    persona ? readAccessMode(persona) === 'inherited' : true);
  const [memoryEnabled, setMemoryEnabled] = useState(persona?.memoryEnabled ?? false);
  // Облегчённый контекст: переключатель Вкл/Выкл без «Авто» (решение владельца)
  const [lightContext, setLightContext] = useState(persona?.lightContext ?? false);
  // Пол персоны: селект всегда имеет значение; unspecified — дефолт «авто по имени»
  const [gender, setGender] = useState<PersonaGender>(persona?.gender ?? 'unspecified');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Локальный провайдер среди явно заданных моделей персоны (ключ провайдера local-*): там
  // облегчённый контекст включается ВСЕГДА, переключатель не действует (ADR-042), и подпись
  // об этом говорит прямо. Модель чата и слот владельца здесь не видны — для них то же
  // предупреждение звучит условно.
  const usesLocalModel = [model, tierStrong, tierMedium, tierWeak]
    .some(m => !!m && modelProvider(m).startsWith('local'));

  // Смена специальности: подставляет права и инструменты из эффективного шаблона,
  // дальше они правятся вручную. Если текущие поля уже отличаются от нового шаблона —
  // спрашивает подтверждение (защита ручных правок). Без каталога (ещё не загружен) —
  // обычный setSpecialty.
  // Эффективная группа прав для показа в режиме «как у специальности»: шаблон выбранной сейчас
  // специальности; без каталога/шаблона — поля персоны (сервер подставил их при выдаче)
  const specialtyTemplate = specialtyCatalog?.find(e => e.key === specialty)?.template ?? null;
  // Контракт выбранной специальности (только у записей реестра): пустой слот контракта
  // персоны наследуется от него (PersonaContractInheritance на бэке) — форма показывает
  // это плейсхолдером, а не навязывает значение в поля.
  const specialtyContract = specialtyCatalog?.find(e => e.key === specialty)?.contract ?? null;
  const contractSlotInherited = (slot: keyof PersonaContract): boolean => {
    const v = specialtyContract?.[slot];
    return Array.isArray(v) ? v.length > 0 : !!(v ?? '').trim();
  };
  const effectiveGroup: AccessGroup = specialtyTemplate
    ? { access: specialtyTemplate.access, tools: specialtyTemplate.tools, disallowedTools: specialtyTemplate.disallowedTools }
    : { access, tools, disallowedTools: parseDisallowed(disallowedText) };

  // Переключатель группы прав. «Своё» забирает текущие эффективные значения как override
  // (toOwn), «Как у специальности» шлёт только флаг (toInherited) — значения не копируются
  // Отличия своих прав от шаблона выбранной специальности — текст диалога возврата
  const currentGroup: AccessGroup = { access, tools, disallowedTools: parseDisallowed(disallowedText) };
  const currentDiffs = !inheritsAccess && specialtyTemplate
    ? describeAccessDiff(accessDiff(currentGroup, specialtyTemplate), currentGroup)
    : [];
  const [pendingReturn, setPendingReturn] = useState(false);
  // Ref, а не state: два клика подряд до перерисовки видят одно и то же замкнутое состояние
  const pendingReturnRef = useRef(false);
  const confirmReturn = () => {
    // Повторный клик «Вернуть» (диалог ещё не размонтирован) ничего не делает
    const t = takeReturn(pendingReturnRef.current);
    pendingReturnRef.current = t.pending;
    if (!t.apply) return;
    setPendingReturn(false);
    setInheritsAccess(toInherited().inheritsAccess);
  };

  const switchAccessMode = (own: boolean) => {
    if (own === !inheritsAccess) return;
    // Возврат к наследованию теряет свои значения — спрашиваем, если они отличаются
    if (!own && currentDiffs.length > 0) {
      pendingReturnRef.current = true;
      setPendingReturn(true);
      return;
    }
    if (own) {
      const o = toOwn({ access, tools, disallowedTools: parseDisallowed(disallowedText) }, effectiveGroup);
      setAccess(o.access);
      setTools(o.tools ?? ALL_TOOL_KEYS);
      setDisallowedText((o.disallowedTools ?? []).join(', '));
      setInheritsAccess(o.inheritsAccess);
      setTemplateNote(null);
    } else {
      setInheritsAccess(toInherited().inheritsAccess);
    }
  };

  const applySpecialtyTemplate = (next: string) => {
    const template = specialtyCatalog?.find(e => e.key === next)?.template ?? null;
    if (template) {
      setAccess(template.access);
      setTools(template.tools ?? ALL_TOOL_KEYS);
      setDisallowedText((template.disallowedTools ?? []).join(', '));
      setTemplateNote('Права и инструменты подставлены из шаблона специальности — можно поправить');
    } else {
      setTemplateNote(null);
    }
    setSpecialty(next);
  };

  // Специальность в форме уже отличается от сохранённой: свои секции сервер сбросит при сохранении
  const specialtyChanged = !!persona && specialty !== specialtyOf(persona);

  const changeSpecialty = (next: string) => {
    if (next === specialty) return;
    // Свои секции промпта пропадут при смене роли — сначала подтверждение (временное решение
    // разреза: слой сбрасывается целиком)
    if (sectionsResetNeedsConfirm(sectionsState, specialtyChanged)) {
      setPendingSectionsReset(next);
      return;
    }
    proceedSpecialtyChange(next);
  };

  const proceedSpecialtyChange = (next: string) => {
    // Права «как у специальности» не копируются: смена роли меняет только саму роль
    if (inheritsAccess) {
      // Права и модели наследуются — человеку показываем, какими они станут
      setPendingSpecialtyInherit(next);
      return;
    }
    const template = specialtyCatalog?.find(e => e.key === next)?.template ?? null;
    if (!template) {
      setSpecialty(next);
      setTemplateNote(null);
      return;
    }
    const templateTools = [...(template.tools ?? ALL_TOOL_KEYS)].sort().join(',');
    const templateDis = template.access === 'custom' ? [...(template.disallowedTools ?? [])].sort() : [];
    const currentDis = access === 'custom' ? [...parseDisallowed(disallowedText)].sort() : [];
    const differs = access !== template.access
      || [...tools].sort().join(',') !== templateTools
      || JSON.stringify(currentDis) !== JSON.stringify(templateDis);
    if (differs) {
      setPendingSpecialty(next);
      return;
    }
    applySpecialtyTemplate(next);
  };

  // Аватар: текущее состояние (обновляется после выбора кандидата), возможность
  // генерации (настроен ли fal), поле промпта. Статус/результат генерации — в
  // aiJobStore (переживает уход со страницы во время ожидания fal.ai).
  // Голос персоны сохраняется отдельным эндпоинтом (PUT {id}/voice), поэтому в форме
  // он живёт своим состоянием и уходит после создания/обновления персоны
  const [voice, setVoice] = useState<Persona['voice']>(persona?.voice ?? null);
  // Трогал ли человек пикер: при создании «не выбран» (сервер подберёт голос) и явный
  // «голос по умолчанию» (не подбирать) — разные решения
  const [voiceTouched, setVoiceTouched] = useState(false);
  // Панель подбора голоса открыта — подсказка поля прячется, иначе она уезжает под панель
  const [voicePickOpen, setVoicePickOpen] = useState(false);
  const [avatar, setAvatar] = useState<Persona['avatar']>(persona?.avatar ?? { kind: 'initials', color: initial?.color ?? 'orange' });
  const [canGenerate, setCanGenerate] = useState(false);
  const [avatarPrompt, setAvatarPrompt] = useState('');
  const avatarKey = `personas:${persona?.id ?? '_new'}:avatar-generate`;
  const avatarJob = useAiJob<string[]>(avatarKey);
  const generating = avatarJob.status === 'running';
  const candidates = avatarJob.status === 'done' ? (avatarJob.result ?? []) : [];
  const avatarGenError = avatarJob.status === 'error' ? avatarJob.error ?? null : null;
  // Заявку в очередь догоняющей генерации бэкенд подтверждает полем queued в теле ошибки;
  // aiJobStore хранит только текст, поэтому признак держим рядом (живёт до ухода со страницы)
  const [avatarGenQueued, setAvatarGenQueued] = useState(false);
  const [selectError, setSelectError] = useState<string | null>(null);
  const [selecting, setSelecting] = useState<string | null>(null);
  // Инлайн-панель «Внешность» под hero (открывается из мини-меню ✎)
  const [showAppearance, setShowAppearance] = useState(false);
  const [avatarHover, setAvatarHover] = useState(false);
  // Мини-меню ✎: сгенерировать / загрузить файл / перекроить / цвет и инициалы
  const [avatarMenu, setAvatarMenu] = useState(false);
  // Кроп: источник картинки (objectURL выбранного файла или URL оригинала) + режим
  const [cropState, setCropState] = useState<null | { src: string; mode: 'upload' | 'recrop'; file?: File }>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // AI-редактирование характера: статус/результат в aiJobStore (переживает уход со
  // страницы), общий поповер с необязательным уточняющим промптом для обоих режимов.
  const characterKey = `personas:${persona?.id ?? '_new'}:character-generate`;
  const characterJob = useAiJob<{ mode: 'generate' | 'improve'; contract: PersonaContract }>(characterKey);
  const characterBusy = characterJob.status === 'running';
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiInstruction, setAiInstruction] = useState('');
  const [aiPopover, setAiPopover] = useState<null | 'generate' | 'improve'>(null);

  // Сводка долгой памяти (для summary-карточки) — считаем из записей по типу
  const [memoryEntries, setMemoryEntries] = useState<PersonaMemoryEntry[] | null>(null);
  // Рабочий фокус («что я сейчас делаю») — карточка в секции памяти
  const [focus, setFocus] = useState<PersonaWorkingFocus | null>(null);

  // Возможности провайдера выбранной модели — показываем «Усилие рассуждения» только если поддерживается
  const caps = useModelCaps(model);

  // Пресеты и модели слотов — для подписей ячеек уровней
  const presets = usePresets();
  const tierModels = useTierModels();
  const specSettings = useSpecialtySettings();
  const chainCtx = { tierModels, ollamaModel: undefined };

  // Ячейка уровня персоны: значение и установщик по ключу уровня
  const tierCell = (t: ModelTierKey): string =>
    t === 'strong' ? tierStrong : t === 'medium' ? tierMedium : tierWeak;
  const setTierCell = (t: ModelTierKey, v: string) => {
    if (t === 'strong') setTierStrong(v);
    else if (t === 'medium') setTierMedium(v);
    else setTierWeak(v);
  };
  // Ячейка усилия того же уровня: значение и установщик по ключу уровня
  const effortCell = (t: ModelTierKey): string =>
    t === 'strong' ? effortStrong : t === 'medium' ? effortMedium : effortWeak;
  const setEffortCell = (t: ModelTierKey, v: string) => {
    if (t === 'strong') setEffortStrong(v);
    else if (t === 'medium') setEffortMedium(v);
    else setEffortWeak(v);
  };

  // Действующая запись специальности формы — источник наследования effort-ячеек.
  // Волна 4 убрала owner/user-слои — действующая запись живёт в одном global-слое;
  // defaultSpecialty — на нём же. effectiveSpecialtyRecord оставлен ради совместимости
  // сигнатуры в lib/specialties.ts, второй аргумент передаём тем же слоем.
  const specRec = specialty !== 'none' && specSettings
    ? effectiveSpecialtyRecord(specSettings.global, specSettings.global, specialty) : null;

  // View усилия ячейки тира: своё / от специальности / пусто — независимо от модели
  const effortView = (t: ModelTierKey) =>
    effortCellView(
      { tierStrong, tierMedium, tierWeak, effortStrong, effortMedium, effortWeak },
      specRec, TIER_KEY[t],
    );
  // Подпись пустого состояния триггера усилия: унаследовано от специальности —
  // «Средний · спец.», иначе «По умолчанию»
  const effortInheritedLabel = (t: ModelTierKey): string => {
    const v = effortView(t);
    return v.value && v.inherited ? `${effortLabel(v.value)} · спец.` : 'По умолчанию';
  };
  // Пояснение стартовой опции меню («Как у специальности»): откуда возьмётся усилие
  const effortInheritHint = (t: ModelTierKey): string | undefined => {
    if (specialty === 'none') return 'Как решит персона или сам CLI';
    const specEffort = t === 'strong' ? specRec?.effortStrong
      : t === 'medium' ? specRec?.effortMedium : specRec?.effortWeak;
    return specEffort
      ? `Возьмётся из ячейки «${specialtyLabel(specialtyCatalog, specialty)}»`
      : 'У роли усилие не задано — сработает «Усилие по умолчанию»';
  };

  // Подсказки пустых ячеек уровней — из preview-резолва по специальности, выбранной
  // в форме сейчас (не по сохранённой персоне). Без специальности превью не зовём:
  // place-резолв бэкенда уровень из query не применяет и вернул бы модель дефолтного
  // уровня места для всех трёх ячеек — локальная оценка из слоёв точнее (слот уровня).
  // Три статических вызова хука (TIER_ORDER фиксирован)
  const cellHintCtx = (t: ModelTierKey): EffectiveLineContext =>
    ({ kind: 'specialty', specialtyKey: specialty !== 'none' ? specialty : undefined, tier: t });
  const cellHint: Record<ModelTierKey, ReturnType<typeof usePreview>> = {
    strong: usePreview(cellHintCtx('strong')),
    medium: usePreview(cellHintCtx('medium')),
    weak: usePreview(cellHintCtx('weak')),
  };

  // Подпись пустой ячейки персоны: фактическое значение из резолва — «Как у
  // специальности · …», если ответ дала ячейка специальности, иначе «Как у всех · …».
  // До ответа превью (или при его сбое) — локальная оценка из слоёв настроек
  const personaCellPlaceholder = (t: ModelTierKey): string => {
    const d = cellHint[t];
    if (d?.model) {
      return d.source === 'specialty-cell'
        ? `Как у специальности · ${modelLabel(d.model)}`
        : `Как у всех · ${modelLabel(d.model)}`;
    }
    const cellOfRec = (r: { tierStrong?: string | null; tierMedium?: string | null; tierWeak?: string | null } | null | undefined) =>
      (t === 'strong' ? r?.tierStrong : t === 'medium' ? r?.tierMedium : r?.tierWeak) || '';
    const defRec = specSettings?.global.defaultSpecialty ?? null;
    const fromSpec = tierCellView({}, specRec, TIER_KEY[t]).value || cellOfRec(defRec);
    if (fromSpec) return `Как у специальности · ${routeDisplayLabel(fromSpec, presets, chainCtx)}`;
    return tierModels[t] ? `Как у всех · ${modelLabel(tierModels[t])}` : 'Как у всех';
  };

  // Акцент персоны из выбранного цвета — им красим роль в hero и (через onColorChange) тулбар
  const accentColor = AGENT_COLORS[color] ?? C.accent;

  // Один раз узнаём, доступна ли генерация аватара (fal настроен)
  useEffect(() => { api.personas.avatarCaps().then(c => setCanGenerate(c.generate)).catch(() => {}); }, []);

  // Сводка памяти + рабочий фокус: грузим при редактировании существующей персоны
  useEffect(() => {
    if (!persona) { setMemoryEntries(null); setFocus(null); return; }
    let alive = true;
    api.personas.memory(persona.id).then(list => { if (alive) setMemoryEntries(list); }).catch(() => { if (alive) setMemoryEntries([]); });
    api.personas.focus(persona.id).then(f => { if (alive) setFocus(f); }).catch(() => { if (alive) setFocus(null); });
    return () => { alive = false; };
  }, [persona]);

  // Живой цвет — в родителя (перекраска полосы/тулбара)
  useEffect(() => { onColorChange?.(color); }, [color, onColorChange]);

  // Секции промпта персоны: читаем при открытии и после сохранения; запрос отменяется при уходе,
  // запоздавший ответ прежней персоны отбрасывает applySections
  const personaId = persona?.id;
  useEffect(() => {
    if (!personaId) return;
    const ctrl = new AbortController();
    setSectionsState(prev => (prev.personaId === personaId ? prev : emptyState(personaId)));
    setSectionsError(null);
    api.personas.getPromptSections(personaId, ctrl.signal)
      .then(list => setSectionsState(prev => applySections(prev, personaId, list)))
      .catch(e => {
        if (ctrl.signal.aborted) return;
        setSectionsError(e instanceof Error ? e.message : 'Не удалось загрузить секции промпта');
      });
    return () => ctrl.abort();
  }, [personaId, sectionsReload]);

  // Персона для превью аватара: актуальные имя/аватар из формы. Цвет для инициалов
  // берём из выбранного color; при наличии картинки — kind='image' показывает её.
  const previewPersona: Persona = {
    ...(persona ?? ({
      id: '', ownerId: '', handle: '', scope, memoryEnabled,
      createdAt: '', updatedAt: '',
    } as Persona)),
    name: name.trim() || 'Персона',
    avatar: avatar.kind === 'image' ? { ...avatar, color } : { kind: 'initials', color },
  };

  // Генерация 4 вариантов аватара — показываем сеткой, аватар не меняем до выбора.
  // Статус/результат в aiJobStore — переживает уход со страницы во время ожидания fal.ai.
  const generateAvatar = () => {
    if (!persona || generating) return;
    setAvatarGenQueued(false);
    runAiJob<string[]>(avatarKey, () => api.personas
      .generateAvatar(persona.id, { prompt: avatarPrompt, count: 4 })
      .then(r => r.candidates)
      .catch((e: unknown) => { setAvatarGenQueued(isImageGenQueued(e)); throw e; }));
  };

  // Выбор кандидата из галереи → становится аватаром персоны
  const chooseCandidate = async (file: string) => {
    if (!persona || selecting) return;
    setSelecting(file);
    setSelectError(null);
    try {
      const updated = await api.personas.selectAvatar(persona.id, file);
      setAvatar(updated.avatar);
      bumpPersonas();
      resetAiJob(avatarKey);
      setAvatarPrompt('');
    } catch (e) {
      setSelectError(e instanceof Error ? e.message : 'Не удалось выбрать аватар');
    } finally {
      setSelecting(null);
    }
  };

  // Выбор файла для загрузки аватара → диалог кропа поверх objectURL
  const onAvatarFileChosen = (file: File | null) => {
    if (!file) return;
    setCropState({ src: URL.createObjectURL(file), mode: 'upload', file });
  };

  // Применение кропа: загрузка (оригинал + квадрат) или перекроп сохранённого оригинала
  const applyCrop = async (result: AvatarCropResult) => {
    if (!persona || !cropState) return;
    const updated = cropState.mode === 'upload' && cropState.file
      ? await api.personas.uploadAvatar(persona.id, cropState.file, result.blob, result.crop)
      : await api.personas.recropAvatar(persona.id, result.blob, result.crop);
    setAvatar(updated.avatar);
    bumpPersonas();
  };

  const closeCrop = () => {
    if (cropState?.mode === 'upload') URL.revokeObjectURL(cropState.src);
    setCropState(null);
  };

  // Разбор textarea «строка = пункт» в список правил
  const parseLines = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean);

  // Текущий контракт из стейтов формы — для сохранения и как current при AI-улучшении
  // Пустой слот уходит пустой строкой, а не undefined: сервер мержит контракт по слотам
  // (отсутствующий слот = «не менять»), и очистка поля в карточке иначе не сохранилась бы
  const buildContract = (): PersonaContract => ({
    character: character.trim(),
    tone: tone.trim(),
    mustDo: parseLines(mustDo),
    mustNot: parseLines(mustNot),
    outputFormat: outputFormat.trim(),
    speechExamples: speechExamples.map(s => s.trim()).filter(Boolean),
    instructions: instructions.trim(),
  });

  // Заполнен ли хоть один слот контракта — от этого зависит доступность «Улучшить»
  const contractFilled = !!(character.trim() || tone.trim() || mustDo.trim() || mustNot.trim()
    || outputFormat.trim() || speechExamples.some(s => s.trim()) || instructions.trim());

  // Ответ AI заполняет ВСЕ слоты контракта (перезаписывает текущие)
  const applyContract = (c: PersonaContract) => {
    setCharacter(c.character ?? '');
    setTone(c.tone ?? '');
    setMustDo((c.mustDo ?? []).join('\n'));
    setMustNot((c.mustNot ?? []).join('\n'));
    setOutputFormat(c.outputFormat ?? '');
    setSpeechExamples((c.speechExamples ?? []).slice(0, 3));
  };

  // AI-характер: генерация с нуля (по роли/имени/описанию) или улучшение текущего
  // контракта (уходит сериализованным JSON). Необязательный уточняющий промпт — в обоих режимах.
  // Статус/результат — в aiJobStore, применяются эффектом ниже (переживает уход со страницы).
  const runAiCharacter = (mode: 'generate' | 'improve') => {
    if (characterBusy) return;
    setAiError(null);
    runAiJob(characterKey, () => api.personas.aiCharacter({
      name: name.trim() || undefined,
      role: role.trim() || undefined,
      description: description.trim() || undefined,
      current: mode === 'improve' ? JSON.stringify(buildContract()) : undefined,
      instruction: aiInstruction.trim() || undefined,
    }).then(r => ({ mode, contract: r.contract })));
  };

  useEffect(() => {
    if (characterJob.status === 'done' && characterJob.result) {
      applyContract(characterJob.result.contract);
      setAiInstruction('');
      setAiPopover(null);
      resetAiJob(characterKey);
    } else if (characterJob.status === 'error') {
      setAiError(characterJob.error ?? 'Не удалось обновить характер');
      resetAiJob(characterKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characterJob.status]);

  // AI-хаб: контекстные действия из палитры делегируются сюда — над открытой персоной,
  // переиспользуя те же обработчики, что и ✨-кнопки формы.
  useEffect(() => {
    const onRun = (e: Event) => {
      const action = (e as CustomEvent<{ action?: string }>).detail?.action;
      if (!action) return;
      if (action === 'persona.character') {
        // Есть заполненный контракт — улучшаем, иначе генерируем с нуля (как кнопки тулбара)
        runAiCharacter(contractFilled ? 'improve' : 'generate');
      } else if (action === 'persona.avatar') {
        // Раскрываем панель «Внешность», чтобы кандидаты/сообщение были видны, и запускаем генерацию
        setShowAppearance(true);
        generateAvatar();
      }
    };
    window.addEventListener('cc-ai-run', onRun);
    return () => window.removeEventListener('cc-ai-run', onRun);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persona, contractFilled, characterBusy, generating]);

  // При выборе зоны «Проект» без выбранного проекта — подставим первый доступный
  useEffect(() => {
    if (isProjectZone && !projectId && projects.length > 0) setProjectId(projects[0].id);
  }, [isProjectZone, projectId, projects]);

  // Авто-подстановка handle из имени — только при создании и пока поле не трогали вручную
  useEffect(() => {
    if (!isEdit && !handleEdited) setHandle(slugifyHandle(name));
  }, [name, isEdit, handleEdited]);

  // Форма только для чтения не сохраняется: «Сохранить» родителя гасится этим сигналом
  // (в самой форме своей кнопки нет — она в тулбаре)
  const canSave = name.trim().length > 0 && !(isProjectZone && !projectId) && !(isSphereZone && !sphereId) && !readOnlyForm
    && !(isEdit && !specialtyChanged && hasOverLimit(sectionsState));

  // Снимок редактируемых полей — для вычисления «есть несохранённые правки» (dirty)
  const snapshot = JSON.stringify({
    name: name.trim(), handle: handle.trim(), role: role.trim(), description: description.trim(),
    contract: {
      character: character.trim(), tone: tone.trim(),
      mustDo: parseLines(mustDo), mustNot: parseLines(mustNot),
      outputFormat: outputFormat.trim(),
      speechExamples: speechExamples.map(s => s.trim()).filter(Boolean),
      instructions: instructions.trim(),
    },
    model, modelTier, effort, scope,
    tierStrong, tierMedium, tierWeak,
    effortStrong, effortMedium, effortWeak,
    projectId: isProjectZone ? projectId : '',
    sphereId: isSphereZone ? sphereId : '',
    color, greeting: greeting.trim(), memoryEnabled, lightContext, gender,
    tools: [...tools].sort(),
    inheritsAccess,
    // В режиме «как у специальности» поля прав не свои и не уходят — в снимок не входят
    access: inheritsAccess ? null : access,
    specialty,
    disallowed: !inheritsAccess && access === 'custom' ? parseDisallowed(disallowedText) : [],
  });
  // Исходный снимок считается от предзаполненного состояния: у legacy-персоны
  // слот «Характер» = systemPrompt, поэтому сама миграция не делает форму dirty.
  const initialSnapshot = useMemo(() => {
    const s = persona?.scope ?? defaultScope ?? 'global';
    return JSON.stringify({
      name: (persona?.name ?? '').trim(),
      handle: (persona?.handle ?? '').trim(),
      role: (persona?.role ?? '').trim(),
      description: (persona?.description ?? '').trim(),
      contract: {
        character: (persona?.contract?.character ?? persona?.systemPrompt ?? '').trim(),
        tone: (persona?.contract?.tone ?? '').trim(),
        mustDo: persona?.contract?.mustDo ?? [],
        mustNot: persona?.contract?.mustNot ?? [],
        outputFormat: (persona?.contract?.outputFormat ?? '').trim(),
        speechExamples: (persona?.contract?.speechExamples ?? []).map(x => x.trim()).filter(Boolean),
        instructions: (persona?.contract?.instructions ?? '').trim(),
      },
      model: persona?.model ?? '',
      modelTier: parseTier(persona?.modelTier),
      tierStrong: persona?.tierStrong ?? '',
      tierMedium: persona?.tierMedium ?? '',
      tierWeak: persona?.tierWeak ?? '',
      effortStrong: persona?.effortStrong ?? '',
      effortMedium: persona?.effortMedium ?? '',
      effortWeak: persona?.effortWeak ?? '',
      effort: persona?.effort ?? '',
      scope: s,
      projectId: s === 'project' ? (persona?.projectId ?? defaultProjectId ?? '') : '',
      color: persona?.avatar?.color ?? 'orange',
      greeting: (persona?.greeting ?? '').trim(),
      memoryEnabled: persona?.memoryEnabled ?? false,
      lightContext: persona?.lightContext ?? false,
      gender: persona?.gender ?? 'unspecified',
      tools: [...(persona ? (persona.tools ?? ALL_TOOL_KEYS) : ALL_TOOL_KEYS)].sort(),
      inheritsAccess: persona ? readAccessMode(persona) === 'inherited' : true,
      access: persona && readAccessMode(persona) === 'inherited' ? null
        : persona ? (persona.access ?? 'full') : (initial?.access ?? 'full'),
      specialty: persona ? specialtyOf(persona) : (initial?.specialty ?? 'none'),
      disallowed: persona && readAccessMode(persona) !== 'inherited' && (persona.access ?? 'full') === 'custom'
        ? (persona.disallowedTools ?? []) : [],
    });
  }, [persona, defaultScope, defaultProjectId, initial?.access, initial?.specialty]);
  // Секции промпта в dirty — по тому, что реально уйдёт в запись (явное «как у специальности»
  // у унаследованной секции правкой не считается)
  const promptKey = JSON.stringify(toOverrides(sectionsState));
  const promptBaseKey = JSON.stringify(toOverrides({ ...sectionsState, overrides: {} }));
  const dirty = snapshot !== initialSnapshot || promptKey !== promptBaseKey;

  // Сравнение «менялся ли голос»: поля простые, порядок фиксирован — JSON достаточно
  const voiceKey = (v: Persona['voice']) =>
    v ? `${v.voice ?? ''}|${v.role ?? ''}|${v.speed ?? ''}` : '';

  // Отдельный PUT голоса. Сбой не роняет сохранение персоны: остальные поля уже записаны,
  // и откатывать их из-за голоса неправильно — сообщаем и оставляем как есть
  const syncVoice = async (saved: Persona): Promise<Persona> => {
    if (voiceKey(voice) === voiceKey(persona?.voice ?? null)) return saved;
    try {
      return await api.personas.setVoice(saved.id, voice ?? null);
    } catch (e) {
      setError(e instanceof Error ? `Персона сохранена, но голос не удалось записать: ${e.message}`
        : 'Персона сохранена, но голос не удалось записать');
      return saved;
    }
  };

  const save = async () => {
    if (!canSave || busy) return;
    setBusy(true);
    setError(null);
    const dto = {
      name: name.trim(),
      // Создание: пусто → авто из имени. Правка: шлём только при изменении ("" = сброс к авто)
      handle: isEdit
        ? (handle.trim() !== (persona?.handle ?? '') ? handle.trim() : undefined)
        : (handle.trim() || undefined),
      role: role.trim() || undefined,
      description: description.trim() || undefined,
      // Характер — только контрактом; legacy-поле systemPrompt чистим при каждом сохранении
      contract: buildContract(),
      // Создание: выбранный голос едет сразу; явный «по умолчанию» — пустым объектом;
      // пикер не трогали — сервер подберёт по характеру
      voice: isEdit ? undefined : createVoicePayload(voice ?? null, voiceTouched),
      systemPrompt: '',
      // Правка: шлём значение как есть — "" сбрасывает модель/усилие к дефолту (бэкенд: ""→null).
      // Создание: пусто → не пишем (иначе сохранилась бы пустая строка вместо null).
      // Участник (W3-F1e): поля, закрытые ролью, не отправляются вовсе — контракт
      // partial-update: отсутствие = не менять. Бэк ответил бы 403 owner_settings на
      // изменённые, а фронт не обещает того, что будет отказано. Модель и уровни
      // гейтятся своим правом (куратору проекта-предмета открыты, КП-Б1), зона и права —
      // своим (только владелец)
      model: isEdit ? (modelFieldsLocked ? undefined : model) : (model || undefined),
      // Уровень модели по той же схеме: правка шлёт "" (сброс), создание — только заданный
      modelTier: isEdit ? (modelFieldsLocked ? undefined : modelTier) : (modelTier || undefined),
      // Свои модели по уровням — та же схема («»→ сброс ячейки к наследованию)
      tierStrong: isEdit ? (modelFieldsLocked ? undefined : tierStrong) : (tierStrong || undefined),
      tierMedium: isEdit ? (modelFieldsLocked ? undefined : tierMedium) : (tierMedium || undefined),
      tierWeak: isEdit ? (modelFieldsLocked ? undefined : tierWeak) : (tierWeak || undefined),
      // Свои усилия по уровням — та же схема («»→ сброс ячейки к наследованию)
      effortStrong: isEdit ? (modelFieldsLocked ? undefined : effortStrong) : (effortStrong || undefined),
      effortMedium: isEdit ? (modelFieldsLocked ? undefined : effortMedium) : (effortMedium || undefined),
      effortWeak: isEdit ? (modelFieldsLocked ? undefined : effortWeak) : (effortWeak || undefined),
      effort: isEdit ? (modelFieldsLocked ? undefined : effort) : (effort || undefined),
      scope: zoneFieldsLocked ? undefined : scope,
      projectId: !zoneFieldsLocked && isProjectZone ? projectId : undefined,
      sphereId: !zoneFieldsLocked && isSphereZone ? sphereId : undefined,
      color,
      greeting: greeting.trim() || undefined,
      memoryEnabled,
      lightContext,
      // Пол: всегда явный (текущее значение селекта). unspecified = дефолт «авто по имени»,
      // совпадает с текущим — нет-оп; female/male — явная установка.
      gender,
      // Своё: явный список (полный набор бэкенд нормализует в «без ограничений»).
      // «Как у специальности»: поля прав не уходят — иначе смена роли в другой вкладке
      // перезаписала бы наследование устаревшей копией
      tools: inheritsAccess ? undefined : tools,
      // Режим группы прав: участнику не шлём (права арендатора, см. поля выше);
      // «Как у специальности» — true без полей, «Своё» — false вместе с полями
      inheritsAccess: zoneFieldsLocked ? undefined : inheritsAccess,
      // Профиль доступа: свой список запретов уходит только при custom; участнику —
      // ни профиль, ни запреты (деньга/права арендатора, см. поля выше)
      access: zoneFieldsLocked || inheritsAccess ? undefined : access,
      // Специальность шлём всегда (включая 'none' — сброс); update на бэке None ставит явно
      specialty,
      // Секции промпта — только правка и только загруженные (иначе пустой список снёс бы слой).
      // При смене специальности — явный сброс: сервер и так сбрасывает слой, секции старой роли
      // не переносим
      promptSections: isEdit && !readOnlyForm && sectionsState.effective.length > 0
        ? (specialtyChanged ? [] : toOverrides(sectionsState))
        : undefined,
      disallowedTools: zoneFieldsLocked || inheritsAccess ? undefined : (access === 'custom' ? parseDisallowed(disallowedText) : []),
    };
    try {
      const saved = isEdit
        ? await api.personas.update(persona!.id, dto)
        : await api.personas.create(dto);

      // Голос правки — отдельным запросом (у него свой эндпоинт со своей валидацией), только
      // если он менялся. При создании он уже уехал в dto (или подобран сервером)
      const savedVoice = isEdit ? await syncVoice(saved) : saved;

      bumpPersonas();
      invalidateEffectiveLines(); // строки «Сейчас пойдёт» пересчитаются свежим резолвом
      if (isEdit) setSectionsReload(n => n + 1); // перечитать секции с сервера
      onSaved(savedVoice);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось сохранить персону');
    } finally {
      setBusy(false);
    }
  };

  // Вернуть наследование уровней персоны: три пустых значения существующим PUT
  // (тот же контракт, что и обычное сохранение) — Model/ModelTier не трогаем, это другие
  // оси настройки. Бьёт сразу, не дожидаясь общего «Сохранить» — уровни в форме и так
  // независимы от остальных полей (пусто = наследование от специальности/слотов).
  // Busy-ref, а не state: два вызова до перерисовки видят одно замкнутое состояние.
  const tiersBusyRef = useRef(false);
  // Живость экземпляра формы: родители перемонтируют её по смене персоны (key={persona.id}),
  // поэтому «ответ мой» — это «экземпляр ещё жив», а не сравнение id.
  const mountedRef = useMountedRef();
  const resetPersonaTiers = async () => {
    if (!persona) { setTierStrong(''); setTierMedium(''); setTierWeak(''); setEffortStrong(''); setEffortMedium(''); setEffortWeak(''); setTiersOwn(false); return; }
    setTiersResetBusy(true);
    const personaId = persona.id;
    try {
      await performTierReset({
        flag: tiersBusyRef,
        // tierStrong/… не входят в типаж CreatePersonaDto/UpdatePersonaDto (только в Persona
        // и SpecialtyTemplateSettings), хотя бэкенд их принимает — тот же неполный тип уже
        // обходит save() ниже, посылая их в общем dto среди полей, которые в типе есть
        put: () => api.personas.update(personaId, clearedTiers() as unknown as UpdatePersonaDto),
        isAlive: () => mountedRef.current,
        setError,
        onApplied: (saved: unknown) => {
          setTierStrong('');
          setTierMedium('');
          setTierWeak('');
          setEffortStrong('');
          setEffortMedium('');
          setEffortWeak('');
          setTiersOwn(false);
          bumpPersonas();
          invalidateEffectiveLines(); // строки «Сейчас пойдёт» пересчитаются свежим резолвом
          onSaved(saved as Persona);
        },
      });
    } finally {
      setTiersResetBusy(false);
    }
  };

  // Переключатель группы «Модели»: «Своё» только открывает ячейки; возврат к специальности
  // стирает заданные ячейки — сначала подтверждение
  const switchTiersMode = (own: boolean) => {
    const act = tiersModeAction(own ? 'own' : 'inherited', tiersOwn, ownTierCount({ tierStrong, tierMedium, tierWeak, effortStrong, effortMedium, effortWeak }), tiersBusyRef.current);
    if (act === 'open') setTiersOwn(true);
    else if (act === 'confirm') setPendingTiersInherit(true);
    else if (act === 'close') setTiersOwn(false);
  };

  // Отдаём тулбару-родителю императивные действия. save — через ref-зеркало: он
  // замыкает всю форму, и мемоизация превратилась бы в простыню зависимостей, а
  // императивный вызов всегда должен видеть свежие поля.
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; });
  useImperativeHandle(ref, () => ({
    save: () => saveRef.current(),
    // Удаление — только когда его разрешает роль (canDelete — personaRights): родитель и сам
    // прячет вход (F1c), но форма не подчиняет императивный вызов вопреки роли
    remove: () => { if (persona && onDelete && canDelete) onDelete(persona); },
  }), [persona, onDelete, canDelete]);

  // Сообщаем родителю состояние формы (для кнопок тулбара)
  useEffect(() => {
    onStatus?.({ canSave, saving: busy, dirty });
  }, [canSave, busy, dirty, onStatus]);

  // Плоская секция без фона/рамки; начиная со второй — разделитель сверху
  // (паттерн FeatureFlagsModal: borderTop borderLight + отступ)
  const section: React.CSSProperties = {
    borderTop: `1px solid ${C.borderLight}`, paddingTop: 22,
  };

  const wordCount = character.trim() ? character.trim().split(/\s+/).length : 0;

  // === Секция 1 — Идентичность (hero) ===
  const heroSection = (
    <div>
      <div style={{ display: 'flex', gap: 18, alignItems: 'flex-start', flexDirection: isMobile ? 'column' : 'row' }}>
        {/* Крупный аватар с ✎-оверлеем при ховере */}
        <div
          style={{ position: 'relative', flexShrink: 0, alignSelf: isMobile ? 'center' : 'flex-start' }}
          onMouseEnter={() => setAvatarHover(true)}
          onMouseLeave={() => setAvatarHover(false)}
        >
          <PersonaAvatar persona={previewPersona} size={80} />
          <button
            type="button"
            onClick={() => setAvatarMenu(v => !v)}
            aria-label="Изменить внешность"
            title="Изменить внешность"
            // Читатель внешность не правит (карточка — editCard): вход закрыт, вместе с меню
            disabled={readOnlyForm}
            style={{
              position: 'absolute', right: -2, bottom: -2, width: 28, height: 28, borderRadius: R.full,
              border: `2px solid ${C.bgMain}`, background: avatarMenu || showAppearance ? accentColor : C.bgWhite,
              color: avatarMenu || showAppearance ? C.onDark : C.textSecondary, cursor: 'pointer',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              opacity: avatarMenu || showAppearance || avatarHover || isMobile ? 1 : 0, transition: 'opacity 0.15s, background 0.15s',
              boxShadow: SHADOW.thumb,
            }}
          >
            <Pencil size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} />
          </button>

          {/* Мини-меню внешности: генерация / загрузка файла / перекроп / цвет */}
          {avatarMenu && (
            <Menu onClose={() => setAvatarMenu(false)} align="left" top={82} minWidth={220}>
              <MenuItem
                label="✨ Сгенерировать"
                onClick={() => { setAvatarMenu(false); setShowAppearance(true); }}
              />
              <MenuItem
                label={isEdit ? 'Загрузить файл…' : 'Загрузить файл… (после сохранения)'}
                disabled={!isEdit}
                onClick={() => { setAvatarMenu(false); fileInputRef.current?.click(); }}
              />
              {isEdit && avatar.originalFile && persona && (
                <MenuItem
                  label="Перекроить"
                  onClick={() => {
                    setAvatarMenu(false);
                    const src = api.personas.avatarOriginalUrl({ ...persona, avatar });
                    if (src) setCropState({ src, mode: 'recrop' });
                  }}
                />
              )}
              <MenuItem
                label="Цвет и инициалы"
                onClick={() => { setAvatarMenu(false); setShowAppearance(true); }}
              />
            </Menu>
          )}

          {/* Скрытый input выбора файла аватара */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            style={{ display: 'none' }}
            onChange={e => {
              onAvatarFileChosen(e.target.files?.[0] ?? null);
              e.target.value = '';   // повторный выбор того же файла снова даёт change
            }}
          />
        </div>

        {/* Роль (крупно, serif, в цвет персоны) / Имя / Описание */}
        <div style={{ flex: 1, minWidth: 0, width: isMobile ? '100%' : undefined, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <FieldLabel>Роль *</FieldLabel>
            {/* Крупный serif-ввод продукта — как заголовок в TaskEditForm */}
            <input
              {...NO_AUTOFILL}
              value={role}
              onChange={e => setRole(e.target.value)}
              placeholder="Дизайнер, PM, Тестировщик…"
              autoFocus
              disabled={readOnlyForm}
              style={{
                width: '100%', boxSizing: 'border-box',
                border: 'none', outline: 'none', background: 'transparent',
                fontFamily: FONT.serif, fontSize: isMobile ? 21 : 24, fontWeight: 500,
                color: C.textHeading, padding: 0, lineHeight: 1.3,
              }}
            />
          </div>
          <div style={{ display: 'flex', gap: 12, flexDirection: isMobile ? 'column' : 'row' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Field label="Имя">
                <TextField value={name} onChange={setName} placeholder="Например, Ассистент" disabled={readOnlyForm} voice />
              </Field>
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Field label="Описание" hint="Короткая подпись под именем в списке">
                <TextField value={description} onChange={setDescription} placeholder="Чем занимается персона" disabled={readOnlyForm} voice />
              </Field>
            </div>
          </div>
          <div style={{ maxWidth: isMobile ? '100%' : 320 }}>
            <Field label="@handle" hint="Латиницей — по нему @упоминают в чате; пусто = из имени">
              <div style={{
                display: 'flex', alignItems: 'center', gap: 2,
                border: `1px solid ${C.border}`, borderRadius: R.md, background: C.bgWhite, paddingLeft: 10,
              }}>
                <span style={{ color: C.textSecondary, fontFamily: FONT.mono, fontSize: 13 }}>@</span>
                <input
                  {...NO_AUTOFILL}
                  value={handle}
                  onChange={e => { setHandle(slugifyHandle(e.target.value, true)); setHandleEdited(true); }}
                  placeholder="masha"
                  disabled={readOnlyForm}
                  style={{
                    flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent',
                    fontFamily: FONT.mono, fontSize: 13, color: C.textHeading, padding: '8px 10px 8px 2px',
                  }}
                />
              </div>
            </Field>
          </div>
          <div style={{ maxWidth: isMobile ? '100%' : 220 }}>
            <Field label="Пол" hint="Явный выбор рода; «Не указан» — авто по имени">
              <Select
                value={gender}
                onChange={v => setGender(v || 'unspecified')}
                options={[
                  { value: 'unspecified', label: 'Не указан' },
                  { value: 'female', label: 'Женский' },
                  { value: 'male', label: 'Мужской' },
                ]}
                disabled={readOnlyForm}
              />
            </Field>
          </div>
          {/* Шире соседних полей: рядом с выбором голоса стоят ▶ и «Подобрать под персону» */}
          <div style={{ maxWidth: isMobile ? '100%' : 520 }}>
            <Field label="Голос" hint={voicePickOpen ? undefined : 'Как персона звучит в голосовом режиме'}>
              {/* Читателю голос не правится (он — часть карточки, editCard закрыт). У пикера нет
                  пропа disabled — контрол выключен обёрткой: клики и фокус к нему не доходят */}
              <div style={readOnlyForm ? { pointerEvents: 'none', opacity: 0.6 } : undefined}>
              <PersonaVoicePicker
                onPickPanelChange={setVoicePickOpen}
                value={voice ?? null}
                onChange={(v) => { setVoice(v); setVoiceTouched(true); }}
                // Создание, пикер не трогали: голос подберёт сервер — так и подписываем
                emptyLabel={!isEdit && !voiceTouched ? 'Подберётся по характеру' : undefined}
                // Подбор смотрит на то, что набрано в форме СЕЙЧАС, а не на сохранённое
                describe={() => ({
                  name: name.trim() || undefined,
                  role: role.trim() || undefined,
                  description: description.trim() || undefined,
                  character: character.trim() || undefined,
                  tone: tone.trim() || undefined,
                })}
                greeting={greeting}
              />
              </div>
            </Field>
          </div>
        </div>
      </div>

      {/* Инлайн-панель «Внешность» — под hero, раскрывается по ✎ */}
      {showAppearance && (
        <div style={{
          marginTop: 18, paddingTop: 18, borderTop: `1px solid ${C.borderLight}`,
          display: 'flex', gap: 24, flexDirection: isMobile ? 'column' : 'row',
        }}>
          {/* Генерация фото-аватара */}
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <FieldLabel>Фото-аватар</FieldLabel>
            {!isEdit ? (
              <span style={{ fontSize: 12.5, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5 }}>
                Генерация появится после сохранения персоны. Пока можно выбрать цвет инициалов.
              </span>
            ) : !canGenerate ? (
              <ImageGenNote kind="avatar" disabled />
            ) : (
              <>
                <TextField value={avatarPrompt} onChange={setAvatarPrompt}
                  placeholder="Опишите внешность (необязательно): рыжий кот в очках" disabled={readOnlyForm} voice />
                <div>
                  <Button variant="ghostAccent" size="sm" loading={generating} disabled={generating || readOnlyForm} onClick={generateAvatar}>
                    {generating ? 'Генерирую 4 варианта…' : '✨ Сгенерировать 4 варианта'}
                  </Button>
                </div>
                {/* Кто рисует + ожидание/отказ генерации; ошибка выбора кандидата — ниже */}
                <ImageGenNote
                  kind="avatar"
                  status={generating ? 'running' : avatarGenError ? 'error' : 'idle'}
                  error={avatarGenError}
                  queued={avatarGenQueued}
                  onRetry={generateAvatar}
                />
                {candidates.length > 0 && !generating && persona && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, maxWidth: 220 }}>
                    {candidates.map(file => {
                      const itemBusy = selecting === file;
                      return (
                        <button
                          key={file}
                          type="button"
                          onClick={() => chooseCandidate(file)}
                          disabled={!!selecting || readOnlyForm}
                          title="Выбрать этот аватар"
                          style={{
                            position: 'relative', padding: 0, border: `2px solid ${C.border}`, background: C.bgWhite,
                            borderRadius: R.full, cursor: selecting ? 'default' : 'pointer', aspectRatio: '1 / 1',
                            overflow: 'hidden', opacity: selecting && !itemBusy ? 0.5 : 1,
                            transition: 'border-color 0.15s',
                          }}
                          onMouseEnter={e => { if (!selecting) e.currentTarget.style.borderColor = accentColor; }}
                          onMouseLeave={e => { e.currentTarget.style.borderColor = C.border; }}
                        >
                          <img
                            src={api.personas.avatarCandidateUrl(persona.id, file)}
                            alt="Вариант аватара"
                            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                          />
                          {itemBusy && (
                            <span style={{
                              position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
                              background: 'rgba(0,0,0,0.35)', color: C.onDark, fontSize: 11, fontFamily: FONT.sans,
                            }}>Применяю…</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
                {selectError && (
                  <span style={{ fontSize: 12, color: C.dangerText, fontFamily: FONT.sans }}>{selectError}</span>
                )}
              </>
            )}
          </div>

          {/* Палитра цвета инициалов */}
          <div style={{ flex: 'none', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <FieldLabel>Цвет инициалов</FieldLabel>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, maxWidth: 190 }}>
              {Object.keys(AGENT_COLORS).map(key => {
                const active = key === color;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setColor(key)}
                    aria-label={key}
                    disabled={readOnlyForm}
                    style={{
                      width: 30, height: 30, borderRadius: R.full, cursor: 'pointer',
                      background: agentDotColor(key),
                      border: active ? `2px solid ${C.textHeading}` : `2px solid transparent`,
                      outline: active ? `2px solid ${C.bgMain}` : 'none',
                      outlineOffset: -4,
                    }}
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  // === Секция 2 — Характер: контракт по слотам (P1) ===
  const characterSection = (
    <div style={section}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, marginBottom: 4 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
          <SectionLabel>Характер</SectionLabel>
          {legacyMigrated && (
            <span
              style={legacyBadge}
              title="Текст характера перенесён из старого единого промпта — при сохранении он станет структурированным контрактом"
            >
              перенесено из старого формата
            </span>
          )}
        </div>
        <span style={{ fontSize: 11.5, color: C.textMuted, fontFamily: FONT.sans, flexShrink: 0 }}>
          {wordCount} {wordPlural(wordCount)}
        </span>
      </div>

      {/* Липкая мини-панель AI-действий: заполняют все слоты контракта разом */}
      <div style={{
        position: 'sticky', top: 0, zIndex: 2, background: C.bgMain,
        margin: '0 0 12px', padding: '8px 0', borderBottom: `1px solid ${C.borderLight}`,
        display: 'flex', flexDirection: 'column', gap: 8,
      }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end', position: 'relative' }}>
          <Button variant="ghostAccent" size="sm" disabled={characterBusy || readOnlyForm}
            onClick={() => setAiPopover(v => v === 'generate' ? null : 'generate')}>
            ✨ Сгенерировать
          </Button>
          {contractFilled && (
            <Button variant="ghostAccent" size="sm" disabled={characterBusy || readOnlyForm}
              onClick={() => setAiPopover(v => v === 'improve' ? null : 'improve')}>
              ✨ Улучшить
            </Button>
          )}
          {/* Общий поповер обоих режимов: необязательный уточняющий промпт + запуск */}
          {aiPopover && (
            <>
              {/* Клик вне поповера — закрыть */}
              <div style={{ position: 'fixed', inset: 0, zIndex: 10 }} onClick={() => setAiPopover(null)} />
              <div style={{
                position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 11, width: 300, maxWidth: '80vw',
                background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.xl, padding: 10,
                display: 'flex', flexDirection: 'column', gap: 8, boxShadow: SHADOW.dropdown,
              }}>
                <span style={{ fontSize: 12, color: C.textSecondary, fontFamily: FONT.sans }}>
                  {aiPopover === 'generate' ? 'Пожелание к характеру (необязательно)' : 'Что изменить? (необязательно)'}
                </span>
                <TextField value={aiInstruction} onChange={setAiInstruction}
                  placeholder={aiPopover === 'generate'
                    ? 'Например: ироничный наставник, любит метафоры'
                    : 'Например: добавить строгости'}
                  voice
                  onEnter={() => runAiCharacter(aiPopover)} />
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button variant="primary" size="sm" loading={characterBusy} disabled={characterBusy}
                    onClick={() => runAiCharacter(aiPopover)}>
                    {characterBusy ? (aiPopover === 'generate' ? 'Генерирую…' : 'Улучшаю…')
                      : (aiPopover === 'generate' ? 'Сгенерировать' : 'Улучшить')}
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
        {characterBusy && (
          <WaitingIndicator hint={aiPopover === 'improve' ? 'Улучшаю характер персоны' : 'Придумываю характер персоны'} />
        )}
      </div>

      {/* Слот «Характер»: манера общения свободным текстом + плейсхолдер-скелет при пустом */}
      <div style={{ position: 'relative' }}>
        <TextArea value={character} onChange={setCharacter}
          autoGrow
          minHeight={isMobile ? 160 : 200}
          voice
          disabled={readOnlyForm}
          style={{ fontSize: 14.5, lineHeight: 1.6 }} />
        {!character && (
          <div style={{
            position: 'absolute', top: 10, left: 13, right: 13, pointerEvents: 'none',
            fontSize: 14.5, lineHeight: 1.6, color: C.textMuted, fontFamily: FONT.sans,
            display: 'flex', flexDirection: 'column', gap: 10,
          }}>
            <span>Ты — …</span>
            <span style={{ opacity: 0.75 }}>Общаешься …</span>
            {contractSlotInherited('character') && (
              <span style={{ opacity: 0.75 }}>{INHERITED_HINT}</span>
            )}
          </div>
        )}
      </div>
      {aiError && (
        <span style={{ display: 'block', marginTop: 8, fontSize: 12, color: C.dangerText, fontFamily: FONT.sans }}>{aiError}</span>
      )}

      {/* Слот «Тон»: пресеты как single-select — выбор пишет текст в редактируемое поле */}
      <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <FieldLabel>Тон</FieldLabel>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {TONE_PRESETS.map(p => {
            const active = tone === p.text;
            return (
              <button
                key={p.label}
                type="button"
                onClick={() => setTone(active ? '' : p.text)}
                title={p.text}
                disabled={readOnlyForm}
                style={{
                  ...presetChip,
                  background: active ? C.accentLight : C.bgWhite,
                  borderColor: active ? C.accent : C.border,
                  color: active ? C.accent : C.textSecondary,
                }}
                onMouseEnter={e => { e.currentTarget.style.background = C.accentLight; e.currentTarget.style.borderColor = C.accent; }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = active ? C.accentLight : C.bgWhite;
                  e.currentTarget.style.borderColor = active ? C.accent : C.border;
                }}
              >
                {p.label}
              </button>
            );
          })}
        </div>
        <TextField value={tone} onChange={setTone}
          placeholder={contractSlotInherited('tone') ? INHERITED_HINT : 'Например: тепло и на равных'}
          disabled={readOnlyForm} voice />
      </div>

      {/* Слоты «Всегда»/«Никогда»: textarea «строка = пункт» */}
      <div style={{ marginTop: 18, display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 18 }}>
        <Field label="Всегда" hint="Каждая строка — отдельное правило">
          <TextArea value={mustDo} onChange={setMustDo} autoGrow minHeight={88} voice disabled={readOnlyForm}
            placeholder={contractSlotInherited('mustDo')
              ? INHERITED_HINT : 'Выноси вывод первым\nУточняй при неясности'} />
        </Field>
        <Field label="Никогда" hint="Каждая строка — отдельное правило">
          <TextArea value={mustNot} onChange={setMustNot} autoGrow minHeight={88} voice disabled={readOnlyForm}
            placeholder={contractSlotInherited('mustNot')
              ? INHERITED_HINT : 'Не отвечай наугад\nНе хвали из вежливости'} />
        </Field>
      </div>

      {/* Слот «Формат ответов» */}
      <div style={{ marginTop: 18 }}>
        <Field label="Формат ответов" hint="Структура и объём типового ответа">
          <TextArea value={outputFormat} onChange={setOutputFormat} autoGrow minHeight={56} voice disabled={readOnlyForm}
            placeholder={contractSlotInherited('outputFormat')
              ? INHERITED_HINT : 'Краткий вывод, затем аргументы; списки — только где они уместны'} />
        </Field>
      </div>

      {/* Слот «Примеры реплик»: до 3 образцов стиля */}
      <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <FieldLabel>Примеры реплик</FieldLabel>
        {speechExamples.map((example, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <TextField
                value={example}
                onChange={v => setSpeechExamples(prev => prev.map((p, j) => (j === i ? v : p)))}
                placeholder={contractSlotInherited('speechExamples')
                  ? INHERITED_HINT : 'Реплика от лица персоны'}
                voice
                disabled={readOnlyForm}
              />
            </div>
            <button
              type="button"
              onClick={() => setSpeechExamples(prev => prev.filter((_, j) => j !== i))}
              aria-label="Убрать пример"
              title="Убрать пример"
              disabled={readOnlyForm}
              style={exampleRemoveBtn}
            >
              ×
            </button>
          </div>
        ))}
        {speechExamples.length < 3 && (
          <div>
            <button
              type="button"
              onClick={() => setSpeechExamples(prev => [...prev, ''])}
              style={addExampleBtn}
              disabled={readOnlyForm}
            >
              + пример
            </button>
          </div>
        )}
      </div>

      {/* Слот «Инструкция»: полный регламент роли. Показываем свёрнуто, если пусто —
          обычным персонам он не нужен, а у «тяжёлых» ролей (пантеон) приходит из шаблона */}
      <div style={{ marginTop: 18 }}>
        {instructions.trim() || instructionsOpen ? (
          <Field label="Инструкция" hint="Полный регламент роли (markdown) — попадает в системный промпт после остальных уровней">
            <TextArea value={instructions} onChange={setInstructions} autoGrow minHeight={120} maxHeight={360} voice disabled={readOnlyForm}
              placeholder={contractSlotInherited('instructions')
                ? INHERITED_HINT : 'Развёрнутый регламент: протоколы работы, критерии готовности, примеры…'} />
          </Field>
        ) : (
          <button type="button" onClick={() => setInstructionsOpen(true)} style={addExampleBtn} disabled={readOnlyForm}>
            + инструкция (полный регламент роли)
          </button>
        )}
      </div>
    </div>
  );

  // Строка «Уровень по умолчанию» (Ф1): пустое значение — унаследованный уровень
  // (специальность → место), поэтому подпись пустой опции зависит от специальности.
  // Иконки обязательны: в компакте (360) неактивный сегмент показывает только иконку
  // (PillSwitch.tsx showIcon/showLabel) — без них сегменты уровней были бы пустыми
  // пилюлями (вердикт 666a17cd). Иконки декоративные: доступное имя сегмента — aria-label
  const defaultTierSwitch = (
    <PillSwitch<ModelTierKey | ''>
      // На 360 четыре опции в fill-режиме вылезают за поле формы (ряд ~385 px в
      // колонке 328 px): на мобиле снимаем fill, а autoCompact включает компакт,
      // когда ряд не помещается (тот же приём, что у ChatListToolbar)
      fill={!isMobile}
      isMobile={isMobile}
      autoCompact
      value={modelTier}
      onChange={setModelTier}
      options={[
        { value: '', label: specialty !== 'none' ? 'Как у специальности' : 'Как у места',
          icon: <CornerDownRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} aria-hidden /> },
        { value: 'strong', label: TIER_TITLE.strong,
          icon: <SignalHigh size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} aria-hidden /> },
        { value: 'medium', label: TIER_TITLE.medium,
          icon: <SignalMedium size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} aria-hidden /> },
        { value: 'weak', label: TIER_TITLE.weak,
          icon: <SignalLow size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} aria-hidden /> },
      ]}
    />
  );

  // === Секция 3 — Поведение и контекст (сетка 2×2) ===
  const behaviorSection = (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 14 }}>Поведение и контекст</SectionLabel>
      {/* P3 (макет A3b): для участника — одна плашка вместо hint у каждого поля зоны и
          денег: те же права, что отказ бэка 403 owner_settings на PUT этих полей.
          Текст читается по фактическому праву: куратору проекта-предмета модель открыта
          (КП-Б1), поэтому про неё в плашке не говорится */}
      {zoneFieldsLocked && (
        <Notice tone="info" icon={Info} style={{ marginBottom: SP.md }}>
          {modelFieldsLocked
            ? 'Права, модели и специальность меняет владелец проекта — вам они видны только для чтения.'
            : 'Зона, профиль доступа и специальность меняет владелец проекта — вам они видны только для чтения.'}
        </Notice>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 18 }}>
        {/* Модели по уровням (спека, блок 4): три ячейки Сильная/Средняя/Слабая — модель
            или цепочка; пустая ячейка наследуется (специальность → «Модели по умолчанию»).
            Блок всегда раскрыт — это основной рабочий экран уровня, сворачивать нечего.
            «Сейчас пойдёт» под каждой ячейкой — резолв места chat-persona с уровнем: видно
            реальную модель и откуда она возьмётся, без догадок про наследование. */}
        <div style={{ gridColumn: '1 / -1' }}>
          {/* Модель/уровень/усилие — деньга арендатора (Configure): в обычном проекте
              участнику поля выключены, объяснение — в общей плашке Notice выше; куратору
              проекта-предмета открыты (КП-Б1); в DTO закрытые поля не едут */}
          {/* P27 (макет A3b): без специальности источник моделей — общий слой «Модели по
              умолчанию»: подпись над карточкой, пока группа «Как у специальности» */}
          {!tiersOwn && specialty === 'none' && (
            <div data-testid="models-source" style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, marginBottom: SP.xs }}>
              ↳ «Модели по умолчанию»
            </div>
          )}
          <PersonaModelsGroup
            own={tiersOwn}
            onModeChange={switchTiersMode}
            busy={tiersResetBusy}
            readOnly={modelFieldsLocked}
            ownCount={ownTierCount({ tierStrong, tierMedium, tierWeak, effortStrong, effortMedium, effortWeak })}
            cells={{ strong: tierStrong, medium: tierMedium, weak: tierWeak }}
            effortCells={{ strong: effortStrong, medium: effortMedium, weak: effortWeak }}
            inheritedLabel={t => {
              const ph = personaCellPlaceholder(t);
              const m = /^Как у (специальности|всех) · (.+)$/.exec(ph);
              return m ? `${m[2]} · ${m[1] === 'специальности' ? 'спец.' : 'общая'}` : ph;
            }}
            renderPicker={t => {
              const cell = tierCell(t);
              return (
                <RoutePicker
                  route={cell}
                  label={cell ? routeDisplayLabel(cell, presets, chainCtx) : ''}
                  models={models}
                  tierModels={tierModels}
                  placeholder={personaCellPlaceholder(t)}
                  showTiers={false}
                  showPresets
                  readOnly={modelFieldsLocked || tiersResetBusy}
                  onChange={v => setTierCell(t, v)}
                />
              );
            }}
            renderEffortPicker={t => (
              <EffortPicker
                value={effortCell(t)}
                onChange={v => setEffortCell(t, v)}
                inheritedLabel={effortInheritedLabel(t)}
                inheritLabel={specialty !== 'none' ? 'Как у специальности' : 'По умолчанию'}
                inheritHint={effortInheritHint(t)}
                ariaLabel={`Усилие для уровня «${TIER_TITLE[t]}»`}
                disabled={modelFieldsLocked || tiersResetBusy}
                isMobile={isMobile}
              />
            )}
            renderPreview={t => (
              <PersonaTierPreview
                personaId={persona?.id ?? null}
                tier={t}
                specialtyName={specialty !== 'none' ? specialtyLabel(specialtyCatalog, specialty) : undefined}
              />
            )}
            onReset={t => { setTierCell(t, ''); setEffortCell(t, ''); }}
            isMobile={isMobile}
            footer={(
              <div style={{
                fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45,
                marginTop: 2,
              }}>
                Когда {persona?.name?.trim() ? persona.name.trim() : 'персону'} зовут сабагентом в чужой чат,
                она отвечает моделью вызова — эти настройки касаются её собственного чата и задач.
              </div>
            )}
          />
          {/* Уровень по умолчанию (Ф1): слот, которым персона работает, когда своего
              уровня не задано. Пустое значение — наследование: специальность → место.
              Право editModelTier: при блокировке строка выключена <fieldset disabled>
              (паттерн PersonaAutomationPanel), а в DTO поле всё равно не едет (save) */}
          <div data-testid="default-tier-row" style={{ marginTop: SP.md }}>
            <Field
              label="Уровень по умолчанию"
              hint="Каким уровнем работает персона, когда своего уровня не задано — наследует уровень специальности, а без специальности — места."
            >
              {modelFieldsLocked ? (
                <fieldset disabled style={{ border: 'none', margin: 0, padding: 0, minWidth: 0, pointerEvents: 'none' }}>
                  {defaultTierSwitch}
                </fieldset>
              ) : defaultTierSwitch}
            </Field>
          </div>
        </div>

        {caps.supportsEffort && (
          <Field
            label="Усилие по умолчанию"
            hint="Подставится, когда в ячейке уровня усилия нет: для явной модели персоны и пустых ячеек. В ячейке можно задать своё — оно сильнее."
          >
            <SegmentedControl value={effort}
              options={effortsForProvider(modelProvider(model)).map(o => ({ ...o, disabled: modelFieldsLocked }))}
              onChange={setEffort} columns={3} />
          </Field>
        )}

        <Field label="Облегчённый контекст">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ fontSize: 12.5, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.45 }}>
                {lightContext ? 'Включён' : 'Выключен'}
              </span>
              {/* Облегчённый контекст — не из списка «зоны и денег», но читателю не даётся вовсе */}
              <Toggle checked={lightContext} onChange={setLightContext} disabled={readOnlyForm} />
            </div>
            <div style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45 }}>
              Персона получает краткую карту проекта вместо полного CLAUDE.md, сокращённый набор
              инструментов и только базовые MCP-серверы: задачи, память, граф кода, веб-поиск, сторожа.
              Ход быстрее и дешевле по токенам, но персона хуже знает устройство проекта и не видит
              заметки, базу знаний, других персон и генерацию медиа. Модель та же — урезается то, что
              ей подаётся.
            </div>
            {!lightContext && !usesLocalModel && (
              <div style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45 }}>
                Если персона работает на локальной модели (своей, модели чата или слота), с выключенным
                переключателем она всё равно получит полный CLAUDE.md и все MCP-серверы — ход станет
                заметно медленнее. Для локальной модели облегчённый контекст лучше включить.
              </div>
            )}
            {usesLocalModel && (
              <div style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45 }}>
                На локальной модели облегчённый контекст включён всегда, независимо от переключателя:
                полный CLAUDE.md в её окно не влезает, а ход может увести на неё подмена при сбое
                основной модели. Переключатель влияет только на облачные ходы этой персоны.
              </div>
            )}
            {isEdit && lightContext !== (persona?.lightContext ?? false) && (
              <div style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45 }}>
                После сохранения открытые чаты персоны перезапустятся.
              </div>
            )}
          </div>
        </Field>

        {/* Зона (Scope/ProjectId/SphereId) — Configure: участнику выключена с видимой
            подсказкой (и куратору проекта-предмета: её задал провижн предмета); в DTO её
            поля для закрытой роли не едут */}
        <Field label="Зона">
          {spheresOn ? (
            <PersonaZoneSelect
              value={{ scope, projectId, sphereId }}
              onChange={z => { setScope(z.scope); setProjectId(z.projectId ?? ''); setSphereId(z.sphereId ?? ''); }}
              projects={projects}
              spheres={spheres}
              disabled={zoneFieldsLocked}
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, ...(zoneFieldsLocked ? { pointerEvents: 'none', opacity: 0.6 } : null) }}>
              <PillSwitch<PersonaScope>
                fill
                value={scope}
                onChange={setScope}
                options={[{ value: 'global', label: 'Глобальный' }, { value: 'project', label: 'Проект' }]}
              />
              {isProjectZone && (
                <select
                  value={projectId}
                  onChange={e => setProjectId(e.target.value)}
                  style={selectStyle}
                  aria-label="Проект"
                  disabled={zoneFieldsLocked}
                >
                  {projects.length === 0 && <option value="">— нет доступных проектов —</option>}
                  {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              )}
            </div>
          )}
        </Field>

        <Field label="Приветствие" hint="С чего персона начинает разговор">
          <TextField value={greeting} onChange={setGreeting} placeholder="Привет! Чем помочь?" disabled={readOnlyForm} />
        </Field>

        {/* Специальность — Configure (доработка ревью fd328e70, п.3): бэк (01ebbf0ed)
            отвечает участнику 403 owner_settings на её смену, поэтому тот же гейт, что у
            полей зоны и денег; для участника объяснение — в общей плашке Notice выше.
            Подсказка по состоянию (P4/P5, макет A3b): со специальностью — откуда берутся
            права/модели/умения и ссылка на неё; без — что наследовать не от кого. */}
        <Field
          label="Специальность"
          hint={specialty === 'none'
            ? 'Наследовать не от кого: права — полный доступ, модели — «Модели по умолчанию», типовых умений нет.'
            : (
              <>
                От неё приходят права, модели и типовые умения. {' '}
                <a href={`#/specialties/${specialty}`} style={{ color: C.accent }}>
                  Открыть специальность «{specialtyLabel(specialtyCatalog, specialty)}» →
                </a>
                {' '}<span style={{ color: C.textMuted }}>(правит админ)</span>
              </>
            )}
        >
          <select
            value={specialty}
            onChange={e => changeSpecialty(e.target.value)}
            style={selectStyle}
            aria-label="Специальность"
            disabled={zoneFieldsLocked}
          >
            <option value="none">Без специальности</option>
            {specialtyCatalog?.filter(e => e.key !== 'none').map(e => (
              <option key={e.key} value={e.key}>{specialtyLabel(specialtyCatalog, e.key)}</option>
            ))}
          </select>
          {templateNote && (
            <span style={{ display: 'block', marginTop: 6, fontSize: 12.5, color: C.info, fontFamily: FONT.sans, lineHeight: 1.45 }}>
              {templateNote}
            </span>
          )}
        </Field>

        {/* Профиль доступа — тот же контрол, что на шаге «Доступ и память» мастера. Форма
            возила access и disallowedTools с самого начала, но менять их можно было только
            при создании: у существующей персоны профиль оставался тем, с каким её завели.
            Стоит рядом со «Специальностью» намеренно — её шаблон подставляет ровно эти поля,
            и подмена прав должна быть видна на том же экране. */}
        <div style={{ gridColumn: '1 / -1' }}>
          {/* Профиль доступа — права арендатора (Configure): участнику выключен с видимой
              подсказкой вместо обычного hint */}
          <PersonaAccessGroup
            inherited={inheritsAccess}
            onModeChange={switchAccessMode}
            readOnly={zoneFieldsLocked}
            specialtyKey={specialty}
            specialtyTitle={specialtyLabel(specialtyCatalog, specialty)}
            access={inheritsAccess ? (effectiveGroup.access ?? 'full') : access}
            tools={inheritsAccess ? (effectiveGroup.tools ?? ALL_TOOL_KEYS) : tools}
            disallowed={inheritsAccess ? (effectiveGroup.disallowedTools ?? []) : parseDisallowed(disallowedText)}
            onAccess={setAccess}
            onTools={setTools}
            onDisallowed={d => setDisallowedText(d.join(', '))}
            diff={inheritsAccess || !specialtyTemplate ? null : accessDiff(
              { access, tools, disallowedTools: parseDisallowed(disallowedText) },
              { access: specialtyTemplate.access, tools: specialtyTemplate.tools, disallowedTools: specialtyTemplate.disallowedTools })}
            // Строка «скопировано …» читается из поля ответа бэка (F26a); форма его не правит —
            // после переключения в «Своё» дата появится только с перечитыванием персоны.
            // accessDiffCount (области 0..3) больше не передаётся: число в подписи карточка
            // считает из своих видимых меток (F26a).
            copiedAt={persona?.accessCopiedAt ?? null}
          />
        </div>
      </div>

      {pendingSectionsReset && (
        <ConfirmDialog
          title={SECTIONS_RESET_TITLE}
          subtitle={SECTIONS_RESET_TEXT}
          confirmLabel="Сменить специальность"
          cancelLabel="Оставить как есть"
          onConfirm={() => { const next = pendingSectionsReset; setPendingSectionsReset(null); proceedSpecialtyChange(next); }}
          onCancel={() => setPendingSectionsReset(null)}
        />
      )}

      {pendingTiersInherit && (
        <ConfirmDialog
          title="Вернуть модели как у специальности?"
          subtitle="Заданные вами ячейки моделей будут стёрты, персона станет брать модели у специальности и менять их вместе с ней."
          confirmLabel="Вернуть"
          cancelLabel="Оставить своё"
          onConfirm={() => { setPendingTiersInherit(false); void resetPersonaTiers(); }}
          onCancel={() => setPendingTiersInherit(false)}
        />
      )}

      {pendingReturn && (
        <ReturnInheritDialog
          specialtyTitle={specialtyLabel(specialtyCatalog, specialty)}
          diffs={currentDiffs}
          onKeep={() => { pendingReturnRef.current = false; setPendingReturn(false); }}
          onReturn={confirmReturn}
        />
      )}

      {pendingSpecialtyInherit && (
        <SwitchSpecialtyInheritDialog
          specialtyTitle={specialtyLabel(specialtyCatalog, pendingSpecialtyInherit)}
          rights={describeAccessGroup(specialtyCatalog?.find(e => e.key === pendingSpecialtyInherit)?.template)}
          onApply={() => { const next = pendingSpecialtyInherit; setPendingSpecialtyInherit(null); setSpecialty(next); setTemplateNote(null); }}
          onCancel={() => setPendingSpecialtyInherit(null)}
        />
      )}

      {pendingSpecialty && (
        <SwitchSpecialtyOwnDialog
          specialtyTitle={specialtyLabel(specialtyCatalog, pendingSpecialty)}
          rights={describeAccessGroup(specialtyCatalog?.find(e => e.key === pendingSpecialty)?.template)}
          onKeep={() => { const next = pendingSpecialty; setPendingSpecialty(null); setSpecialty(next); setTemplateNote(null); }}
          onTemplate={() => { const next = pendingSpecialty; setPendingSpecialty(null); applySpecialtyTemplate(next); }}
          onCancel={() => setPendingSpecialty(null)}
        />
      )}
    </div>
  );

  // === Секция 4 — Долгая память (summary) ===
  const memorySection = (
    <div style={section}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <SectionLabel style={{ marginBottom: 10 }}>Долгая память</SectionLabel>
          <span style={{ fontSize: 12.5, color: C.textSecondary, fontFamily: FONT.sans }}>
            {memoryEnabled ? 'Персона запоминает факты между разговорами' : 'Память выключена'}
          </span>
        </div>
        {/* Память читателю только для чтения (Read): тумблер выключен; редактору — открыт
            (memoryWrite — WriteContent) */}
        <Toggle checked={memoryEnabled} onChange={setMemoryEnabled} disabled={readOnlyForm} />
      </div>

      {isEdit ? (
        <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Рабочий фокус — «что я сейчас делаю» (рабочая память, вне записей) */}
          {focus && (
            <div style={focusCard}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: C.accent, fontFamily: FONT.sans }}>
                  Текущий фокус · {timeAgo(focus.updatedAt)}
                </span>
                <button
                  type="button"
                  style={openMemoryBtn}
                  // Сброс фокуса — запись в память (WriteContent): читателю закрыта
                  disabled={!can('memoryWrite')}
                  onClick={() => {
                    if (!persona) return;
                    api.personas.clearFocus(persona.id).then(() => setFocus(null)).catch(() => {});
                  }}
                >
                  Сбросить
                </button>
              </div>
              <div style={{ fontSize: 13.5, fontWeight: 600, color: C.textHeading, fontFamily: FONT.sans, marginTop: 6 }}>
                {focus.what}
              </div>
              <div style={{ fontSize: 12.5, color: C.textSecondary, fontFamily: FONT.sans, marginTop: 3, lineHeight: 1.5 }}>
                Статус: {focus.status}
                {focus.nextStep && <> · Следующий шаг: {focus.nextStep}</>}
              </div>
            </div>
          )}
          {/* Счётчики по типам */}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {MEMORY_TYPES.map(t => (
              <div key={t.type} style={memoryStat}>
                <span style={{ width: 8, height: 8, borderRadius: R.full, background: t.color, flexShrink: 0 }} />
                <span style={{ fontSize: 13, fontWeight: 700, color: C.textHeading, fontFamily: FONT.sans }}>
                  {memoryEntries ? memoryEntries.filter(e => e.type === t.type).length : '—'}
                </span>
                <span style={{ fontSize: 12, color: C.textMuted, fontFamily: FONT.sans }}>{t.title}</span>
              </div>
            ))}
          </div>
          {/* Превью одной записи */}
          {memoryEntries && memoryEntries.length > 0 && (
            <div style={{
              fontSize: 12.5, color: C.textSecondary, fontFamily: FONT.sans, lineHeight: 1.5,
              background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.md, padding: '8px 10px',
              overflow: 'hidden', textOverflow: 'ellipsis', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
            }}>
              «{memoryEntries[0].text}»
            </div>
          )}
          {onOpenMemory && (
            <div>
              <button type="button" onClick={onOpenMemory} style={openMemoryBtn}>Открыть память →</button>
            </div>
          )}
        </div>
      ) : (
        <div style={{ marginTop: 12, fontSize: 12.5, color: C.textMuted, fontFamily: FONT.sans }}>
          Память доступна после сохранения персоны.
        </div>
      )}
    </div>
  );

  // === Опасная зона (только мобилка) — «Удалить» перенесён из тулбара в конец формы:
  // на мобиле в тулбаре нет ⋯-меню, удаление живёт здесь, отдельной секцией.
  // Удаление — Configure (W3-F1e): ни читателю, ни редактору секция не рисуется вовсе.
  const dangerSection = isMobile && isEdit && onDelete && persona && canDelete ? (
    <div style={section}>
      <SectionLabel style={{ marginBottom: 6 }}>Опасная зона</SectionLabel>
      <div style={{ fontSize: 12.5, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5, marginBottom: 14 }}>
        Удаление необратимо: пропадут характер, память и настройки персоны. Уже созданные разговоры в чатах останутся.
      </div>
      <button type="button" onClick={() => onDelete(persona)} style={dangerBtn}>
        <Trash2 size={16} strokeWidth={ICON_STROKE} style={{ flexShrink: 0 }} /> Удалить персону
      </button>
    </div>
  ) : null;

  return (
    <div style={{ height: '100%', overflowY: 'auto' }}>
      <div style={{
        maxWidth: 680, margin: '0 auto', boxSizing: 'border-box',
        padding: isMobile ? '18px 16px 32px' : '22px 32px 40px',
        display: 'flex', flexDirection: 'column', gap: 28,
      }}>
        <SegmentedControl<'main' | 'prompt'>
          value={tab}
          onChange={setTab}
          touch={isMobile}
          options={[{ value: 'main', label: 'Основное' }, { value: 'prompt', label: 'Промпт' }]}
        />
        {tab === 'main' ? (
          <>
            {heroSection}
            {behaviorSection}
            {memorySection}
            {dangerSection}
          </>
        ) : (
          <PersonaPromptTab
            state={sectionsState}
            onChange={setSectionsState}
            hasSpecialty={specialty !== 'none'}
            specialtyChanged={specialtyChanged}
            isNew={!isEdit}
            loadError={sectionsError}
            disabled={readOnlyForm}
            isMobile={isMobile}
            specialtyTitle={specialtyLabel(specialtyCatalog, specialty)}
            changedByAdminSince={persona?.changedByAdminSince}
          >
            {characterSection}
          </PersonaPromptTab>
        )}
        {error && (
          <div style={{ fontSize: 12.5, color: C.dangerText, fontFamily: FONT.sans }}>{error}</div>
        )}
        {/* P24 (макет A3b): футер правки «Отменить / Сохранить» — в конце формы, на обеих
            вкладках. «Сохранить» вызывает ту же save(), что тулбар через ref; «Отменить» —
            тот же обработчик выхода, что кнопка тулбара (parent передаёт один и тот же).
            На мобиле кнопки переносятся (flexWrap) и остаются tappable-целями Button sm */}
        {isEdit && onCancelEdit && (
          <div data-testid="persona-form-footer" style={{ display: 'flex', gap: SP.sm, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            <Button variant="ghost" size={isMobile ? 'md' : 'sm'} onClick={onCancelEdit}>Отменить</Button>
            <Button variant="primary" size={isMobile ? 'md' : 'sm'} disabled={!canSave || busy} loading={busy} onClick={() => { void save(); }}>Сохранить</Button>
          </div>
        )}
      </div>

      {/* Диалог кропа: загрузка нового файла или перекроп сохранённого оригинала */}
      {cropState && (
        <AvatarCropDialog
          src={cropState.src}
          initial={cropState.mode === 'recrop' ? avatar.crop : null}
          title={cropState.mode === 'recrop' ? 'Перекроить аватар' : 'Кадрирование аватара'}
          onApply={applyCrop}
          onClose={closeCrop}
        />
      )}
    </div>
  );
});

// Разбор списка запретов «через запятую» (custom-профиль) — пустые куски выбрасываются
function parseDisallowed(s: string): string[] {
  return Array.from(new Set(s.split(',').map(t => t.trim()).filter(Boolean)));
}

// Возможности персоны (Persona.Tools): полный набор = «без ограничений»
const ALL_TOOL_KEYS = ['tasks', 'notes', 'web'];

const TIER_KEY: Record<ModelTierKey, TierKey> = { strong: 'tierStrong', medium: 'tierMedium', weak: 'tierWeak' };

// Пресеты тона — single-select: выбор записывает текст в редактируемый слот «Тон»
const TONE_PRESETS: { label: string; text: string }[] = [
  { label: 'Дружелюбный', text: 'Общайся тепло и дружелюбно, на равных.' },
  { label: 'Деловой', text: 'Держи деловой, профессиональный тон. Формулируй чётко и по существу.' },
  { label: 'Краткий', text: 'Отвечай кратко и по делу, без воды.' },
  { label: 'Ментор', text: 'Выступай как наставник: объясняй причины, задавай наводящие вопросы, помогай разобраться.' },
  { label: 'С юмором', text: 'Добавляй лёгкий уместный юмор, но не в ущерб пользе ответа.' },
];

// Типы памяти для summary-счётчиков
const MEMORY_TYPES: { type: PersonaMemoryType; title: string; color: string }[] = [
  { type: 'semantic', title: 'Факты', color: C.accent },
  { type: 'episodic', title: 'Эпизоды', color: C.info },
  { type: 'procedural', title: 'Приёмы', color: C.success },
];

function wordPlural(n: number): string {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'слово';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'слова';
  return 'слов';
}

// Бейдж legacy-персоны: характер перенесён из старого единого промпта
const legacyBadge: React.CSSProperties = {
  fontSize: 11, color: C.textMuted, fontFamily: FONT.sans,
  background: C.bgPanel, border: `1px solid ${C.borderLight}`, borderRadius: R.pill,
  padding: '2px 8px', whiteSpace: 'nowrap',
};

// «×» у примера реплики
const exampleRemoveBtn: React.CSSProperties = {
  flexShrink: 0, width: 28, height: 28, borderRadius: R.full,
  background: 'transparent', border: `1px solid ${C.border}`, color: C.textMuted,
  cursor: 'pointer', fontSize: 15, lineHeight: 1, fontFamily: FONT.sans,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
};

// «+ пример» под списком реплик
const addExampleBtn: React.CSSProperties = {
  background: 'transparent', border: 'none', color: C.accent, cursor: 'pointer',
  fontSize: 13, fontWeight: 600, fontFamily: FONT.sans, padding: 0,
};

const presetChip: React.CSSProperties = {
  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.pill,
  padding: '4px 11px', fontSize: 12, cursor: 'pointer', fontFamily: FONT.sans,
  color: C.textSecondary, whiteSpace: 'nowrap', transition: 'background 0.12s, border-color 0.12s',
};

const memoryStat: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 7,
  background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg, padding: '7px 12px',
};

// Карточка рабочего фокуса — в ряду memoryStat-карточек, но с акцентной рамкой
const focusCard: React.CSSProperties = {
  background: C.bgWhite, border: `1px solid ${C.border}`, borderLeft: `3px solid ${C.accent}`,
  borderRadius: R.lg, padding: '10px 12px',
};

// Давность «N мин/ч/дн назад» для метки фокуса
function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'только что';
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} ч назад`;
  const d = Math.floor(h / 24);
  return `${d} дн назад`;
}

const openMemoryBtn: React.CSSProperties = {
  background: 'transparent', border: 'none', color: C.accent, cursor: 'pointer',
  fontSize: 13, fontWeight: 600, fontFamily: FONT.sans, padding: 0,
};

// Кнопка «Удалить персону» в «Опасной зоне» формы (мобилка) — аутлайн-danger,
// full-width; не солидная красная, чтобы не спорить с «Сохранить» в тулбаре.
const dangerBtn: React.CSSProperties = {
  width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
  padding: '11px 18px', borderRadius: R.xl, border: `1px solid ${C.dangerBorder}`,
  background: C.dangerBg, color: C.dangerText, fontSize: 14, fontWeight: 600,
  fontFamily: FONT.sans, cursor: 'pointer',
};

const selectStyle: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box', background: C.bgWhite, border: `1px solid ${C.border}`,
  borderRadius: R.xl, padding: '10px 13px', fontSize: 14, fontFamily: FONT.sans,
  color: C.textHeading, outline: 'none', cursor: 'pointer',
};

// «Сейчас пойдёт» под одной ячейкой уровня персоны: резолв места chat-persona с уровнем.
// Без personaId (форма создания) резолв нечего делать — резолверу нужна матрица персоны,
// показываем только текстовый плейсхолдер, без обращения к API
function PersonaTierPreview({ personaId, tier, specialtyName }: {
  personaId: string | null;
  tier: ModelTierKey;
  // Имя специальности персоны для хвоста «Сейчас пойдёт» («усилие из ячейки
  // специальности «{роль}»», когда усилие пришло от специальности)
  specialtyName?: string;
}) {
  const preview = useTaskPreview({
    place: USAGE.chatPersona,
    personaId: personaId || undefined,
    tier,
  });
  const text = preview
    ? formatEffectiveLine(preview, { tierText: `уровень «${TIER_TITLE[tier]}`, specialtyName })
    : null;
  if (!personaId) {
    return (
      <div style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45 }}>
        Сохраните персону — резолв для «{TIER_TITLE[tier]}» появится здесь.
      </div>
    );
  }
  if (!text) {
    return (
      <div style={{ fontFamily: FONT.sans, fontSize: 11.5, color: C.textMuted, lineHeight: 1.45 }}>
        Резолв для «{TIER_TITLE[tier]}» подгружается…
      </div>
    );
  }
  return (
    <div style={{
      fontFamily: FONT.sans, fontSize: 11.5, color: C.textSecondary, lineHeight: 1.45,
      padding: '4px 9px', borderRadius: R.md,
      background: C.bgPanel, border: `1px solid ${C.borderLight}`,
    }}>
      {text}
    </div>
  );
}
