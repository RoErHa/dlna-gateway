#!/usr/bin/env python3
"""
dlna_library.py — SQLite music library index, FTS5 search, playlists.

`LibraryDB` is the single DB handle the whole gateway shares. It is
assembled from one mixin per responsibility rather than defined inline:
until 2026-08-20 this file was 2,912 lines and `LibraryDB` a 95-method
God Object spanning tracks, browse, videos, geocoding, playlists,
lyrics, favourites, radio, audiobook positions, book metadata, device
roles, schema DDL and migrations.

    dlna_library_sql.py           pure helpers (no I/O, no DB)
    dlna_library_schema.py        SchemaMixin       CREATE TABLE/INDEX
    dlna_library_migrations.py    MigrationsMixin   in-place migrations + FTS heal
    dlna_library_tracks.py        TracksMixin       tracks + metadata_overrides
    dlna_library_browse.py        BrowseMixin       artists/albums/genres/search/radio
    dlna_library_videos.py        VideosMixin       GWMovies index + geocode cache
    dlna_library_collections.py   CollectionsMixin  favs/lyrics/positions/roles
    dlna_library_playlists.py     PlaylistsMixin    playlists (via Collections)
    dlna_library_languages.py     LanguagesMixin    audiobook language (🌐)
    dlna_library_plays.py         PlaysMixin        plays heard + fair-shuffle batches
    dlna_library_generation.py    GenerationMixin   has this library changed? (+1 per scan)

MIXINS, NOT COLLABORATORS — deliberately. The composed class keeps the
exact same public surface, so every `DB.<method>` call site (~240 of
them across the app, the tools and the test suite) and every
`db._pool` reach-in is unchanged by the split. Splitting into
collaborator objects would have meant `DB.tracks.upsert(...)` and a
rewrite of all of them.

MRO note: the mixins are siblings (a few inherit one that was split off
them), and no method name is defined twice — so resolution order is irrelevant to
behaviour and cross-mixin calls (`BrowseMixin` → `run_with_fts_heal` on
`MigrationsMixin`, say) simply resolve on the composed class.
`tests/run_all.py` (section T3.2b) asserts both properties, plus that the
public surface and the helper re-exports survived the split.

`DB` IS LAZY. Importing this module — or anything that reaches it, which
is most of the app — opens NOTHING. The handle is constructed on the first
attribute access (`get_db()` under the hood), so `_init_schema` and every
pending migration run when someone actually asks for data, not as a side
effect of an import. Until 2026-08-26 `DB = LibraryDB()` ran at import, so
a test, a tool or a REPL in the repo dir silently migrated the LIVE
`library.db` just by importing the module.

The gateway opens it deliberately at boot (`start_background_services`)
rather than letting the first request pay for the migrations mid-flight.
New code should call `get_db()`; `DB` stays because ~240 call sites spell
it that way and the proxy makes them all correct for free.

Class Indexer crawls a MediaServer and populates the DB.

Standalone test:
    python dlna_library.py
"""
import logging
import os
import threading

from dlna_config import DB_FILE
from db_pool import Pool

from dlna_library_browse import BrowseMixin
from dlna_library_artists import ArtistsMixin
from dlna_library_credits import CreditsMixin
from dlna_library_collections import CollectionsMixin
from dlna_library_languages import LanguagesMixin
from dlna_library_migrations import MigrationsMixin
from dlna_library_plays import PlaysMixin
from dlna_library_generation import GenerationMixin
from dlna_library_schema import SchemaMixin
from dlna_library_tracks import TracksMixin
from dlna_library_videos import VideosMixin

# Re-exported so the historical `from dlna_library import _dedup_clause`
# / `FAVOURITES_ID` import form keeps working.
from dlna_library_sql import (  # noqa: F401  (re-export)
    FAVOURITES_ID,
    _dedup_clause,
    _dur_to_secs,
    _is_localfs,
    _localfs_album_artist,
    _localfs_album_name,
    _norm_title,
)

log = logging.getLogger("dlna.library")


# ── LibraryDB ─────────────────────────────────────────────────────

class LibraryDB(SchemaMixin, MigrationsMixin, TracksMixin,
               ArtistsMixin, CreditsMixin,
                BrowseMixin, VideosMixin, CollectionsMixin,
                LanguagesMixin, PlaysMixin, GenerationMixin):
    """
    Thread-safe SQLite wrapper for:
      - Track index (tracks + FTS5)          → TracksMixin / BrowseMixin
      - Playlists (playlists + playlist_tracks) → PlaylistsMixin (via CollectionsMixin)
      - Videos, favourites, lyrics, positions   → see module docstring

    Uses db_pool.Pool for connection management:
      - Reads are concurrent (WAL mode)
      - Writes are serialized (write lock)
    """

    def __init__(self, db_file: str = DB_FILE):
        self._pool = Pool(db_file)
        self._init_schema()


# ── Composition root ──────────────────────────────────────────────
# The LibraryDB singleton is the shared DB handle. Indexer and
# AlbumArtFetcher and DeviceRoleCache are owned components, each
# wired to DB here so their modules don't need to know about
# singleton patterns (and they stay unit-testable in isolation).

_db_instance: LibraryDB | None = None
_db_lock = threading.Lock()


def get_db() -> LibraryDB:
    """The process-wide `LibraryDB`, opened on FIRST CALL, never at import.

    Double-checked under a lock: `LibraryDB()` runs `_init_schema` and every
    pending migration, and two threads racing that would run the migrations
    twice against one file."""
    global _db_instance
    if _db_instance is None:
        with _db_lock:
            if _db_instance is None:          # another thread may have won
                _db_instance = LibraryDB()
    return _db_instance


def _reset_db_singleton() -> None:
    """TEST ONLY — forget the handle so the next access builds a new one.

    Never called by the application. The gateway holds one DB for the life
    of the process; swapping it under live threads would hand a closed pool
    to whoever is mid-query."""
    global _db_instance
    with _db_lock:
        _db_instance = None


class _LazyDB:
    """`DB` — the name every call site uses, resolved on first attribute
    access instead of at import.

    Deliberately a PROXY rather than a module-level `__getattr__` (PEP 562):
    nearly every consumer spells it `from dlna_library import DB`, which a
    module `__getattr__` would resolve — and therefore construct — the moment
    that consumer is imported. Binding a proxy keeps the whole import graph
    cold until someone asks the DB a question.

    It forwards writes as well as reads, and that is load-bearing rather
    than tidiness: the suite patches methods straight onto this object
    (`mock.patch.object(dlna_asgi.DB, "all_artists", ...)`), and mock does
    `setattr` then `delattr` on exit. A proxy that refused either would
    break ~12 existing tests. `_pool` reach-ins forward the same way."""

    __slots__ = ()

    def __getattr__(self, name):
        return getattr(get_db(), name)

    def __setattr__(self, name, value):
        setattr(get_db(), name, value)

    def __delattr__(self, name):
        delattr(get_db(), name)

    def __repr__(self):
        state = "open" if _db_instance is not None else "not yet opened"
        return f"<LibraryDB proxy ({state})>"


DB = _LazyDB()

from dlna_devices      import DeviceRoleCache
from dlna_indexer      import Indexer, IndexState  # noqa: F401 re-exported
from dlna_art_fetcher  import AlbumArtFetcher

DEVICE_ROLES     = DeviceRoleCache(DB)
INDEXER          = Indexer(DB)
ART_FETCHER      = AlbumArtFetcher(DB)


# ── Standalone test ───────────────────────────────────────────────

def _test():
    """Standalone smoke test — `python dlna_library.py`.

    Was broken from the db_pool migration until 2026-08-20: it still
    reached for `db._db_file`, `db._lock` and `db._connect()`, none of
    which have existed since Pool took over connection management (the
    T3.2 checks in tests/run_all.py assert their ABSENCE). It now uses
    the public Pool surface, so the command CLAUDE.md documents works."""
    from dlna_config import setup_logging
    setup_logging(debug=True)
    log.info("=== dlna_library self-test ===")

    db = LibraryDB()
    db_file = db._pool.db_file
    log.info(f"DB file : {db_file}  exists={os.path.exists(db_file)}")
    log.info(f"Composed from: "
             f"{', '.join(c.__name__ for c in LibraryDB.__mro__ if c.__name__.endswith('Mixin'))}")

    pls = db.pl_list()
    log.info(f"Playlists ({len(pls)}):")
    for p in pls:
        log.info(f"  {p['name']}  ({p['count']} tracks)")

    with db._pool.read() as conn:
        udns = conn.execute(
            "SELECT udn, COUNT(*) as n FROM tracks GROUP BY udn").fetchall()

    if udns:
        log.info("Track index:")
        for row in udns:
            log.info(f"  {row['udn'][:40]}  → {row['n']} tracks")
            log.info(f"    Albums: {db.album_count(row['udn'])}")
    else:
        log.info("Track index: empty (not yet indexed)")

    log.info("PASS — dlna_library OK")


if __name__ == "__main__":
    _test()
