// Ч7 (фича b1bbcf43, screens-chat.md «Разговор без рук»): гейт озвучки экрана.
//   • ответ, пришедший после «Завершить», не озвучивается (устаревший ход);
//   • при активном распознавании (микрофон открыт) озвучка не стартует — эхо;
//   • положительный контроль: пока разговор жив и микрофон закрыт, сигнал озвучки
//     уходит владельцу (гейт не «никогда не звать», а именно по условиям).
//
// Мутации, на которые тесты краснеют:
//   • «без проверки завершения» — снять в HandsFreePage строку
//     `if (finishedRef.current) return;` → тест 1 краснеет (сигнал уходит после Завершить);
//   • «без проверки микрофона» — снять строку
//     `if (phase === 'listening' || phase === 'pending') return;` → тест 2 краснеет.
//
// Окружение — node + linkedom (приём CommitMobile.test.tsx). Экран рендерит портал в
// document.body, поэтому кнопки ищем по всему документу.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { HandsFreePage } = await import('../HandsFreePage');

let root: ReturnType<typeof createRoot> | null = null;

async function renderPage(props: Record<string, unknown>) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(createElement(HandsFreePage, props));
  });
}

async function rerender(props: Record<string, unknown>) {
  await act(async () => {
    root!.render(createElement(HandsFreePage, props));
  });
}

const finishBtn = () => doc.querySelector('[data-handsfree-finish]') as HTMLButtonElement | null;

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('гейт озвучки экрана «Разговор без рук» (Ч7)', () => {
  // Устаревший ответ: ход доживал хвост после «Завершить» — озвучка не стартует
  it('ответ после Завершить не озвучивается', async () => {
    const speakCalls: string[] = [];
    const onSpeakAnswer = (p: string) => { speakCalls.push(p); };
    const onFinish = vi.fn();
    await renderPage({ phase: 'waiting', buffer: '', voiceMode: true, onFinish, onSpeakAnswer });

    // Тап по «Завершить»: экран помнит завершение и зовёт владельца
    await act(async () => { finishBtn()!.click(); });
    expect(onFinish).toHaveBeenCalledTimes(1);

    // Поздний ответ: фаза озвучки приходит уже после завершения разговора
    await rerender({ phase: 'waiting', buffer: '', voiceMode: true, onFinish, onSpeakAnswer, speechPhase: 'willSpeak' });
    expect(speakCalls).toHaveLength(0);
  });

  // Эхо-защита: микрофон открыт (распознавание) — озвучка под ним не стартует
  it('при активном распознавании озвучка не стартует (0 вызовов TTS)', async () => {
    const speakCalls: string[] = [];
    const onSpeakAnswer = (p: string) => { speakCalls.push(p); };
    await renderPage({ phase: 'listening', buffer: '', voiceMode: true, onSpeakAnswer });

    // Фаза озвучки ответа приходит, пока петля ещё слушает
    await rerender({ phase: 'listening', buffer: '', voiceMode: true, onSpeakAnswer, speechPhase: 'willSpeak' });
    expect(speakCalls).toHaveLength(0);

    // И в окне отправки (pending) — микрофон тоже открыт, озвучки нет
    await rerender({ phase: 'pending', buffer: 'привет', voiceMode: true, onSpeakAnswer, speechPhase: 'speaking' });
    expect(speakCalls).toHaveLength(0);
  });

  // Положительный контроль: гейт пропускает сигнал, когда разговор жив и микрофон закрыт
  it('пока разговор жив и микрофон закрыт, сигнал озвучки уходит владельцу', async () => {
    const speakCalls: string[] = [];
    const onSpeakAnswer = (p: string) => { speakCalls.push(p); };
    await renderPage({ phase: 'waiting', buffer: '', voiceMode: true, onSpeakAnswer });

    await rerender({ phase: 'waiting', buffer: '', voiceMode: true, onSpeakAnswer, speechPhase: 'willSpeak' });
    expect(speakCalls).toEqual(['willSpeak']);
  });
});