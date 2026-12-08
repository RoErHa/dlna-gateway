#!/usr/bin/env python3
"""
dlna_localfs_autoscan.py — new music appears by itself (2026-12-08).

Before this, files added to a LocalFs root were only seen at the next
restart, a rebuild from the PWA, or a hand-run `tools/localfs_scan.py`:
`LocalFsProvider.watch_changes()` (the FSEvents watcher) existed but
nothing switched it on. `AutoScan` switches it on for the music and
audiobook roots and runs ONE incremental rescan once the files have been
quiet for `LOCALFS_AUTOSCAN_DELAY_SEC` (60 s; `0` = off). Copying an album
fires hundreds of file events; they collapse into a single scan.

An incremental rescan only re-reads files whose (mtime, size) moved, so a
scan after a small change costs a walk of the tree and little else.

`run_scan` is the ONE way the process scans a LocalFs root — boot, the
watcher and `/api/index/rebuild` all go through it: a per-root lock keeps
two scans of one root from interleaving their writes, and every scan ends
with `CHANGES.check()`, so a scan that changed tracks is announced at once
as a `library` event.

A volume that goes away mid-watch makes the next rescan fail its probe;
that is logged and nothing is removed (the walk-trust rules in
`dlna_walk` already refuse to read an unreadable tree as empty).
"""
from __future__ import annotations

import logging
import os
import threading
import time

log = logging.getLogger("dlna.localfs")

_LOCKS: dict = {}
_LOCKS_GUARD = threading.Lock()


def scan_lock(udn: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(udn, threading.Lock())


def run_scan(provider, *, force: bool = False) -> dict:
    """Rescan one root under its lock, then announce any change."""
    from dlna_generation_check import CHANGES
    with scan_lock(provider.udn):
        stats = provider.rescan(force=force)
    CHANGES.check()
    return stats


def autoscan_delay() -> float:
    try:
        return max(0.0, float(os.environ.get("LOCALFS_AUTOSCAN_DELAY_SEC",
                                             "60") or 0))
    except ValueError:
        return 60.0


class AutoScan:
    """Debounced rescan of one provider's root on file changes."""

    def __init__(self, provider, name: str, delay: float | None = None,
                 scan=run_scan):
        self._provider, self._name = provider, name
        self._delay = autoscan_delay() if delay is None else delay
        self._scan = scan
        self._lock = threading.Lock()
        self._pending = 0
        self._due = 0.0
        self._worker: threading.Thread | None = None

    def start(self) -> bool:
        """Start watching. False (and a log line) when it can't."""
        if self._delay <= 0:
            log.info(f"{self._name}: auto-scan off (LOCALFS_AUTOSCAN_DELAY_SEC=0)")
            return False
        try:
            self._provider.watch_changes(self.poke)
        except NotImplementedError as e:
            log.info(f"{self._name}: auto-scan unavailable — {e}")
            return False
        except Exception as e:                                # noqa: BLE001
            log.warning(f"{self._name}: could not watch "
                        f"{self._provider.root} for changes: {e!r}")
            return False
        log.info(f"{self._name}: watching {self._provider.root} — new or "
                 f"changed files are scanned {self._delay:.0f}s after the last")
        return True

    def poke(self) -> None:
        """A file changed. Called from the watcher's thread, often."""
        with self._lock:
            self._pending += 1
            self._due = time.monotonic() + self._delay
            if self._worker is not None:
                return
            self._worker = threading.Thread(target=self._wait, daemon=True,
                                            name="localfs-autoscan")
            self._worker.start()

    def _wait(self) -> None:
        while True:
            with self._lock:
                left = self._due - time.monotonic()
                if left <= 0:
                    n, self._pending, self._worker = self._pending, 0, None
                    break
            time.sleep(min(left, 5.0))
        log.info(f"{self._name}: {n} file change(s) settled — rescanning")
        try:
            stats = self._scan(self._provider)
            log.info(f"{self._name}: auto-scan done: new={stats.get('new', 0)} "
                     f"changed={stats.get('changed', 0)} "
                     f"removed={stats.get('removed', 0)}")
        except Exception as e:                                # noqa: BLE001
            log.warning(f"{self._name}: auto-scan failed: {e}")
