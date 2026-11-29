"""Import a fresh, coherent Cloudflare snapshot into the backup scanner input."""
import json
from datetime import datetime, timezone
from pathlib import Path
import sys


def import_snapshot(path, output, now):
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    fetched = datetime.fromisoformat(snapshot["refreshed"].replace("Z", "+00:00"))
    if snapshot.get("source") != "OSRS Wiki API v2" or not 0 <= (now - fetched).total_seconds() <= 150:
        raise ValueError("Cloudflare latest prices are stale")
    for route in ("latest", "5m", "1h"):
        rows = snapshot[route]["data"]
        if not isinstance(rows, dict) or not rows:
            raise ValueError(f"Invalid Cloudflare {route} data")
    if not isinstance(snapshot["mapping"], list) or not snapshot["mapping"]:
        raise ValueError("Invalid Cloudflare item mapping")
    snapshot["latest"]["transport"] = "cloudflare_snapshot"
    for route in ("latest", "5m", "1h", "mapping"):
        (output / f"{route}.json").write_text(json.dumps(snapshot[route], separators=(",", ":")), encoding="utf-8")
    rolling = snapshot.get("rolling_1h") or {}
    (output / "rolling_1h.json").write_text(json.dumps(rolling, separators=(",", ":")), encoding="utf-8")
    (output / "updated.txt").write_text(fetched.isoformat() + "\n", encoding="utf-8")


if __name__ == "__main__":
    import_snapshot(Path(sys.argv[1]), Path("data"), datetime.now(timezone.utc))
