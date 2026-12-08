// Строка-итог «Проект готов к работе» (Ф2): показывается ОДИН раз после быстрого
// прохода знакомства. Тексты — docs/mockups/onboarding-quick-pass-proposal.md:166-168,
// вёрстка — по макету onboarding-quick-pass-v1.html (.done).
//
// Условие показа: project.introCompletedVia === 'quick' И нет ключа localStorage
// `cc_project_intro_done_seen:{id}` — «Закрыть» (крестик) ключ пишет, строка уходит
// и при следующих заходах не возвращается. role="status" — скринридер озвучит появление.
// Имя руководителя добирается точечным запросом персоны (в DTO проекта только id);
// при недоступном API строка всё равно покажется, без имени.
//
// Мобила (proposal.md:215): одна строка текста + крестик 40×40, без «Открыть команду»
// (команда на мобиле — во вкладке проекта).

import { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import { C, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button } from '../../components/ui';
import { api } from '../../lib/api';
import { presetTitle } from '../onboarding/ProjectPresetOffer';
import type { Project } from './types';

// Ключ «итог видел» — единственный локальный ключ итога (префикс «cc_» — общий
// канон локальных ключей, см. lib/workspaceState и ProjectIntroCard)
const seenKey = (projectId: string) => `cc_project_intro_done_seen:${projectId}`;

const readSeen = (projectId: string): boolean => {
  try { return localStorage.getItem(seenKey(projectId)) === '1'; } catch { return false; }
};

interface Props {
  project: Project;
  isMobile: boolean;
  // «Открыть команду» — WorkspacePage переключает левую вкладку на «Команда»
  onOpenTeam?: () => void;
}

export function IntroDoneStrip({ project, isMobile, onOpenTeam }: Props) {
  // «Закрыть» в этом монтировании — дальше ключ в localStorage всё равно спрячет строку
  const [dismissed, setDismissed] = useState(false);
  const [leadName, setLeadName] = useState<string | null>(null);

  const visible = project.introCompletedVia === 'quick' && !dismissed && !readSeen(project.id);

  // Имя руководителя: в DTO только id — добираем персоной. Ошибку глотаем:
  // строка-итог важнее имени, покажется без него.
  useEffect(() => {
    if (!visible || !project.defaultPersonaId) return;
    let cancelled = false;
    api.personas.get(project.defaultPersonaId)
      .then(p => { if (!cancelled) setLeadName(p.name); })
      .catch(() => { /* имя не критично */ });
    return () => { cancelled = true; };
  }, [visible, project.defaultPersonaId]);

  if (!visible) return null;

  // Каркас: 'none'/null/'pending' → presetTitle null → части про папки нет
  const preset = presetTitle(project.presetKey);

  const close = () => {
    try { localStorage.setItem(seenKey(project.id), '1'); } catch { /* localStorage недоступен — строка вернётся при следующем заходе, это терпимо */ }
    setDismissed(true);
  };

  return (
    <div role="status" style={isMobile ? stripMobile : strip}>
      <span style={iconWrap}>
        <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ color: C.successText }} />
      </span>
      <div style={{ flex: 1, minWidth: 0, fontSize: FS.sm, color: C.textPrimary, lineHeight: 1.5 }}>
        <strong style={{ color: C.textHeading }}>Проект готов к работе.</strong>
        {leadName && ` Чаты ведёт «${leadName}».`}
        {preset && ` Папки и правила: ${preset}.`}
      </div>
      {!isMobile && onOpenTeam && (
        <Button variant="ghost" size="sm" onClick={onOpenTeam} dataTestId="intro-done-team">
          Открыть команду
        </Button>
      )}
      {/* Крестик: на мобиле тач-цель 40×40 (proposal.md:215) */}
      <Button
        variant="ghost" size="sm" ariaLabel="Закрыть" onClick={close} dataTestId="intro-done-close"
        style={isMobile ? { width: 40, height: 40, minWidth: 40, padding: 0, justifyContent: 'center' } : undefined}
      >
        <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
      </Button>
    </div>
  );
}

// Десктоп: полоса под баннером знакомства — те же внешние отступы, что у ProjectIntroCard
const strip: React.CSSProperties = {
  flex: 'none', display: 'flex', alignItems: 'center', gap: 12,
  padding: '10px 14px', margin: `${SP.sm}px ${SP.lg}px 0`,
  background: C.successBg, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
};
// Мобила: во всю ширину с отступом карточки (макет .done.m)
const stripMobile: React.CSSProperties = {
  ...strip, margin: `${SP.md}px ${SP.md}px 0`, flexWrap: 'wrap',
};
const iconWrap: React.CSSProperties = {
  width: 28, height: 28, flexShrink: 0, borderRadius: '50%',
  background: C.bgWhite, border: `1px solid ${C.borderLight}`,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
};