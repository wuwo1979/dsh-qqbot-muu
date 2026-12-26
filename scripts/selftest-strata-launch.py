"""Exercise the launcher on a fake offline installation. No GPU, model or network needed."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(sys.platform == "win32", "cmd.exe required")
class Launch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="qqbot strata ")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(os.environ, LOCALAPPDATA=str(self.root), QQBOT_ROOT=str(self.root),
                        QQBOT_PY=sys.executable, PYTHONDONTWRITEBYTECODE="1")
        self.svc = self.root / "services"
        self.compute = self.svc / "compute"
        self.compute.mkdir(parents=True)
        for name in ("portable-profile.py", "qqbot_paths.py"):
            shutil.copy(ROOT / "services" / name, self.svc)
        control = self.root / "Strata/components/control"
        self.active = control / "0.1.100"
        for v in (self.active, control / "0.1.99"):
            (v / "bin").mkdir(parents=True)
            (v / "bin/strata.cmd").write_text(
                '@echo off\necho %~dp0> "%QQBOT_ROOT%\\called"\nexit /b 0\n', encoding="ascii")
        (control / "active.json").write_text('{"folder":"0.1.100"}')
        self.src = self.compute / "strata-qwen4-ud-fast.json"
        self.profile = self.root / "qqbot/strata-runtime" / self.src.name
        self.data = '{"cwd":"<STRATA:control>","log":"<REPO>/logs/test.log"}'
        self.src.write_text(self.data)
        self.bat = self.compute / "start_strata_qwen4_ud_fast.bat"
        script = (ROOT / "services/compute" / self.bat.name).read_text("ascii")
        self.bat.write_text("\n".join(s for s in script.splitlines() if "fan-mode.py" not in s), "ascii")
        for f in (ROOT / "services/compute").glob("*profile*.cmd"):
            shutil.copy(f, self.compute)

    def launch(self):
        return subprocess.run(["cmd.exe", "/d", "/c", self.bat.name], cwd=self.compute, env=self.env,
                              timeout=10, capture_output=True).returncode

    def test_active_version_and_expansion(self):
        self.assertEqual(self.launch(), 0)
        self.assertIn(self.active.name, (self.root / "called").read_text())
        cfg = json.loads(self.profile.read_text(encoding="utf8"))
        self.assertEqual(Path(cfg["cwd"]), self.active)
        self.assertEqual(Path(cfg["log"]), self.root / "logs/test.log")
        self.assertEqual(self.src.read_text(), self.data)

    def test_failed_resolution_keeps_previous_profile_and_does_not_launch(self):
        self.profile.parent.mkdir(parents=True)
        self.profile.write_text('{"previous":true}')
        self.src.write_text("bad json")
        self.assertNotEqual(self.launch(), 0)
        self.assertFalse((self.root / "called").exists())
        self.assertEqual(json.loads(self.profile.read_text()), {"previous": True})

    def test_active_pin_and_missing_manifest(self):
        manifest = self.active.parent / "active.json"
        manifest.write_text('{"folder":"0.1.99"}')
        self.assertEqual(self.launch(), 0)
        self.assertIn("0.1.99", (self.root / "called").read_text())
        self.assertEqual(Path(json.loads(self.profile.read_text(encoding="utf8"))["cwd"]).name, "0.1.99")
        manifest.unlink()
        self.assertEqual(self.launch(), 0)
        self.assertIn(self.active.name, (self.root / "called").read_text())

    def test_missing_weights(self):
        self.src.write_text('{"cwd":"<STRATA:control>","args":["--native","<REPO>/missing.gguf"]}')
        self.assertNotEqual(self.launch(), 0)
        self.assertFalse((self.root / "called").exists())
        self.assertFalse(self.profile.exists())

    def test_missing_python_does_not_launch_with_placeholders(self):
        self.env["QQBOT_PY"] = str(self.root / "missing.exe")
        self.assertNotEqual(self.launch(), 0)
        self.assertFalse((self.root / "called").exists())


if __name__ == "__main__":
    unittest.main()
