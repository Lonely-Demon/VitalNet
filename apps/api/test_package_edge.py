"""Tests for cross-platform Edge function packaging."""

import importlib.util
import json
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

            cases_path = dest / "supabase/functions/api/routes/cases.ts"
            cases_bytes = cases_path.read_bytes()
            self.assertIn(b"\xe2\x80\x94", cases_bytes)
            cases_ts = cases_bytes.decode("utf-8")
            self.assertNotIn("packages/clinical-core/dist/index.d.ts", cases_ts)
            self.assertIn('// @deno-types="../clinical-core/index.d.ts"', cases_ts)
            self.assertIn("—", cases_ts)

            deno_json = json.loads((dest / "supabase/functions/api/deno.json").read_text(encoding="utf-8"))
            self.assertEqual(deno_json["imports"]["@vitalnet/clinical-core"], "./clinical-core/index.js")
            self.assertTrue((dest / "supabase/functions/api/deno.lock").is_file())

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

    def test_package_rewrites_only_deno_types_directive_and_copies_shared_assets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_source = tmp_path / "src_api"
            fake_core = tmp_path / "packages/clinical-core/dist"
            fake_web_models = tmp_path / "apps/web/public/models"
            fake_config_toml = tmp_path / "config.toml"
            fake_app = tmp_path / "app"
            (fake_app / "supabase").mkdir(parents=True)
            (fake_app / "supabase/config.toml").write_text("# config\n", encoding="utf-8")
            fake_core.mkdir(parents=True)
            (fake_core / "index.js").write_text("export {};\n", encoding="utf-8")
            (fake_core / "index.d.ts").write_text("export {};\n", encoding="utf-8")
            fake_web_models.mkdir(parents=True)
            (fake_source / "_shared/models").mkdir(parents=True)
            for name in ("features_config.json", "triage_trees.json"):
                (fake_web_models / name).write_text("{}\n", encoding="utf-8")
                (fake_source / "_shared/models" / name).write_text("{}\n", encoding="utf-8")
            (fake_source / "deno.json").write_text(json.dumps({"imports": {}}), encoding="utf-8")
            (fake_source / "deno.lock").write_text("{}\n", encoding="utf-8")
            (fake_source / "routes").mkdir(parents=True)
            rel_to_core = os.path.relpath(fake_core / "index.d.ts", fake_source / "routes").replace("\\", "/")
            (fake_source / "routes/sample.ts").write_text(
                f'// @deno-types="{rel_to_core}"\nconst doc = "{rel_to_core}";\n',
                encoding="utf-8",
            )
            (fake_source / "_shared/extra.txt").write_text("asset\n", encoding="utf-8")
            dest = tmp_path / "out"

            with (
                mock.patch.object(package_edge, "APP", fake_app),
                mock.patch.object(package_edge, "SOURCE", fake_source),
                mock.patch.object(package_edge, "CORE", fake_core),
                mock.patch.object(package_edge, "WEB_MODELS", fake_web_models),
            ):
                package_edge.package(dest)

            packaged_sample = (dest / "supabase/functions/api/routes/sample.ts").read_text(encoding="utf-8")
            self.assertIn('// @deno-types="../clinical-core/index.d.ts"', packaged_sample)
            self.assertIn(f'const doc = "{rel_to_core}";', packaged_sample)
            self.assertEqual((dest / "supabase/functions/api/_shared/extra.txt").read_text(encoding="utf-8"), "asset\n")


if __name__ == "__main__":
    unittest.main()
