// Возврат ряда «Поговорить с…» в пустом чате (задача 408a614a, согласовано Софьей):
// при уже назначенной дефолтной персоне ряд остаётся, а активная пилюля отмечена тем же
// selectedPersonaId, что несёт селектор композера: оба читают одно состояние
// session.personaId (ChatPanel). Здесь — отметка выбранной пилюли и связь ряда с
// селектором; видимость ряда при 0/1/2+ персонах и .md-агенте — в NewChatSetup.test.tsx,
// матрица companionLocked — в ChatPanel.companionGate.test.ts.
//
// Окружение node (без jsdom), SSR renderToStaticMarkup — образец ChatPanel.companionGate.test.ts.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ChatEmptyState } from '../EmptyState';
import { C } from '../../../lib/design';
import type { Persona, Project, Session } from '../../../types';

const PROJECT = { id: 'proj1', name: 'Росмарафон', rootPath: '/p', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as Project;

// Две проектные персоны (scope project — видны в ряду без раскрывашки)
const PERSONA1 = {
  id: 'per-1', ownerId: 'u-owner', name: 'Светлана', role: 'Дизайнер', handle: 'designer',
  scope: 'project', projectId: 'proj1',
} as Persona;
const PERSONA2 = {
  id: 'per-2', ownerId: 'u-owner', name: 'Кира', role: 'Фронтенд', handle: 'kira',
  scope: 'project', projectId: 'proj1',
} as Persona;

function renderEmptyState(opts: { personas?: Persona[]; selectedPersonaId?: string; agentName?: string }): string {
  const session = { id: 's1', createdByUserId: 'u-me', agentName: opts.agentName } as Session;
  return renderToStaticMarkup(createElement(ChatEmptyState, {
    hasProject: true, hasCLAUDEmd: true, onHint: () => {},
    session, project: PROJECT, compact: true,
    personas: opts.personas, selectedPersonaId: opts.selectedPersonaId, onPickPersona: () => {},
  }));
}

// Разметка пилюли персоны: <button …>…</button>, несущий её имя (второй строкой подписи).
// Состояние отметки читается по border оборачивающего аватар span'а: активная — accent,
// обычная — transparent (EmptyState.tsx, PersonaPill)
function pillMarkup(html: string, name: string): string | null {
  const at = html.indexOf(`>${name}<`);
  if (at < 0) return null;
  const start = html.lastIndexOf('<button', at);
  if (start < 0) return null;
  const end = html.indexOf('</button>', at);
  return end < 0 ? null : html.slice(start, end);
}

describe('ChatEmptyState: ряд «С кем поговорим?» при назначенной персоне (408a614a, В5)', () => {
  it('2+ персоны и выбранная дефолтная: ряд виден, выбранное лицо отмечено', () => {
    const html = renderEmptyState({ personas: [PERSONA1, PERSONA2], selectedPersonaId: PERSONA1.id });
    expect(html, 'ряда «С кем поговорим?» при выбранной персоне не видно').toContain('С кем поговорим?');
    const p1 = pillMarkup(html, 'Светлана');
    const p2 = pillMarkup(html, 'Кира');
    expect(p1, 'пилюли выбранной персоны в разметке нет').not.toBeNull();
    expect(p2, 'пилюли второй персоны в разметке нет').not.toBeNull();
    expect(p1!, 'выбранная пилюля не отмечена accent').toContain(`border:2px solid ${C.accent}`);
    expect(p2!, 'невыбранная пилюля отмечена accent').not.toContain(`border:2px solid ${C.accent}`);
  });

});

describe('ряд и селектор — одно состояние session.personaId (guard по исходнику)', () => {
  const CHAT_PANEL_SRC = readFileSync(fileURLToPath(new URL('../../ChatPanel.tsx', import.meta.url)), 'utf8');

  it('ChatEmptyState получает selectedPersonaId из session.personaId', () => {
    const at = CHAT_PANEL_SRC.indexOf('<ChatEmptyState');
    expect(at, 'вызов <ChatEmptyState не найден').toBeGreaterThanOrEqual(0);
    expect(
      CHAT_PANEL_SRC.slice(at, at + 800),
      'в вызове <ChatEmptyState нет строки «selectedPersonaId={session.personaId}»',
    ).toContain('selectedPersonaId={session.personaId}');
  });

  it('селектор композера читает того же persona по session.personaId', () => {
    expect(
      CHAT_PANEL_SRC,
      'persona для селектора больше не берётся из session.personaId',
    ).toContain('session.personaId ? getPersonaById(session.personaId)');
    const at = CHAT_PANEL_SRC.indexOf('selectedPersona={persona}');
    expect(at, 'селектору не передаётся selectedPersona={persona}').toBeGreaterThanOrEqual(0);
  });
});
