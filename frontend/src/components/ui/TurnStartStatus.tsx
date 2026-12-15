import type { StartPhase } from '../../features/chat/types';
import { C, FONT, FS, SP } from '../../lib/design';
import { LiveDot } from './LiveDot';

// Тексты фаз старта хода. Утверждены Софьей 16.11.
export const START_PHASE_LABEL: Record<StartPhase, string> = {
  queued: 'В очереди — сначала доработает предыдущий ход',
  context: 'Собираю контекст…',
  launching: 'Запускаю…',
  waiting: 'Жду ответ модели…',
};

// Порядок фаз в стеке подписей. Все четыре подписи всегда в разметке (в одной ячейке
// grid) — ячейка равна самой высокой подписи, и высота строки НЕ меняется при смене
// фазы (дефект b1b799f7: длинная queued-подпись на узкой ленте переносилась на две
// строки, остальные — на одну, и лента дёргалась на каждом переходе фазы).
const PHASES: StartPhase[] = ['queued', 'context', 'launching', 'waiting'];

// Строка статуса старта хода: дышащая точка и подпись фазы, без таймера (секунды ожидание
// не сократят, а нервничать заставят). Текст переносится — на 360 px не выходит за ленту.
// Типографика — по строке «Размышление» (case 'thinking' в ChatItemView): 11 px, FONT.sans,
// C.textMuted, отступ 2px 0, gap 5, без рамки и фона; строка не кликабельна.
//
// retired — заглушка (tombstone, дефект 6bf8053c): первое событие ответа (done) больше не
// снимает строку из ленты, а прячет её через visibility:hidden — разметка и высота строки
// сохраняются, лента не дёргается в момент «статус → текст». Подпись при этом невидима
// человеку и скринридеру (visibility + aria-hidden). Убирает заглушку только конец хода
// (dropLocalTurnQueue) или смена чата. Исключение — done по ещё не начатому (queued) ходу:
// он снимает строку целиком (редьюсер) — ход, отменённый до старта, закрывать нечем.
export function TurnStartStatus({ phase, retired }: { phase: StartPhase; retired?: boolean }) {
  const label = START_PHASE_LABEL[phase];
  return (
    <div data-testid="turn-start-status" data-phase={phase} data-retired={retired === true ? '' : undefined}
      aria-hidden={retired === true ? true : undefined} style={{
      alignSelf: 'flex-start', maxWidth: '100%', display: 'flex', alignItems: 'center', gap: 5,
      padding: `${SP.xxs}px 0`, fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.sans,
      ...(retired === true ? { visibility: 'hidden' as const } : {}),
    }}>
      {/* Контейнер 11×11 под точкой — та же высота, что и иконка 11×11 у «Размышления»:
          строка не «прыгает» по вертикали рядом с блоком thinking */}
      <span style={{
        width: 11, height: 11, flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>
        <LiveDot color={C.textMuted} label={label} />
      </span>
      {/* Стек подписей — все фазы в одной ячейке grid: высота ячейки равна
          высоте САМОЙ высокой подписи при текущей ширине, поэтому смена фазы (queued →
          context → launching → waiting) не меняет ни высоту, ни раскладку строки.
          Скрытые подписи невидимы и скринридеру (visibility:hidden), видимая — текущая. */}
      <span style={{ display: 'grid', minWidth: 0, overflowWrap: 'anywhere' }}>
        {PHASES.map(p => (
          <span key={p} data-phase-label={p} aria-hidden={p !== phase ? true : undefined} style={{
            gridArea: '1 / 1',
            visibility: p === phase ? 'visible' : 'hidden',
          }}>{START_PHASE_LABEL[p]}</span>
        ))}
      </span>
    </div>
  );
}
