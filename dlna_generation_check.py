#!/usr/bin/env python3
"""
dlna_generation_check.py — turn a library generation going up into ONE
`library` event: `{"type": "library", "udn": …, "generation": n}`.

`check()` reads every stored generation (`DB.generations()`), compares it
with what it saw last, and publishes an event for each library that went
up. The first check only takes the baseline. It is called:

  * right after every in-process scan (`dlna_localfs_autoscan.run_scan`,
    the UPnP crawl) — the event follows the change at once;
  * every `LIBRARY_CHECK_SEC` (30 s) on a daemon thread — which is what
    catches a scan run by `tools/localfs_scan.py` in ANOTHER process, the
    one writer this process can't hear. One place covers all three paths.

At most one event per change, never per album: a scan bumps the number
once, and `check()` holds the lock while it compares, so a scan finishing
during the periodic check can't be announced twice.

A client that missed the event (asleep, reconnecting) is not relying on
it: the generation is also on `/api/index/status` and `/api/servers`.
"""
from __future__ import annotations

import logging
import os
import threading
import time

log = logging.getLogger("dlna.library")


def _read_generations() -> dict:
    from dlna_library import DB
    return DB.generations()


def _publish(event: dict) -> None:
    from dlna_events import EVENTS
    EVENTS.publish(event)


class LibraryChanges:
    def __init__(self, read=_read_generations, publish=_publish):
        self._read, self._publish = read, publish
        self._seen: dict | None = None
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None

    def check(self) -> list:
        """Publish one event per library whose generation went up since the
        last check; returns them. The first call only records the baseline."""
        try:
            gens = self._read()
        except Exception as e:                                # noqa: BLE001
            log.warning(f"library-change check failed: {e!r}")
            return []
        events = []
        with self._lock:
            if self._seen is None:
                self._seen = {udn: g for udn, (g, _) in gens.items()}
                return []
            for udn, (gen, _) in gens.items():
                if gen > self._seen.get(udn, 0):
                    self._seen[udn] = gen
                    events.append({"type": "library", "udn": udn,
                                   "generation": gen})
        for e in events:
            log.info(f"library ↑ {e['udn']} is now generation "
                     f"{e['generation']} — telling clients")
            self._publish(e)
        return events

    def start(self, interval: float | None = None) -> None:
        """Take the baseline NOW (before any boot scan can bump it, so that
        scan is announced too), then check every `interval` seconds."""
        if self._thread is not None:
            return
        self.check()
        every = interval if interval is not None else float(
            os.environ.get("LIBRARY_CHECK_SEC", "30") or 30)
        if every <= 0:
            return

        def _loop():
            while True:
                time.sleep(every)
                self.check()
        self._thread = threading.Thread(target=_loop, daemon=True,
                                        name="library-changes")
        self._thread.start()


CHANGES = LibraryChanges()
