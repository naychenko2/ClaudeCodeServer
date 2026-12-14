import type { ReactNode } from 'react';
import { C, FS, SP, TB } from '../../lib/design';
import { SEG_MUTED_BORDER, type SegmentOptionState } from './Segmented';

// === Компактный inline-сегмент (режимы в строках списков) ===
// Отличия от PillSwitch: без скользящей пилюли и drag (строка и так плотная),
// у каждого сегмента может быть свой тон активного состояния (авто — акцент,
// всегда — info, выкл — muted), value=null — «ничего не выбрано» (состояние
// «дефолт, привязки нет»). Тач-цели — по TB (mobile 40 / desktop 32); проп
// `touch` поднимает высоту до 40 на любой ширине — у полей формы, где 32 мало.
// icon — необязательная иконка слева от подписи; используется сегментами
// «Текстом / Схемой» в PlanSection/PlanReviewView (нужен был свой локальный
// SegmentedToggle с точно такой же геометрией — единая точка закрывает оба).
// disabled группы — «занято» (курсор ожидания), disabled/muted/title опции — про
// отдельный сегмент (см. SegmentOptionState).
// touchWidth — на телефоне сегмент не уже тач-цели (короткие подписи «1:1», «16:9»).
// tabs — ряд вкладок-навигации (мобильная шапка проекта, макет М3): контейнер
// получает role="tablist" (имя — ariaLabel), каждый сегмент — role="tab" с
// aria-selected вместо aria-pressed; подпись не переливается за сегмент
// (nowrap + ellipsis), геометрия по М3: высота 36, подпись FS.md
export function InlineSegmented<T extends string>({ value, options, onChange, disabled, isMobile, touchWidth, touch, full, size = 'md', tabs, ariaLabel, panelId }: {
  value: T | null;
  options: ({ value: T; label: string; tone?: { bg: string; fg: string }; icon?: ReactNode } & SegmentOptionState)[];
  onChange: (v: T) => void;
  disabled?: boolean;
  isMobile?: boolean;
  touchWidth?: boolean;
  // Тач-цель по высоте: сегмент не ниже 40 на любой ширине, для обоих размеров
  // ('md' и 'sm' дефолт десктопа — 32/20, touch поднимает до 40; у SegmentedControl
  // `touch` — тот же смысл, «сегмент не ниже 40»). Для полей формы, где сегментом
  // работают и мышью.
  touch?: boolean;
  // full — переключатель на всю ширину: каждый сегмент flex:1 (переключатель движка
  // вкладок моделей в начале вкладки «LLM», макет bonsai-toolbar §2/§6)
  full?: boolean;
  // 'md' (по умолчанию) — плотный сегмент в строках списков (min-height 32/40);
  // 'sm' — для шапки панели: итоговая высота 24, вровень с IconButton xs / IconSegmented sm / Button xs
  size?: 'md' | 'sm';
  // Режим вкладок-навигации (см. комментарий выше): role=tablist/tab + геометрия М3
  tabs?: boolean;
  // Доступное имя tablist (даётся только в режиме tabs)
  ariaLabel?: string;
  // id управляемой панели (только в режиме tabs; хвост E, К11): каждый таб
  // получает id `${panelId}-tab-<value>` и aria-controls на панель, а
  // контейнер содержимого у потребителя — этот же id и role="tabpanel"
  // (связь для скринридера, ARIA tabs pattern). Не задан — роли живут
  // только на вкладках, связь с панелью не объявлена
  panelId?: string;
}) {
  // 'sm': кнопка 20 + поля дорожки 2+2 = 24; 'md': 32 на десктопе, 40 на телефоне (тач-цель);
  // touch (любой размер, включая 'sm'): 40 на любой ширине — проп не зависит от size
  const padY = size === 'sm' ? SP.xxs : SP.xs;
  const minH = size === 'sm'
    ? (isMobile || touch) ? TB.iconHitMobile : 20
    : (isMobile || touch) ? TB.iconHitMobile : TB.iconHitDesktop;
  return (
    <div
      {...(tabs ? { role: 'tablist', 'aria-label': ariaLabel } : {})}
      style={{
        display: 'flex', gap: SP.xxs, background: TB.pillTrack,
        borderRadius: TB.pillRadius + 1, padding: SP.xxs, flexShrink: 0,
        opacity: disabled ? 0.55 : 1, cursor: disabled ? 'wait' : undefined,
        ...(full ? { width: '100%' } : null),
      }}
    >
      {options.map(o => {
        const active = o.value === value;
        const tone = active ? (o.tone ?? { bg: C.accentLight, fg: C.accent }) : null;
        return (
          <button
            key={o.value}
            disabled={disabled || o.disabled}
            {...(tabs
              ? {
                role: 'tab', 'aria-selected': active,
                // Хвост E, К11: связь вкладки с панелью содержимого
                ...(panelId ? { id: `${panelId}-tab-${o.value}`, 'aria-controls': panelId } : {}),
              }
              : { 'aria-pressed': active })}
            title={o.title}
            aria-label={o.title}
            onClick={() => onChange(o.value)}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4,
              border: 'none', borderRadius: TB.pillRadius - 2,
              cursor: disabled ? 'wait' : 'pointer',
              fontFamily: 'inherit', fontSize: tabs ? FS.md : FS.xs, fontWeight: 600,
              padding: `${padY}px ${SP.sm}px`,
              minHeight: tabs ? 36 : minH,
              // Вкладки-навигация (М3): подпись не переливается за сегмент
              ...(tabs ? { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } : {}),
              ...(isMobile && touchWidth ? { minWidth: TB.iconHitMobile, justifyContent: 'center' } : null),
              // full: сегменты делят ширину дорожки поровну (макет §2: «каждый сегмент — flex:1»)
              ...(full ? { flex: 1, minWidth: 0, justifyContent: 'center' } : null),
              background: tone ? tone.bg : 'transparent',
              color: tone ? tone.fg : C.textMuted,
              transition: 'background 0.12s, color 0.12s',
              // Выключенный гасится прозрачностью, приглушённый — цветом обычного сегмента
              // с пунктирной рамкой (см. SEG_MUTED_BORDER); поля меньше на ширину рамки
              ...(o.disabled && !disabled ? { cursor: 'not-allowed', opacity: 0.4 }
                : o.muted && !active ? { border: SEG_MUTED_BORDER, padding: `${padY - 1}px ${SP.sm - 1}px` } : null),
            }}
          >
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
