#!/usr/bin/env python3
"""Проверка HA-хука на временном каталоге: боевые файлы и службы не трогаются.

Запуск: python3 deploy/ha/test_deploy_hook.py
"""
import contextlib, hashlib, importlib.machinery, importlib.util, io, json, tempfile, unittest
from pathlib import Path

HOOK = Path(__file__).resolve().with_name("ccs-sync-deploy-hook")


def h(data):
    return hashlib.sha256(data).hexdigest()


class Hook(unittest.TestCase):
    def setUp(self):
        loader = importlib.machinery.SourceFileLoader("hook", str(HOOK))
        self.m = m = importlib.util.module_from_spec(importlib.util.spec_from_loader("hook", loader))
        loader.exec_module(m)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.store, self.app = root/"store", root/"app"
        for d in (self.store/"receipts", self.store/"objects", self.app):
            d.mkdir(parents=True)
        m.STORE, m.STATE, m.SETTLE_SLEEP = self.store, root/"deploy.json", 0
        self.cfg = self.app/"appsettings.Local.json"
        self.cfg.write_text('{"A":1}')
        (self.app/".mcp.json").write_text("{}")
        self.calls, self.settled = [], []
        self.main_pid, self.allowed, self.lock, self.phase = 0, True, "busy", "active"
        self.fail_publish, self.healthy = False, True
        m.release, m.spawn_settle = self.release, lambda: self.settled.append(1)
        self.g = dict(boot=lambda: "b", state=lambda: dict(revision=1, phase=self.phase, operation="admit-zfs"),
                      atomic=lambda p, d, mode=0: p.write_bytes(d), permitted=lambda: self.allowed,
                      deploy=lambda: self.lock, call=lambda *a: str(self.main_pid), USERCTL=[], UNIT="u")
        self.lib = dict(mount_guard=lambda: None, worker_process=self.worker, APP=self.app,
                        PRIVATE={"settings": "appsettings.Local.json", "mcp": ".mcp.json"})
        self.publish()
        self.confirm()
        self.good = m.pair(self.store/"last-good.json")

    def worker(self):
        if self.main_pid < 2:
            raise RuntimeError("missing Worker process")
        return self.main_pid, 1.0

    def live(self):
        files = {k: (self.app/n).read_bytes() for k, n in self.lib["PRIVATE"].items()} if hasattr(self, "lib") else {}
        for b in files.values():
            json.loads(b)
        receipt = json.dumps({k: {"sha256": h(b)} for k, b in files.items()}).encode()
        return files, receipt

    def publish(self):
        files, receipt = self.live()
        for b in files.values():
            (self.store/"objects"/h(b)).write_bytes(b)
        (self.store/"receipts"/(h(receipt)+".json")).write_bytes(receipt)
        (self.store/"current.json").write_text(json.dumps(dict(
            schema="ccs-sync-release-pointer-v1", release_sha256="a"*64, receipt_sha256=h(receipt))))

    def confirm(self):
        (self.store/"last-good.json").write_bytes((self.store/"current.json").read_bytes())

    def release(self, action, *want, timeout=None):
        self.calls.append(action)
        if action == "confirm-good":
            if not self.healthy:
                raise RuntimeError("unhealthy")
            return self.confirm()
        if want and h(self.live()[1]) != want[1]:
            raise RuntimeError("active source differs from published release")
        if action == "publish-or-verify":
            if self.fail_publish:
                raise RuntimeError("docker down")
            self.publish()

    def do(self, verb):
        with contextlib.redirect_stderr(io.StringIO()) as err, contextlib.redirect_stdout(io.StringIO()):
            self.m.run(verb, self.g, self.lib)
        return err.getvalue()

    def current(self):
        return self.m.pair(self.store/"current.json")

    def last_good(self):
        return self.m.pair(self.store/"last-good.json")

    def test_clean_restart(self):
        self.assertEqual(self.do("prepare"), "")
        self.assertEqual((self.calls, self.settled), (["publish-or-verify"], []))

    def test_direct_edit_starts_and_is_confirmed(self):
        self.cfg.write_text('{"A":2}')
        self.assertIn("ВНИМАНИЕ", self.do("prepare"))
        self.assertEqual(self.cfg.read_text(), '{"A":2}')
        self.assertNotEqual(self.current(), self.good)
        self.assertEqual(self.settled, [1])
        self.do("settle")
        self.assertEqual(self.current(), self.last_good())

    def test_settle_does_not_confirm_unhealthy(self):
        self.cfg.write_text('{"A":2}')
        self.do("prepare")
        self.healthy = False
        self.do("settle")
        self.assertEqual(self.last_good(), self.good)

    def test_broken_json_is_replaced_and_kept(self):
        self.cfg.write_text('{"A":')
        self.do("prepare")
        self.assertEqual(self.cfg.read_text(), '{"A":1}')
        self.assertEqual(next(self.app.glob("*.broken-*")).read_text(), '{"A":')

    def test_failed_publication_does_not_block_start(self):
        self.cfg.write_text('{"A":2}')
        self.fail_publish = True
        self.assertIn("НЕ обновлена", self.do("prepare"))
        self.assertEqual(self.settled, [])

    def test_lost_role_still_blocks_start(self):
        self.cfg.write_text('{"A":2}')
        self.allowed = False
        with self.assertRaises(ValueError):
            self.do("prepare")

    def test_admission_stays_strict(self):
        self.phase = "admitting"
        with self.assertRaises((ValueError, OSError)):
            self.do("prepare")
        self.assertEqual(self.calls, [])

    def test_prepare_on_live_process_changes_nothing(self):
        self.main_pid = 10
        self.cfg.write_text('{"A":2}')
        self.do("prepare")
        self.assertEqual((self.calls, self.current()), (["verify-source"], self.good))

    def deploy(self, pid):
        self.main_pid = 0
        self.do("prepare")
        self.main_pid = pid
        self.do("confirm")
        self.do("end")
        self.assertFalse(self.m.STATE.exists())
        self.assertEqual(self.current(), self.last_good())

    def test_deploy_after_direct_edit(self):
        self.main_pid = 10
        self.cfg.write_text('{"A":2}')
        self.do("begin")
        self.cfg.write_text('{"A":3}')
        self.deploy(11)

    def test_deploy_while_prod_is_down(self):
        self.do("begin")
        self.cfg.write_text('{"A":3}')
        self.deploy(11)

    def test_rollback_to_edited_config(self):
        self.main_pid = 10
        self.cfg.write_text('{"A":2}')
        self.do("begin")
        self.cfg.write_text('{"A":3}')
        self.main_pid = 0
        self.do("prepare")
        self.cfg.write_text('{"A":2}')
        self.do("rollback")
        self.deploy(12)

    def test_confirm_rejects_old_process(self):
        self.main_pid = 10
        self.do("begin")
        with self.assertRaises(ValueError):
            self.do("confirm")

    def test_abandoned_deploy_needs_lock(self):
        self.main_pid = 10
        self.do("begin")
        self.lock = "idle"
        with self.assertRaises(ValueError):
            self.do("begin")
        self.lock = "busy"
        self.assertIn("брошена", self.do("begin"))


if __name__ == "__main__":
    unittest.main()
