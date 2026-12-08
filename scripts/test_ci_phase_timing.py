# coding: utf-8
# Самотест scripts/ci-phase-timing.py на зафиксированном образце прогона (без сети и без gh)
import contextlib
import copy
import importlib.util
import io
import json
import os
import unittest

_here = os.path.dirname(__file__)
_spec = importlib.util.spec_from_file_location("cpt", os.path.join(_here, "ci-phase-timing.py"))
cpt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cpt)

SAMPLE = os.path.join(_here, "fixtures", "ci-phase-timing", "run-46288385650-a1.json")


def load():
    with open(SAMPLE, encoding="utf-8") as f:
        return json.load(f)


class CiPhaseTimingTests(unittest.TestCase):
    def setUp(self):
        sample = load()
        self.run, self.jobs = sample["run"], sample["jobs"]
        self.out = cpt.summarize(self.run, self.jobs)

    def test_стена_от_первого_старта_до_последнего_конца(self):
        self.assertEqual({"start": "2026-11-29T17:13:23Z", "end": "2026-11-29T17:27:13Z", "seconds": 830},
                         self.out["wall"])
        self.assertFalse(self.out["rerun"])

    def test_фазы_по_именам_job(self):
        phases = self.out["phases"]
        self.assertEqual(273, phases["build"]["seconds"])
        self.assertEqual(90, phases["device-agent"]["seconds"])
        self.assertEqual(830, phases["frontend"]["seconds"])
        # checks и profile — не фазы
        names = {j["name"]: j["phase"] for j in self.out["jobs"]}
        self.assertIsNone(names["Backend (checks)"])

    def test_шарды_максимум_и_проходы_fast_not_fast(self):
        test = self.out["phases"]["backend-test"]
        self.assertEqual(182, test["max_seconds"])
        self.assertEqual("monolith 1/6", test["max_shard"])
        self.assertTrue(test["complete"])
        by_name = {s["name"]: s for s in test["shards"]}
        self.assertEqual((41, 99), (by_name["monolith 1/6"]["fast_seconds"], by_name["monolith 1/6"]["not_fast_seconds"]))
        self.assertEqual((85, 20), (by_name["rest 1/3"]["fast_seconds"], by_name["rest 1/3"]["not_fast_seconds"]))
        # Упавший на тестах шард отработал целиком — его время считается
        self.assertEqual("failure", by_name["rest 1/3"]["conclusion"])
        self.assertEqual(146, by_name["rest 1/3"]["seconds"])

    def test_сборка_упала_матрица_пропущена_фаза_тестов_пуста(self):
        jobs = [j for j in copy.deepcopy(self.jobs) if not j["name"].startswith("Backend (test ")]
        jobs.append({"name": "Backend (test ${{ matrix.name }})", "run_attempt": 1, "conclusion": "skipped",
                     "started_at": "2026-11-29T17:17:56Z", "completed_at": "2026-11-29T17:17:56Z", "steps": []})
        out = cpt.summarize(self.run, jobs)
        self.assertIsNone(out["phases"]["backend-test"])

    def test_пропущенный_шард_без_длительности_и_фаза_неполная(self):
        jobs = copy.deepcopy(self.jobs)
        shard = next(j for j in jobs if j["name"] == "Backend (test monolith 1/6)")
        shard["conclusion"] = "cancelled"
        test = cpt.summarize(self.run, jobs)["phases"]["backend-test"]
        self.assertFalse(test["complete"])
        self.assertEqual(("rest 1/3", 146), (test["max_shard"], test["max_seconds"]))

    def test_перезапуск_помечен(self):
        jobs = copy.deepcopy(self.jobs)
        jobs[0]["run_attempt"] = 2
        self.assertTrue(cpt.summarize(self.run, jobs)["rerun"])

    def test_cli_from_file_печатает_json(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = cpt.main(["--from-file", SAMPLE])
        self.assertEqual(0, code)
        self.assertEqual(830, json.loads(buf.getvalue())["wall"]["seconds"])


if __name__ == "__main__":
    unittest.main()
