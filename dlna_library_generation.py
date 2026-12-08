#!/usr/bin/env python3
"""
dlna_library_generation.py — `GenerationMixin`: has this library changed?

One number per library udn (`library_generation`) that goes up by 1 each
time a scan actually CHANGED tracks — a file added, removed, or retagged so
its row differs. A scan that changed nothing, including a forced rebuild of
an untouched library, leaves it alone. Asked for by rAudio
(docs/gateway-note-library-events.md, RA-96) and used by the PWA: a client
remembers the number when it loads its lists, and a higher one means those
lists are stale — even when it slept through the change and missed the
`library` event.

The bump happens INSIDE the scan's own write (`bump_generation(conn, …)`),
so it is as durable as the change it reports, and a scan run by
`tools/localfs_scan.py` in another process bumps it too; the in-process
check (`dlna_generation_check`) turns that into an event.

Survives `clear(udn)`: it counts changes, it is not derived from `tracks`.
"""
from __future__ import annotations

_BUMP = ("INSERT INTO library_generation (udn, generation, changed_at) "
         "VALUES (?, 1, strftime('%s','now')) "
         "ON CONFLICT(udn) DO UPDATE SET generation = generation + 1, "
         "changed_at = strftime('%s','now')")


class GenerationMixin:
    """See module docstring. Mixed into `LibraryDB`; relies on `self._pool`."""

    @staticmethod
    def bump_generation(conn, udn: str) -> None:
        """+1 for `udn`, on the CALLER's connection (inside its write)."""
        conn.execute(_BUMP, (udn,))

    def bump_generation_now(self, udn: str) -> None:
        """+1 for `udn` in a write of its own (the UPnP crawl's end)."""
        with self._pool.write() as conn:
            conn.execute(_BUMP, (udn,))

    def generations(self) -> dict:
        """{udn: (generation, changed_at)} for every library that changed
        at least once."""
        with self._pool.read() as conn:
            rows = conn.execute("SELECT udn, generation, changed_at "
                                "FROM library_generation").fetchall()
        return {r["udn"]: (r["generation"], r["changed_at"]) for r in rows}

    def library_state(self, udn: str) -> dict:
        """What `/api/index/status?udn=` adds to the indexer's state:
        `db_tracks`, `generation` (0 = never changed, or unknown udn) and
        `changed_at` (unix seconds, or None)."""
        if not udn:
            return {"db_tracks": 0, "generation": 0, "changed_at": None}
        with self._pool.read() as conn:
            row = conn.execute("SELECT generation, changed_at FROM "
                               "library_generation WHERE udn = ?",
                               (udn,)).fetchone()
        return {"db_tracks": self.track_count(udn),
                "generation": row["generation"] if row else 0,
                "changed_at": row["changed_at"] if row else None}
