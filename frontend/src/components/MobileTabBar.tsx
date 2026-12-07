import { useCallback, useRef } from 'react';
import { Calendar, Ellipsis, Folder, MessageCircle, Sparkles } from 'lucide-react';
import { C, FONT, TB, FS, R, SHADOW } from '../lib/design';
import { resetTabStack, type TabKey } from '../lib/tabStack';
import { setFabObstacle } from '../lib/ai/fabObstacle';
import { OPEN_AI_EVENT } from '../lib/ai/openAiEvent';
import type { HubTabValue } from './hubTabsModel';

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

export function MobileTabBar({ value, onTab }: { value: HubTabValue; onTab: (t: HubTabValue) => void }) {
  // Активный таб таббара: прямые табы и «Задачи» (раздел calendar);
  // разделы «Ещё»-группы подсвечивают таб «Ещё», «Уведомления» — активного нет.
  const active: TabKey | null =
    value === 'chats' ? 'chats'
      : value === 'projects' || value === 'wall' ? 'projects'
      : value === 'calendar' ? 'tasks'
      : value === 'more' ? 'more'
      : value === 'notifications' ? null
      : 'more';
  // Препятствие для плавающей AI-кнопки (fabObstacle): ref-колбэк, как в ProjectIntroCard.
  const releaseRef = useRef<(() => void) | null>(null);
  const navRef = useCallback((el: HTMLElement | null) => {
    releaseRef.current?.();
    releaseRef.current = el ? setFabObstacle(el, 'main') : null;
  }, []);

  const tap = (key: TabKey) => {
    // Повторный тап по активному табу — стек к корню. Сам переход — switchHubTab:
    // для проектов он уже умеет «открытый проект → список»
    if (active === key) resetTabStack(key);
    onTab(key === 'tasks' ? 'calendar' : key);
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
// fabNeutral в центре таббара. Тап — событие 'cc-open-ai': палитру открывает AiLauncher
// (он же решает, чат это или раздел, и рисует шторку). В чате таббара нет — и кнопки нет.
function AiButton() {
  return (
    <button
      type="button"
      aria-label="AI-действия"
      onClick={() => window.dispatchEvent(new Event(OPEN_AI_EVENT))}
      style={{
        border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'transparent', minWidth: 40,
      }}
    >
      <span style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 48, height: 48, borderRadius: R.full,
        background: C.navInk, color: C.onNavInk, boxShadow: SHADOW.fabNeutral,
      }}>
        <Sparkles size={22} strokeWidth={2} />
      </span>
    </button>
  );
}

