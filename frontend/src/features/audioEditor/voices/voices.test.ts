import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: { url: string; options?: RequestInit & { timeoutMs?: number } }[] = [];
vi.mock('aihome_shell/kit', () => ({
  request: vi.fn(async (url: string, options?: RequestInit) => { calls.push({ url, options }); return {}; }),
  readStoredToken: () => 'tok',
}));

const { voicesApi } = await import('./api');
const { __resetVoicesScope } = await import('../scope');
const {
  EMPTY_TITLE, isStale, newVoiceHint, newVoiceProblem, quotePrice, recreateAction,
  sampleRemoval, samplesProblem, voicesView, voiceSubtitle, whereWorks,
} = await import('./model');
type AudioVoice = import('./api').AudioVoice;

const NOW = new Date('2026-10-01T12:00:00Z');
// Все поставщики заведены: каталог сервера вернул каждого, все доступны
const cat = (...keys: string[]) =>
  new Map(keys.map(k => [k, { available: true, reason: null as string | null }]));
const ALL_KEYS = cat('local', 'fal', 'higgsfield', 'yandex');

function voice(over: Partial<AudioVoice> = {}): AudioVoice {
  return {
    slug: 'anya', name: 'Аня', kind: 'samples', path: 'voices/anya',
    samples: [{ file: 'sample-1.wav' }, { file: 'sample-2.wav' }], transcript: 'Привет',
    createdAt: '2026-09-20T00:00:00Z',
    providers: [
      { provider: 'higgsfield', state: 'none', createdAt: null, lastUsedAt: null },
      { provider: 'minimax', state: 'none', createdAt: null, lastUsedAt: null },
      { provider: 'falQwen', state: 'none', createdAt: null, lastUsedAt: null },
      { provider: 'rvc', state: 'none', createdAt: null, lastUsedAt: null },
    ],
    needsAttention: false,
    ...over,
  };
}

beforeEach(() => { calls.length = 0; __resetVoicesScope(); });

describe('список голосов', () => {
  it('проект: список по имени, тип и число образцов в подписи', () => {
    const view = voicesView({ available: true, voices: [voice({ slug: 'ya', name: 'Яна' }), voice()] }, null);
    expect(view.kind).toBe('list');
    expect(view.kind === 'list' && view.voices.map(v => v.name)).toEqual(['Аня', 'Яна']);
    expect(voiceSubtitle(voice())).toBe('По записям · 2 образца');
    expect(voiceSubtitle(voice({ kind: 'rvc', samples: [] }))).toBe('Модель RVC · voice.pth · voice.index');
  });

  it('пустой проект, загрузка и ошибка различаются', () => {
    expect(voicesView({ available: true, voices: [] }, null).kind).toBe('empty');
    expect(voicesView(null, null).kind).toBe('loading');
    expect(voicesView(null, 'сеть')).toEqual({ kind: 'error', message: 'сеть' });
    expect(EMPTY_TITLE).toBe('Голосов пока нет');
  });

  it('запрос списка идёт по ручке проекта', async () => {
    await voicesApi.list('p1', 's1');
    expect(calls[0].url).toBe('/projects/p1/audio-editor/voices');
  });

  it('«Где работает»: локальные — да, Яндекс — не умеет, клон до запуска — не создан', () => {
    const rows = whereWorks(voice(), ALL_KEYS, NOW);
    const by = Object.fromEntries(rows.map(r => [r.key, r.status]));
    expect(by).toEqual({ 'local-tts': 'ok', 'local-vc': 'ok', higgsfield: 'none', minimax: 'none', falQwen: 'none', yandex: 'no' });
    const rvc = whereWorks(voice({ kind: 'rvc', providers: [{ provider: 'rvc', state: 'ok', createdAt: '2026-09-30T00:00:00Z', lastUsedAt: null }] }), ALL_KEYS, NOW);
    expect(rvc.map(r => r.status)).toEqual(['ok', 'no']);
  });

  it('«Где работает»: строка только у поставщика из каталога — без ключа системы нет', () => {
    // Каталог не загружен — не обещаем ничего
    expect(whereWorks(voice(), null, NOW)).toEqual([]);
    // Пустой каталог (на площадке RR ключей нет) — таблица пуста
    expect(whereWorks(voice(), new Map(), NOW)).toEqual([]);
    // Только local: облачных строк нет, даже если клон у поставщика «не создан»
    const local = whereWorks(voice(), cat('local'), NOW).map(r => r.key);
    expect(local).toEqual(['local-tts', 'local-vc']);
    // Только fal: строки fal есть, higgsfield и Яндекса нет
    const fal = whereWorks(voice(), cat('fal'), NOW).map(r => r.key);
    expect(fal).toEqual(['minimax', 'falQwen']);
    // Яндекса в каталоге нет (ключ не задан) — строки «Яндекс» нет вовсе, не «серая с пометкой»
    expect(whereWorks(voice(), cat('local', 'fal'), NOW).map(r => r.key)).not.toContain('yandex');
    // RVC-голос без local в каталоге работать негде — таблица пуста
    const rvc = voice({ kind: 'rvc', providers: [{ provider: 'rvc', state: 'ok', createdAt: '2026-09-30T00:00:00Z', lastUsedAt: null }] });
    expect(whereWorks(rvc, cat('fal'), NOW)).toEqual([]);
    expect(whereWorks(rvc, cat('local'), NOW).map(r => r.key)).toEqual(['local-rvc', 'others']);
  });

  it('«Где работает»: настроен, но недоступен — строка есть с причиной, а не «работает»', () => {
    // Каталог: local настроен (тумблеры включены), но сервис не отвечает — available=false
    const down = new Map([['local', { available: false, reason: 'Поставщик сейчас недоступен' }]]);
    const rows = whereWorks(voice(), down, NOW);
    expect(rows.map(r => r.status)).toEqual(['unavailable', 'unavailable']);
    expect(rows[0].note).toBe('Поставщик сейчас недоступен');
    // Причина из каталога проходит в строку как есть
    const quota = new Map([['fal', { available: false, reason: 'Закончилась квота' }]]);
    const fal = whereWorks(voice(), quota, NOW);
    expect(fal.map(r => r.status)).toEqual(['unavailable', 'unavailable']);
    expect(fal.every(r => r.note === 'Закончилась квота')).toBe(true);
    // Доступный поставщик остаётся обычным: «работает»/«не создан»
    expect(whereWorks(voice(), cat('local'), NOW).map(r => r.status)).toEqual(['ok', 'ok']);
  });

  it('подсказка формы нового голоса упоминает только заведённых поставщиков', () => {
    expect(newVoiceHint(null)).toBeNull();
    expect(newVoiceHint(new Map())).toBeNull();
    expect(newVoiceHint(cat('local'))).toBe('Голос сразу работает у локальных моделей и Seed-VC.');
    expect(newVoiceHint(cat('fal')))
      .toBe('У fal клон создаётся при первом запуске — цену покажем заранее.');
    expect(newVoiceHint(cat('fal', 'higgsfield')))
      .toBe('У fal и Higgsfield клон создаётся при первом запуске — цену покажем заранее.');
    expect(newVoiceHint(ALL_KEYS))
      .toBe('Голос сразу работает у локальных моделей и Seed-VC. У fal и Higgsfield клон создаётся при первом запуске — цену покажем заранее.');
  });
});

describe('создание голоса', () => {
  it('нужны имя и 1–5 записей до 50 МБ', () => {
    const one = { files: [{ name: 'a.wav', size: 1000 }], projectFiles: [] };
    expect(newVoiceProblem('', one)).toBe('Укажите имя голоса');
    expect(newVoiceProblem('Аня', { files: [], projectFiles: [] })).toBe('Добавьте хотя бы одну запись');
    expect(newVoiceProblem('Аня', { files: [], projectFiles: ['1', '2', '3', '4', '5', '6'] })).toBe('Не больше 5 записей');
    expect(newVoiceProblem('Аня', { files: [{ name: 'big.wav', size: 51 * 1024 * 1024 }], projectFiles: [] })).toBe('big.wav больше 50 МБ');
    expect(newVoiceProblem('Аня', { files: [], projectFiles: ['audio/anya.wav'] })).toBeNull();
    expect(newVoiceProblem(' Аня ', one)).toBeNull();
  });

  it('добавить образец — с учётом уже имеющихся', () => {
    expect(samplesProblem({ files: [], projectFiles: ['a', 'b'] }, 4)).toBe('У голоса не больше 5 записей — можно добавить ещё 1');
    expect(samplesProblem({ files: [], projectFiles: ['a'] }, 4)).toBeNull();
  });

  it('форма уходит multipart: имя, расшифровка, загрузки и файлы проекта', async () => {
    const file = new File(['x'], 'a.wav', { type: 'audio/wav' });
    await voicesApi.create('p1', { name: ' Аня ', transcript: 'Привет', files: [file], projectFiles: ['audio/b.wav'] });
    const { url, options } = calls[0];
    expect(url).toBe('/projects/p1/audio-editor/voices');
    expect(options?.method).toBe('POST');
    const form = options?.body as FormData;
    expect(form.get('name')).toBe('Аня');
    expect(form.get('transcript')).toBe('Привет');
    expect((form.getAll('files')[0] as File).name).toBe('a.wav');
    expect(form.getAll('projectFiles')).toEqual(['audio/b.wav']);
  });
});

describe('образцы', () => {
  it('последний образец убрать нельзя', () => {
    expect(sampleRemoval(voice({ samples: [{ file: 'only.wav' }] })))
      .toEqual({ allowed: false, reason: 'Последнюю запись убрать нельзя — удалите голос целиком' });
    expect(sampleRemoval(voice()).allowed).toBe(true);
  });
});

describe('протухший клон MiniMax', () => {
  const stale = voice({
    needsAttention: true,
    providers: [{ provider: 'minimax', state: 'stale', createdAt: '2026-09-20T00:00:00Z', lastUsedAt: '2026-09-22T12:00:00Z' }],
  });

  it('строка «клон удалён» с давностью и значок на карточке', () => {
    const row = whereWorks(stale, ALL_KEYS, NOW).find(r => r.key === 'minimax');
    expect(row).toEqual({ key: 'minimax', label: 'fal · MiniMax клон', status: 'stale', note: 'MiniMax удалил клон: не использовался 9 дней' });
    expect(isStale(stale)).toBe(true);
    expect(isStale(voice())).toBe(false);
  });

  it('«Пересоздать» активна только с ценой; отказ котировки — подсказкой', () => {
    expect(recreateAction('$1.5')).toEqual({ label: 'Пересоздать · $1.5', disabled: false, hint: null });
    expect(recreateAction(null)).toEqual({ label: 'Пересоздать', disabled: true, hint: 'Считаем цену…' });
    expect(recreateAction(null, 'Голос не найден')).toEqual({ label: 'Пересоздать', disabled: true, hint: 'Голос не найден' });
    const q = (amount: number | null, approx = false) =>
      ({ price: { amount, unit: 'usd', approx, source: '', eta: null, queueLength: null } }) as import('../api').AudioQuote;
    expect(quotePrice(q(0.6))).toBe('$0.6');
    expect(quotePrice(q(0.6, true))).toBe('≈ $0.6');
    expect(quotePrice(q(null))).toBe('цена у поставщика');
    expect(quotePrice(null)).toBeNull();
  });

  it('пересоздание в две фазы: котировка без quoteId, задача — с ним', async () => {
    calls.length = 0;
    await voicesApi.recreateQuote('p1', 'anya');
    await voicesApi.recreate('p1', 'anya', 'q 1');
    expect(calls.map(c => [c.url, c.options?.method])).toEqual([
      ['/projects/p1/audio-editor/voices/anya/recreate?provider=minimax', 'POST'],
      ['/projects/p1/audio-editor/voices/anya/recreate?provider=minimax&quoteId=q+1', 'POST'],
    ]);
  });
});

describe('личный чат: «Личное» владельца (ADR-040 Ф2-5)', () => {
  it('нет «Личного» — пустой список без недоступности: пустой экран с кнопкой «Голос», а не заглушка', () => {
    expect(voicesView({ available: true, voices: [] }, null).kind).toBe('empty');
  });

  it('список и мутации ходят на личные ручки чата', async () => {
    await voicesApi.list('personal', 's 1');
    await voicesApi.create('personal', { name: 'Аня' });
    await voicesApi.update('personal', 'anya', { name: 'Яна' });
    await voicesApi.remove('personal', 'anya');
    await voicesApi.addSamples('personal', 'anya', { files: [] });
    await voicesApi.recreateQuote('personal', 'anya');
    expect(calls.map(c => [c.url, c.options?.method ?? 'GET'])).toEqual([
      ['/audio-editor/chats/s%201/voices', 'GET'],
      ['/audio-editor/chats/s%201/voices', 'POST'],
      ['/audio-editor/chats/s%201/voices/anya', 'PATCH'],
      ['/audio-editor/chats/s%201/voices/anya', 'DELETE'],
      ['/audio-editor/chats/s%201/voices/anya/samples', 'POST'],
      ['/audio-editor/chats/s%201/voices/anya/recreate?provider=minimax', 'POST'],
    ]);
    expect(voicesApi.fileUrl('personal', 'anya', 'a b.wav')).toBe('/api/audio-editor/chats/s%201/voices/anya/files/a%20b.wav?access_token=tok');
  });

  it('без чата в области мутация отказывает до запроса', () => {
    expect(() => voicesApi.create('personal', { name: 'Аня' })).toThrow('Личная область звука без чата');
    expect(calls).toHaveLength(0);
  });
});
