import { useState } from 'react';
import type { Persona } from '../../types';
import { C, FONT, R } from '../../lib/design';
import { agentDotColor } from '../AgentSelector';
import { api } from '../../lib/api';
import { avatarThumbStep, personaInitials } from '../../lib/personas';

/**
 * Круглый аватар персоны — каноническое место для новой студии персон.
 *
 * URL картинки уже несёт cache-busting `?v=<imageFile>` (api.personas.avatarUrl).
 * Явный `version` перекрывает его: нужен, когда показываем не собственный файл
 * персоны (унаследованная картинка специальности, предпросмотр кандидата) —
 * браузер не должен отдать старый кадр из кэша.
 *
 * Поведение совпадает с features/personas/PersonaAvatar: картинка с фолбэком
 * на инициалы при ошибке загрузки, fill для анимированных контейнеров,
 * speaking — пульс цветом «сейчас говорит». Внешние точки переезжают сюда
 * отдельным шагом, сейчас компонент подключается на пилоте витрины.
 */
export interface PersonaAvatarProps {
  persona: Persona;
  size?: number;
  /** Растянуть по родителю (width/height 100%) — для контейнеров с анимацией размера. */
  fill?: boolean;
  /** Цвет колец «сейчас говорит»; не задан — рендер без обёрток. */
  speaking?: string;
  /** Версия файла для `?v=`; пусто — версия из файла аватара персоны. */
  version?: string | null;
}

export function PersonaAvatar({ persona, size = 40, fill = false, speaking, version }: PersonaAvatarProps) {
  const face = <PersonaFace persona={persona} size={size} fill={fill} version={version} />;
  if (!speaking) return face;
  return <SpeakingHalo color={speaking} size={size} fill={fill}>{face}</SpeakingHalo>;
}

// Подменить версию в уже собранном URL, не трогая остальные параметры
// (access_token, size, t). Пустая версия — URL как есть.
function withFileVersion(url: string | null, version?: string | null): string | null {
  const v = version?.trim();
  if (!url || !v) return url;
  const [path, query = ''] = url.split('?');
  const params = new URLSearchParams(query);
  params.set('v', v);
  return `${path}?${params.toString()}`;
}

// Два расходящихся кольца вокруг лица (те же .cc-echo-ring, что у индикатора ожидания,
// но мелким размахом: аватар сидит внутри пузыря с overflow: hidden). При
// prefers-reduced-motion колец нет вовсе — иначе от них осталась бы статичная обводка.
function SpeakingHalo({ color, size, fill, children }: {
  color: string; size: number; fill: boolean; children: React.ReactNode;
}) {
  const reduced = typeof window !== 'undefined'
    && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  return (
    <span style={{
      position: 'relative', display: 'inline-flex', flexShrink: 0,
      width: fill ? '100%' : size, height: fill ? '100%' : size,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...({ ['--cc-echo-color' as any]: color }),
    }}>
      {children}
      {!reduced && (
        <>
          <span className="cc-echo-ring cc-echo-ring--tight" />
          <span className="cc-echo-ring cc-echo-ring--2 cc-echo-ring--tight" />
        </>
      )}
    </span>
  );
}

function PersonaFace({ persona, size, fill, version }: {
  persona: Persona; size: number; fill: boolean; version?: string | null;
}) {
  const [hasError, setHasError] = useState(false);
  // Миниатюра ближайшей ступени (64/128/256): аватар рисуется кружком 18–80 px,
  // а оригинал весит сотни КБ
  const imageUrl = persona.avatar?.kind === 'image'
    ? withFileVersion(api.personas.avatarUrl(persona, avatarThumbStep(size)), version)
    : null;

  const base: React.CSSProperties = {
    width: fill ? '100%' : size, height: fill ? '100%' : size,
    borderRadius: R.full, flexShrink: 0, userSelect: 'none',
  };

  if (imageUrl && !hasError) {
    return (
      <img
        src={imageUrl}
        alt=""
        aria-hidden
        onError={() => setHasError(true)}
        style={{ ...base, objectFit: 'cover', display: 'block' }}
      />
    );
  }

  const bg = agentDotColor(persona.avatar?.color);
  return (
    <div
      aria-hidden
      style={{
        ...base,
        background: bg, color: C.onDark,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontFamily: FONT.sans, fontWeight: 700, fontSize: Math.round(size * 0.4),
        lineHeight: 1,
      }}
    >
      {personaInitials(persona.name)}
    </div>
  );
}
