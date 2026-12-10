# Аудиостек local-media на машине с ComfyUI

Решение и его причины — [ADR-020](../../../docs/adr/ADR-020-local-media-audio.md), инструменты
и время — [local-media.md](../../../docs/features/local-media.md), раздел «Аудио».

## Что где живёт

| Что | Где |
|---|---|
| Музыка по тексту (ACE-Step 1.5 XL, YuE2, MiniMax Music 3) | нативные ноды ComfyUI 0.37, веса в `~/ai-data/comfy-models` |
| Узел очереди для остальных моделей | `ccs_audio_worker/` → копия в `~/ai-data/audio-workers/ccs` → симлинк в `ComfyUI-h3/custom_nodes/` |
| Воркеры (один процесс на задачу) | `workers/worker_*.py`, общий код — `workers/ccs_common.py` |
| venv и код моделей | `~/ai-data/audio-workers/<семейство>` |
| Веса вне HF-кэша | `~/ai-data/audio-models` (Qwen3-TTS, Chatterbox, стемы, ACE-Step) |
| Машинный конфиг семейств | `~/ai-data/audio-workers/workers.json` (пишет `install.sh`) |

Узел `CcsAudioWorker` ставится в общую очередь ComfyUI, как шлагбаум транскрибации:
выгружает модели ComfyUI, запускает воркер в его venv и ждёт. Процесс вышел — видеопамять
свободна. Так у GPU1 одна очередь на картинки, видео, транскрибацию и аудио.

У семейства с `vram_mb` в `workers.json` узел освобождает только этот бюджет плюс 1,5 ГБ запаса
(модели ComfyUI частично уходят в ОЗУ, а не собираются заново), при OOM воркера — один повтор
с полной выгрузкой. Бюджет — пик `vram_peak_mb` воркера из статистики задачи с округлением вверх.

Этого мало без флага ComfyUI `--cache-ram 5 20` в `ExecStart` юнита `comfyui-h3`: по умолчанию порог
неактивного кэша — 100 % ОЗУ, и результаты прошлой задачи (модели, выход энкодера) выбрасываются
всегда, как только завершилась следующая. С флагом они живут, пока свободно ≥ 20 ГБ ОЗУ. Замер
2026-10-08 (машина «видео», 52 ГБ ОЗУ в WSL): картинка после TTS 27–28 с → 23,7 с; видео H3 не
выигрывает — оно занимает 22,5 ГБ из 24 и всё равно частично выгружается.

## Прогресс

Воркер с естественными шагами печатает `CCS_PROGRESS {"step": N, "total": M}` (`emit_progress` из
`ccs_common.py`), узел держит последнюю строку и из потока задачи двигает `ProgressBar` ComfyUI —
по сокету уходит `{"type": "progress", "data": {"value": N, "max": M, "prompt_id": ..., "node": ...}}`.
Строки прогресса в лог узла и хвост исключения не попадают. Воркер без них работает как раньше:
сообщений `progress` нет, у бэкенда остаётся «нет оценки».

| Воркер | Шаг |
|---|---|
| `tts_moss`, `tts_chatterbox` | кусок текста (по предложениям, 400 и 300 знаков) |
| `upsample` (AudioSR) | кусок звука по 20 с |
| `transcribe` | секунда звука, дошедшая до распознавания (генератор сегментов faster-whisper) |
| `rvc_train` | эпоха обучения из строки Applio `<имя> \| epoch=N \| step=M \| <время>`; до обучения (подготовка, извлечение признаков) шагов нет |

Без шагов: `tts`/`voice_clone` (Qwen3-TTS озвучивает все куски одним пакетом), `separate` и `master`
(один вызов библиотеки), `voice_convert` (скрипты Seed-VC), `rvc_convert`, `denoise`,
`audio_to_midi`, `music_edit`, `transcribe_diarize`.

Проверка без GPU: `python3 deploy/comfyui/audio/test_progress.py` (узел с заглушками ComfyUI и
настоящим процессом воркера). На узле: подписаться на `ws://127.0.0.1:8188/ws?clientId=<id>`, поставить
с тем же `clientId` озвучку MOSS на 3–4 абзаца и увидеть `progress` с `max` = числу кусков и `value`
до `max` перед `executed`; у `tts` (Qwen3-TTS) сообщений `progress` быть не должно.

## Установка

```bash
./install.sh                     # окружения, веса, workers.json, симлинк узла
./install.sh --link-only         # после выкатки новой версии: только узел, воркеры и workers.json
```

Узел и воркеры копируются в `~/ai-data/audio-workers/ccs`, и ComfyUI ссылается на копию, а не на
рабочее дерево git: иначе `checkout` другой ветки или удаление worktree ломает аудио. Правка узла
вступает в силу после рестарта `comfyui-h3` (при пустой очереди), правка воркеров — сразу.

Потом вручную:

1. Веса музыки для ComfyUI (Comfy-Org, repackaged) в `~/ai-data/comfy-models`:
   `diffusion_models/acestep_v1.5_xl_sft_bf16`, `text_encoders/qwen_{0.6b,4b}_ace15`,
   `vae/ace_1.5_vae`, `checkpoints/yue2_3b_int8_convrot`, `audio_encoders/sheetsage2_bf16`,
   `diffusion_models/minimax_music3_dit_fp16`, `text_encoders/minimax_music3_text_encoder_pruned_int8_convrot`,
   `vae/minimax_music3_dav`. Каталоги `checkpoints` и `audio_encoders` добавить в
   `extra_model_paths.yaml` (секция `h3data`).
2. Рестарт `comfyui-h3` — **только при пустой очереди** (`curl :8188/queue`).
3. В `appsettings.Local.json` бэкенда — `"LocalMedia": { "AudioEnabled": true }`.

## Ручные модели картинок: Ideogram 4.6 NF4 и BEN3

Не ставятся `install.sh` (условия HF у Ideogram принимает человек) и **затираются** его повторным запуском — после
`install.sh` слить семейства заново. Код и веса — из A/B b38422c7 на Video. Порядок: сначала узел и воркеры, потом
семейства (`--link-only` переписывает `workers.json`):

```bash
./install.sh --link-only
A=~/video-ab-b38422c7; W=~/ai-data/audio-workers/ccs/workers
cat > /tmp/image-families.json <<JSON
{"families": {
 "ideogram": {"python": "$A/ideogram/.venv/bin/python", "script": "$W/worker_ideogram.py", "vram_mb": 15000,
   "env": {"IDEOGRAM_SRC": "$A/ideogram/repeat-01/src", "IDEOGRAM_WEIGHTS": "$A/ideogram/weights"}},
 "ben3": {"python": "$A/ben3/.venv/bin/python", "script": "$W/worker_ben3.py", "cpu": true,
   "env": {"BEN3_WEIGHTS": "$A/ben3/weights/ben3.onnx"}}
}}
JSON
python3 merge_workers.py ~/ai-data/audio-workers/workers.json /tmp/image-families.json
```

`IDEOGRAM_SRC` — патченный рантайм (`loader.diff`: NF4 на `meta`, `assign=True`), не обычный checkpoint ComfyUI.
Без файла некоммерческой лицензии рядом с весами воркер отказывает. Новые операции узла видны после рестарта
`comfyui-h3` при пустой очереди; затем тумблеры `LocalMedia:IdeogramNf4Enabled` / `Ben3Enabled` на бэкенде.

## Грабли

- **Скачивание весов — только при установке.** Узел запускает воркеры с `HF_HUB_OFFLINE=1`:
  докачка внутри задачи держала бы всю очередь GPU (на замере — 10 минут на одном BigVGAN).
- **`HF_HUB_DISABLE_XET=1` при загрузке через прокси**: xet-клиент HF не видит `HTTPS_PROXY`.
- **Applio**: `assets/config.json` создаёт только его интерфейс; без файла `extract_model`
  падает, а ошибка теряется в `os._exit` — модель `.pth` молча не сохраняется.
- **Seed-VC и Chatterbox** импортируют `pkg_resources` — нужен `setuptools<81`.
- **audio-separator**: лишние `demucs*.th` (v1) в каталоге моделей ломают HTDemucs
  («Duplicate pre-trained model exist for signature demucs»).
- **Qwen3-TTS клон**: расшифровка образца обязана совпадать с записью слово в слово, иначе
  модель «договаривает» и выдаёт кашу (CER 77 % против 0,7 %). Без `reference_text` воркер
  распознаёт образец сам и режет его по границе слова до 15 с.
- **Замеры и ручные прогоны** запускать отдельным юнитом `systemd-run --user`, а не из
  шелла агента: `ccs-agents.slice` ограничен по памяти, обучение RVC (≈7 ГБ RSS) плюс сборка
  дали OOM-убийство сессии.

## Сеть

Трафик пользователя по `ip rule` идёт в туннель (таблица 2022): 3 МБ/с на поток и почти ноль
на параллели. Правило `from 192.168.7.83 lookup main` пускает соединения с адресом `br0`
напрямую (≈9 МБ/с, потолок линии). Для больших загрузок: `curl --interface br0` или локальный
CONNECT-прокси с этим исходным адресом (`HTTPS_PROXY=http://127.0.0.1:18888`).

## Эффекты по тексту и звук по видео (Ш4)

Ставит `install_sfx_v2a.sh` (подкоманды `nodes`, `moss`, `link`; описание — в шапке скрипта).

- **Foley XL / XXL и MMAudio** — ноды ComfyUI (`ComfyUI-HunyuanVideo-Foley`, `ComfyUI-MMAudio`) в прод-venv. Ставятся
  только если pip не меняет ни одного существующего пакета (`pip freeze` до/после, констрейнты = всё установленное);
  иначе отказ, и модель живёт семейством воркера. 13.11.2026 встали 28 новых пакетов, существующие не тронуты.
  Откат — `~/ComfyUI-h3/rollback-sfx-v2a.sh` + рестарт `comfyui-h3` при пустой очереди.
- **MOSS-SFX** — семейство `sfx_moss` (свой venv с пинами автора, `moss-sfx-requirements.txt`), операция узла `sfx_moss`.
  `TORCHDYNAMO_DISABLE=1` в окружении семейства обязателен: одноразовый процесс иначе тратит ~70 с на компиляцию inductor
  (клип 5 с: 44 с вместо 110 с).
- **Потолок громкости.** MOSS-SFX (+1,1 dBFS) и MMAudio по тексту (+0,7 dBFS) перегружают звук. MOSS ограничивается в
  воркере, Foley и MMAudio — узлом `CcsTruePeakLimit` перед `SaveAudio`; оба используют `ccs_common.limit_true_peak`
  (true peak ≤ −1 dBFS, тест `test_limiter.py`).
- **Арбитр GPU.** При `ARBITER_MODE=exclusive` (так на Video сейчас) любая задача ComfyUI уводит дежурную LLM. В режиме
  `shared` маркеры по умолчанию (`h3,minimax,video,fasth3,whisper`) ловят только графы с `LoadVideo`; для эффектов
  по тексту добавьте `sfx_moss,MMAudioSampler` в `ARBITER_HEAVY_MARKERS`. Тяжёлыми для очереди CCS помечены MOSS-SFX
  и Foley XXL (`HeavyOps` каталога).
- **Холодный старт.** Первая загрузка модели с диска даёт разброс: Foley XXL 5 с — 152 с холодно, 27 с при прогретом кэше;
  Foley XL 10 с — 35–52 с (130 с после смены модели). ETA в `LocalMediaService.Audio` рассчитаны на прогретый случай.
