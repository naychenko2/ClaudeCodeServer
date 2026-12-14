// Вкладка «Модели и цепочки» студии персоны (макет personas-canvas, routesCard):
// карточка «Новый чат» с активной цепочкой и три строки уровней. ВСЕ значения — из
// серверного превью (GET /api/models/preview, ModelsController.Preview): модель,
// tierOrigin, effortSource, effortApplied, preset, chain. Клиент не пересчитывает
// назначения; при недоступном превью строка честно показывает ошибку, а не угадывает.
//
// Смежные редакторы (настройки моделей персоны, расходы, цепочки пресетов) НЕ заменяются:
// вкладка даёт точки входа и подписи (onOpenModelsEditor, onOpenSpend).

import { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import type { Persona } from '../../../types';
import { api } from '../../../lib/api';
import { C, FONT, FS, R, SP } from '../../../lib/design';
import { TIER_ORDER, type ModelTierKey } from '../../../lib/modelTiers';
import { USAGE } from '../../../lib/models';
import type { ModelPreviewResponse } from '../../../features/specialties/types';
import {
  buildChainRow, HOW_MODEL_CHOSEN, PREVIEW_EMPTY_TEXT, PREVIEW_ERROR_TEXT,
  PREVIEW_LOADING_TEXT, tierTitleOf, type ChainRowModel, type ChainRowStatus,
} from './modelsTabModel';
import type { StudioRights } from './studioTabsModel';

// Состояние одной строки превью: ключ — '' (база, «Новый чат») или tier
type RowState = { status: ChainRowStatus; data: ModelPreviewResponse | null };

const ROW_KEYS: { key: '' | ModelTierKey; title: string }[] = [
  { key: '', title: 'Новый чат' },
  ...TIER_ORDER.map(t => ({ key: t as '' | ModelTierKey, title: tierTitleOf(t) })),
];

export function PersonaModelsTab({ persona, specialtyName, isMobile, rights, onOpenModelsEditor, onOpenSpend }: {
  persona: Persona;
  // Имя роли персоны (для подписи «от специальности «…»»); нет специальности — undefined
  specialtyName?: string;
  isMobile?: boolean;
  // Права per-action студии: точка входа «Настроить» видна только при editModelTier
  rights: StudioRights;
  // Точки входа в ДЕЙСТВУЮЩИЕ редакторы (не заменяются здесь):
  onOpenModelsEditor?: () => void;
  onOpenSpend?: () => void;
}) {
  const [rows, setRows] = useState<Record<string, RowState>>({});
  // Поколение загрузки (R2-1): при смене персоны эффект поднимает счётчик, и каждый
  // fetchRow берёт его снимок на входе. Поздний ответ прежней персоны приходит уже
  // с другим поколением и отбрасывается — новое состояние не перетирается.
  const genRef = useRef(0);

  const fetchRow = useCallback(async (key: string) => {
    const gen = genRef.current;
    try {
      const data = await api.models.preview({
        personaId: persona.id,
        place: USAGE.chatPersona,
        ...(key ? { tier: key } : {}),
      });
      if (genRef.current !== gen) return;
      setRows(prev => ({ ...prev, [key]: { status: 'ok', data } }));
    } catch {
      if (genRef.current !== gen) return;
      setRows(prev => ({ ...prev, [key]: { status: 'error', data: null } }));
    }
  }, [persona.id]);

  // Загрузка всех строк при смене персоны; повторные входы — без повторных запросов
  useEffect(() => {
    // Смена персоны: прежнее поколение недействительно, сбрасываем строки и грузим заново
    genRef.current += 1;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- начальная загрузка превью вкладки
    setRows({});
    for (const r of ROW_KEYS) void fetchRow(r.key);
  }, [fetchRow]);

  const base = rows[''];
  // Активный уровень («· основная» у строки) — из поля tier ответа базы, не угадывается
  const activeTier: ModelTierKey | null =
    base?.status === 'ok' && (base.data?.tier === 'strong' || base.data?.tier === 'medium' || base.data?.tier === 'weak')
      ? base.data.tier : null;

  return (
    <div data-testid="models-tab" style={{ display: 'flex', flexDirection: 'column', gap: SP.lg }}>
      {/* Шапка вкладки + точки входа в смежные редакторы */}
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 700, color: C.textPrimary }}>
          Модели и цепочки
        </span>
        <span style={{ flex: 1 }} />
        {rights.editModelTier && onOpenModelsEditor && (
          <button type="button" onClick={onOpenModelsEditor} data-testid="models-open-editor" style={entryBtn(isMobile)}>
            <SlidersHorizontal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            Настроить
          </button>
        )}
        {onOpenSpend && (
          <button type="button" onClick={onOpenSpend} data-testid="models-open-spend" style={entryBtn(isMobile)}>
            Расходы
          </button>
        )}
      </div>

      {/* Карточка «Новый чат»: активная цепочка и источники из превью */}
      <ChainCard row={buildChainRow(
        base?.status === 'ok' ? 'data' : (base?.status ?? 'loading'), base?.data ?? null,
        { title: activeTier ? `Новый чат · ${tierTitleOf(activeTier)}` : 'Новый чат', specialtyName,
      })} isMobile={isMobile} />

      {/* Строки уровней */}
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {TIER_ORDER.map(t => {
          const st = rows[t];
          const row = buildChainRow(
            st?.status === 'ok' ? 'data' : (st?.status ?? 'loading'), st?.data ?? null,
            { title: tierTitleOf(t), specialtyName },
          );
          return (
            <div key={t} data-testid={`models-tier-${t}`} style={{ padding: `${SP.sm}px 0`, borderTop: `1px solid ${C.borderLight}` }}>
              <TierRow row={row} active={activeTier === t} onRetry={() => void fetchRow(t)} />
            </div>
          );
        })}
      </div>

      {/* Пояснение выбора — подпись из макета; формула резолва на бэке */}
      <details style={{ fontFamily: FONT.sans }}>
        <summary style={{ cursor: 'pointer', minHeight: 40, display: 'flex', alignItems: 'center', fontSize: FS.sm, color: C.textSecondary }}>
          {HOW_MODEL_CHOSEN.summary}
        </summary>
        <p style={{ fontSize: FS.base, lineHeight: 1.55, color: C.textPrimary, margin: `${SP.xs}px 0` }}>
          {HOW_MODEL_CHOSEN.text}
        </p>
        <small style={{ display: 'block', color: C.textSecondary, fontSize: FS.sm }}>{HOW_MODEL_CHOSEN.note}</small>
      </details>
    </div>
  );
}

// Карточка «Новый чат» (chainBox макета): заголовок с уровнем, тег усилия,
// маршрут цепочки, строки источников, пометка битого пресета.
function ChainCard({ row, isMobile }: { row: ChainRowModel; isMobile?: boolean }) {
  return (
    <div data-testid="models-chain-card" style={{
      border: `1px solid ${C.border}`, background: C.bgWhite, borderRadius: R.xl,
      padding: isMobile ? SP.md : `${SP.md}px ${SP.lg}px`,
      display: 'flex', flexDirection: 'column', gap: SP.xs,
    }}>
      <RowStatus row={row} />
    </div>
  );
}

// Строка уровня: заголовок (+«· основная»), тег усилия, маршрут, источники
function TierRow({ row, active, onRetry }: {
  row: ChainRowModel; active: boolean; onRetry: () => void;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xs }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.base, fontWeight: 600, color: C.textHeading }}>
          {row.title}{active ? ' · основная' : ''}
        </span>
        {row.status === 'ok' && (
          <span style={{
            fontSize: FS.xs, color: C.textSecondary, background: C.bgSelected,
            borderRadius: 9, padding: `${SP.xxs}px ${SP.sm}px`, fontFamily: FONT.sans,
          }}>
            {row.effortTag}
          </span>
        )}
        <RowBody row={row} onRetry={onRetry} compact />
      </div>
    </div>
  );
}

// Тело строки: состояние (загрузка/ошибка/пусто) либо маршрут + источники
function RowBody({ row, onRetry, compact }: { row: ChainRowModel; onRetry?: () => void; compact?: boolean }) {
  if (row.status === 'loading') {
    return <small style={{ fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>{PREVIEW_LOADING_TEXT}</small>;
  }
  if (row.status === 'error') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.sm, fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>
        {PREVIEW_ERROR_TEXT}
        {onRetry && (
          <button type="button" onClick={onRetry} data-testid="models-retry" style={retryBtn}>
            <RotateCcw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> Повторить
          </button>
        )}
      </span>
    );
  }
  if (row.status === 'empty') {
    return <small style={{ fontSize: FS.sm, color: C.textMuted, fontFamily: FONT.sans }}>{PREVIEW_EMPTY_TEXT}</small>;
  }
  // ok: битый пресет — только заголовок-итог, маршрут не показываем (не угадываем)
  if (row.presetBroken) {
    return <small style={{ fontSize: FS.sm, color: C.danger, fontFamily: FONT.sans }}>{row.headline}</small>;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.xxs }}>
      <span style={{ fontFamily: FONT.sans, fontSize: compact ? FS.md : FS.lg, color: C.textPrimary, overflowWrap: 'anywhere' }}>
        {row.steps.map((s, i) => (
          <span key={s.id}>
            {i > 0 && <span style={{ color: C.textSecondary }}> → </span>}
            <b style={{ fontWeight: 600 }}>{s.label}</b>
          </span>
        ))}
        {row.noReserve && <small style={{ display: 'inline', marginLeft: SP.sm, color: C.textSecondary, fontSize: FS.sm }}>Без резерва</small>}
      </span>
      {row.presetName && (
        <small data-testid="models-preset-name" style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
          Цепочка «{row.presetName}»
        </small>
      )}
      {row.tierOriginLine && (
        <small data-testid="models-tier-origin" style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
          {row.tierOriginLine}
        </small>
      )}
      {row.sourceLine && (
        <small data-testid="models-source-line" style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
          {row.sourceLine}
        </small>
      )}
      {row.localHint && (
        <small data-testid="models-local-hint" style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
          На локальной модели облегчённый контекст включён всегда.
        </small>
      )}
    </div>
  );
}

// Служебная обёртка состояния для карточки «Новый чат»
function RowStatus({ row }: { row: ChainRowModel }) {
  if (row.status !== 'ok') {
    return <RowBody row={row} />;
  }
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: SP.sm, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: FONT.sans, fontSize: FS.md, fontWeight: 600, color: C.textHeading }}>{row.title}</span>
        <span style={{
          fontSize: FS.xs, color: C.textSecondary, background: C.bgSelected,
          borderRadius: 9, padding: `${SP.xxs}px ${SP.sm}px`, fontFamily: FONT.sans,
        }}>
          {row.effortTag}
        </span>
      </div>
      {/* Битый пресет (R2-3): строку-итог печатает RowBody (в цвете danger) — здесь
          не дублируем; иначе одна и та же строка-итог шла бы в карточке дважды */}
      {row.headline && !row.presetBroken && (
        <small data-testid="models-headline" style={{ fontSize: FS.sm, color: C.textSecondary, fontFamily: FONT.sans }}>
          {row.headline}
        </small>
      )}
      <RowBody row={row} />
    </>
  );
}

const entryBtn = (isMobile?: boolean): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 6,
  border: `1px solid ${C.border}`, background: 'transparent', color: C.textHeading,
  borderRadius: R.lg, padding: isMobile ? '9px 12px' : '5px 11px',
  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, cursor: 'pointer',
  minHeight: isMobile ? 40 : undefined,
});

const retryBtn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 5,
  border: 'none', background: 'transparent', color: C.accent, cursor: 'pointer',
  fontFamily: FONT.sans, fontSize: FS.sm, fontWeight: 600, padding: 0,
};