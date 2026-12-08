// Р38: текст карточки «недоступно» выбирается по провайдеру (unavailableQuotaText):
// у Alibaba Cloud квоту отдаёт только веб-сессия консоли — текст прежний; у остальных
// провайдеров карточка появляется лишь при ненастроенном источнике квоты — называем
// настоящую причину и подсказываем, что задать (Balance/BalanceUrl).
//
// Мутации этого прогона (вывод — в отчёт задачи): в unavailableQuotaText заменить
// проверку `providerKeyOf(key) === 'alibabacloud'` на `false` — тест «Alibaba — прежний
// текст» краснеет; в providerKeyOf отключить отрезку (`providerKeyOf(key) → key`) —
// краснеет тест «ключ аккаунта Alibaba».
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProviderCard, unavailableQuotaText, type ProviderCardData } from '../ProviderCard';

const NBSP = String.fromCharCode(0xA0);
const clean = (s: string) => s.split(NBSP).join(' ');

const cardData = (over: Partial<ProviderCardData> = {}): ProviderCardData => ({
  key: 'opencode-go', name: 'OpenCode Go', color: 'var(--c-group-0)', state: 'unavailable',
  isFree: false, windows: [], pills: [], hasExhausted: false, expandable: false, onRetry: () => {},
  ...over,
});

const html = (data: ProviderCardData): string =>
  clean(renderToStaticMarkup(createElement(ProviderCard, { data })));

describe('unavailableQuotaText — выбор текста по провайдеру', () => {
  it('провайдер без источника квоты — «Источник квоты не настроен» с подсказкой', () => {
    const t = unavailableQuotaText('opencode-go');
    expect(t).toContain('Источник квоты не настроен');
    expect(t).toContain('Balance');
    expect(t).toContain('BalanceUrl');
  });

  it('ключ аккаунта («opencode-go#2») трактуется как ключ провайдера', () => {
    expect(unavailableQuotaText('opencode-go#2')).toBe(unavailableQuotaText('opencode-go'));
  });

  it('Alibaba Cloud — прежний текст про веб-сессию консоли', () => {
    expect(unavailableQuotaText('alibabacloud'))
      .toBe('Квота недоступна — эндпоинт требует веб-сессию консоли. Расход виден в аналитике.');
  });

  // Ключ аккаунта Alibaba («alibabacloud#2») обязан отрезаться до ключа провайдера:
  // без отрезки (мутация `providerKeyOf(key) → key`) этот тест краснеет.
  it('ключ аккаунта Alibaba («alibabacloud#2») — тоже прежний текст', () => {
    expect(unavailableQuotaText('alibabacloud#2'))
      .toBe('Квота недоступна — эндпоинт требует веб-сессию консоли. Расход виден в аналитике.');
  });
});

describe('рендер карточки «недоступно»', () => {
  it('карточка opencode-go — новый текст, слова про веб-сессию нет', () => {
    const h = html(cardData({ key: 'opencode-go', name: 'OpenCode Go' }));
    expect(h).toContain('Источник квоты не настроен');
    expect(h).not.toContain('веб-сессию');
  });

  it('карточка Alibaba Cloud — прежний текст, нового нет', () => {
    const h = html(cardData({ key: 'alibabacloud', name: 'Alibaba Cloud' }));
    expect(h).toContain('эндпоинт требует веб-сессию консоли');
    expect(h).not.toContain('Источник квоты не настроен');
  });
});
