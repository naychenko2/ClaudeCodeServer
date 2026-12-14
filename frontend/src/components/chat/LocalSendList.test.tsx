// Слой «Отправляется…» (LS-1): форму записи «sending» проверяем здесь — текст реплики,
// вложение и строка «Отправляется…» в разметке, и ни одной кнопки: реплика ещё не
// отправлена, копировать и ветвиться не от чего (UserMessageBubble actions=false).
// SSR-паттерн, как NewChatSetup.test.tsx: LocalSendList чистый — контексты со значением
// по умолчанию (проект/дерево null — вложение показывает имя файла), сторовых хуков нет.

import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LocalSend } from '../../lib/chatReducer';
import { LocalSendList } from './LocalSendList';

const sending = (over: Partial<LocalSend> = {}): LocalSend => ({
  localId: 'ls-1', text: 'посмотри на отчёт', attachedPaths: [], mode: null, state: 'sending',
  ...over,
});

// Текст всей отрендеренной разметки (SSR-строка без тегов) — проверки подписей
const textOf = (html: string): string => html.replace(/<[^>]*>/g, ' ');

describe('LocalSendList: слой «Отправляется…»', () => {
  it('запись sending: текст реплики, вложение и «Отправляется…» — без кнопок и ветвления', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, {
      outbox: [sending({ attachedPaths: ['notes.md'] })],
      sessionId: 's1',
    }));
    const text = textOf(html);
    expect(text).toContain('посмотри на отчёт');
    // Вложение: без проекта подпись — имя файла (то же правило, что у пузыря ленты)
    expect(text).toContain('notes.md');
    expect(text).toContain('Отправляется…');
    // Ни кнопок, ни ветвления: реплика ещё не отправлена
    expect(html, 'в слое «Отправляется…» появилась кнопка').not.toContain('<button');
    expect(text, 'в слое «Отправляется…» есть ветвление').not.toContain('Ветвление от этого сообщения');
    expect(text, 'в слое «Отправляется…» есть копирование').not.toContain('Скопировать сообщение');
  });

  it('пустой слой не занимает места — в ленте не появляется вовсе', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, { outbox: [], sessionId: 's1' }));
    expect(html).toBe('');
  });

  it('две записи в полёте — два независимых баллона со своей строкой состояния', () => {
    const html = renderToStaticMarkup(createElement(LocalSendList, {
      outbox: [sending({ localId: 'ls-1', text: 'первая' }), sending({ localId: 'ls-2', text: 'вторая' })],
      sessionId: 's1',
    }));
    const text = textOf(html);
    expect(text).toContain('первая');
    expect(text).toContain('вторая');
    expect((html.match(/Отправляется…/g) ?? []).length).toBe(2);
    expect((html.match(/data-local-id="ls-1"/g) ?? []).length).toBe(1);
    expect((html.match(/data-local-id="ls-2"/g) ?? []).length).toBe(1);
  });
});