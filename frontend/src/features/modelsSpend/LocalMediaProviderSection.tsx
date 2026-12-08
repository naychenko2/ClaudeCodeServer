import { useEffect, useState, type CSSProperties } from 'react';
import { C, FS, R, SP } from '../../lib/design';
import { api } from '../../lib/api';
import { Button, Field, TextField } from '../../components/ui';
import type { LocalMediaCheckResult, LocalMediaProviderSettingsView } from '../../types';

// Секция «Поставщик картинок» вкладки «Применение» (ADR-043, рядом с ImageGenSection):
// откуда инстанс берёт ЛОКАЛЬНЫЕ картинки — со своего ComfyUI (comfy), через шлюз медиа
// другого инстанса (gateway) или ниоткуда (off). Только просмотр + «Проверить связь»:
// запись (PUT api/admin/local-media/settings) — отдельный бэкенд-шаг К11, до него режим
// и адрес задаются в data/local-media-provider.json, ключ — в секретном
// data/local-media-provider-secret.json, поэтому поля только для чтения. Ключ наружу
// не выезжает: GET отдаёт только маску (хвост), «Проверить связь» возвращает ok:true
// с каталогом шлюза или ok:false с причиной по-русски. Не-админам секция не рисуется:
// ручки api/admin/local-media/* admin-only, показывать им заглушку 403 бессмысленно
// (как у MediaGatewaySection).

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
    </div>
  );
}

export function LocalMediaProviderSection({ isAdmin, titleStyle }: {
  isAdmin: boolean;
  titleStyle: CSSProperties;
}) {
  const [settings, setSettings] = useState<LocalMediaProviderSettingsView | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<LocalMediaCheckResult | null>(null);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    api.localMedia.settings()
      .then(s => { if (alive) setSettings(s); })
      .catch(() => { if (alive) setSettings(null); });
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

  const mode = settings?.mode ?? '';
  const modeInfo = MODES[mode] ?? { title: mode || '—', desc: 'Незнакомый режим — см. логи сервера.' };
  const gatewayMode = mode === 'gateway';

  return (
    <div>
      <div style={titleStyle}>Поставщик картинок</div>
      <div style={{
        background: C.bgWhite, border: `1px solid ${C.border}`, borderRadius: R.lg,
        padding: `${SP.md}px`, display: 'flex', flexDirection: 'column', gap: SP.md,
      }}>
        <div style={{ fontSize: FS.xs, color: C.textMuted, lineHeight: 1.45 }}>
          Откуда сервер берёт локальные картинки (аватары персон и правка картинок на локальных
          моделях). Поля ниже — только для просмотра: режим, адрес и ключ настраиваются
          в админке сервера (сейчас — файлами на ВМ: data/local-media-provider.json,
          ключ — в data/local-media-provider-secret.json).
        </div>

        {settings === undefined && (
          <div style={{ color: C.textMuted, fontSize: FS.sm, padding: '2px' }}>Загрузка…</div>
        )}
        {settings === null && (
          <div style={hintBoxStyle}>Не удалось получить настройки поставщика.</div>
        )}

        {settings && (
          <>
            <div>
              <div style={{ fontSize: FS.base, fontWeight: 700, color: C.textHeading }}>
                Режим: {modeInfo.title}
              </div>
              <div style={{ fontSize: FS.sm, color: C.textSecondary, lineHeight: 1.45, marginTop: 2 }}>
                {modeInfo.desc}
              </div>
            </div>

            {gatewayMode && (
              <>
                {/* Адрес и ключ — поля только для чтения (запись приедет с К11): */}
                {/* значение ключа — маска из GET, полный ключ наружу не выезжает */}
                <Field label="Адрес шлюза">
                  <TextField value={settings.gatewayUrl} onChange={() => {}} disabled
                    ariaLabel="Адрес шлюза" />
                </Field>
                <Field label="Ключ инсталляции" hint="Только хвост: ключ наружу не отдаётся. Потерянный ключ замените в секретном файле.">
                  <TextField value={settings.keyMasked ?? 'не задан'} onChange={() => {}} disabled
                    ariaLabel="Ключ инсталляции" />
                </Field>
                <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, flexWrap: 'wrap' }}>
                  <Button variant="secondary" size="sm" dataTestId="lmp-check" loading={checking}
                    onClick={runCheck}>
                    Проверить связь
                  </Button>
                </div>
                {check && <CheckResultView result={check} />}
              </>
            )}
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
