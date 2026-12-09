import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, type ModuleInfo } from '../../lib/api';
import { loadModuleTab, type ModuleTabComponent, type AIHomeModuleContext } from '../../lib/modules';
import { ErrorBoundary } from '../ErrorBoundary';
import { C, FONT, FS, R, SP } from '../../lib/design';
import { readStoredToken } from '../../lib/offline';
import { DESIGN_KIT_VERSION } from '../../lib/design-kit';
import { getAllFlags, getFlag, setFlagLocal, subscribeFlags } from '../../lib/featureFlags';
import { showToast } from '../../lib/toast';
import { Toggle } from '../ui';

// Плашка деградации (R9) — общая для ошибки загрузки remote и ошибки его рендера.
function ModuleFallback({ name, detail }: { name: string; detail: string }) {
  return (
    <div style={{ padding: 32, fontFamily: FONT.sans, color: C.textMuted, textAlign: 'center' }}>
      <p style={{ fontSize: 15, marginBottom: 8 }}>Модуль «{name}» временно недоступен</p>
      <p style={{ fontSize: 13, opacity: 0.7 }}>{detail}</p>
    </div>
  );
}

// Монтирует remote-компонент ./Tab модуля через Module Federation и передаёт ему
// AIHomeModuleContext (контракт §7, ТЗ R5). Деградация (R9): недоступный remote →
// сообщение об ошибке вместо падения оболочки; ошибка РЕНДЕРА remote-компонента
// локализуется ErrorBoundary — shell не размонтируется. Ремоунт при смене id модуля.
export function ModuleHost({ module, theme, user, onTitleChange }: {
  module: ModuleInfo;
  theme: 'light' | 'dark';
  user: { id: string; name: string };
  onTitleChange?: (t: string) => void;
}) {
  const [Tab, setTab] = useState<ModuleTabComponent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const themeRef = useRef(theme);
  useEffect(() => { themeRef.current = theme; }, [theme]);

  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- сброс вкладки/ошибки перед загрузкой нового remote-модуля
    setTab(null);
    setError(null);
    loadModuleTab(module)
      .then(cmp => { if (alive) setTab(() => cmp); })
      .catch(e => { if (alive) setError(String(e?.message ?? e)); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- сужение до полей осознанно: объект module пересобирается родителем на каждый рендер, а перезагружать remote нужно только при смене id/entry/exposed
  }, [module.id, module.remoteEntry, module.exposedModule]);

  if (error) {
    return <ModuleFallback name={module.displayName} detail={error} />;
  }
  if (!Tab) {
    return <div style={{ padding: 32, fontFamily: FONT.sans, color: C.textMuted }}>Загрузка модуля…</div>;
  }

  const ctx: AIHomeModuleContext = {
    user,
    apiBase: module.apiBase,
    getToken: () => readStoredToken(),
    theme: { mode: theme },
    navigate: (hash: string) => { window.location.hash = hash; },
    onTitleChange,
    schemaVersion: module.schemaVersion,
    kitEntry: `${window.location.origin}/remoteEntry.js`,
    kitVersion: DESIGN_KIT_VERSION,
  };
  return (
    <ErrorBoundary
      key={module.id}
      fallback={err => <ModuleFallback name={module.displayName} detail={String(err?.message ?? err)} />}
    >
      <Tab {...ctx} />
    </ErrorBoundary>
  );
}

// === Мобильный список модулей (хаб Г, screens-hub.md «Модули») ===
// Строки 56: название, что умеет, переключатель справа; ВСЯ строка — цель.
// Переключатель — per-user флаг видимости «module-{id}» (бэковый FeatureFlagService:
// дефолт true, «тумблер позволяет скрыть per-user»), запись — существующая ручка
// PUT /api/feature-flags/{key}, новых нет.
//
// Конкурентность (постановка Х8): два быстрых тапа — итог равен последнему.
// Запись оптимистичная (setFlagLocal сразу), но номер запроса на ключ решает,
// чей ответ применяется: поздний ответ устаревшего тапа отбрасывается, при
// ошибке оптимистика снимается (переключатель откатывается) и показывается тост.
export function ModulesList({ modules }: { modules: ModuleInfo[] }) {
  // Ререндер на смену флагов в сторе (setFlagLocal / mergeFlags из /auth/me)
  useSyncExternalStore(subscribeFlags, getAllFlags, getAllFlags);
  // Оптимистичные значения, пока PUT в полёте: ключ флага → значение
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  // Номера запросов ПО КЛЮЧУ: глобальный счётчик отбросил бы и ответ по другому
  // модулю, пока по первому летит второй
  const reqRef = useRef<Record<string, number>>({});

  const drop = (key: string) => setOptimistic(p => {
    if (!(key in p)) return p;
    const next = { ...p };
    delete next[key];
    return next;
  });

  const toggle = (m: ModuleInfo) => {
    const key = `module-${m.id}`;
    const next = !(optimistic[key] ?? getFlag(key));
    const mine = (reqRef.current[key] ?? 0) + 1;
    reqRef.current[key] = mine;
    setOptimistic(p => ({ ...p, [key]: next }));
    api.featureFlags.set(key, next)
      .then(() => {
        // Номер запроса: ответ устаревшего тапа не перетирает свежий
        if (reqRef.current[key] !== mine) return;
        setFlagLocal(key, next);
        drop(key);
      })
      .catch(() => {
        if (reqRef.current[key] !== mine) return;
        // Отказ: оптимистику снимаем — дисплей падает на значение стора (откат)
        drop(key);
        showToast('Модуль не сохранён', 'Не удалось записать выбор на сервере — переключатель откатился.', 'error');
      });
  };

  if (modules.length === 0) {
    return (
      <div style={{ padding: SP.xl, color: C.textMuted, fontFamily: FONT.sans, fontSize: FS.base, textAlign: 'center' }}>
        Модулей нет
      </div>
    );
  }

  return (
    <div style={{
      background: C.bgCard, borderRadius: R.xl, border: `1px solid ${C.borderLight}`,
      overflow: 'hidden',
    }}>
      {modules.map(m => {
        const key = `module-${m.id}`;
        const on = optimistic[key] ?? getFlag(key);
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => toggle(m)}
            aria-pressed={on}
            aria-label={`${m.displayName}: ${on ? 'включён' : 'выключен'}`}
            style={{
              width: '100%', minHeight: 56, border: 'none', background: 'transparent', cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: SP.md, padding: `${SP.sm}px ${SP.lg}px`,
              fontFamily: FONT.sans, textAlign: 'left', boxSizing: 'border-box',
            }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{
                display: 'block', fontSize: FS.md, fontWeight: 600, color: C.textHeading,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>{m.displayName}</span>
              {m.description && (
                <span style={{
                  display: 'block', fontSize: FS.sm, color: C.textSecondary, marginTop: 2,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}>{m.description}</span>
              )}
            </span>
            {/* Тумблер — визуал строки: клик обрабатывает вся строка (она — цель),
                поэтому у тумблера гасятся собственные события и скрывается от
                скринридера (состояние строки — в aria-pressed) */}
            <span aria-hidden="true" style={{ pointerEvents: 'none', display: 'inline-flex', flexShrink: 0 }}>
              <Toggle checked={on} onChange={() => {}} isMobile />
            </span>
          </button>
        );
      })}
    </div>
  );
}
