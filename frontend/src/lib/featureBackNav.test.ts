// Стор «← назад» (featureBackNav): откуда пришли в ключевой чат, в памяти вкладки.
// Чистая логика (без DOM): запись/сброс/чтение по текущему чату.
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { recordBackNav, recordFeatureReturn, clearBackNav, getBackNav, backNavFrom, featureBackNavFrom, normalizeBackTarget, __test } from './featureBackNav';
import { __test as pageStore, setFeatureMainTab } from './featurePage';

beforeEach(() => __test.reset());

describe('featureBackNav', () => {
  it('recordBackNav: записывает from→to; backNavFrom(to) = from, backNavFrom(другой) = null', () => {
    recordBackNav('chat-exec', 'chat-key');
    expect(getBackNav()).toEqual({ from: 'chat-exec', fromKind: 'chat', to: { kind: 'chat', id: 'chat-key' } });
    expect(backNavFrom('chat-key')).toBe('chat-exec');
    expect(backNavFrom('other')).toBeNull();
    expect(backNavFrom(null)).toBeNull();
  });

  it('recordBackNav(from, from) — не переход: указатель не ставится', () => {
    recordBackNav('chat-a', 'chat-a');
    expect(getBackNav()).toBeNull();
    expect(backNavFrom('chat-a')).toBeNull();
  });

  it('recordBackNav с пустым from/to — не записывается', () => {
    recordBackNav('', 'chat-key');
    expect(getBackNav()).toBeNull();
    recordBackNav('chat-exec', '');
    expect(getBackNav()).toBeNull();
  });

  it('clearBackNav: сбрасывает; повторный clear — идемпотентен', () => {
    recordBackNav('chat-exec', 'chat-key');
    clearBackNav();
    expect(getBackNav()).toBeNull();
    expect(backNavFrom('chat-key')).toBeNull();
    clearBackNav(); // не падает
    expect(getBackNav()).toBeNull();
  });

  it('смена проекта: clearBackNav сбрасывает указатель (не перескакивает через границу проекта)', () => {
    // Указатель из старого проекта (чат → фича) записан; WorkspacePage при перемонтировании
    // (смена проекта, key={project.id}) зовёт clearBackNav, чтобы он не применился к новому.
    recordBackNav('chatA', { kind: 'feature', id: 'f1' });
    expect(getBackNav(), 'указатель не записан').not.toBeNull();
    clearBackNav();
    expect(getBackNav(), 'указатель из старого проекта не сброшен').toBeNull();
  });

  it('recordBackNav поверх прежнего — заменяет указатель (один «← назад»)', () => {
    recordBackNav('chat-a', 'chat-key');
    recordBackNav('chat-b', 'chat-key');
    expect(getBackNav()).toEqual({ from: 'chat-b', fromKind: 'chat', to: { kind: 'chat', id: 'chat-key' } });
    expect(backNavFrom('chat-key')).toBe('chat-b');
  });

  it('backNavFrom: только когда to === текущий чат (иначе null, даже если from совпадает)', () => {
    recordBackNav('chat-exec', 'chat-key');
    // from = 'chat-exec', но мы в 'chat-exec' (это from, не to) → null.
    expect(backNavFrom('chat-exec')).toBeNull();
  });
});

describe('featureBackNav: цель перехода (chat | feature) и нормализация старой строки', () => {
  beforeEach(() => __test.reset());

  it('normalizeBackTarget: старая строка (id чата) → { kind: chat, id }', () => {
    expect(normalizeBackTarget('chat-key')).toEqual({ kind: 'chat', id: 'chat-key' });
  });

  it('normalizeBackTarget: объект { kind, id } — как есть (feature)', () => {
    expect(normalizeBackTarget({ kind: 'feature', id: 'f1' })).toEqual({ kind: 'feature', id: 'f1' });
  });

  it('recordBackNav с целем-фичей: to = { kind: feature, id }; backNavFrom(чата) = null', () => {
    recordBackNav('chat-exec', { kind: 'feature', id: 'f1' });
    expect(getBackNav()).toEqual({ from: 'chat-exec', fromKind: 'chat', to: { kind: 'feature', id: 'f1' } });
    // Страница фичи — не чат: «← назад» по chat-id не совпадает (backNavFrom ищет to-чат).
    expect(backNavFrom('f1')).toBeNull();
    expect(backNavFrom('chat-exec')).toBeNull();
  });

  it('«чат → тот же чат» (to.kind=chat, id=from) — не переход', () => {
    recordBackNav('chat-a', 'chat-a');
    expect(getBackNav()).toBeNull();
  });

  it('«чат → фича с тем же id» — переход (разные поверхности, guard не срабатывает)', () => {
    recordBackNav('f1', { kind: 'feature', id: 'f1' });
    expect(getBackNav()).toEqual({ from: 'f1', fromKind: 'chat', to: { kind: 'feature', id: 'f1' } });
  });
});

// GC-F11: снимок вида «Хронологии» (этап · карточка · прокрутка) — его берёт
// recordFeatureReturn у зарегистрированного поставщика, а не у вызывающих.
// Мутации (в отчёте): (1) не звать поставщика в recordFeatureReturn → «пишет снимок»
// краснеет; (2) не чистить pending в recordFeatureReturn → «новый переход невалидирует»
// краснеет; (3) не брать featureId в consume → «для другой фичи false» краснеет.
//
// GC-F11R2 (дефект 7d399549): прокрутка — scrollTop внутреннего контейнера страницы
// (FeaturePage.tsx:366), не window.scrollY; гашение снимка — только подтверждённое
// применение (commitFeatureViewApplied), а не при чтении/применении. Мутации:
// (4) чистить pending при применении, не перенося в lastApplied → «commit переносит»
// краснеет; (6) не чистить lastApplied в recordFeatureReturn → «новый переход гасит
// подтверждённый» краснеет.
//
// GC-F11R3 (мажоры ревью GC-R-P5): подтверждение идемпотентно по seq (повторный вызов
// с тем же seq — no-op: StrictMode дважды зовёт эффекты монтирования, прежнее
// «закрытие окна повторным подтверждением» съедало окно до реального remount); окно
// расходует стабильный кадр после применения (scheduleConsume).
// GC-F11R4 (мажор ревью GC-R-P6): размонтирование ВКЛАДКИ — не сигнал ухода: пока
// вкладка не смонтирована, расход откладывается — окно достаётся remount-инстансу,
// пока хватает потолка отложений (CONSUME_MAX_DEFERS отложений по CONSUME_MS каждое):
// при более долгом ответе сервера remount окна уже не найдёт — возврат откроет
// «Хронологию» с дефолтным видом. Окно гасит уход со СТРАНИЦЫ (registerFeaturePage,
// отложенная проверка: мнимый unmount→mount StrictMode её отменяет). Мутации:
// (5) гасить lastApplied при повторном подтверждении с тем же seq (старый механизм) →
// «повторное подтверждение идемпотентно» краснеет; (7) никогда не расходовать окно
// (нет scheduleConsume) → «окно расходует стабильный кадр» краснеет; (8) вернуть
// зависимость расхода от размонтирования вкладки (прежний _unmountStamp) → «размонтирование
// вкладки не отменяет расход» краснеет; (9) страница не гасит окно при уходе → «уход со
// страницы гасит…» краснеет; (10) гасить окно сразу при cleanup страницы → «мнимый
// unmount→mount не гасит» краснеет; (11) чужой featureId тоже гасится проверкой →
// «чужая страница ничего не гасит» краснеет.
describe('featureBackNav: снимок вида (GC-F11)', () => {
  it('поставщик зарегистрирован → recordFeatureReturn пишет снимок в указатель', () => {
    const off = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(getBackNav()?.view, 'снимка в указателе нет').toEqual({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 });
    off();
  });

  it('поставщика нет (или он для другой фичи) → снимка нет', () => {
    const off = __test.registerFeatureViewProvider('other', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 7 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(getBackNav()?.view ?? null, 'чужой поставщик дал снимок').toBeNull();
    off();
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(getBackNav()?.view ?? null, 'после снятия снимок остался').toBeNull();
  });

  it('снятие старого монтирования не стирает новую регистрацию (identity-suffix)', () => {
    const offOld = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'old', expandedKey: null, scrollTop: 0 }));
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'new', expandedKey: null, scrollTop: 0 }));
    offOld();
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(getBackNav()?.view?.stageKey, 'старое снятие стёрло новую регистрацию').toBe('new');
  });

  it('consume переносит снимок в pending; чтение самого по себе его не гасит', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1'), 'снимка не было').toBe(true);
    const p = __test.pendingFeatureView('f1');
    expect(p, 'pending не взят').not.toBeNull();
    expect(p!.view).toEqual({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 });
    // Чтение (инициализация состояния вкладки) ничего не гасит: повторное чтение —
    // тот же снимок (remount вкладки читает его же).
    expect(__test.pendingFeatureView('f1'), 'чтение погасило pending').not.toBeNull();
    expect(__test.lastAppliedFeatureView('f1'), 'lastApplied поставлен без подтверждения').toBeNull();
  });

  it('pending переживает clearBackNav: указатель погасен, снимок цел (дефект 4c4645e2)', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    __test.consumeFeatureViewReturn('f1');
    clearBackNav(); // обработчик cc-open-feature гасит указатель ПОСЛЕ consume
    expect(getBackNav(), 'указатель не погашен').toBeNull();
    expect(__test.pendingFeatureView('f1'), 'снимок погас вместе с указателем').not.toBeNull();
  });

  it('consume без снимка или для другой фичи → false, pending не ставится', () => {
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича'); // поставщика нет → view нет
    expect(__test.consumeFeatureViewReturn('f1'), 'пустой consume дал true').toBe(false);
    expect(__test.pendingFeatureView('f1')).toBeNull();
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: null, expandedKey: null, scrollTop: 0 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('other'), 'чужая фича приняла снимок').toBe(false);
    expect(__test.pendingFeatureView('other'), 'pending для чужой фичи').toBeNull();
    expect(__test.pendingFeatureView('f1'), 'pending поставлен без consume своей фичи').toBeNull();
  });

  it('новый переход невалидирует незабранный pending', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 0 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    recordFeatureReturn('f1', { kind: 'chat', id: 'c2' }, 'Фича'); // новый переход
    expect(__test.pendingFeatureView('f1'), 'старый pending пережил новый переход').toBeNull();
  });

  it('переход без поставщика (recordBackNav) снимка не несёт', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1 }));
    recordBackNav('chat-a', { kind: 'feature', id: 'f1' });
    expect(getBackNav()?.view ?? null, 'chat-переход получил снимок').toBeNull();
  });
});

// GC-F11R2 (дефект 7d399549): канал подтверждения применения. Вкладка применяет
// снимок ПРИ ИНИЦИАЛИЗАЦИИ своего состояния (remount страницы 'loading'→'ok') и
// подтверждает применение post-mount; подтверждённый снимок переживает remount.
// GC-F11R3: подтверждение идемпотентно по seq; окно расходует стабильный кадр после
// применения (таймер CONSUME_MS без размонтирования вкладки), а не подтверждение.
describe('featureBackNav: подтверждение применения снимка (GC-F11R2)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); __test.reset(); });
  it('commit переносит pending в lastApplied: remount читает тот же снимок', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    const p = __test.pendingFeatureView('f1')!;
    __test.commitFeatureViewApplied('f1', p.seq);
    expect(__test.pendingFeatureView('f1'), 'pending не перенесён').toBeNull();
    const la = __test.lastAppliedFeatureView('f1');
    expect(la, 'подтверждённый снимок не переживает remount').not.toBeNull();
    expect(la!.seq, 'seq подтверждённого снимка').toBe(p.seq);
    expect(la!.view, 'содержимое подтверждённого снимка').toEqual({ stageKey: 'prod', expandedKey: 'ST-F9', scrollTop: 1234 });
  });

  it('чужой featureId/seq ничего не гасят (защита от чужого инстанса)', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    const p = __test.pendingFeatureView('f1')!;
    __test.commitFeatureViewApplied('other', p.seq);
    __test.commitFeatureViewApplied('f1', p.seq + 1);
    expect(__test.pendingFeatureView('f1'), 'чужой commit погасил pending').not.toBeNull();
    expect(__test.lastAppliedFeatureView('f1'), 'чужой commit поставил lastApplied').toBeNull();
  });

  it('повторное подтверждение того же seq идемпотентно: окно НЕ закрывается подтверждением (GC-F11R3)', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    const seq = __test.pendingFeatureView('f1')!.seq;
    __test.commitFeatureViewApplied('f1', seq); // первый вызов: pending → lastApplied
    expect(__test.lastAppliedFeatureView('f1'), 'первое подтверждение не поставило lastApplied').not.toBeNull();
    // Двойной эффект StrictMode / remount-инстанс: тот же seq — no-op. Прежнее «закрытие
    // окна повторным подтверждением» съедало окно до реального remount (мажор GC-R-P5).
    __test.commitFeatureViewApplied('f1', seq);
    expect(__test.lastAppliedFeatureView('f1'), 'повторное подтверждение с тем же seq закрыло окно').not.toBeNull();
    expect(__test.pendingFeatureView('f1'), 'повторное подтверждение тронуло pending').toBeNull();
  });

  it('окно расходует стабильный кадр после применения: после применения без remount канал пуст (GC-F11R3)', () => {
    const off = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    __test.commitFeatureViewApplied('f1', __test.pendingFeatureView('f1')!.seq);
    expect(__test.lastAppliedFeatureView('f1'), 'окно не поставлено применением').not.toBeNull();
    // Вкладка не размонтирована (off() не вызван): применение стабильно → окно расходует
    // свой отложенный кадр. Без расхода снимок «залипает» до следующего открытия (мажор 2).
    vi.advanceTimersByTime(__test.CONSUME_MS);
    expect(__test.lastAppliedFeatureView('f1'), 'окно залипло после стабильного применения').toBeNull();
    off();
  });

  it('размонтирование вкладки не отменяет расход: окно достаётся remount-инстансу и расходуется его стабильным кадром (GC-F11R4)', () => {
    const offPage = __test.registerFeaturePage('f1');
    const off = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    __test.commitFeatureViewApplied('f1', __test.pendingFeatureView('f1')!.seq);
    expect(__test.lastAppliedFeatureView('f1'), 'окно не поставлено применением').not.toBeNull();
    // Снятие регистрации = размонтирование вкладки ('loading'→'ok' remount, медленный
    // ответ): расход ОТКЛАДЫВАЕТСЯ, а не отменяется — окно живо, его читает следующий
    // инстанс (прежний механизм отменял расход безвозвратно: без remount окно жило до
    // нового перехода — мажор GC-R-P6).
    off();
    vi.advanceTimersByTime(__test.CONSUME_MS);
    expect(__test.lastAppliedFeatureView('f1'), 'размонтирование вкладки погасило окно').not.toBeNull();
    // Remount (без нового подтверждения): отложенный расход срабатывает на стабильном
    // кадре — окно закрыт. В прежнем механизме таймер здесь уже мёртв: залипание навсегда.
    const off2 = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    vi.advanceTimersByTime(__test.CONSUME_MS);
    expect(__test.lastAppliedFeatureView('f1'), 'отложенный расход не сработал после remount').toBeNull();
    off2();
    offPage();
  });

  it('у таймера расхода есть конец: страница жива, вкладка не смонтирована — через 10 с таймеров нет (И5)', () => {
    const offPage = __test.registerFeaturePage('f1');
    const off = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    __test.commitFeatureViewApplied('f1', __test.pendingFeatureView('f1')!.seq);
    off(); // вкладка со снимком не смонтирована
    vi.advanceTimersByTime(10 * __test.CONSUME_MS);
    expect(vi.getTimerCount(), 'таймер расхода перезапускается бесконечно').toBe(0);
    expect(__test.lastAppliedFeatureView('f1'), 'окно пережило конец таймера').toBeNull();
    offPage();
  });

  it('страница не зарегистрирована: расход не перезапускается, окно гаснет сразу', () => {
    const off = __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    __test.commitFeatureViewApplied('f1', __test.pendingFeatureView('f1')!.seq);
    off();
    vi.advanceTimersByTime(__test.CONSUME_MS);
    expect(vi.getTimerCount(), 'таймер жив без страницы').toBe(0);
  });

  it('новый переход гасит и подтверждённый снимок (old lastApplied не для новой страницы)', () => {
    __test.registerFeatureViewProvider('f1', () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 }));
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1')).toBe(true);
    __test.commitFeatureViewApplied('f1', __test.pendingFeatureView('f1')!.seq);
    expect(__test.lastAppliedFeatureView('f1')).not.toBeNull();
    recordFeatureReturn('f1', { kind: 'chat', id: 'c2' }, 'Фича'); // новый переход
    expect(__test.lastAppliedFeatureView('f1'), 'подтверждённый снимок пережил новый переход').toBeNull();
  });
});

// GC-F11R4 (мажор ревью GC-R-P6): окно возврата живёт только ради того открытия фичи,
// ради которого снято. Регистрация страницы (registerFeaturePage — зовёт FeaturePage):
// cleanup ставит ОТЛОЖЕННУЮ проверку (setTimeout(0)) — повторная регистрация с тем же
// featureId её отменяет (мнимый unmount→mount StrictMode, main.tsx:14), реальный уход
// гасит pending и lastApplied этой фичи и её таймер расхода. Мутации: (9) «страница не
// гасит окно при уходе» → первый тест краснеет; (10) «гасить окно сразу при cleanup
// страницы» → тест StrictMode краснеет; (11) «проверка гасит и чужой featureId» →
// последний тест краснеет.
describe('featureBackNav: окно возврата и страница (GC-F11R4)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); __test.reset(); });

  const provider = () => ({ stageKey: 'prod', expandedKey: null, scrollTop: 5 });
  // Живое окно: переход → забор чипом → подтверждение применением (последний шаг — опционален).
  function liveWindow(commit: boolean) {
    __test.registerFeatureViewProvider('f1', provider);
    recordFeatureReturn('f1', { kind: 'task', id: 't1' }, 'Фича');
    expect(__test.consumeFeatureViewReturn('f1'), 'снимка для забора нет').toBe(true);
    if (commit) __test.commitFeatureViewApplied('f1', __test.pendingFeatureView('f1')!.seq);
  }

  it('уход со страницы гасит подтверждённое окно: отложенная проверка после cleanup', () => {
    const offPage = __test.registerFeaturePage('f1');
    liveWindow(true);
    expect(__test.lastAppliedFeatureView('f1'), 'окно не поставлено применением').not.toBeNull();
    offPage(); // закрытие страницы (вкладка снята вместе с ней) — это уход, не remount
    vi.advanceTimersByTime(0); // отложенная проверка
    expect(__test.lastAppliedFeatureView('f1'), 'окно пережило уход со страницы').toBeNull();
  });

  it('уход со страницы до подтверждения гасит pending', () => {
    const offPage = __test.registerFeaturePage('f1');
    liveWindow(false); // чип забрал снимок, вкладка его ещё не применила
    offPage();
    vi.advanceTimersByTime(0);
    expect(__test.pendingFeatureView('f1'), 'pending пережил уход со страницы').toBeNull();
  });

  it('мнимый unmount→mount страницы (StrictMode) окно не гасит: повторная регистрация отменяет проверку', () => {
    const offPage = __test.registerFeaturePage('f1');
    liveWindow(true);
    offPage(); // мнимый unmount (cleanup StrictMode)
    const offPage2 = __test.registerFeaturePage('f1'); // мнимый mount — та же фича: проверка снята
    vi.advanceTimersByTime(0);
    expect(__test.lastAppliedFeatureView('f1'), 'мнимый unmount погасил окно').not.toBeNull();
    // Реальный уход после этого — гасит (иначе окно жило бы до нового перехода).
    offPage2();
    vi.advanceTimersByTime(0);
    expect(__test.lastAppliedFeatureView('f1'), 'реальный уход не погасил окно').toBeNull();
  });

  it('чужая страница ничего не гасит; закрытие своей страницы при открытой чужой — гасит', () => {
    const offPage = __test.registerFeaturePage('f1');
    liveWindow(true);
    const offOther = __test.registerFeaturePage('other'); // чужая фича: её проверка касается только 'other'
    offOther();
    vi.advanceTimersByTime(0);
    expect(__test.lastAppliedFeatureView('f1'), 'чужая страница погасила это окно').not.toBeNull();
    // Реальный уход из своей фичи (открыта чужая): проверка не находит страницу 'f1' → гасит.
    offPage();
    vi.advanceTimersByTime(0);
    expect(__test.lastAppliedFeatureView('f1'), 'уход при открытой чужой фиче не погасил окно').toBeNull();
  });
});

// FS-FBACK: вкладка возврата хранится ТОЛЬКО как FeatureMainTab («Ход · Материалы · Разбор»).
// Без явного аргумента — из мейн-стора страницы; старый FeaturePageTab аргумент переводится
// через toMainTab (вызывающие не меняются). Мутации (в отчёте): (12) брать fromTab из
// getFeaturePageTab() (старый стор) → «по умолчанию мейн-вкладка» краснеет; (13) хранить
// старый аргумент как есть → «перевод по таблице» краснеет; (14) последний запись не
// побеждает → «последний выигрывает» краснеет.
describe('featureBackNav: вкладка возврата — FeatureMainTab (FS-FBACK)', () => {
  beforeEach(() => { __test.reset(); pageStore.reset(); });

  it('по умолчанию вкладка берётся из мейн-стора, а не из старого', () => {
    setFeatureMainTab('review');
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    expect(getBackNav()?.fromTab, 'fromTab не мейн-вкладка').toBe('review');
    expect(featureBackNavFrom('c1')?.tab, 'tab в информации чипа').toBe('review');
  });

  it('старый аргумент FeaturePageTab переводится по таблице toMainTab', () => {
    for (const [oldTab, mainTab] of [
      ['timeline', 'progress'], ['tasks', 'progress'], ['plans', 'materials'],
      ['chats', 'review'], ['events', 'review'], ['stats', 'review'],
    ] as const) {
      __test.reset();
      recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', oldTab);
      expect(getBackNav()?.fromTab, `перевод '${oldTab}'`).toBe(mainTab);
      expect(featureBackNavFrom('c1')?.tab, `tab чипа для '${oldTab}'`).toBe(mainTab);
    }
  });

  it('два recordFeatureReturn подряд: выигрывает последний («Разбор» → «Ход»)', () => {
    setFeatureMainTab('review');
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    expect(getBackNav()?.fromTab, 'первая запись не сохранена').toBe('review');
    setFeatureMainTab('progress');
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича');
    expect(getBackNav()?.fromTab, 'последняя запись не победила').toBe('progress');
    expect(featureBackNavFrom('c1')?.tab, 'чип читает не последнюю вкладку').toBe('progress');
  });
});

// Дефект 762b7c03 (после C3d): имя вкладки берётся из того же словаря, что и страница
// (featureMainTabLabel), и канал возврата обязан называть её так же, как страница.
// Ш12: первая вкладка называется «Ход» всегда (и у фичи с маршрутом) — здесь это и
// проверяется: имя записи совпадает со словарём страницы при любом признаке маршрута.
// Отображаемое имя фиксируется при записи (recordFeatureReturn, страница открыта и run
// известен); читатель берёт его из информации; записи без поля (старый код) — фолбэк
// словаря. Мутации (в отчёте): после Ш12 имя первой вкладки не зависит от маршрута и
// совпадает со словарём — «не писать fromTabLabel» на первой вкладке больше не видно
// (проверка остаётся проверкой значения); (16) игнорировать fromTabLabel в
// featureBackNavFrom (всегда словарь) → «старая запись» (review → «Разбор») краснеет;
// (17) в featureHasRoute не проверять открытую страницу/данные (читать любой готовый run)
// → «чужая фича» и «без данных» краснеют; (18) в hasRouteOfRun (единый предикат,
// lib/featurePage) не проверять рёбра стадий → «по рёбрам стадий» краснеет.
describe('featureBackNav: имя вкладки — то же, что у страницы (дефект 762b7c03, Ш12)', () => {
  beforeEach(() => { __test.reset(); pageStore.reset(); });

  // Открытая страница 'f1' в сторе: признак маршрута (featureHasRoute) читает её run.
  const openPage = (fid: string, over: Record<string, unknown> = {}) => {
    pageStore.setFid(fid);
    pageStore.setState({
      status: 'ok',
      page: {
        run: {
          featureId: fid, state: 'in_progress', steps: [], reviews: [], qa: [], final: null, merge: null,
          verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
          progress: 0, ready: false, ...over,
        } as never,
        events: [], eventsTotal: 0,
      },
    });
  };
  const routed = { epic: { id: 'f1', title: 'Моя фича', workflow: { templateId: 't', scope: 'global', stages: [], skipped: [], confirmedVersion: 1 } } };

  // Ш12: при маршруте имя тоже «Ход» (одна точка правды имени — словарь страницы).
  it('фича с маршрутом (подтверждённый epic.workflow): запись и информация — «Ход» (Ш12)', () => {
    openPage('f1', routed);
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', 'timeline');
    expect(getBackNav()?.fromTabLabel, 'отображаемое имя не записано').toBe('Ход');
    expect(featureBackNavFrom('c1')?.tabLabel, 'информация читает словарь, а не запись').toBe('Ход');
  });

  it('маршрут по рёбрам стадий (без epic.workflow): тоже «Ход»', () => {
    openPage('f1', { stages: [{ key: 'prod', id: 'b', after: ['a'], state: 'active' }] });
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', 'timeline');
    expect(featureBackNavFrom('c1')?.tabLabel, 'рёбра стадий не признаны маршрутом').toBe('Ход');
  });

  it('легаси (открытая страница без маршрута): «Ход», как раньше', () => {
    openPage('f1');
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', 'timeline');
    expect(featureBackNavFrom('c1')?.tabLabel, 'имя легаси сдвинулось').toBe('Ход');
  });

  it('фича с маршрутом, прочие вкладки: имена словаря', () => {
    openPage('f1', routed);
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', 'plans');
    expect(featureBackNavFrom('c1')?.tabLabel, '«Материалы» переименованы').toBe('Материалы');
    __test.reset();
    recordFeatureReturn('f1', { kind: 'chat', id: 'c2' }, 'Моя фича', 'chats');
    expect(featureBackNavFrom('c2')?.tabLabel, '«Разбор» переименован').toBe('Разбор');
  });

  it('признак только открытой страницы: чужая фича или нет данных — «Ход»', () => {
    openPage('other', routed); // страница другой фичи: её run чужому переходу не имя
    recordFeatureReturn('f1', { kind: 'chat', id: 'c1' }, 'Моя фича', 'timeline');
    expect(featureBackNavFrom('c1')?.tabLabel, 'чужой run дал имя').toBe('Ход');
    // данных нет: страница открыта для 'f1', но run не готов — имя не берётся из run.
    // (Раньше здесь оставался открытый 'other', и проверка проходила на признаке чужой
    // фичи — ветка «данных нет» никогда не выполнялась.)
    openPage('f1', routed);
    pageStore.setState({ status: 'loading' });
    __test.reset();
    recordFeatureReturn('f1', { kind: 'chat', id: 'c2' }, 'Моя фича', 'timeline');
    expect(featureBackNavFrom('c2')?.tabLabel, 'имя без данных страницы').toBe('Ход');
  });

  it('старая запись без fromTabLabel: информация фолбэком словарь (c2)', () => {
    __test.setBack({ from: 'f1', fromKind: 'feature', to: { kind: 'chat', id: 'c1' }, fromTitle: 'Фича', fromTab: 'review', showTab: true, view: null });
    const info = featureBackNavFrom('c1');
    expect(info, 'нет информации').not.toBeNull();
    expect(info!.tab, 'значение вкладки').toBe('review');
    expect(info!.tabLabel, 'нет фолбэка на словарь').toBe('Разбор');
  });
});
