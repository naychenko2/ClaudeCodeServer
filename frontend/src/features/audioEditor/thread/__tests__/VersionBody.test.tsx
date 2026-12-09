// Ч6д (фича b1bbcf43): системный back закрывает MIDI-экран. Экран открывается hash
// #/midi/…, но модалка держалась только на React-state — системный back откатывал hash,
// а модалка оставалась открытой (второй back уводил из чата). Слушатель сверяет адрес со
// своим экраном (рецепт ReaderMobileScreen): собственная смена (openFull) ставит ровно
// этот адрес и игнорируется. Мутация «убрать слушатель» (эффект hashchange в MidiBlock)
// красит кейс.
//
// Окружение — node + linkedom, как в GenerationSheet.test: клики — el.click().
// Просмотрщик нот (MidiEditor) тяжёл (Web Audio, PianoRoll) и в деле теста не нужен:
// заменён стабом, который умеет только звать onExpand — открыть полноэкранный режим.
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  // У linkedom нет location/history — подставляем управляемые заглушки (как в fakeDom-патче
  // MediaBlockRole.test): экран пишет адрес, тест откатывает его и диспатчит hashchange
  location: { hash: '' },
  history: { back: () => {} },
  // Мобильная раскладка: совпадает только max-width (useIsMobile)
  matchMedia: (q: string) => ({
    matches: q.includes('max-width'),
    addEventListener: () => {}, removeEventListener: () => {},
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
vi.stubGlobal('KeyboardEvent', win.KeyboardEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Стаб просмотрщика: кнопка с testid по варианту; inline-кнопка зовёт onExpand
vi.mock('../../../../components/midi/MidiEditor', async () => {
  const { createElement } = await import('react');
  return {
    MidiEditor: (props: { variant: 'inline' | 'full'; onExpand?: () => void }) =>
      createElement('button', { 'data-testid': `midi-${props.variant}`, onClick: props.onExpand }, props.variant),
  };
});

// react/react-dom грузятся ПОСЛЕ заглушек окружения — иначе event system захватывает
// не тот документ (так же устроен GenerationSheet.test)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { VersionBody } = await import('../VersionBody');
const { MIDI_HASH_PREFIX } = await import('../../../../lib/tabStack');
type AudioThread = import('../../api').AudioThread;
type AudioThreadVersion = import('../../api').AudioThreadVersion;

// Версия «в MIDI»: файл роли midi без главного звука (midiFileOf его находит, hasMain — нет)
const version: AudioThreadVersion = {
  id: 'v1', number: 1, jobId: null, variant: null, baseVersionId: null,
  files: [{ role: 'midi', path: 'audio/мелодия.mid' }],
  license: null, createdAt: '2026-12-01T00:00:00Z',
};
const thread: AudioThread = {
  id: 't1', file: 'audio/мелодия.mid', lineage: [], draftFolder: null,
  createdAt: '2026-12-01T00:00:00Z', versions: [version], currentVersionId: 'v1',
  launches: [], settings: null, name: 'мелодия',
};

const roots: Root[] = [];
async function renderBody() {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(VersionBody, { scope: 'p1', sessionId: 's1', thread, version }));
  });
  roots.push(root);
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // Портал модалки живёт в doc.body — лишнее вокруг #root убираем
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
});

describe('Ч6д: системный back закрывает MIDI-экран', () => {
  it('внешняя смена hash (системный back) — модалка закрыта, state синхронен', async () => {
    await renderBody();
    // Открыли экран: кнопка-стаб встроенного просмотрщика зовёт onExpand → openFull
    const expand = doc.querySelector('button[data-testid="midi-inline"]') as HTMLElement | null;
    expect(expand, 'встроенный просмотрщик на месте').toBeTruthy();
    await act(async () => { expand!.click(); });
    expect(win.location.hash, 'hash MIDI-экрана поставлен').toBe(MIDI_HASH_PREFIX + encodeURIComponent('мелодия.mid'));
    // Модалка открыта: полноэкранный просмотрщик в портале body
    expect(doc.querySelector('button[data-testid="midi-full"]'), 'модалка открыта').toBeTruthy();
    // Системный back: hash откатился на прежний адрес, пришёл hashchange
    await act(async () => {
      win.location.hash = '#/chats/s1';
      win.dispatchEvent(new win.Event('hashchange'));
    });
    expect(doc.querySelector('button[data-testid="midi-full"]'), 'модалка закрыта внешним hashchange').toBeNull();
    // State синхронен с адресом: встроенный просмотрщик вернулся на своё место
    expect(doc.querySelector('button[data-testid="midi-inline"]'), 'встроенный просмотрщик вернулся').toBeTruthy();
  });
});