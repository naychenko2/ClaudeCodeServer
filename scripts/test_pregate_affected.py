# coding: utf-8
"""Самотест scripts/pregate-affected.py: сужение, фолбэки, атомарная запись.

Маппер — настоящий (scripts/tests-affected.sh) в фиктивном git-репозитории: в нём
минимум проектов, который требует карта внешних владельцев маппера (десять
захардкоженных тест-проектов), плюс вертикаль под тестом с настоящим
ProjectReference. Шов CCS_AFFECTED_MAPPER — только для кейсов «маппер вернул код
≠ 0» и «маппер вернул пусто при правках backend/».

Запуск: python3 -I scripts/test_pregate_affected.py (exit 0 — зелёный).
"""
import os
import json
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "pregate-affected.py")

# Карта внешних владельцев tests-affected.sh требует эти проекты в дереве (иначе
# маппер падает с «карта внешних владельцев ссылается на несуществующий проект»)
OWNED_TESTS = (
    "ClaudeHomeServer.Tests", "ClaudeHomeServer.Personas.Tests", "ClaudeHomeServer.Guards.Tests",
    "ClaudeHomeServer.Images.Tests", "ClaudeHomeServer.Team.Tests", "ClaudeHomeServer.Tasks.Tests",
    "ClaudeHomeServer.CodeGraph.Tests", "ClaudeHomeServer.Turn.Tests",
    "ClaudeHomeServer.VideoEditor.Tests", "ClaudeHomeServer.ChatContext.Tests",
)

CSPROJ = '<Project Sdk="Microsoft.NET.Sdk" />\n'
SLNX = """<Solution>
  <Project Path="ClaudeHomeServer/ClaudeHomeServer.csproj" />
  <Project Path="ClaudeHomeServer.Tts/ClaudeHomeServer.Tts.csproj" />
  <Project Path="ClaudeHomeServer.Tts.Tests/ClaudeHomeServer.Tts.Tests.csproj" />
</Solution>
"""

# Заглушка маппера: код и вывод — из переменных окружения
STUB_MAPPER = """#!/usr/bin/env python3
import os, sys
sys.stdout.write(os.environ.get("STUB_OUT", ""))
sys.exit(int(os.environ.get("STUB_RC", "0")))
"""


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)


def make_repo(root):
    """Фиктивный репозиторий: два коммита (второй пустой), минимум backend/ с
    вертикалью Tts и её тестами. Возвращает путь к исходному slnx."""
    backend = os.path.join(root, "backend")
    for name in OWNED_TESTS:
        write(os.path.join(backend, name, name + ".csproj"), CSPROJ)
    write(os.path.join(backend, "ClaudeHomeServer.Core", "ClaudeHomeServer.Core.csproj"), CSPROJ)
    write(os.path.join(backend, "ClaudeHomeServer.Tts", "ClaudeHomeServer.Tts.csproj"), CSPROJ)
    ref = ('<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n'
           '    <ProjectReference Include="..\\ClaudeHomeServer.Tts\\ClaudeHomeServer.Tts.csproj" />\n'
           '  </ItemGroup>\n</Project>\n')
    write(os.path.join(backend, "ClaudeHomeServer.Tts.Tests", "ClaudeHomeServer.Tts.Tests.csproj"), ref)
    write(os.path.join(backend, "ClaudeHomeServer", "ClaudeHomeServer.csproj"), ref)
    slnx = os.path.join(backend, "ClaudeHomeServer.slnx")
    write(slnx, SLNX)
    write(os.path.join(backend, "ClaudeHomeServer.Tts", "Services", "TtsService.cs"), "// вертикаль Tts\n")
    # Карта ссылок: без неё MAP_TARGET у маппера пуст, а пустой массив под set -u
    # (bash < 4.4) — «unbound variable». В настоящем дереве CLAUDE.md есть всегда
    write(os.path.join(root, "CLAUDE.md"),
          "# Карта\n\n- [Tts](backend/ClaudeHomeServer.Tts/Services/TtsService.cs)\n")
    # Служебный каталог предгейта — вне git, как в настоящем дереве (.gitignore проекта):
    # иначе explain.json и affected.slnx видны селектору правками и ломают сужение
    write(os.path.join(root, ".gitignore"), ".cc-attachments/\n")
    for args in (["init", "-q"], ["config", "user.email", "test@local"], ["config", "user.name", "test"],
                 ["add", "-A"], ["commit", "-qm", "база"], ["commit", "--allow-empty", "-qm", "пустой"]):
        subprocess.run(("git",) + tuple(args), cwd=root, check=True, capture_output=True)
    return slnx


class PregateAffectedTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="pregate-affected-test-")
        self.repo = os.path.join(self.tmp, "repo")
        os.makedirs(self.repo)
        self.slnx = make_repo(self.repo)
        self.out = os.path.join(self.repo, ".cc-attachments", "pregate", "affected.slnx")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def run_script(self, command, mapper=None, stub_env=None, extra=()):
        env = dict(os.environ)
        env.pop("CCS_AFFECTED_MAPPER", None)
        if mapper:
            env["CCS_AFFECTED_MAPPER"] = mapper
        if stub_env:
            env.update(stub_env)
        return subprocess.run([sys.executable, "-I", SCRIPT, command,
                               os.path.relpath(self.slnx, self.repo),
                               os.path.relpath(self.out, self.repo), *extra],
                              cwd=self.repo, env=env, capture_output=True, text=True)

    def stub_mapper(self, rc=0, out=""):
        path = os.path.join(self.tmp, "stub-mapper.py")
        write(path, STUB_MAPPER)
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        return path, {"STUB_RC": str(rc), "STUB_OUT": out}

    def read_out(self):
        with open(self.out, "rb") as handle:
            return handle.read()

    def read_source(self):
        with open(self.slnx, "rb") as handle:
            return handle.read()

    def touch(self, rel):
        path = os.path.join(self.repo, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("// правка\n")

    # --- сужение ---

    def test_правка_вертикали_сужает_до_её_замыкания(self):
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        done = self.run_script("slnx")
        self.assertEqual(0, done.returncode, done.stderr)
        self.assertIn("затронуто проектов", done.stdout)
        text = self.read_out().decode("utf-8")
        self.assertTrue(text.startswith("<Solution>"))
        self.assertIn("ClaudeHomeServer.Tts.csproj", text)
        # замыкание: тест вертикали и монолит (он ссылается на Tts)
        self.assertIn("ClaudeHomeServer.Tts.Tests.csproj", text)
        self.assertIn("ClaudeHomeServer.csproj", text)
        # сужение: соседняя вертикаль с тестами в набор не попала
        self.assertNotIn("Llm.Tests", text)
        self.assertNotIn("ClaudeHomeServer.Llm/", text)

    def test_пути_в_slnx_относительные_каталога_выхода(self):
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        done = self.run_script("slnx")
        self.assertEqual(0, done.returncode, done.stderr)
        text = self.read_out().decode("utf-8")
        self.assertIn('../../backend/ClaudeHomeServer.Tts/ClaudeHomeServer.Tts.csproj', text)

    # --- фолбэки: выход побайтно равен источнику ---

    def assert_fallback(self, done, reason_fragment):
        self.assertEqual(0, done.returncode, done.stderr)
        self.assertIn("фолбэк", done.stdout)
        self.assertIn(reason_fragment, done.stdout)
        self.assertEqual(self.read_source(), self.read_out(),
                         "выход фолбэка обязан быть побайтовой копией исходного slnx")

    def test_правка_directory_build_targets_фолбэк(self):
        self.touch("backend/Directory.Build.targets")
        self.assert_fallback(self.run_script("slnx"), "Directory.Build.targets")

    def test_правка_core_фолбэк(self):
        self.touch("backend/ClaudeHomeServer.Core/Services/Contract.cs")
        self.assert_fallback(self.run_script("slnx"), "Core")

    def test_правка_slnx_фолбэк(self):
        with open(self.slnx, "a", encoding="utf-8") as handle:
            handle.write("<!-- правка решения -->\n")
        self.assert_fallback(self.run_script("slnx"), ".slnx")

    def test_правка_global_json_фолбэк(self):
        self.touch("global.json")
        self.assert_fallback(self.run_script("slnx"), "global.json")

    def test_пустой_список_изменений_фолбэк(self):
        # репозиторий setUp: два коммита (второй пустой), правок в рабочем дереве нет
        self.assert_fallback(self.run_script("slnx"), "пуст")

    def test_маппер_с_кодом_не_ноль_фолбэк(self):
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        mapper, env = self.stub_mapper(rc=3)
        self.assert_fallback(self.run_script("slnx", mapper=mapper, stub_env=env), "код 3")

    def test_маппер_пустой_при_правках_backend_фолбэк(self):
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        mapper, env = self.stub_mapper(rc=0, out="")
        self.assert_fallback(self.run_script("slnx", mapper=mapper, stub_env=env), "пустой список")

    # --- атомарность и перезапись ---

    def test_explain_рядом_с_out_валидный_json_с_ключами(self):
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        done = self.run_script("slnx")
        self.assertEqual(0, done.returncode, done.stderr)
        explain_path = os.path.join(os.path.dirname(self.out), "explain.json")
        self.assertTrue(os.path.exists(explain_path))
        with open(explain_path, "rb") as handle:
            data = json.loads(handle.read().decode("utf-8"))
        self.assertIn("base", data)
        self.assertIn("fallback", data)
        self.assertIn("projects", data)
        # файл вертикали → её тест (по умолчанию --explain — только *.Tests.csproj):
        # замыкание — Tts.Tests, Main без тест-зависимых дальше не идёт
        paths = [p["path"] for p in data["projects"]]
        self.assertEqual(
            sorted(paths),
            ["backend/ClaudeHomeServer.Tts.Tests/ClaudeHomeServer.Tts.Tests.csproj"])
        # причина отбора: правка в Tts по ребру graph (обратное замыкание ProjectReference)
        reasons = data["projects"][0]["reasons"]
        self.assertEqual("backend/ClaudeHomeServer.Tts/Services/New.cs", reasons[0]["file"])
        self.assertEqual("graph", reasons[0]["rule"])
        reasons = {p["path"]: p["reasons"] for p in data["projects"]}
        self.assertTrue(all(
            all("file" in r and "rule" in r for r in rs) for rs in reasons.values()),
            "у каждого проекта — причины отбора file+rule")
        # временных файлов записи не осталось
        leftovers = [name for name in os.listdir(os.path.dirname(self.out)) if name.startswith(".affected-")]
        self.assertEqual([], leftovers)

    def test_explain_селектор_упал_файл_не_пишется(self):
        # Селектор --explain от того же шва вернул код ≠ 0: файл не пишем — карточка
        # шага тогда покажет «объяснение отбора недоступно», а не враньё прошлого прогона
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        mapper, env = self.stub_mapper(rc=3)
        done = self.run_script("slnx", mapper=mapper, stub_env=env)
        self.assertEqual(0, done.returncode, done.stderr)
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(self.out), "explain.json")))

    def test_мусор_на_месте_выхода_перезаписывается_целиком(self):
        self.touch("backend/ClaudeHomeServer.Tts/Services/New.cs")
        os.makedirs(os.path.dirname(self.out), exist_ok=True)
        garbage = "Мусор предыдущего оборванного прогона".encode("utf-8") * 100
        with open(self.out, "wb") as handle:
            handle.write(garbage)
        done = self.run_script("slnx")
        self.assertEqual(0, done.returncode, done.stderr)
        data = self.read_out()
        self.assertNotEqual(garbage, data)
        self.assertTrue(data.startswith(b"<Solution>"))
        self.assertTrue(data.endswith(b"</Solution>\n"))
        self.assertNotIn("Мусор".encode("utf-8"), data)
        # временных файлов после записи не осталось
        leftovers = [name for name in os.listdir(os.path.dirname(self.out))
                     if name.startswith(".affected-")]
        self.assertEqual([], leftovers)

    # --- фильтр --split ---

    def test_фильтр_split_оставляет_только_затронутое(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("pa", SCRIPT)
        pa = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(pa)
        projects = ["backend/ClaudeHomeServer.Tests/ClaudeHomeServer.Tests.csproj",
                    "backend/ClaudeHomeServer.Tts.Tests/ClaudeHomeServer.Tts.Tests.csproj"]
        split = "backend/ClaudeHomeServer.Tests=3,backend/ClaudeHomeServer.Llm.Tests=2"
        self.assertEqual("backend/ClaudeHomeServer.Tests=3",
                         pa.filter_split(split, projects))
        self.assertEqual("", pa.filter_split(split, ["backend/ClaudeHomeServer.Tts/ClaudeHomeServer.Tts.csproj"]))

    def test_fast_без_опций_как_в_предгейте(self):
        import types
        pa = self.load_script()
        pa.subprocess = types.SimpleNamespace(call=lambda argv: argv)
        with open(os.path.join(os.path.dirname(SCRIPT), '..', 'backend', 'ClaudeHomeServer',
                               'appsettings.json'), encoding='utf-8') as f:
            checks = json.load(f)['Pregate']['Checks']
        args = checks['быстрые тесты']['Args']
        pa.prepare = lambda s, o: (True, [])
        cmd = pa.cmd_fast('src', 'out', [])
        for flag in ('--filter', '--split'):
            self.assertIn(flag, cmd)
            self.assertEqual(args[args.index(flag) + 1], cmd[cmd.index(flag) + 1])
        pa.prepare = lambda s, o: (False, ['backend/ClaudeHomeServer.Tests/A.csproj'])
        cmd = pa.cmd_fast('src', 'out', ['--filter', 'Category=Custom'])
        self.assertEqual(1, cmd.count('--filter'))
        self.assertEqual('Category=Custom', cmd[cmd.index('--filter') + 1])
        self.assertEqual('backend/ClaudeHomeServer.Tests=3', cmd[cmd.index('--split') + 1])
        cmd = pa.cmd_fast('src', 'out', ['--split=backend/Other.Tests=2', '--filter=Custom'])
        self.assertEqual(['--split', '', '--filter=Custom'], cmd[5:])

    # --- build: потолок -m:6 и маркер собранного slnx ---

    def load_script(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("pa", SCRIPT)
        pa = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(pa)
        return pa

    def test_build_собирает_с_m_и_печатает_маркер_урезанного(self):
        import contextlib
        import io
        import types
        pa = self.load_script()
        calls = []
        # Сама сборка не гоняется: команда ловится подменой subprocess
        pa.subprocess = types.SimpleNamespace(call=lambda argv, env=None: calls.append(argv) or 0)
        pa.prepare = lambda s, o: (False, ["backend/ClaudeHomeServer.Tts/ClaudeHomeServer.Tts.csproj"])
        out_path = os.path.relpath(self.out, self.repo)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = pa.cmd_build("backend/ClaudeHomeServer.slnx", out_path)
        self.assertEqual(0, rc)
        self.assertEqual(1, len(calls))
        argv = calls[0]
        self.assertEqual(out_path, argv[2], "без фолбэка собирается урезанный slnx")
        self.assertIn(pa.MAX_CPU_COUNT_ARG, argv,
                      "потолок параллельности — в команде сборки")
        self.assertEqual("-m:6", pa.MAX_CPU_COUNT_ARG,
                         "значение равно TestRunService.MaxCpuCountArg (сверка — PregateScriptTests)")
        # Маркер — до сборки, путь от корня дерева
        self.assertIn(f"CCS_BUILT_SLNX={out_path}", buf.getvalue())

    def test_build_фолбэк_маркер_источник(self):
        import contextlib
        import io
        import types
        pa = self.load_script()
        calls = []
        pa.subprocess = types.SimpleNamespace(call=lambda argv, env=None: calls.append(argv) or 0)
        pa.prepare = lambda s, o: (True, [])
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = pa.cmd_build("backend/ClaudeHomeServer.slnx", os.path.relpath(self.out, self.repo))
        self.assertEqual(0, rc)
        # В фолбэке собирается источник (пути копии разрешились бы относительно .cc-attachments/pregate/)
        self.assertEqual("backend/ClaudeHomeServer.slnx", calls[0][2])
        self.assertIn("CCS_BUILT_SLNX=backend/ClaudeHomeServer.slnx", buf.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)