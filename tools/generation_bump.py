"""
tools/generation_bump.py — lets a tool that changes track metadata
outside a scan tell clients the library changed.

Not a tool: a shim so the standalone tools (run as `python3 tools/x.py`,
with tools/ — not the repo — on sys.path) can reach
`dlna_library_generation.bump_for_urls` without each growing its own
sys.path block. That module imports nothing of the app, so this opens no
database and runs no migration.
"""
import sys
from pathlib import Path

_REPO = str(Path(__file__).resolve().parent.parent)
if _REPO not in sys.path:
    sys.path.insert(0, _REPO)

from dlna_library_generation import bump_for_urls  # noqa: E402

__all__ = ["bump_for_urls", "report"]


def report(conn, urls) -> None:
    """Bump once per library for every url this run changed, and say so."""
    udns = bump_for_urls(conn, urls)
    if udns:
        print(f"library generation +1 for {len(udns)} "
              f"librar{'y' if len(udns) == 1 else 'ies'} — clients reload")
