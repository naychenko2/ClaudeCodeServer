// Карточка-секция вкладок панели «Ферма»: C.bgWhite (тот же фон, что у карточек соседних
// панелей и контентной зоны), рамка C.borderLight, R.xl, паддинг SP.md. Заголовок —
// 11 / 700 / uppercase / C.textSecondary.
//
// Вынесена из TextTab по спецификации макета local-model-external-access-v1 (компонентная
// спецификация, «Если карточка-секция из TextTab окажется недоступной, вынести её в общий
// features/localModel/Card.tsx и использовать в обеих вкладках — не копировать стили
// второй раз»): TextTab держал её локальной, вкладка «Доступ» (Ф6) использует ту же форму.

import type { ReactNode } from 'react';
import { C, R, SP } from 'aihome_shell/kit';

export function Card({ title, right, hint, children }: {
  title: string;
  right?: ReactNode;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <section style={{
      background: C.bgWhite, border: `1px solid ${C.borderLight}`, borderRadius: R.xl, padding: SP.md,
    }}>
      {/* flexWrap — на 320 кнопка заголовка (например «Выдать ключ») уходит под заголовок,
          а не сжимает его (макет §6 TextTab, та же форма у «Ключи площадок») */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: SP.sm, marginBottom: SP.sm }}>
        <h3 title={hint} style={{
          margin: 0, fontSize: 11, fontWeight: 700, textTransform: 'uppercase',
          letterSpacing: '0.06em', color: C.textSecondary,
        }}>{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}
