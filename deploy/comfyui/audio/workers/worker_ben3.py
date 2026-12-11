"""BEN3 — убрать фон на CPU (op remove_bg_ben3), PNG с альфой.

Ручной вариант «Убрать фон» в «Картинках»: штатную кнопку и умолчание не заменяет.
Модель — проверенный ONNX (вход 1024×1024, три маски с баллами); берётся маска
с максимальным баллом и растягивается до размера исходника, цвета исходника не трогаются.
Видеокарта не нужна: семейство в workers.json помечено cpu, узел не выгружает VRAM.
Путь к весам — BEN3_WEIGHTS (из workers.json); без файла — ccs_error=not_installed.

inputs: ровно одна картинка. params не нужны.
"""
import os
import sys

from ccs_common import fail, load_job

SIDE = 1024


def main():
    job = load_job()
    weights = os.environ.get("BEN3_WEIGHTS", "")
    if not weights or not os.path.isfile(weights):
        print("ОШИБКА: BEN3 не установлен: нет весов ONNX (BEN3_WEIGHTS)", flush=True)
        print('CCS_RESULT {"error": "not_installed"}', flush=True)
        sys.exit(2)
    if len(job.inputs) != 1:
        fail("BEN3 — ровно одна картинка")

    import cv2
    import numpy as np
    import onnxruntime as ort
    from PIL import Image, ImageOps

    opt = ort.SessionOptions()
    opt.intra_op_num_threads = int(os.environ.get("BEN3_THREADS", "4"))
    opt.inter_op_num_threads = 1
    sess = ort.InferenceSession(weights, opt, providers=["CPUExecutionProvider"])
    if sess.get_inputs()[0].shape[1:] != [3, SIDE, SIDE]:
        fail("неожиданный вход модели BEN3")
    job.lap("load")

    with Image.open(job.input(0, "исходник")) as im:
        image = ImageOps.exif_transpose(im)
        image.load()
    rgb = np.array(image.convert("RGB"))
    # Как в публичном BEN3: Lanczos, RGB 0–1, маска с максимальным баллом
    small = cv2.resize(rgb, (SIDE, SIDE), interpolation=cv2.INTER_LANCZOS4)
    tensor = np.ascontiguousarray(small.transpose(2, 0, 1)[None], dtype=np.float32) / 255
    masks, scores = sess.run(["masks", "scores"], {"images": tensor})
    if masks.shape[1] != 3 or scores.shape != (1, 3) or not np.isfinite(masks).all() or not np.isfinite(scores).all():
        fail("неверный выход BEN3")
    alpha = cv2.resize(masks[0, int(scores[0].argmax())], image.size, interpolation=cv2.INTER_LINEAR)
    result = image.convert("RGBA")
    result.putalpha(Image.fromarray(np.rint(np.clip(alpha, 0, 1) * 255).astype(np.uint8)))
    job.lap("infer")
    result.save(job.out("ben3.png"))
    job.stats["size"] = [result.width, result.height]
    job.done()


if __name__ == "__main__":
    main()
