import { C, FONT, FS, SP } from '../../lib/design';
import { HARNESS_OPTIONS, useHarnessDraft, useHarnessPickVisible } from '../../lib/harnessChoice';
import { SegmentedControl } from '../ui';

// Выбор движка (харнесса) при СОЗДАНИИ нового чата — ХАРН H5F, фича «Сменные харнессы
// CCS». Ось, отделённая от модели: движок — кто исполняет агентный цикл, модель — внутри
// него (порядок из постановки: «движок отдельно, факты маршрута в ленте»). Образец
// разделения — ModelPicker.tsx (свой контрол, своё состояние), но здесь контрол компактнее:
// ряд сегментов ui/SegmentedControl (мобильная ветка — с тач-целями ≥40, desktop — prop
// touch: ≥40 на 1280 тоже, критерий c2).
//
// Виден только тестовому пользователю с флагом 'alternate-harnesses' (per-user, приходит
// в /auth/me): без флага компонент рендерит null — ни контрола, ни ключа в запросе (c1).
// Выбор — черновик области владелец/проект (lib/harnessChoice): переживает перезагрузку,
// применяется к СЛЕДУЮЩЕМУ созданному чату; существующим чатам движок не меняется
// (закрепление только при создании, PUT чата поля harnessKey не несёт).
//
// Отказ (сервер не допускает пилот — флаг отозван, ключ не принят): создание падает с
// текстом сервера, вызывающий показывает тост; выбор НЕ теряется и НЕ заменяется
// эталонным молча (лимиты постановки: «недоступный выбор не заменять»).
export function HarnessPicker({ projectId }: {
  // Область выбора: id проекта (проектный чат) или null/undefined — чаты вне проекта
  projectId?: string | null;
}) {
  const visible = useHarnessPickVisible();
  const { draft, setDraft } = useHarnessDraft(projectId ?? null);
  // Хук-гейт после хуков стора: порядок хуков стабилен между рендерами (правило React)
  if (!visible) return null;
  return (
    <div
      data-testid="harness-picker"
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center',
        // gap SP.xs: стопка «метка — сегменты — подпись» дышит; предела ширины нет —
        // родитель уже ограничивает (заставка 400, сайдбар minWidth 0)
        gap: SP.xs, minWidth: 0, maxWidth: '100%',
      }}
    >
      {/* Метка ВЕРХНИМ РЕГИСТРОМ — конвенция служебных меток (guidelines.md) */}
      <span style={{
        fontFamily: FONT.sans, fontSize: FS.xxs, fontWeight: 600, color: C.textMuted,
        textTransform: 'uppercase', letterSpacing: 0.4,
      }}>
        Движок
      </span>
      <SegmentedControl
        value={draft}
        options={HARNESS_OPTIONS.map(o => ({ value: o.key, label: o.label, title: o.hint }))}
        onChange={setDraft}
        // Тач-габарит ≥40 и на десктопе: критерий c2 меряет цели на 360 И 1280
        touch
      />
      {/* Подпись несёт важный факт («история не переносится») — textSecondary, а не
          textMuted: ~4.7:1 в светлой теме вместо ~2.8:1 (находка ревью, без новых токенов) */}
      <span style={{
        fontFamily: FONT.sans, fontSize: FS.xxs, color: C.textSecondary, textAlign: 'center',
        lineHeight: 1.45, minWidth: 0,
      }}>
        Пилотный движок — только для нового чата; история не переносится, модель выбирается отдельно.
      </span>
    </div>
  );
}