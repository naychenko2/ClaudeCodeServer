// Мастер персоны студии: девять шагов от «Старта» до «Готово» — и создание, и правка
// существующей персоны. Модуль новый (страницы студии), старый features/personas/
// PersonaWizard остаётся до перевода точек входа.
//
// Черновик — не состояние компонента, а запись в sessionStorage (см. draft.ts): студия
// живёт вкладками, и переход на соседнюю размонтирует мастер. Поэтому все введённые
// поля переживают смену вкладки, а выход при несохранённых правках спрашивает
// подтверждение (макет personas-canvas, «Визуальный контракт»: «При несохранённой
// правке — подтверждение выхода»).
//
// Шаги 5 и 6 — готовые панели студии (умения и проактивность): они сохраняют сами,
// поэтому мастер не пересобирает их API, а встраивает как есть.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CreatePersonaDto, Persona, PersonaContract, PersonaScope, Project, Sphere, UpdatePersonaDto,
} from '../../../types';
import { api } from '../../../lib/api';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { useIsMobile } from '../../../lib/breakpoints';
import { bumpPersonas, usePersonas } from '../../../lib/personas';
import { setFabObstacle } from '../../../lib/ai/fabObstacle';
import { isProjectPersona, isSpherePersona } from '../../../lib/personaZone';
import { Toolbar } from '../../../components/Toolbar';
import { Button, ConfirmDialog } from '../../../components/ui';
import { AGENT_COLORS } from '../../../components/AgentSelector';
import { Stepper } from '../../../features/personas/stepperUi';
import { wizardAccessFields } from '../../../features/personas/personaInheritModel';
import type { PersonaTemplate } from '../../../features/personas/personaTemplates';
import {
  ALL_TOOL_KEYS,
  createDraft,
  DEFAULT_COLOR,
  draftKey,
  hydrateFields,
  type WizardDraftStorage,
  type WizardMethod,
} from './draft';
import { useWizardDraft } from './useWizardDraft';
import { BaseStep } from './steps/BaseStep';
import { CharacterStep } from './steps/CharacterStep';
import { BehaviorStep } from './steps/BehaviorStep';
import { BindingsStep } from './steps/BindingsStep';
import { AutomationStep } from './steps/AutomationStep';
import { AccessStep } from './steps/AccessStep';
import { AppearanceStep } from './steps/AppearanceStep';
import { DoneStep } from './steps/DoneStep';
import { StartStep } from './steps/StartStep';

/** Девять шагов мастера — подписи совпадают с макетом personas-canvas. */
export const WIZARD_STEPS = [
  { n: 1, label: 'Старт' },
  { n: 2, label: 'Основа' },
  { n: 3, label: 'Характер' },
  { n: 4, label: 'Поведение' },
  { n: 5, label: 'Умения' },
  { n: 6, label: 'Проактивность' },
  { n: 7, label: 'Доступ' },
  { n: 8, label: 'Внешность' },
  { n: 9, label: 'Готово' },
] as const;

/** Поля моделей, которых пока нет в типе DTO, но бэкенд их принимает. */
interface TierDto {
  tierStrong?: string;
  tierMedium?: string;
  tierWeak?: string;
  effortStrong?: string;
  effortMedium?: string;
  effortWeak?: string;
}

export interface PersonaWizardProps {
  /** Точка входа: зона новой персоны (в правке берётся из персоны). */
  scope: PersonaScope;
  projectId?: string;
  sphereId?: string;
  projects: Project[];
  spheres?: Sphere[];
  /** Редактируемая персона. Без неё — создание. */
  persona?: Persona | null;
  /** Ширина по умолчанию определяется useIsMobile; пропс — для хоста, знающего лучше. */
  isMobile?: boolean;
  /** Явный ключ черновика: несколько мастеров на странице не конфликтуют. */
  draftKey?: string;
  /** Подмена хранилища (тесты); по умолчанию sessionStorage. */
  draftStorage?: WizardDraftStorage;
  /** Выход из мастера (после подтверждения, если есть несохранённое). */
  onExit: () => void;
  /** Готово: персона создана/сохранена. */
  onDone: (persona: Persona) => void;
  onOpenStudio?: (persona: Persona) => void;
  onStartChat?: (persona: Persona) => void;
}

export function PersonaWizard(props: PersonaWizardProps) {
  const {
    scope, projectId, sphereId, projects, spheres = [], persona: initialPersona,
    isMobile: isMobileProp, draftStorage, onExit, onDone, onOpenStudio, onStartChat,
  } = props;
  const detectedMobile = useIsMobile();
  const isMobile = isMobileProp ?? detectedMobile;

  const storageKey = useMemo(
    () => props.draftKey ?? draftKey({ scope, projectId, sphereId, personaId: initialPersona?.id ?? null }),
    // Ключ фиксирован на точку входа: id созданной по ходу записи в него не входит.
    [props.draftKey, scope, projectId, sphereId, initialPersona?.id],
  );
  const initialDraft = useMemo(
    () => createDraft({ scope, projectId, sphereId, persona: initialPersona }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- персона входит идентификатором: поля поднимает хранилище
    [scope, projectId, sphereId, initialPersona?.id],
  );
  const wd = useWizardDraft({ storageKey, initial: initialDraft, storage: draftStorage });
  const { draft, fields, patchFields, patch, setStep, markSaved, replace, clear } = wd;
  const step = draft.step;

  const [persona, setPersona] = useState<Persona | null>(initialPersona ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exitOpen, setExitOpen] = useState(false);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const allPersonas = usePersonas();
  // Панели шагов 5–6 читают персону из своего снимка; после их мгновенных сохранений
  // берём свежую версию из общего стора, а не протухшую локальную.
  const livePersona = persona ? (allPersonas.find(p => p.id === persona.id) ?? persona) : null;

  // Восстановленный черновик помнит id созданной записи — поднимаем её, иначе шаги 5–8
  // остались бы без персоны. Запись удалена (404) — начинаем создание заново.
  useEffect(() => {
    if (!draft.personaId || persona) return;
    let alive = true;
    api.personas.get(draft.personaId)
      .then(p => { if (alive) setPersona(p); })
      .catch(() => {
        if (alive) replace({ ...draft, personaId: null, createdHere: false });
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- replace стабилен, draft нужен текущий
  }, [draft.personaId, persona]);

  // До создания записи зона живёт в черновике; правка существующей — из самой персоны.
  const wizIsProject = isProjectPersona({ scope: draft.scope });
  const wizIsSphere = isSpherePersona({ scope: draft.scope });
  const effProjectId = draft.projectId || projects[0]?.id || '';
  const accentColor = AGENT_COLORS[fields.color] ?? C.accent;

  // FAB AI-хаба сидит в правом нижнем углу поверх всего — у мастера там кнопки футера.
  // Отдаём футер нижним препятствием тем же каналом, что композер чата.
  useEffect(() => {
    const el = footerRef.current;
    if (step === 9 || !el) return;
    return setFabObstacle(el, 'main', { noRaise: true });
  }, [step]);

  // Закрытие вкладки браузера при несохранённом — штатное подтверждение браузера.
  useEffect(() => {
    if (!draft.dirty || typeof window === 'undefined') return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [draft.dirty]);

  const splitLines = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean);
  const parseDisallowed = (s: string) => Array.from(new Set(s.split(',').map(t => t.trim()).filter(Boolean)));

  function buildContract(): PersonaContract {
    return {
      character: fields.character.trim(),
      tone: fields.tone.trim(),
      mustDo: splitLines(fields.mustDo),
      mustNot: splitLines(fields.mustNot),
      outputFormat: fields.outputFormat.trim(),
      speechExamples: fields.speechExamples.map(s => s.trim()).filter(Boolean),
      instructions: fields.instructions.trim(),
    };
  }

  function buildDto(): CreatePersonaDto & UpdatePersonaDto & TierDto {
    return {
      name: fields.name.trim(),
      role: fields.role.trim() || undefined,
      description: fields.description.trim() || undefined,
      contract: buildContract(),
      systemPrompt: '',
      scope: draft.scope,
      projectId: wizIsProject ? effProjectId : undefined,
      sphereId: wizIsSphere ? draft.sphereId : undefined,
      color: fields.color,
      greeting: fields.greeting.trim() || undefined,
      memoryEnabled: fields.memoryEnabled,
      lightContext: fields.lightContext,
      gender: fields.gender,
      modelTier: fields.modelTier || undefined,
      effort: fields.effort || undefined,
      tierStrong: fields.tierStrong || undefined,
      tierMedium: fields.tierMedium || undefined,
      tierWeak: fields.tierWeak || undefined,
      effortStrong: fields.effortStrong || undefined,
      effortMedium: fields.effortMedium || undefined,
      effortWeak: fields.effortWeak || undefined,
      // Со специальностью и без ручных правок права наследуются (только флаг), иначе — свои
      ...wizardAccessFields(fields.specialty, fields.rightsTouched, {
        tools: fields.tools,
        access: fields.access,
        disallowedTools: fields.access === 'custom' ? parseDisallowed(fields.disallowedText) : [],
      }),
      specialty: fields.specialty,
    };
  }

  function applyTemplate(t: PersonaTemplate) {
    patchFields({
      name: t.namePlaceholder ?? '',
      role: t.role ?? '',
      description: t.description ?? '',
      character: t.contract.character ?? '',
      tone: t.contract.tone ?? '',
      mustDo: (t.contract.mustDo ?? []).join('\n'),
      mustNot: (t.contract.mustNot ?? []).join('\n'),
      outputFormat: t.contract.outputFormat ?? '',
      speechExamples: t.contract.speechExamples ?? [],
      instructions: t.contract.instructions ?? '',
      greeting: t.greeting ?? '',
      color: t.avatarColor ?? DEFAULT_COLOR,
      tools: t.tools ?? ALL_TOOL_KEYS,
      access: t.access ?? 'full',
      rightsTouched: false,
      specialty: t.specialty ?? 'none',
      tierStrong: '',
      tierMedium: t.model ?? '',
      tierWeak: '',
      effortMedium: t.effort ?? '',
    });
    patch({ templateKey: t.key });
  }

  function changeZone(z: { scope: PersonaScope; projectId?: string; sphereId?: string }) {
    const nextProject = z.projectId ?? (isProjectPersona({ scope: z.scope }) ? (draft.projectId || projects[0]?.id || '') : draft.projectId);
    patch({ scope: z.scope, projectId: nextProject, sphereId: z.sphereId ?? '' });
  }

  const canProceedStep1 = draft.method === 'ai'
    ? draft.aiPrompt.trim().length > 0
    : draft.method === 'template' ? !!draft.templateKey : true;
  const canProceedStep2 = fields.name.trim().length > 0
    && !(wizIsProject && !effProjectId)
    && !(wizIsSphere && !draft.sphereId);
  const canProceed = step === 1 ? canProceedStep1 : step === 2 ? canProceedStep2 : true;

  async function goNext() {
    setError(null);
    if (step === 1) {
      if (draft.method === 'ai') {
        if (!draft.aiPrompt.trim()) return;
        setBusy(true);
        try {
          const created = await api.personas.quickCreate({
            prompt: draft.aiPrompt.trim(),
            scope: draft.scope,
            projectId: wizIsProject ? effProjectId : undefined,
            sphereId: wizIsSphere ? draft.sphereId : undefined,
          });
          setPersona(created);
          replace({ ...draft, fields: hydrateFields(created), personaId: created.id, createdHere: true, dirty: false, step: 2 });
          bumpPersonas();
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Не удалось создать персону. Попробуйте ещё раз.');
        } finally {
          setBusy(false);
        }
        return;
      }
      setStep(2);
      return;
    }
    if (step === 2) {
      if (!canProceedStep2) return;
      setBusy(true);
      try {
        const dto = buildDto();
        const creating = !persona;
        const saved = persona ? await api.personas.update(persona.id, dto) : await api.personas.create(dto);
        setPersona(saved);
        markSaved(saved.id, creating ? true : undefined);
        bumpPersonas();
        setStep(3);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Не удалось сохранить персону');
      } finally {
        setBusy(false);
      }
      return;
    }
    if (step === 3 || step === 4 || step === 7 || step === 8) {
      if (persona) {
        setBusy(true);
        try {
          const saved = await api.personas.update(persona.id, buildDto());
          setPersona(saved);
          markSaved(saved.id);
          bumpPersonas();
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Не удалось сохранить персону');
          setBusy(false);
          return;
        }
        setBusy(false);
      }
      setStep(step + 1);
      return;
    }
    // Шаги 5/6 — панели сохраняют каждое действие сами
    setStep(step + 1);
  }

  function goBack() {
    if (step > 1) setStep(step - 1);
  }

  const doExit = useCallback(() => {
    clear();
    onExit();
  }, [clear, onExit]);

  function requestExit() {
    if (draft.dirty || (draft.createdHere && persona)) {
      setExitOpen(true);
      return;
    }
    doExit();
  }

  async function confirmExit() {
    if (draft.createdHere && persona) {
      try {
        await api.personas.remove(persona.id);
        bumpPersonas();
      } catch {
        // даже если удаление черновика не удалось — выходим из мастера
      }
    }
    setExitOpen(false);
    clear();
    onExit();
  }

  function finish() {
    if (!persona) return;
    clear();
    onDone(persona);
  }

  const zoneLabel = wizIsProject
    ? (projects.find(p => p.id === effProjectId)?.name ?? 'Проект')
    : wizIsSphere
      ? (spheres.find(x => x.id === draft.sphereId)?.name ?? 'Сфера')
      : 'Глобальная';

  const title = initialPersona ? 'Изменить персону' : 'Новая персона';
  const exitIsDanger = !!persona && draft.createdHere;

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <Toolbar isMobile={isMobile} style={{ borderLeft: `3px solid ${accentColor}` }}>
        <div style={{ flex: 1, minWidth: 0, fontFamily: FONT.serif, fontSize: FS.lg, fontWeight: 600, color: C.textHeading, letterSpacing: '-0.01em' }}>
          {title}
        </div>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, whiteSpace: 'nowrap' }}>
          {step} из 9 · {WIZARD_STEPS[step - 1].label}
        </span>
      </Toolbar>
      <div style={{ flex: 'none', height: 2, background: `${accentColor}55` }} />

      <div style={{ flex: 'none', padding: isMobile ? `${SP.sm}px ${SP.lg}px 0` : `${SP.md}px ${SP.xl}px 0`, overflowX: 'auto' }}>
        <Stepper step={step} accent={accentColor} steps={WIZARD_STEPS.map(s => ({ n: s.n, label: s.label }))} onStep={setStep} />
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        <div style={{
          maxWidth: 620, margin: '0 auto', boxSizing: 'border-box',
          padding: isMobile ? `${SP.lg}px ${SP.lg}px ${SP.xxl}px` : `${SP.xl}px ${SP.xl}px ${SP.xxxl}px`,
          display: 'flex', flexDirection: 'column', gap: SP.xl, fontFamily: FONT.sans,
        }}>
          {step === 1 && (
            <StartStep
              method={draft.method}
              aiPrompt={draft.aiPrompt}
              templateKey={draft.templateKey}
              scope={draft.scope}
              projectId={effProjectId}
              sphereId={draft.sphereId}
              projects={projects}
              spheres={spheres}
              isMobile={isMobile}
              onMethod={(method: WizardMethod) => patch({ method })}
              onAiPrompt={aiPrompt => patch({ aiPrompt })}
              onTemplate={applyTemplate}
              onZone={changeZone}
            />
          )}
          {step === 2 && (
            <BaseStep
              fields={fields}
              isMobile={isMobile}
              prefilled={draft.method === 'ai' && !!persona}
              onPatch={patchFields}
            />
          )}
          {step === 3 && <CharacterStep fields={fields} isMobile={isMobile} onPatch={patchFields} />}
          {step === 4 && <BehaviorStep fields={fields} isMobile={isMobile} onPatch={patchFields} />}
          {step === 5 && (livePersona
            ? <BindingsStep persona={livePersona} projects={projects} accent={accentColor} isMobile={isMobile} />
            : <MissingPersona />)}
          {step === 6 && (livePersona
            ? <AutomationStep persona={livePersona} projects={projects} accent={accentColor} isMobile={isMobile} />
            : <MissingPersona />)}
          {step === 7 && (
            <AccessStep
              fields={fields}
              persona={persona}
              isMobile={isMobile}
              onPatch={patchFields}
              onConfigureTools={() => setStep(5)}
            />
          )}
          {step === 8 && (
            <AppearanceStep
              fields={fields}
              persona={persona}
              isMobile={isMobile}
              onPatch={patchFields}
              onPersona={setPersona}
            />
          )}
          {step === 9 && (persona
            ? <DoneStep persona={persona} fields={fields} zoneLabel={zoneLabel} onOpenStudio={onOpenStudio} onStartChat={onStartChat} />
            : <MissingPersona />)}

          {error && (
            <div role="alert" style={{ fontFamily: FONT.sans, fontSize: FS.sm, color: C.dangerText }}>{error}</div>
          )}
        </div>
      </div>

      <div ref={footerRef} style={{
        flex: 'none', padding: isMobile ? `${SP.sm}px ${SP.lg}px` : `${SP.md}px ${SP.xl}px`,
        background: C.bgPanel, borderTop: `1px solid ${C.border}`,
      }}>
        <div style={{ maxWidth: 620, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.sm }}>
          {step < 9
            ? <Button variant="ghost" size="sm" onClick={requestExit} disabled={busy}>Отмена</Button>
            : <span />}
          <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
            {step > 1 && step < 9 && (
              <Button variant="ghost" size="sm" onClick={goBack} disabled={busy}>Назад</Button>
            )}
            {step < 9 ? (
              <Button variant="primary" size="sm" loading={busy} disabled={!canProceed || busy} onClick={() => void goNext()}>
                {busy
                  ? 'Сохраняю…'
                  : step === 1 && draft.method === 'ai' ? '✨ Сгенерировать и продолжить' : 'Далее'}
              </Button>
            ) : (
              <Button variant="primary" size="sm" disabled={!persona} onClick={finish}>Готово</Button>
            )}
          </div>
        </div>
      </div>

      {exitOpen && (
        <ConfirmDialog
          title={exitIsDanger ? 'Выйти из мастера?' : 'Выйти без сохранения?'}
          subtitle={exitIsDanger
            ? 'Черновик персоны будет удалён — в списке она не останется.'
            : 'Введённые изменения не сохранятся.'}
          confirmLabel="Выйти"
          confirmVariant={exitIsDanger ? 'danger' : 'primary'}
          cancelLabel="Остаться"
          onConfirm={() => void confirmExit()}
          onCancel={() => setExitOpen(false)}
        />
      )}
    </div>
  );
}

// Шаги 5–8 без персоны: черновик подняли, а запись ещё не подъехала (или её удалили).
function MissingPersona() {
  return (
    <div style={{ border: `1px dashed ${C.dashed}`, borderRadius: R.lg, padding: SP.xl, textAlign: 'center', fontFamily: FONT.sans, fontSize: FS.base, color: C.textMuted }}>
      Запись персоны ещё не готова — вернитесь на шаг «Основа» и сохраните имя.
    </div>
  );
}
