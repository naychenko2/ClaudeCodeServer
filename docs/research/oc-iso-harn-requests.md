# OC-ISO · Заявки владельцу контракта ХАРН (OC-1D)

> Составил: Денис (OC-ISO, backend). Передаёт: Софья. Получатель: Тимур — владелец контракта
> `ILlmSessionAdapter` и бэкенд-файлов ХАРН; по стенду — Марк (H2A).
> Все якоря — по ветке **`feat/harness-pilots`**, HEAD **`347af5062`**
> («fix(тесты): обновить allow-list сторожа G10 под H2C (c10cafb4e)»; сторж G10 `39b73f89`
> закрыт этим коммитом — база разблокирована для ребейза OC-ISO).
>
> Правила: правки файлов ХАРН делает только владелец — заявки ниже это просьбы, не патчи;
> `HarnessContract.Version` не инкрементируется. OC-ISO файлы ХАРН не правит и наследовать
> их не будет: адаптер `opencode-claude-agent` — своя пара в `Llm/OpenCodeClaudeAgent/`
> (разрез OC-ISO-CUT, §1.3).

## Заявки

| № | Файл:строка (feat/harness-pilots @ 347af5062) | Владелец | Что просим | Тест-сторож | Статус |
|---|---|---|---|---|---|
| 1 | `backend/ClaudeHomeServer.Llm/ILlmSessionAdapter.cs:56–58`, `:64–65` | Тимур (ХАРН, H2C) | Добавить четвёртый ключ `opencode-claude-agent` — известное значение, `HarnessContract.Version = "1"` без инкремента: состав событий и команд не меняется. Константа рядом с `:56–58` и включение в `IsKnown` (`:64–65`); `Version` (`:62`) не трогать. | `backend/ClaudeHomeServer.Llm.Tests/Services/HarnessFactoryTests.cs:217` `FactoryRoute_NeizvestnyKlyuch_OshibkaINolZapuskov`; `backend/ClaudeHomeServer.Tests/Services/HarnessIdentityTests.cs:221` `СозданиеСНеизвестнымКлючом_ОтказБезСессий` | направлена (через Софью, 13.12.2026) |
| 2 | `backend/ClaudeHomeServer.Core/Services/Execution/StandBoundary.cs:31–35` | Марк (ХАРН, H2A) | Наблюдение сети стенда: подтвердить, что топология OC-ISO (внешний процесс OpenCode 2.5.1 + внутренний Claude Code 2.1.345 в паре контейнеров) ложится на существующие роли `StandProcessRole` (`Main`, `Child`, `:31–35`) — какой процесс даёт контрольное событие и попытки по DNS/TCP/UDP; если наблюдению нужно отличать claude-agent внутри контейнера — дополнить набор ролей решением владельца. | `backend/ClaudeHomeServer.Tests/Services/HarnessStandTests.cs:256`, `:268`, `:282` `НаблюдениеСети_НеПредъявлено_ДопускЗакрыт`, `НаблюдениеСети_КонтрольноеСобытиеПотеряно_ДопускЗакрыт`, `НаблюдениеСети_ВнешняяПопыткаОтличаетсяОтСоединения_Отказ` | направлена |
| 3 | `backend/ClaudeHomeServer/Services/Sessions/SessionStore.cs:1555–1563` | Тимур (ХАРН, H2D) | Член `NativeOperation`: если ревизия OC-1A покажет, что доступ OC-ISO к родному состоянию (история только на чтение через `EnsureNativeScope`, `:1491`) требует отдельного охраняемого входа — заявки на новый член перечня не будет, формулировка уйдёт после ревизии. Сейчас — прав не просим, фиксируем намерение. | `backend/ClaudeHomeServer.Tests/Services/HarnessIdentityTests.cs:422` `NativeScope_ПрямыеПроверки_ОтказыИЭталонНеЗатронут` | отложена — ждёт ревизию OC-1A |
| 4 | `backend/ClaudeHomeServer.Llm/TurnFailureText.cs:9` | Тимур (владелец слоя Llm) | Текст отказа пилота: согласовать человеческие формулировки для отказов OC-ISO (потеря канала моста, отказ запуска пары контейнеров, флаг `alternate-harnesses` выключен — пилотами управляет он, `FeatureFlag.cs:75`; отдельный ключ OC-ISO не вводится) и место в `TurnFailureText` (`:9` — единственная точка формулировок сбоя хода). Сырые тексты .NET/CLI в ленту не должны попадать; правку констант делает владелец. | `backend/ClaudeHomeServer.Llm.Tests/Services/TurnFailureTextTests.cs:13` `ЗакрытиеКанала_ПоРусскомуТексту_ЧастнаяФормулировка`, `:50` `НеопознанноеИсключение_ОбщаяФормулировка` | направлена |
| 5 | `backend/ClaudeHomeServer/Services/Sessions/TurnPassports.cs:70`, `:222–226`, `backend/ClaudeHomeServer.Llm/FallbackLlmSessionAdapter.cs:1985` | Тимур (владелец слоя Llm) | Паспорт пилотного хода: писатель `TurnRunLog` — подписчик шины `TurnPassports.HandleTurnCompleted` (`TurnPassports.cs:70` — подписка, `:222–226` — запись паспорта), а единственный прод-эмиттер `TurnCompleted` — finally-блок `FallbackLlmSessionAdapter` (`FallbackLlmSessionAdapter.cs:1985`); пилоты возвращаются фабрикой КАК ЕСТЬ, без фолбэка (`LlmSessionAdapterFactory.cs:330–333`), и через эмиттер не идут — паспорт ходов `opencode-claude-agent` не запишется. Просьба: покрыть паспортами пилотные ходы (второй писатель или обобщение точки записи в `TurnPassports`) — механизм на решение владельца. | `backend/ClaudeHomeServer.Llm.Tests/Services/TurnRunLogTests.cs:16` `Сводка_СчитаетПровалыИРазноситПоПричинам`, `:35` `Recent_СвежиеПервыми` | направлена |
| 6 | `backend/ClaudeHomeServer.Core/Models/FeatureFlag.cs:75`, `:177–178` | Тимур (ХАРН, H5B) | Проводка гейта H5B: флаг `alternate-harnesses` (`:75`) пока управляет только серверным допуском; входы REST/MCP, DI и дубль ключа в `lib/featureFlags.ts` — за H5B (`:177–178`). Просьба: при проводке сделать гейт ключ-агностичным — новый ключ `opencode-claude-agent` управляется тем же флагом и попадёт в приёмку H5B. `featureFlags.ts` и DI OC-ISO не трогает. | `backend/ClaudeHomeServer.Tests/Services/FeatureFlagServiceTests.cs:61` `GetEffective_ContainsAllCatalogKeys`, `:112` `CatalogExists_AllCatalogKeys_ReturnTrue`; `frontend/src/lib/__tests__/featureFlags.contract.test.ts` | направлена |
| 7 | `backend/ClaudeHomeServer.Core/Services/Execution/StandLease.cs:28–30` | Марк (ХАРН, H2A) | Внешний лок стенда: книга аренды `StandLeaseBook` намеренно в памяти одного прогона (`:28–30` — «появится долгий стенд — поверх этой книги ставится внешний лок»). Пара контейнеров OC-ISO живёт дольше одного прогона сервера — при необходимости долгий стенд согласовать порядок внешнего лока поверх книги; правила выдачи не меняются. | `backend/ClaudeHomeServer.Tests/Services/HarnessStandTests.cs:318` `Аренда_ВторойВладелецПолучаетЗанято`, `:338` `StandLeaseRace_ГонкаЗаРесурсИСтароеОсвобождениеНеДействует` | при необходимости — уточняется в OC-2D |

## Справки (правки НЕ просим)

- `backend/ClaudeHomeServer.Llm/LlmSessionAdapterFactory.cs:315–316` — текст отказа
  «Неизвестный ключ харнесса…» перечисляет ключи литералом. Проверка `IsKnown` структурная:
  новый ключ пройдёт через нее автоматически. Перечисление в сообщении владелец дополнит
  по своей инициативе при принятии ключа (заявка №1); правку фабрики OC-ISO не заявляет.
- `HarnessContract.Version = "1"` (`backend/ClaudeHomeServer.Llm/ILlmSessionAdapter.cs:62`) —
  не инкрементируется: четвёртый ключ не меняет состав событий и команд (решение разреза
  OC-ISO-CUT, §1.1).
- `backend/ClaudeHomeServer.Llm/LlmSessionContext.cs`, `backend/ClaudeHomeServer.Llm/LlmSessionAdapterFactory.cs`,
  `backend/ClaudeHomeServer/Services/Sessions/TurnProcessHost.cs`,
  `backend/ClaudeHomeServer.Llm/Claude/ClaudeSession.cs` — OC-ISO не правит и правок не
  просит: ключ кладёт владелец, свой гейт OC-ISO держит внутри своей фабрики, отказ — до
  запуска (разрез OC-ISO-CUT, §1.2).

## Порядок

Заявки направляются через Софью после закрытия сторжа G10 (`39b73f89` → `347af5062` —
закрыт). До попадания H2C+H2D+H2E на master с зелёным G10 `feat/oc-iso` на базу ХАРН не
ребейзится; адаптер `ClaudeAgentSession` пишется только после ребейза (OC-ISO-CUT, §1.4).