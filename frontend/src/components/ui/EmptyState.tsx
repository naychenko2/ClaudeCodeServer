import type { ReactNode } from 'react'
import { C, FONT, FS, R, SP } from '../../lib/design'
import { useIsMobile } from '../../lib/breakpoints'
import { Button } from './Button'

interface EmptyStateProps {
  icon: ReactNode             // SVG или emoji
  title: string
  // Обычно строка, но допустима разметка — подсветить имя файла/команду внутри текста
  subtitle?: ReactNode
  action?: ReactNode          // кнопка или ссылка (можно ряд кнопок во flex-контейнере)
  // Компактный вид (узкие сайдбары, secondary-панели): кружок 44 в нейтральной гамме,
  // заголовок мельче. На мобиле — горизонтальная строка с плиткой 40 (каркас Г).
  // Иначе — крупный дефолтный empty (центр экрана).
  compact?: boolean
  // По контенту, а не на всю высоту: нужно, когда empty-state стоит в потоке НАД
  // другим содержимым (напр. обучающие подсказки под пустой базой знаний), а не
  // один занимает всю панель. По умолчанию тянется на height:100% и центрируется.
  inline?: boolean
  // m10: override'ы для «Фич пока нет» (макет .empty.sm): заголовок 14 (не FS.lg=16)
  // и КРУГЛАЯ иконка (R.full, не R 16). Не задано — дефолтный вид compact/обычного.
  titleSize?: number
  iconRadius?: number | string
  // Мобильная ветка каркаса Г (primitives.md «EmptyState», kit.html .empty):
  // полный — плитка 56 / R.xxl / C.bgInset, заголовок PT Serif FS.xl, текст FS.base,
  // padding SP.xxl/SP.xl; компактный — в строку, плитка 40 / R.xl, заголовок sans FS.md.
  // Не задан — решает useIsMobile; явный false держит десктоп-вид.
  isMobile?: boolean
  // Вид «ошибка»: красная плитка (C.dangerBg / C.dangerText). С onRetry добавляет
  // кнопку «Повторить» (можно переименовать retryLabel).
  error?: boolean
  onRetry?: () => void
  retryLabel?: string
}

export function EmptyState({ icon, title, subtitle, action, compact, inline, titleSize, iconRadius, isMobile, error, onRetry, retryLabel }: EmptyStateProps) {
  const detected = useIsMobile()
  const mobile = isMobile ?? detected
  // Вид «ошибка»: плитка красная, действие по умолчанию — «Повторить»
  const retry = error && onRetry
    ? <Button variant="secondary" onClick={onRetry}>{retryLabel ?? 'Повторить'}</Button>
    : null

  if (mobile) {
    // Мобильный вид по kit.html: полный — вертикально, компактный — в строку.
    if (compact) {
      return (
        <div style={{ display: 'flex', alignItems: 'center', textAlign: 'left',
          padding: `${SP.md}px ${SP.lg}px`, gap: SP.md, height: inline ? undefined : '100%',
          justifyContent: inline ? 'flex-start' : 'center' }}>
          <div style={{
            width: 40, height: 40, borderRadius: R.xl,
            background: error ? C.dangerBg : C.bgInset, color: error ? C.dangerText : C.textSecondary,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}>
            {icon}
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{
              fontFamily: FONT.sans, fontWeight: 600,
              fontSize: titleSize ?? FS.md, color: C.textHeading,
            }}>{title}</div>
            {subtitle && <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.4 }}>{subtitle}</div>}
            {(action ?? retry) && <div style={{ marginTop: SP.xs }}>{action ?? retry}</div>}
          </div>
        </div>
      )
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        textAlign: 'center', padding: `${SP.xxl}px ${SP.xl}px`, gap: SP.sm,
        height: inline ? undefined : '100%' }}>
        <div style={{
          width: 56, height: 56, borderRadius: R.xxl,
          background: error ? C.dangerBg : C.bgInset, color: error ? C.dangerText : C.textSecondary,
          display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: SP.sm,
        }}>
          {icon}
        </div>
        <div style={{
          fontFamily: FONT.serif, letterSpacing: '-0.01em', fontWeight: 700,
          fontSize: titleSize ?? FS.xl, color: C.textHeading,
        }}>{title}</div>
        {subtitle && <div style={{ fontSize: FS.base, color: C.textSecondary, lineHeight: 1.5, maxWidth: 240 }}>{subtitle}</div>}
        {(action ?? retry) && <div style={{ marginTop: SP.sm }}>{action ?? retry}</div>}
      </div>
    )
  }

  return (
    <div style={{ display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center',
      textAlign:'center', padding: compact ? 24 : 40, gap:8, height: inline ? undefined : '100%' }}>
      <div style={{
        width: compact ? 44 : 56, height: compact ? 44 : 56,
        borderRadius: iconRadius ?? 16,
        background: error ? C.dangerBg : (compact ? C.bgSelected : C.bgPanel),
        color: error ? C.dangerText : (compact ? C.textMuted : C.accent),
        display:'flex', alignItems:'center', justifyContent:'center', marginBottom:8,
      }}>
        {icon}
      </div>
      <div style={{
        fontFamily:FONT.serif, letterSpacing:'-0.01em',
        fontWeight: compact ? 700 : 500,
        fontSize: titleSize ?? (compact ? FS.lg : 21),
        color: compact ? C.textHeading : C.textPrimary,
      }}>{title}</div>
      {subtitle && <div style={{ fontSize: compact ? FS.sm : 13.5, color:C.textSecondary, lineHeight:1.5, maxWidth:240 }}>{subtitle}</div>}
      {(action ?? retry) && <div style={{ marginTop:12 }}>{action ?? retry}</div>}
    </div>
  )
}
