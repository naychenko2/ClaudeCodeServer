# Фикстуры спайка: живой vLLM как внешний LLM-провайдер

Спайк Ф1 фичи «локальные модели как внешний LLM-провайдер», снят 2026-12-09 живыми
запросами на **боевом** движке (движок не перезапускался, флаги не менялись).

## Адрес и версия движка

- Адрес: боевой vLLM-движок, порт `:18020` (доступ по локальной сети, без SSH;
  адрес машины и способ доступа — вне репозитория, см. память команды проекта).
  API-ключа нет — `LlmProviders:local-qwen` в машинном конфиге живёт без ключа,
  `IsLocal` определяется по наличию `AnthropicBaseUrl`.
- Движок: **vLLM 0.34.0** (`GET /version`), `system_fingerprint: vllm-0.34.0-tp2-6b3aa384`
  — tensor parallel 2 (две RTX 3090).
- Served-модели (`GET /v1/models`): `qwen3.8-27b`, `qwen3.8-flash-500k`, `qwen4-35b-a3b`,
  `max_model_len=524288`.
- Прочие маршруты: `/v1/messages`, `/v1/messages/count_tokens`, `/v1/responses`,
  `/v1/responses/{response_id}`, `/v1/responses/{response_id}/cancel`,
  `/v1/completions`, `/v1/chat/completions` (+ `/batch`), `/v1/models`, `/version`,
  `/invocations`, `/generative_scoring`, `/detokenize`, `/tokenize`, `/health`,
  `/metrics`, `/ping`, `/v1/decisions`, `/v1/systemone`, `/is_scaling_elastic_ep`,
  `/kv_event_sources`, `/load`, `/scale_elastic_ep` — полный список из
  `GET /openapi.json` от 2026-12-09 (23 пути, сверено с живым движком).

## Флаги движка

Сняты 2026-12-09 с живого контейнера: docker-контейнер **`vllm-prod`**,
образ **`ab-vllm:0.34.0-q4head-lk`**, порт `0.0.0.0:18020→8000`; командная строка из
`/proc/1/cmdline` (и `docker inspect .Config.Cmd` — совпадают). Способ доступа
к машине движка (SSH-алиас, ключ) — вне репозитория, см. память команды проекта.

Ключевое:

- **`--enable-auto-tool-choice`** — стоит.
- **`--tool-call-parser qwen3_coder`** — точное значение; парсит и `auto`, и `named`
  на обоих протоколах.
- **`--reasoning-parser qwen3`** — стоит, но thinking в ответах нет: серверный дефолт
  `--default-chat-template-kwargs {"enable_thinking": false}` гасит его у источника.
- `--chat-template /model/chat_template.agents.jinja` — кастомный шаблон (bind ro).
- **Anthropic-эндпоинт ПАТЧЕННЫЙ:** bind-mount двух файлов поверх ванильного vLLM —
  `patch/protocol.py` и `patch/serving.py` в `vllm/entrypoints/anthropic/` (ro).
  Фактура спайка — поведение патченной сборки, не ванильного 0.34.0.
  Патчи надо читать перед кодом транслятора (Ф2+).
- `--enable-prompt-tokens-details` — поэтому в OpenAI usage есть `prompt_tokens_details`.
- Ресурс: `--tensor-parallel-size 2`, `--kv-cache-dtype fp8`, `--kv-offloading-size 64`,
  спекулятивный декод MTP (`num_speculative_tokens 3`), `--max-num-seqs 12`,
  `--gpu-memory-utilization 0.955`.
- **Модель на диске одна** — папка весов `Qwen4-35B-A3B-SM86-Fast-mtp1207`
  (Qwen4-35B-A3B); три served-имени (`qwen3.8-27b`, `qwen3.8-flash-500k`, `qwen4-35b-a3b`) —
  алиасы одной и той же весовки.

## Usage: где лежит

| Протокол | stream=false | stream=true |
|---|---|---|
| Anthropic `/v1/messages` | `usage` в корне ответа: `{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}` | `message_start` несёт usage с `output_tokens: 0` (только input), **итоговый usage — в `message_delta`**: `{input_tokens, output_tokens, cache_*}` |
| OpenAI `/v1/chat/completions` | `usage` в корне: `{prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details{cached_tokens, created_cache_tokens, multimodal_tokens}, completion_tokens_details{reasoning_tokens}}` | **usage — в отдельном финальном чанке с `choices: []`** только при `stream_options: {"include_usage": true}`; после него идёт `data: [DONE]` |

Замер на обоих протоколах: 197 input / 29 output — числа совпадают между протоколами
на одном запросе.

## Выводы спайка

1. **`/v1/messages` с tools в vLLM 0.34.0 работает.** Стоп-условие не сработало:
   4 комбинации (messages/completions × stream/non-stream) с tools — все HTTP 200
   с корректным tool-блоком и usage; повторено с `tool_choice` auto и named.
2. **Anthropic-протокол полный:** `stop_reason: "tool_use"`, блоки
   `{type: tool_use, id, name, input}`; в стриме аргументы едут кусками
   `input_json_delta` в `content_block_delta` (index 0), `content_block_start`
   несёт пустой `input: {}`. `id` имеют формат `chatcmpl-tool-…`, а не Anthropic-овский
   `toolu_…` — на поля протокола не влияет, но коду формат id полагать нельзя.
3. **OpenAI-протокол:** `arguments` — JSON-строка; в стриме — `{index, function:{name}}`
   в первом tool-чанке, аргументы кусками по `index`. **Грабля: `tool_choice` named
   даёт `finish_reason: "stop"` вместо `"tool_calls"`** (и в non-stream, и в стриме) —
   код, который верит только `finish_reason`, потеряет вызов инструмента при named.
   Фикстура: `chat-completions-named-tool-choice.json` (tool_calls есть,
   finish_reason=stop). У Anthropic аналогичного расхождения нет
   (`stop_reason: tool_use` в обоих режимах).
4. **Параллельные tool_calls работают:** запрос с двумя tools и просьбой вызвать оба
   вернул ОДИН ответ с ДВУМЯ блоками `tool_use` (`get_time` + `get_date`),
   `stop_reason: tool_use`; формат аргументов корректный. Фикстура:
   `messages-parallel-tool-calls.json` (non-stream, снята живьём 2026-12-09).
5. **Thinking не приходит без effort:** в запросах не слался `output_config`/effort —
   `reasoning: null` у OpenAI, thinking-блока у Anthropic нет, content чистый.
   Причина шире отсутствия effort: серверный дефолт
   `--default-chat-template-kwargs {"enable_thinking": false}` гасит thinking у источника;
   прокси thinking-strip (:18021) при прямом доступе к :18020 не участвует.
6. **Фактура снята на ПАТЧЕННОЙ сборке:** Anthropic-эндпоинт контейнера — ванильный
   vLLM 0.34.0 плюс локальные `patch/protocol.py`/`patch/serving.py` (bind ro). Код
   транслятора/клиента (Ф2+) строить на этой фактуре можно, но при разборе расхождений
   с ванильным vLLM первым делом читать патчи в каталоге `patch/` на движке.

## llama-server

llama-server: не входит в Engines первой версии.

## Файлы

- `messages-tools-stream.sse` — сырой SSE `/v1/messages`, `stream=true`,
  `tool_choice auto`, один tool `get_time` (снят 2026-12-09).
- `chat-completions-tools-stream.sse` — сырой SSE `/v1/chat/completions`,
  `stream=true`, `tool_choice auto`, `stream_options.include_usage=true`,
  один tool `get_time` (снят 2026-12-09).
- `chat-completions-named-tool-choice.json` — сырой non-stream ответ
  `/v1/chat/completions` при `tool_choice` named (`get_time`): грабля —
  `finish_reason: "stop"` при наличии `tool_calls` (снят живьём 2026-12-09;
  запрос: `qwen3.8-27b`, tools=[get_time{tz}], prompt «Какое сейчас время
  в Europe/Moscow? Вызови инструмент.», `stream=false`).
- `messages-parallel-tool-calls.json` — сырой non-stream ответ `/v1/messages`
  с двумя tools (`get_time`, `get_date`) и просьбой вызвать оба: два блока
  `tool_use`, `stop_reason: tool_use` (снят живьём 2026-12-09; запрос:
  `qwen3.8-27b`, `max_tokens=1024`, `tool_choice auto`, prompt «Сейчас которое
  время в Europe/Moscow и какое сегодня число? Вызови оба инструмента: get_time
  и get_date.»).

## Фикстуры reasoning (шаг S3, 09.12.2026)

Сняты живьём с того же боевого движка (адрес и способ доступа — выше и в памяти
команды проекта; API-ключа нет). Запрос в обоих случаях: `qwen3.8-27b`,
`reasoning_effort: "medium"`, `max_tokens=1024`, prompt «Сколько будет 17 * 23?
Ответь кратко, но подумай beforehand.». Движок отдаёт размышление полем
`reasoning` (OpenAI-путь): в стриме — `delta.reasoning` по чанкам, в нестриме —
`message.reasoning` целиком; `completion_tokens_details.reasoning_tokens` > 0.

- `chat-completions-reasoning-stream.sse` — сырой SSE `/v1/chat/completions`,
  `stream=true`, `reasoning_effort=medium`, `stream_options.include_usage=true`
  (снят 09.12.2026). Формат чанков: `{"choices":[{"index":0,"delta":{"reasoning":"…"},
  "finish_reason":null,"token_ids":null}]}` — размышление кусками в `delta.reasoning`,
  затем контент в `delta.content`, финальный чанк `choices: []` с usage, затем
  `data: [DONE]`.
- `chat-completions-reasoning.json` — сырой non-stream ответ `/v1/chat/completions`,
  `stream=false`, `reasoning_effort=medium` (снят 09.12.2026).
  `choices[0].message.reasoning` — строка размышления, `message.content` — чистый
  ответ, `usage.completion_tokens_details.reasoning_tokens` > 0.

Способ снятия (curl, 09.12.2026):

```bash
# нестрим
curl -s http://<хост>:18020/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"qwen3.8-27b","stream":false,"reasoning_effort":"medium","max_tokens":1024,
       "messages":[{"role":"user","content":"Сколько будет 17 * 23? Ответь кратко, но подумай beforehand."}]}' \
  -o chat-completions-reasoning.json

# стрим
curl -s -N http://<хост>:18020/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"qwen3.8-27b","stream":true,"reasoning_effort":"medium",
       "stream_options":{"include_usage":true},"max_tokens":1024,
       "messages":[{"role":"user","content":"Сколько будет 17 * 23? Ответь кратко, но подумай beforehand."}]}' \
  -o chat-completions-reasoning-stream.sse
```
