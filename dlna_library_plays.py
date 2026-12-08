#!/usr/bin/env python3
"""
dlna_library_plays.py — `PlaysMixin`: what was actually heard, and the
fair-shuffle batches built from it.

`play_counts(url, count, last_played)` is fed by REAL listening since
2026-12-08 (`record_play`): the renderer queue, the PWA's browser player
and Subsonic scrobble. Before that 📻 Radio added 1 to every track it
PICKED, heard or not, and nothing played in the PWA or on the Naim
counted at all — so the counts described radio picks, not listening.

The rules (what a play is, how a batch is chosen, what a round is) live in
`dlna_shuffle`, pure; this mixin only reads the inputs and writes the
outcome — `play_counts`, and `shuffle_dealt`, each source's rounds. Same
survives-`clear(udn)` contract as `album_art` / `lyrics`: a rebuild must
not forget what you have heard.
"""
from __future__ import annotations

import logging

import dlna_shuffle
from dlna_library_sql import FAVOURITES_ID
from dlna_loose_album import loose_match_sql

log = logging.getLogger("dlna.library")


class PlaysMixin:
    """See module docstring. Mixed into `LibraryDB`; relies on `self._pool`
    and on the playlist / facet readers of the other mixins."""

    def record_play(self, url: str, outcome: str) -> bool:
        """'play' → count + 1 and last_played = now; 'skip' → last_played
        only (back of the line, not a play). Anything else is ignored."""
        if not url or outcome not in ("play", "skip"):
            return False
        bump = 1 if outcome == "play" else 0
        with self._pool.write() as conn:
            conn.execute(
                "INSERT INTO play_counts (url, count, last_played) "
                "VALUES (?, ?, strftime('%s','now')) "
                "ON CONFLICT(url) DO UPDATE SET count = count + ?, "
                "last_played = strftime('%s','now')",
                (url, bump, bump))
        return True

    def play_stats(self) -> dict:
        """{url: (count, last_played)} for every track ever heard."""
        with self._pool.read() as conn:
            return _stats(conn)

    def favourite_urls(self) -> set:
        """URLs that are favourites: on the ⭐ Favourites playlist, or a
        track of a favourite album (a LocalFs album is its FOLDER)."""
        with self._pool.read() as conn:
            rows = conn.execute(
                f"""SELECT url FROM playlist_tracks WHERE pl_id = ?
                   UNION
                   SELECT t.url FROM album_favourites f
                     JOIN tracks t ON t.album_key = f.album_key
                    WHERE f.album_key != ''
                   UNION
                   SELECT t.url FROM album_favourites f
                     JOIN tracks t ON t.artist = f.artist AND t.album = f.album
                    WHERE f.album_key = ''
                   UNION
                   SELECT t.url FROM album_favourites f
                     JOIN tracks t ON {loose_match_sql("t", "f.album_key")}
                    WHERE f.album_key LIKE '~loose:%'""",
                (FAVOURITES_ID,)).fetchall()
        return {r["url"] for r in rows}

    def shuffle_source_tracks(self, source: dict) -> list | None:
        """Every track of a parsed shuffle source; None if it does not
        exist (a deleted playlist)."""
        kind = source["kind"]
        if kind == "playlist":
            pl = self.pl_get(source["id"])
            return None if pl is None else pl["tracks"]
        if kind == "genre":
            return self.genre_tracks(source["udn"], source["genre"])
        return self.decade_tracks(source["udn"], source["decade"])

    def shuffle_batch(self, source: dict, exclude=(),
                      after_artist: str = "") -> list | None:
        """The next fair-shuffle batch for `source`; None if it is gone.

        Look-then-write in ONE transaction (BEGIN IMMEDIATE): the rounds
        are read, the batch picked and the deals stamped together, so the
        browser and the Naim asking for the same playlist at once cannot
        both deal the same tracks. `dealt_at` comes from SQLite's clock —
        the same one `record_play` stamps `last_played` with, which the
        "heard since dealt" comparison depends on."""
        tracks = self.shuffle_source_tracks(source)
        if tracks is None:
            return None
        favs = self.favourite_urls()
        key = dlna_shuffle.source_key(source)
        with self._pool.write() as conn:
            conn.execute("BEGIN IMMEDIATE")
            top, rounds = _rounds(conn, key)
            batch, memo = dlna_shuffle.pick_batch(
                tracks, _stats(conn), favs, exclude=exclude, rounds=rounds,
                after_artist=after_artist)
            for pool, (restarted, cur, prev) in memo.items():
                rnd = top.get(pool) or 1
                if restarted:
                    rnd += 1
                    conn.execute("DELETE FROM shuffle_dealt WHERE source=? "
                                 "AND pool=? AND round < ?", (key, pool, rnd - 1))
                conn.executemany(
                    "INSERT OR REPLACE INTO shuffle_dealt (source, pool, url, "
                    "round, dealt_at) VALUES (?, ?, ?, ?, strftime('%s','now'))",
                    [(key, pool, u, rnd) for u in cur])
                conn.executemany(
                    "UPDATE shuffle_dealt SET dealt_at = strftime('%s','now') "
                    "WHERE source=? AND pool=? AND url=? AND round=?",
                    [(key, pool, u, rnd - 1) for u in prev])
                if restarted:
                    log.info(f"shuffle 🔀 new {pool} round {rnd} for {key}")
        return batch


def _stats(conn) -> dict:
    rows = conn.execute(
        "SELECT url, count, last_played FROM play_counts").fetchall()
    return {r["url"]: (r["count"], r["last_played"]) for r in rows}


def _rounds(conn, key: str) -> tuple[dict, dict]:
    """({pool: current round number}, {pool: {"cur": {url: dealt_at},
    "prev": {url: dealt_at}}}) for one source."""
    rows = conn.execute(
        "SELECT pool, url, round, dealt_at FROM shuffle_dealt WHERE source=?",
        (key,)).fetchall()
    top: dict = {}
    for r in rows:
        top[r["pool"]] = max(top.get(r["pool"], 0), r["round"])
    rounds: dict = {}
    for r in rows:
        which = {top[r["pool"]]: "cur", top[r["pool"]] - 1: "prev"}.get(r["round"])
        if which:
            rounds.setdefault(r["pool"], {"cur": {}, "prev": {}})[which][r["url"]] = r["dealt_at"]
    return top, rounds
