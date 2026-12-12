// Блок «Ключи медиа» вкладки «Доступ» панели «Ферма» (Д3): макет
// docs/mockups/media-keys/media-keys-v1.html и спецификация media-keys-v1-proposal.md.
// Ключ медиа открывает площадке картинки через медиа-шлюз — в отличие от ключей площадок
// (LLM) выше, у него другие вопросы админа: кто подключён, что разрешено, как закрыть
// доступ. Поэтому строка-аккордеон (~52 px): четыре факта в свёрнутом виде (имя, статус,
// дата, генерации за сутки), остальное — в раскрытии (статистика, лимиты, типы, действия).
//
// Ключ — секрет: в раскрытии только маска-метка «mgw_<id8>…» (синтетический префикс, не
// срез секрета); полный ключ показывается ОДИН раз в модалке выпуска и умирает вместе с
// её состоянием. Блок грузится отдельным запросом от ключей площадок: сбой медиа не гасит
// LLM-список и наоборот — ошибка живёт внутри своей карточки, с «Повторить».
//
// Раскрыт один ключ за раз (состояние панели, не глобальное): открытие второго закрывает
// первый, список не уезжает. Отозванный ключ остаётся в списке: раскрытие только чтение
// (маска, дата отзыва, статистика) — лимиты и типы больше ни на что не влияют.

import { useEffect, useRef, useState } from 'react';
import { Activity, Check, ChevronDown, Copy, Info, KeyRound, Lock, Plus, RefreshCw, TriangleAlert } from 'lucide-react';
import { C, FONT, FS, MODAL_W, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { api } from '../../lib/api';
import {
  Badge, Button, EmptyState, Field, IconButton, Modal, ModalActions, Notice, TextField, Toggle,
} from '../../components/ui';
import { Card } from '../localModel/Card';
import { formatKeyDate } from '../localModel/format';
import type {
  MediaGatewayInstallation, MediaGatewayInstallationsResponse,
  MediaGatewayIssueResponse, MediaGatewayStandLoad,
} from './types';
import type { LocalMediaCheckResult } from '../localMedia/types';

// Ограничение имени из InstallationStore.Issue (§Д2): пустое и >64 символов — 400.
// Макет Д1 говорил 1–60, бэкенд принимает до 64 — согласовано по бэкенду (хвосты R-Д1)
const NAME_MAX = 64;
// Пределы частоты из контроллера (MediaGatewayAdminController.SetLimits): 1–100 000
const RPM_MIN = 1;
const RPM_MAX = 100_000;
// Продуктовое умолчание сервера (InstallationStore.DefaultMaxRequestsPerMinute) —
// показывается в подсказке модалки выпуска, чтобы «пусто» не было тёмным лесом
const RPM_DEFAULT_HINT = 300;

// М7ф: подписи видов — wire-типы протокола (image/video/audio), не имена поставщиков.
// KnownKinds бэкенда (InstallationLimits) — ровно эти три; неизвестный вид из ответа
// шлюза показывается сырым значением, без выдуманной подписи
const KIND_LABELS: Record<string, { name: string; desc: string }> = {
  image: { name: 'Изображения', desc: 'Генерация и правка картинок' },
  video: { name: 'Видео', desc: 'Видео по картинке или тексту' },
  audio: { name: 'Аудио', desc: 'Речь, музыка и обработка звука' },
};

function kindLabel(kind: string): { name: string; desc: string } {
  return KIND_LABELS[kind] ?? { name: kind, desc: 'Поддерживается шлюзом' };
}

// Копирование в буфер с фактом успеха: галочка ставится только когда writeText прошёл
// (прецедент: ExternalAccessTab copyToClipboard, ProviderCard CopyCommandLink)
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// Иконка-копирование: на 1,5 с меняется на Check цветом C.successText
function CopyIconButton({ text, label, isMobile }: { text: string; label: string; isMobile: boolean }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const onCopy = async () => {
    if (!await copyToClipboard(text)) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <IconButton
      size={isMobile ? 'lg' : 'md'}
      onClick={onCopy}
      title={copied ? 'Скопировано' : 'Скопировать'}
      ariaLabel={label}
      color={copied ? C.successText : undefined}
    >
      {copied
        ? <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        : <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
    </IconButton>
  );
}

// Числовое поле лимита: нецифры не вводятся (решение макета), пустое = продуктовое умолчание
function numericOnly(set: (v: string) => void) {
  return (v: string) => set(v.replace(/\D/g, ''));
}

// «1 284» — разделитель разрядов пробел, как в макете (tabular-nums держит столбец)
function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

// Среднее время прогона: «18 с»; null — ещё нечего считать
function formatAvgSeconds(v: number | null | undefined): string {
  return v == null ? '—' : `${Math.round(v)} с`;
}

// GPU-секунды за сутки: до минуты — «30 с», дальше — минуты с округлением вверх
// (61 с — это уже «2 мин», не «1 мин»: недосчитанная минута скрывает нагрузку)
function formatGpuSeconds(sec: number): string {
  if (sec < 60) return `${sec} с`;
  return `${Math.ceil(sec / 60)} мин`;
}

// «отозван 5 дек в 14:32» — дата из formatKeyDate плюс время из ISO (локальные часы)
function formatRevokedAt(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const date = formatKeyDate(iso);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${date} в ${time}`;
}

// Подпись секции внутри раскрытия: 10/700 uppercase C.textMuted; слот справа — «Сохранить»
function SectionLabel({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.sm,
      marginBottom: 7, fontSize: FS.xxs, fontWeight: 700, letterSpacing: '0.06em',
      textTransform: 'uppercase', color: C.textMuted,
    }}>
      <span>{children}</span>
      {right}
    </div>
  );
}

// Плитка статистики: значение FS.lg/600 tabular-nums, подпись FS.xxs uppercase
function StatTile({ value, label }: { value: string; label: string }) {
  return (
    <div style={{ background: C.bgInset, borderRadius: R.lg, padding: '8px 10px', minWidth: 0 }}>
      <div style={{
        fontSize: FS.lg, fontWeight: 600, color: C.textHeading, lineHeight: 1.2,
        fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{value}</div>
      <div style={{
        marginTop: 2, fontSize: FS.xxs, lineHeight: 1.3, letterSpacing: '0.03em',
        textTransform: 'uppercase', color: C.textMuted,
      }}>{label}</div>
    </div>
  );
}

// Блок «Нагрузка стенда» (М2б) над списком ключей: сколько GPU-секунд стенд потратил
// за сутки, из них сколько забирает площадка и какова её доля; p95 ожидания очереди
// у наших (не-шлюзовых) прогонов. null у p95 — «нет данных», не ноль: прогонов
// с известными обоими временами просто не было.
function StandLoadBlock({ stand }: { stand: MediaGatewayStandLoad }) {
  const total = stand.gpuSecondsLast24Hours;
  const gateway = stand.gatewayGpuSecondsLast24Hours;
  // Доля площадки в GPU стенда; при пустом стенде делить не на что — «—»
  const share = total > 0 ? `${Math.round((gateway / total) * 100)}%` : '—';
  const p95 = stand.ownWaitP95SecondsLast24Hours;
  return (
    <div data-testid="mgk-stand-load" style={{
      background: C.bgInset, borderRadius: R.lg, padding: '8px 10px', marginBottom: SP.md,
    }}>
      <div style={{
        fontSize: FS.xxs, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
        color: C.textMuted, marginBottom: 4,
      }}>
        Нагрузка стенда
      </div>
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: '2px 6px',
        fontSize: FS.xs, color: C.textSecondary, lineHeight: 1.5,
      }}>
        <span>
          занято за сутки <b style={{ fontWeight: 600, color: C.textPrimary, fontVariantNumeric: 'tabular-nums' }}>{formatGpuSeconds(total)}</b>
        </span>
        <span style={{ color: C.textMuted }} aria-hidden>·</span>
        <span>
          из них площадки <b style={{ fontWeight: 600, color: C.textPrimary, fontVariantNumeric: 'tabular-nums' }}>{formatGpuSeconds(gateway)}</b> ({share})
        </span>
        <span style={{ color: C.textMuted }} aria-hidden>·</span>
        <span>
          p95 ожидания наших{' '}
          <b style={{ fontWeight: 600, color: C.textPrimary, fontVariantNumeric: 'tabular-nums' }}>
            {p95 == null ? 'нет данных' : formatGpuSeconds(p95)}
          </b>
        </span>
      </div>
    </div>
  );
}

// Строка результата «Проверить связь»: точка + текст. Исходы (§Д2): движок готов — успех;
// шлюз ответил, движок лёг (version есть) — warning; лимит частоты (429) — warning
// «связь есть, повторите через N с»; шлюз не ответил — danger с причиной.
// Задержка показывается, когда ручка её отдала
function CheckResultLine({ result }: { result: LocalMediaCheckResult }) {
  const latency = result.latencyMs != null ? ` · ${result.latencyMs} мс` : '';
  const ok = result.ok;
  // 429 rate_limited: шлюз ответил — связь есть, дело в окне запросов, а не в сети
  const rateLimited = !ok && result.retryAfterSeconds != null;
  // Шлюз ответил, но движок лёг: version/models уже пришли — связь видна, движок нет
  const warn = !rateLimited && !ok && result.version != null;
  const soft = warn || rateLimited;
  const color = ok ? C.successText : soft ? C.warningText : C.dangerText;
  const dot = ok ? C.success : soft ? C.warning : C.danger;
  const text = ok
    ? `Шлюз отвечает${result.version ? ` · протокол v${result.version}` : ''} · движок в работе${latency}`
    : rateLimited
      ? `Связь есть · лимит частоты — повторите через ${result.retryAfterSeconds} с${latency}`
      : warn
        ? `Шлюз на связи · движок не отвечает${latency}`
        : `${result.reason ?? 'Медиа-сервер недоступен'}${latency}`;
  return (
    <div data-testid="mgk-check-result" style={{
      display: 'flex', alignItems: 'center', gap: 6, marginTop: SP.sm,
      fontSize: FS.xs, color, lineHeight: 1.4,
    }}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', background: dot, flexShrink: 0 }} aria-hidden />
      <span>{text}</span>
    </div>
  );
}

// === Строка ключа: аккордеон ===
// Свёрнутая строка — одна кнопка на всю ширину (≥44 px): имя, статус, дата, счётчик за
// сутки и шеврон. Раскрытие — маска, статистика, лимиты, типы, действия. Отозванный —
// нейтральная строка на C.bgInsetSoft, раскрытие только чтение.

type CheckState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; result: LocalMediaCheckResult };

function MediaKeyRow({ inst, open, isMobile, servedKinds, onToggle, onRevoke, onUpdated }: {
  inst: MediaGatewayInstallation;
  open: boolean;
  isMobile: boolean;
  // М7ф: виды, которые шлюз реально исполняет (servedKinds ответа сервера)
  servedKinds: string[];
  onToggle: () => void;
  onRevoke: () => void;
  onUpdated: (updated: MediaGatewayInstallation) => void;
}) {
  const revoked = inst.revoked;
  // Черновик частоты и состояние сохранения — живут в строке (свёрнул-развернул не сбрасывают)
  const [rpmDraft, setRpmDraft] = useState(String(inst.limits.maxRequestsPerMinute));
  const [limitsBusy, setLimitsBusy] = useState(false);
  const [limitsError, setLimitsError] = useState<string | null>(null);
  const [kindsBusy, setKindsBusy] = useState(false);
  const [kindsError, setKindsError] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckState>({ status: 'idle' });

  const rpmDirty = rpmDraft !== String(inst.limits.maxRequestsPerMinute);

  async function saveLimits() {
    const rpm = parseInt(rpmDraft, 10);
    if (!Number.isInteger(rpm) || rpm < RPM_MIN || rpm > RPM_MAX) {
      setLimitsError(`Лимит — целое число от ${RPM_MIN} до ${formatCount(RPM_MAX)}`);
      return;
    }
    setLimitsBusy(true); setLimitsError(null);
    try {
      // Частичная правка: одновременность не трогаем — null-поле сервер оставляет
      const updated = await api.mediaGateway.setLimits(inst.id, { maxRequestsPerMinute: rpm });
      onUpdated(updated);
    } catch (e) {
      setLimitsError(e instanceof Error && e.message ? e.message : 'Не удалось сохранить лимит');
    } finally {
      setLimitsBusy(false);
    }
  }

  // Тумблер типа действует сразу (решение 7): PUT с новым набором типов.
  // Ошибка — строкой под секцией; набор не меняется, тумблер возвращается к правде сервера
  async function toggleKind(kind: string, checked: boolean) {
    // Набор строим от текущего: остальные разрешённые виды (в т.ч. не исполняемые
    // шлюзом) не теряем
    const next = checked
      ? [...inst.limits.allowedKinds, kind]
      : inst.limits.allowedKinds.filter(k => k !== kind);
    setKindsBusy(true); setKindsError(null);
    try {
      const updated = await api.mediaGateway.setLimits(inst.id, { allowedKinds: next });
      onUpdated(updated);
    } catch (e) {
      setKindsError(e instanceof Error && e.message ? e.message : 'Не удалось изменить типы моделей');
    } finally {
      setKindsBusy(false);
    }
  }

  // «Проверить связь» — существующая ручка POST api/admin/local-media/check: шлюз и движок
  // изнутри, ключ не проверяется (секрета на сервере нет — решение 8 спецификации)
  async function runCheck() {
    setCheck({ status: 'loading' });
    try {
      const result = await api.localMedia.check();
      setCheck({ status: 'done', result });
    } catch (e) {
      setCheck({
        status: 'done',
        result: {
          ok: false, mode: '', gatewayUrl: '',
          reason: e instanceof Error && e.message ? e.message : 'Проверка не удалась',
        },
      });
    }
  }

  const usage = inst.usage;

  return (
    <div data-testid={`mgk-row-${inst.id}`} style={{
      border: `1px solid ${C.borderLight}`, borderRadius: R.lg, overflow: 'hidden',
      background: revoked ? C.bgInsetSoft : C.bgWhite,
    }}>
      {/* Заголовок-кнопка: hover/focus даёт .cc-pressable (bgSelected + кольцо фокуса) */}
      <button
        type="button"
        className="cc-pressable"
        aria-expanded={open}
        aria-controls={`mgk-body-${inst.id}`}
        onClick={onToggle}
        style={{
          position: 'relative', display: 'block', width: '100%', textAlign: 'left',
          border: 'none', background: 'transparent', color: 'inherit', font: 'inherit',
          padding: '10px 34px 10px 12px',
          minHeight: 44, cursor: 'pointer', boxSizing: 'border-box',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
          <span style={{
            flex: 1, minWidth: 0, fontSize: FS.base, fontWeight: 600,
            color: revoked ? C.textSecondary : C.textHeading,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{inst.name}</span>
          <Badge size="xs" dot tone={revoked ? 'neutral' : 'success'}>
            {revoked ? 'Отозван' : 'Активен'}
          </Badge>
        </span>
        <span style={{
          display: 'flex', flexWrap: 'wrap', gap: '2px 6px', marginTop: 2,
          fontSize: FS.xs, color: C.textSecondary,
        }}>
          <span>создан {formatKeyDate(inst.createdAt)}</span>
          <span style={{ color: C.textMuted }} aria-hidden>·</span>
          {revoked && inst.revokedAt && (
            <>
              <span>отозван {formatKeyDate(inst.revokedAt)}</span>
              <span style={{ color: C.textMuted }} aria-hidden>·</span>
            </>
          )}
          <span>
            <b style={{
              fontWeight: 600, color: revoked ? C.textSecondary : C.textPrimary,
              fontVariantNumeric: 'tabular-nums',
            }}>{formatCount(usage.runsLast24Hours)}</b>{' '}генераций за сутки
          </span>
        </span>
        <ChevronDown
          size={ICON_SIZE.sm} strokeWidth={ICON_STROKE}
          style={{
            position: 'absolute', right: 11, top: '50%', color: C.textMuted,
            transform: open ? 'translateY(-50%) rotate(180deg)' : 'translateY(-50%)',
            transition: 'transform .2s',
          }}
        />
      </button>

      {open && (
        <div
          id={`mgk-body-${inst.id}`}
          style={{
            padding: SP.md, borderTop: `1px solid ${C.borderLight}`,
            display: 'flex', flexDirection: 'column', gap: 14,
          }}
        >
          {/* 1. Маска: метка-префикс, не срез секрета. Старые записи без метки — «mgw_…» */}
          <div style={{
            display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap',
            fontSize: FS.xs, color: C.textMuted,
          }}>
            <Lock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} aria-hidden />
            <span style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textPrimary }}>
              {inst.prefix ? `${inst.prefix}…` : 'mgw_…'}
            </span>
            <span>
              {inst.prefix
                ? '· полностью не показывается'
                : '· ключ выпущен до перехода на префиксы, маска недоступна'}
            </span>
          </div>

          {/* Отозванный: дата отзыва и факт немедленного действия — без лимитов и типов */}
          {revoked && (
            <p style={{ margin: 0, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45 }}>
              Отозван <b style={{ color: C.textPrimary, fontWeight: 600 }}>{formatRevokedAt(inst.revokedAt)}</b>.
              {' '}Шлюз отклоняет запросы этим ключом — сразу, без перезапуска.
            </p>
          )}

          {/* 2. Статистика: три плитки и строка по типам */}
          <div>
            <SectionLabel>Статистика</SectionLabel>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
              <StatTile value={formatCount(usage.totalRuns)} label="Всего" />
              <StatTile value={formatCount(usage.runsLast24Hours)} label="За сутки" />
              <StatTile value={formatAvgSeconds(usage.averageRunSeconds)} label="Среднее время" />
            </div>
            <div style={{
              display: 'flex', flexWrap: 'wrap', gap: '2px 6px', marginTop: 7,
              fontSize: FS.xs, color: C.textSecondary,
            }}>
              <span>
                изображения{' '}
                <b style={{ fontWeight: 600, color: C.textPrimary }}>
                  {(usage.runsByKind.image ?? 0) > 0 ? formatCount(usage.runsByKind.image ?? 0) : '—'}
                </b>
              </span>
              <span style={{ color: C.textMuted }} aria-hidden>·</span>
              <span style={{ color: C.textMuted }}>
                видео {(usage.runsByKind.video ?? 0) > 0 ? formatCount(usage.runsByKind.video ?? 0) : '—'}
              </span>
              <span style={{ color: C.textMuted }} aria-hidden>·</span>
              <span style={{ color: C.textMuted }}>
                аудио {(usage.runsByKind.audio ?? 0) > 0 ? formatCount(usage.runsByKind.audio ?? 0) : '—'}
              </span>
            </div>
            {/* М2б: GPU-секунды ключа за сутки по виду — сколько карта работала на ключ */}
            <div style={{
              display: 'flex', flexWrap: 'wrap', gap: '2px 6px', marginTop: 4,
              fontSize: FS.xs, color: C.textSecondary,
            }}>
              <span>GPU за сутки:</span>
              <span>
                изображения{' '}
                <b style={{ fontWeight: 600, color: C.textPrimary }}>
                  {usage.gpuSecondsLast24HoursByKind.image != null
                    ? formatGpuSeconds(usage.gpuSecondsLast24HoursByKind.image) : '—'}
                </b>
              </span>
              <span style={{ color: C.textMuted }} aria-hidden>·</span>
              <span>
                видео{' '}
                <b style={{ fontWeight: 600, color: C.textPrimary }}>
                  {usage.gpuSecondsLast24HoursByKind.video != null
                    ? formatGpuSeconds(usage.gpuSecondsLast24HoursByKind.video) : '—'}
                </b>
              </span>
              <span style={{ color: C.textMuted }} aria-hidden>·</span>
              <span>
                аудио{' '}
                <b style={{ fontWeight: 600, color: C.textPrimary }}>
                  {usage.gpuSecondsLast24HoursByKind.audio != null
                    ? formatGpuSeconds(usage.gpuSecondsLast24HoursByKind.audio) : '—'}
                </b>
              </span>
            </div>
          </div>

          {/* 3. Лимиты (не у отозванного): частота с сохранением + факт одновременности.
              §Д2 сделал maxConcurrentRequests настоящим per-key потолком активных задач —
              показываем его фактом с сервера, без хардкода «очереди» из макета Д1 */}
          {!revoked && (
            <div>
              <SectionLabel right={
                <Button
                  variant="ghost" size="xs" dataTestId={`mgk-save-${inst.id}`}
                  disabled={!rpmDirty || limitsBusy} isMobile={isMobile}
                  onClick={saveLimits}
                >
                  Сохранить
                </Button>
              }>
                Лимиты
              </SectionLabel>
              <div style={{
                display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr',
                gap: SP.sm, alignItems: 'stretch',
              }}>
                <Field label="Запросов в минуту" error={limitsError ?? undefined}>
                  <TextField
                    value={rpmDraft}
                    onChange={numericOnly(setRpmDraft)}
                    inputMode="numeric"
                    disabled={limitsBusy}
                    invalid={limitsError != null}
                    isMobile={isMobile}
                    ariaLabel="Запросов в минуту"
                  />
                </Field>
                <Field label="Одновременно">
                  <div style={{
                    display: 'flex', alignItems: 'center',
                    border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
                    background: C.bgInset, padding: '8px 11px',
                    fontSize: FS.base, color: C.textSecondary,
                    fontVariantNumeric: 'tabular-nums',
                  }}>
                    до {inst.limits.maxConcurrentRequests} задач
                  </div>
                </Field>
              </div>
              <p style={{ margin: '7px 0 0', fontSize: FS.xs, lineHeight: 1.4, color: C.textMuted }}>
                Сверх лимита — отказ 429. «Сохранить» активна, когда значение изменилось.
                Потолок одновременных задач — на ключ: не более {inst.limits.maxConcurrentRequests} активных задач.
              </p>
            </div>
          )}

          {/* 4. Типы моделей (не у отозванного): строки строятся из ответа сервера (М7ф) —
              servedKinds (что шлюз реально исполняет) и limits.allowedKinds (что разрешено
              ключу). Вид, который шлюз не исполняет, не показывается вовсе (нет возможности —
              нет пункта); вид, разрешённый ключу, но не исполняемый шлюзом, — выключен
              с пояснением */}
          {!revoked && (
            <div>
              <SectionLabel>Типы моделей</SectionLabel>
              {servedKinds.map(kind => {
                const label = kindLabel(kind);
                const on = inst.limits.allowedKinds.includes(kind);
                return (
                  <TypeRow
                    key={kind}
                    name={label.name}
                    desc={on ? label.desc : `${label.desc} · не разрешён для ключа — включите, чтобы открыть`}
                    checked={on}
                    disabled={kindsBusy}
                    onChange={v => toggleKind(kind, v)}
                    ariaLabel={`Типы моделей: ${label.name.toLowerCase()}`}
                  />
                );
              })}
              {/* Общая ветка неисполняемого вида: ключ его разрешает, шлюз — нет.
                  Пункт есть (ключ его ждёт), тумблер выключен — исполнять нечем */}
              {inst.limits.allowedKinds.filter(k => !servedKinds.includes(k)).map(kind => (
                <TypeRow
                  key={kind}
                  name={kindLabel(kind).name}
                  desc="Появится позже"
                  checked={false}
                  disabled
                  onChange={() => {}}
                  ariaLabel={`Типы моделей: ${kindLabel(kind).name.toLowerCase()}, пока недоступно`}
                />
              ))}
              {kindsError && (
                <p style={{ margin: '4px 0 0', fontSize: FS.xs, color: C.dangerText }}>{kindsError}</p>
              )}
            </div>
          )}

          {/* 5. Действия (не у отозванного): проверка связи и отзыв с подтверждением */}
          {!revoked && (
            <div>
              <div style={{
                display: 'flex', gap: 6, flexWrap: 'wrap',
                paddingTop: SP.md, borderTop: `1px solid ${C.borderLight}`,
              }}>
                <Button
                  variant="ghost" size="xs" isMobile={isMobile}
                  leftIcon={<Activity size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
                  loading={check.status === 'loading'}
                  dataTestId={`mgk-check-${inst.id}`}
                  onClick={runCheck}
                >
                  Проверить связь
                </Button>
                <Button
                  variant="ghost" size="xs" isMobile={isMobile}
                  style={{ color: C.dangerText }}
                  dataTestId={`mgk-revoke-${inst.id}`}
                  onClick={onRevoke}
                >
                  Отозвать ключ
                </Button>
              </div>
              {check.status === 'done' && <CheckResultLine result={check.result} />}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Строка типа моделей: название + пояснение слева, тумблер справа. Выключенный тип —
// текст C.textSecondary, тумблер disabled (пояснение текстом, не только цветом)
function TypeRow({ name, desc, checked, disabled, onChange, ariaLabel }: {
  name: string; desc: string; checked: boolean; disabled: boolean;
  onChange: (v: boolean) => void; ariaLabel: string;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0',
      borderTop: `1px solid ${C.borderLight}`,
    }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: FS.base, color: disabled ? C.textSecondary : C.textPrimary }}>{name}</div>
        <div style={{ marginTop: 1, fontSize: FS.xs, lineHeight: 1.35, color: C.textMuted }}>{desc}</div>
      </div>
      <Toggle checked={checked} disabled={disabled} onChange={onChange} ariaLabel={ariaLabel} />
    </div>
  );
}

// === Модалка выпуска: форма имени и частоты → показ секрета (один раз) ===
// Лимит уходит ТЕМ ЖЕ запросом (решение 16): отдельного шага сохранения и окна потери
// значений нет. Пустое поле частоты — продуктовое умолчание сервера (300/мин).

type IssueState = { phase: 'form' } | { phase: 'show'; response: MediaGatewayIssueResponse };

function IssueModal({ isMobile, onClose, onIssued }: {
  isMobile: boolean;
  onClose: () => void;
  onIssued: (response: MediaGatewayIssueResponse) => void;
}) {
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [rpm, setRpm] = useState('');
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [issued, setIssued] = useState<MediaGatewayIssueResponse | null>(null);

  const trimmed = name.trim();
  // Пустое и >64 — те же границы, что у InstallationStore.Issue: клиент ловит до отправки
  const nameError = nameTouched && trimmed === ''
    ? 'Введите название инсталляции'
    : trimmed.length > NAME_MAX ? `Название длиннее ${NAME_MAX} символов` : null;
  const rpmNum = rpm === '' ? null : parseInt(rpm, 10);
  const rpmError = rpmNum != null && (!Number.isInteger(rpmNum) || rpmNum < RPM_MIN || rpmNum > RPM_MAX)
    ? `Лимит — целое число от ${RPM_MIN} до ${formatCount(RPM_MAX)}` : null;
  const canSubmit = trimmed !== '' && nameError == null && rpmError == null;

  async function submit() {
    if (!canSubmit || busy) return;
    setBusy(true);
    setServerError(null);
    try {
      const res = await api.mediaGateway.issue(trimmed, rpmNum ?? undefined);
      // Успех: та же модалка переключается на экран секрета; строка добавляется в список
      setIssued(res);
      onIssued(res);
    } catch (err) {
      setServerError(err instanceof Error && err.message ? err.message : 'Не удалось выпустить ключ');
    } finally {
      setBusy(false);
    }
  }

  // === Секрет: единственный момент, когда ключ виден; умирает с закрытием модалки ===
  if (issued) {
    return (
      <Modal
        width={MODAL_W.form}
        title="Ключ выпущен"
        subtitle="Скопируйте ключ сейчас — второй раз мы его не покажем."
        onClose={onClose}
        footer={
          <Button variant="ghost" size="sm" fullWidth={isMobile} onClick={onClose}>Готово</Button>
        }
      >
        <Notice tone="warning" icon={TriangleAlert} title="Ключ показывается один раз">
          Если потеряете — отзовите его и выпустите новый.
        </Notice>
        <div data-testid="mgk-secret" style={{
          display: 'flex', alignItems: 'center', gap: SP.sm,
          background: C.bgInset, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
          padding: '10px 12px',
        }}>
          <code style={{
            flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm, lineHeight: 1.55,
            color: C.textHeading, overflowWrap: 'anywhere',
          }}>{issued.key}</code>
          <CopyIconButton text={issued.key} label="Скопировать ключ" isMobile={isMobile} />
        </div>
        <div style={{
          fontSize: FS.xs, color: C.textSecondary,
          display: 'flex', flexWrap: 'wrap', gap: '2px 6px',
        }}>
          <span>Инсталляция: <b style={{ color: C.textPrimary, fontWeight: 600 }}>{issued.installation.name}</b></span>
          <span style={{ color: C.textMuted }} aria-hidden>·</span>
          <span style={{ fontFamily: FONT.mono }}>
            {issued.installation.prefix ? `${issued.installation.prefix}…` : 'mgw_…'}
          </span>
        </div>
        <CopyKeyButton secret={issued.key} />
      </Modal>
    );
  }

  return (
    <Modal
      width={MODAL_W.form}
      title="Новый ключ медиа"
      subtitle="Ключ получит одна инсталляция. Лимиты и типы можно изменить после выпуска."
      onClose={onClose}
      // Отправка: модалка запирается, «Отмена» неактивна до ответа
      closeOnBackdrop={!busy}
      footer={
        <ModalActions
          confirmLabel="Выпустить ключ"
          confirmVariant="primary"
          loading={busy}
          confirmDisabled={!canSubmit}
          cancelDisabled={busy}
          onConfirm={submit}
          onCancel={onClose}
        />
      }
    >
      <Field
        label="Название инсталляции"
        hint="Так вы узнаете ключ в списке."
        error={nameError ?? serverError ?? undefined}
      >
        <TextField
          value={name}
          onChange={v => { setName(v); setNameTouched(true); }}
          placeholder="Например, стенд RR на Selectel"
          autoFocus
          invalid={nameError != null}
          isMobile={isMobile}
          ariaLabel="Название инсталляции"
        />
      </Field>
      <Field
        label="Запросов в минуту"
        hint={`Пусто — ${RPM_DEFAULT_HINT} запросов в минуту (умолчание сервера). Сверх лимита — отказ 429.`}
        error={rpmError ?? undefined}
      >
        <TextField
          value={rpm}
          onChange={numericOnly(setRpm)}
          placeholder={String(RPM_DEFAULT_HINT)}
          inputMode="numeric"
          disabled={busy}
          invalid={rpmError != null}
          isMobile={isMobile}
          ariaLabel="Запросов в минуту"
        />
      </Field>
      <Notice tone="info" icon={Info} title="Ключ показывается один раз">
        Сразу сохраните его — на сервере остаются только хеш секрета и метка.
      </Notice>
    </Modal>
  );
}

// Текстовая кнопка копирования секрета: галочка только по факту записи в буфер
function CopyKeyButton({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const onCopy = async () => {
    if (!await copyToClipboard(secret)) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Button
      variant="primary" size="sm"
      leftIcon={copied
        ? <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
        : <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
      style={copied ? { background: C.success } : undefined}
      onClick={onCopy}
    >
      {copied ? 'Скопировано' : 'Скопировать ключ'}
    </Button>
  );
}

// === Отзыв: всегда подтверждение danger с именем и маской (решение 9) ===

function RevokeModal({ inst, onRevoke, onClose }: {
  inst: MediaGatewayInstallation;
  onRevoke: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setServerError(null);
    try {
      await onRevoke();
      onClose();
    } catch (err) {
      setServerError(err instanceof Error && err.message ? err.message : 'Не удалось отозвать ключ');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      width={MODAL_W.confirm}
      title="Отозвать ключ?"
      subtitle={
        <>
          Инсталляция «{inst.name}» сразу потеряет доступ: шлюз ответит 401 на каждый запрос.
          Ключ останется в списке с меткой «Отозван», статистика сохранится.
        </>
      }
      onClose={onClose}
      closeOnBackdrop={!busy}
      footer={
        <ModalActions
          confirmLabel="Отозвать"
          confirmVariant="danger"
          loading={busy}
          cancelDisabled={busy}
          onConfirm={submit}
          onCancel={onClose}
        />
      }
    >
      <div style={{
        display: 'flex', gap: SP.sm, alignItems: 'baseline', flexWrap: 'wrap',
        background: C.bgInset, borderRadius: R.lg, padding: '8px 10px',
        fontSize: FS.sm, color: C.textPrimary,
      }}>
        <span>{inst.name}</span>
        <span style={{ fontFamily: FONT.mono, color: C.textMuted }}>
          {inst.prefix ? `${inst.prefix}…` : 'mgw_…'}
        </span>
      </div>
      {serverError != null && (
        <Notice
          tone="danger" icon={TriangleAlert} title="Не удалось отозвать ключ"
          action={<Button variant="ghost" size="sm" onClick={submit}>Повторить</Button>}
        >
          {serverError}
        </Notice>
      )}
    </Modal>
  );
}

// Скелетон строки в загрузке: та же форма настоящих строк (~52 px), пульсация .cc-skeleton
function RowSkeleton() {
  return (
    <div className="cc-skeleton" aria-hidden style={{
      border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
      padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: SP.sm,
    }}>
      <div style={{ height: 14, width: '46%', borderRadius: R.sm, background: C.bgInset }} />
      <div style={{ height: 10, width: '64%', borderRadius: R.sm, background: C.bgInset }} />
    </div>
  );
}

// === Блок «Ключи медиа» ===

export function MediaKeysCard({ isMobile }: { isMobile: boolean }) {
  // undefined — загрузка, null — ошибка списка, массив — данные. Статистика приходит
  // вместе со списком (§Д2: usage в каждой записи), отдельной ручки при раскрытии нет
  const [items, setItems] = useState<MediaGatewayInstallation[] | null | undefined>(undefined);
  // М2б: нагрузка стенда приходит тем же ответом, что и список; null — ещё не загружена
  const [stand, setStand] = useState<MediaGatewayStandLoad | null>(null);
  // М7ф: виды, которые шлюз реально исполняет. Старый бэк поля не отдаёт —
  // умолчание «только image», как раньше (единственный допустимый хардкод вида)
  const [servedKinds, setServedKinds] = useState<string[]>(['image']);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Аккордеон: раскрыт один ключ за раз (решение 4)
  const [openId, setOpenId] = useState<string | null>(null);
  const [issue, setIssue] = useState<IssueState | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<MediaGatewayInstallation | null>(null);

  // Адрес шлюза для площадки: хост из window.location.origin, пока сервер не отдаст
  // публичный базовый URL (тот же приём, что у «Подключения» вкладки «Доступ»)
  const gatewayUrl = typeof window !== 'undefined' && window.location
    ? `${window.location.origin}/api/media-gw`
    : '/api/media-gw';

  async function load() {
    setItems(undefined);
    setLoadError(null);
    try {
      // М2б: ответ — { installations, stand }, не массив; М7ф: плюс servedKinds
      const resp: MediaGatewayInstallationsResponse = await api.mediaGateway.installations();
      setItems(resp.installations);
      setStand(resp.stand ?? null);
      setServedKinds(resp.servedKinds ?? ['image']);
    } catch (e) {
      setItems(null);
      setLoadError(e instanceof Error && e.message ? e.message : 'Сервер не ответил');
    }
  }

  useEffect(() => { void load(); }, []);

  function toggleRow(id: string) {
    setOpenId(prev => (prev === id ? null : id));
  }

  function applyUpdated(updated: MediaGatewayInstallation) {
    setItems(prev => (prev ? prev.map(i => (i.id === updated.id ? updated : i)) : prev));
  }

  // Отзыв: revoke действует сразу; дату revokedAt ставит сервер — список перечитываем.
  // Если перечитка упадёт при живом отзыве, строка останется «Активна» до следующего
  // открытия вкладки: ключ при этом уже мёртв на сервере (правда о списке не искажается)
  async function doRevoke(id: string): Promise<void> {
    await api.mediaGateway.revoke(id);
    try {
      const fresh = await api.mediaGateway.installations();
      setItems(fresh.installations);
      setStand(fresh.stand ?? null);
      setServedKinds(fresh.servedKinds ?? ['image']);
    } catch {
      // отзыв прошёл, список не обновился — не повод показывать ошибку отзыва
    }
  }

  const openIssue = () => setIssue({ phase: 'form' });

  // Кнопка выпуска в шапке: при загрузке — неактивна, в пустом состоянии её нет вовсе
  // (единственный CTA внутри EmptyState — хвосты R-Д1), при ошибке — спрятана за «Повторить»
  const headerButton = items === undefined
    ? <Button variant="primary" size="xs" disabled leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}>Выдать ключ</Button>
    : items !== null && items.length > 0
      ? <Button variant="primary" size="xs" leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={openIssue}>Выдать ключ</Button>
      : null;

  let listBody;
  if (items === null) {
    // Ошибка блока: Notice danger внутри своей карточки, причина и «Повторить».
    // Список ключей площадок выше — отдельный запрос, он не пострадал
    listBody = (
      <Notice
        tone="danger" icon={TriangleAlert} title="Не удалось загрузить ключи медиа"
        action={
          <Button variant="ghost" size="sm" leftIcon={<RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={load}>
            Повторить
          </Button>
        }
      >
        {loadError}. Ключи площадок выше загрузились — это отдельный запрос.
      </Notice>
    );
  } else if (items === undefined) {
    listBody = <><RowSkeleton /><RowSkeleton /></>;
  } else if (items.length === 0) {
    listBody = (
      <EmptyState
        compact
        inline
        icon={<KeyRound size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
        title="Ключей медиа пока нет"
        subtitle="Ключ медиа открывает площадке наши картинки через медиа-шлюз. Один ключ — одна инсталляция. Секрет показывается один раз при выпуске."
        action={
          <Button variant="primary" size="sm" leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={openIssue}>
            Выдать ключ
          </Button>
        }
      />
    );
  } else {
    listBody = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        {items.map(inst => (
          <MediaKeyRow
            key={inst.id}
            inst={inst}
            open={openId === inst.id}
            isMobile={isMobile}
            servedKinds={servedKinds}
            onToggle={() => toggleRow(inst.id)}
            onRevoke={() => setRevokeTarget(inst)}
            onUpdated={applyUpdated}
          />
        ))}
      </div>
    );
  }

  return (
    <Card
      title="Ключи медиа"
      right={headerButton ?? undefined}
    >
      <p style={{ margin: `0 0 ${SP.sm}px`, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 }}>
        Ключ открывает площадке наши картинки — генерацию и правку через медиа-шлюз.
      </p>
      {/* Адрес шлюза: площадке нужен адрес вместе с ключом; копирование — главное действие */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: SP.sm,
        background: C.bgInset, borderRadius: R.lg,
        padding: '4px 4px 4px 10px', marginBottom: SP.md,
      }}>
        <span style={{
          flex: '0 0 42px', fontSize: FS.xxs, fontWeight: 600, letterSpacing: '0.05em',
          textTransform: 'uppercase', color: C.textMuted,
        }}>Шлюз</span>
        <span style={{
          flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
          overflowWrap: 'anywhere', lineHeight: 1.45,
        }}>{gatewayUrl}</span>
        <CopyIconButton text={gatewayUrl} label="Скопировать адрес шлюза" isMobile={isMobile} />
      </div>

      {/* М2б: нагрузка стенда над списком — только когда список загружен и stand пришёл */}
      {items !== null && items !== undefined && stand != null && <StandLoadBlock stand={stand} />}

      {listBody}

      {issue && (
        <IssueModal
          isMobile={isMobile}
          onClose={() => setIssue(null)}
          onIssued={res => {
            // Строка добавляется сразу — она уже появилась на сервере; ключ остаётся
            // только в состоянии модалки и умирает вместе с ней
            setItems(prev => [...(prev ?? []), res.installation]);
          }}
        />
      )}

      {revokeTarget && (
        <RevokeModal
          inst={revokeTarget}
          onRevoke={() => doRevoke(revokeTarget.id)}
          onClose={() => { setRevokeTarget(null); }}
        />
      )}
    </Card>
  );
}