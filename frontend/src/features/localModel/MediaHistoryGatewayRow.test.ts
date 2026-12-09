// Р51: записи шлюза (source=media-gateway, ADR-044) видны в истории, но не
// открываются: файл результата ушёл на площадку, на нашем бою его нет.
// Строка шлюза не кликабельна (не <button>, aria-label без «Открыть детали»),
// файл не запрашивается (ни миниатюра, ни плеер), вместо миниатюры — плитка
// вида с пометкой, в строке видно «результат ушёл на площадку». Обычные
// записи (source=local-media) открываются как раньше.
//
// Окружение node SSR: renderToStaticMarkup (паттерн MediaTabGateway.test.ts).
// useMediaHistory замокан: фиксированные записи, без фетчей.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MediaHistory } from './MediaHistory';
import type { MediaHistoryRecord } from './types';

vi.mock('./useMediaHistory', () => ({
  useMediaHistory: () => ({
    filters: { kind: 'all', period: '7d', outcome: null, model: null, login: null },
    records: (globalThis as { __historyRecords?: MediaHistoryRecord[] }).__historyRecords ?? [],
    cursor: null,
    loading: false,
    loadingMore: false,
    error: null,
    counters: { kinds: {}, outcomes: {} },
    setFilters: () => {},
    resetFilters: () => {},
    loadMore: () => {},
    refresh: () => {},
    retry: () => {},
  }),
}));

vi.mock('../../lib/defaultPersona', () => ({
  useMe: () => ({
    loaded: true, userId: 'u1', username: 'me', defaultPersonaId: null,
    role: '', needsOnboarding: false, onboardingSessionId: null, executionEnvironment: null,
  }),
}));

// Запись шлюза: картинка, завершена, результат ушёл на площадку
const gatewayRecord: MediaHistoryRecord = {
  id: 'gw-1', kind: 'image', op: 'generate_image', model: 'qwen-image',
  owner: 'andrey', status: 'completed', outcome: 'completed',
  enqueuedAt: '2026-12-08T10:00:00Z', startedAt: '2026-12-08T10:00:05Z', finishedAt: '2026-12-08T10:01:00Z',
  source: 'media-gateway',
};

// Обычная запись: local-media, завершённая картинка — миниатюру тянем
const localRecord: MediaHistoryRecord = {
  id: 'loc-1', kind: 'image', op: 'generate_image', model: 'qwen-image',
  owner: 'andrey', status: 'completed', outcome: 'completed',
  enqueuedAt: '2026-12-08T09:00:00Z', startedAt: '2026-12-08T09:00:03Z', finishedAt: '2026-12-08T09:00:40Z',
  source: 'local-media',
};

// Запись шлюза со звуком: плеер с полным файлом не рисуем
const gatewayAudio: MediaHistoryRecord = {
  id: 'gw-a', kind: 'audio', op: 'text_to_audio', model: 'qwen-tts',
  owner: 'andrey', status: 'completed', outcome: 'completed',
  enqueuedAt: '2026-12-08T08:00:00Z', startedAt: '2026-12-08T08:00:02Z', finishedAt: '2026-12-08T08:00:30Z',
  source: 'media-gateway',
};

// Обычный звук: плеер рисуем, как раньше
const localAudio: MediaHistoryRecord = {
  id: 'loc-a', kind: 'audio', op: 'text_to_audio', model: 'qwen-tts',
  owner: 'andrey', status: 'completed', outcome: 'completed',
  enqueuedAt: '2026-12-08T07:00:00Z', startedAt: '2026-12-08T07:00:02Z', finishedAt: '2026-12-08T07:00:20Z',
  source: 'local-media',
};

function render(records: MediaHistoryRecord[]): string {
  (globalThis as { __historyRecords?: MediaHistoryRecord[] }).__historyRecords = records;
  return renderToStaticMarkup(createElement(MediaHistory, { media: null, isMobile: false }));
}

describe('строка истории: запись шлюза не открывается (Р51)', () => {
  it('запись шлюза рисуется в ленте с пометкой «результат ушёл на площадку»', () => {
    const html = render([gatewayRecord]);
    expect(html).toContain('результат ушёл на площадку');
    expect(html).toContain('qwen-image');
  });

  it('строка шлюза не кликабельна: не <button>, aria-label без «Открыть детали»', () => {
    const html = render([gatewayRecord]);
    // aria-label строки шлюза есть, но без «Открыть детали»
    const gwLabel = /aria-label="([^"]*Результат ушёл на площадку[^"]*)"/.exec(html)?.[1];
    expect(gwLabel).toBeDefined();
    expect(gwLabel).not.toContain('Открыть детали');
    // элемент строки — <div>, не <button>
    expect(html).toContain(`<div aria-label="${gwLabel}"`);
    expect(html).not.toContain(`<button aria-label="${gwLabel}"`);
  });

  it('у записи шлюза файл не запрашивается: ни миниатюры, ни плеера', () => {
    const html = render([gatewayRecord, gatewayAudio]);
    expect(html).not.toContain('/api/local-model/history/gw-1/file');
    expect(html).not.toContain('/api/local-model/history/gw-a/file');
    expect(html).not.toContain('<audio');
  });

  it('обычная запись по-прежнему открывается: <button> с «Открыть детали» и миниатюрой', () => {
    const html = render([localRecord, localAudio]);
    expect(html).toContain('Открыть детали');
    expect(html).toContain('<button aria-label="');
    // миниатюра завершённой картинки и плеер звука — как раньше
    expect(html).toContain('/api/local-model/history/loc-1/file');
    expect(html).toContain('size=thumb');
    expect(html).toContain('/api/local-model/history/loc-a/file');
    expect(html).toContain('size=full');
    expect(html).toContain('<audio');
  });

  it('в одной ленте: шлюз не кликабелен, соседняя обычная запись — кликабельна', () => {
    const html = render([gatewayRecord, localRecord]);
    expect(html).toContain('результат ушёл на площадку');
    expect(html).toContain('Открыть детали');
    expect(html).toContain('/api/local-model/history/loc-1/file');
    expect(html).not.toContain('/api/local-model/history/gw-1/file');
  });
});