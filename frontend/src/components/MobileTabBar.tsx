import { useCallback, useRef, useState } from 'react';
import { Calendar, Ellipsis, Folder, MessageCircle, Sparkles } from 'lucide-react';
import { C, FONT, TB, FS, R, SHADOW, SP } from '../lib/design';
import type { TabKey } from '../lib/tabStack';
import { setFabObstacle } from '../lib/ai/fabObstacle';
import { OPEN_AI_EVENT } from '../lib/ai/openAiEvent';
import { useAiBusy } from '../lib/ai/busy';
import { useAiAwaiting } from '../lib/ai/awaiting';
import { openWaitingChat } from '../lib/ai/openWaitingChat';
import { useMe } from '../lib/defaultPersona';
import { useContextPersona } from '../lib/contextPersona';
import { IntroDot } from './ui/IntroDot';
import { MobileSheet } from './ui/MobileSheet';
import { activeTabFor, type HubTabValue } from './hubTabsModel';

// Таббар каркаса Г (primitives.md «Таббар»): полоса 64 (TB.tabbarMobile) плюс
// safe-area-inset-bottom снизу, пять слотов по 1fr — пилюля 52×28 и подпись FS.xs.
// В центре AI-кнопка 48 (C.navInk/C.onNavInk + SHADOW.fabNeutral) — тап открывает
// палитру шторкой (Ф4, событие 'cc-open-ai' ловит AiLauncher). Активный раздел —
// aria-current="page"; повторный тап по
// активному табу — к корню раздела: resetTabStack + switchHubTab (App ведёт к корню
// сам: открытый проект → список; иначе остаёмся на корне).
//
// Таббар монтирует App (обёртка над страницей), НЕ страницы: одна точка — страницы
// хаба не трогаем. Корень полосы — препятствие для плавающей AI-кнопки (fabObstacle
// 'main'): fab поднимается над полосой и не перекрывает её.
//
// Недоступный раздел — opacity 0.7 (primitives.md «Таббар»); появление — шаг Ф4.

const TABS: { key: TabKey; label: string; icon: typeof Calendar }[] = [
  { key: 'chats', label: 'Чаты', icon: MessageCircle },
  { key: 'projects', label: 'Проекты', icon: Folder },
  { key: 'tasks', label: 'Задачи', icon: Calendar },
  { key: 'more', label: 'Ещё', icon: Ellipsis },
];

export function MobileTabBar({ value, onTab }: { value: HubTabValue; onTab: (t: HubTabValue, opts?: { toRoot?: boolean }) => void }) {
  // Активный таб таббара: прямые табы и «Задачи» (раздел calendar); «Ещё»-группа —
  // по списку строк GROUPS (activeTabFor): подсвечен таб, в списке которого есть
  // раздел (ревью R-Ф3, п.3); «Уведомления» и «Специальности» — активного нет.
  const active = activeTabFor(value);
  // Препятствие для плавающей AI-кнопки (fabObstacle): ref-колбэк, как в ProjectIntroCard.
  const releaseRef = useRef<(() => void) | null>(null);
  const navRef = useCallback((el: HTMLElement | null) => {
    releaseRef.current?.();
    releaseRef.current = el ? setFabObstacle(el, 'main') : null;
  }, []);

  const tap = (key: TabKey) => {
    // Повторный тап по активному табу — к корню раздела: intent уходит в switchHubTab
    // (Ф3д), он сбрасывает стек к основанию и ведёт к корню раздела. Сам переход —
    // switchHubTab: для проектов он уже умеет «открытый проект → список»
    onTab(key === 'tasks' ? 'calendar' : key, { toRoot: active === key });
  };

  return (
    <nav
      ref={navRef}
      aria-label="Разделы"
      style={{
        flexShrink: 0,
        height: TB.tabbarMobile,
        paddingBottom: 'env(safe-area-inset-bottom)',
        background: C.bgCard,
        borderTop: `1px solid ${C.borderLight}`,
        boxSizing: 'content-box',
        display: 'grid',
        gridTemplateColumns: 'repeat(5, 1fr)',
      }}
    >
      {TABS.slice(0, 2).map(t => (
        <TabButton key={t.key} tab={t} active={active === t.key} onTab={tap} />
      ))}
      <AiButton />
      {TABS.slice(2).map(t => (
        <TabButton key={t.key} tab={t} active={active === t.key} onTab={tap} />
      ))}
    </nav>
  );
}

// Слот таба: вся ячейка — одна цель (≥40 по высоте: 64 полосы — запас есть).
// Активный — пилюля 52×28 C.navActive/C.onNavActive и подпись 600 (макет hub.html .tab).
function TabButton({ tab, active, onTab }: {
  tab: { key: TabKey; label: string; icon: typeof Calendar };
  active: boolean;
  onTab: (key: TabKey) => void;
}) {
  const Icon = tab.icon;
  return (
    <button
      type="button"
      aria-current={active ? 'page' : undefined}
      onClick={() => onTab(tab.key)}
      style={{
        border: 'none', background: 'transparent', cursor: 'pointer', minWidth: 40,
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        gap: 2, fontFamily: FONT.sans, fontSize: FS.xs, padding: 0,
        color: active ? C.textHeading : C.textMuted, fontWeight: active ? 600 : 400,
      }}
    >
      <span style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 52, height: 28, borderRadius: R.pill,
        background: active ? C.navActive : 'transparent',
        color: active ? C.onNavActive : 'currentColor',
      }}>
        <Icon size={18} strokeWidth={2} />
      </span>
      <span>{tab.label}</span>
    </button>
  );
}

// AI-вход (Ф4, primitives.md «AI-кнопка и палитра»): кнопка 48 navInk/onNavInk +
// fabNeutral в центре таббара. В чате таббара нет — и кнопки нет.
//
// Состояния — те же, что у плавающей FAB на десктопе (доработка 98b7a34e, пункт 2:
// Ф4 увела AI в таббар и потеряла состояния; возвращены по отчёту финала):
//   • «Claude ждёт ответа» — янтарная оправа + маячок (.cc-fab[data-state=awaiting]);
//   • «работает» — бегущая дуга + кольца «Эхо» (.cc-fab[data-state=busy]);
//   • точка знакомства (IntroDot) — пока знакомство с ассистентом не пройдено.
// Оправа/дуга/маячок — CSS-класс .cc-fab по data-state (тот же, что у FAB):
// геометрия кнопки остаётся inline, механика состояний — в CSS.
//
// Тап — та же развилка, что onFabClick FAB (AiLauncher):
//   • ждёт один чат → ведёт в него (openWaitingChat — общий модуль навигации);
//   • ждут несколько → шторка со списком ждущих (у FAB это балун у угла; у кнопки
//     таббара якоря нет, список вынесен в MobileSheet);
//   • иначе → событие 'cc-open-ai': палитру открывает AiLauncher.
function AiButton() {
  const aiBusy = useAiBusy();
  // Какие чаты ждут ответа человека — глобальный стор (питает AiLauncher в App)
  const awaitingList = useAiAwaiting();
  const aiAwaiting = awaitingList.length > 0;
  // Точка-приглашение «знакомство»: та же формула, что у FAB (AiLauncher) — лицо
  // кнопки equals дефолт-персоне владельца и знакомство не пройдено
  const me = useMe();
  const facePersona = useContextPersona({ personaId: null });
  const showIntroDot = me.loaded && me.needsOnboarding && facePersona?.id === me.defaultPersonaId;
  // prefers-reduced-motion: кольца «Эхо» при reduced не рендерим (как у FAB)
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  // Список ждущих при нескольких чатах (шторка вместо десктопного балуна)
  const [awaitingOpen, setAwaitingOpen] = useState(false);

  // Состояние кнопки — приоритет при совпадении: ответ → работа → покой
  // («идея» FAB-уровня в таббар не переносим: проактивных подсказок здесь нет)
  const fabState: 'idle' | 'busy' | 'awaiting' = aiAwaiting ? 'awaiting' : aiBusy ? 'busy' : 'idle';
  // aria-label говорит правду о состоянии (та же формула, что fabAriaLabel FAB)
  const ariaLabel = aiAwaiting
    ? (awaitingList.length === 1
        ? `Claude ждёт ответа — открыть чат${awaitingList[0].name ? ` «${awaitingList[0].name}»` : ''}`
        : `Claude ждёт ответа в ${awaitingList.length} чатах — выбрать`)
    : `AI-действия${showIntroDot ? ' · знакомство с ассистентом не пройдено' : ''}`;

  const tap = () => {
    // Развилка onFabClick FAB — см. шапку компонента
    if (aiAwaiting) {
      if (awaitingList.length === 1) openWaitingChat(awaitingList[0]);
      else setAwaitingOpen(true);
      return;
    }
    window.dispatchEvent(new Event(OPEN_AI_EVENT));
  };

  return (
    <>
      <button
        type="button"
        aria-label={ariaLabel}
        onClick={tap}
        style={{
          border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'transparent', minWidth: 40,
        }}
      >
        <span
          className="cc-fab"
          data-state={fabState}
          style={{
            position: 'relative',
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 48, height: 48, borderRadius: R.full,
            background: C.navInk, color: C.onNavInk, boxShadow: SHADOW.fabNeutral,
          }}
        >
          {/* Кольца «Эхо» — только «работа» (тот же приём, что у FAB) */}
          {aiBusy && !reduced && (
            <span
              aria-hidden
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              style={{ position: 'absolute', inset: 0, ['--cc-echo-color' as any]: C.smoke }}
            >
              <span className="cc-echo-ring" />
              <span className="cc-echo-ring cc-echo-ring--2" />
            </span>
          )}
          <Sparkles size={22} strokeWidth={2} />
          {/* Оправа-носитель статуса и бегущая дуга — CSS по data-state (как у FAB) */}
          <span className="cc-fab-ring" aria-hidden />
          <span className="cc-fab-arc" aria-hidden />
          {/* Точка-приглашение «знакомство» (п.5.2): сиблинг лица, не проп */}
          {showIntroDot && (
            <IntroDot size={8} style={{ transform: 'translate(25%, 25%)', zIndex: 5 }} />
          )}
        </span>
      </button>
      {/* Шторка ждущих чатов: тап по строке ведёт в чат и закрывает шторку */}
      {awaitingOpen && (
        <MobileSheet
          onClose={() => setAwaitingOpen(false)}
          defaultHeight="half"
          title="Ждут вашего ответа"
          ariaLabel="Чаты, ожидающие ответа"
        >
          <div style={{ padding: SP.sm, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {awaitingList.map(rec => (
              <button
                key={rec.chatId}
                type="button"
                onClick={() => { setAwaitingOpen(false); openWaitingChat(rec); }}
                style={{
                  display: 'flex', alignItems: 'center', gap: SP.md, width: '100%',
                  minHeight: 48, padding: `0 ${SP.md}px`, border: 'none', borderRadius: R.lg,
                  background: 'transparent', cursor: 'pointer', textAlign: 'left',
                  fontFamily: FONT.sans,
                }}
              >
                <span style={{
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  width: 32, height: 32, borderRadius: R.md, flexShrink: 0,
                  background: C.warningBg, color: C.warning,
                }}>
                  <MessageCircle size={16} strokeWidth={2} />
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{
                    display: 'block', fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {rec.name || 'Чат'}
                  </span>
                  <span style={{ display: 'block', fontSize: FS.sm, color: C.textSecondary }}>
                    Claude ждёт ответа
                  </span>
                </span>
              </button>
            ))}
          </div>
        </MobileSheet>
      )}
    </>
  );
}

