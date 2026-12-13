import type { Session, Persona, Project } from '../../types';
import { C, SP, FS, FONT } from '../../lib/design';
import { Button } from '../ui';
import { NewChatSetup, WhoToTalkRow } from './NewChatSetup';
import { useAssistantName } from './contexts';
import { PersonaAvatar } from '../../components/personas/PersonaAvatar';
import { useContextPersona } from '../../lib/contextPersona';
import { useCreateShortcuts } from './composerShortcuts';

// Empty state пустого чата: приветствие/чипы-подсказки; для проекта без CLAUDE.md — CTA /init.
// Внизу — настройка будущего чата (модель, усилие, время жизни, теги), пока не отправлено первое сообщение.
export function ChatEmptyState({ hasProject, hasCLAUDEmd, onHint, session, project, onSessionUpdated, isMobile, personas, selectedPersonaId, onPickPersona, onCreateGroup, turnStarted, companionLocked, compact, greetingAbove }: {
  hasProject: boolean;
  hasCLAUDEmd: boolean | null;
  onHint: (hint: string) => void;
  session?: Session;
  // Полный проект — только для реестра тегов в NewChatSetup (per-project); hasProject остаётся для остального контента
  project?: Project;
  onSessionUpdated?: (s: Session) => void;
  isMobile?: boolean;
  // Доступные персоны — ряд «С кем поговорим?» для пустого чата
  personas?: Persona[];
  selectedPersonaId?: string;
  onPickPersona?: (p: Persona, signal: AbortSignal) => void | Promise<void>;
  // Создание группового чата из шторки ряда (существующий API ChatPanel)
  onCreateGroup?: (personaIds: string[]) => void;
  // Первый ход стартовал: выбор в ряду устаревает (гонка В5)
  turnStarted?: boolean;
  // Смена собеседника закрыта по праву (W3-F1i, дефект 9227267b): ряд выключен
  // с видимой подсказкой — тем же companionLocked, что и селектор в композере
  companionLocked?: boolean;
  // Узкая колонка (стена): без пилюль настройки чата
  compact?: boolean;
  // Выше в ленте уже стоит приветствие персоны (аватар + имя + реплика):
  // своё «лицо» не рисуем, чтобы не было двух аватаров подряд
  greetingAbove?: boolean;
}) {
  const asstName = useAssistantName();
  // Ярлыки полос над композером («Голос», «Музыка» у «Звука») — кнопками под приветствием
  const shortcuts = useCreateShortcuts(project?.id ?? null, session?.id ?? null);
  // Лицо пустого чата: аватар персоны чата (или дефолт-персоны контекста);
  // нейтральный favicon — только когда персоны нет
  const facePersona = useContextPersona({
    personaId: session?.personaId ?? null,
    projectDefaultId: project ? (project.defaultPersonaId ?? null) : undefined,
  });
  return (
          <div style={{
            flex: 1, display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center',
            gap: SP.md, paddingTop: greetingAbove ? SP.lg : SP.xxl,
          }}>
            {/* Лицо чата: аватар релевантной персоны, fallback — нейтральный логотип.
                С приветствием сверху аватар там уже есть — второй не нужен */}
            {!greetingAbove && (facePersona
              ? <PersonaAvatar persona={facePersona} size={46} />
              : <img src="/favicon.svg" alt="" width={46} height={46} style={{ display: 'block' }} />)}

            {!hasProject ? (
              <>
                {/* Приветствие чата вне проекта — general-purpose ассистент.
                    С приветствием персоны сверху свой заголовок/подзаголовок не нужен,
                    чтобы не было двух приветствий подряд */}
                {!greetingAbove && (
                  <>
                    <div style={{
                      fontFamily: FONT.serif,
                      fontWeight: 500, fontSize: FS.xl, color: C.textHeading, letterSpacing: '-0.01em',
                    }}>
                      О чём поговорим?
                    </div>

                    <div style={{ fontSize: FS.base, color: C.textMuted, textAlign: 'center', maxWidth: 320 }}>
                      Спросите что угодно — тексты и идеи, поиск в интернете, генерация картинок
                    </div>
                  </>
                )}
              </>
            ) : hasCLAUDEmd === false ? (
              <>
                {/* Заголовок-приветствие: с персоной сверху не нужен.
                    Подзаголовок и CTA /init — это действие, их оставляем */}
                {!greetingAbove && (
                  <div style={{
                    fontFamily: FONT.serif,
                    fontWeight: 500, fontSize: FS.xl, color: C.textHeading, letterSpacing: '-0.01em',
                  }}>
                    Новый проект
                  </div>
                )}

                {/* Подзаголовок */}
                <div style={{ fontSize: FS.base, color: C.textMuted, textAlign: 'center', maxWidth: 260 }}>
                  Запустите /init — так {asstName} изучит проект и создаст CLAUDE.md
                </div>

                {/* Кнопка CTA */}
                <Button variant="primary" onClick={() => onHint('/init')} style={{ marginTop: SP.xs }}>
                  Инициализировать проект
                </Button>
              </>
            ) : (
              <>
                {/* С приветствием персоны сверху заголовок не рисуем. Подзаголовка нет:
                    «опишите задачу» ничего не добавляет к полю ввода прямо под ним */}
                {!greetingAbove && (
                  <div style={{
                    fontFamily: FONT.serif,
                    fontWeight: 500, fontSize: FS.xl, color: C.textHeading, letterSpacing: '-0.01em',
                  }}>
                    О чём поговорим?
                  </div>
                )}
              </>
            )}

            {/* Ш11: title кнопки — только ярлык: второй подписью (hint) до выбора её нет.
                Общий хук сохраняет hint для тоста после выбора — сам он из title его
                не убирает, поэтому здесь прямой title={sc.title} */}
            {shortcuts.length > 0 && (
              <div data-empty-shortcuts="" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: SP.sm }}>
                {shortcuts.map(sc => (
                  // Ч2: подсказки пустого чата — тач-цель 48 на мобиле (Button lg);
                  // тап кладёт текст в поле (sc.onSelect → onHint)
                  <Button key={sc.key} variant="secondary" size={isMobile ? 'lg' : 'sm'} leftIcon={sc.icon}
                    title={sc.title} onClick={sc.onSelect}>
                    {sc.title}
                  </Button>
                ))}
              </div>
            )}

            {/* Ряд лиц «С кем поговорим?» (В5, screens-chat.md Г5.1) — назначить персону
                текущему пустому чату. Показывается когда выбор настоящий (больше одной
                персоны) — в том числе при уже назначенной дефолтной персоне: ряд и селектор
                композера — два вида одного состояния session.personaId, отметка ряда —
                по тому же selectedPersonaId, который передаёт ChatPanel. Не показывается
                при 0/1 персоне: выбирать не из чего. Выбранный .md-агент — тоже выбранный
                собеседник (session.agentName): ряд выключен. Порядок лиц, гонка двух
                быстрых выборов и устаревание после первого хода — внутри WhoToTalkRow. */}
            {personas && personas.length > 1 && !session?.agentName && onPickPersona && (
              <WhoToTalkRow
                personas={personas}
                leaderId={project?.defaultPersonaId ?? null}
                selectedPersonaId={selectedPersonaId}
                onPickPersona={onPickPersona}
                onCreateGroup={onCreateGroup}
                turnStarted={turnStarted}
                locked={companionLocked}
                isMobile={isMobile}
              />
            )}

            {/* Настройка чата — модель, усилие рассуждения, время жизни, теги (до первого
                сообщения). На стене (compact) пилюль нет: в колонке они занимают половину
                пустого чата, а те же настройки лежат в композере и в полном виде чата */}
            {session && !compact && (
              <NewChatSetup session={session} project={project} onSessionUpdated={onSessionUpdated} isMobile={isMobile} />
            )}
          </div>
  );
}

