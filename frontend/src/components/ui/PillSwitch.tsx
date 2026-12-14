import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react';
import { useRef, useState, useCallback, useLayoutEffect, useEffect } from 'react';
import { C, TB, SHADOW, SP, FS } from '../../lib/design';

// === Pill / сегмент-переключатель: единый стиль дорожки и активного сегмента ===
// icon (опционально) рисуется слева от подписи — stroke-иконки в общем стиле (currentColor).
// Активный сегмент — отдельная «пилюля» (thumb), которая физически скользит между
// вариантами: позиция и ширина меряются по реальным кнопкам в DOM, поэтому число
// сегментов и ширина лейблов произвольны (3-й раздел заведётся сам).
// При draggable пилюлю можно таскать пальцем/мышью — на отпускании прилипает к
// ближайшему сегменту.
const PILL_EASE = 'cubic-bezier(.32,.72,0,1)';        // «пружинистое» скольжение
const PILL_DRAG_THRESHOLD = 3;                        // px, отделяет тап от перетаскивания
// Сглаживание перетекания формы при drag: у краёв (возле сегмента) — мягкое
// прилипание к его форме, разгон/торможение в середине перехода.
const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

type PillGeom = { left: number; width: number };
// Память позиции пилюли ВНЕ React, по persistKey. Нужна для переключателей, которые
// перемонтируются при смене экрана (хаб «Чаты|Проекты» живёт в разных страницах):
// новый инстанс стартует с позиции старого и на следующем кадре съезжает к своей —
// так тап между вкладками анимируется, а не перескакивает.
const pillMemory = new Map<string, PillGeom>();

export function PillSwitch<T extends string>({ value, options, onChange, fill, isMobile, draggable, persistKey, compact, autoCompact, iconsOnly, variant = 'default', renderOption }: {
  value: T;
  // testId — якорь кнопки сегмента для тестов/e2e (фильтр каталога специальностей
  // несёт studio-filter-* по якорям М1); не задан — атрибута у кнопки нет
  options: { value: T; label: string; icon?: ReactNode; title?: string; testId?: string }[];
  onChange: (v: T) => void;
  fill?: boolean;
  isMobile?: boolean;
  draggable?: boolean;
  persistKey?: string;
  compact?: boolean;
  /** Авто-компакт: включает compact при переполнении трека */
  autoCompact?: boolean;
  /** Только иконки у всех сегментов (узкие тулбары); подпись уезжает в title/aria-label */
  iconsOnly?: boolean;
  variant?: 'default' | 'hub';
  /** Кастомный рендер конкретного сегмента (вернуть null — обычная кнопка). Активный
   *  кастомный сегмент рисует свой фон и подавляет скользящую пилюлю под собой. */
  renderOption?: (opt: { value: T; label: string; icon?: ReactNode }, active: boolean) => ReactNode;
}) {
  const hub = variant === 'hub';
  const trackRef = useRef<HTMLDivElement>(null);
  // Скрытый эталон полнотекстового ряда — по нему меряем «влезает ли текст».
  // Мерить видимые кнопки нельзя: (1) в них попадает absolute-пилюля, (2) в компакте
  // они уже сжаты до иконок → замер осциллирует. Эталон всегда полнотекстовый и вне потока.
  const measureRef = useRef<HTMLDivElement>(null);
  const [overflowCompact, setOverflowCompact] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  // compact форсирует (мобила), autoCompact ДОБАВЛЯЕТ детект переполнения
  // (планшет — пока влезает полнотекст, при переполнении → иконки). Семантика
  // «||»: явное false от compact не блокирует autoCompact (старая версия через
  // ?? давала мёртвую ветку — explicit false nullish не считается). Двойное
  // отрицание даёт корректный boolean на десктопе (undefined || … → false).
  const effectiveCompact = !!(compact || (autoCompact && overflowCompact));

  // Авто-детект переполнения: натуральная ширина полнотекстового ряда vs доступная ширина трека.
  // −24 — запас до визуального прижатия ряда к краям хедера: компакт должен
  // включиться заранее, до того как пилюли упрутся в края.
  useEffect(() => {
    if (!autoCompact) return;
    const track = trackRef.current;
    const probe = measureRef.current;
    if (!track || !probe) return;
    const measure = () => setOverflowCompact(probe.offsetWidth > track.clientWidth - 24);
    measure();
    // В окружении node (vitest) ResizeObserver нет — первичный замер выше уже прошёл,
    // а перемер по ресайзу недоступен (тот же guard, что у эффекта пилюли ниже)
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(track);
    return () => ro.disconnect();
  }, [autoCompact, options, isMobile, fill]);
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const suppressClick = useRef(false);               // гасим клик, если это был drag

  // -1 = value вне options (например, активен раздел без вкладки в таббаре) —
  // пилюля не рисуется и никто не подсвечен, вместо ложной подсветки первого сегмента
  const activeIndex = options.findIndex(o => o.value === value);
  // Геометрия покоящейся пилюли (по активному сегменту). Стартовое значение — из памяти
  // (позиция на прошлом экране), чтобы новый инстанс доехал до места, а не возник на нём.
  const [thumb, setThumb] = useState<PillGeom | null>(() => (persistKey ? pillMemory.get(persistKey) ?? null : null));
  // Геометрия во время перетаскивания (null — когда не тащим).
  const [drag, setDrag] = useState<PillGeom | null>(null);
  // Подсветка текста: на кого «нацелена» пилюля прямо сейчас (при drag — ближайший).
  const [highlight, setHighlight] = useState(activeIndex);
  const thumbRef = useRef(thumb);
  useEffect(() => { thumbRef.current = thumb; }, [thumb]);

  // Ставит пилюлю на активный сегмент (меряя его по DOM). Если пилюля уже где-то стоит
  // и позиция сменилась — оставляем прошлый кадр отрисоваться и на след. кадре съезжаем
  // (rAF), тогда CSS-transition отрабатывает переезд. Работает для любого числа опций.
  const labelsKey = options.map(o => o.label).join('|');
  useLayoutEffect(() => {
    // Активного сегмента нет — прячем пилюлю (и чистим память позиции, чтобы новый
    // инстанс не возник на чужом месте)
    if (activeIndex < 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- геометрия пилюли меряется по DOM, при рендере не вычисляется
      setThumb(null);
      if (persistKey) pillMemory.delete(persistKey);
      return;
    }
    const btn = btnRefs.current[activeIndex];
    if (!btn) return;
    const next: PillGeom = { left: btn.offsetLeft, width: btn.offsetWidth };
    if (persistKey) pillMemory.set(persistKey, next);
    const prev = thumbRef.current;
    if (prev && (prev.left !== next.left || prev.width !== next.width)) {
      const id = requestAnimationFrame(() => setThumb(next));
      return () => cancelAnimationFrame(id);
    }
    setThumb(next);
  }, [activeIndex, labelsKey, isMobile, fill, persistKey, compact]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- highlight при drag намеренно расходится с активным сегментом
  useEffect(() => { setHighlight(activeIndex); }, [activeIndex]);

  // Пересчёт при ресайзе контейнера (адаптив, смена шрифта/масштаба) — мгновенно.
  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const btn = btnRefs.current[activeIndex];
      if (!btn) return;
      const g: PillGeom = { left: btn.offsetLeft, width: btn.offsetWidth };
      if (persistKey) pillMemory.set(persistKey, g);
      setThumb(g);
    });
    ro.observe(track);
    return () => ro.disconnect();
  }, [activeIndex, persistKey]);

  // Индекс сегмента, чей центр ближе всего к заданной X (для прилипания).
  const nearestIndex = useCallback((centerX: number) => {
    let best = activeIndex, bestDist = Infinity;
    btnRefs.current.forEach((b, i) => {
      if (!b) return;
      const c = b.offsetLeft + b.offsetWidth / 2;
      const d = Math.abs(c - centerX);
      if (d < bestDist) { bestDist = d; best = i; }
    });
    return best;
  }, [activeIndex]);

  // Активный сегмент с кастомным контентом (напр. зона проектов): рисует свой фон,
  // поэтому скользящую пилюлю под ним не показываем и drag от него не начинаем.
  const activeCustom = !!(renderOption && activeIndex >= 0 && renderOption(options[activeIndex], true) != null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggable || !thumb || activeCustom || e.button !== 0) return;
    e.preventDefault();
    // Снимок геометрии всех сегментов на момент старта.
    const rects = (btnRefs.current.filter(Boolean) as HTMLButtonElement[])
      .map(b => ({ left: b.offsetLeft, width: b.offsetWidth, center: b.offsetLeft + b.offsetWidth / 2 }));
    if (!rects.length) return;
    const startX = e.clientX;
    const startCenter = thumb.left + thumb.width / 2;  // центр пилюли следует за пальцем
    const minC = rects[0].center;
    const maxC = rects[rects.length - 1].center;
    let curCenter = startCenter;
    let lastGeom: PillGeom | null = null;             // последняя форма пилюли под пальцем
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (Math.abs(dx) > PILL_DRAG_THRESHOLD) moved = true;
      curCenter = Math.max(minC, Math.min(maxC, startCenter + dx));
      // Между какими соседними сегментами сейчас центр — и насколько (t).
      let i = 0;
      while (i < rects.length - 1 && rects[i + 1].center <= curCenter) i++;
      if (i >= rects.length - 1) {
        const last = rects[rects.length - 1];
        lastGeom = { left: last.left, width: last.width };
        setHighlight(rects.length - 1);
      } else {
        const a = rects[i], b = rects[i + 1];
        const t = (curCenter - a.center) / (b.center - a.center);
        const e = easeInOutCubic(t);
        // Пилюля плавно перетекает из формы a в форму b — и ширина, и позиция (со сглаживанием).
        lastGeom = { left: a.left + (b.left - a.left) * e, width: a.width + (b.width - a.width) * e };
        setHighlight(t < 0.5 ? i : i + 1);
      }
      setDrag(lastGeom);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDrag(null);
      if (moved) {
        suppressClick.current = true;                 // не дать сработать клику после drag
        setTimeout(() => { suppressClick.current = false; }, 0);
        // Позиция отпускания → в память, чтобы новый инстанс (при смене экрана) доехал
        // с неё до финального сегмента, а не отпрыгнул к старому активному.
        if (persistKey && lastGeom) pillMemory.set(persistKey, lastGeom);
        const idx = nearestIndex(curCenter);
        const opt = options[idx];
        if (opt && opt.value !== value) onChange(opt.value);
        else setHighlight(activeIndex);               // вернулись на тот же — вернуть подсветку
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const geom = activeCustom ? null : (drag ?? thumb);

  return (
    <div
      ref={trackRef}
      onPointerDown={onPointerDown}
      style={{
        position: 'relative', display: 'flex', gap: 3,
        background: hub ? 'transparent' : TB.pillTrack,
        borderRadius: TB.pillRadius + 1, padding: 3,
        flexShrink: 0, width: fill ? '100%' : undefined, boxSizing: 'border-box',
        touchAction: draggable ? 'none' : undefined,  // не даём странице скроллиться при drag
        // Замерный эталон autoCompact шире трека (натуральная ширина полнотекстового
        // ряда): без обрезки он раздувает scrollWidth скролл-контейнера предков —
        // на 360 форма получала горизонтальное переполнение от невидимого эталона
        overflow: autoCompact ? 'hidden' : undefined,
      }}
    >
      {/* Скрытый эталон: полнотекстовый ряд без fill — по нему решаем, включать ли компакт */}
      {autoCompact && (
        <div ref={measureRef} aria-hidden style={{
          position: 'absolute', visibility: 'hidden', pointerEvents: 'none', top: 0, left: 0,
          display: 'flex', gap: 3, whiteSpace: 'nowrap',
        }}>
          {options.map((opt, i) => (
            <span key={i} style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, boxSizing: 'border-box',
              padding: isMobile ? '8px 12px' : '6px 12px', fontSize: 13, fontWeight: 600,
            }}>
              {opt.label}
            </span>
          ))}
        </div>
      )}
      {/* Скользящая пилюля */}
      {geom && (
        <div
          aria-hidden
          style={{
            position: 'absolute', top: 3, bottom: 3,
            left: geom.left, width: geom.width,
            background: hub ? C.navActive : TB.pillThumbBg,
            boxShadow: hub ? `${SHADOW.card}, inset 0 0 0 1px ${C.navActiveEdge}` : TB.pillThumbShadow,
            borderRadius: TB.pillRadius - 2,
            transition: drag ? 'none' : `left 0.32s ${PILL_EASE}, width 0.32s ${PILL_EASE}`,
            cursor: draggable ? (drag ? 'grabbing' : 'grab') : undefined,
            zIndex: 0,
          }}
        />
      )}
      {options.map((opt, i) => {
        const active = highlight === i;
        // Кастомный сегмент (напр. зона проектов): рендерим свой контент вместо кнопки.
        // Держим ref для геометрии соседей, но своих кнопок/фона PillSwitch не навязывает.
        const custom = renderOption ? renderOption(opt, opt.value === value) : null;
        if (custom != null) {
          return (
            <div key={opt.value} ref={el => { btnRefs.current[i] = el as unknown as HTMLButtonElement; }}
              style={{ position: 'relative', zIndex: 1, flex: fill ? 1 : undefined, display: 'inline-flex', alignItems: 'center' }}>
              {custom}
            </div>
          );
        }
        // В compact подпись привязана к value (не к highlight): при drag ширины
        // сегментов не меняются под пальцем — снапшот rects остаётся валидным
        const showLabel = iconsOnly ? false : (!effectiveCompact || opt.value === value);
        // В полном режиме — текст без иконок (как на десктопе, ~24px экономии на пилюле);
        // иконки показываются только когда включился compact (либо iconsOnly безусловно).
        const showIcon = iconsOnly ? true : (effectiveCompact ? opt.value !== value : !autoCompact);
        return (
          <button key={opt.value} ref={el => { btnRefs.current[i] = el; }}
            onClick={() => { if (suppressClick.current) return; onChange(opt.value); }}
            onMouseEnter={hub ? () => setHovered(i) : undefined}
            onMouseLeave={hub ? () => setHovered(h => (h === i ? null : h)) : undefined}
            aria-label={opt.label}
            data-testid={opt.testId}
            title={iconsOnly ? (opt.title ?? opt.label) : undefined}
            style={{
              position: 'relative', zIndex: 1,
              flex: fill ? 1 : undefined,
              padding: iconsOnly ? (isMobile ? `${SP.sm}px ${SP.md}px` : `${SP.xs}px ${SP.sm}px`)
                : effectiveCompact ? (showLabel ? '0 12px' : '0 11px')
                : isMobile ? '8px 12px' : '6px 12px',
              minHeight: iconsOnly ? (isMobile ? TB.iconHitMobile : TB.iconHitDesktop)
                : effectiveCompact ? TB.iconHitMobile
                : isMobile ? TB.iconHitMobile : TB.iconHitDesktop,
              // Тач-цель: в компакте неактивный сегмент — одна иконка, без minWidth он уже 40
              minWidth: effectiveCompact ? TB.iconHitMobile : undefined,
              borderRadius: TB.pillRadius - 2, border: 'none', cursor: 'pointer',
              fontSize: effectiveCompact ? FS.sm : FS.base, fontWeight: 600, fontFamily: 'inherit', whiteSpace: 'nowrap',
              transition: 'color 0.15s, background 0.15s',
              // hub: неактивная вкладка отзывается на наведение подложкой bgSelected
              background: hub && !active && hovered === i ? C.bgSelected : 'transparent',
              color: active ? (hub ? C.onNavActive : C.textHeading) : C.textSecondary,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              touchAction: draggable ? 'none' : undefined,
            }}
          >
            {showIcon && opt.icon}
            {showLabel && opt.label}
          </button>
        );
      })}
    </div>
  );
}
