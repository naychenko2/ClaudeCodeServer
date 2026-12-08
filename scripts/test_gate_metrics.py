# coding: utf-8
# Самотест scripts/gate-metrics.py на зафиксированных образцах (TRX, jsonl, JSON прогона) — без сети и gh
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest

_here = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location("gm", os.path.join(_here, "gate-metrics.py"))
gm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gm)

FIX = os.path.join(_here, "fixtures", "gate-metrics")
HEAD = "0123456789abcdef0123456789abcdef01234567"


def fix(*parts):
    return os.path.join(FIX, *parts)


def lines(name):
    with open(fix(name), encoding="utf-8") as f:
        return [l.strip() for l in f if l.strip()]


def matrix():
    with open(fix("ci-matrix.yml"), encoding="utf-8") as f:
        return gm.matrix_keys(f.read())


def conclusions():
    with open(fix("run.json"), encoding="utf-8") as f:
        return {j["name"]: j["conclusion"] for j in json.load(f)["jobs"]}


def trx(*artifacts):
    return [t for t in gm.find_trx(fix("trx")) if not artifacts or t[0] in artifacts]


def miss(trx_files, affected_file):
    real, _, _ = gm.classify_failures(trx_files, conclusions(), matrix())
    return gm.affected_miss(real, lines(affected_file))


class GateMetricsTests(unittest.TestCase):
    def test_матрица_key_в_имя_шарда(self):
        self.assertEqual({"m1": "monolith 1/6", "m5": "monolith 5/6", "r1": "rest 1/3", "r2": "rest 2/3"}, matrix())

    def test_проект_по_codebase_и_по_storage_с_обратными_слэшами(self):
        self.assertEqual("ClaudeHomeServer.Tests", gm.read_trx(fix("trx", "trx-m1", "fast.trx"))[0][1])
        name, project, outcome = gm.read_trx(fix("trx", "trx-r1", "rest.trx"))[0]
        # testName без класса дополняется классом; проект — из storage (Windows-путь)
        self.assertEqual(("Notes.BetaTests.Fails", "ClaudeHomeServer.Notes.Tests", "Failed"), (name, project, outcome))

    def test_упавший_проект_вне_набора_промах(self):
        out = miss(trx("trx-m1", "trx-r1"), "affected-out.txt")
        self.assertEqual(1, out["affected_miss"])
        self.assertEqual(["ClaudeHomeServer.Notes.Tests"], out["missed_projects"])

    def test_упавший_проект_внутри_набора_нет_промаха(self):
        out = miss(trx("trx-m1", "trx-r1"), "affected-in.txt")
        self.assertEqual(0, out["affected_miss"])
        self.assertEqual(["ClaudeHomeServer.Notes.Tests", "ClaudeHomeServer.Tests"], out["failed_projects"])

    def test_флак_прошедший_перезапуском_не_промах(self):
        # Guards.Tests упал в попытке 1 (артефакт выгрузки при падении), шард monolith 5/6 в последней
        # попытке зелёный; Guards.Tests вне набора — промахом он быть не должен
        out = miss(trx("test-hang-artifacts-m5"), "affected-in.txt")
        self.assertEqual(0, out["affected_miss"])
        self.assertEqual([], out["failed_projects"])
        _, flaky, _ = gm.classify_failures(trx("test-hang-artifacts-m5"), conclusions(), matrix())
        self.assertEqual([("Mono.GammaTests.Flaky", "job-green-after-rerun")], [(f["test"], f["reason"]) for f in flaky])

    def test_флак_прошедший_в_другом_trx_не_промах(self):
        real, flaky, _ = gm.classify_failures(trx("trx-r2"), conclusions(), matrix())
        self.assertEqual([], real)
        self.assertEqual([("Personas.DeltaTests.Once", "passed-elsewhere")], [(f["test"], f["reason"]) for f in flaky])

    def test_весь_прогон_флаки_отсеяны(self):
        out = miss(trx(), "affected-in.txt")
        self.assertEqual(0, out["affected_miss"])
        self.assertEqual(["ClaudeHomeServer.Notes.Tests", "ClaudeHomeServer.Tests"], out["failed_projects"])

    def test_шард_без_матрицы_падение_считается(self):
        # key не найден в матрице — job неизвестна: падение настоящее (консервативно)
        real, flaky, _ = gm.classify_failures(trx("test-hang-artifacts-m5"), conclusions(), {})
        self.assertEqual(["Mono.GammaTests.Flaky"], [f["test"] for f in real])
        self.assertEqual([], flaky)

    def test_jsonl_с_оборванной_строкой_счёт_по_полным(self):
        entries, skipped = gm.read_full_runs(fix("full-runs.jsonl"))
        self.assertEqual(5, len(entries))
        self.assertEqual(1, skipped)
        out = gm.count_full_runs(entries, "feat/x", {HEAD})
        # success + failed + timeout (detached HEAD на коммите ветки); refused — отдельно; чужая ветка — нет
        self.assertEqual(3, out["count"])
        self.assertEqual(1, out["refused"])
        self.assertEqual({"success": 1, "failed": 1, "refused": 1, "timeout": 1}, out["by_outcome"])

    def test_jsonl_нет_файла(self):
        self.assertEqual((None, 0), gm.read_full_runs(fix("нет-такого.jsonl")))

    def test_jsonl_дописывается_в_момент_чтения(self):
        # Сервер дописывает строку: файл обрывается посреди многобайтового символа — без исключения
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "full-runs.jsonl")
            with open(fix("full-runs.jsonl"), "rb") as src:
                data = src.read()
            with open(path, "wb") as f:
                f.write(data + '{"branch":"feat/x","note":"ж'.encode("utf-8")[:-1])
            entries, skipped = gm.read_full_runs(path)
            self.assertEqual(5, len(entries))
            self.assertEqual(1, skipped)  # обрыв склеился с прежней оборванной строкой в одну

    def test_cli_без_сети_json_и_сводка(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = gm.main(["--branch", "feat/x", "--head-sha", HEAD, "--run-json", fix("run.json"),
                            "--trx-dir", fix("trx"), "--affected-file", fix("affected-out.txt"),
                            "--ci-yml", fix("ci-matrix.yml"), "--full-runs", fix("full-runs.jsonl")])
        self.assertEqual(0, code)
        text = buf.getvalue()
        body, last = text.rstrip("\n").rsplit("\n", 1)
        report = json.loads(body)
        self.assertEqual(1, report["affected"]["affected_miss"])
        self.assertEqual(3, report["full_runs"]["count"])
        self.assertEqual(830, report["l2"]["wall_seconds"])
        self.assertEqual(0, report["l2"]["delta_seconds"])
        self.assertTrue(report["l2"]["rerun"])
        self.assertEqual("gate-metrics: feat/x @ 012345678 — affected-miss 1 — ClaudeHomeServer.Notes.Tests "
                         "(упало проектов 2, флаков 2); полных прогонов до L2: 3; стена L2: 830 с, "
                         "с паузой перезапуска (p50 базы 830 с)", last)

    def test_шарды_падали_а_trx_нет_промах_неизвестен(self):
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                gm.main(["--branch", "feat/x", "--head-sha", HEAD, "--run-json", fix("run.json"),
                         "--trx-dir", tmp, "--affected-file", fix("affected-in.txt"),
                         "--ci-yml", fix("ci-matrix.yml"), "--full-runs", os.path.join(tmp, "нет.jsonl"), "--json-only"])
            report = json.loads(buf.getvalue())
        self.assertIsNone(report["affected"])
        self.assertIsNone(report["full_runs"]["count"])
        self.assertIn("affected-miss н/д", gm.summary_line(report))

    def test_шарды_падали_а_все_trx_битые_промах_неизвестен(self):
        # Hang-таймаут оборвал TRX посреди XML, артефакт всё равно загружен: файл есть, разобрать нельзя
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "trx-m1"))
            with open(fix("trx", "trx-m1", "fast.trx"), "rb") as src:
                data = src.read()
            with open(os.path.join(tmp, "trx-m1", "fast.trx"), "wb") as f:
                f.write(data[:len(data) // 2])
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                gm.main(["--branch", "feat/x", "--head-sha", HEAD, "--run-json", fix("run.json"),
                         "--trx-dir", tmp, "--affected-file", fix("affected-in.txt"),
                         "--ci-yml", fix("ci-matrix.yml"), "--full-runs", os.path.join(tmp, "нет.jsonl"), "--json-only"])
            report = json.loads(buf.getvalue())
        self.assertIsNone(report["affected"])
        self.assertTrue(any("ни один не разобран" in n for n in report["notes"]))
        self.assertIn("affected-miss н/д", gm.summary_line(report))

    def test_без_прогона_ci(self):
        report = gm.build_report("feat/x", HEAD, None, None, [], {}, [], {"count": 0}, [])
        self.assertIsNone(report["affected"])
        self.assertIsNone(report["l2"])
        self.assertEqual("gate-metrics: feat/x @ 012345678 — affected-miss н/д; полных прогонов до L2: 0; "
                         "стена L2: н/д", gm.summary_line(report))


if __name__ == "__main__":
    unittest.main()
