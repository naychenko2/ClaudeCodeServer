// Ф2b: каркас окна «Настройки детского режима» (ADR-041 ред. 7 решение 74; макет
// docs/mockups/kids-settings-window.html — вариант A «вкладки» на десктопе; на телефоне —
// вариант B: список разделов → экран раздела с «←» (L4 аудита 21.11, макет:1066-1073).
// Разделы: «Обзор» (./ChildSettingsOverview) и три слота-пропса — их наполняют Ф2c–Ф2e.
// Загрузка — childApi.getChildProfile, запись — childApi.putChildProfile (единственная
// ручка записи профиля, решение 12/30). Отказ любой из двух — текст body.message в теле
// окна: окно НЕ закрывается, черновик остаётся (серверный текст как есть, своей
// формулировки по кодам нет).
// Отказ сохранения несёт и body.code: он кладётся в черновик (saveError) — разделы различают
// им свой отказ, «Предметы» обводят строку с опознанным id (ревью R-Ф2b).
//
// Конкурентность (постановка шага): ответ любой ручки применяется только своему
// поколению запроса (genRef): ответ прежнего ребёнка, прежней попытки или ответ, пришедший
// после закрытия окна, в состояние не входит
// (сверки по id недостаточно: A→B→A даёт совпадающий ключ).
//
// Перечитывание после «Сохранить» (хвосты Г28 5-6): оно НЕ сбрасывает состояние — полный
// сброс на перечитывании мигал «Загружаю…» там, где данные уже в руках, а при отказе
// перечитывания терял плашку причины (она не опровергнута: PUT её не пересчитывает).
// Сброс — только при смене ребёнка; перечитывание применяет ответ под genRef, как любое
// другое чтение. Отказ перечитывания при уже прочитанных данных не подменяет собой окно:
// черновик, readiness и плашка остаются — «Ничего не потеряно» здесь было бы ложью.
//
// Имена (ребёнка и опекунов) даёт вызывающий: у него список пользователей уже есть
// (components/UserManagementModal.tsx:206); вторая копия того же запроса внутри окна была
// бы второй точкой правды и вторым отказом. Без имени строка показывает id.
//
// Слоты разделов — функция от живого черновика окна, а не готовый узел: черновик и
// «Сохранить» принадлежат каркасу, раздел их только редактирует (тот же контракт, что у
// ChildTimeSection Ф2d: values + onChange). Вызывающий пишет слот так:
//   timeSection={(d) => <ChildTimeSection values={…из d.profile…} onChange={(v) => d.patch({ … })} />}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { Modal } from '../../components/ui/Modal';
import { IconButton } from '../../components/ui/IconButton';
import { Tabs } from '../../components/ui/Tabs';
import { Button } from '../../components/ui/Button';
import { Notice } from '../../components/ui/Notice';
import { Badge } from '../../components/ui/Badge';
import { useIsMobileModal } from '../../components/ui/useIsMobileModal';
import { C, FONT, FS, MODAL_W, R, SP } from '../../lib/design';
import { ICON_SIZE, ICON_STROKE } from '../../components/ui/icons';
import { childApi } from './api';
import type { ChildSettingsProfile, ChildSettingsReadiness } from './types';
import { ChildSettingsOverview } from './ChildSettingsOverview';

// Порядок и подписи разделов — по макету (SECS, строки 554–556): сначала видно, как сейчас
// устроено, потом правится.
export type ChildSettingsSection = 'overview' | 'subjects' | 'time' | 'safety';

const SECTIONS: { key: ChildSettingsSection; label: string }[] = [
  { key: 'overview', label: 'Обзор' },
  { key: 'subjects', label: 'Предметы' },
  { key: 'time', label: 'Время и лимиты' },
  { key: 'safety', label: 'Безопасность и согласие' },
];

// Черновик окна: ответ GET, поверх которого правят разделы. Им же говорит «Сохранить».
export interface ChildSettingsDraftState {
  profile: ChildSettingsProfile;
  // Есть несохранённое: ставит только patch (сверка строк здесь была бы второй правдой).
  dirty: boolean;
  saving: boolean;
  patch: (p: Partial<ChildSettingsProfile>) => void;
  // Отказ последнего «Сохранить» (ревью R-Ф2b): code — для действия интерфейса, message — тот же
  // текст в теле окна. subjectId — предмет, опознанный отказом subject_* (subjectIdOfReject ниже):
  // раздел «Предметы» обводит им строку. Нет отказа — null.
  saveError?: { code: string; message: string; subjectId?: string } | null;
}

export type ChildSettingsSlot = (draft: ChildSettingsDraftState) => ReactNode;

interface Props {
  userId: string;
  // Имя ребёнка для шапки окна — его берёт вызывающий (строка списка, из которой открыли
  // окно). Без него шапка показывает id: окно остаётся читаемым, но не человеческим.
  userLabel?: string;
  // Имена опекунов по id — тот же список вызывающего.
  userNames?: Record<string, string>;
  onClose: () => void;
  // Разделы 2–4: их наполняют Ф2c–Ф2e. Пустой слот — заглушка, окно остаётся рабочим.
  subjectsSection?: ChildSettingsSlot;
  timeSection?: ChildSettingsSlot;
  safetySection?: ChildSettingsSlot;
}

// Текст отказа ручки: серверный message как есть (в нём уже названа причина — «нет такого
// пользователя», «id опекуна не найден»). Своего текста по кодам нет: их формулировки
// держит сервер (ChildProfileValidator).
function rejectText(e: unknown): string {
  const body = (e as { body?: { message?: string } } | null)?.body;
  const m = typeof body?.message === 'string' ? body.message.trim() : '';
  return m || 'Не получилось. Попробуй ещё раз.';
}

// Код отказа (error.body.code) — он же в saveError черновика: интерфейс различает отказы
// не текстом (ревью R-Ф2b: без кода каркас их глотал).
function rejectCode(e: unknown): string {
  const c = (e as { body?: { code?: string } } | null)?.body?.code;
  return typeof c === 'string' ? c : '';
}

// Предмет, опознанный отказом subject_*: сервер пишет его id в message в «уголках»
// («Название предмета «math» — от 1 до 40 символов.», ChildProfileValidator.ValidateSubjects);
// структурированного поля id в теле отказа нет. Только коды subject_*: в прочих текстах
// кавычки держат не id предмета (ключ провайдера, модель), и обводить ими нечего.
function subjectIdOfReject(code: string, message: string): string | undefined {
  if (!code.startsWith('subject_')) return undefined;
  return message.match(/«([^»]+)»/)?.[1];
}

// Причина неготовности профиля к первому входу ребёнка (Г28): взрослый видит, почему ребёнок
// не начнёт занятия, и куда за этим идти. Ветки — ровно те две, что различает бэк
// (ChildProfileValidator.EvaluateReadiness): routeOk → windowsEmpty. Его onboardingBlockedBy
// ПРОИЗВОДНЫЙ от них же (routeOk=false → "route_unavailable", иначе windowsEmpty →
// "out_of_window"), поэтому своей ветки у него нет: такая ветка ловила бы только данные,
// которых сервер не выдаёт. readiness нет или он null — «не проверено»: плашки нет, и «готов»
// из этого не следует.
// Имена отказов маршрута — camelCase-имена ChildRouteRefusal из ответа Г26; своей копии
// отбора маршрута здесь нет. «Недоступно: {значение}» пикера отсюда не повторяется: это про
// значение вне списка сервера, а не про причину отказа.
interface ReadinessCause {
  text: string;
  section?: ChildSettingsSection;
  action?: string;
}

// Перевод wire-имён ChildRouteRefusal для взрослого. Источник правды имён —
// ChildProfileValidator.ToWireReason: бэк второго словаря не заводит, а на новый член enum'а
// отдаёт null. Поэтому незнакомое имя и null одинаково уходят в GENERIC_ROUTE_CAUSE — сырой
// токен в интерфейс не попадает никогда. Новое имя из ToWireReason добавляется сюда тем же
// изменением, что и его проверка в тесте окна.
const ROUTE_CAUSE: Record<string, string> = {
  noRoute: 'маршрут не выбран',
  modelNotConcrete: 'у модели нет конкретного имени',
  modelUnpriced: 'у модели нет цены — бюджет ребёнка не посчитать',
  modelNotOnPlan: 'модели нет в тарифе',
  riskUnacknowledged: 'на риск маршрута не дано согласие',
  modelNotOfProvider: 'модель не от выбранного поставщика',
};

const GENERIC_ROUTE_CAUSE = 'маршрут профиля не проходит проверку';

const ROUTE_ACTION = { section: 'safety' as ChildSettingsSection, action: 'Проверить маршрут' };
const TIME_ACTION = { section: 'time' as ChildSettingsSection, action: 'Настроить время' };

// Отложенные правки одним патчем: последняя по полю побеждает — ровно так же, как
// последовательные patch() ложились бы на черновик.
function patchesOf(edits: { patch: Partial<ChildSettingsProfile> }[]): Partial<ChildSettingsProfile> {
  return edits.reduce<Partial<ChildSettingsProfile>>((acc, e) => ({ ...acc, ...e.patch }), {});
}

// Заголовок плашки обещает занятие, а тело называет, на каком шаге оно встало (вход к
// правилам — предпосылка уроков), поэтому заголовок и тела говорят об одном и том же.
function readinessCause(r: ChildSettingsReadiness | null): ReadinessCause | null {
  if (!r) return null;
  if (!r.routeOk) {
    const reason = (r.routeRefusal && ROUTE_CAUSE[r.routeRefusal]) || GENERIC_ROUTE_CAUSE;
    return {
      text: `Маршрут не разрешается: ${reason}. Ребёнок не пройдёт вход к правилам и не начнёт занятия.`,
      ...ROUTE_ACTION,
    };
  }
  if (r.windowsEmpty) {
    return { text: 'Окон нет — ребёнок не пройдёт вход к правилам и не начнёт занятия.', ...TIME_ACTION };
  }
  return null;
}

export function ChildSettingsWindow({
  userId, userLabel, userNames, onClose, subjectsSection, timeSection, safetySection,
}: Props) {
  const isMobile = useIsMobileModal();
  const [section, setSection] = useState<ChildSettingsSection>('overview');
  // Мобильная навигация (L4 аудита 21.11, макет kids-settings-window.html:1066-1073): на
  // телефоне вместо горизонтального ряда вкладок — экран списка разделов и экран раздела
  // с «←». null — экран списка; значение — открытый экран раздела. Десктоп навигацию не видит.
  const [mobileSection, setMobileSection] = useState<ChildSettingsSection | null>(null);
  // Один хелпер для вкладок, списка и карточек обзора: куда ни тапни, оба навигационных
  // состояния согласованы. Обзор зовёт openSection, не setSection: иначе на мобиле карточка
  // из списка не откроет экран раздела.
  const openSection = useCallback((key: ChildSettingsSection) => {
    setSection(key);
    setMobileSection(key);
  }, []);
  // «←» экрана раздела: только мобильное состояние, десктопное section не трогаем.
  const backToList = useCallback(() => setMobileSection(null), []);
  const [profile, setProfile] = useState<ChildSettingsProfile | null>(null);
  // Готовность профиля к первому входу (Г28): поле readiness ответа GET (Г26). null —
  // «не проверено»: плашки нет. Живёт вне черновика: правкой профиля она не пересчитывается.
  const [readiness, setReadiness] = useState<ChildSettingsReadiness | null>(null);
  // Ответ чтения пришёл (профиль может быть и null — «профиля нет»). Без этого «Загружаю…»
  // оставалось бы и при пустом профиле: интерфейс врал бы о состоянии, которое уже известно.
  const [loaded, setLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  // Отказ сохранения — целый {code, message, subjectId}: текст в тело окна, код и id предмета —
  // в черновик (ревью R-Ф2b: каркас глотал body.code, раздел «Предметы» ждал errorId).
  const [saveError, setSaveError] = useState<{ code: string; message: string; subjectId?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Поколение запросов окна: инкремент на каждое чтение (первое, повтор, смена ребёнка —
  // она даёт новый load через новый userId). Ответ чтения и записи применяется, только
  // если его поколение текущее.
  const genRef = useRef(0);
  const savingRef = useRef(false);
  // Данные прочитаны (ответ GET применён): при отказе ПЕРЕЧИТЫВАНИЯ (после «Сохранить»)
  // черновик и readiness остаются — они не опровергнуты; отказ без данных (первое чтение)
  // по-прежнему ведёт «Повторить». Зеркало loaded для ветки отказа, где loaded ещё нет.
  const hasDataRef = useRef(false);
  // Правки, ещё не подтверждённые сервером (не попавшие в успешный PUT): ответ чтения —
  // основа профиля, они накатываются поверх. Иначе ввод, сделанный, пока перечитывание в
  // полёте, затирался бы ответом (вердикт финала по Г28). seq — граница «что уже ушло в PUT».
  const pendingEditsRef = useRef<{ seq: number; patch: Partial<ChildSettingsProfile> }[]>([]);
  const editSeqRef = useRef(0);

  const load = useCallback(() => {
    const gen = ++genRef.current;
    childApi.getChildProfile(userId).then(
      (r) => {
        if (genRef.current !== gen) return; // устаревший ответ: пришёл после смены или повтора
        // Ответ чтения — всегда основа профиля. Правки, сделанные, пока он был в полёте, ложатся
        // сверху: свежий ввод не теряется, форма остаётся грязной и «Сохранить» доступна.
        const pending = patchesOf(pendingEditsRef.current);
        const hasPending = Object.keys(pending).length > 0;
        setProfile(r.profile && hasPending ? { ...r.profile, ...pending } : r.profile);
        setReadiness(r.readiness ?? null); // «не проверено» — тоже своё поколение, не чужое
        setLoaded(true);
        hasDataRef.current = true;
        setLoadFailed(null); // ответ есть — прежний отказ чтения больше не про это окно
        setDirty(hasPending);
        setSaveError(null);
      },
      // Отказ при уже прочитанных данных (хвост Г28-6): окно остаётся с черновиком и прежней
      // плашкой — она не опровергнута, а «Ничего не потеряно» про живые данные было бы ложью.
      (e) => { if (genRef.current === gen && !hasDataRef.current) setLoadFailed(rejectText(e)); },
    );
  }, [userId]);

  // Первое открытие и смена ребёнка: черновик и ошибки прежнего снимаются целиком, читается
  // новый (состояние прежнего ребёнка не переживает смену).
  useEffect(() => {
    setProfile(null);
    setReadiness(null);
    setLoaded(false);
    hasDataRef.current = false;
    setDirty(false);
    setLoadFailed(null);
    setSaveError(null);
    pendingEditsRef.current = []; // правки прежнего ребёнка смену не переживают
    editSeqRef.current = 0;
    savingRef.current = false;
    setSaving(false);
    load();
  }, [userId, load]);

  // Перечитывание после «Сохранить» (хвост Г28-5): БЕЗ сброса — данные и плашка прежние,
  // ответ применится под genRef; «Загружаю…» на живых данных не мигает. 0 — ещё не было
  // повтора: первое чтение делает эффект выше.
  useEffect(() => {
    if (reloadNonce === 0) return;
    load();
  }, [reloadNonce, load]);

  const patch = useCallback((p: Partial<ChildSettingsProfile>) => {
    editSeqRef.current += 1;
    pendingEditsRef.current.push({ seq: editSeqRef.current, patch: p });
    setProfile((prev) => (prev ? { ...prev, ...p } : prev));
    setDirty(true);
  }, []);

  const save = useCallback(() => {
    if (!profile || savingRef.current) return; // повтор во время запроса игнорируется
    const gen = genRef.current;
    // Всё, что к этому моменту в черновике, уйдёт в теле запроса: правки с seq ≤ границы
    // сервер подтвердит, и из очереди неподтверждённых их можно снять.
    const seqAtSend = editSeqRef.current;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    childApi.putChildProfile(userId, profile).then(
      (r) => {
        // Ответ прежнего ребёнка или прежней загрузки: черновик текущего не заменяем.
        if (genRef.current !== gen) return;
        // Отправленные правки сервер подтвердил — снимаем их с очереди. Оставшиеся сделаны уже
        // во время PUT (в тело не попали): они остаются в черновике, и «несохранённое» с ними.
        pendingEditsRef.current = pendingEditsRef.current.filter((e) => e.seq > seqAtSend);
        const pending = patchesOf(pendingEditsRef.current);
        const hasPending = Object.keys(pending).length > 0;
        const base = r.profile ?? profile;
        setProfile(base && hasPending ? { ...base, ...pending } : base);
        setDirty(hasPending);
        // PUT готовность не считает (Г26): в его ответе readiness нет, и снимать по нему плашку
        // нельзя — запись не подтверждает, что причина устранена. Причину проверяет только
        // свежее чтение профиля, поэтому перечитываем его (reloadNonce → load ниже): плашка
        // либо исчезнет вместе с устранённой причиной, либо останется с верной. Перечитывание
        // не сбрасывает состояние (хвост Г28-5): до ответа окно живёт с прежним черновиком.
        setReloadNonce((n) => n + 1);
      },
      // Отказ — целый: текст в тело окна, код и опознанный id предмета — в черновик разделам.
      (e) => {
        if (genRef.current !== gen) return; // окно остаётся открытым; отказ прежнего поколения не показываем
        const code = rejectCode(e);
        const message = rejectText(e);
        setSaveError({ code, message, subjectId: subjectIdOfReject(code, message) });
      },
    ).finally(() => {
      savingRef.current = false;
      setSaving(false);
    });
  }, [userId, profile]);

  const subtitle = (
    <div style={{ display: 'flex', alignItems: 'center', gap: SP.xs, flexWrap: 'wrap' }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{userLabel || userId}</span>
      {profile && (
        <Badge tone={profile.enabled ? 'success' : 'neutral'} size="xs">
          {profile.enabled ? 'детский режим включён' : 'детский режим выключен'}
        </Badge>
      )}
    </div>
  );

  // Полоса разделов — в слоте header Modal'а: она не уезжает при прокрутке тела (тот же
  // смысл, что «tabs» вне mbody в макете). На мобиле — тот же ряд вкладок сверху: вариант A
  // макета на телефоне (четыре подписи влезают и на 360, полоса прокручивается).
  // Линия под полосой — на этой обёртке, не на ките (01a1af3e): у кита линия легла бы
  // в 1 px от края вкладки и срезала бы кольцо фокуса.
  const tabs = (
    <div style={{ borderBottom: `1px solid ${C.borderLight}` }}>
      <Tabs
        value={section}
        items={SECTIONS.map((s) => ({ value: s.key, label: s.label }))}
        onChange={openSection}
        ariaLabel="Разделы настроек ребёнка"
        size="md"
        isMobile={isMobile}
        transparent
      />
    </div>
  );

  const slot = (key: ChildSettingsSection, label: string, fn?: ChildSettingsSlot) => fn ? fn({ profile: profile!, dirty, saving, patch, saveError }) : (
    <p data-testid={`child-settings-slot-${key}`} style={{ fontSize: FS.sm, color: C.textMuted, lineHeight: 1.5, margin: 0 }}>
      Раздел «{label}» наполнит следующий шаг.
    </p>
  );

  // Отказ чтения — один Notice на все экраны (дефект b8a6b293 / Г12): на десктопе и на
  // мобильном экране раздела он идёт в тело окна, на мобильном экране СПИСКА разделов —
  // над списком: родитель должен понимать, что настройки не загрузились, а не думать, что
  // всё в порядке. Текст и «Повторить» — те же, второй формулировки не заводим.
  const loadReject = (
    <Notice
      data-testid="child-settings-load-error"
      tone="danger"
      icon={AlertTriangle}
      title="Настройки не загрузились"
      action={
        <Button variant="ghost" size="sm" dataTestId="child-settings-retry" leftIcon={<RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />} onClick={() => setReloadNonce((n) => n + 1)}>
          Повторить
        </Button>
      }
    >
      {/* Плашка показывается только когда loadFailed задан, а он ставится лишь при отказе
      ПЕРВОГО чтения (данных ещё нет) — терять нечего, фраза верна. Отказ перечитывания при
      прочитанных данных сюда не доходит: плашка не ставится, окно остаётся с черновиком
      (хвост Г28-6). */}
      {loadFailed}{' Ничего не потеряно — попробуй ещё раз.'}
    </Notice>
  );

  // Плашка причины неготовности (Г28) — только на «Обзоре» (спека: всё, что требует
  // внимания, — сверху) и только когда готовность проверена и не «готов». Кнопка ведёт в тот
  // раздел, где причина правится; тач-цель — sm-кнопки мало (32px), берём md (40px).
  const blocked = readinessCause(readiness);
  const readinessNotice = blocked ? (
    <Notice
      data-testid="child-settings-readiness"
      tone="warning"
      icon={AlertTriangle}
      title="Ребёнок не сможет начать занятия"
      action={blocked.section && (
        <Button
          variant="ghost"
          size="md"
          dataTestId="child-settings-readiness-go"
          onClick={() => openSection(blocked.section!)}
        >
          {blocked.action}
        </Button>
      )}
    >
      {blocked.text}
    </Notice>
  ) : null;

  const body = loadFailed ? loadReject : !loaded ? (
    <p data-testid="child-settings-loading" style={{ fontSize: FS.sm, color: C.textMuted, margin: 0 }}>
      Загружаю настройки…
    </p>
  ) : !profile ? (
    // Ответ был, профиля нет: режим у этого пользователя не включён (GET отдаёт null, когда
    // профиля никогда не заводили). Окно не выдумывает настройки, которых нет.
    <Notice data-testid="child-settings-no-profile" tone="info" icon={AlertTriangle} title="Профиля настроек нет">
      Этот пользователь не в детском режиме. Включи его в «Управлении пользователями» — здесь появятся предметы, время и безопасность.
    </Notice>
  ) : (
    <div data-testid="child-settings-window" style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
      {saveError && (
        <Notice data-testid="child-settings-save-error" tone="danger" icon={AlertTriangle} title="Не сохранено">
          {saveError.message}
        </Notice>
      )}
      {section === 'overview' && readinessNotice}
      {section === 'overview' && (
        <ChildSettingsOverview profile={profile} userNames={userNames} openSection={openSection} />
      )}
      {section === 'subjects' && slot('subjects', 'Предметы', subjectsSection)}
      {section === 'time' && slot('time', 'Время и лимиты', timeSection)}
      {section === 'safety' && slot('safety', 'Безопасность и согласие', safetySection)}
    </div>
  );

  // Разделы списком (мобильный экран списка, L4): ряды-карточки 60px с шевроном —
  // по мобильному стилю макета (.m .navitem): карточка с рамкой, тач-цель крупнее 40px.
  const navList = (
    <div data-testid="child-settings-nav-list" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
      {SECTIONS.map((s) => (
        <button
          key={s.key}
          type="button"
          data-testid={`child-settings-nav-${s.key}`}
          onClick={() => openSection(s.key)}
          style={{
            display: 'flex', alignItems: 'center', gap: SP.md, width: '100%', minHeight: 60,
            padding: `${SP.md}px`, boxSizing: 'border-box',
            background: C.bgCard, border: `1px solid ${C.borderLight}`, borderRadius: R.xl,
            cursor: 'pointer', textAlign: 'left', fontFamily: FONT.sans,
          }}
        >
          <span style={{ flex: 1, minWidth: 0, fontSize: FS.md, fontWeight: 600, color: C.textHeading }}>
            {s.label}
          </span>
          <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} style={{ flexShrink: 0, color: C.textMuted }} aria-hidden />
        </button>
      ))}
    </div>
  );

  // Бар «←» экрана раздела (мобильный): «←» + имя раздела, кнопка IconButton lg (40px).
  const backBar = (
    <div data-testid="child-settings-back-bar" style={{ display: 'flex', alignItems: 'center', gap: SP.xs }}>
      <IconButton size="lg" ariaLabel="К разделам" onClick={backToList}>
        <ChevronLeft size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
      </IconButton>
      <span style={{ fontSize: FS.md, fontWeight: 600, color: C.textHeading }}>
        {SECTIONS.find((s) => s.key === mobileSection)?.label}
      </span>
    </div>
  );

  const footer = (
    <>
      <span data-testid="child-settings-dirty" style={{ flex: 1, minWidth: 0, alignSelf: 'center', fontSize: FS.sm, color: C.textMuted }}>
        {dirty ? 'Есть несохранённые изменения' : 'Изменений нет'}
      </span>
      <Button
        variant="primary"
        size="md"
        dataTestId="child-settings-save"
        onClick={save}
        loading={saving}
        disabled={!profile || !dirty}
      >
        Сохранить
      </Button>
    </>
  );

  return (
    <Modal
      width={MODAL_W.wide}
      title="Настройки детского режима"
      subtitle={subtitle}
      onClose={onClose}
      header={isMobile ? (mobileSection === null ? null : backBar) : tabs}
      footer={footer}
    >
      {isMobile && mobileSection === null ? (loadFailed ? (<>{loadReject}{navList}</>) : navList) : body}
    </Modal>
  );
}
