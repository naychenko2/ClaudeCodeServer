"""Ideogram 4.6 Dev NF4 — генерация и правка по одной картинке, локально (op image_ideogram).

Только ручной выбор в «Картинках»: «Авто» её не берёт. Рантайм — официальный ideogram4.6
с правкой загрузчика NF4 (параметры трансформера на meta, затем assign=True; без неё код
автора строит полноразмерный трансформер до замены слоёв и давит на ОЗУ). Путь к
патченному рантайму — IDEOGRAM_SRC, к весам — IDEOGRAM_WEIGHTS (из workers.json).

Сеть не нужна и не используется: Magic Prompt (OpenRouter) и модерация Hive в пайплайне
не вызываются, ключи к ним из окружения убираются. Веса не скачиваются (HF_HUB_OFFLINE=1):
условия HF принимает человек при установке. Лицензия некоммерческая — без её файла рядом
с весами воркер отказывает (ccs_error=license), а не работает «молча».

params: prompt (обязателен), seed, width/height (только генерация; кратно 16, до 768).
inputs: генерация — пусто, правка — ровно одна картинка.
"""
import os
import sys

from ccs_common import fail, load_job

LICENSE_FILE = os.path.join("model_licenses", "LICENSE-IDEOGRAM-4-6-NON-COMMERCIAL")
NF4_LAYERS = 178
MAX_SIDE = 768  # проверенный профиль: 768×768, 12 шагов V4_6_TURBO_12
GRID = 32       # шаг сетки референса ae_scale_factor·reference_patch_size; кратен и выходной (16)


def refuse(code, message):
    print(f"ОШИБКА: {message}", flush=True)
    print('CCS_RESULT {"error": "%s"}' % code, flush=True)
    sys.exit(2)


def verify(pipe, bnb):
    """Те же проверки, что в контрольном прогоне: ни одного meta, все NF4-слои на CUDA."""
    parts = (pipe.conditional_transformer, pipe.text_encoder, pipe.autoencoder)
    for mod in parts:
        bad = [k for k, v in (*mod.named_parameters(), *mod.named_buffers()) if v.is_meta]
        if bad:
            refuse("load", f"{type(mod).__name__}: остались meta-тензоры {bad[:5]}")
    layers = [m for m in parts[0].modules() if isinstance(m, bnb.nn.Linear4bit)]
    if len(layers) != NF4_LAYERS:
        refuse("load", f"ожидались {NF4_LAYERS} слоёв NF4, найдено {len(layers)}")
    for n, m in enumerate(layers):
        qs = m.weight.quant_state
        if m.weight.device.type != "cuda" or qs is None or qs.quant_type != "nf4":
            refuse("load", f"слой {n} не материализован в NF4 на CUDA")
    return len(layers)


def fit(image):
    """Правка: исходник вписывается в 768 по большей стороне, стороны кратны сетке."""
    w, h = image.size
    scale = min(1.0, MAX_SIDE / max(w, h))
    nw = max(GRID, int(w * scale) // GRID * GRID)
    nh = max(GRID, int(h * scale) // GRID * GRID)
    return image if (nw, nh) == (w, h) else image.resize((nw, nh), resample=3)  # LANCZOS


def main():
    job = load_job()
    for key in ("OPENROUTER_API_KEY", "HIVE_API_KEY", "HIVE_TEXT_API_KEY", "HIVE_VISUAL_API_KEY"):
        os.environ.pop(key, None)
    src = os.environ.get("IDEOGRAM_SRC", "")
    weights = os.environ.get("IDEOGRAM_WEIGHTS", "")
    if not src or not os.path.isdir(src) or not weights or not os.path.isdir(weights):
        refuse("not_installed", "Ideogram NF4 не установлен: нет рантайма или весов (IDEOGRAM_SRC, IDEOGRAM_WEIGHTS)")
    if not os.path.isfile(os.path.join(weights, LICENSE_FILE)):
        refuse("license", "нет файла некоммерческой лицензии Ideogram 4.6 рядом с весами")

    prompt = job.text("prompt", max_len=4000)
    seed = int(job.num("seed", 0, 0, 2**31 - 1, cast=int))
    edit = len(job.inputs) > 0
    if len(job.inputs) > 1:
        fail("правка Ideogram — ровно по одной картинке")
    if edit:
        width = height = None
    else:
        width = int(job.num("width", MAX_SIDE, 256, MAX_SIDE, cast=int))
        height = int(job.num("height", MAX_SIDE, 256, MAX_SIDE, cast=int))
        if width % 16 or height % 16:
            fail("width и height кратны 16")

    sys.path.insert(0, src)
    import torch
    import bitsandbytes as bnb
    from PIL import Image, ImageOps
    from ideogram4 import Ideogram4_6Pipeline, Ideogram4_6PipelineConfig, PRESETS_4_6

    refs = [[]]
    if edit:
        with Image.open(job.input(0, "исходник")) as im:
            ref = fit(ImageOps.exif_transpose(im).convert("RGB"))
        width, height = ref.size
        refs = [[ref]]

    pipe = Ideogram4_6Pipeline.from_pretrained(
        config=Ideogram4_6PipelineConfig(weights_repo=weights), device="cuda", dtype=torch.bfloat16)
    job.stats["nf4_cuda_layers"] = verify(pipe, bnb)
    job.lap("load")

    preset = PRESETS_4_6["V4_6_TURBO_12"]
    image = pipe(prompt, reference_images=refs, height=height, width=width, num_steps=preset.num_steps,
                 mu=preset.mu, std=preset.std, alpha=preset.alpha, seed=seed, snapback=True)[0]
    job.lap("generate")
    path = job.out("ideogram.png")
    image.save(path)
    job.stats["size"] = [image.width, image.height]
    job.done()


if __name__ == "__main__":
    main()
