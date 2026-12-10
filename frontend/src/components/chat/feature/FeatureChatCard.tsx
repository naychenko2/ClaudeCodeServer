import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Diamond } from 'lucide-react';
import { useFeaturesIndex, featureOf } from '../../../lib/featuresIndex';
import { useFeatureRuns } from '../../../lib/featureRuns';
import { openChatById } from '../../../lib/openChat';
import { useFeatureBackNav } from '../../../lib/featureBackNav';
import { clearFeatureLinkFocus, setFeatureMainTab, useFeatureLinkFocus } from '../../../lib/featurePage';
import { returnToFeature } from '../FeatureBackChip';
import { Button } from '../../ui';
import { C, FS, SHADOW, SP, TB } from '../../../lib/design';
import { FeatureTrackerBar } from './FeatureTrackerBar';
import { featureChatLinkModel } from './featureChatCardModel';
import type { TruthBar } from './featureTruthModel';

// Ф2 (макет chat-header-2026-12/feature, Д4–Д6): фича в шапке чата — ссылкой, а не строкой
// с поповером. Контейнер отдаёт ШАПКЕ четыре части, шапка (ChatHeaderBar) ставит каждую
// на своё место:
//   titleFeature — данные заголовка-ссылки для КЛЮЧЕВОГО чата (имя фичи из keyChat, цвет —
//     из проекта фичи, клик открывает страницу); обычного заголовка в таком чате нет;
//   metaLink     — тихая ссылка на фичу в мета-строке для чата шага/исполнителя +
//     переключатель «1/N ›» (в ключевом чате ссылки в мете нет — имя уже заголовок);
//   edge         — кромка-трекер 2 px на нижнюю кромку шапки (после строки контекста):
//     одно заполнение цветом состояния, длина — доля принятых (Д4);
//   alarm        — кнопка действия тревоги в правом кластере (только 1280).
// Контракт render-prop: children(parts) зовётся ВСЕГДА, у чата без фичи — с null (шапка
// ровно как без фичи, а дерево не меняется — ChatHeaderBar не перемонтируется).
//
// Привязка и имя — только из keyChat индекса (Б1/R-Б1): модель featureChatLinkModel.
// До прихода индекса — обычная шапка (titleFeature=null, metaLink=null): случай реален,
// он защищён тестом «до индекса обычная шапка».
//
// Конкурентность (постановка Ф2): переключатель пишет лишь локальный выбор по паре
// sessionId/featureId. Смена чата или исчезновение связи сбрасывает выбор ДО первого
// кадра (тот же щит, что у FeatureBanner); поздний индекс/прогон не переносят выбранную
// фичу и не монтируют второй таймер. Старый поповер фичи из шапки не открывается вовсе.

// Тихая ссылка (Д4/Д5): в покое — без рамки и подложки, тихое подчёркивание C.textMuted;
// при наведении — цвет текущего текста, клавиатурный фокус — SHADOW.focus. Паттерн —
// HOVER_CSS FeatureBanner: фон только в классе, :hover — под @media (hover:hover)
// (на таче hover залипает без него).
// Класс заголовка-ссылки ключевого чата (Д6): в покое — без подчёркивания (заголовок
// не выглядит ссылкой), при наведении — подчёркивание текущим цветом, при фокусе —
// SHADOW.focus. Рисует его ChatHeaderBar, CSS — здесь (одна точка для обеих ссылок).
export const TITLE_LINK_CLASS = 'cc-feature-title-link';
const LINK_CLASS = 'cc-feature-link';
const LINK_CSS = [
  `.${LINK_CLASS}{text-decoration:underline;text-decoration-color:${C.textMuted};text-underline-offset:${SP.xxs}px}@media (hover:hover){.${LINK_CLASS}:hover{text-decoration-color:currentColor}}.${LINK_CLASS}:focus{outline:none;box-shadow:${SHADOW.focus}}`,
  `.${TITLE_LINK_CLASS}{text-decoration:none}@media (hover:hover){.${TITLE_LINK_CLASS}:hover{text-decoration:underline;text-decoration-color:currentColor}}.${TITLE_LINK_CLASS}:focus{outline:none;box-shadow:${SHADOW.focus}}`,
].join('');
if (typeof document !== 'undefined' && !document.getElementById('cc-feature-link-style')) {
  const el = document.createElement('style');
  el.id = 'cc-feature-link-style';
  el.textContent = LINK_CSS;
  (document.head ?? document.body).appendChild(el);
}

// Тач-цель ссылки ≥ TB.iconHitMobile создаётся паддингом с компенсирующим маргином
// (тот же приём, что аватар идентичности и прежняя строка): раскладка и высота шапки
// не растут. Вниз зона тянется на запас под блоком заголовка до низа тулбара (9 px),
// остальное — вверх (FeatureChatSubtitle.MOBILE_ZONE_* того же размера).
// lineHeight 1 обязателен: от строки «normal» (шрифт и запасной глиф «›») строка вырастала
// выше соседней мета-строки проекта, и блок шапки связанного чата на 1280 был 78,5 вместо 76.
const MOBILE_ROW_H = 16;
const MOBILE_ZONE_BELOW = 9;
const MOBILE_ZONE_ABOVE = TB.iconHitMobile - MOBILE_ROW_H - MOBILE_ZONE_BELOW;
const DESKTOP_ZONE_ABOVE = (TB.iconHitMobile - FS.sm) / 2;

const linkHit = (isMobile: boolean, padX = 0) => {
  const above = isMobile ? MOBILE_ZONE_ABOVE : DESKTOP_ZONE_ABOVE;
  const below = isMobile ? MOBILE_ZONE_BELOW : DESKTOP_ZONE_ABOVE;
  return {
    padding: `${above}px ${padX}px ${below}px`,
    margin: `-${above}px 0 -${below}px`,
    minHeight: TB.iconHitMobile,
    boxSizing: 'border-box' as const,
    lineHeight: 1,
  };
};

// Тач-цель переключателя по ширине: текст «1/N ›» уже 40 px (≈23). Недостающее — горизонтальный
// паддинг БЕЗ компенсирующего маргина: цель честно занимает свои 40 px и не заходит на соседнюю
// ссылку (пересечений нет). Пара целей в мета-строке — 40 (ссылка) + 40 (переключатель): слот
// держит эти 80 px, а имя ссылки при тесноте уступает — обрезается многоточием.
const CYCLE_MIN_W = TB.iconHitMobile;
const CYCLE_PAD_X = 8;

export interface FeatureTitleData {
  // Имя фичи (keyChat.title) — шапка ставит его вместо имени чата.
  name: string;
  // Эпик, чьё имя показывает заголовок: переименование ключевого чата — команда
  // переименования фичи (D4, правило 3), id нужен для неё.
  featureId: string;
  // Проект ЭПИКА — источник цвета заголовка (Д6).
  projectId: string | null;
  ariaLabel: string;
  open: () => void;
}

export interface FeatureMetaLinkData {
  node: ReactNode;
  // Материал для бюджета мета-строки: шапка считает ширину сама (textW), компонент
  // даёт только название и признак переключателя.
  title: string;
  hasCycle: boolean;
}

export interface FeatureHeaderParts {
  titleFeature: FeatureTitleData | null;
  metaLink: FeatureMetaLinkData | null;
  edge: ReactNode;
  alarm: ReactNode;
}

export interface FeatureChatCardProps {
  sessionId: string;
  projectId: string | null;
  isMobile: boolean;
  // Ждут В ЭТОМ чате: фокус в композере (ChatPanel), не переход.
  onFocusComposer: () => void;
  children: (parts: FeatureHeaderParts | null) => ReactNode;
}

export function FeatureChatCard({ sessionId, projectId, isMobile, onFocusComposer, children }: FeatureChatCardProps) {
  // Индекс — строки фич и связь «чат × фича» со связкой keyChat (стор, один запрос на проект).
  useFeaturesIndex(projectId);
  // Run'ы чата — счёт/доля; приходят позже индекса (стор, не props): первый рендер честно
  // деградирует до чисел индекса, приход run дорисовывает кромку без перемонтирования.
  const runs = useFeatureRuns(sessionId);
  // Указатель «со страницы фичи → этот чат»: ссылка возврата обязана вести на ту же
  // вкладку, с которой ушли (returnToFeature), а не ставить «Ход» заново.
  const featureBack = useFeatureBackNav(sessionId);
  // Локальный выбор фичи для переключателя — только пара «этот чат × i-я его связь»:
  // выбор хранится С КЛЮЧОМ чата и читается, только если ключ совпадает. Смена чата или
  // исчезновение связи гасит его ДО первого кадра (сравнение в рендере, не в эффекте):
  // иначе после «1/2 ›» в чате A первый же кадр чата B показал бы его вторую фичу.
  const [sel, setSel] = useState<{ chatId: string; idx: number }>({ chatId: sessionId, idx: 0 });
  const selIdx = sel.chatId === sessionId ? sel.idx : 0;
  // Ф2 (Д4): «Назад» со страницы фичи возвращает фокус на исходную ссылку. One-shot
  // сигнал ставит FeaturePage («К чату»), здесь он читается для СВОЕГО чата и гасится.
  // Ключевой чат: ссылка — заголовок, он в ChatHeaderBar (та же подписка там).
  const linkRef = useRef<HTMLButtonElement | null>(null);
  const linkFocus = useFeatureLinkFocus();
  useEffect(() => {
    if (!linkFocus || linkFocus.chatId !== sessionId) return;
    // Гасит сигнал ТОТ, кто применил: ключевой чат (ссылки здесь нет — она заголовок
    // в ChatHeaderBar) сигнал отдаётся шапке, она читает его раньше нашего clear.
    if (!linkRef.current) return;
    linkRef.current.focus();
    clearFeatureLinkFocus();
  }, [linkFocus, sessionId]);

  const entries = featureOf(sessionId);
  // Ключ: первая связь из featureOf, если не выбрана через «1/N ›» (цикл — локальный индекс).
  const idx = Math.min(selIdx, Math.max(0, entries.length - 1));
  const entry = entries[idx];
  const feature = entry?.feature;
  if (!feature) return <>{children(null)}</>;

  const run = runs.find(r => r.featureId === feature.featureId) ?? null;
  const model = featureChatLinkModel(feature, run, sessionId);
  const total = entries.length;
  const canSwitch = !model.isKey && total > 1;

  // Кромка (Д4): одно заполнение цветом состояния + дорожка C.progressTrack.
  // Percent из модели; данных о шагах нет — однотонная кромка состояния (не выдуманный счёт).
  // Известная 0% — та же формула «длина = доля принятых», что и e2e-спека (R-Ф2, Major 2):
  // заполнение нулевой длины (сегмент-ноль) плюс полная дорожка; однотонная кромка —
  // только когда данных нет. «Нечем заполнять» и «неизвестно» — разные состояния.
  const p = model.edge.percent;
  const bar: TruthBar = p == null
    ? { percent: 0, segments: [{ key: 'accepted', count: 1, color: model.edge.color, label: 'состояние' }], inMaster: 0, masterDraw: 0 }
    : {
        percent: p,
        segments: [
          { key: 'accepted', count: p, color: model.edge.color, label: 'принято' },
          ...(p < 100 ? [{ key: 'notCreated' as const, count: 100 - p, color: C.progressTrack, label: 'осталось' }] : []),
        ],
        inMaster: 0, masterDraw: 0,
      };

  const openFeaturePage = () => {
    // Вкладка ставится явно: без возврата всегда ведём на «Ход».
    setFeatureMainTab('progress');
    const detail: { featureId: string; fromChatId: string; fromChat: boolean; handled?: boolean } =
      { featureId: feature.featureId, fromChatId: sessionId, fromChat: true };
    window.dispatchEvent(new CustomEvent('cc-open-feature', { detail }));
    // Вне проекта (раздел «Чаты») воркспейса нет, и событие никто не принял: открываем
    // проект фичи со страницей фичи — тот же запасной путь, что у returnToFeature.
    if (!detail.handled) {
      const pid = projectId ?? feature.projectId;
      if (pid) {
        window.dispatchEvent(new CustomEvent('cc-open-project-feature', {
          detail: { projectId: pid, featureId: feature.featureId, chatId: sessionId },
        }));
      }
    }
  };

  // Клик по ссылке: с указателем на эту фичу — возврат на записанную вкладку (тот же
  // маршрут, что чип FeatureBackChip); без него — переход на страницу.
  const backHere = featureBack != null && featureBack.featureId === feature.featureId ? featureBack : null;
  const onOpen = () => {
    if (backHere) { returnToFeature(backHere, projectId ?? feature.projectId ?? '', sessionId); return; }
    openFeaturePage();
  };

  // Действие тревоги — тот же маршрут, что был (M2): цель — чат тревоги; «К мержу»
  // ведёт на страницу; ждут в ЭТОМ чате — фокус поля.
  const onAction = () => {
    const action = model.action;
    if (!action) return;
    if (action.toMerge) { openFeaturePage(); return; }
    if (action.sessionId === sessionId) { onFocusComposer(); return; }
    if (action.sessionId) { void openChatById(action.sessionId); return; }
    openFeaturePage();
  };

  // Тихая ссылка + переключатель — соседние цели, не вложенные (порядовый щит гасит
  // всплытие к тач-зоне имени на мобиле и к ссылке персоны; Escape/Tab не гасятся —
  // обход фокуса и закрытие модальных на document).
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const stopKey = (e: { key: string; stopPropagation: () => void }) => {
    if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation();
  };
  const nextEntry = entries[(idx + 1) % total];
  const metaLink: FeatureMetaLinkData | null = model.isKey ? null : {
    title: model.title,
    hasCycle: canSwitch,
    node: (
    <span
      data-testid="feature-chat-link-slot"
      onClick={stop}
      onKeyDown={stopKey}
      // Мин-ширина слота на мобиле — сумма целей, а не 0: иначе ссылка сжимается ниже 40
      // (дефект e99741fa: 27,4 при переключателе 40). Уступает имя ссылки, не цель.
      style={isMobile
        ? { display: 'inline-flex', alignItems: 'flex-start', height: MOBILE_ROW_H, minWidth: canSwitch ? CYCLE_MIN_W * 2 : CYCLE_MIN_W }
        : { display: 'inline-flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' }}
    >
      <button
        ref={linkRef}
        type="button"
        className={LINK_CLASS}
        data-testid="feature-chat-link"
        aria-label={model.ariaLabel}
        title={model.title}
        onClick={onOpen}
        style={{
          // font — ДО spread: shorthand font включает line-height и сбрасывает его;
          // lineHeight:1 из linkHit обязан примениться ПОСЛЕ (дефект 1c63b3de:
          // в бандле lineHeight:1 был, computed — normal).
          font: 'inherit',
          ...linkHit(isMobile),
          display: 'inline-flex', alignItems: 'center', gap: SP.xs,
          minWidth: isMobile ? TB.iconHitMobile : 0, maxWidth: '100%',
          border: 'none', background: 'none', cursor: 'pointer',
          appearance: 'none', color: C.textSecondary, fontSize: isMobile ? FS.xs : FS.sm,
        }}
      >
        <Diamond aria-hidden size={12} strokeWidth={1.5} style={{ flexShrink: 0 }} />
        <span data-testid="feature-chat-link-name" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {model.title}
        </span>
      </button>
      {canSwitch && (
        <button
          type="button"
          data-testid="feature-chat-cycle"
          aria-label={`Следующая фича: ${nextEntry.feature.title}. Сейчас ${idx + 1} из ${total}`}
          title={`Следующая фича: ${nextEntry.feature.title}`}
          onClick={() => setSel({ chatId: sessionId, idx: (idx + 1) % total })}
          style={{
            // Порядок тот же, что у ссылки: font сбрасывает line-height, поэтому он до spread.
            font: 'inherit',
            ...linkHit(isMobile, isMobile ? CYCLE_PAD_X : 0),
            ...(isMobile ? { minWidth: CYCLE_MIN_W, justifyContent: 'center' } : null),
            display: 'inline-flex', alignItems: 'center', gap: SP.xxs, flexShrink: 0,
            border: 'none', background: 'none', cursor: 'pointer', appearance: 'none',
            color: C.textSecondary, fontSize: FS.xs,
          }}
        >
          {`${idx + 1}/${total} ›`}
        </button>
      )}
    </span>
    ),
  };

  // Кромка шапки: трекер 2 px без зазоров и скругления (вместо линии шапки).
  // Доступным именем не озвучивается (Д4): состояние и счёт говорит ссылка.
  const edge = (
    <span data-testid="feature-card-edge" aria-hidden style={{ display: 'block' }}>
      {/* fill: у кромки count — проценты доли (а не число задач), она обязана заполнять
          ширину карточки; компактная единица полосы задач здесь не годится. */}
      <FeatureTrackerBar
        bar={bar} testId="feature-card-bar" fill
        style={{ height: 2, gap: 0, borderRadius: 0, width: '100%' }}
      />
    </span>
  );

  const alarm = !isMobile && model.action ? (
    <Button variant="primary" size="xs" dataTestId="feature-card-action" onClick={onAction} style={{ flexShrink: 0 }}>
      {model.action.label}
    </Button>
  ) : null;

  // Ключевой чат: заголовок-ссылка (имя из keyChat, цвет — проект фичи). Тихой ссылки
  // в мете нет: имя уже заголовок, дубль не рисуется (Д4).
  const titleFeature: FeatureTitleData | null = model.isKey
    ? { name: model.title, featureId: model.featureId, projectId: model.projectId, ariaLabel: model.ariaLabel, open: onOpen }
    : null;

  return <>{children({ titleFeature, metaLink, edge, alarm })}</>;
}
