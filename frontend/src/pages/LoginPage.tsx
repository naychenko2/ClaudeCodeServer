import React, { useState, useRef, useEffect } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import type { AuthState } from '../types';
import { api } from '../lib/api';
import { OfflineError, invalidateTokenCache } from '../lib/offline';
import { C, R, FONT, SHADOW, FIELD } from '../lib/design';
import { IconField, Toggle, Button, PageCanvas } from '../components/ui';
import { ICON_STROKE } from '../components/ui/icons';

interface LoginPageProps {
  onConnect: (auth: AuthState) => void;
}

type PageState = 'idle' | 'loading' | 'error';

// Завершение входа: /me → запись пары «токен + id» в одно хранилище. Без id вход не
// завершается и в хранилище ничего не остаётся. Вынесено ради теста без рендера.
export async function finishLogin(
  result: { token: string; username: string; displayName?: string | null },
  remember: boolean,
  serverUrl: string,
): Promise<AuthState> {
  // Получаем роль сразу после логина — токен уже активен в request через storage
  let role: string | undefined;
  let userId: string | undefined;
  let meError: unknown;
  try {
    // Временно кладём токен в sessionStorage чтобы request его подхватил
    sessionStorage.setItem('cc_token', result.token);
    const me = await api.auth.me({ live: true });
    role = me.role;
    userId = me.userId;
  } catch (err) { meError = err; /* id ниже обязателен: падение /me приводит к отказу входа */ }

  // Инвариант «токен в хранилище ⇒ id в том же хранилище»: без id вход не завершается,
  // временный токен и призраки прошлого владельца убираем, ничего не пишем.
  if (!userId) {
    for (const store of [sessionStorage, localStorage]) {
      store.removeItem('cc_token');
      store.removeItem('cc_user_id');
      store.removeItem('cc_role');
    }
    invalidateTokenCache();
    // Обрыв сети — не проблема учётной записи: пробрасываем как есть, экран покажет «Нет соединения»
    if (meError instanceof OfflineError) throw meError;
    throw new Error('Не удалось определить учётную запись. Попробуйте войти ещё раз.');
  }

  if (remember) {
    localStorage.setItem('cc_server_url', serverUrl);
    localStorage.setItem('cc_token', result.token);
    localStorage.setItem('cc_username', result.username);
    if (result.displayName) localStorage.setItem('cc_display_name', result.displayName);
    else localStorage.removeItem('cc_display_name');
    if (role) localStorage.setItem('cc_role', role);
    localStorage.setItem('cc_user_id', userId);
    sessionStorage.removeItem('cc_token');
    sessionStorage.removeItem('cc_role');
    sessionStorage.removeItem('cc_user_id');
  } else {
    sessionStorage.setItem('cc_token', result.token);
    if (role) sessionStorage.setItem('cc_role', role);
    sessionStorage.setItem('cc_user_id', userId);
    localStorage.removeItem('cc_token');
    localStorage.removeItem('cc_server_url');
    localStorage.removeItem('cc_username');
    localStorage.removeItem('cc_display_name');
    localStorage.removeItem('cc_role');
    localStorage.removeItem('cc_user_id');
  }
  invalidateTokenCache();
  return {
    serverUrl, token: result.token, username: result.username,
    displayName: result.displayName ?? undefined, role, id: userId,
  };
}

// Текст ошибки входа для экрана; вынесено ради теста без рендера.
export function loginErrorMessage(err: unknown): string {
  if (err instanceof OfflineError) return 'Нет соединения с сервером. Проверьте подключение к интернету.';
  return err instanceof Error ? err.message : 'Не удалось подключиться к серверу';
}

// Три вида ошибки входа различаются по строке под кнопкой (В1, screens-onboarding.md):
// неверная пара, обрыв сети, лимит попыток (429 — с обратным отсчётом).
type ErrorKind = 'wrong' | 'offline' | 'rate' | 'other';

// Обратный отсчёт в формате м:сс: 27 → «0:27», 65 → «1:05»
function formatMmSs(total: number): string {
  const s = Math.max(0, total);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const LoginPage: React.FC<LoginPageProps> = ({ onConnect }) => {
  const serverUrl = window.location.origin;
  const [username, setUsername] = useState(() => localStorage.getItem('cc_username') || '');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(() => !!localStorage.getItem('cc_token'));
  const [showPass, setShowPass] = useState(false);
  const [pageState, setPageState] = useState<PageState>('idle');
  const [errorKind, setErrorKind] = useState<ErrorKind | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  // 429: сколько секунд осталось до следующей попытки (время из Retry-After, без него — 30)
  const [rateLeft, setRateLeft] = useState(0);

  // Refs для навигации с клавиатуры: логин → пароль → тумблер → вход
  const passwordRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLDivElement>(null);

  // Гонка двух вызовов (двойной тап «Войти» или Enter + тап): single-flight —
  // пока запрос в полёте, повторный тап отбрасывается, запрос уходит один.
  // gen страхует от устаревшего ответа: если попытка всё же сменилась, ответ
  // первой не перетирает результат второй.
  const inFlightRef = useRef(false);
  const genRef = useRef(0);

  // Обратный отсчёт 429: один interval с функциональным апдейтером — каждое
  // тикание уменьшает остаток независимо от того, когда React отрендерит
  // обновление; interval живёт от начала отсчёта до нуля
  const rateActive = rateLeft > 0;
  useEffect(() => {
    if (!rateActive) return;
    const id = setInterval(() => setRateLeft(p => (p <= 1 ? 0 : p - 1)), 1000);
    return () => clearInterval(id);
  }, [rateActive]);

  // Отсчёт дошёл до нуля: кнопка разблокирована, строка лимита гаснет
  useEffect(() => {
    if (rateLeft === 0 && errorKind === 'rate') {
      setPageState('idle');
      setErrorKind(null);
      setErrorMessage('');
    }
  }, [rateLeft, errorKind]);

  const handleConnect = async () => {
    // Лимит попыток: пока отсчёт не дошёл до нуля, отправка запрещена
    if (inFlightRef.current || rateLeft > 0) return;
    inFlightRef.current = true;
    const gen = ++genRef.current;
    setPageState('loading');
    setErrorKind(null);
    setErrorMessage('');
    try {
      const result = await api.auth.login(username, password);
      const auth = await finishLogin(result, remember, serverUrl);
      // Устаревший ответ (попытка сменилась) — не перетираем результат новой
      if (gen !== genRef.current) return;
      onConnect(auth);
    } catch (err: unknown) {
      if (gen !== genRef.current) return;
      const status = (err as { status?: number } | null)?.status;
      if (status === 429) {
        // Время лифта — из заголовка Retry-After; нет или не разобрано — 30 с
        const header = (err as { responseHeaders?: Headers | null } | null)?.responseHeaders;
        const raw = header?.get?.('Retry-After') ?? '';
        setRateLeft(Math.max(1, parseInt(raw, 10) || 30));
        setErrorKind('rate');
      } else if (err instanceof OfflineError) {
        // Обрыв сети: текст ошибки, поля остаются целыми
        setErrorKind('offline');
        setErrorMessage(loginErrorMessage(err));
      } else if (status === 401) {
        setErrorKind('wrong');
        setErrorMessage('Неверное имя пользователя или пароль.');
      } else {
        setErrorKind('other');
        setErrorMessage(loginErrorMessage(err));
      }
      setPageState('error');
    } finally {
      inFlightRef.current = false;
    }
  };

  const isLoading = pageState === 'loading';
  const isDisabled = isLoading || rateLeft > 0 || !username.trim() || !password.trim();

  return (
    // Тот же дудл-холст, что и у разделов: продукт узнаётся с первого экрана.
    // Колонка от ВЕРХА, не карточка по центру (В1): поднятая клавиатура ужимает
    // вьюпорт, и центрированная форма прячет «Войти» под клавиатурой. Высота —
    // по контенту с минимумом в экран, скролл разрешён.
    <PageCanvas
      style={{
        height: 'auto', minHeight: '100dvh', overflow: 'auto',
        alignItems: 'center', justifyContent: 'flex-start',
        padding: '48px 20px 24px', boxSizing: 'border-box',
      }}
    >
      <div style={{ width: '100%', maxWidth: 440 }}>
        {/* Логотип с той же островной тенью, но по КОНТУРУ знака: box-shadow
            обвёл бы прямоугольник картинки, поэтому здесь filter-вариант токена */}
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 28 }}>
          <img src="/favicon.svg" alt="" width={54} height={54}
               style={{ display: 'block', filter: SHADOW.islandDrop }} />
        </div>

        {/* Заголовок */}
        <h1 style={{
          fontFamily: FONT.serif, fontSize: 34, fontWeight: 500, color: C.textHeading,
          margin: '0 0 8px', textAlign: 'center', lineHeight: 1.1, letterSpacing: '-0.01em',
        }}>
          Вход в Home AI
        </h1>

        <p style={{ fontSize: 15, color: C.textSecondary, margin: '0 0 30px', textAlign: 'center', lineHeight: 1.55 }}>
          Введите логин и пароль для доступа к проектам.
        </p>

        {/* Поля в островной тени. Тень на обёртке, а не на самом поле: у поля
            box-shadow занят focus-ring'ом, и своя тень его бы затёрла.
            Высота — FIELD.heightMobile 44 (мобильная ветка IconField не опускается ниже) */}
        <div style={{ marginBottom: 12, borderRadius: R.xxl, boxShadow: SHADOW.island }}>
          <IconField
            type="text"
            autoComplete="username"
            value={username}
            onChange={setUsername}
            placeholder="Имя пользователя"
            disabled={isLoading}
            height={FIELD.heightMobile}
            onEnter={() => passwordRef.current?.focus()}
            icon={
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <circle cx="12" cy="8" r="4"/>
                <path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/>
              </svg>
            }
          />
        </div>

        {/* Поле: пароль + кнопка «Показать пароль» целью 40 (поле 44) */}
        <div style={{ position: 'relative', marginBottom: 18, borderRadius: R.xxl, boxShadow: SHADOW.island }}>
          <IconField
            type={showPass ? 'text' : 'password'}
            autoComplete="current-password"
            value={password}
            onChange={setPassword}
            placeholder="Пароль"
            disabled={isLoading}
            mono
            height={FIELD.heightMobile}
            inputRef={passwordRef}
            // Под кнопку-глаз справа запас: иначе текст пароля заезжает под неё
            style={{ paddingRight: 50 }}
            onEnter={() => toggleRef.current?.focus()}
            icon={
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <rect x="4" y="11" width="16" height="10" rx="2" />
                <path d="M8 11V7a4 4 0 0 1 8 0v4" />
              </svg>
            }
          />
          <button
            type="button"
            aria-label={showPass ? 'Скрыть пароль' : 'Показать пароль'}
            onClick={() => setShowPass(v => !v)}
            disabled={isLoading}
            style={{
              position: 'absolute', right: 3, top: '50%', transform: 'translateY(-50%)',
              width: 40, height: 40, display: 'flex', alignItems: 'center', justifyContent: 'center',
              background: 'none', border: 'none', padding: 0, borderRadius: R.lg,
              cursor: isLoading ? 'default' : 'pointer', color: C.textMuted,
            }}
          >
            {showPass ? <EyeOff size={18} strokeWidth={ICON_STROKE} /> : <Eye size={18} strokeWidth={ICON_STROKE} />}
          </button>
        </div>

        {/* Toggle «Запомнить меня» */}
        <div
          onClick={() => !isLoading && setRemember(!remember)}
          style={{ display: 'flex', alignItems: 'center', gap: 11, cursor: isLoading ? 'default' : 'pointer', marginBottom: 28, userSelect: 'none' }}
        >
          {/* Тень на обёртке в форме пилюли: у самого тумблера box-shadow занят
              бегунком, и своя тень затёрла бы его */}
          <span style={{ display: 'inline-flex', borderRadius: R.max, boxShadow: SHADOW.island }}>
            <Toggle
              ref={toggleRef}
              checked={remember}
              onChange={setRemember}
              disabled={isLoading}
              focusable
              onEnter={() => { if (!isDisabled) handleConnect(); }}
            />
          </span>
          <span style={{ fontSize: 14, color: C.textSecondary }}>
            Запомнить меня на этом устройстве
          </span>
        </div>

        {/* Кнопка «Войти» 48 (мобильная ветка size=lg): видна всегда — ошибки
            живут строкой под ней, форму не подменяют */}
        <Button
          variant="primary" size="lg" fullWidth
          // Островная тень вместо accent-свечения: на форме теперь один
          // язык подъёма — свечение спорило бы с ним двойным ореолом
          style={{ boxShadow: SHADOW.island }}
          loading={isLoading} disabled={isDisabled} onClick={handleConnect}
          leftIcon={
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          }
        >
          {isLoading ? 'Вхожу…' : 'Войти'}
        </Button>

        {/* Три ошибки строкой под кнопкой: неверная пара, нет связи, лимит
            попыток. У лимита — обратный отсчёт до нуля, кнопка заперта */}
        {errorKind && (
          <div
            role="alert"
            style={{
              marginTop: 12, textAlign: 'center', fontSize: 13, lineHeight: 1.45,
              color: errorKind === 'rate' ? C.warningText : C.dangerText,
            }}
          >
            {errorKind === 'rate' ? `Повторить через ${formatMmSs(rateLeft)}` : errorMessage}
          </div>
        )}

        <div style={{ textAlign: 'center', fontSize: 12.5, color: C.textMuted, marginTop: 14 }}>
          Соединение шифруется end-to-end
        </div>
      </div>
    </PageCanvas>
  );
};
