#!/usr/bin/env python3
# coding: utf-8
"""Предгейт: собирать и гонять только затронутое (fail-closed).

Проверки предгейта «build» и «быстрые тесты» раньше собирали и гоняли всё решение
(backend/ClaudeHomeServer.slnx). Разрез предгейта v2 предполагал затронутое
(docs/research/pregate-v2-cut-2026-10.md): правка одного вертикального проекта
собирает и гоняет только его замыкание. Финальный полный прогон остаётся за CI —
здесь ускоряется только итерация.

Подкоманды:
  slnx <slnx> <out>   — сформировать <out> (.slnx) со списком затронутых проектов;
  build <slnx> <out>  — сформировать <out> и запустить `dotnet build <out> -v q
                        -clp:ErrorsOnly`; код выхода — код сборки;
  fast <slnx> <out> [--split …] [--filter …] [--results …]
                     — сформировать <out> и передать его в scripts/test-shards.py
                       --run-fast с теми же --split (отфильтрованным по затронутым),
                       --filter, --results; Env наследуется от предгейта.

Список затронутых проектов даёт scripts/tests-affected.sh --projects (режим В2-D).
Рядом с <out> дополнительно пишется explain.json — вывод того же селектора с флагом
--explain (JSON: base, fallback, projects с причинами отбора). Его читает
TaskPregateService и показывает в карточке шага, почему отобрано затронутое
(В2-G1). Не удалось получить вывод — файл не пишется: карточка тогда покажет
«объяснение отбора недоступно», а не враньё прошлого прогона.
Фолбэк «весь исходный slnx» — побайтовая копия источника, не урезанный список;
причина печатается одной строкой в stdout:
  * маппер вернул код ≠ 0 или не дал проектов;
  * вывод маппера пуст при наличии правок в backend/;
  * в списке изменений есть *.slnx, backend/Directory.Build.*,
    backend/Directory.Packages.props, global.json, nuget.config, любой файл
    backend/ClaudeHomeServer.Core/ (контракты Core — их замыкание это почти всё
    решение);
  * список изменений пуст (сужать нечего — значит не знаем).

Запись <out> — через временный файл и os.replace: оборванный прогон не оставляет
полуфайл, который следующий прогон подхватил бы как свой. Два предгейта в одном
дереве исключает замок дерева PregateService — здесь его не дублируем.

Команда маппера переопределяется CCS_AFFECTED_MAPPER: самотест
scripts/test_pregate_affected.py зовёт настоящий маппер в фиктивном репозитории,
шов нужен только кейсам «маппер вернул код ≠ 0» и «маппер вернул пусто».
"""
import argparse
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
MAPPER_ENV = "CCS_AFFECTED_MAPPER"
DEFAULT_MAPPER = os.path.join(HERE, "tests-affected.sh")
TEST_SHARDS = os.path.join(HERE, "test-shards.py")

# Общие конфиги сборки и решения: правка любого из них влияет за пределы одного проекта
GLOBAL_CONFIG_NAMES = ("global.json", "nuget.config")
CORE_DIR = "backend/ClaudeHomeServer.Core/"

# Потолок параллельных проектов MSBuild — то же значение, что TestRunService.MaxCpuCountArg
# (backend/ClaudeHomeServer.TestRuns/TestRunService.cs): голый -maxcpucount перебивает
# Directory.Build.rsp, явный ключ в командной строке перебивает его. Значение одно;
# сверка — тест PregateScriptTests в backend/ClaudeHomeServer.TestRuns.Tests.
MAX_CPU_COUNT_ARG = "-m:6"

# Машинно-читаемая строка вывода подкоманды build: какой slnx собрана (путь от корня
# дерева). PregateService по ней регистрирует отпечаток сборки (BuildFingerprintStore):
# имя берётся из вывода, а не из конфига, — скрипт сам знает, собрал ли урезанный
# affected.slnx или (фолбэк) исходный slnx, и конфиг этого не выразит.
BUILT_SLNX_MARKER = "CCS_BUILT_SLNX="


def git(*args):
    return subprocess.run(("git",) + args, capture_output=True, text=True)


def changed_files():
    """(пути от корня дерева, ошибка или None). Зеркалит base-логику tests-affected.sh:
    merge-base с master, при его отсутствии HEAD~1; затем diff и неотслеживаемые файлы."""
    base = None
    for probe in (["merge-base", "HEAD", "master"], ["rev-parse", "HEAD~1"]):
        done = git(*probe)
        if done.returncode == 0 and done.stdout.strip():
            base = done.stdout.strip()
            break
    if base is None:
        return None, "не удалось определить base (нет master и нет HEAD~1)"
    done = git("diff", "--name-only", base)
    if done.returncode != 0:
        return None, f"git diff --name-only {base} не удался"
    paths = [line for line in done.stdout.splitlines() if line.strip()]
    done = git("ls-files", "--others", "--exclude-standard")
    if done.returncode != 0:
        return None, "git ls-files --others не удался"
    paths += [line for line in done.stdout.splitlines() if line.strip()]
    return paths, None


def is_global_config(path):
    """Общий конфиг сборки/решения: его правка меняет исход сборки каждого проекта."""
    if os.path.basename(path) in GLOBAL_CONFIG_NAMES:
        return True
    return bool(re.match(r"backend/Directory\.Build\.", path)) or path == "backend/Directory.Packages.props"


def fallback_reason(changed, mapper_rc, mapper_out):
    """Причина фолбэка «весь slnx» (None — сужение возможно). changed — список путей
    или None (ошибка чтения)."""
    if mapper_rc != 0:
        return f"маппер вернул код {mapper_rc}"
    if changed is None:
        return "список изменений недоступен"
    if not changed:
        return "список изменений пуст — сужать нечего"
    for path in changed:
        if path.endswith(".slnx"):
            return f"изменён файл решения {path}"
        if is_global_config(path):
            return f"изменён общий конфиг сборки/решения {path}"
        if path.startswith(CORE_DIR):
            return f"изменён Core (контракты) {path}"
    if not mapper_out.strip() and any(path.startswith("backend/") for path in changed):
        return "маппер вернул пустой список при правках в backend/"
    return None


def run_mapper():
    """(код, stdout) scripts/tests-affected.sh --projects."""
    mapper = os.environ.get(MAPPER_ENV) or DEFAULT_MAPPER
    done = subprocess.run((mapper, "--projects"), capture_output=True, text=True)
    return done.returncode, done.stdout


def run_explain():
    """(код, stdout) scripts/tests-affected.sh --explain: тот же селектор с причинами отбора."""
    mapper = os.environ.get(MAPPER_ENV) or DEFAULT_MAPPER
    done = subprocess.run((mapper, "--explain"), capture_output=True, text=True)
    return done.returncode, done.stdout


# Имя файла объяснения отбора рядом с affected.slnx (.cc-attachments/pregate/explain.json).
# Читает TaskPregateService (В2-G1): путь через dirname(out_path)
EXPLAIN_NAME = "explain.json"


def write_explain(out_path):
    """Объяснение отбора рядом с <out>: вывод селектора --explain атомарно (временный файл
    и os.replace — тот же atomic_write). Селектор не удался или вернул пустоту — файл не
    пишем: TaskPregateService тогда покажет «объяснение отбора недоступно», а не враньё
    прошлого прогона."""
    rc, out = run_explain()
    if rc != 0 or not out.strip():
        return
    explain_path = os.path.join(os.path.dirname(os.path.abspath(out_path)), EXPLAIN_NAME)
    atomic_write(explain_path, out.encode("utf-8"))


def atomic_write(out_path, data):
    """Записать <out> атомарно: временный файл в том же каталоге и os.replace.
    Оборванный прогон не оставляет полуфайл, который следующий прогон подхватил бы как свой."""
    out_dir = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(out_dir, exist_ok=True)
    handle, tmp = tempfile.mkstemp(dir=out_dir, prefix=".affected-", suffix=".tmp")
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
        os.replace(tmp, out_path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def slnx_text(projects, out_path):
    """<Solution> со списком затронутых проектов. Пути — относительно каталога <out>:
    slnx читается относительно своего расположения, а лежит он в .cc-attachments/pregate/."""
    out_dir = os.path.dirname(os.path.abspath(out_path))
    lines = ["<Solution>"]
    for project in projects:
        rel = os.path.relpath(os.path.abspath(project), out_dir).replace(os.sep, "/")
        lines.append(f'  <Project Path="{rel}" />')
    lines.append("</Solution>")
    return ("\n".join(lines) + "\n").encode("utf-8")


def prepare(slnx_path, out_path):
    """Сформировать <out>: затронутое или побайтовую копию источника (фолбэк).
    Возвращает (фолбэк, затронутые проекты от корня дерева)."""
    write_explain(out_path)
    changed, _ = changed_files()
    mapper_rc, mapper_out = run_mapper()
    reason = fallback_reason(changed, mapper_rc, mapper_out)
    if reason is None and not mapper_out.strip():
        reason = "маппер не дал проектов — сужать нечем"
    if reason is not None:
        print(f"фолбэк: {reason}")
        with open(slnx_path, "rb") as source:
            atomic_write(out_path, source.read())
        return True, []
    projects = [line.strip() for line in mapper_out.splitlines() if line.strip()]
    print(f"затронуто проектов: {len(projects)}")
    atomic_write(out_path, slnx_text(projects, out_path))
    return False, projects


def cmd_build(slnx_path, out_path):
    fallback, _ = prepare(slnx_path, out_path)
    # В фолбэке <out> — копия источника с путями относительно backend/: собирать нужно
    # источник, а не копию (пути копии разрешились бы относительно .cc-attachments/pregate/)
    target = slnx_path if fallback else out_path
    # Маркер печатается ДО сборки: PregateService снимает отпечаток до старта процесса,
    # а регистрирует его только при успешном коде выхода — строка нужна в любом исходе
    print(f"{BUILT_SLNX_MARKER}{target}")
    env = dict(os.environ)
    env["DOTNET_CLI_UI_LANGUAGE"] = "en"
    env["DOTNET_NOLOGO"] = "1"
    return subprocess.call(("dotnet", "build", target, MAX_CPU_COUNT_ARG, "-v", "q",
                            "-clp:ErrorsOnly"), env=env)


def filter_split(split_text, projects):
    """Из --split — только записи, чей каталог есть в затронутом наборе. Проект вне
    набора test-shards запускает с --no-build, а его не собирала проверка build
    (она собирает затронутое): оставленная запись гоняла бы тесты старым бинарником."""
    kept = []
    for item in (part for part in split_text.split(",") if part):
        path = item.rpartition("=")[0]
        if any(project.startswith(path + "/") for project in projects):
            kept.append(item)
    return ",".join(kept)


def filter_split_args(extra, projects):
    """Список аргументов test-shards с --split, отфильтрованным по затронутому."""
    out = []
    index = 0
    while index < len(extra):
        arg = extra[index]
        if arg == "--split" and index + 1 < len(extra):
            out += ["--split", filter_split(extra[index + 1], projects)]
            index += 2
        else:
            out.append(arg)
            index += 1
    return out


# Без опций fast должен оставаться быстрым. Совпадение с Pregate:Checks проверяет тест.
FAST_DEFAULTS = {
    "--filter": "Category!=Host&Category!=Slow&Category!=Integration&Category!=Node&Category!=Bench",
    "--split": "backend/ClaudeHomeServer.Tests=3,backend/ClaudeHomeServer.Llm.Tests=2",
}


def cmd_fast(slnx_path, out_path, extra):
    fallback, projects = prepare(slnx_path, out_path)
    # Нормализуем и --split=… до сужения списка: чужой проект нельзя запускать с --no-build.
    extra = [part for arg in extra for part in (arg.split("=", 1) if arg.startswith("--split=") else [arg])]
    for option, value in FAST_DEFAULTS.items():
        if not any(arg == option or arg.startswith(option + "=") for arg in extra):
            extra.extend([option, value])
    # В фолбэке цель — источник (весь набор): --split не фильтруем, он и так весь в деле
    target = slnx_path if fallback else out_path
    if not fallback:
        extra = filter_split_args(extra, projects)
    argv = [sys.executable, "-I", TEST_SHARDS, "--run-fast", target] + extra
    return subprocess.call(argv)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Предгейт: slnx затронутого, его сборка и Fast")
    sub = ap.add_subparsers(dest="command", required=True)
    for name in ("slnx", "build", "fast"):
        parser = sub.add_parser(name)
        parser.add_argument("slnx", help="путь к исходному slnx (от корня дерева)")
        parser.add_argument("out", help="путь к формируемому slnx (например .cc-attachments/pregate/affected.slnx)")
        if name == "fast":
            parser.add_argument("extra", nargs=argparse.REMAINDER,
                                help="аргументы для test-shards.py --run-fast (--split, --filter, --results)")
    args = ap.parse_args(argv)
    if args.command == "slnx":
        prepare(args.slnx, args.out)
        return 0
    if args.command == "build":
        return cmd_build(args.slnx, args.out)
    return cmd_fast(args.slnx, args.out, args.extra)


if __name__ == "__main__":
    sys.exit(main())