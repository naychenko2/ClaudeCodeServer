// Админ-форма специальности-данных (F2b): создание и правка записи реестра
// api/specialties/custom. Удаление живёт в списке ролей (SpecialtyListView): там
// подтверждение и разбор 409 «используют N персон».
//
// Поля — разрез v2 §2: ключ (только при создании), название 1–60, описание ≤200,
// база поведения (встроенная специальность ≠ «Не задана»), значок и цвет из белых
// списков, контракт роли, секции промпта, типовые умения. Редактор контракта —
// общий ContractSlotsEditor с формой персоны, второй копии нет.
//
// Клиентская валидация повторяет серверную по ключу/подписи/базе/значку/цвету и не
// заменяет её: текст отказа 400/409 с бэка показывается как есть.
// Валидация и сборка payload вынесены чистыми функциями — их проверяет
// SpecialtyCustomForm.test.tsx без DOM.

import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Badge, Button, ConfirmDialog, Field, FieldLabel, PillSwitch, Select, TextField, Toggle } from '../../components/ui';
import { Toolbar, ToolbarIconButton } from '../../components/Toolbar';
import { GlyphIcon } from '../../lib/projectGlyphs';
import { AGENT_COLORS } from '../../components/AgentSelector';
import { RoleBindingsBlock } from '../../components/specialties/RoleBindingsBlock';
import { C, FONT, FS, R } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { useIsMobile } from '../../lib/breakpoints';
import { api } from '../../lib/api';
import {
  getPromptSectionsCatalog, loadPromptSectionsCatalog, reloadSpecialties,
  sectionsOf,
} from '../../lib/specialties';
import type {
  PersonaContract, SpecialtyCatalogEntry, SpecialtyDefaultBinding,
  SpecialtyDefinitionRequest, SpecialtyPromptSection, SpecialtyPromptSectionMeta,
  SpecialtyPromptSectionsCatalog,
} from '../../types';
import { ContractSlotsEditor, type ContractSlotId, type ContractSlotsValue } from './ContractSlotsEditor';
import { BINDING_TYPE_META, MODE_LABEL } from './bindingMeta';

// Ключ записи — тот же шаблон, что SpecialtyRegistryStore.KeyPattern на бэке.
export const SPECIALTY_KEY_RE = /^[a-z][a-zA-Z0-9]{2,47}$/;
// Ключи, занятые маршрутами раздела: #/specialties/new — создание, «any» — служебная
// «Любая специальность» в настройках.
export const RESERVED_SPECIALTY_KEYS = ['new', 'any'];
// Значки записей реестра, разрешённые сверх значков встроенных специальностей
// (SpecialtyCatalog.RegistryIcons): их нет в каталоге-списке, пока нет записей.
export const REGISTRY_EXTRA_ICONS = ['scan-search', 'search-check'];

// Запасной список значков, если каталог ещё не пришёл: встроенные значки каталога
// (SpecialtyCatalog.All) плюс разрешённые записям. Проверка валидации от каталога
// не зависит — «мусор» из формы не уедет даже на холодном экране.
const FALLBACK_BUILTIN_ICONS = [
  'chart-line', 'list-checks', 'shield', 'hammer', 'notebook-pen', 'share-2',
  'graduation-cap', 'palette', 'lightbulb', 'book-open', 'flask-conical', 'server',
  'monitor-smartphone', 'package',
];

const FALLBACK_SECTIONS: SpecialtyPromptSectionMeta[] = [
  { id: 'history', label: 'История решений', description: 'Сценарии «когда и как смотреть досье» (dossier_lookup / dossier_get).' },
  { id: 'codeGraph', label: 'Навигация по коду', description: 'Сценарии навигации: codegraph (типы и связность), Grep (текст).' },
  { id: 'processes', label: 'Процессы роли (DoD)', description: 'Что сделать перед сдачей результата (сборка/тесты/lint) и куда его складывать.' },
  { id: 'roleRules', label: 'Правила роли', description: 'Профессиональные рамки специальности, не привязанные к инструментам.' },
];

export interface SpecialtySectionDraft {
  // own=false — «как у базы», enabled в этом случае не пишется
  own: boolean;
  enabled: boolean;
}

export interface SpecialtyDraft {
  key: string;
  label: string;
  description: string;
  base: string;
  icon: string;
  color: string;
  contract: ContractSlotsValue;
  sections: Record<string, SpecialtySectionDraft>;
  bindingsMode: 'base' | 'own';
  bindings: SpecialtyDefaultBinding[];
}

export interface SpecialtyFormErrors {
  key?: string;
  label?: string;
  description?: string;
  base?: string;
  icon?: string;
  color?: string;
}

export const EMPTY_CONTRACT: ContractSlotsValue = {
  character: '', tone: '', mustDo: '', mustNot: '',
  outputFormat: '', speechExamples: [], instructions: '',
};

// «Строка = пункт» ↔ массив правил контракта.
export function parseLines(s: string): string[] {
  return s.split('\n').map(t => t.trim()).filter(Boolean);
}

function contractOfEntry(contract: PersonaContract | null | undefined): ContractSlotsValue {
  return {
    character: contract?.character ?? '',
    tone: contract?.tone ?? '',
    mustDo: (contract?.mustDo ?? []).join('\n'),
    mustNot: (contract?.mustNot ?? []).join('\n'),
    outputFormat: contract?.outputFormat ?? '',
    speechExamples: (contract?.speechExamples ?? []).slice(0, 3),
    instructions: contract?.instructions ?? '',
  };
}

function contractToPayload(value: ContractSlotsValue): PersonaContract {
  return {
    character: value.character.trim(),
    tone: value.tone.trim(),
    mustDo: parseLines(value.mustDo),
    mustNot: parseLines(value.mustNot),
    outputFormat: value.outputFormat.trim(),
    speechExamples: value.speechExamples.map(s => s.trim()).filter(Boolean).slice(0, 3),
    instructions: value.instructions.trim(),
  };
}

export function isContractEmpty(value: ContractSlotsValue): boolean {
  return !value.character.trim() && !value.tone.trim() && !value.mustDo.trim()
    && !value.mustNot.trim() && !value.outputFormat.trim()
    && !value.speechExamples.some(s => s.trim()) && !value.instructions.trim();
}

// Встроенные специальности (не записи реестра) — из них выбирается база поведения.
export function builtinEntries(catalog: SpecialtyCatalogEntry[] | null): SpecialtyCatalogEntry[] {
  return (catalog ?? []).filter(e => !e.custom && e.key !== 'none');
}

export function allowedIconsOf(catalog: SpecialtyCatalogEntry[] | null): string[] {
  const fromCatalog = (catalog ?? [])
    .filter(e => !e.custom && e.icon)
    .map(e => e.icon as string);
  const base = fromCatalog.length > 0 ? fromCatalog : FALLBACK_BUILTIN_ICONS;
  return Array.from(new Set([...base, ...REGISTRY_EXTRA_ICONS]));
}

export function allowedColorsOf(): string[] {
  return Object.keys(AGENT_COLORS);
}

// Русские подписи палитры: ключи AGENT_COLORS («red», «purple») — машинные,
// человеку в aria-label и title они ни о чём не говорят.
const COLOR_LABEL: Record<string, string> = {
  yellow: 'жёлтый', orange: 'оранжевый', blue: 'синий', green: 'зелёный',
  purple: 'фиолетовый', red: 'красный', brown: 'коричневый', cyan: 'бирюзовый', pink: 'розовый',
};

function defaultBase(catalog: SpecialtyCatalogEntry[] | null): string {
  const builtins = builtinEntries(catalog);
  return builtins.find(e => e.key === 'reviewer')?.key ?? builtins[0]?.key ?? '';
}

export function emptyDraft(catalog: SpecialtyCatalogEntry[] | null): SpecialtyDraft {
  const base = defaultBase(catalog);
  const baseEntry = builtinEntries(catalog).find(e => e.key === base);
  return {
    key: '', label: '', description: '',
    base,
    icon: baseEntry?.icon ?? 'shield',
    color: baseEntry?.color ?? 'red',
    contract: { ...EMPTY_CONTRACT },
    sections: {},
    bindingsMode: 'base',
    bindings: [],
  };
}

// Черновик из записи каталога (правка). Секции, которых нет в записи, — «как у базы».
export function draftFromEntry(
  entry: SpecialtyCatalogEntry,
  sectionIds: string[],
): SpecialtyDraft {
  const own = new Map((entry.promptSections ?? []).map(s => [s.id, s]));
  const sections: Record<string, SpecialtySectionDraft> = {};
  for (const id of sectionIds) {
    const s = own.get(id);
    sections[id] = { own: !!s, enabled: s ? !!s.enabled : false };
  }
  return {
    key: entry.key,
    label: entry.label,
    description: entry.description ?? '',
    base: entry.base ?? '',
    icon: entry.icon ?? '',
    color: entry.color ?? '',
    contract: contractOfEntry(entry.contract),
    sections,
    bindingsMode: (entry.defaultBindings?.length ?? 0) > 0 ? 'own' : 'base',
    bindings: entry.defaultBindings ?? [],
  };
}

// Включённость секции «у базы» — из каталога дефолтов кода (GET /specialties/prompt-sections).
export function baseSectionEnabled(
  catalog: SpecialtyPromptSectionsCatalog | null, base: string, id: string,
): boolean {
  return catalog?.specialties?.[base]?.sections?.find(s => s.id === id)?.enabled ?? false;
}

export function baseBindingsOf(
  catalog: SpecialtyPromptSectionsCatalog | null, base: string,
): SpecialtyDefaultBinding[] {
  return catalog?.specialties?.[base]?.defaultBindings ?? [];
}

// Валидация §2. Пустая карта — форма готова к отправке.
export function validateSpecialtyDraft(
  draft: SpecialtyDraft,
  opts: {
    mode: 'create' | 'edit';
    catalog: SpecialtyCatalogEntry[] | null;
    allowedIcons: string[];
    allowedColors: string[];
  },
): SpecialtyFormErrors {
  const errors: SpecialtyFormErrors = {};
  const key = draft.key.trim();
  if (opts.mode === 'create') {
    if (!SPECIALTY_KEY_RE.test(key)) {
      errors.key = 'Ключ: строчная латинская буква в начале, затем 2–47 латинских букв или цифр (3–48 символов).';
    } else if (RESERVED_SPECIALTY_KEYS.includes(key.toLowerCase())) {
      errors.key = `Ключ зарезервирован: ${key}`;
    } else if ((opts.catalog ?? []).some(e => e.key.toLowerCase() === key.toLowerCase())) {
      errors.key = `Ключ уже занят: ${key}`;
    }
  }

  const label = draft.label.trim();
  if (label.length < 1 || label.length > 60) {
    errors.label = 'Название: 1–60 символов.';
  }
  if (draft.description.trim().length > 200) {
    errors.description = 'Описание не длиннее 200 символов.';
  }

  const builtins = builtinEntries(opts.catalog);
  const baseOk = draft.base !== 'none' && draft.base.trim() !== ''
    && (builtins.length === 0 || builtins.some(e => e.key === draft.base));
  if (!baseOk) errors.base = 'База поведения — встроенная специальность, кроме «Не задана».';

  if (!opts.allowedIcons.includes(draft.icon)) {
    errors.icon = 'Выберите значок из списка.';
  }
  if (!opts.allowedColors.includes(draft.color)) {
    errors.color = 'Выберите цвет из палитры.';
  }
  return errors;
}

export function hasErrors(errors: SpecialtyFormErrors): boolean {
  return Object.keys(errors).length > 0;
}

// Тело записи §2. Пустые секции/умения — наследование (null).
export function buildSpecialtyPayload(draft: SpecialtyDraft): SpecialtyDefinitionRequest {
  const promptSections: SpecialtyPromptSection[] = Object.entries(draft.sections)
    .filter(([, s]) => s.own)
    .map(([id, s]) => ({ id, enabled: s.enabled, text: null }));
  return {
    label: draft.label.trim(),
    description: draft.description.trim(),
    base: draft.base,
    icon: draft.icon,
    color: draft.color,
    contract: contractToPayload(draft.contract),
    promptSections: promptSections.length > 0 ? promptSections : null,
    defaultBindings: draft.bindingsMode === 'own' ? draft.bindings : null,
  };
}

// Снимок черновика для dirty-сравнения: один порядок ключей у обоих объектов.
function snapshotOf(draft: SpecialtyDraft): string {
  return JSON.stringify({
    key: draft.key, label: draft.label, description: draft.description,
    base: draft.base, icon: draft.icon, color: draft.color,
    contract: draft.contract,
    sections: Object.keys(draft.sections).sort().map(id => [id, draft.sections[id]!.own, draft.sections[id]!.enabled]),
    bindingsMode: draft.bindingsMode,
    bindings: draft.bindings,
  });
}

export interface SpecialtyCustomFormProps {
  mode: 'create' | 'edit';
  // Запись для правки (custom=true из каталога)
  entry?: SpecialtyCatalogEntry | null;
  catalog: SpecialtyCatalogEntry[] | null;
  promptSectionsCatalog?: SpecialtyPromptSectionsCatalog | null;
  onBack: () => void;
  onSaved: (key: string) => void;
}

const sectionBox: React.CSSProperties = {
  borderTop: `1px solid ${C.borderLight}`, paddingTop: 22,
  display: 'flex', flexDirection: 'column', gap: 14,
};

const hintStyle: React.CSSProperties = {
  fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5,
};

export function SpecialtyCustomForm({
  mode, entry, catalog, promptSectionsCatalog: promptSectionsCatalogProp, onBack, onSaved,
}: SpecialtyCustomFormProps): React.ReactElement {
  const isMobile = useIsMobile();

  const [sectionsCatalog, setSectionsCatalog] = useState<SpecialtyPromptSectionsCatalog | null>(
    promptSectionsCatalogProp ?? getPromptSectionsCatalog(),
  );
  useEffect(() => {
    if (promptSectionsCatalogProp) { setSectionsCatalog(promptSectionsCatalogProp); return; }
    if (getPromptSectionsCatalog()) { setSectionsCatalog(getPromptSectionsCatalog()); return; }
    let cancelled = false;
    void loadPromptSectionsCatalog().then(c => { if (!cancelled && c) setSectionsCatalog(c); });
    return () => { cancelled = true; };
  }, [promptSectionsCatalogProp]);

  const sectionDefs = useMemo<SpecialtyPromptSectionMeta[]>(() => {
    const fromCatalog = sectionsOf(sectionsCatalog);
    return fromCatalog.length > 0 ? fromCatalog : FALLBACK_SECTIONS;
  }, [sectionsCatalog]);

  const [draft, setDraft] = useState<SpecialtyDraft>(() => {
    if (mode === 'edit' && entry) {
      return draftFromEntry(entry, sectionDefs.map(s => s.id));
    }
    return emptyDraft(catalog);
  });
  const [initialSnapshot] = useState(() => snapshotOf(draft));
  const [errors, setErrors] = useState<SpecialtyFormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const allowedIcons = useMemo(() => allowedIconsOf(catalog), [catalog]);
  const allowedColors = useMemo(() => allowedColorsOf(), []);
  const builtins = useMemo(() => builtinEntries(catalog), [catalog]);
  const accent = AGENT_COLORS[draft.color] ?? C.accent;
  // Полупрозрачная полоса — только от hex палитры: у токена-переменной склейка
  // `${C.accent}55` даёт невалидный CSS и полоса исчезает.
  const accentBar = AGENT_COLORS[draft.color] ? `${AGENT_COLORS[draft.color]}55` : C.accentMuted;
  const dirty = snapshotOf(draft) !== initialSnapshot;

  const patch = (p: Partial<SpecialtyDraft>) => setDraft(prev => ({ ...prev, ...p }));

  // Смена базы: значок и цвет подтягиваются от неё, если человек их не трогал
  // (совпадают с дефолтом прежней базы или пусты).
  const changeBase = (nextBase: string) => {
    const prev = builtins.find(e => e.key === draft.base);
    const next = builtins.find(e => e.key === nextBase);
    patch({
      base: nextBase,
      icon: !draft.icon || draft.icon === prev?.icon ? (next?.icon ?? draft.icon) : draft.icon,
      color: !draft.color || draft.color === prev?.color ? (next?.color ?? draft.color) : draft.color,
    });
  };

  const resetSlot = (slot: ContractSlotId) => {
    if (slot === 'speechExamples') {
      patch({ contract: { ...draft.contract, speechExamples: [] } });
    } else {
      patch({ contract: { ...draft.contract, [slot]: '' } });
    }
  };

  const handleCancel = () => {
    if (dirty) { setConfirmCancel(true); return; }
    onBack();
  };

  const handleSave = async () => {
    if (saving) return;
    const nextErrors = validateSpecialtyDraft(draft, { mode, catalog, allowedIcons, allowedColors });
    setErrors(nextErrors);
    if (hasErrors(nextErrors)) return;
    setSaving(true);
    setServerError(null);
    const key = mode === 'edit' ? (entry?.key ?? draft.key) : draft.key.trim();
    const body = buildSpecialtyPayload(draft);
    try {
      if (mode === 'edit') await api.specialties.updateCustom(key, body);
      else await api.specialties.createCustom(key, body);
      reloadSpecialties();
      onSaved(key);
    } catch (e) {
      // Текст отказа сервера — как есть: 400 по подписи/базе/секциям и 409 по ключу
      setServerError(e instanceof Error ? e.message : 'Не удалось сохранить специальность');
    } finally {
      setSaving(false);
    }
  };

  const title = mode === 'edit' ? (draft.label || 'Специальность') : 'Новая специальность';
  const saveLabel = saving ? 'Сохраняю…' : (mode === 'edit' ? 'Сохранить' : 'Создать специальность');

  return (
    <div data-testid="specialty-custom-form">
      <Toolbar isMobile={isMobile} noBorder bg="transparent" style={{ borderLeft: `3px solid ${accent}` }}>
        {/* isMobile=true — бокс 40 и на десктопе: цель не меньше 40 на обеих ширинах */}
        <ToolbarIconButton onClick={handleCancel} title="Назад" isMobile>
          <ChevronLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </ToolbarIconButton>
        <FormAvatar icon={draft.icon} color={draft.color} size={isMobile ? 32 : 40} />
        {!isMobile ? (
          <div style={{ flex: 1, minWidth: 140, display: 'flex', flexDirection: 'column', gap: 1 }}>
            <div style={{
              // Заголовок — textHeading, а не цвет роли: палитровые цвета на тёмной
              // теме не дают контраста 3:1. Цвет роли несут полоса и аватар.
              fontFamily: FONT.serif, fontSize: FS.h1, fontWeight: 600, color: C.textHeading,
              letterSpacing: '-0.01em', lineHeight: 1.25,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{title}</div>
            <div style={{
              fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>ключ: {draft.key || '—'}</div>
          </div>
        ) : (
          <div style={{ flex: 1, minWidth: 0 }} />
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
          <Button variant="ghost" size="md" onClick={handleCancel}>Отмена</Button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            {dirty && !saving && (
              <span title="Есть несохранённые изменения" style={{
                width: 7, height: 7, borderRadius: R.full, background: accent, flexShrink: 0,
              }} />
            )}
            <Button variant="primary" size="md" loading={saving} disabled={saving}
              onClick={() => { void handleSave(); }}>
              {saveLabel}
            </Button>
          </div>
        </div>
      </Toolbar>
      <div style={{ flex: 'none', height: 2, background: accentBar }} />

      {serverError && (
        <div data-testid="specialty-form-error" role="alert" style={{
          margin: isMobile ? '12px 16px 0' : '12px 32px 0',
          fontSize: FS.sm, color: C.dangerText, fontFamily: FONT.sans, lineHeight: 1.5,
          background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
          borderRadius: R.md, padding: '8px 12px',
        }}>{serverError}</div>
      )}

      <div style={{
        maxWidth: 680, margin: '0 auto', boxSizing: 'border-box',
        padding: isMobile ? '18px 16px 32px' : '22px 32px 40px',
      }}>
        <div style={{
          border: `1px solid ${C.border}`, borderRadius: R.xxl, background: C.bgWhite,
          padding: isMobile ? 16 : 20, display: 'flex', flexDirection: 'column', gap: 22,
        }}>
          {/* Hero: значок и название крупным serif-полем */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14 }}>
            <FormAvatar icon={draft.icon} color={draft.color} size={isMobile ? 52 : 64} />
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <FieldLabel>Название</FieldLabel>
              <TextField
                value={draft.label}
                onChange={v => patch({ label: v.slice(0, 60) })}
                placeholder="Например, Локальный ревьюер корректности"
                ariaLabel="Название специальности"
                invalid={!!errors.label}
                style={{ fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600 }}
              />
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span style={{ ...hintStyle, flex: 1 }}>1–60 символов; так специальность увидят в пикере персоны.</span>
                <span style={{ ...hintStyle, fontFamily: FONT.mono }}>{draft.label.length} / 60</span>
              </div>
              {errors.label && <span style={{ fontSize: 11.5, color: C.dangerText }}>{errors.label}</span>}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Badge tone="accent" size="xs">своя</Badge>
                {mode === 'edit' ? (
                  <span style={{ ...hintStyle, fontFamily: FONT.mono }}>{draft.key}</span>
                ) : (
                  <span style={hintStyle}>Запись инстанса: её видят все пользователи.</span>
                )}
              </div>
            </div>
          </div>

          {/* Ключ: при создании вводится, при правке только показывается */}
          <div style={{ borderTop: `1px solid ${C.borderLight}`, paddingTop: 18 }}>
            {mode === 'edit' ? (
              <div style={{ ...hintStyle, display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span>Ключ:</span>
                <span style={{ fontFamily: FONT.mono, color: C.textSecondary }}>{draft.key}</span>
                <Badge tone="neutral" size="xs">не меняется после создания</Badge>
              </div>
            ) : (
              <Field
                label="Ключ"
                hint="Строчная латинская буква в начале, 3–48 символов: латиница и цифры. После создания не меняется — на него ссылаются персоны и настройки."
                error={errors.key}
              >
                <TextField
                  value={draft.key}
                  onChange={v => patch({ key: v.slice(0, 48) })}
                  placeholder="например, localCorrectnessReviewer"
                  mono
                  ariaLabel="Ключ специальности"
                  invalid={!!errors.key}
                />
              </Field>
            )}
          </div>

          {/* Основное: описание, база, значок и цвет */}
          <div style={sectionBox}>
            <Field
              label="Чем занимается"
              hint="Одна строка — что роль делает и чего не делает."
              error={errors.description}
            >
              <TextField
                value={draft.description}
                onChange={v => patch({ description: v.slice(0, 200) })}
                placeholder="Короткая строка для списка специальностей"
                ariaLabel="Чем занимается специальность"
                invalid={!!errors.description}
              />
            </Field>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: -8 }}>
              <span style={{ ...hintStyle, fontFamily: FONT.mono }}>{draft.description.length} / 200</span>
            </div>

            <Field
              label="База поведения"
              hint="Права и инструменты — от базы: шире базы запись не даёт. Секции промпта и умения наследуются от неё; пустой слот контракта просто не задан."
              error={errors.base}
            >
              <Select
                value={draft.base}
                onChange={v => { if (v) changeBase(v); }}
                options={builtins.map(e => ({ value: e.key, label: `${e.label} (${e.key})` }))}
                placeholder="Выберите базу"
                ariaLabel="База поведения"
                isMobile={isMobile}
              />
            </Field>

            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 18 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <FieldLabel>Значок</FieldLabel>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} role="group" aria-label="Значок специальности">
                  {allowedIcons.map(name => {
                    const active = draft.icon === name;
                    return (
                      <button
                        key={name}
                        type="button"
                        onClick={() => patch({ icon: name })}
                        aria-label={`Значок ${name}`}
                        aria-pressed={active}
                        title={name}
                        style={{
                          width: 40, height: 40, borderRadius: R.lg, cursor: 'pointer',
                          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                          background: active ? C.accentLight : C.bgWhite,
                          border: `1px solid ${active ? C.accent : C.border}`,
                          color: active ? C.accent : C.textSecondary,
                        }}
                      >
                        <GlyphIcon name={name} fallback={() => <span style={{ fontSize: 12 }}>?</span>} size={18} />
                      </button>
                    );
                  })}
                </div>
                {errors.icon
                  ? <span style={{ fontSize: 11.5, color: C.dangerText }}>{errors.icon}</span>
                  : <span style={hintStyle}>Из белого списка продукта (lucide).</span>}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <FieldLabel>Цвет</FieldLabel>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }} role="group" aria-label="Цвет специальности">
                  {Object.entries(AGENT_COLORS).map(([key, hex]) => {
                    const active = draft.color === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => patch({ color: key })}
                        aria-label={`Цвет: ${COLOR_LABEL[key] ?? key}`}
                        aria-pressed={active}
                        title={COLOR_LABEL[key] ?? key}
                        style={{
                          // Цель 40×40, сам цветной кружок 26 — палец попадает, вид не грубеет
                          width: 40, height: 40, borderRadius: R.full, cursor: 'pointer',
                          background: 'transparent', border: 'none', padding: 0,
                          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        }}
                      >
                        <span style={{
                          width: 26, height: 26, borderRadius: R.full, background: hex,
                          border: active ? `2px solid ${C.textHeading}` : `2px solid transparent`,
                          boxShadow: active ? `0 0 0 2px ${C.bgWhite} inset` : 'none',
                        }} />
                      </button>
                    );
                  })}
                </div>
                {errors.color
                  ? <span style={{ fontSize: 11.5, color: C.dangerText }}>{errors.color}</span>
                  : <span style={hintStyle}>Из палитры аватаров — обе темы читаемы.</span>}
              </div>
            </div>
          </div>

          {/* Контракт роли — общий редактор формы персоны; пустой слот = «не задан»
              (у встроенных своей базы контракта нет) */}
          <div style={sectionBox}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <FieldLabel>Контракт роли</FieldLabel>
              <Badge tone="neutral" size="xs">6 слотов + регламент</Badge>
            </div>
            <div style={hintStyle}>
              У встроенных специальностей своего контракта нет — пустой слот означает
              «не задан», а не наследование. Персона может переопределить любой слот у себя.
            </div>
            <ContractSlotsEditor
              value={draft.contract}
              onChange={contract => patch({ contract: { ...draft.contract, ...contract } })}
              isMobile={isMobile}
              inherited={slot => {
                const v = draft.contract[slot];
                return Array.isArray(v) ? v.every(s => !s.trim()) : !v.trim();
              }}
              inheritedHint="Не задано"
              emptyStatusLabel="не задано"
              resetSlotLabel="очистить"
              showSlotStatus
              onResetSlot={resetSlot}
              characterMinHeight={isMobile ? 140 : 170}
            />
          </div>

          {/* Секции промпта: «как у базы» → тумблер сразу делает секцию своей */}
          <div style={sectionBox}>
            <FieldLabel>Секции промпта</FieldLabel>
            <div style={hintStyle}>
              Что из инструкций роли попадает в промпт. «Как у базы» — наследование;
              тумблер сразу делает секцию своей.
            </div>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {sectionDefs.map((def, i) => {
                const st = draft.sections[def.id] ?? { own: false, enabled: false };
                const baseDefault = baseSectionEnabled(sectionsCatalog, draft.base, def.id);
                const checked = st.own ? st.enabled : baseDefault;
                return (
                  <div key={def.id} style={{
                    display: 'flex', alignItems: 'center', gap: 12,
                    padding: '11px 0',
                    borderTop: i === 0 ? 'none' : `1px solid ${C.borderLight}`,
                  }}>
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <span style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>
                        {def.label}
                      </span>
                      <span style={hintStyle}>{def.description}</span>
                      {st.own && (
                        <button
                          type="button"
                          onClick={() => patch({
                            sections: { ...draft.sections, [def.id]: { own: false, enabled: false } },
                          })}
                          style={{
                            alignSelf: 'flex-start', background: 'transparent', border: 'none',
                            color: C.accent, cursor: 'pointer', fontSize: 12, fontWeight: 500,
                            fontFamily: FONT.sans, padding: 0, minHeight: 40,
                            display: 'inline-flex', alignItems: 'center',
                          }}
                        >вернуть к базе</button>
                      )}
                    </div>
                    <Badge tone={st.own ? 'info' : 'neutral'} size="xs">
                      {st.own ? 'своё' : 'как у базы'}
                    </Badge>
                    <Toggle
                      checked={checked}
                      onChange={next => patch({
                        sections: { ...draft.sections, [def.id]: { own: true, enabled: next } },
                      })}
                      ariaLabel={def.label}
                      isMobile
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* Типовые умения: «как у базы» (только чтение) или свои */}
          <div style={sectionBox}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <FieldLabel>Типовые умения</FieldLabel>
              <PillSwitch<'base' | 'own'>
                value={draft.bindingsMode}
                onChange={v => patch({ bindingsMode: v })}
                options={[{ value: 'base', label: 'Как у базы' }, { value: 'own', label: 'Свои' }]}
                isMobile
              />
            </div>
            {draft.bindingsMode === 'base' ? (
              baseBindingsOf(sectionsCatalog, draft.base).length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {/* Список базы — простыми карточками с переносом, а не RoleBindingsBlock
                      mode=view: у того строки в nowrap и на 360 текст обрезается. */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {baseBindingsOf(sectionsCatalog, draft.base).map((b, i) => (
                      <div key={`${b.type}-${i}`} style={{
                        border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
                        background: C.bgPanel, padding: '9px 12px',
                        display: 'flex', flexDirection: 'column', gap: 3,
                      }}>
                        <span style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                          <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, color: C.textHeading }}>
                            {BINDING_TYPE_META[b.type]?.name ?? b.type}
                            {b.type === 'skill' && b.skillName ? ` «${b.skillName}»` : ''}
                          </span>
                          <Badge tone="neutral" size="xs">{MODE_LABEL[b.mode] ?? b.mode}</Badge>
                        </span>
                        {b.condition && (
                          <span style={{ ...hintStyle, overflowWrap: 'anywhere' }}>{b.condition}</span>
                        )}
                      </div>
                    ))}
                  </div>
                  <span style={hintStyle}>
                    Это умения базы. Набор записи сохраняется в её карточке; материализация
                    у новых персон — отдельный шаг и этим экраном не выполняется.
                  </span>
                </div>
              ) : (
                <span style={hintStyle}>У базы нет своих типовых умений.</span>
              )
            ) : (
              <RoleBindingsBlock
                roleKey={draft.key || 'custom'}
                bindings={draft.bindings}
                mode="edit"
                accent={accent}
                onChange={v => patch({ bindings: v })}
                showTitle={false}
              />
            )}
          </div>

          <div style={{
            fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans, lineHeight: 1.5,
            background: C.bgPanel, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
            padding: '9px 12px',
          }}>
            Изменения видит весь инстанс: контракт и секции попадут в промпт каждой персоны
            этой специальности. Права и инструменты остаются от базы.
          </div>

        </div>
      </div>

      {confirmCancel && (
        <ConfirmDialog
          title="Закрыть без сохранения?"
          subtitle="В форме есть несохранённые изменения. Если закрыть сейчас, они пропадут."
          confirmLabel="Не сохранять"
          cancelLabel="Продолжить редактирование"
          confirmVariant="danger"
          onConfirm={() => { setConfirmCancel(false); onBack(); }}
          onCancel={() => setConfirmCancel(false)}
        />
      )}
    </div>
  );
}

// Значок формы: рисуем сами по icon/color черновика — RoleAvatar берёт значок из
// записи каталога, а при создании записи её ещё нет.
function FormAvatar({ icon, color, size }: {
  icon: string; color: string; size: number;
}): React.ReactElement {
  const bg = AGENT_COLORS[color] ?? AGENT_COLORS.brown;
  // onDark не темнеет в тёмной теме; на жёлтом он всё равно светлый (2.2:1) —
  // там берём тёмный textHeading.
  const fg = color === 'yellow' ? C.textHeading : C.onDark;
  return (
    <span style={{
      flex: 'none', width: size, height: size, borderRadius: R.full,
      background: bg, color: fg,
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <GlyphIcon name={icon || 'circle'} fallback={() => <span style={{ fontSize: Math.round(size * 0.3) }}>?</span>}
        size={Math.round(size * 0.55)} />
    </span>
  );
}
