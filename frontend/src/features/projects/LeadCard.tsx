// Карточка назначения руководителя проекта (фича b1bbcf43, шаг В4): не гейт, а
// закрываемая карточка в общем потоке. Показывается только владельцу.
//
// Слияние с master (доработка 98b7a34e): баннер знакомства ProjectIntroCard
// (D1/D2/П4/Ф2) остался в своей нише — вариант А (нет руководителя) и вариант Б
// (руководитель + каркас 'pending'). Эта карточка закрывает состояния, которых у
// баннера нет, чтобы две карточки никогда не показывались одновременно:
//   1. Руководитель есть, а баннер скрыт (каркас не 'pending' или знакомство
//      закрыто сервером) — финальная карточка «Руководитель готов» с «Открыть чат».
//   2. Руководителя нет, но знакомство ОТКЛОНЕНО сервером (introState='declined',
//      баннер скрыт) — «Назначить руководителя» открывает шторку «Руководитель
//      проекта» с четырьмя путями, «Позже» гасит карточку.
// При introState=null/'done' без руководителя карточка молчит: вёл бы дубль с
// баннером (вариант А) или противоречила бы завершённому знакомству.
//
// «Позже» — localStorage на ПРЕЖНЕМ ключе (формат не меняли): серверное хранение
// вынесено за скобки фичи отдельной бэк-задачей (решение Егора, 07.12). «Не нужно»
// (в шторке) — серверный отказ (presetKey='none'), гасит карточку через гейт насовсем.
//
// Раскладки: десктоп — горизонтальная полоска; мобиль — компактная карточка.

import { useCallback, useRef, useState } from 'react';
import { MessageCircle, Sparkles } from 'lucide-react';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { Button } from '../../components/ui';
import { useMe } from '../../lib/defaultPersona';
import { usePersonas, personaLabel } from '../../lib/personas';
import { OPEN_INTRO_EVENT } from '../onboarding/OnboardingPage';
import { setFabObstacle } from '../../lib/ai/fabObstacle';
import { LeadPickSheet } from './LeadPickSheet';

// Ключ отказа «Позже» — ПРЕЖНИЙ (формат не меняли: ключ на проект, значение '1').
// Серверное хранение — отдельная бэк-задача вне этой фичи (решение Егора, 07.12).
// Префикс «cc_» — общий канон локальных ключей (см. lib/workspaceState).
// Ключ НЕ пересекается с ключом баннера ProjectIntroCard (cc_project_intro_later:…).
const dismissedIntroKey = (projectId: string) => `cc_project_intro_dismissed:${projectId}`;

interface Props {
  projectId: string;
  // Владелец определяется снаружи и пробрасывается пропсом, чтобы не тащить auth и project целиком.
  projectOwnerId?: string | null;
  // Актуальный defaultPersonaId (из state эффекта на api.projects.list): в WorkspacePage
  // отслеживается отдельно от project.defaultPersonaId, потому что закешированный объект
  // проекта о поле может не знать. null/undefined — «ещё не назначен».
  defaultPersonaId?: string | null;
  // Состояние каркаса: 'none' — человек отказался сервером (гейт «нет руководителя»
  // гасит карточку); 'pending' — лидер заговорил, пресет не выбран (в этом состоянии
  // работает баннер ProjectIntroCard, вариант Б — карточка молчит).
  presetKey?: string | null;
  // Состояние знакомства из DTO (D2, master): 'declined' — баннер снят человеком,
  // карточка получает второй шанс назначить руководителя; 'done' — знакомство
  // завершено; null/undefined — идёт или не начиналось (говорит баннер).
  introState?: string | null;
  isMobile: boolean;
  // «Открыть чат» финальной карточки: вызывающий открывает чат с руководителем.
  // Не задан — кнопка есть, действие на стороне воркспейса (В4 вне маршрута чата).
  onOpenChat?: () => void;
}

// Сама решает, показываться ли: всегда только владельцу и только в состояниях,
// которые баннер ProjectIntroCard не занимает. Если карточка не нужна —
// возвращает null, чтобы родителю не пришлось вешать обёртку-условие.
export function LeadCard({ projectId, projectOwnerId, defaultPersonaId, presetKey, introState, isMobile, onOpenChat }: Props) {
  const me = useMe();
  // Шторка «Руководитель проекта» — по клику «Назначить руководителя».
  const [sheetOpen, setSheetOpen] = useState(false);
  // Локальный «закрыт» пишем в state, чтобы после «Позже» карточка ушла сразу же —
  // localStorage уже содержит значение, но ререндер всё равно нужен. После монтирования
  // тоже ориентируемся на localStorage: reload страницы не должен показать карточку обратно.
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try { return localStorage.getItem(dismissedIntroKey(projectId)) === '1'; } catch { return false; }
  });

  // Список персон — для портрета и подписи руководителя в финальной карточке.
  const personas = usePersonas();

  // Только владелец: API всегда отдаёт ownerId, фолбэка «старые проекты без поля» нет
  const isOwner = !!me.userId && projectOwnerId === me.userId;
  const hasLead = !!defaultPersonaId;
  // Знакомство закрыто серверным состоянием — баннер ProjectIntroCard молчит,
  // финальная карточка «Руководитель готов» может выйти на его место.
  const introClosed = introState === 'done' || introState === 'declined';
  // Вариант 1 (финал): руководитель есть, баннер его не занимает (каркас не 'pending'
  // либо знакомство закрыто) и «Позже» не жало карточку — тот же ключ localStorage,
  // что и у варианта 2 (дефект 394a6914: готовая карточка не закрывалась)
  const showReady = isOwner && hasLead && (introClosed || presetKey !== 'pending') && !dismissed;
  // Вариант 2: руководителя нет и знакомство ОТКЛОНЕНО (баннер скрыт), каркас не
  // отклонён сервером и не отложено «Позже»
  const showNoLead = isOwner && !hasLead && introState === 'declined' && presetKey !== 'none' && !dismissed;
  const lead = hasLead ? personas.find(p => p.id === defaultPersonaId) : undefined;

  // Хуки должны быть выше любого условного return — иначе React считает разное
  // число хуков между рендерами и падает на «Rendered more hooks than during the previous render».
  // Мобильная карточка прибита к низу списка, её кнопки во всю ширину и занимают угол
  // круглешка AI — публикуем её препятствием, и кнопка поднимается над карточкой.
  // Ref-колбэк: карточка монтируется и уходит вместе с состоянием, null приходит сам
  const obstacleReleaseRef = useRef<(() => void) | null>(null);
  const obstacleRef = useCallback((el: HTMLDivElement | null) => {
    obstacleReleaseRef.current?.();
    obstacleReleaseRef.current = el ? setFabObstacle(el, 'intro-card') : null;
  }, []);

  if (!showNoLead && !showReady) return null;

  const handleMeet = () => {
    setSheetOpen(false);
    window.dispatchEvent(new CustomEvent(OPEN_INTRO_EVENT, { detail: { projectId } }));
  };
  // «Не нужно» в шторке: серверный отказ уже ушёл (applyPreset 'none'), гасим карточку
  // сразу — перечитывание подтвердит presetKey='none' гейтом.
  const handleDecline = () => {
    setSheetOpen(false);
    setDismissed(true);
  };
  // «Позже» — прежний ключ localStorage (формат не меняли), карточка гаснет сразу.
  // Обычная функция (не hook): стоит после раннего return null, hook здесь нельзя.
  const handleLater = () => {
    try { localStorage.setItem(dismissedIntroKey(projectId), '1'); } catch { /* localStorage недоступен — карточка вернётся при следующем заходе, это терпимо */ }
    setDismissed(true);
  };

  const isReady = showReady;

  return (
    <>
      {isMobile ? (
        <div ref={obstacleRef} style={mobileCard}>
          <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm }}>
            <Sparkles size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent, flexShrink: 0 }} />
            <div style={mobileTitle}>{isReady ? 'Руководитель готов' : 'У проекта пока нет руководителя'}</div>
          </div>
          <div style={mobileText}>
            {isReady
              ? `${lead ? `«${personaLabel(lead)}»` : 'Руководитель'} — персона по умолчанию для чатов этого проекта. Можно начинать первый чат.`
              : 'Расскажите о проекте — по короткому интервью появится его руководитель: персона по умолчанию для чатов этого проекта.'}
          </div>
          {isReady ? (
            <>
              <Button variant="primary" size="lg" fullWidth onClick={onOpenChat}
                leftIcon={<MessageCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
                Открыть чат
              </Button>
              <Button variant="ghost" size="md" fullWidth onClick={handleLater}>
                Позже
              </Button>
            </>
          ) : (
            <>
              <Button variant="primary" size="lg" fullWidth onClick={() => setSheetOpen(true)}
                leftIcon={<Sparkles size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
                Назначить руководителя
              </Button>
              <Button variant="ghost" size="md" fullWidth onClick={handleLater}>
                Позже
              </Button>
            </>
          )}
        </div>
      ) : (
        <div style={desktopBar}>
          <div style={desktopBarIcon}>
            <Sparkles size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ color: C.accent }} />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={desktopTitle}>{isReady ? 'Руководитель готов' : 'У проекта пока нет руководителя'}</div>
            <div style={desktopText}>
              {isReady
                ? `${lead ? `«${personaLabel(lead)}»` : 'Руководитель'} — персона по умолчанию для чатов этого проекта.`
                : 'Расскажите о проекте — по короткому интервью появится его руководитель: персона по умолчанию для чатов этого проекта.'}
            </div>
          </div>
          <div style={{ flexShrink: 0, display: 'flex', gap: SP.sm }}>
            {isReady ? (
              <>
                <Button variant="primary" size="md" onClick={onOpenChat}
                  leftIcon={<MessageCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
                  Открыть чат
                </Button>
                <Button variant="ghost" size="md" onClick={handleLater}>
                  Позже
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" size="md" onClick={handleLater}>
                  Позже
                </Button>
                <Button variant="primary" size="md" onClick={() => setSheetOpen(true)}
                  leftIcon={<Sparkles size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>
                  Назначить руководителя
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      {/* Шторка «Руководитель проекта» — четыре пути назначения руководителя */}
      {sheetOpen && (
        <LeadPickSheet
          projectId={projectId}
          onClose={() => setSheetOpen(false)}
          onMeet={handleMeet}
          onDecline={handleDecline}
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