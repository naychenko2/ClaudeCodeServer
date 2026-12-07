// Ч6 (фича b1bbcf43, шаг Ч6): шторка «Генерация» на телефоне (screens-chat.md, genpanel).
// Инвариант шага: двойной тап «Сгенерировать» — один запуск (запуск тратит деньги;
// замок — ref, два клика в одном батче видят его синхронно, state ещё не обновлён).
// Мутация «снять блокировку» (lockRef) краснит первый кейс.
// Окружение — node + linkedom, как в MobileSheet.test: клики — el.click(),
// ввод — через сеттер прототипа (value-tracker React).
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: () => ({
    matches: false, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
});
// React решает, навешивать ли слушатель «input», по isEventSupported: 'oninput' in
// document. В linkedom свойства нет — без этой строки onChange поля не срабатывает
// (тот же приём, что в mobileBoard.test и ComposerMobile.test)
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

// react/react-dom грузятся ПОСЛЕ заглушек окружения — иначе event system захватывает
// не тот документ (так же устроен MobileSheet.test)
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { GenerationSheet } = await import('../GenerationSheet');
type GenKind = import('../GenerationSheet').GenKind;

const roots: Root[] = [];
async function renderSheet(
  onGenerate: (kind: GenKind, prompt: string) => Promise<void> | void,
  initialKind?: GenKind,
) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(GenerationSheet, { onClose: () => {}, onGenerate, initialKind }));
  });
  roots.push(root);
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  // Портал шторки живёт в doc.body — лишнее вокруг #root убираем
  for (const child of Array.from(doc.body.children)) {
    if (child.id !== 'root') child.remove();
  }
  doc.getElementById('root')!.innerHTML = '';
});

// — поиск элементов (портал в doc.body — ищем по документу) —

const runBtn = () => doc.querySelector('button[data-testid="gen-sheet-run"]') as HTMLElement | null;
const promptField = () => doc.querySelector('textarea#gen-sheet-prompt') as HTMLTextAreaElement | null;
const byText = (t: string) =>
  (Array.from(doc.body.querySelectorAll('button')) as HTMLElement[])
    .find(b => (b.textContent ?? '').includes(t)) ?? null;

// Ввод — через сеттер прототипа (value-tracker React): прямое присваивание .value
// трекер не видит и onChange не срабатывает (как в ComposerMobile.test)
const typePrompt = async (value: string) => {
  const ta = promptField()!;
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLTextAreaElement: { prototype: Record<string, unknown> } }).HTMLTextAreaElement.prototype, 'value',
  );
  if (desc && typeof (desc as { set?: unknown }).set === 'function') (desc as { set: (v: string) => void }).set.call(ta, value);
  else (ta as unknown as { value: string }).value = value;
  await act(async () => { ta.dispatchEvent(new win.Event('input', { bubbles: true })); });
};

describe('Ч6: двойной тап «Сгенерировать» — один запуск (c1)', () => {
  it('два клика в одном батче — один запуск; замок не залипает', async () => {
    let release!: () => void;
    const pending = new Promise<void>(res => { release = res; });
    const onGenerate = vi.fn(() => pending);
    await renderSheet(onGenerate);
    await typePrompt('кот-космонавт');
    const btn = runBtn()!;
    expect(btn).toBeTruthy();
    // Два клика подряд: второй приходит до перерисовки (кнопка ещё не disabled) —
    // спасает только синхронный замок
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(onGenerate).toHaveBeenCalledWith('image', 'кот-космонавт');
    // Запуск завершился — замок снят, новый тап запускает снова
    await act(async () => { release(); });
    await act(async () => { runBtn()!.click(); });
    expect(onGenerate).toHaveBeenCalledTimes(2);
  });

  it('пустое описание — кнопка выключена, тап не запускает', async () => {
    const onGenerate = vi.fn();
    await renderSheet(onGenerate);
    const btn = runBtn()!;
    expect(btn.hasAttribute('disabled')).toBe(true);
    await act(async () => { btn.click(); });
    expect(onGenerate).not.toHaveBeenCalled();
  });
});

describe('Ч6: вид и промпт — состав шторки genpanel', () => {
  it('сегмент «Звук» — запуск получает вид audio', async () => {
    const onGenerate = vi.fn(() => Promise.resolve());
    await renderSheet(onGenerate);
    await typePrompt('мелодия для заставки');
    const sound = byText('Звук');
    expect(sound).toBeTruthy();
    await act(async () => { sound!.click(); });
    await act(async () => { runBtn()!.click(); });
    expect(onGenerate).toHaveBeenCalledWith('audio', 'мелодия для заставки');
  });

  it('сегменты вида: три варианта по макету (картинка, звук, видео)', async () => {
    await renderSheet(() => {});
    expect(byText('Картинка')).toBeTruthy();
    expect(byText('Звук')).toBeTruthy();
    expect(byText('Видео')).toBeTruthy();
  });
});