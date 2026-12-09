import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Cpu } from 'lucide-react';
import { modelLabel, useModels, type ModelOption } from '../lib/models';
import { TIER_ORDER, TIER_TITLE, useTierModels, type ModelTierKey } from '../lib/modelTiers';
import { TIERS } from '../lib/modelProvidersShared';
import { C, R, FONT, FS, SP } from '../lib/design';
import { api, type ModelTiers } from '../lib/api';
import { showToast } from '../lib/toast';
import { MobileSheet } from './ui/MobileSheet';
import { EmptyState } from './ui';
import { MobileToolbarHeader } from './Toolbar';
import { ICON_SIZE, ICON_STROKE } from './ui/icons';

// Выбор уровня модели (сильная/средняя/слабая) у задачи и персоны. Строки-карточки
// как в ModelPicker: слева название уровня, справа — модель, которая за ним стоит сейчас
// (личный уровень пользователя поверх общего). Пустое значение = «По умолчанию»:
// модель возьмётся от исполнителя и назначения места.
interface Props {
  value: ModelTierKey | '';
  onChange: (v: ModelTierKey | '') => void;
  // Подпись пункта «По умолчанию» — контекст решает, чей дефолт (место задач / персона)
  defaultHint?: string;
}

export function ModelTierPicker({ value, onChange, defaultHint }: Props) {
  // Подписи моделей приходят из каталога — подписываемся, чтобы обновиться после его загрузки
  useModels();
  const tierModels = useTierModels();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <TierRow
        title="По умолчанию"
        note={defaultHint}
        active={value === ''}
        onClick={() => onChange('')}
      />
      {TIER_ORDER.map(t => (
        <TierRow
          key={t}
          title={TIER_TITLE[t]}
          note={tierModels[t] ? modelLabel(tierModels[t]) : 'не задана — выберет Claude Code сам'}
          strongNote={!!tierModels[t]}
          active={value === t}
          onClick={() => onChange(t)}
        />
      ))}
    </div>
  );
}

// === Модели проекта (П8, screens-project.md `pmodels` и `pick`) ===
//
// Личные слоты сильная/средняя/слабая (PUT /me/model-tiers). Какая модель стоит за
// слотом, решает ТОЛЬКО сервер (UserModelTierResolver) — фронт хранит слот и не
// повторяет эту логику (контракт постановки П8).

export type SlotLoadState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; tiers: ModelTiers };

// Состояние слотов + выбор модели под гонку (конкурентность П8):
//   • два быстрых выбора — побеждает последний (оптимистичная запись на месте);
//   • поздний ответ первого запроса не перетирает второй — номер запроса (reqRef);
//   • ошибка — значение откатывается, тост-ошибка.
export function useProjectModelSlots() {
  const [state, setState] = useState<SlotLoadState>({ status: 'loading' });
  // Зеркало состояния под колбэки: pick читает текущий слот без замыкания на устаревшем state
  const stateRef = useRef(state);
  // Номер запроса к слотам: растёт на каждый reload и pick; ответ живёт, пока номер не сменился
  const reqRef = useRef(0);

  const apply = useCallback((next: SlotLoadState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const reload = useCallback(async () => {
    const n = ++reqRef.current;
    try {
      const tiers = await api.meModelTiers.get();
      if (n === reqRef.current) apply({ status: 'ready', tiers });
    } catch {
      if (n === reqRef.current) apply({ status: 'error' });
    }
  }, [apply]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- загрузка слотов при монтировании экрана
  useEffect(() => { void reload(); }, [reload]);

  const pick = useCallback((tier: ModelTierKey, model: string) => {
    const cur = stateRef.current;
    if (cur.status !== 'ready') return;
    const before = cur.tiers;
    const n = ++reqRef.current;
    // Оптимистично: слот меняется на месте, шторка закрывается не дожидаясь сервера
    apply({ status: 'ready', tiers: { ...before, [tier]: model } });
    api.meModelTiers.save({ [tier]: model })
      .then(saved => {
        // Поздний ответ устаревшего запроса отбрасываем номером: иначе он перетёр бы выбор
        if (n !== reqRef.current) return;
        apply({ status: 'ready', tiers: saved });
      })
      .catch(() => {
        if (n !== reqRef.current) return;
        apply({ status: 'ready', tiers: before });
        showToast('Модель не сохранена', 'Выбор не записался на сервере — слот остался прежним.', 'error');
      });
  }, [apply]);

  return { state, pick, reload };
}

// Шторка выбора модели (слой `pick`): в половину, с именем слота; модели строками 56
// с отметкой выбранной. Выбор меняет слот на месте и закрывает шторку.
export function ModelPickSheet({ tier, current, models, onClose, onPick }: {
  tier: ModelTierKey;
  current: string | null;
  models: ModelOption[];
  onClose: () => void;
  onPick: (tier: ModelTierKey, model: string) => void;
}) {
  const options: { value: string; label: string }[] = [
    { value: '', label: 'Не задана — выберет Claude Code сам' },
    ...models.map(m => ({ value: m.value, label: m.label })),
  ];
  return (
    <MobileSheet
      onClose={onClose}
      defaultHeight="half"
      title={TIERS[tier].title}
      subtitle={TIERS[tier].hint}
      ariaLabel={`Выбор модели: ${TIERS[tier].title}`}
    >
      <div style={{ padding: `${SP.sm}px ${SP.lg}px ${SP.lg}px`, display: 'flex', flexDirection: 'column' }}>
        {options.map(o => {
          const active = (current ?? '') === o.value;
          return (
            <button
              key={o.value || '·'}
              type="button"
              data-testid="model-pick-row"
              onClick={() => { onPick(tier, o.value); onClose(); }}
              style={{
                minHeight: 56, width: '100%', display: 'flex', alignItems: 'center', gap: SP.md,
                border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left',
                fontFamily: FONT.sans, padding: 0,
              }}
            >
              <span style={{
                flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: active ? 600 : 500,
                color: active ? C.textHeading : C.textPrimary,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>{o.label}</span>
              {active && (
                <Check size={ICON_SIZE.md} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.accent }} />
              )}
            </button>
          );
        })}
      </div>
    </MobileSheet>
  );
}

// Подпись-капс секции (как .cap макета project.html)
function Cap({ children }: { children: string }) {
  return (
    <div style={{
      fontSize: FS.xxs, fontWeight: 700, color: C.textMuted, letterSpacing: '0.08em',
      textTransform: 'uppercase', fontFamily: FONT.sans,
    }}>{children}</div>
  );
}

// Экран «Модели проекта» (pmodels): слоты строками 56 (для чего слот, выбранная модель),
// цепочка фолбэка; тап по слоту — шторка выбора. Четыре состояния по спеке.
export function ProjectModelsScreen({ onBack }: { onBack: () => void }) {
  const { state, pick, reload } = useProjectModelSlots();
  const models = useModels();
  const [pickTier, setPickTier] = useState<ModelTierKey | null>(null);

  const chainLabel = (v: string | null) => (v ? modelLabel(v) : 'не задана');

  const body = (() => {
    if (state.status === 'loading') {
      // Загрузка — скелеты 56 (макет: sk [4, 56])
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.lg }}>
          {[0, 1, 2, 3].map(i => (
            <div key={i} aria-hidden className="cc-skeleton" data-testid="model-slot-skeleton"
              style={{ height: 56, borderRadius: R.lg, background: C.bgSelected }} />
          ))}
        </div>
      );
    }
    if (state.status === 'error') {
      return (
        <EmptyState isMobile error icon={<Cpu size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
          title="Не удалось загрузить" subtitle="Модели не загрузились. Проверьте связь и повторите."
          onRetry={reload} />
      );
    }
    if (models.length === 0) {
      return (
        <EmptyState isMobile icon={<Cpu size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
          title="Моделей нет" subtitle="Ни один поставщик не включён — админ подключает их в «Поставщиках моделей»." />
      );
    }
    const tiers = state.tiers;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, padding: SP.lg }}>
        <Cap>Слоты</Cap>
        <div style={{ background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, overflow: 'hidden' }}>
          {TIER_ORDER.map((t, i) => (
            <button
              key={t}
              type="button"
              data-testid="model-slot-row"
              onClick={() => setPickTier(t)}
              style={{
                minHeight: 56, width: '100%', display: 'flex', alignItems: 'center', gap: SP.md,
                padding: `0 ${SP.lg}px`, border: 'none', textAlign: 'left', cursor: 'pointer',
                background: 'transparent', fontFamily: FONT.sans,
                borderBottom: i < TIER_ORDER.length - 1 ? `1px solid ${C.borderLight}` : 'none',
              }}
            >
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading }}>{TIERS[t].title}</span>
                <span style={{ fontSize: FS.xs, color: C.textMuted }}>{TIERS[t].hint}</span>
              </span>
              <span style={{
                flexShrink: 1, minWidth: 0, maxWidth: '45%', fontSize: FS.sm, fontFamily: FONT.mono,
                color: tiers[t] ? C.textSecondary : C.textMuted,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>{tiers[t] ? modelLabel(tiers[t]) : 'не задана'}</span>
              <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} />
            </button>
          ))}
        </div>
        <Cap>Фолбэк</Cap>
        <div style={{
          background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
          padding: `${SP.md}px ${SP.lg}px`, display: 'flex', alignItems: 'center', gap: SP.md,
        }}>
          <span style={{ fontSize: FS.sm, fontWeight: 600, color: C.textHeading, flexShrink: 0 }}>Цепочка</span>
          <span style={{
            flex: 1, minWidth: 0, fontSize: FS.sm, fontFamily: FONT.mono, color: C.textSecondary,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{chainLabel(tiers.strong)} → {chainLabel(tiers.medium)}</span>
        </div>
      </div>
    );
  })();

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: C.bgMain }}>
      <MobileToolbarHeader title="Модели проекта" onBack={onBack} backLabel="К настройкам" />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>{body}</div>
      {pickTier && state.status === 'ready' && (
        <ModelPickSheet
          tier={pickTier}
          current={state.tiers[pickTier]}
          models={models}
          onClose={() => setPickTier(null)}
          onPick={pick}
        />
      )}
    </div>
  );
}

// Одна строка-карточка уровня: название + модель за уровнем (или пометка «не задана»)
function TierRow({ title, note, strongNote, active, onClick }: {
  title: string;
  note?: string;
  strongNote?: boolean;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        width: '100%', display: 'flex', alignItems: 'center', gap: 8,
        padding: '8px 11px', borderRadius: R.md, cursor: 'pointer', textAlign: 'left',
        border: `1px solid ${active ? C.accent : C.border}`,
        background: active ? C.accentLight : C.bgWhite,
      }}
    >
      <span style={{
        flex: 1, minWidth: 0, fontFamily: FONT.sans, fontSize: 13, fontWeight: 600,
        color: C.textHeading, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {title}
      </span>
      {note && (
        <span style={{
          flexShrink: 1, minWidth: 0, fontFamily: strongNote ? FONT.mono : FONT.sans,
          fontSize: 11.5, color: C.textMuted,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {note}
        </span>
      )}
    </button>
  );
}
