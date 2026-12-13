// Маркер собственного обхода истории (lib/selfNav.ts): привязка к адресу,
// свёртка осиротевшего маркера и сброс — M2-E2д-5, проверка 3c687256 (канд. 7/8/11).
//
// Инвариант, который прихватён здесь: перед каждым beginSelfNav(leaveHash) — свой
// push записи, поэтому собственный обход hash-экрана ВСЕГДА меняет адрес.
// Popstate, пришедший на том же адресе, своим обходом быть не может: маркер
// осиротел (back() оказался no-op — записи ниже нет), сворачивается, и popstate
// остаётся пользователю (отмена входа в окне полёта срабатывает, клик не
// проглатывается — контракт lib/openChat.ts).
//
// Мутации (каждая обязана краснить свой кейс):
// • «сверка выключена» — consumeSelfNav всегда true при непустом стеке → кейс
//   «осиротевший маркер» краснеет (первый expect вернёт true вместо false);
// • «сброс выключен» — resetSelfNav не очищает стек → кейс про reset краснеет;
// • «порядок LIFO» — потребление с хвоста стека → кейс FIFO краснеет на первом
//   expect (хвостовой маркер без адреса съест чужой popstate раньше головы).
import { describe, it, expect, beforeEach } from 'vitest';
import { beginSelfNav, consumeSelfNav, resetSelfNav } from '../selfNav';

beforeEach(() => { resetSelfNav(); });

describe('selfNav — маркер собственного обхода', () => {
  it('без маркера любой popstate — пользовательский', () => {
    expect(consumeSelfNav('#/chats')).toBe(false);
    expect(consumeSelfNav('#/diff')).toBe(false);
  });

  it('маркер с адресом: свой обход (адрес сменился) потребляет его', () => {
    beginSelfNav('#/diff');
    expect(consumeSelfNav('#/chats'), 'popstate на другом адресе — свой обход').toBe(true);
    // стек пуст: следующий popstate уже пользовательский
    expect(consumeSelfNav('#/chats')).toBe(false);
  });

  it('осиротевший маркер (back() — no-op) не ест пользовательский popstate на том же адресе', () => {
    // beginSelfNav('#/diff') перед no-op back(): маркер заряжен, обхода не было
    beginSelfNav('#/diff');
    // пользовательский popstate пришёл на том же адресе — свой обход так не выглядит
    // (собственный back hash-экрана всегда меняет адрес): маркер осиротел
    expect(consumeSelfNav('#/diff'), 'popstate без смены адреса — не свой обход').toBe(false);
    // осиротевший маркер свёрнут, а не «съеден» пользовательским popstate
    expect(consumeSelfNav('#/chats'), 'стек чист — маркер свёрнут').toBe(false);
  });

  it('маркер без адреса (шторка «Недавние»: запись тем же href) потребляется первым popstate', () => {
    beginSelfNav();
    expect(consumeSelfNav('#/chats'), 'адрес не меняется — сверка немыслима, потребляется первым').toBe(true);
  });

  it('FIFO: маркеры потребляются в порядке постановки, осиротевший — сворачивается', () => {
    beginSelfNav('#/diff'); // X: hash-экран; свой popstate не пришёл — маркер осиротел
    beginSelfNav();         // Y: шторка (запись тем же href), свой обход ещё впереди
    // пользовательский popstate на адресе X: голова очереди — X, сворачивается;
    // Y (хвост) при LIFO-потреблении съела бы его раньше времени
    expect(consumeSelfNav('#/diff'), 'первый popstate — голова очереди X (свёрнут)').toBe(false);
    // обход шторки: адрес не менялся, маркер без адреса — свой
    expect(consumeSelfNav('#/chats'), 'второй popstate — Y шторки').toBe(true);
    expect(consumeSelfNav('#/chats'), 'стек пуст').toBe(false);
  });

  it('resetSelfNav снимает заряженные маркеры (гигиена между кейсами файла)', () => {
    beginSelfNav('#/diff'); // «осиротевший» без popstate
    resetSelfNav();
    expect(consumeSelfNav('#/chats'), 'после сброса маркеров нет').toBe(false);
  });
});