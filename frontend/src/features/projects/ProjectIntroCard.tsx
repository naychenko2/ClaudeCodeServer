// Баннер знакомства с проектом (D1/D2, П4): закрываемая карточка в общем потоке,
// показывается только владельцу. Не гейт — рабочее пространство остаётся доступным.
//
// Источник правды показа — DTO проекта (introState, presetKey, defaultPersonaId):
// introState ∉ {done, declined} && (нет руководителя || presetKey === 'pending').
// localStorage хранит ТОЛЬКО «Позже», и ключ включает вариант (А/Б): смена варианта
// сбрасывает откладывание — «Позже» варианта А не прячет вариант Б того же проекта.
//
// Два варианта (тексты — docs/mockups/onboarding-quick-pass-proposal.md:120-140):
//   А. Нет руководителя — «Настроить подробнее» открывает онбординг; «Больше не
//      предлагать» → POST /intro/decline, тост с кнопкой «Вернуть» (8 с — штатный
//      потолок тоста, NotificationToasts.AUTO_DISMISS_MS) → POST /intro/restore.
//   Б. Руководитель есть, каркас 'pending' — «Закончить без папок» → POST /preset
//      {presetKey:'none'}; на мобиле текст варианта заменяют шаги.
// После любого успешного действия: GET проекта → onProjectUpdated(fresh) — баннер
// гаснет без перезагрузки (App.tsx handleOpenProjectUpdated).
//
// Раскладки: десктоп — горизонтальная полоска; мобиль — компактная карточка.

import { useCallback, useRef, useState } from 'react';
import { ArrowRight, Sparkles, Zap } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button } from '../../components/ui';
import { useMe } from '../../lib/defaultPersona';
import { api } from '../../lib/api';
import { showToast } from '../../lib/toast';
import { OPEN_INTRO_EVENT } from '../onboarding/OnboardingPage';
import { setFabObstacle } from '../../lib/ai/fabObstacle';
import { QuickIntroModal } from './QuickIntroModal';
import type { Project } from './types';

// Варианты баннера: А — нет руководителя, Б — руководитель есть, каркас не развёрнут.
type IntroVariant = 'lead' | 'scaffold';

// «Позже» — единственный локальный ключ баннера (D2). Ключ включает вариант: смена
// варианта сбрасывает откладывание. Префикс «cc_» — общий канон локальных ключей
// (см. lib/workspaceState).
const laterKey = (projectId: string, variant: IntroVariant) => `cc_project_intro_later:${projectId}:${variant}`;

const readLater = (projectId: string, variant: IntroVariant): boolean => {
  try { return localStorage.getItem(laterKey(projectId, variant)) === '1'; } catch { return false; }
};

interface Props {
  projectId: string;
  // Название проекта — в тост отказа («Знакомство для «{название}» больше не предлагаю.»)
  projectName: string;
  // Владелец определяется снаружи и пробрасывается пропсом, чтобы не тащить auth и project целиком.
  projectOwnerId?: string | null;
  // Актуальный defaultPersonaId (из state эффекта на api.projects.list): в WorkspacePage
  // отслеживается отдельно от project.defaultPersonaId, потому что объект из localStorage
  // о поле может не знать. null/undefined — «ещё не назначен».
  defaultPersonaId?: string | null;
  // Состояние каркаса: 'pending' — лидер заговорил, но человек не выбрал пресет;
  // 'none' / 'docs' / 'dev' / 'personal' — каркас разложен или человек отказался;
  // null — проект создан до фичи, к каркасу возвращаться не нужно.
  presetKey?: string | null;
  // Состояние знакомства из DTO (D2): 'declined' — человек снял баннер, 'done' —
  // знакомство завершено; null/undefined — идёт или не начиналось.
  introState?: string | null;
  isMobile: boolean;
  // Освежение после действия: свежий DTO проекта наверх (App.tsx handleOpenProjectUpdated) —
  // баннер гаснет без перезагрузки. Не передан — освежать некому.
  onProjectUpdated?: (fresh: Project) => void;
}

// Сама решает, показываться ли: всегда только владельцу и только пока знакомство не
// закрыто серверным состоянием. Если карточка не нужна — возвращает null, чтобы родителю
// не пришлось вешать обёртку-условие.
export function ProjectIntroCard({
  projectId, projectName, projectOwnerId, defaultPersonaId, presetKey, introState, isMobile, onProjectUpdated,
}: Props) {
  const me = useMe();
  // Вариант — чистая функция от пропсов: А (нет руководителя) или Б (руководитель +
  // каркас 'pending'). Руководитель есть и каркас не pending — баннер не нужен вовсе.
  const hasLead = !!defaultPersonaId;
  const variant: IntroVariant | null = !hasLead ? 'lead' : presetKey === 'pending' ? 'scaffold' : null;
  // «Позже» текущего варианта. State — чтобы после клика карточка ушла сразу же
  // (localStorage уже содержит значение, но ререндер всё равно нужен). После
  // монтирования тоже читаем localStorage: reload не должен показать карточку обратно.
  const [laterFor, setLaterFor] = useState<IntroVariant | null>(() =>
    readLater(projectId, 'lead') ? 'lead' : readLater(projectId, 'scaffold') ? 'scaffold' : null);
  // Двойной клик: кнопки выхода неактивны до ответа сервера.
  const [busy, setBusy] = useState(false);
  // Шторка «Быстро пройти» (Ф2): открыта, пока человек не нажал «Готово, создать»
  // или «Отмена». После успеха гаснет сама — introState становится 'done'.
  const [quickOpen, setQuickOpen] = useState(false);

  // Только владелец: API всегда отдаёт ownerId, фолбэка «старые проекты без поля» нет
  const isOwner = !!me.userId && projectOwnerId === me.userId;
  const introClosed = introState === 'done' || introState === 'declined';
  const visible = isOwner && !introClosed && variant !== null && laterFor !== variant;

  // После успешного действия: свежий DTO с сервера. Устаревший ответ (fresh.id ≠
  // текущему проекту) — не применяем: баннер живёт на DTO этого проекта.
  const refreshProject = useCallback(async () => {
    try {
      const fresh = await api.projects.get(projectId);
      if (fresh.id !== projectId) return;
      onProjectUpdated?.(fresh);
    } catch { /* офлайн — баннер освежится при следующем заходе */ }
  }, [projectId, onProjectUpdated]);

  // Хуки должны быть выше любого условного return — иначе React считает разное
  // число хуков между рендерами и падает на «Rendered more hooks than during the previous render».
  const handleMeet = () => {
    window.dispatchEvent(new CustomEvent(OPEN_INTRO_EVENT, { detail: { projectId } }));
  };
  const handleLater = useCallback(() => {
    if (!variant) return;
    try { localStorage.setItem(laterKey(projectId, variant), '1'); } catch { /* localStorage недоступен — карточка вернётся при следующем заходе, это терпимо */ }
    setLaterFor(variant);
  }, [projectId, variant]);
  // «Вернуть» в тосте отказа: снять decline и освежить DTO — баннер вернётся.
  const handleRestore = useCallback(async () => {
    try {
      await api.projects.restoreIntro(projectId);
      await refreshProject();
    } catch (err) {
      showToast('Знакомство', err instanceof Error ? err.message : 'Не удалось вернуть знакомство', 'error');
    }
  }, [projectId, refreshProject]);
  // Вариант А: «Больше не предлагать» — серверный отказ (D2), тост с «Вернуть».
  const handleDecline = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.projects.declineIntro(projectId);
      showToast('Знакомство', `Знакомство для «${projectName}» больше не предлагаю.`, 'info', {
        label: 'Вернуть',
        onClick: () => { void handleRestore(); },
      });
      await refreshProject();
    } catch (err) {
      showToast('Знакомство', err instanceof Error ? err.message : 'Не удалось снять знакомство', 'error');
    } finally {
      setBusy(false);
    }
  }, [projectId, projectName, busy, refreshProject, handleRestore]);
  // Вариант Б: «Закончить без папок» — зафиксировать отказ от каркаса (POST /preset 'none').
  const handleFinish = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.projects.applyPreset(projectId, 'none');
      await refreshProject();
    } catch (err) {
      showToast('Каркас проекта', err instanceof Error ? err.message : 'Не удалось зафиксировать отказ', 'error');
    } finally {
      setBusy(false);
    }
  }, [projectId, busy, refreshProject]);

  // Мобильная карточка прибита к низу списка, её кнопки во всю ширину и занимают угол
  // круглешка AI — публикуем её препятствием, и кнопка поднимается над карточкой.
  // Ref-колбэк: карточка монтируется и уходит вместе с вариантом, null приходит сам
  const obstacleReleaseRef = useRef<(() => void) | null>(null);
  const obstacleRef = useCallback((el: HTMLDivElement | null) => {
    obstacleReleaseRef.current?.();
    obstacleReleaseRef.current = el ? setFabObstacle(el, 'intro-card') : null;
  }, []);

  if (!visible || !variant) return null;

  // Тексты — дословно из proposal.md:120-140. Ф2: главная кнопка — «Быстро пройти»
  // (шторка QuickIntroModal), «Настроить подробнее» — ghost (тот же онбординг, что
  // и раньше). data-testid «intro-primary» оставлен у «Настроить подробнее»: по нему
  // идут e2e-сценарии интервью (frontend/e2e/qa/onboarding-newuser.qa.spec.ts).
  const isScaffold = variant === 'scaffold';
  const title = isScaffold ? 'Остался один шаг — папки и правила' : 'У проекта пока нет руководителя';
  const body = isScaffold
    ? 'Руководитель уже есть. Разложу проект по полочкам под его тип или закончим без этого.'
    : 'Создам его сразу — или расскажите о проекте, и он получится точнее.';
  const declineLabel = isScaffold ? 'Закончить без папок' : 'Больше не предлагать';
  const onDecline = isScaffold ? handleFinish : handleDecline;

  return (
    <>
      {isMobile ? (
        <div ref={obstacleRef} style={mobileCard}>
          <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
            <Sparkles size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />
            <div style={mobileTitle}>{title}</div>
          </div>
          {/* Текст варианта Б на мобиле не показываем — его заменяют шаги (proposal.md:211) */}
          {!isScaffold && <div style={mobileText}>{body}</div>}
          {isScaffold && (
            <div style={stepsRow}>
              <span style={{ color: C.successText }}>✓ Руководитель</span>
              <span style={{ color: C.textMuted }}>·</span>
              <span style={{ color: C.textHeading, fontWeight: 600 }}>● Папки и правила</span>
            </div>
          )}
          {/* Ф2: главная — «Быстро пройти» (Zap, primary), «Настроить подробнее» — ghost */}
          <Button variant="primary" size="md" fullWidth onClick={() => setQuickOpen(true)} dataTestId="intro-quick"
            leftIcon={<Zap size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
            Быстро пройти
          </Button>
          <Button variant="ghost" size="md" fullWidth onClick={handleMeet} dataTestId="intro-primary">
            Настроить подробнее
          </Button>
          {/* Отказ и «Позже» — текстовые кнопки по краям одной строки (proposal.md:207-208);
              тач-цель ≥ 40 px даёт размер md (minHeight 40, Button.tsx:18) */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.sm }}>
            <Button variant="ghost" size="md" style={textButton} disabled={busy} onClick={onDecline} dataTestId="intro-decline">
              {declineLabel}
            </Button>
            <Button variant="ghost" size="md" style={textButton} title="Скрыть на этом устройстве"
              onClick={handleLater} dataTestId="intro-later"
              leftIcon={<ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
              Позже
            </Button>
          </div>
        </div>
      ) : (
        <div style={desktopBar}>
          <div style={desktopBarIcon}>
            <Sparkles size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent }} />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={desktopTitle}>{title}</div>
            <div style={desktopText}>{body}</div>
            {isScaffold && (
              <div style={stepsRow}>
                <span style={{ color: C.successText }}>✓ Руководитель</span>
                <span style={{ color: C.textMuted }}>·</span>
                <span style={{ color: C.textHeading, fontWeight: 600 }}>● Папки и правила</span>
              </div>
            )}
          </div>
          <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: SP.sm }}>
            <Button variant="ghost" size="md" style={textButton} disabled={busy} onClick={onDecline} dataTestId="intro-decline">
              {declineLabel}
            </Button>
            <Button variant="ghost" size="md" title="Скрыть на этом устройстве" onClick={handleLater} dataTestId="intro-later"
              leftIcon={<ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
              Позже
            </Button>
            <Button variant="ghost" size="md" onClick={handleMeet} dataTestId="intro-primary">
              Настроить подробнее
            </Button>
            {/* Ф2: главная — «Быстро пройти» (Zap, primary) */}
            <Button variant="primary" size="md" onClick={() => setQuickOpen(true)} dataTestId="intro-quick"
              leftIcon={<Zap size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
              Быстро пройти
            </Button>
          </div>
        </div>
      )}
      {/* Шторка «Быстро пройти» (Ф2): рендерится только пока открыта; успех гасит
          баннер (introState='done') — и шторка размонтируется вместе с карточкой */}
      {quickOpen && (
        <QuickIntroModal
          projectId={projectId}
          projectName={projectName}
          leadPersonaId={defaultPersonaId ?? null}
          presetKey={presetKey ?? null}
          onClose={() => setQuickOpen(false)}
          onProjectUpdated={onProjectUpdated}
        />
      )}
    </>
  );
}

// Стили — близнецы mobileInviteCard из PersonasPage, чтобы карточки были узнаваемы
// как «приглашение к знакомству». Внешние отступы — отдельно, чтобы родитель сам
// управлял зазорами.
const mobileCard: React.CSSProperties = {
  flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: SP.sm,
  background: C.accentLight, border: `1px solid ${C.border}`, borderRadius: R.xl,
  padding: SP.md,
};
const mobileTitle: React.CSSProperties = {
  fontFamily: FONT.serif, fontSize: FS.md, fontWeight: 600, color: C.textHeading, lineHeight: 1.3,
};
const mobileText: React.CSSProperties = { fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 };

// Десктоп — горизонтальная полоса между шапкой и рельсой. accentLight повторяет
// «пригласительную» палитру, чтобы карточки в разделах выглядели родственными.
const desktopBar: React.CSSProperties = {
  flex: 'none', display: 'flex', alignItems: 'center', gap: SP.md,
  background: C.accentLight, border: `1px solid ${C.border}`, borderRadius: R.xl,
  padding: `${SP.sm}px ${SP.md}px`,
  margin: `${SP.sm}px ${SP.lg}px 0`,
};
const desktopBarIcon: React.CSSProperties = {
  width: 36, height: 36, flexShrink: 0,
  borderRadius: R.md, background: C.bgWhite, border: `1px solid ${C.border}`,
  display: 'flex', alignItems: 'center', justifyContent: 'center',
};
const desktopTitle: React.CSSProperties = {
  fontFamily: FONT.serif, fontSize: FS.md, fontWeight: 600, color: C.textHeading, lineHeight: 1.3,
};
const desktopText: React.CSSProperties = { fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 };

// Шаги варианта Б: выполненный — successText, текущий — textHeading (proposal.md:190).
const stepsRow: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: SP.xs, fontSize: FS.sm, marginTop: 2,
};

// Текстовые кнопки по краям строки (proposal.md:185-186): ghost без рамки — свой
// <button> не заводим. Тач-цель ≥ 40 px даёт размер md.
const textButton: React.CSSProperties = { border: 'none', background: 'transparent' };