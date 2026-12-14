// Общий стек Provider'ов ленты и слоя «Отправляется…» (LS-1 доработка, вердикт d257dfcd):
// запись «sending» в слое обязана рендериться так же, как её отрисует лента после
// 'started' — в детском чате markdown-ссылка текстом без <a>, внешняя картинка подписью
// alt без <img> (детская лента, §8 п.5; contexts.ts ChildFeedContext, контракт
// Markdown-в-пузыре LocalSendList). До доработки слой ChatPanel завёртывался только в
// проект/дерево/сессию: в детском чате реплика меняла облик после исхода хаба.
// Стек вынесен в ChatFeedProviders — тесты ниже: облик слоя под детским/взрослым
// контекстом и сторож ChatPanel (слой и лента обёрнуты ОДНИМ стеком, без второй копии).
// SSR-паттерн, как LocalSendList.test.tsx и MarkdownContent.childFeed.test.tsx: рендер
// настоящий (react-markdown), сеть и наблюдатель видимости — заглушки.

import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
// Исходник ChatPanel строкой — как в ChildCenterEmpty.test.tsx:10 (?raw-импорт не тянет
// модульный граф и не требует node:fs, которого нет в браузерном tsconfig *.test.tsx)
import chatPanelSrc from '../ChatPanel.tsx?raw';

// Шпионы — как в MarkdownContent.childFeed.test.tsx: тяжёлые хвосты MarkdownContent
// (подсветка, mermaid, сеть, IntersectionObserver) под заглушками, рендер — настоящий
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('../MermaidDiagram', () => ({ MermaidDiagram: () => null }));
vi.mock('../../lib/api', () => ({
  api: {
    files: {
      getContent: () => Promise.resolve({ content: null, isBinary: false, isImage: false }),
      locate: () => Promise.resolve([]),
    },
  },
}));
vi.mock('../../lib/useInView', () => ({ useInView: () => [() => {}, false] }));
// readStoredToken — без хранилища (среда node); остальное — настоящий модуль
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, readStoredToken: () => null };
});

import { ChatFeedProviders, type ChatFeedProviderValues } from './ChatFeedProviders';
import { LocalSendList } from './LocalSendList';
import type { LocalSend } from '../../lib/chatReducer';

// Значения стека — как у ChatPanel по умолчанию (проект/дерево/сессия заданы, обработчики
// и Costs/Visibility отсутствуют): проверяется облик от ChildFeedContext, остальное — фон
const values: ChatFeedProviderValues = {
  falCostByRequest: new Map(), glifCostByJob: new Map(), mediaVisibility: null,
  project: null, treePath: null, sessionId: 's1',
  openFile: null, openReader: null, openTaskAside: null,
  teamPlan: null, teamEscalation: null, speakingItem: null, toolLiveness: null,
  childFeed: false,
};

// Реплика с отправкой: markdown-ссылка наружу и внешняя картинка — два места, где
// детский и взрослый облик расходятся
const sending: LocalSend = {
  localId: 'ls-1',
  text: '[отчёт](https://example.com) ![котик](https://e.com/a.png)',
  attachedPaths: [], mode: null, seen: 0, state: 'sending',
};

const renderLayer = (childFeed: boolean): string => renderToStaticMarkup(createElement(
  ChatFeedProviders, {
    values: { ...values, childFeed },
    children: createElement(LocalSendList, { outbox: [sending], sessionId: 's1' }),
  },
));

const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;

describe('ChatFeedProviders: слой «Отправляется…» под провайдерами ленты', () => {
  it('детский контекст: запись sending без <a> и без <img> — ссылка текстом, картинка подписью alt', () => {
    const html = renderLayer(true);
    // Мутация «убрать ChildFeedContext из обёртки» делает ссылку и картинку взрослыми
    // (кликабельная <a>, загружаемая <img>) — красной оказывается эта проверка
    expect(count(html, /<a\b/g), 'в детском слое появилась кликабельная ссылка').toBe(0);
    expect(count(html, /<img\b/g), 'в детском слое появилась загружаемая внешняя картинка').toBe(0);
    // Текст ссылки и alt на месте: реплика не потерялась, только лишена механики
    expect(html).toContain('отчёт');
    expect(html).toContain('котик');
    // Каркас слоя на месте — иначе «нет <a>/<img>» было бы вакуумом
    expect(html).toContain('data-testid="local-send-list"');
    expect(html).toContain('Отправляется…');
  });

  it('взрослый контекст: ссылка остаётся <a href>, картинка — <img>: взрослая лента без регрессии', () => {
    const html = renderLayer(false);
    expect(count(html, /<a href="https:\/\/example\.com"/g)).toBe(1);
    expect(count(html, /<img\b/g)).toBe(1);
    expect(html).toContain('data-testid="local-send-list"');
  });

  // LS-3 (хрупкий сторож «детский+проект» из 7dfbfae8): кейсы выше рендерили слой
  // при project=null, а вложения с подписью от проекта не проверялись вовсе —
  // мутация «LocalSendRow перестал читать ChatProjectContext» краснела бы только
  // на картинках. Кейс: project != null + childFeed=true + вложение-не-картинка —
  // подпись в ленте берётся из relPathTree(project.rootPath), детский облик
  // markdown-ссылки сохраняется. Облик тот же, что в ленте, при том же стеке.
  it('детский контекст с проектом: подпись вложения от rootPath проекта, markdown-ссылка текстом', () => {
    const html = renderToStaticMarkup(createElement(
      ChatFeedProviders, {
        values: { ...values, childFeed: true, project: { id: 'p1', rootPath: '/repo' } },
        children: createElement(LocalSendList, {
          outbox: [{ ...sending, attachedPaths: ['/repo/dir/report.md'] }],
          sessionId: 's1',
        }),
      },
    ));
    // Детский облик: кликабельных ссылок и загружаемых картинок нет
    expect(count(html, /<a\b/g), 'в детском слое появилась кликабельная ссылка').toBe(0);
    expect(count(html, /<img\b/g), 'в детском слое появилась картинка').toBe(0);
    // Проект потреблён: подпись — путь ОТНОСИТЕЛЬНО rootPath проекта, как в ленте.
    // Мутация «слой не читает ChatProjectContext» краснит эту строку: fallback
    // (без проекта) дал бы голый basename 'report.md'.
    expect(html).toContain('dir/report.md');
    expect(html).not.toContain('/repo/dir/report.md');
    expect(html).toContain('data-testid="local-send"');
  });

  it('ChatPanel заворачивает ленту и слой в ОДИН стек ChatFeedProviders, второй копии нет', () => {
    const src = chatPanelSrc;
    // Лента: стек рендерит feedNodes. Сторож не должен зависеть от форматирования
    // (однострочный JSX или переносы/атрибуты) — между тегами допустим любой пробел
    expect(src).toMatch(/<ChatFeedProviders\s+values=\{feedStackValues\}>\s*\{feedNodes\}\s*<\/ChatFeedProviders>/);
    // Слой: тот же стек (один набор значений) обёртывает LocalSendList — мутация
    // «вернуть слою отдельные Provider'ы» или «убрать обёртку у слоя» краснит это
    expect(src).toMatch(/<ChatFeedProviders\s+values=\{feedStackValues\}>\s*<LocalSendList\b/);
    // Стек не задублирован внутри ChatPanel: инлайновая цепочка Provider'ов не вернулась
    expect(count(src, /<FalCostContext\.Provider\b/g), 'в ChatPanel вторая копия стека провайдеров').toBe(0);
  });
});
