"""Export paired strings for qualified review or check a signed-off locale."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import sys

BASE = Path(__file__).resolve().parents[2] / "apps/web/src/locales"


def strings(value, path=""):
    if isinstance(value, (dict, list)):
        entries = value.items() if isinstance(value, dict) else enumerate(value)
        for key, child in entries:
            yield from strings(child, f"{path}.{key}" if path else str(key))
    else:
        yield path, str(value)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("locale", choices=("hi", "ta"))
    parser.add_argument("--check", action="store_true", help="require documented approval")
    args = parser.parse_args()
    meta = json.loads((BASE / "localeReviewManifest.json").read_text())["locales"][args.locale]
    files = [(BASE / f"{code}.json").read_bytes() for code in ("en", args.locale)]
    source, target = [dict(strings(json.loads(data))) for data in files]
    digest = hashlib.sha256(b"\0".join(files)).hexdigest()
    print(f"reviewSha256={digest}", file=sys.stderr)
    if not args.check:
        writer = csv.writer(sys.stdout)
        writer.writerow(["key", "English", args.locale, "decision", "review notes"])
        for key in sorted(source.keys() | target.keys()):
            writer.writerow([key, source.get(key), target.get(key), "", ""])
        return
    if source.keys() != target.keys() or source == target:
        sys.exit("Incomplete or placeholder locale")
    for key, text in target.items():
        def tokens(s):
            return sorted(re.findall(r"{{.*?}}", s))
        if not text.strip() or tokens(text) != tokens(source[key]):
            sys.exit(f"Empty translation or mismatched placeholders at {key}")
    if not (meta.get("pilotApproved") is True and meta.get("status") == "reviewed"
            and all(meta.get(k) for k in ("translator", "reviewer", "reviewedAt"))
            and meta.get("reviewSha256") == digest):
        sys.exit("Missing or stale review evidence")


if __name__ == "__main__":
    main()
