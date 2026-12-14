"""Tests for cross-platform Edge function packaging."""

import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

_SPEC = importlib.util.spec_from_file_location("package_edge", Path(__file__).resolve().parent / "package_edge.py")
assert _SPEC and _SPEC.loader
package_edge = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(package_edge)


class PackageEdgeTests(unittest.TestCase):
    def test_package_rewrites_deno_types_with_posix_slashes_and_utf8(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "edge-release"
            package_edge.package(dest)

            cases_ts = (dest / "supabase/functions/api/routes/cases.ts").read_text(encoding="utf-8")
            self.assertNotIn("packages/clinical-core/dist/index.d.ts", cases_ts)
            self.assertIn('// @deno-types="../clinical-core/index.d.ts"', cases_ts)
            self.assertIn("—", cases_ts)

    def test_package_handles_backslash_relpath_on_any_os(self) -> None:
        real_relpath = os.path.relpath

        def win_relpath(path: os.PathLike[str] | str, start: os.PathLike[str] | str) -> str:
            return real_relpath(path, start).replace("/", "\\")

        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(package_edge.os.path, "relpath", side_effect=win_relpath),
        ):
            dest = Path(tmp) / "edge-release-win"
            package_edge.package(dest)

            cases_ts = (dest / "supabase/functions/api/routes/cases.ts").read_text(encoding="utf-8")
            self.assertIn('// @deno-types="../clinical-core/index.d.ts"', cases_ts)
            self.assertNotIn("packages/clinical-core/dist/index.d.ts", cases_ts)


if __name__ == "__main__":
    unittest.main()
