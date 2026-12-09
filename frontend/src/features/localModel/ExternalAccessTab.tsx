// Вкладка «Доступ» панели «Ферма» — внешний доступ к локальной модели (фича
// «Локальная модель как внешний LLM-провайдер», разрез a705a20b §7). Вёрстка — по макету
// docs/mockups/local-model-external-access-v1.html и proposal к нему (коммит 2b584a63a):
// блок «Подключение» с тремя строками и копированием, список ключей карточками (не
// таблицей — панель узкая), выдача с секретом один раз, отзыв с подтверждением, правка
// лимитов. Вкладка только админу: не-админу её нет вовсе (resolveTab возвращает 'media').
//
// Состояния (макет, «Состояния экрана»): загрузка — скелетоны; пусто — EmptyState
// «Ключей пока нет»; ошибка списка — Notice danger с «Повторить»; движок недоступен —
// баннер над списком (ключи и лимиты продолжают работать); оценка «≈» и пороги 80/100 —
// в полосах расхода. Все контролы — из components/ui, цвета — токены C.* (сырого hex нет).

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Info, KeyRound, Plus, TriangleAlert, Unplug } from 'lucide-react';
import { C, FONT, FS, R, SP, MODAL_W, ICON_SIZE, ICON_STROKE } from 'aihome_shell/kit';
import {
  Badge, Button, EmptyState, Field, IconButton, Modal, ModalActions, Notice, ProgressBar, TextField,
} from '../../components/ui';
import { Card } from './Card';
import { formatKeyDate, formatLastUsed, formatTokens, quotaPercent, quotaTone } from './format';
import { useExternalAccess } from './useExternalAccess';
import type { CreateExternalKeyInput, ExternalKeyLimits, ExternalKeyRecord, IssuedExternalKey } from './types';
// Блок «Ключи медиа» (Д3) — домен медиа-шлюза, живёт в features/mediaGateway;
// вкладка «Доступ» лишь ставит его под «Ключами площадок»
import { MediaKeysCard } from '../mediaGateway/MediaKeysCard';

// Копирование в буфер (макет, решение #5): navigator.clipboard.writeText; на 1,5 с
// иконка меняется на Check, цвет — C.successText, title — «Скопировано». Если буфер
// недоступен, значение остаётся на экране и выделяется вручную — без всплеска ошибки.
// Возвращает факт успеха: галочка ставится только когда writeText прошёл (прецедент:
// ProviderCard.tsx CopyCommandLink — .then по факту, .catch — без галочки).
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard) return false; // буфер недоступен — значение остаётся на экране
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// Иконка-копирование в строке адреса и в блоке секрета.
function CopyIconButton({ text, label, isMobile }: { text: string; label: string; isMobile: boolean }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const onCopy = async () => {
    // Галочка — по факту успеха: буфер недоступен, «Скопировано» не показываем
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

// === 1. Блок «Подключение» (макет §1) ===
// Три строки с копированием: два адреса и имя модели. Значение — mono, переносится по
// словам (overflow-wrap: anywhere), а не обрезается: адрес копируют целиком. Хост —
// window.location.origin, пока сервер не отдаст публичный базовый URL (publicBaseUrl
// в ответе списка ключей; открытый вопрос #6 макета).

function AddressRow({ label, value, copyLabel, isMobile, last, skeleton }: {
  label: string;
  value: string | null;
  copyLabel: string;
  isMobile: boolean;
  last?: boolean;
  skeleton?: boolean;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: SP.sm, padding: `${SP.sm}px 0`,
      borderBottom: last ? 'none' : `1px solid ${C.borderLight}`,
      // На телефоне подпись уходит на свою строку: адресу достаётся вся ширина
      flexWrap: 'wrap', rowGap: SP.xxs,
    }}>
      <span style={{
        flex: isMobile ? '0 0 100%' : '0 0 64px', fontSize: FS.xxs, fontWeight: 600,
        letterSpacing: '0.05em', textTransform: 'uppercase', color: C.textMuted,
      }}>{label}</span>
      {skeleton ? (
        // Скелетон внутри утопленного блока: C.bgInset на C.bgInset не виден — дорожка заметнее
        <span className="cc-skeleton" aria-hidden style={{ flex: 1, minWidth: 0, height: 12, borderRadius: R.sm, background: C.track }} />
      ) : (
        <span style={{
          flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm, color: C.textPrimary,
          overflowWrap: 'anywhere', lineHeight: 1.45,
        }}>{value}</span>
      )}
      {!skeleton && value != null && (
        <CopyIconButton text={value} label={copyLabel} isMobile={isMobile} />
      )}
    </div>
  );
}

function ConnectionCard({ baseUrl, modelName, firstLoad, isMobile }: {
  baseUrl: string;
  modelName: string | null;
  firstLoad: boolean;
  isMobile: boolean;
}) {
  const anthropic = `${baseUrl}/ext/llm`;
  const openai = `${baseUrl}/ext/llm/v1`;
  return (
    <Card title="Подключение">
      <p style={{ margin: `0 0 ${SP.sm}px`, fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.5 }}>
        Площадка подключается по адресу и ключу — без нашей веб-морды.
      </p>
      <div style={{ background: C.bgInset, borderRadius: R.lg, padding: '2px 10px' }}>
        <AddressRow label="Anthropic" value={firstLoad ? null : anthropic} copyLabel="Скопировать адрес Anthropic" isMobile={isMobile} skeleton={firstLoad} />
        <AddressRow label="OpenAI" value={firstLoad ? null : openai} copyLabel="Скопировать адрес OpenAI" isMobile={isMobile} skeleton={firstLoad} />
        <AddressRow label="Модель" value={modelName} copyLabel="Скопировать имя модели" isMobile={isMobile} last skeleton={modelName == null} />
      </div>
      <p style={{ margin: `${SP.sm}px 0 0`, fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
        В настройках площадки укажите адрес как <b style={{ color: C.textSecondary, fontWeight: 600 }}>Base URL</b>, а выданный ключ — как <b style={{ color: C.textSecondary, fontWeight: 600 }}>API key</b>. Для Anthropic-совместимых клиентов берите первый адрес, для OpenAI-совместимых — второй.
      </p>
    </Card>
  );
}

// === 2. Полоса расхода (макет, решение #6/#7) ===
// Две строки «Сутки»/«Месяц»: подпись слева, «израсходовано / лимит» справа, под ними
// полоса 4 px. Порог цвета: < 80 % — accent, 80–99 % — warning, 100 % — danger и
// «· исчерпана» у подписи. Цвет — не единственный сигнал: слово и число остаются.
// Оценка движка — «≈» перед числом и пунктирная полоса (estimate). Без лимита —
// «· без лимита», полосы нет. Отозванный ключ — полосы приглушены (muted).

function QuotaBar({ label, used, limit, estimated, revoked }: {
  label: 'Сутки' | 'Месяц';
  used: number;
  limit: number | null;
  estimated?: boolean;
  revoked: boolean;
}) {
  const pct = quotaPercent(used, limit);
  const tone = pct == null ? 'accent' : quotaTone(pct);
  const exhausted = pct != null && pct >= 100;
  const valColor = revoked
    ? C.textPrimary
    : tone === 'warning' ? C.warningText : tone === 'danger' ? C.dangerText : C.textPrimary;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: SP.sm, fontSize: FS.xs }}>
        <span style={{ color: C.textSecondary }}>
          {label}
          {exhausted && <span style={{ color: C.dangerText, fontWeight: 600 }}> · исчерпана</span>}
        </span>
        <span style={{ color: valColor, fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>
          {estimated && <span style={{ color: C.textSecondary }}>≈ </span>}
          {formatTokens(used)}
          {limit == null
            ? <span style={{ color: C.textMuted }}> · без лимита</span>
            : <span style={{ color: C.textMuted }}> / {formatTokens(limit)}</span>}
        </span>
      </div>
      {pct != null && (
        <ProgressBar
          value={pct}
          tone={revoked ? 'muted' : tone}
          estimate={estimated}
          label={`Расход за ${label === 'Сутки' ? 'сутки' : 'месяц'}`}
        />
      )}
    </div>
  );
}

// === Карточка ключа (макет, решение #4/#8) ===
// Карточка, а не таблица: панель узкая. Имя + статус, префикс, даты, две полосы расхода,
// действия. Отозванный ключ остаётся в списке нейтральной карточкой: метка «Отозван»,
// дата отзыва, приглушённый расход, действий нет — история расхода и имя площадки нужны
// и после отзыва.

function KeyCard({ rec, used, estimated, isMobile, onLimits, onRevoke }: {
  rec: ExternalKeyRecord;
  used: { daily: number; monthly: number };
  estimated?: boolean;
  isMobile: boolean;
  onLimits: () => void;
  onRevoke: () => void;
}) {
  const revoked = rec.revokedAt != null;
  // Тач-цель на мобиле: кнопка xs не ниже 40 px (макет, «Мобила»)
  const touch = isMobile ? { minHeight: 40 } : undefined;
  return (
    <div style={{
      border: `1px solid ${C.borderLight}`, borderRadius: R.lg, padding: '10px 12px',
      display: 'flex', flexDirection: 'column', gap: 6,
      background: revoked ? C.bgInsetSoft : undefined,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0 }}>
        <span style={{
          flex: 1, minWidth: 0, fontSize: FS.base, fontWeight: 600,
          color: revoked ? C.textSecondary : C.textHeading,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{rec.name}</span>
        <Badge size="xs" dot tone={revoked ? 'neutral' : 'success'}>{revoked ? 'Отозван' : 'Активен'}</Badge>
      </div>
      <div style={{ fontFamily: FONT.mono, fontSize: FS.xs, color: C.textMuted }}>{rec.prefix}</div>
      <div style={{ fontSize: FS.xs, color: C.textSecondary, display: 'flex', flexWrap: 'wrap', gap: '2px 6px' }}>
        <span>создан {formatKeyDate(rec.createdAt)}</span>
        <span style={{ color: C.textMuted }}>·</span>
        {revoked && <span>отозван {formatKeyDate(rec.revokedAt)}</span>}
        {revoked && <span style={{ color: C.textMuted }}>·</span>}
        <span>последний запрос {formatLastUsed(rec.lastUsedAt)}</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
        <QuotaBar label="Сутки" used={used.daily} limit={rec.dailyTokenLimit} estimated={estimated} revoked={revoked} />
        <QuotaBar label="Месяц" used={used.monthly} limit={rec.monthlyTokenLimit} estimated={estimated} revoked={revoked} />
      </div>
      {!revoked && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 2, paddingTop: SP.sm, borderTop: `1px solid ${C.borderLight}` }}>
          <Button variant="ghost" size="xs" style={touch} onClick={onLimits}>Изменить лимиты</Button>
          <Button variant="ghost" size="xs" style={{ color: C.dangerText, ...touch }} onClick={onRevoke}>Отозвать</Button>
        </div>
      )}
    </div>
  );
}

// Скелетон карточки ключа в загрузке (макет, «Загрузка»): C.bgInset, пульсация 1,4 с
// (класс .cc-skeleton, с prefers-reduced-motion).
function KeySkeleton() {
  return (
    <div className="cc-skeleton" aria-hidden style={{
      border: `1px solid ${C.borderLight}`, borderRadius: R.lg, padding: '10px 12px',
      display: 'flex', flexDirection: 'column', gap: SP.sm,
    }}>
      <div style={{ height: 14, width: '45%', borderRadius: R.sm, background: C.bgInset }} />
      <div style={{ height: 10, width: '30%', borderRadius: R.sm, background: C.bgInset }} />
      <div style={{ height: 4, width: '100%', borderRadius: R.max, background: C.bgInset }} />
      <div style={{ height: 4, width: '100%', borderRadius: R.max, background: C.bgInset }} />
    </div>
  );
}

// === 3. Выдача ключа (макет §3/#9): одна модалка, после успеха — она же показывает секрет ===
// Не два окна подряд: человек не теряет контекст, а «Готово» закрывает и обновляет список.

// Числовое поле лимита: нецифры не вводятся (решение #10), пустое = без ограничения.
function numericOnly(set: (v: string) => void) {
  return (v: string) => set(v.replace(/\D/g, ''));
}

function CreateKeyModal({ isMobile, modelName, onCreate, onClose }: {
  isMobile: boolean;
  modelName: string | null;
  onCreate: (input: CreateExternalKeyInput) => Promise<IssuedExternalKey>;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [month, setMonth] = useState('');
  const [day, setDay] = useState('');
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedExternalKey | null>(null);

  const trimmed = name.trim();
  // Пустое имя: кнопка неактивна, а ошибка под полем — если поле тронули и очистили
  const nameError = nameTouched && trimmed === '' ? 'Введите название площадки' : null;
  const monthNum = month === '' ? null : parseInt(month, 10);
  const dayNum = day === '' ? null : parseInt(day, 10);
  // Суточный больше месячного — бессмысленная конфигурация, ловим ошибкой поля (#10)
  const dayError = dayNum != null && monthNum != null && dayNum > monthNum
    ? 'Суточный лимит не может быть больше месячного' : null;
  const canSubmit = trimmed !== '' && dayError == null;

  const submit = async () => {
    if (!canSubmit || busy) return;
    setBusy(true);
    setServerError(null);
    try {
      const res = await onCreate({ name: trimmed, monthlyTokenLimit: monthNum, dailyTokenLimit: dayNum });
      // Успех: та же модалка переключается на экран секрета, список обновляется внутри onCreate
      setIssued(res);
    } catch (err) {
      // Ошибка сервера — Notice danger внутри модалки с причиной; форма остаётся заполненной
      setServerError(err instanceof Error && err.message ? err.message : 'Не удалось создать ключ');
    } finally {
      setBusy(false);
    }
  };

  // === 4. Секрет ключа: показывается один раз (макет §4) ===
  if (issued) {
    return (
      <Modal
        width={MODAL_W.form}
        title="Ключ создан"
        subtitle="Скопируйте ключ сейчас — второй раз мы его не покажем."
        onClose={onClose}
        footer={
          <Button variant="ghost" size="sm" fullWidth={isMobile} onClick={onClose}>Готово</Button>
        }
      >
        <Notice tone="warning" icon={TriangleAlert} title="Ключ показывается один раз">
          Если потеряете — отзовите его и выдайте новый.
        </Notice>
        <SecretBlock secret={issued.key} isMobile={isMobile} />
        <div style={{ fontSize: FS.xs, color: C.textSecondary, display: 'flex', flexWrap: 'wrap', gap: '2px 6px' }}>
          <span>Площадка: {issued.record.name}</span>
          <span style={{ color: C.textMuted }}>·</span>
          <span>модель {modelName ?? '—'}</span>
        </div>
        <CopyKeyButton secret={issued.key} />
      </Modal>
    );
  }

  return (
    <Modal
      width={MODAL_W.form}
      title="Новый ключ доступа"
      subtitle="Ключ получит только одна площадка. Лимиты можно изменить позже."
      onClose={onClose}
      // Отправка: модалка запирается (closeOnBackdrop=false), «Отмена» неактивна до ответа
      closeOnBackdrop={!busy}
      footer={
        <ModalActions
          confirmLabel="Создать ключ"
          confirmVariant="primary"
          loading={busy}
          confirmDisabled={!canSubmit}
          cancelDisabled={busy}
          onConfirm={submit}
          onCancel={onClose}
        />
      }
    >
      <Field label="Название площадки" hint="Так вы узнаете ключ в списке." error={nameError ?? undefined}>
        <TextField
          value={name}
          onChange={v => { setName(v); setNameTouched(true); }}
          placeholder="Например, Telegram-бот"
          autoFocus
          invalid={nameError != null}
          isMobile={isMobile}
        />
      </Field>
      {/* Два лимита на десктопе — в одну строку, на мобиле — столбиком */}
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: SP.md }}>
        <Field label="Лимит за месяц (токенов)" hint="Пусто — без ограничения. Сброс 1-го числа.">
          <TextField
            value={month}
            onChange={numericOnly(setMonth)}
            placeholder="Без ограничения"
            inputMode="numeric"
            isMobile={isMobile}
          />
        </Field>
        <Field label="Лимит за сутки (токенов)" hint="Пусто — без ограничения. Сброс в 00:00 МСК." error={dayError ?? undefined}>
          <TextField
            value={day}
            onChange={numericOnly(setDay)}
            placeholder="Без ограничения"
            inputMode="numeric"
            invalid={dayError != null}
            isMobile={isMobile}
          />
        </Field>
      </div>
      {serverError != null && (
        <Notice
          tone="danger"
          icon={TriangleAlert}
          title="Не удалось создать ключ"
          action={<Button variant="ghost" size="sm" onClick={submit}>Повторить</Button>}
        >
          {serverError}
        </Notice>
      )}
      <Notice tone="info" icon={Info}>Ключ показывается один раз — сразу сохраните его.</Notice>
    </Modal>
  );
}

// Блок секрета: утопленная зона, mono, перенос по словам; справа — иконка-копирование.
function SecretBlock({ secret, isMobile }: { secret: string; isMobile: boolean }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: SP.sm,
      background: C.bgInset, border: `1px solid ${C.borderLight}`, borderRadius: R.lg,
      padding: '10px 12px',
    }}>
      <code style={{
        flex: 1, minWidth: 0, fontFamily: FONT.mono, fontSize: FS.sm, lineHeight: 1.55,
        color: C.textHeading, overflowWrap: 'anywhere',
      }}>{secret}</code>
      <CopyIconButton text={secret} label="Скопировать ключ" isMobile={isMobile} />
    </div>
  );
}

// Текстовая кнопка копирования секрета: после копирования на 1,5 с — галочка и
// «Скопировано» (макет §4).
function CopyKeyButton({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const onCopy = async () => {
    // Галочка — по факту успеха: буфер недоступен, «Скопировано» не показываем
    if (!await copyToClipboard(secret)) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Button
      variant="primary"
      size="sm"
      onClick={onCopy}
      leftIcon={copied ? <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} /> : <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />}
      style={copied ? { background: C.success } : undefined}
    >
      {copied ? 'Скопировано' : 'Скопировать ключ'}
    </Button>
  );
}

// === 5. Отзыв (макет §5/#11): всегда подтверждение danger с именем и префиксом ===
// Отзыв необратим для площадки: она сразу получает 403. Случайный клик по «Отозвать»
// в карточке не должен отрезать площадку. Тело — факт: имя и префикс ключа.
// (ConfirmDialog не несёт слота тела — диалог собран из Modal + ModalActions, те же
// контролы, что у ConfirmDialog: width MODAL_W.confirm, confirmVariant danger.)

function RevokeModal({ rec, onRevoke, onClose }: {
  rec: ExternalKeyRecord;
  onRevoke: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setServerError(null);
    try {
      await onRevoke();
      onClose();
    } catch (err) {
      // Ошибка: Notice danger в диалоге с причиной и «Повторить»; диалог не закрывается
      setServerError(err instanceof Error && err.message ? err.message : 'Не удалось отозвать ключ');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      width={MODAL_W.confirm}
      title="Отозвать ключ?"
      subtitle={<>Площадка «{rec.name}» сразу потеряет доступ к модели. Ключ останется в списке с меткой «Отозван», история расхода сохранится.</>}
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
        <span>{rec.name}</span>
        <span style={{ fontFamily: FONT.mono, color: C.textMuted }}>{rec.prefix}</span>
      </div>
      {serverError != null && (
        <Notice
          tone="danger"
          icon={TriangleAlert}
          title="Не удалось отозвать ключ"
          action={<Button variant="ghost" size="sm" onClick={submit}>Повторить</Button>}
        >
          {serverError}
        </Notice>
      )}
    </Modal>
  );
}

// === 6. Правка лимитов (макет §6) ===
// Те же два поля, предзаполненные текущими лимитами (пустое поле = без лимита).
// Если новый месячный лимит меньше уже израсходованного — предупреждение, но сохранить
// можно: это осознанное решение админа.

function LimitsModal({ rec, monthUsed, onSave, onClose }: {
  rec: ExternalKeyRecord;
  monthUsed: number;
  onSave: (limits: ExternalKeyLimits) => Promise<ExternalKeyRecord>;
  onClose: () => void;
}) {
  const [month, setMonth] = useState(rec.monthlyTokenLimit != null ? String(rec.monthlyTokenLimit) : '');
  const [day, setDay] = useState(rec.dailyTokenLimit != null ? String(rec.dailyTokenLimit) : '');
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const monthNum = month === '' ? null : parseInt(month, 10);
  const dayNum = day === '' ? null : parseInt(day, 10);
  const dayError = dayNum != null && monthNum != null && dayNum > monthNum
    ? 'Суточный лимит не может быть больше месячного' : null;
  const belowUsed = monthNum != null && monthNum < monthUsed;

  const submit = async () => {
    if (dayError != null || busy) return;
    setBusy(true);
    setServerError(null);
    try {
      await onSave({ monthlyTokenLimit: monthNum, dailyTokenLimit: dayNum });
      onClose();
    } catch (err) {
      setServerError(err instanceof Error && err.message ? err.message : 'Не удалось сохранить лимиты');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      width={MODAL_W.form}
      title="Лимиты ключа"
      subtitle={
        <span>
          {rec.name} · <span style={{ fontFamily: FONT.mono, fontSize: FS.sm }}>{rec.prefix}</span>
        </span>
      }
      onClose={onClose}
      closeOnBackdrop={!busy}
      footer={
        <ModalActions
          confirmLabel="Сохранить"
          confirmVariant="primary"
          loading={busy}
          confirmDisabled={dayError != null}
          cancelDisabled={busy}
          onConfirm={submit}
          onCancel={onClose}
        />
      }
    >
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: SP.md }}>
        <Field label="Лимит за месяц (токенов)" hint="Сброс 1-го числа.">
          <TextField value={month} onChange={numericOnly(setMonth)} placeholder="Без ограничения" inputMode="numeric" />
        </Field>
        <Field label="Лимит за сутки (токенов)" hint="Сброс в 00:00 МСК." error={dayError ?? undefined}>
          <TextField value={day} onChange={numericOnly(setDay)} placeholder="Без ограничения" inputMode="numeric" invalid={dayError != null} />
        </Field>
      </div>
      {belowUsed && (
        <Notice tone="warning" icon={TriangleAlert}>
          Новый лимит меньше уже израсходованного за месяц — внешние запросы остановятся сразу.
        </Notice>
      )}
      <p style={{ margin: 0, fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
        Запросы остановятся, когда расход достигнет лимита.
      </p>
      {serverError != null && (
        <Notice
          tone="danger"
          icon={TriangleAlert}
          title="Не удалось сохранить лимиты"
          action={<Button variant="ghost" size="sm" onClick={submit}>Повторить</Button>}
        >
          {serverError}
        </Notice>
      )}
    </Modal>
  );
}

// === Вкладка ===

export function ExternalAccessTab({ isMobile }: { isMobile: boolean }) {
  const { data, loading, error, refresh, createKey, updateLimits, revokeKey } = useExternalAccess();
  const [createOpen, setCreateOpen] = useState(false);
  const [limitsRec, setLimitsRec] = useState<ExternalKeyRecord | null>(null);
  const [revokeRec, setRevokeRec] = useState<ExternalKeyRecord | null>(null);

  // Хост из window.location.origin, пока сервер не отдаст публичный базовый URL
  // (переопределение за прокси — продуктовое умолчание Ф6).
  const baseUrl = data?.publicBaseUrl
    ?? (typeof window !== 'undefined' && window.location ? window.location.origin : '');
  // Первый опрос ещё не ответил: адреса могут измениться publicBaseUrl — скелетон
  const firstLoad = data == null && loading;
  const keys = data?.keys ?? [];
  const engine = data?.engine ?? null;

  const openCreate = () => setCreateOpen(true);

  // Тело списка: ошибка (без данных) / загрузка / пусто / карточки — четыре разных состояния
  let listBody;
  if (error != null && data == null) {
    listBody = (
      <Notice
        tone="danger"
        icon={TriangleAlert}
        title="Не удалось загрузить ключи"
        action={<Button variant="ghost" size="sm" onClick={refresh}>Повторить</Button>}
      >
        {error}
      </Notice>
    );
  } else if (firstLoad) {
    listBody = <><KeySkeleton /><KeySkeleton /></>;
  } else if (keys.length === 0) {
    listBody = (
      <EmptyState
        compact
        inline
        icon={<KeyRound size={ICON_SIZE.xl} strokeWidth={ICON_STROKE} />}
        title="Ключей пока нет"
        subtitle="Выдайте ключ площадке — она сможет обращаться к модели по адресу выше."
        action={
          <Button variant="primary" size="sm" leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={openCreate}>
            Выдать ключ
          </Button>
        }
      />
    );
  } else {
    listBody = (
      <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
        {keys.map(rec => {
          const usage = data?.usage[rec.id];
          return (
            <KeyCard
              key={rec.id}
              rec={rec}
              used={{ daily: usage?.dailyTokens ?? 0, monthly: usage?.monthTokens ?? 0 }}
              // Сигнал оценки — estimatedTokens > 0 (разрез §6): «≈» и пунктирная
              // полоса у оценённых значений; 0 или нет поля — значения точные.
              estimated={usage?.estimatedTokens != null && usage.estimatedTokens > 0}
              isMobile={isMobile}
              onLimits={() => setLimitsRec(rec)}
              onRevoke={() => setRevokeRec(rec)}
            />
          );
        })}
      </div>
    );
  }

  return (
    <>
      <ConnectionCard baseUrl={baseUrl} modelName={data?.modelName ?? null} firstLoad={firstLoad} isMobile={isMobile} />

      {/* Движок недоступен — баннер над списком, а не замена экрана: ключи и лимиты
          продолжают работать, даже когда движок лежит (решение #12). Бэкенд пока не
          отдаёт поле engine — баннер не показывается, вранья о движке нет. */}
      {engine != null && !engine.online && (
        <Notice
          tone="warning"
          icon={Unplug}
          title="Движок недоступен"
          action={<Button variant="ghost" size="sm" onClick={refresh}>Проверить снова</Button>}
        >
          Модель {engine.model ?? data?.modelName ?? '—'} не отвечает
          {engine.downSince ? ` с ${formatSinceTime(engine.downSince)}` : ''}
          . Внешние запросы получают 503, пока движок не вернётся. Ключи и лимиты в порядке.
        </Notice>
      )}

      <Card
        title="Ключи площадок"
        right={
          <Button variant="primary" size="xs" leftIcon={<Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={openCreate}>
            Выдать ключ
          </Button>
        }
      >
        {listBody}
      </Card>

      {/* Блок «Ключи медиа» (Д3): отдельный запрос и свои состояния — сбой медиа не гасит
          список ключей площадок выше и наоборот (решение 1 спецификации макета) */}
      <MediaKeysCard isMobile={isMobile} />

      {createOpen && (
        <CreateKeyModal
          isMobile={isMobile}
          modelName={data?.modelName ?? null}
          onCreate={createKey}
          onClose={() => setCreateOpen(false)}
        />
      )}

      {limitsRec != null && (
        <LimitsModal
          rec={limitsRec}
          monthUsed={data?.usage[limitsRec.id]?.monthTokens ?? 0}
          onSave={limits => updateLimits(limitsRec.id, limits)}
          onClose={() => setLimitsRec(null)}
        />
      )}

      {revokeRec != null && (
        <RevokeModal
          rec={revokeRec}
          onRevoke={() => revokeKey(revokeRec.id)}
          onClose={() => setRevokeRec(null)}
        />
      )}
    </>
  );
}

// «с 14:02» — время падения движка из ISO-момента (локальные часы браузера).
function formatSinceTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}