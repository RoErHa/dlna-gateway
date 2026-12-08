#!/usr/bin/env python3
"""
dlna_loose_album.py — the album of a file that has no folder.

On a LocalFs library an album IS a folder (`album_key`, see
`localfs_tags._album_key_for`). A file straight in the root of the music
or audiobook folder has no folder, so its `album_key` is `''` — and until
2026-12-08 every album list dropped those rows (`album_key != ''`). The
tags were used for the track itself but never for an album: a root-level
track counted towards its artist's album total and was missing from the
artist's page, and the eleven single-file audiobooks in the root were in
no list on any surface (PWA, Naim, CarPlay). rAudio's
docs/gateway-note-edits.md (B) found it.

The rule: **no folder → the tags decide.** A root-level file's album is
its `(artist, album)` — the rule every non-LocalFs source already uses —
and a blank album tag falls back to the file's title (a single-file book,
a loose single). Two things make it safe:

* **Artist + album, never album alone**, so two root files tagged
  "Greatest Hits" by different artists stay two albums.
* **The key is worked out when a list is READ, never stored.** An edit in
  the PWA changes a track's tags but not its `album_key`; a stored key
  would go stale on the first edit. The cost is that an edit to a loose
  track's artist or album gives its album a NEW key — a favourite saved
  under the old one no longer matches. The `library` event that edit now
  sends tells clients to reload.

The key: ``~loose:<len(artist)>:<artist>/<album or title>``. The length
prefix makes it collision-free without a control character (`("A / B",
"C")` and `("A", "B / C")` differ), it is printable (it travels in JSON
and inside the base64 Naim / Subsonic ids), and it can never be a real
folder: `album_key` is a path relative to the root, and no tool writes a
folder named `~loose:…`. Clients treat it as opaque.

Root-level TRACK rows keep `album_key = ''` on purpose. A book's resume
slot is derived from a track's key (`dlna_book_key.book_key`, the PWA's
`_abBookKey`, rAudio's `Track.bookKey`): a root book resumes by its URL
and must keep doing so. Only album ROWS carry this key; `position_get`
maps it back to the URLs.

Pure: SQL-fragment builders and their Python twin. No I/O.
"""
from __future__ import annotations

PREFIX = "~loose:"


def loose_key(artist: str | None, album: str | None,
              title: str | None) -> str:
    """The album key of a root-level file. MUST equal `album_id_sql` for
    the same row — `tests/test_loose_albums.py` checks both against
    SQLite."""
    artist = artist or ""
    return f"{PREFIX}{len(artist)}:{artist}/{album or title or ''}"


def is_loose(key: str | None) -> bool:
    return bool(key) and key.startswith(PREFIX)


def _loose_sql(a: str) -> str:
    return (f"'{PREFIX}'||length(COALESCE({a}.artist,''))||':'"
            f"||COALESCE({a}.artist,'')||'/'"
            f"||COALESCE(NULLIF({a}.album,''),{a}.title,'')")


def album_id_sql(a: str = "t") -> str:
    """SQL: the album a LocalFs row belongs to — its folder, or for a
    root-level row the loose key. Use it wherever a list SELECTs or
    GROUPs by `album_key`."""
    return (f"(CASE WHEN {a}.album_key<>'' THEN {a}.album_key "
            f"ELSE {_loose_sql(a)} END)")


def loose_match_sql(a: str = "t", key: str = "?") -> str:
    """SQL condition: this row belongs to the loose album `key` (a bound
    `?` by default, or a column such as `f.album_key`). Root rows only, so
    the (udn, album_key) index narrows it to a handful before the
    expression is evaluated."""
    return f"({a}.album_key='' AND {_loose_sql(a)}={key})"
