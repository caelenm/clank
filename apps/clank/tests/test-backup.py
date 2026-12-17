"""Offline integration using a throwaway data tree and cached egress image."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

script = Path(__file__).resolve().parents[3] / "docker/clank-backup.py"
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    src, dst, archive = root / "source", root / "target", root / "backup ü"
    for volume in ["gateway", "config", "workspace"]:
        (src / volume).mkdir(parents=True)
        (src / volume / "file ü").write_bytes(b"Clank\x00\r\n")

    def run(action, data, success=True):
        result = subprocess.run([sys.executable, script, action, archive, "--data", data, "--image",
                                 os.getenv("CLANK_TEST_IMAGE", "clank-egress:local")], capture_output=True)
        assert (result.returncode == 0) == success, result.stderr

    run("save", src)
    run("verify", dst)
    run("restore", dst)
    assert (dst / "workspace/file ü").read_bytes() == b"Clank\x00\r\n"
    run("restore", dst, False)
    with (archive / "gateway.tar").open("ab") as stream:
        stream.write(b"broken")
    run("restore", root / "corrupt", False)
    assert not (root / "corrupt").exists()
    print("Backup, restore, overwrite refusal and corruption checks passed")
