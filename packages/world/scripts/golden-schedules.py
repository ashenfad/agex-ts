"""Regenerate world definition cases with a nontainer checkout and its Python.

python packages/world/scripts/golden-schedules.py PATH_TO_NONTAINER
"""

import json
import subprocess
import sys
from pathlib import Path

repo = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(repo))
from nontainer.schedule_specs import parse_schedule  # noqa: E402

home = "# home=main since=2026-01-01T00:00Z"
cases = {
    "unowned": "# hand written\n@daily  echo 'a # b'\n",
    "owned": f"{home}\n*/5 * * * * run-ts check.ts",
    "outside": "# home=other since=2026-01-01T03:00+03:00 paused=true\n@weekly date",
    "paused": f"{home} paused=true notify=none\n@hourly check",
    "explicit": f"{home} writes=true timeout=1h30m\r\n# keep this\r\n* * * * *  a | b\r\n",
    "one-shot": f"{home} late=1d tz=Europe/Berlin\n@at 2026-12-11T09:00:17 echo café",
    "dst": f"{home} tz=America/New_York\n30 * * * * check",
    "named": f"{home}\n5,35   6-8/2  13 JAN-MAR SUN echo  a  b",
    "no-since": "# home=main\n@daily run",
    "bad-home": "# home=../main\n@daily run",
    "bad-time": "# since=tomorrow\n@daily run",
    "timezone": "# tz=Local\n@daily run",
    "bom": "\ufeff# home=main since=2026-01-01T00:00Z\n@hourly run",
    "form-feed": "@daily run\f@weekly run",
    "impossible": "0 9 30 FEB * run",
    "missing-time": "@at run",
    "unknown-macro": "@reboot run",
    "empty-option": "# writes=\n@daily run",
    "multiple": "@daily run\n@weekly run",
    "missing": "@hourly",
    "duplicate": "# writes=true\n# writes=false\n@daily run",
    "jitter": "# jitter=10s\n@daily run",
    "unknown": "# retries=3\n@daily run",
    "boolean": "# paused=no\n@daily run",
    "notify": "# notify=change\n@daily run",
    "overlap": "# overlap=replace\n@daily run",
    "timeout": "# timeout=0s\n@daily run",
    "duration": "# timeout=2m1h\n@daily run",
    "recurring-late": "# late=30m\n@daily run",
    "too-late": "# late=1d1s\n@at 2026-01-02T12:00 run",
    ".hidden": "@daily run",
    "nul": "@daily echo \0",
}


def expected(name, raw):
    try:
        spec = parse_schedule(name, raw, "main")
    except ValueError as exc:
        return {"error": str(exc)}
    return {
        "spec": {
            "path": spec.path,
            "home": spec.home,
            "since": spec.since,
            "when": spec.when,
            "command": spec.command,
            "tz": spec.tz,
            "notify": spec.notify,
            "overlap": spec.overlap,
            "timeout": spec.timeout,
            "writes": spec.writes,
            "paused": spec.paused,
            "late": spec.late,
            "at": spec.at,
            "revision": spec.revision,
            "state": spec.state,
            "shortestGapSeconds": spec.shortest_gap,
            "canWrite": spec.can_write,
        }
    }


commit = subprocess.check_output(
    ["git", "-C", repo, "rev-parse", "HEAD"], text=True
).strip()
data = {
    "commit": commit,
    "session": "main",
    "cases": [{"name": k, "raw": v, **expected(k, v)} for k, v in cases.items()],
}
out = Path(__file__).resolve().parents[1] / "tests/schedules-corpus/definitions.json"
out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
