import { useEffect, useState, type CSSProperties } from 'react';
import { C, FS, R, SP } from '../../lib/design';
import { api } from '../../lib/api';
import { Button, Field, Select, TextField } from '../../components/ui';
import type { LocalMediaCheckResult, LocalMediaProviderSettingsView } from '../localMedia/types';

// Секция «Поставщик картинок» вкладки «Применение» (ADR-044): откуда инстанс берёт
// ЛОКАЛЬНЫЕ картинки — со своего ComfyUI (comfy), через шлюз медиа другого инстанса
// (gateway) или ниоткуда (off). Запись — PUT api/admin/local-media/settings: полный
// снимок режима и адреса плюс триада ключа «пусто = не менять / непусто = сохранить /
// clearKey = сбросить». Ключ наружу не выезжает: в снимке только маска (хвост), поле
// ключа write-only — полный ключ есть только в том PUT, которым его задают. «Проверить
// связь» возвращает ok:true с каталогом шлюза или ok:false с причиной по-русски. Проверка
// читает СОХРАНЁННЫЙ снимок (контроллер и клиент шлюза берут настройки из хранилища, а не
// из формы), поэтому кнопка доступна только когда черновик совпадает с сохранённым —
// режим, адрес, без несохранённого ключа и пометки сброса; пока расходится, вместо кнопки
// подсказка «сначала сохраните».
// Не-админам секция не рисуется: ручки api/admin/local-media/* admin-only, показывать
// им заглушку 403 бессмысленно (как у MediaGatewaySection).

// Человекочитаемая подпись и описание режима — константы LocalMediaProviderSettings на бэке.
const MODES: Record<string, { title: string; desc: string }> = {
  off: { title: 'Выключено', desc: 'Локальные картинки на этом сервере недоступны.' },
  comfy: { title: 'Свой ComfyUI', desc: 'Картинки считает локальный стенд этого сервера.' },
  gateway: { title: 'Шлюз медиа', desc: 'Картинки считает медиа-стенд другого инстанса — через шлюз.' },
};

// Результат проверки: успех — зелёный блок с каталогом, отказ — красный с причиной бэка.
function CheckResultView({ result }: { result: LocalMediaCheckResult }) {
  if (result.ok) {
    const models = result.models?.length ?? 0;
    const ops = result.ops?.length ?? 0;
    return (
      <div data-testid="lmp-check-ok" style={{
        padding: '9px 11px', borderRadius: R.md, fontSize: FS.sm, lineHeight: 1.5,
        color: C.successText, background: C.successBg, border: `1px solid ${C.success}`,
      }}>
        Связь есть{result.version ? ` — протокол ${result.version}` : ''}.
        {' '}Моделей: {models}, операций: {ops}.
      </div>
    );
  }
  return (
    <div data-testid="lmp-check-fail" style={{
      padding: '7px 10px', borderRadius: R.sm, fontSize: FS.sm, lineHeight: 1.5,
      color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
    }}>
      {result.reason || 'Не удалось проверить связь.'}
      {/* Лимит частоты: шлюз ответил и ключ принят — это не сетевой отказ и не «очередь занята» */}
      {result.retryAfterSeconds ? (
        <div data-testid="lmp-check-retry" style={{ color: C.textMuted }}>
          Шлюз ответил, связь есть — повторите проверку через {result.retryAfterSeconds} с.
        </div>
      ) : null}
    </div>
  );
}

export function LocalMediaProviderSection({ isAdmin, titleStyle }: {
  isAdmin: boolean;
  titleStyle: CSSProperties;
}) {
  const [settings, setSettings] = useState<LocalMediaProviderSettingsView | null | undefined>(undefined);
  // Черновик формы: режим, адрес, новый ключ (write-only) и пометка сброса. Ресинкится
  // из снимка в useEffect ниже — и при загрузке, и после успешного PUT
  const [draftMode, setDraftMode] = useState('');
  const [draftUrl, setDraftUrl] = useState('');
  const [draftKey, setDraftKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [saving, setSaving] = useState(false);
  // Ошибка 400 от бэка — дословно; локальные — по полям
  const [saveError, setSaveError] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<LocalMediaCheckResult | null>(null);

  // Ресинк черновика из свежего снимка: и при первой загрузке, и после успешного PUT
  // (ответ PUT — сам снимок, отдельный GET не нужен). Набранный черновик при этом
  // обнуляется — это ок: он уже применён
  useEffect(() => {
    if (!settings) return;
    // Снимок из сохранённого файла может быть неполным (поля шлюза добавились позже):
    // недостающие режим/адрес подменяем пустыми, чтобы черновик и .trim() ниже не падали
    setDraftMode(settings.mode ?? '');
    setDraftUrl(settings.gatewayUrl ?? '');
    setDraftKey('');
    setClearKey(false);
  }, [settings]);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    api.localMedia.settings()
      .then(s => { if (alive) setSettings(s); })
      .catch(() => {
        // Снимок не приехал — заглушка «не удалось получить»
        if (alive) setSettings(null);
      });
    return () => { alive = false; };
  }, [isAdmin]);

  // Не-админу секция не рисуется (гард после хуков — ранний выход их не ломает)
  if (!isAdmin) return null;

  async function runCheck() {
    setChecking(true);
    try {
      const res = await api.localMedia.check();
      setCheck(res);
    } catch {
      // Сетевой сбой самого вызова — показываем как отказ проверки
      setCheck({ ok: false, mode: '', gatewayUrl: '', reason: 'Не удалось вызвать проверку связи.' });
    } finally {
      setChecking(false);
    }
  }

  async function save() {
    // Локальная валидация ловит только очевидную пустоту (gateway без адреса и без
    // ключа вообще); всё остальное — за бэком: его 400 показываем дословно. Сценарий
    // gateway+clearKey сюда не попадает: бэк такой PUT всегда отклоняет (инвариант
    // «gateway ⇒ ключ есть»), и дословный текст подскажет админу сменить режим
    if (draftMode === 'gateway' && !draftUrl.trim()) {
      setUrlError('Укажите адрес шлюза');
      return;
    }
    if (draftMode === 'gateway' && !clearKey && !draftKey.trim() && !settings?.keyMasked) {
      setKeyError('Для режима «Шлюз медиа» нужен ключ инсталляции');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      // Ровно одно из key/clearKey или ни одного: противоречие бэк отклоняет 400
      const body: { mode: string; gatewayUrl: string; key?: string; clearKey?: boolean } =
        { mode: draftMode, gatewayUrl: draftUrl.trim() };
      if (clearKey) body.clearKey = true;
      // Набранный ключ уезжает только из gateway: в non-gateway бэк такой PUT отклоняет 400
      else if (draftMode === 'gateway' && draftKey.trim()) body.key = draftKey.trim();
      const fresh = await api.localMedia.saveSettings(body);
      // Ответ — свежий снимок: setSettings сам запускает ресинк черновика
      setSettings(fresh);
    } catch (e) {
      // request кладёт err.error дословно в message: тексты 400 бэка — по-русски
      setSaveError(e instanceof Error ? e.message : 'Не удалось сохранить настройки.');
    } finally {
      setSaving(false);
    }
  }

  const modeInfo = MODES[draftMode] ?? { title: draftMode || '—', desc: 'Незнакомый режим — см. логи сервера.' };
  const gatewayMode = draftMode === 'gateway';
  // Проверка связи идёт по СОХРАНЁННОМУ снимку (POST /check → клиент шлюза читает
  // хранилище, не форму), а не по черновику: кнопка видна только когда черновик совпадает
  // с сохранённым — режим, адрес, без несохранённого ключа и пометки сброса. Тогда
  // результат проверки относится ровно к тому, что админ видит в форме
  const draftMatchesSaved = !!settings
    && draftMode === settings.mode
    && draftUrl.trim() === settings.gatewayUrl
    && !draftKey.trim() && !clearKey;
  // Кнопка сброса: ключ есть и новый не вводят — введённый важнее пометки сброса
  const canClearKey = !!settings?.keyMasked && !draftKey.trim();
  const keyPlaceholder = clearKey
    ? 'ключ будет сброшен при сохранении'
    : settings?.keyMasked
      ? `Оставить прежний (${settings.keyMasked})`
      : 'Ввести новый ключ';

  return (
    <div>
      <div style={titleStyle}>Поставщик картинок</div>
      <div style={{
        background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
        padding: `${SP.md}px`, display: 'flex', flexDirection: 'column', gap: SP.md,
      }}>
        <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
          Откуда сервер берёт локальные картинки (аватары персон и правка картинок на локальных
          моделях). Режим и адрес сохраняются кнопкой «Сохранить». Ключ наружу не выезжает —
          видно только хвост: пустое поле не меняет ключ, ввод заменяет его, «Сбросить ключ»
          удаляет при сохранении.
        </div>

        {settings === undefined && (
          <div style={{ color: C.textMuted, fontSize: FS.sm, padding: '2px' }}>Загрузка…</div>
        )}
        {settings === null && (
          <div style={hintBoxStyle}>Не удалось получить настройки поставщика.</div>
        )}

        {settings && (
          <>
            <Field label="Режим">
              <Select
                title="Режим поставщика"
                value={draftMode}
                onChange={v => {
                  setDraftMode(v);
                  setUrlError(null); setKeyError(null);
                  // Черновик ключа живёт только в gateway: в non-gateway его PUT бэк
                  // отклоняет 400, а при возврате в gateway поле не воскрешает набранное
                  if (v !== 'gateway') setDraftKey('');
                  // Плашка ошибки сохранения гаснет при правке формы
                  setSaveError(null);
                }}
                options={Object.entries(MODES).map(([value, m]) => ({ value, label: m.title }))}
              />
            </Field>
            <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45, marginTop: -8 }}>
              {modeInfo.desc}
            </div>

            {gatewayMode && (
              <>
                <Field label="Адрес шлюза" error={urlError ?? undefined}
                  hint="https (http — только loopback).">
                  <TextField value={draftUrl} onChange={v => { setDraftUrl(v); setUrlError(null); setSaveError(null); }}
                    ariaLabel="Адрес шлюза" invalid={!!urlError} />
                </Field>
                <Field label="Ключ инсталляции" error={keyError ?? undefined}
                  hint="Полный ключ наружу не отдаётся — видно только хвост.">
                  <TextField type="password" value={draftKey}
                    onChange={v => { setDraftKey(v); setKeyError(null); setSaveError(null); }}
                    placeholder={keyPlaceholder} disabled={clearKey}
                    ariaLabel="Ключ инсталляции" invalid={!!keyError} />
                </Field>
              </>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
              <Button variant="primary" size="sm" dataTestId="lmp-save" loading={saving}
                onClick={save}>
                Сохранить
              </Button>
              {canClearKey && (
                <Button variant="secondary" size="sm" dataTestId="lmp-clear-key"
                  onClick={() => { setClearKey(v => !v); setKeyError(null); setSaveError(null); }}>
                  {clearKey ? 'Отменить сброс' : 'Сбросить ключ'}
                  </Button>
              )}
              {gatewayMode && draftMatchesSaved && (
                <Button variant="secondary" size="sm" dataTestId="lmp-check" loading={checking}
                  onClick={runCheck}>
                  Проверить связь
                </Button>
              )}
              {gatewayMode && !draftMatchesSaved && (
                <div data-testid="lmp-check-hint" style={{
                  fontSize: FS.sm, color: C.textMuted, lineHeight: 1.45,
                }}>
                  Сначала сохраните изменения — проверка связи идёт по сохранённым настройкам.
                </div>
              )}
            </div>
            {gatewayMode && canClearKey && (
              <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
                Сброс ключа возможен только вместе со сменой режима — переключите режим и сохраните.
              </div>
            )}
            {saveError && (
              <div data-testid="lmp-save-error" style={{
                padding: '7px 10px', borderRadius: R.sm, fontSize: FS.sm, lineHeight: 1.5,
                color: C.dangerText, background: C.dangerBg, border: `1px solid ${C.dangerBorder}`,
              }}>
                {saveError}
              </div>
            )}

            {check && <CheckResultView result={check} />}
          </>
        )}
      </div>
    </div>
  );
}

const hintBoxStyle: CSSProperties = {
  padding: '9px 11px', borderRadius: R.md, fontSize: FS.sm, lineHeight: 1.5,
  color: C.textSecondary, background: C.bgInset, border: `1px solid ${C.border}`,
};
