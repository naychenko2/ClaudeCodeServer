// Картинка специальности в студии (список и визитка): при админском
// переопределении — картинка с сервера по контракту ?v=<file> (свежесть: имя
// файла меняется при каждой записи, старый immutable-кэш не прилипает), иначе —
// штатный комплект через RoleAvatar (assets/specialties/<key>.jpg, фолбэк на
// значок/инициалы). Сбой отдачи (404, вертикаль выключена) проваливается на
// штатную картинку — раздел обязан жить и без переопределения.
//
// key={avatar.file} перемонтирует <img> при смене файла: флаг ошибки старого
// файла не должен блокировать показ нового (после выбора кандидата или загрузки).
import { useState } from 'react';
import { C, R } from '../../lib/design';
import { RoleAvatar } from '../../components/specialties/RoleAvatar';
import type { SpecialtyCatalogEntry } from '../../types';
import { specialtyAvatarUrl, type SpecialtyAvatarStateDto } from './specialtyAvatarApi';

export function SpecialtyAvatarFace({ catalog, roleKey, avatar, size }: {
  // Запись каталога для фолбэка RoleAvatar (значок и цвет роли); в редакторе
  // может отсутствовать — тогда фолбэк на инициалы ключа.
  catalog?: SpecialtyCatalogEntry | null;
  roleKey: string;
  avatar?: SpecialtyAvatarStateDto | null;
  size: number;
}): React.ReactElement {
  const [failed, setFailed] = useState(false);
  if (avatar?.file && !failed) {
    return (
      <img
        key={avatar.file}
        src={specialtyAvatarUrl(roleKey, avatar.file)}
        alt=""
        width={size}
        height={size}
        onError={() => setFailed(true)}
        style={{
          flex: 'none', width: size, height: size, borderRadius: R.full,
          objectFit: 'cover', display: 'block', background: C.bgInset,
        }}
      />
    );
  }
  return <RoleAvatar catalog={catalog ?? null} roleKey={roleKey} size={size} />;
}