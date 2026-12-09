// Ш8 (находки 1.1 п.1/п.2 аудита): настройка будущего чата в пустом состоянии — одна
// строка-ссылка «Время жизни: … · История решений: … · Теги: …» с раскрытием по клику
// (ряд карточек конкурировал с композером); ряд «Поговорить с…» — когда выбор настоящий
// (больше одной персоны), в том числе при уже назначенной дефолтной персоне (возврат ряда,
// задача 408a614a): ряд и селектор композера — два вида одного состояния session.personaId.
//
// Смысл самой настройки (что уходит на PUT, что отвечает бэк, что закрыто по роли) здесь не
// проверяется — он под тем же тестом __tests__/NewChatSetup.test.ts; в этом файле —
// только форма шага: свёрнутая строка, aria-expanded, содержимое панели и отсутствие
// второго селектора собеседника.
//
// Ряд «Поговорить с…» живёт в EmptyState — поэтому он здесь же: настройка — прямым рендером
// NewChatSetup, ряд — рендером ChatEmptyState (тот же SSR-паттерн, что в
// ChatPanel.companionGate.test.ts: стор-хуки с getServerSnapshot, effects не идут).
// Клик по строке — fakeDom mount (паттерн ChatItemView.test.ts).

import { afterEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Persona, Project, Session } from '../../types';
import { GROUP_COLORS } from '../../lib/design';
import { NewChatSetup } from './NewChatSetup';
import { ChatEmptyState } from './EmptyState';
import { findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom } from './__tests__/fakeDom';

const PROJECT = {
  id: 'proj1', name: 'Росмарафон', rootPath: '/p',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  myRole: 'owner',
  // цвет тега — из общего списка (свой цвет в тесте был бы вторым источником палитры)
  tagRegistry: [{ name: 'важно', order: 0, color: GROUP_COLORS[0] }],
} as Project;

const SESSION = { id: 's1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as Session;

// Глобальные персоны: ряд показывает их сразу вне проекта с командой (EmptyState.tsx),
// для фикстур важны только id и scope
const PERSONA1 = { id: 'per-1', ownerId: 'u-1', name: 'Светлана', role: 'Дизайнер', handle: 'designer', scope: 'global' } as Persona;
const PERSONA2 = { id: 'per-2', ownerId: 'u-1', name: 'Кира', role: 'Фронтенд', handle: 'kira', scope: 'global' } as Persona;

const countTestid = (html: string, value: string): number =>
  (html.match(new RegExp(`data-testid="${value}"`, 'g')) ?? []).length;

// Текст всей отрендеренной поддерева (SSR-разметка без тегов) — проверки подписей
const textOf = (html: string): string => html.replace(/<[^>]*>/g, ' ');

// ——— Свёрнутая строка настройки (п.1) ———

describe('NewChatSetup: свёрнутая строка-ссылка', () => {
  it('проектный чат: строка одна, aria-expanded=false, значения видны, карточек настройки нет', () => {
    const html = renderToStaticMarkup(createElement(NewChatSetup, { session: SESSION, project: PROJECT }));
    expect(countTestid(html, 'chat-settings-toggle'), 'строки настройки нет или их больше одной').toBe(1);
    expect(html, 'у строки нет aria-expanded=false').toContain('aria-expanded="false"');
    const text = textOf(html);
    expect(text).toContain('Время жизни:');
    expect(text).toContain('Бессрочно');
    expect(text).toContain('История решений:');
    expect(text).toContain('Сохраняются');
    expect(text).toContain('Теги:');
    expect(text).toContain('Без тегов');
    // До клика контролов настройки в DOM нет: ни выбора срока, ни тумблера opt-out,
    // ни тела тегов, ни строки о закреплении модели
    expect(text, 'до клика открыт выбор срока жизни').not.toContain('Временный чат удалится');
    expect(text, 'до клика открыт тумблер истории решений').not.toContain('Не сохранять решения из этого чата');
    expect(text, 'до клика открыт реестр тегов').not.toContain('важно');
    expect(text, 'до клика видна строка о закреплении модели').not.toContain('Модель закрепится');
  });

  it('в свёрнутой строке настройки второго селектора собеседника нет', () => {
    const html = renderToStaticMarkup(createElement(NewChatSetup, { session: SESSION, project: PROJECT }));
    expect(countTestid(html, 'companion-selector'), 'в настройке появился второй селектор собеседника').toBe(0);
  });

});

describe('NewChatSetup: клик по строке — панель, повторный клик — закрытие', () => {
  afterEach(() => { uninstallFakeDom(); });

  it('раскрытие: aria-expanded=true, все три настройки и строка о модели в DOM', () => {
    installFakeDom();
    const { container } = mount(createElement(NewChatSetup, { session: SESSION, project: PROJECT }));
    const btn = findNodeByAttr(container, 'data-testid', 'chat-settings-toggle');
    expect(btn, 'строки настройки нет').not.toBeNull();
    expect(btn!.getAttribute('aria-expanded'), 'строка не свёрнута').toBe('false');
    act(() => { (reactProps(btn!)!.onClick as (e: unknown) => void)({}); });
    expect(btn!.getAttribute('aria-expanded'), 'после клика не раскрыта').toBe('true');
    const text = textNodes(container).join(' ');
    expect(text, 'в панели нет выбора срока').toContain('Временный чат удалится');
    expect(text, 'в панели нет тумблера истории решений').toContain('Не сохранять решения из этого чата');
    expect(text, 'в панели нет реестра тегов').toContain('важно');
    expect(text, 'в панели нет строки о закреплении модели').toContain('Модель закрепится за чатом');
    // Единственный селектор собеседника остаётся в композере: ни в свёрнутой строке, ни в
    // раскрытой панели его нет (CompanionSelector.test.tsx: в композере ровно один)
    expect(findNodeByAttr(container, 'data-testid', 'companion-selector'), 'в панели настройки появился второй селектор').toBeNull();
    // Мутация «всегда раскрыта» краснит этот кейс: до клика aria-expanded обязан быть false
    act(() => { (reactProps(btn!)!.onClick as (e: unknown) => void)({}); });
    expect(btn!.getAttribute('aria-expanded'), 'повторный клик не свернул').toBe('false');
    expect(textNodes(container).join(' '), 'после закрытия панель осталась в DOM').not.toContain('Временный чат удалится');
  });
});

// ——— Ряд «Поговорить с…» (п.2, возврат 408a614a): при >1 персоне — виден и при выбранной
// дефолтной; при 0/1 — нет; при выбранном .md-агенте — нет (отметка выбранной пилюли и
// связь с селектором — в __tests__/EmptyState.personaPills.test.ts) ———

function renderEmptyState(personas: Persona[], opts?: { selectedPersonaId?: string; agentName?: string }): string {
  return renderToStaticMarkup(createElement(ChatEmptyState, {
    hasProject: false, hasCLAUDEmd: null, onHint: () => {},
    session: { id: 's1', agentName: opts?.agentName } as Session,
    personas, selectedPersonaId: opts?.selectedPersonaId, onPickPersona: () => {},
  }));
}

describe('EmptyState: ряд «С кем поговорим?» при настоящем выборе (возврат 408a614a, В5)', () => {
  const headerCount = (html: string): number => (html.match(/>С кем поговорим\?</g) ?? []).length;

  it('0 персон: ряда нет', () => {
    expect(headerCount(renderEmptyState([])), 'ряд без персон').toBe(0);
  });

  it('1 персона: ряда нет — выбирать не из чего (и при выбранной тоже)', () => {
    for (const selected of [undefined, 'per-1']) {
      const html = renderEmptyState([PERSONA1], { selectedPersonaId: selected });
      expect(headerCount(html), `ряд при одной персоне (selected=${selected})`).toBe(0);
      expect(textOf(html), 'при одной персоне показан ряд').not.toContain('С кем поговорим?');
    }
  });

  it('2 персоны, собеседник не выбран: ряд ровно один', () => {
    const html = renderEmptyState([PERSONA1, PERSONA2]);
    expect(headerCount(html), 'ряда при двух невыбранных персонах нет').toBe(1);
  });

  it('2 персоны и выбранная дефолтная: ряд ровно один (ряд — вид того же состояния, что селектор)', () => {
    expect(headerCount(renderEmptyState([PERSONA1, PERSONA2], { selectedPersonaId: 'per-1' })),
      'ряда при выбранной персоне нет').toBe(1);
  });

  it('выбран .md-агент: ряда нет (собеседник уже выбран)', () => {
    expect(headerCount(renderEmptyState([PERSONA1, PERSONA2], { agentName: 'scout' })),
      'ряд при выбранном агенте').toBe(0);
  });
});
