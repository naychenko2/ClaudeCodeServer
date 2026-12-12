// Шаг 1 «Старт»: способ начать (с нуля, из шаблона, по описанию) и зона персоны.
// Зона по умолчанию приходит от точки входа (открыли из глобальных — глобальная,
// из проекта — проектная), но остаётся сменяемой: штатный PersonaZoneSelect не
// заменяем (coverage.md, «Область»).

import { useEffect, useState } from 'react';
import type { PantheonTemplate, PersonaScope, Project, Sphere } from '../../../../types';
import { api } from '../../../../lib/api';
import { C, FONT, FS, R, SP } from '../../../../lib/design';
import { useFeature, FLAGS } from '../../../../lib/featureFlags';
import { useSpheres } from '../../../../lib/useSpheres';
import { isProjectPersona } from '../../../../lib/personaZone';
import { PillSwitch } from '../../../../components/Toolbar';
import { Field, FieldLabel, Select, TextArea } from '../../../../components/ui';
import { PersonaZoneSelect } from '../../../../features/personas/PersonaZoneSelect';
import { PERSONA_TEMPLATES, type PersonaTemplate } from '../../../../features/personas/personaTemplates';
import type { WizardMethod } from '../draft';

interface StartStepProps {
  method: WizardMethod;
  aiPrompt: string;
  templateKey: string | null;
  scope: PersonaScope;
  projectId: string;
  sphereId: string;
  projects: Project[];
  spheres: Sphere[];
  isMobile: boolean;
  onMethod: (method: WizardMethod) => void;
  onAiPrompt: (value: string) => void;
  onTemplate: (template: PersonaTemplate) => void;
  onZone: (zone: { scope: PersonaScope; projectId?: string; sphereId?: string }) => void;
}

const METHODS: { value: WizardMethod; emoji: string; title: string; desc: string }[] = [
  { value: 'blank', emoji: '✎', title: 'С нуля', desc: 'Пустые поля — настроите всё сами на следующих шагах' },
  { value: 'template', emoji: '🗂', title: 'Из шаблона', desc: 'Готовая роль с выверенным характером' },
  { value: 'ai', emoji: '✨', title: 'По описанию', desc: 'ИИ придумает роль, характер, приветствие и подберёт фото' },
];

export function StartStep(p: StartStepProps) {
  const [omoTemplates, setOmoTemplates] = useState<PantheonTemplate[] | null>(null);
  useEffect(() => {
    let alive = true;
    api.personas.pantheon()
      .then(r => { if (alive) setOmoTemplates(r.templates); })
      .catch(() => { if (alive) setOmoTemplates([]); });
    return () => { alive = false; };
  }, []);

  const spheresOn = useFeature(FLAGS.spheres);
  const sphereList = useSpheres(spheresOn);
  const templates: PersonaTemplate[] = [
    ...PERSONA_TEMPLATES,
    ...(omoTemplates ?? []).map(pantheonToTemplate),
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xl }}>
      <StepHead
        title="С чего начнём?"
        subtitle="Выберите, как удобнее. Дальше в любом случае сможете поправить всё по шагам."
      />

      <div style={{ display: 'grid', gridTemplateColumns: p.isMobile ? '1fr' : 'repeat(3, 1fr)', gap: SP.sm }}>
        {METHODS.map(m => (
          <MethodCard
            key={m.value}
            active={p.method === m.value}
            emoji={m.emoji}
            title={m.title}
            desc={m.desc}
            onClick={() => p.onMethod(m.value)}
          />
        ))}
      </div>

      {p.method === 'ai' && (
        <Field label="Описание" hint="Кто это и чем будет заниматься">
          <TextArea
            value={p.aiPrompt}
            onChange={p.onAiPrompt}
            autoGrow
            minHeight={110}
            voice
            isMobile={p.isMobile}
            placeholder="Опишите, кто это и чем будет заниматься… Например: «Личный тренер по бегу: мотивирует, составляет планы тренировок»"
          />
        </Field>
      )}

      {p.method === 'template' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
          <FieldLabel>Шаблон</FieldLabel>
          <div style={{ display: 'grid', gridTemplateColumns: p.isMobile ? '1fr' : '1fr 1fr', gap: SP.sm }}>
            {templates.map(t => (
              <button
                key={t.key}
                type="button"
                onClick={() => p.onTemplate(t)}
                aria-pressed={p.templateKey === t.key}
                style={{
                  display: 'flex', alignItems: 'center', gap: SP.md, textAlign: 'left', minWidth: 0,
                  background: p.templateKey === t.key ? C.accentLight : C.bgWhite,
                  border: `1px solid ${p.templateKey === t.key ? C.accent : C.border}`,
                  borderRadius: R.xl, padding: `${SP.md}px ${SP.md}px`, cursor: 'pointer', fontFamily: FONT.sans,
                }}
              >
                <span style={{
                  width: 36, height: 36, borderRadius: R.full, flexShrink: 0, background: C.accentMuted,
                  color: C.accent, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: FS.md, fontWeight: 600,
                }}>
                  {t.role.slice(0, 1)}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>{t.role}</span>
                  <span style={{ display: 'block', fontFamily: FONT.sans, fontSize: FS.sm, color: C.textMuted, marginTop: SP.xxs, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.description}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div style={{ borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.lg, display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        <FieldLabel>Зона</FieldLabel>
        {spheresOn ? (
          <PersonaZoneSelect
            value={{ scope: p.scope, projectId: p.projectId, sphereId: p.sphereId }}
            onChange={z => p.onZone(z)}
            projects={p.projects}
            spheres={sphereList.length > 0 ? sphereList : p.spheres}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
            <PillSwitch<PersonaScope>
              value={p.scope}
              onChange={scope => p.onZone({ scope, projectId: p.projectId, sphereId: p.sphereId })}
              options={[{ value: 'global', label: 'Глобальная' }, { value: 'project', label: 'Проект' }]}
            />
            {isProjectPersona({ scope: p.scope }) && (
              <Select
                value={p.projectId}
                onChange={v => p.onZone({ scope: p.scope, projectId: v, sphereId: p.sphereId })}
                options={p.projects.map(proj => ({ value: proj.id, label: proj.name }))}
                placeholder={p.projects.length === 0 ? '— нет доступных проектов —' : undefined}
                ariaLabel="Проект"
                isMobile={p.isMobile}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Маппинг шаблона пантеона (API) в PersonaTemplate — карточка и предзаполнение. */
function pantheonToTemplate(t: PantheonTemplate): PersonaTemplate {
  return {
    key: t.key,
    role: t.role,
    namePlaceholder: t.name,
    description: t.description,
    contract: t.contract,
    greeting: t.greeting,
    avatarColor: t.color,
    tools: t.tools ?? undefined,
    access: t.access,
    model: t.model,
    effort: t.effort,
    specialty: t.specialty,
  };
}

export function StepHead({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div>
      <div style={{ fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 600, color: C.textHeading, letterSpacing: '-0.01em' }}>{title}</div>
      <div style={{ marginTop: SP.xs, fontFamily: FONT.sans, fontSize: FS.base, color: C.textMuted, lineHeight: 1.5 }}>{subtitle}</div>
    </div>
  );
}

function MethodCard({ active, emoji, title, desc, onClick }: {
  active: boolean; emoji: string; title: string; desc: string; onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      style={{
        display: 'flex', flexDirection: 'column', gap: SP.xs, textAlign: 'left',
        background: active ? C.accentLight : C.bgWhite,
        border: `1.5px solid ${active ? C.accent : C.border}`,
        borderRadius: R.xl, padding: `${SP.md}px ${SP.md}px`, cursor: 'pointer', fontFamily: FONT.sans,
      }}
    >
      <span style={{ fontSize: FS.lg }}>{emoji}</span>
      <span style={{ fontSize: FS.base, fontWeight: 700, color: C.textHeading }}>{title}</span>
      <span style={{ fontSize: FS.sm, color: C.textMuted, lineHeight: 1.4 }}>{desc}</span>
    </button>
  );
}
