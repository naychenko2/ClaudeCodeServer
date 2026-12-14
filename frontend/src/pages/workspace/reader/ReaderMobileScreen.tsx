// Мобильный экран «Ридер» (П6, screens-project.md «reader»): ридер — экран во
// весь телефон, а не панель. Шапка 56: «назад», домен и время чтения, «размер
// текста», «открыть в браузере»; статья: заголовок PT Serif, абзацы FS.lg;
// следующая ссылка — строкой 48 внизу (ссылки внутри текста не делаем мелкими
// целями). Таббара нет: маршрут #/reader/{url} в HIDE_TABBAR (инвариант Ф3).
// Тело — ReaderBody (те же состояния, плашка приватности ADR-006 §4, iframe
// «Страница целиком»): экран добавляет только шапку, размер текста и строку
// следующей ссылки. Четыре состояния: статья / пусто («Текста не нашлось») /
// загрузка (скелет) / ошибка («Сайт не отдал страницу» + «Повторить»).
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, Type } from 'lucide-react';
import { C, FONT, FS, SP, TB } from '../../../lib/design';
import { READER_HASH_PREFIX } from '../../../lib/tabStack';
import { beginSelfNav } from '../../../lib/selfNav';
import { ICON_SIZE, ICON_STROKE } from '../../../components/ui/icons';
import { Button, EmptyState, IconButton, PressableArea } from '../../../components/ui';
import { MobileSheet } from '../../../components/ui/MobileSheet';
import { ReaderBody } from './ReaderBody';
import type { ReaderPanelActions, ReaderPanelState } from './useReaderPanel';

// Ступени «размера текста»: мелкий / обычный / крупный. Обычная ступень — FS.lg
// (постановка П6: абзацы FS.lg); выбор переживает перезапуск
const FONT_STEPS = [
  { size: 14, label: 'Мелкий' },
  { size: 16, label: 'Обычный' },
  { size: 18, label: 'Крупный' },
] as const;
const FONT_KEY = 'cc_reader_mobile_font';

function readFontStep(): number {
  try {
    const raw = Number(localStorage.getItem(FONT_KEY));
    if (FONT_STEPS.some(s => s.size === raw)) return raw;
  } catch { /* приватный режим — дефолт */ }
  return 16;
}

// Время чтения: слова/минута — 180 слов в минуту, минимум одна минута
function readingMinutes(markdown: string): number {
  const words = markdown.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 180));
}

function hostOf(url: string | null): string {
  if (!url) return '';
  try { return new URL(url).hostname; } catch { return url; }
}

// Ссылки статьи (markdown-вид) — кандидаты «следующей строки»: http(s), без
// текущей страницы, без дублей, в порядке появления
function articleLinks(markdown: string, currentUrl: string | null): { text: string; url: string }[] {
  const out: { text: string; url: string }[] = [];
  const seen = new Set<string>();
  const re = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const url = m[2];
    if (url === currentUrl || seen.has(url)) continue;
    seen.add(url);
    out.push({ text: m[1].trim() || url, url });
  }
  return out;
}

interface Props {
  state: ReaderPanelState;
  actions: ReaderPanelActions;
  // Закрыть ридер целиком (крестик шапки, Esc, «назад» без стека)
  onClose: () => void;
}

export function ReaderMobileScreen({ state, actions, onClose }: Props) {
  const [sizeOpen, setSizeOpen] = useState(false);
  const [fontStep, setFontStep] = useState(readFontStep);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Маршрут: пока экран открыт, hash — #/reader/{url} (таббар гасит shouldHideTabbar
  // в App по hashchange). Внешняя смена hash закрывает экран. Тот же приём, что у
  // #/new-project (В3), но эффект разделен на два. Открытие экрана ПУШИТ запись —
  // «назад» вернёт на адрес до открытия. Переход по ссылке внутри статьи (follow
  // меняет url) ПЕРЕЗАПИСЫВАЕТ текущую запись через replaceState: push копил бы по
  // записи на каждый переход, и единственный back() при закрытии не доходил бы до
  // адреса до открытия — hash оставался бы #/reader/…, таббар гас, восстановителя
  // нет (тот же дефект, что чинили в DocMobileScreen, R-П6 major 1). replaceState
  // hashchange не диспатчит — стражу selfNavRef он не виден.
  // Возврат на прежний адрес — только при размонтировании.
  const selfNavRef = useRef(false);
  const urlRef = useRef(state.url);
  urlRef.current = state.url;
  useEffect(() => {
    const target = `${READER_HASH_PREFIX}${encodeURIComponent(state.url ?? '')}`;
    if (window.location.hash !== target) {
      if (window.location.hash.startsWith(READER_HASH_PREFIX)) {
        // Экран уже открыт (hash — адрес прежней статьи): переход на месте
        window.history.replaceState(window.history.state, '', target);
      } else {
        // Открытие экрана: пушим запись — back() при закрытии вернёт адрес до открытия
        window.location.hash = target;
      }
    }
    const onHash = () => {
      if (selfNavRef.current) { selfNavRef.current = false; return; }
      if (window.location.hash !== target) onCloseRef.current();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [state.url]);
  useEffect(() => {
    return () => {
      const target = `${READER_HASH_PREFIX}${encodeURIComponent(urlRef.current ?? '')}`;
      if (window.location.hash === target) {
        selfNavRef.current = true;
        beginSelfNav(window.location.hash); // M2-E2д-5: собственный обход — popstate не отменяет незавершённый вход
        window.history.back();
      }
    };
  }, []);

  // Esc закрывает экран; когда сверху открыта шторка «размера текста», её
  // capture-обработчик (layerStack в MobileSheet) гасит событие первым
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCloseRef.current(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const host = hostOf(state.url);
  // Время чтения — по тексту статьи; в iframe-режиме текста нет, время не обещаем
  const minutes = state.page && !state.loading && !state.error
    ? readingMinutes(state.page.markdown) : null;
  const links = useMemo(
    () => (state.page && !state.loading && !state.error ? articleLinks(state.page.markdown, state.url) : []),
    [state.page, state.loading, state.error, state.url],
  );

  const pickFont = (size: number) => {
    setFontStep(size);
    try { localStorage.setItem(FONT_KEY, String(size)); } catch { /* приватный режим */ }
    setSizeOpen(false);
  };

  // Пусто: страница без статьи (не «not-readable» — её отсекает ошибка бэка)
  const emptyArticle = !state.loading && !state.error && state.page && !state.page.markdown.trim();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: C.bgMain }}>
      {/* Шапка 56: «назад», домен и время чтения, «размер текста», «открыть в браузере» */}
      <div style={{
        minHeight: TB.heightMobile, display: 'flex', alignItems: 'center', gap: SP.xs,
        padding: '0 8px', flexShrink: 0, borderBottom: `1px solid ${C.borderLight}`, background: C.bgPanel,
      }}>
        <IconButton isMobile size="md" tone="muted" ariaLabel="Назад"
          onClick={() => (state.canGoBack ? actions.back() : onClose())}>
          <ArrowLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </IconButton>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{
            fontSize: FS.base, fontWeight: 600, lineHeight: 1.25, color: C.textHeading,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>
            {state.loading ? 'Загружаем страницу…' : state.error ? 'Не удалось показать' : (state.page?.title || host)}
          </div>
          {host && (
            <div style={{
              display: 'flex', alignItems: 'center', gap: 5, fontSize: FS.xs, color: C.textMuted,
              lineHeight: 1.3, whiteSpace: 'nowrap', overflow: 'hidden',
            }}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{host}</span>
              {minutes != null && (
                <>
                  <span aria-hidden>·</span>
                  <span style={{ flexShrink: 0 }}>{minutes} мин чтения</span>
                </>
              )}
            </div>
          )}
        </div>
        <IconButton isMobile size="md" tone="muted" ariaLabel="Размер текста" title="Размер текста"
          aria-haspopup="true" expanded={sizeOpen} active={sizeOpen} onClick={() => setSizeOpen(true)}>
          <Type size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </IconButton>
        <IconButton isMobile size="md" tone="muted" ariaLabel="Открыть в браузере" title="Открыть оригинал в браузере"
          onClick={actions.openInBrowser}>
          <ExternalLink size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
        </IconButton>
      </div>

      {emptyArticle ? (
        <EmptyState
          compact
          icon={<Type size={ICON_SIZE.lg} strokeWidth={ICON_STROKE} />}
          title="Текста не нашлось"
          subtitle="На этой странице нет статьи — попробуйте открыть её в браузере."
          action={<Button variant="secondary" size="sm" onClick={actions.openInBrowser}>Открыть в браузере</Button>}
        />
      ) : (
        <ReaderBody
          state={state}
          actions={actions}
          onClose={onClose}
          maxWidth={undefined}
          rootFontSize={fontStep}
          footer={links.length > 0 ? (
            <div style={{ marginTop: SP.lg, borderTop: `1px solid ${C.borderLight}`, paddingTop: SP.sm }}>
              <p style={{ margin: `0 0 ${SP.xs}px`, fontSize: FS.xs, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', color: C.textSecondary }}>
                Читать дальше
              </p>
              {links.map(l => (
                <PressableArea
                  key={l.url}
                  onPress={() => actions.follow(l.url)}
                  aria-label={l.text}
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 2, justifyContent: 'center',
                    minHeight: 48, padding: `${SP.xs}px 0`, boxSizing: 'border-box', width: '100%',
                    borderBottom: `1px solid ${C.borderLight}`,
                  }}
                >
                  <span style={{
                    fontSize: FS.md, fontWeight: 600, color: C.textHeading, lineHeight: 1.3,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{l.text}</span>
                  <span style={{
                    fontSize: FS.xs, color: C.textMuted, fontFamily: FONT.mono,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{l.url}</span>
                </PressableArea>
              ))}
            </div>
          ) : undefined}
        />
      )}

      {/* «Размер текста» — шторка со ступенями */}
      {sizeOpen && (
        <MobileSheet onClose={() => setSizeOpen(false)} defaultHeight="half" title="Размер текста" ariaLabel="Размер текста">
          <div style={{ paddingBottom: 'calc(8px + env(safe-area-inset-bottom))' }}>
            {FONT_STEPS.map(s => (
              <PressableArea
                key={s.size}
                onPress={() => pickFont(s.size)}
                aria-label={s.label}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  minHeight: 56, padding: `0 ${SP.md}px`, boxSizing: 'border-box', width: '100%',
                  borderBottom: `1px solid ${C.borderLight}`,
                }}
              >
                <span style={{ fontSize: FS.md, color: C.textHeading }}>{s.label}</span>
                <span style={{ fontSize: FS.sm, color: fontStep === s.size ? C.accent : C.textMuted, fontWeight: 600 }}>
                  {fontStep === s.size ? '✓' : `${s.size}px`}
                </span>
              </PressableArea>
            ))}
          </div>
        </MobileSheet>
      )}
    </div>
  );
}