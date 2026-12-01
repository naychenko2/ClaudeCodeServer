// Минимальная обёртка над IndexedDB для офлайн-кэша.
// Сторы:
//   "meta"        — пассивный GET-кэш и служебные ключи; ключ out-of-line (URL / фикс. строка).
//   "outbox"      — очередь офлайн-мутаций задач; in-line key 'taskId' (одна запись на задачу).
//   "noteContent" — редактируемый слой контента заметок; in-line key 'localKey'.
//   "notesOutbox" — очередь офлайн-мутаций заметок; in-line key 'opId' (FIFO).
// При недоступности IndexedDB (приватный режим и т.п.) операции мягко отклоняются —
// вызывающий код оборачивает их в .catch и продолжает работать без кэша.

const DB_NAME = 'ccs-offline';
const DB_VERSION = 2;

// Описание сторов: имя → keyPath (null = out-of-line, ключ передаётся отдельным аргументом).
const STORE_DEFS: Record<string, string | null> = {
  meta: null,
  outbox: 'taskId',
  noteContent: 'localKey',
  notesOutbox: 'opId',
};
type StoreName = keyof typeof STORE_DEFS;

let _dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB недоступен'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, keyPath] of Object.entries(STORE_DEFS)) {
        if (db.objectStoreNames.contains(name)) continue;
        db.createObjectStore(name, keyPath ? { keyPath } : undefined);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Смена версии из другой вкладки: закрываем своё соединение, чтобы
      // upgrade-транзакция той вкладки смогла пройти (иначе она висит onblocked).
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    // onblocked: другая вкладка держит БД и ждёт смену версии — открытие зависнет
    // вечно. Реджектим с причиной и сбрасываем промис, чтобы следующий вызов
    // попробовал открыть заново, а не копил вызовы на этом вечно ждущем открытии.
    req.onblocked = () => {
      _dbPromise = null;
      reject(new Error('IDB: открытие заблокировано (onblocked)'));
    };
  });
  // Если открытие упало — сбрасываем промис, чтобы следующая попытка могла повториться
  _dbPromise.catch(() => { _dbPromise = null; });
  return _dbPromise;
}

// Итог транзакции, а не запроса. Успех запроса (req.onsuccess) НЕ означает, что
// запись состоялась: commit случается позже, и на большом значении он может упасть
// — квота IndexedDB при переполнении, прерывание при смене версии БД, onblocked
// при чужой вкладке. Прежде резолв шёл по req.onsuccess, и такой сбой коммита
// давал ЛОЖНЫЙ УСПЕХ: промис уже резолвился, а запись откатилась. Сам обрыв промис
// НЕ оставлял висеть — по спеке IDB §5.5 запрос на прерванной транзакции получает
// error, и старый req.onerror реджектил.
function tx<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(db => new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    let result: T;
    t.oncomplete = () => resolve(result);
    // Прерывание и ошибка транзакции реджектят промис: иначе он остался бы
    // нерешённым навсегда. Оба события по спеке означают откат, так что результат
    // и не может оказаться применённым — реджект тут единственно честный исход.
    t.onabort = () => reject(t.error ?? new DOMException('IDB: транзакция прервана', 'AbortError'));
    t.onerror = () => reject(t.error ?? new Error('IDB: ошибка транзакции'));
    const req = fn(t.objectStore(store));
    req.onsuccess = () => { result = req.result; };
    req.onerror = () => reject(req.error);
  }));
}

export interface CacheEntry<T = unknown> {
  data: T;
  // «Данные по состоянию на»: при чтении не меняется никогда
  savedAt: number;
  // Последний доступ — по нему вытесняется пассивный кэш (у старых записей поля нет — берётся savedAt)
  usedAt?: number;
  // Оценка веса записи (символов текста ответа). Нужна по-чатовому классу, где потолок
  // по числу записей не ограничивает тяжёлые истории чата (до 2,5 МБ на чат).
  // У старых записей поля нет — считаем нулём.
  bytes?: number;
  // ETag условного GET (L2) ответа — рядом с телом. Кладёт request() при 200 с тегом;
  // читает etagFor() при первом GET вкладки, чтобы повторный GET шёл с If-None-Match.
  // У записей до появления слоя условного GET поля нет — запрос пойдёт полным 200.
  etag?: string;
}

export function idbGet<T = unknown>(key: string): Promise<CacheEntry<T> | undefined> {
  return tx('meta', 'readonly', s => s.get(key) as IDBRequest<CacheEntry<T> | undefined>);
}

export function idbSet<T = unknown>(key: string, entry: CacheEntry<T>): Promise<IDBValidKey> {
  return tx('meta', 'readwrite', s => s.put(entry, key));
}

export function idbDelete(key: string): Promise<undefined> {
  return tx('meta', 'readwrite', s => s.delete(key) as IDBRequest<undefined>);
}

// Диапазон ключей [lower, upper] включительно; upper обычно prefix + '\uffff'.
export function idbCountRange(lower: string, upper: string): Promise<number> {
  return tx('meta', 'readonly', s => s.count(IDBKeyRange.bound(lower, upper)));
}

// Метки времени записей диапазона (курсором, без выгрузки значений наружу).
export function idbRangeStamps(lower: string, upper: string): Promise<{ key: string; savedAt: number; usedAt?: number; bytes?: number }[]> {
  return openDb().then(db => new Promise<{ key: string; savedAt: number; usedAt?: number; bytes?: number }[]>((resolve, reject) => {
    const t = db.transaction('meta', 'readonly');
    const out: { key: string; savedAt: number; usedAt?: number; bytes?: number }[] = [];
    t.oncomplete = () => resolve(out);
    t.onabort = () => reject(t.error ?? new DOMException('IDB: транзакция прервана', 'AbortError'));
    t.onerror = () => reject(t.error ?? new Error('IDB: ошибка транзакции'));
    const req = t.objectStore('meta').openCursor(IDBKeyRange.bound(lower, upper));
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return;
      const v = c.value as Partial<CacheEntry> | undefined;
      out.push({ key: String(c.key), savedAt: v?.savedAt ?? 0, usedAt: v?.usedAt, bytes: v?.bytes });
      c.continue();
    };
    req.onerror = () => reject(req.error);
  }));
}

export function idbKeys(): Promise<string[]> {
  return tx('meta', 'readonly', s => s.getAllKeys() as IDBRequest<IDBValidKey[]>)
    .then(keys => keys.map(String));
}

// === Типизированные сторы с in-line ключом (outbox / noteContent / notesOutbox) ===
// Значения содержат ключ внутри себя (keyPath), поэтому put без отдельного аргумента-ключа.

// Задачи-outbox: одна запись на задачу (keyPath 'taskId') — естественный коалесинг.
export function outboxPut<T extends { taskId: string }>(op: T): Promise<IDBValidKey> {
  return tx('outbox', 'readwrite', s => s.put(op));
}
export function outboxGet<T = unknown>(taskId: string): Promise<T | undefined> {
  return tx('outbox', 'readonly', s => s.get(taskId) as IDBRequest<T | undefined>);
}
export function outboxDelete(taskId: string): Promise<undefined> {
  return tx('outbox', 'readwrite', s => s.delete(taskId) as IDBRequest<undefined>);
}
export function outboxAll<T = unknown>(): Promise<T[]> {
  return tx('outbox', 'readonly', s => s.getAll() as IDBRequest<T[]>);
}

// Контент заметок (keyPath 'localKey').
export function noteContentPut<T extends { localKey: string }>(rec: T): Promise<IDBValidKey> {
  return tx('noteContent', 'readwrite', s => s.put(rec));
}
export function noteContentGet<T = unknown>(localKey: string): Promise<T | undefined> {
  return tx('noteContent', 'readonly', s => s.get(localKey) as IDBRequest<T | undefined>);
}
export function noteContentDelete(localKey: string): Promise<undefined> {
  return tx('noteContent', 'readwrite', s => s.delete(localKey) as IDBRequest<undefined>);
}
export function noteContentAll<T = unknown>(): Promise<T[]> {
  return tx('noteContent', 'readonly', s => s.getAll() as IDBRequest<T[]>);
}

// Очередь мутаций заметок (keyPath 'opId', монотонный — FIFO по возрастанию).
export function notesOutboxPut<T extends { opId: number }>(op: T): Promise<IDBValidKey> {
  return tx('notesOutbox', 'readwrite', s => s.put(op));
}
export function notesOutboxDelete(opId: number): Promise<undefined> {
  return tx('notesOutbox', 'readwrite', s => s.delete(opId) as IDBRequest<undefined>);
}
export function notesOutboxAll<T = unknown>(): Promise<T[]> {
  return tx('notesOutbox', 'readonly', s => s.getAll() as IDBRequest<T[]>);
}

// Полная очистка кэша (при logout/смене сервера).
// Закрывает и удаляет саму БД — следующее обращение пересоздаст её чистой.
export function idbClear(): Promise<void> {
  return openDb().then(db => {
    db.close();
    _dbPromise = null;
    return new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => resolve(); // другая вкладка держит БД — пусть GC уберёт позже
    });
  }).catch(() => { /* IndexedDB недоступна — не критично */ });
}
