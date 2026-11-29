# coding: utf-8
"""Тесты анализатора задержек хода на обезличенной фикстуре.

Проверяем не форму вывода, а правила замера:
  * все шесть метрик есть с n/p50/p90/missing;
  * spawnToInitMs — только Spawned=true и non-null, null не стал нулём;
  * RecallMemoryMs считает и настоящий 0, а null уходит в missing;
  * парное время старта — только у ходов со всеми тремя фазами;
  * межшаговые фазы: дедуп попытки, отброс сабагентов, блокировки шага;
  * неразобранные строки входят в coverage, а не теряются;
  * группы n<10 помечены; обезличенность держится;
  * повторный прогон даёт побайтово тот же результат.
"""

import importlib.util
import json
import os
import tempfile
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "turn_latency_report", os.path.join(_HERE, "turn-latency-report.py"))
report_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(report_mod)

FIXTURE = os.path.join(_HERE, "fixtures", "turn-latency")

FORBIDDEN = ["ownerId", "personaId", "ownerDisplayName", "/home/", "C:\\", "s-1", "c-1"]


class TurnLatencyReportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def run_report(self, name, fmt="json"):
        out = os.path.join(self.tmp.name, name + "." + fmt)
        code = report_mod.main([
            "--passports", os.path.join(FIXTURE, "passports"),
            "--transcripts", os.path.join(FIXTURE, "transcripts"),
            "--data-root", os.path.join(FIXTURE, "data"),
            "--meta", os.path.join(FIXTURE, "meta.json"),
            "--since", "2026-11-21",
            "--until", "2026-11-22",
            "--format", fmt,
            "--out", out,
        ])
        self.assertEqual(0, code)
        with open(out, encoding="utf-8") as f:
            return f.read()

    def data(self):
        return json.loads(self.run_report("report"))

    # ------------------------------------------------------------ метрики

    def test_шесть_метрик_с_n_p50_p90_missing(self):
        d = self.data()
        names = set(d["metrics_passports"]) | set(d["metrics_transcripts"])
        for expected in ("promptAssemblyMs", "spawnToInitMs", "firstContentMs",
                         "RecallMemoryMs", "toolResultToNextApiMs",
                         "apiRequestToFirstAssistantBlockMs"):
            self.assertIn(expected, names)
        for block in list(d["metrics_passports"].values()) + list(d["metrics_transcripts"].values()):
            for field in ("n", "p50", "p90", "missing", "population"):
                self.assertIn(field, block)

    def test_паспортные_метрики_на_фикстуре(self):
        d = self.data()
        prompt = d["metrics_passports"]["promptAssemblyMs"]
        self.assertEqual((7, 6, 1), (prompt["population"], prompt["n"], prompt["missing"]))
        self.assertEqual(1100.0, prompt["p50"])  # 700,800,1000,1200,1500,2000

        content = d["metrics_passports"]["firstContentMs"]
        self.assertEqual((7, 5, 2), (content["population"], content["n"], content["missing"]))
        self.assertEqual(2500.0, content["p50"])

    def test_spawnToInit_только_spawned_и_nonnull(self):
        spawn = self.data()["metrics_passports"]["spawnToInitMs"]
        # spawned=true в 6 ходах, из них два с null: population 6, n 4, missing 2.
        self.assertEqual(6, spawn["population"])
        self.assertEqual(4, spawn["n"])
        self.assertEqual(2, spawn["missing"])
        self.assertEqual(1, spawn["not_applicable_not_spawned"])
        self.assertEqual(0, spawn["spawned_unknown"])
        # 600,900,1100,2000 — если бы null стал нулём, медиана была бы другой.
        self.assertEqual(1000.0, spawn["p50"])

    def test_recall_ноль_это_замер_а_null_это_missing(self):
        recall = self.data()["metrics_passports"]["RecallMemoryMs"]
        # Значения: null, 0, 250, 400, null, null, null → n=3, missing=4.
        self.assertEqual((7, 3, 4), (recall["population"], recall["n"], recall["missing"]))
        self.assertEqual(250.0, recall["p50"])

    def test_парное_время_только_при_всех_фазах(self):
        paired = self.data()["metrics_passports"]["pairedStartupMs"]
        # Ходы со всеми тремя фазами: 5100, 4600, 8000, 2800 → n=4, p50=4850.
        self.assertEqual((7, 4, 3), (paired["population"], paired["n"], paired["missing"]))
        self.assertEqual(4850.0, paired["p50"])

    def test_межшаговые_фазы_и_пропуски(self):
        d = self.data()
        step = d["metrics_transcripts"]["toolResultToNextApiMs"]
        self.assertEqual(2, step["n"])
        self.assertEqual(75.0, step["p50"])  # паузы 50 и 100 мс
        reasons = step["missing_reasons"]
        self.assertEqual(1, reasons["duplicate_attempt"])
        self.assertEqual(1, reasons["blocked_by_human"])
        # Ретрай d4 засчитан: пауза его шага заблокирована первой попыткой того же запроса.
        self.assertEqual(2, reasons["blocked_by_another_request"])
        self.assertEqual(1, reasons["no_previous_tool_result"])

        api = d["metrics_transcripts"]["apiRequestToFirstAssistantBlockMs"]
        # Значения: 500 (ретрай d4), 3000, 3000, 5000, 5000 — ретрай вошёл,
        # безответная первая попытка отброшена как duplicate.
        self.assertEqual(5, api["n"])
        self.assertEqual(3000.0, api["p50"])
        self.assertEqual(1, api["missing_reasons"]["without_answer"])
        self.assertEqual(1, api["missing_reasons"]["duplicate_attempt"])

    def test_сабагенты_и_дубли_попыток_отброшены(self):
        cov = self.data()["coverage"]["transcripts"]
        self.assertEqual(1, cov["sidechain_records_skipped"])
        self.assertEqual(1, cov["requests_duplicate_attempt"])
        self.assertEqual(7, cov["requests_total"])

    def test_битая_строка_в_покрытии_а_не_потеряна(self):
        cov = self.data()["coverage"]["passports"]
        self.assertEqual(1, cov["unparsed"])
        self.assertEqual(7, cov["in_window"])

    # ------------------------------------------------------------ группы

    def test_группы_содержат_нужные_размерности(self):
        d = self.data()
        for dim in ("date", "provider_model", "cli_version", "mcp_count_bucket",
                    "route", "light_profile", "actor", "spawned",
                    "attempts", "fallback", "outcome"):
            self.assertIn(dim, d["groups_passports"])
        for dim in ("cli_version", "provider_model", "mcp_fingerprint",
                    "mcp_count_bucket", "mcp_profile",
                    "route", "light_profile", "actor"):
            self.assertIn(dim, d["groups_transcripts"])
        # Подставленный из мета commit не публикуется как измеренная размерность (ревью M3),
        # а прежняя размерность media переименована в light_profile (ревью M4).
        for dim in ("commit", "commit_cli", "media"):
            self.assertNotIn(dim, d["groups_passports"])
            self.assertNotIn(dim, d["groups_transcripts"])

    def test_группы_n_меньше_десяти_помечены(self):
        d = self.data()
        for rows in d["groups_passports"].values():
            for row in rows:
                self.assertTrue(row["small_sample"], row)
        for rows in d["groups_transcripts"].values():
            for row in rows:
                self.assertTrue(row["small_sample"], row)

    def test_атрибуция_маршрута_актора_и_профиля(self):
        d = self.data()
        routes = {r["value"] for r in d["groups_passports"]["route"]}
        self.assertEqual({"server", "local-device", "unknown"}, routes)
        actors = {r["value"] for r in d["groups_passports"]["actor"]}
        self.assertEqual({"manual", "executor", "background", "unknown"}, actors)
        lp = {r["value"] for r in d["groups_passports"]["light_profile"]}
        self.assertEqual({"ordinary/light", "full/media", "unknown"}, lp)

        tr_routes = {r["value"] for r in d["groups_transcripts"]["route"]}
        self.assertEqual({"server", "local-device"}, tr_routes)
        fingerprints = {r["value"] for r in d["groups_transcripts"]["mcp_fingerprint"]}
        self.assertEqual({"sha-aaa", "sha-bbb"}, fingerprints)
        profiles = {r["value"] for r in d["groups_transcripts"]["mcp_profile"]}
        self.assertEqual({"memory,tasks", "fal-ai,glif"}, profiles)

    # ------------------------------------------------------------ дедуп попыток и подписи

    def run_mini(self, lines):
        """Мини-прогон одной CLI-сессии: фикстура пишется во временный каталог."""
        tr = os.path.join(self.tmp.name, "tr")
        proj = os.path.join(tr, "projects", "p")
        os.makedirs(proj)
        with open(os.path.join(proj, "x.jsonl"), "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        out = os.path.join(self.tmp.name, "mini.json")
        code = report_mod.main([
            "--passports", os.path.join(self.tmp.name, "нет-такого"),
            "--transcripts", tr,
            "--since", "2026-11-21", "--until", "2026-11-21",
            "--format", "json", "--out", out,
        ])
        self.assertEqual(0, code)
        with open(out, encoding="utf-8") as f:
            return json.loads(f.read())

    def test_ретрай_оставляет_попытку_с_ответом(self):
        """Две попытки одного запроса, ответ только на второй (ревью M2)."""
        lines = [
            '{"type":"api-request","id":"r1","timestamp":"2026-11-21T09:00:00.000Z","requestDigest":"d1","params":{"model":"m"}}',
            '{"type":"api-request","id":"r2","timestamp":"2026-11-21T09:00:01.000Z","requestDigest":"d1","params":{"model":"m"}}',
            '{"type":"assistant","requestRef":"r2","timestamp":"2026-11-21T09:00:01.500Z","isSidechain":false,"message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}',
        ]
        d = self.run_mini(lines)
        api = d["metrics_transcripts"]["apiRequestToFirstAssistantBlockMs"]
        self.assertEqual(1, api["n"])                      # одна попытка засчитана
        self.assertEqual(500.0, api["p50"])                # интервал второй попытки
        self.assertEqual(0, api["missing_reasons"]["without_answer"])
        self.assertEqual(1, api["missing_reasons"]["duplicate_attempt"])

    def test_md_подписи_размерностей_и_шапка(self):
        """Заголовок light_profile с пометкой, commit в шапке помечен (ревью M3/M4)."""
        text = self.run_report("md-check", "md")
        self.assertIn("light_profile (признак LightContext", text)
        self.assertIn("не измеренный признак", text)

    # ------------------------------------------------------------ обезличенность и повтор

    def test_отчёт_обезличен(self):
        for fmt in ("json", "md"):
            text = self.run_report("clean-" + fmt, fmt)
            for needle in FORBIDDEN:
                self.assertNotIn(needle, text, f"{fmt}: найдено {needle}")

    def test_фикстура_обезличена(self):
        bad = []
        for dirpath, _, filenames in os.walk(FIXTURE):
            for name in filenames:
                path = os.path.join(dirpath, name)
                with open(path, encoding="utf-8", errors="replace") as f:
                    text = f.read()
                for needle in ("ownerId", "ownerDisplayName", "/home/", "C:\\"):
                    if needle in text:
                        bad.append((name, needle))
        self.assertEqual([], bad)

    def test_повторный_прогон_побайтово_идентичен(self):
        for fmt in ("json", "md"):
            first = self.run_report("run1-" + fmt, fmt)
            second = self.run_report("run2-" + fmt, fmt)
            self.assertEqual(first, second, fmt)


if __name__ == "__main__":
    unittest.main()
