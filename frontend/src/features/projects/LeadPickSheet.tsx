// Шторка «Руководитель проекта» (В4, screens-onboarding.md `lead`): четыре пути
// назначения руководителя — по порядку спеки: познакомиться (создать нового),
// под ключ по типу, выбрать из команды, не нужно.
//
// «Под ключ по типу» — вариант В2 разбора Александра (эндпоинт
// POST /api/onboarding/project/{id}/quick ещё не реализован), поэтому строка
// показана как в макете (чипы без предвыбора), но неактивна с подписью «Скоро».
// «Не нужно» — серверный отказ каркаса (presetKey='none'), а не локальный флаг.
//
// Гонка двух быстрых выборов (конкурентность В4): номер запроса (reqRef) —
// поздний ответ устаревшего выбора отбрасывается, финал один: последний.
// Ошибка назначения — шторка остаётся открыта, тост-ошибка.

import { useRef, useState } from 'react';
import { LayoutTemplate, Sparkles, UserRoundX, Users } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { MobileSheet } from '../../components/ui/MobileSheet';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { api } from '../../lib/api';
import { showToast } from '../../lib/toast';
import { usePersonas, personaLabel } from '../../lib/personas';
import { isProjectTeam } from '../../lib/personaZone';
import { PersonaAvatar } from '../personas/PersonaAvatar';
import type { Persona } from '../../types';

interface LeadPickSheetProps {
  projectId: string;
  onClose: () => void;
  // «Познакомиться» — запустить интервью проекта (онбординг, OPEN_INTRO_EVENT)
  onMeet: () => void;
  // «Не нужно» — серверный отказ (presetKey='none'); карточка гаснет перечитыванием
  onDecline: () => void;
}

export function LeadPickSheet({ projectId, onClose, onMeet, onDecline }: LeadPickSheetProps) {
  const personas = usePersonas();
  const team = personas.filter(p => isProjectTeam(p, projectId));
  const [teamOpen, setTeamOpen] = useState(false);
  // Номер запроса назначения: растёт на каждый выбор; ответ живёт, пока номер не сменился
  const reqRef = useRef(0);

  const handlePick = (p: Persona) => {
    const n = ++reqRef.current;
    api.personas.makeDefault(p.id)
      .then(() => {
        // Поздний ответ устаревшего выбора отбрасываем номером: финал один — последний
        if (n !== reqRef.current) return;
        showToast('Команда', `«${personaLabel(p)}» — теперь руководитель проекта.`);
        onClose();
      })
      .catch(e => {
        if (n !== reqRef.current) return;
        showToast('Команда', e instanceof Error ? e.message : 'Не удалось назначить руководителя проекта.', 'error');
        // Шторка остаётся открыта — человек может выбрать снова
      });
  };

  const handleDecline = () => {
    // «Не нужно — пусть ведёт ассистент»: серверный отказ каркаса (presetKey='none')
    api.projects.applyPreset(projectId, 'none')
      .then(() => onDecline())
      .catch(e => {
        showToast('Проект', e instanceof Error ? e.message : 'Не удалось сохранить отказ.', 'error');
      });
  };

  return (
    <MobileSheet onClose={onClose} title="Руководитель проекта" defaultHeight="full">
      <div style={bodyStyle}>
        <div style={introStyle}>
          Руководитель проекта — персона по умолчанию для чатов этого проекта.
          Можно назначить сейчас или вернуться к этому позже.
        </div>

        {/* Путь 1. Познакомиться с проектом (создать нового) */}
        <button type="button" style={rowStyle} data-testid="lead-path" onClick={onMeet}>
          <span style={iconBox}><Sparkles size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent }} /></span>
          <span style={rowTextCol}>
            <span style={rowTitle}>Познакомиться с проектом</span>
            <span style={rowDesc}>Короткое интервью: тип, суть, каркас папок, команда и руководитель. Около пяти минут.</span>
          </span>
        </button>

        {/* Путь 2. Под ключ по типу — неактивна «Скоро» (эндпоинт В2 не реализован).
            Чипы — короткие имена пресетов из ProjectPresetOffer.PRESETS (docs/dev/personal);
            когда В2-эндпоинт появится, чипы станут кликабельными и пошлют его ключ. */}
        <div style={{ ...rowStyle, opacity: 0.55 }} data-testid="lead-path" aria-disabled="true">
          <span style={iconBox}><LayoutTemplate size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.textMuted }} /></span>
          <span style={rowTextCol}>
            <span style={rowTitle}>Под ключ по типу</span>
            <span style={chipRow}>
              <span style={chipStyle}>Документы</span>
              <span style={chipStyle}>Разработка</span>
              <span style={chipStyle}>Личное дело</span>
            </span>
          </span>
          <span style={soonStyle}>Скоро</span>
        </div>

        {/* Путь 3. Выбрать из команды (выбор из персон) */}
        <button type="button" style={rowStyle} data-testid="lead-path" onClick={() => setTeamOpen(o => !o)}>
          <span style={iconBox}><Users size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.textSecondary }} /></span>
          <span style={rowTextCol}>
            <span style={rowTitle}>Выбрать из команды</span>
            <span style={rowDesc}>Назначить руководителем существующую персону команды проекта.</span>
          </span>
        </button>
        {teamOpen && (
          team.length === 0
            ? <div style={emptyStyle}>В команде проекта пока нет персон — пригласите их в раздел «Команда».</div>
            : team.map(p => (
              <button key={p.id} type="button" style={rowStyle} data-testid="lead-pick-row" onClick={() => handlePick(p)}>
                <PersonaAvatar persona={p} size={32} />
                <span style={rowTitle}>{personaLabel(p)}</span>
              </button>
            ))
        )}

        {/* Путь 4. Не нужно — пусть ведёт ассистент (без руководителя) */}
        <button type="button" style={rowStyle} data-testid="lead-path" onClick={handleDecline}>
          <span style={iconBox}><UserRoundX size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.textMuted }} /></span>
          <span style={rowTextCol}>
            <span style={rowTitle}>Не нужно — пусть ведёт ассистент</span>
            <span style={rowDesc}>Проект будет вести личный ассистент, руководитель не назначается.</span>
          </span>
        </button>
      </div>
    </MobileSheet>
  );
}

// Строки 56 (primitives.md): цель не меньше 56, иконка слева, текст в две строки.
const bodyStyle: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: SP.sm,
  padding: `${SP.sm}px ${SP.lg}px ${SP.xl}px`,
};
const introStyle: React.CSSProperties = {
  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5, marginBottom: SP.xs,
};
const rowStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: SP.md, width: '100%', textAlign: 'left',
  minHeight: 56, boxSizing: 'border-box',
  background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
  padding: '10px 12px', cursor: 'pointer', fontFamily: FONT.sans,
};
const iconBox: React.CSSProperties = {
  width: 36, height: 36, flexShrink: 0, borderRadius: R.md, background: C.bgInset,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
};
const rowTextCol: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0,
};
const rowTitle: React.CSSProperties = {
  fontSize: FS.base, fontWeight: 600, color: C.textHeading,
  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};
const rowDesc: React.CSSProperties = {
  fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4,
};
const chipRow: React.CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: SP.xs, marginTop: 2,
};
const chipStyle: React.CSSProperties = {
  fontSize: FS.xs, color: C.textSecondary, background: C.bgInset,
  border: `1px solid ${C.borderLight}`, borderRadius: R.pill, padding: '2px 8px',
};
const soonStyle: React.CSSProperties = {
  fontSize: FS.xs, fontWeight: 600, color: C.textMuted, flexShrink: 0,
  border: `1px solid ${C.borderLight}`, borderRadius: R.pill, padding: '2px 8px',
};
const emptyStyle: React.CSSProperties = {
  fontSize: FS.sm, color: C.textMuted, lineHeight: 1.5, padding: `${SP.sm}px 4px`,
};