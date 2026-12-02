// Markdown → span'ы ленты JSVision (CLI-W2-1): marked служит только токенизатором,
// HTML-рендера нет — html-токены выходят как plain text (теги видимы, не исполняются),
// ссылки как «текст <URL>» без OSC8. Вывод — плоский список span'ов (текст + attrs):
// ленту lays out и красит feed-view, здесь только смысл разметки.
//
// Состояния нет: разбор — чистая функция накопленного текста блока. Открытый поток
// пересобирается целиком на каждый кадр (feed-view склеивает дельты до вызова здесь),
// поэтому состояние одной сессии не пересекает внешнее событие, смену чата и другой
// быстрый чат: второй вызов не видит ничего от первого.

import { Marked, type Token, type Tokens } from 'marked';
import { Attr, type AttrMask } from '@jsvision/core';

/** Фрагмент строки ленты с атрибутом вывода; attrs — bitmask Attr из буфера @jsvision. */
export type MarkdownSpan = { text: string; attrs: AttrMask };

// Экземпляр изолирован от глобального marked.defaults: чужая правка глобального конфига
// не должна менять рендер ленты. lexer() синхронный и не держит состояния между вызовами.
const parser = new Marked({ gfm: true, breaks: false });

/**
 * Markdown-текст одного блока → span'ы. Ошибка разбора — не исключение наружу: тот же
 * текст одним plain-span'ом. Пустой вход — пустой список (лента сама решает, что рисовать).
 */
export function markdownSpans(text: string): MarkdownSpan[] {
  if (text.length === 0) return [];
  try {
    const out: MarkdownSpan[] = [];
    const tokens = parser.lexer(text);
    for (let i = 0; i < tokens.length; i += 1) {
      renderBlock(tokens[i]!, out);
      // Разделитель блоков: raw-текст токенов непрерывен, но рендер опускает синтаксис —
      // без переноса соседние блоки (list→paragraph) слились бы в одну строку.
      // Пробельные промежутки приходят своим space-токеном и печатаются как есть.
      const last = out[out.length - 1];
      if (i < tokens.length - 1 && last !== undefined && !last.text.endsWith('\n')) {
        out.push({ text: '\n', attrs: Attr.none });
      }
    }
    return mergeSpans(out);
  } catch {
    return [{ text, attrs: Attr.none }];
  }
}

function renderBlock(token: Token, out: MarkdownSpan[]): void {
  switch (token.type) {
    case 'space':
      // Пустые строки между блоками — часть разметки ленты, сохраняются как есть.
      out.push({ text: token.raw, attrs: Attr.none });
      return;
    case 'paragraph':
      renderInline(token.tokens ?? [{ type: 'text', raw: token.text, text: token.text }], Attr.none, out);
      return;
    case 'heading':
      // Заголовок — жирным; синтаксис '#' опускается (в ленте он не нужен).
      renderInline(token.tokens ?? [{ type: 'text', raw: token.text, text: token.text }], Attr.bold, out);
      return;
    case 'code':
      // Fenced code: без рамок ``` и без attrs — содержимое как plain text (идентификация
      // fenced сохраняется: синтаксис рамок опущен, текст целой строкой).
      out.push({ text: token.text, attrs: Attr.none });
      return;
    case 'list':
      // Generic в union'е не сужается по type — приведание к форме list безопасно:
      // токен с type='list' пришёл из list-грамматики lexer.
      renderList(token as Tokens.List, 0, out);
      return;
    default:
      // blockquote/table/html-блок и неизвестное: raw как есть, без потерь.
      out.push({ text: token.raw, attrs: Attr.none });
    }
}

function renderList(list: Tokens.List, depth: number, out: MarkdownSpan[]): void {
  const start = typeof list.start === 'number' && Number.isFinite(list.start) ? list.start : 1;
  list.items.forEach((item, index) => {
    const marker = list.ordered ? `${start + index}.` : '-';
    let prefix = `${'  '.repeat(depth)}${marker} `;
    if (item.task) prefix += item.checked === true ? '[x] ' : '[ ] ';
    out.push({ text: prefix, attrs: Attr.none });
    for (const inner of item.tokens ?? [{ type: 'text', raw: item.text, text: item.text }]) {
      if (inner.type === 'list') {
        renderList(inner as Tokens.List, depth + 1, out);
      } else if (inner.type === 'paragraph') {
        renderInline(inner.tokens ?? [{ type: 'text', raw: inner.text, text: inner.text }], Attr.none, out);
      } else {
        renderInline([inner], Attr.none, out);
      }
    }
    out.push({ text: '\n', attrs: Attr.none });
  });
}

function renderInline(tokens: Token[], attrs: AttrMask, out: MarkdownSpan[]): void {
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
        renderInline(token.tokens ?? [], attrs | Attr.bold, out);
        continue;
      case 'em':
        renderInline(token.tokens ?? [], attrs | Attr.italic, out);
        continue;
      case 'del':
        renderInline(token.tokens ?? [], attrs | Attr.strike, out);
        continue;
      case 'codespan':
        // Inline code — reverse (подсветка без нового цвета: literal-цветов в ленте нет).
        out.push({ text: token.text, attrs: attrs | Attr.reverse });
        continue;
      case 'br':
        out.push({ text: '\n', attrs });
        continue;
      case 'escape':
        out.push({ text: token.text, attrs });
        continue;
      case 'html':
        // HTML не исполняется: тег остаётся видимым текстом.
        out.push({ text: token.text, attrs });
        continue;
      case 'link':
        renderInline(token.tokens ?? [{ type: 'text', raw: token.text, text: token.text }], attrs, out);
        if (token.href.length > 0) out.push({ text: ` <${token.href}>`, attrs });
        continue;
      case 'image':
        out.push({ text: token.text, attrs });
        if (token.href.length > 0) out.push({ text: ` <${token.href}>`, attrs });
        continue;
      case 'text':
        if (token.tokens) renderInline(token.tokens, attrs, out);
        else out.push({ text: token.text, attrs });
        continue;
      default:
        // Неизвестный inline-токен (softbreak и т. п.): raw как есть.
        out.push({ text: token.raw, attrs });
    }
  }
}

/** Склейка соседних span'ов с одинаковым attrs: рендер и замера меньше, вывод тот же. */
function mergeSpans(spans: MarkdownSpan[]): MarkdownSpan[] {
  const merged: MarkdownSpan[] = [];
  for (const span of spans) {
    if (span.text.length === 0) continue;
    const last = merged[merged.length - 1];
    if (last !== undefined && last.attrs === span.attrs) last.text += span.text;
    else merged.push({ ...span });
  }
  return merged;
}
