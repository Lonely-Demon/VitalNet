"""Build a self-contained Supabase project with the tested clinical-core output."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil

APP = Path(__file__).resolve().parent
SOURCE = APP / "supabase/functions/api"
CORE = APP.parents[1] / "packages/clinical-core/dist"
WEB_MODELS = APP.parent / "web/public/models"


def package(destination: Path) -> None:
    # Only populate a new directory. Stale assets from a past release must
    # never make their way into a new deployment.
    project = destination / "supabase"
    project.mkdir(parents=True, exist_ok=False)
    shutil.copyfile(APP / "supabase/config.toml", project / "config.toml")
    function = project / "functions/api"
    core = function / "clinical-core"
    core.mkdir(parents=True)
    for name in ("index.js", "index.d.ts"):
        shutil.copyfile(CORE / name, core / name)

    for name in ("features_config.json", "triage_trees.json"):
        asset = Path("_shared/models") / name
        if json.loads((SOURCE / asset).read_bytes()) != json.loads((WEB_MODELS / name).read_bytes()):
            raise ValueError(f"Browser and Edge model artifacts differ: {name}")
        (function / asset).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(SOURCE / asset, function / asset)

    config = json.loads((SOURCE / "deno.json").read_bytes())
    original_types = CORE / "index.d.ts"
    config["imports"]["@vitalnet/clinical-core"] = "./clinical-core/index.js"
    (function / "deno.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    shutil.copyfile(SOURCE / "deno.lock", function / "deno.lock")

    # Keep the CLI upload inside the function directory, including any
    # Deno type directives that would otherwise point outside its project.
    deno_types_re = re.compile(r'(//\s*@deno-types=")([^"]*)(")')
    candidates = [
        *SOURCE.glob("*.ts"),
        *SOURCE.glob("routes/**/*.ts"),
        *(p for p in SOURCE.glob("_shared/**/*") if p.is_file()),
    ]
    for path in candidates:
        if path.name.endswith(".test.ts"):
            continue
        relative = path.relative_to(SOURCE)
        if relative.parts[:2] == ("_shared", "models"):
            continue
        output = function / relative
        output.parent.mkdir(parents=True, exist_ok=True)
        if path.suffix != ".ts":
            shutil.copyfile(path, output)
            continue
        content = path.read_text(encoding="utf-8")
        old_types = os.path.relpath(original_types, path.parent).replace("\\", "/")
        new_types = os.path.relpath(core / "index.d.ts", output.parent).replace("\\", "/")
        content = deno_types_re.sub(
            lambda m: f"{m.group(1)}{m.group(2).replace(old_types, new_types)}{m.group(3)}",
            content,
        )
        output.write_text(content, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    package(parser.parse_args().destination)
