#!/usr/bin/env python3
"""
dlna_library_browse.py — `BrowseMixin`: the artist/album read paths
the PWA, the Naim UPnP tree and the Subsonic API browse through —
artists, albums, the letter bar and FTS5 search.

Split out of dlna_library.py (2026-08-20). See dlna_library_schema.py
for why these are mixins rather than collaborators. The tag-sliced
facets (genres, decades, their track listings and the radio picker)
moved to `dlna_library_facets.FacetsMixin`, which this class INHERITS —
so `LibraryDB`'s composition and the public method surface are unchanged.

Two cross-cutting rules live here rather than in the callers:
  * `_dedup_clause` hides lower-quality duplicate rows (16-bit next to
    24-bit) from BROWSE views only — playlists and radio must still see
    every URL.
  * `_is_localfs(udn)` switches album identity from (artist, album) to
    the FOLDER (`album_key`), which is what makes a Various-Artists
    compilation resolve as one album.
"""
from __future__ import annotations

import logging

from dlna_book_key import book_key
from dlna_library_search import SearchMixin
from dlna_library_sql import (
    _ALBUM_EDITION_YEAR,
    _ALBUM_ORIGINAL_YEAR,
    _EFFECTIVE_YEAR,
    _dedup_clause,
    _is_localfs,
    _localfs_album_artist,
    VARIOUS_ARTISTS,
    _localfs_album_group,
    is_own_album,
    _localfs_album_name,
    artist_album_count,
)
from dlna_loose_album import album_id_sql, is_loose, loose_match_sql

log = logging.getLogger("dlna.library")


class BrowseMixin(SearchMixin):
    """See module docstring. Mixed into `LibraryDB`; never instantiated
    on its own — it relies on `self._pool` from the host class."""

    def primary_udn(self, among=None) -> str:
        """The udn of the library to expose as 'the' gateway MediaServer —
        the server owning the most tracks (in this single-library deployment,
        the LocalFs backend). Used by the gateway-as-MediaServer UPnP browse
        (api_upnp._gw_browse) to back the Artists/Albums/Genres tree. Returns
        '' when no library is indexed yet.

        `among` restricts the answer to the udns actually SERVING: `tracks`
        outlives its files, so an unmounted volume still owns the most rows.
        Empty `among` = nothing is serving → ''. See api_upnp_ids.music_udn."""
        with self._pool.read() as conn:      # a handful of udns: rank them all
            rows = conn.execute("SELECT udn FROM tracks GROUP BY udn "
                                "ORDER BY COUNT(*) DESC").fetchall()
        return next((r["udn"] for r in rows if among is None or r["udn"] in among), "")
    def all_artists(self, udn: str) -> list:
        """Return all artists with album/track counts. Track count is
        the browse-visible (deduped) count."""
        dedup = _dedup_clause("t")
        with self._pool.read() as conn:
            rows = conn.execute(
                f"""SELECT t.artist,
                          {artist_album_count(udn)} as album_count,
                          COUNT(*) as track_count,
                          MAX(t.art) as art
                   FROM tracks t
                   WHERE t.udn=? AND t.artist != ''
                     AND {dedup}
                   GROUP BY t.artist
                   ORDER BY t.artist COLLATE NOCASE""",
                (udn,)).fetchall()
        return [dict(r) for r in rows]
    def album_tracks(self, udn: str, artist: str, album: str,
                     album_key: str = "") -> list:
        """Return all tracks for an album, with lower-quality 16/24-bit
        duplicates hidden from the browse view (see `_dedup_clause`).

        Two addressing modes:
          * `album_key` set → folder-based identity (LocalFs). Returns
            every track in that folder, ordered by `file_path` so
            disc/track order is preserved. This is what makes a
            Various-Artists compilation open as one album.

            A NAMED `artist` narrows to that performer — so a
            compilation opened from an artist shows their track, not all
            356. `Various Artists` means "the folder itself" and does not
            narrow.
          * otherwise → the legacy `(artist, album)` pair (UPnP and any
            caller that hasn't moved to album_key — favourites, UPnP,
            Subsonic). Unchanged behaviour."""
        dedup = _dedup_clause("t")
        # The LEFT JOIN below is 1:1 on url, so row count is unchanged —
        # this path feeds playback (PWA, Subsonic, UPnP) and must not
        # gain or lose a track.
        cols = ("t.obj_id as id, t.url, t.title, t.artist, t.album, "
                "t.album_key, t.duration, t.art, t.mime, t.genre, "
                f"{_EFFECTIVE_YEAR} as year, NULLIF(t.year, 0) as year_edition, "
                "'audio' as type")
        with self._pool.read() as conn:
            if is_loose(album_key):
                # A root-level file's album (dlna_loose_album): one
                # artist, so no narrowing; each file resumes by its URL.
                rows = conn.execute(
                    f"""SELECT {cols} FROM tracks t
                  LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url
                       WHERE t.udn=? AND {loose_match_sql("t")} AND {dedup}
                       ORDER BY t.file_path COLLATE NOCASE, t.title""",
                    (udn, album_key)).fetchall()
                return [dict(r, book_key=r["url"]) for r in rows]
            if album_key:
                base = f"""SELECT {cols} FROM tracks t
                       LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url
                            WHERE t.udn=? AND t.album_key=? {{extra}}
                              AND {dedup}
                            ORDER BY t.file_path COLLATE NOCASE, t.title"""
                rows = []
                if artist not in ("", VARIOUS_ARTISTS):
                    # A NAMED performer narrows the folder to their tracks.
                    # `Various Artists` is the sentinel for "the folder
                    # itself" and never narrows, so the Albums view is
                    # unchanged; for a single-artist album it is a no-op.
                    rows = conn.execute(
                        base.format(extra="AND t.artist=?"),
                        (udn, album_key, artist)).fetchall()
                if not rows:
                    # Stale rather than selective — a favourite saved
                    # before a retag, an id a client cached. Narrowing may
                    # never EMPTY an album: that reads as data loss.
                    rows = conn.execute(
                        base.format(extra=""), (udn, album_key)).fetchall()
                # Each file's audiobook resume slot, decided over the WHOLE
                # folder (never the narrowed rows) so every surface agrees.
                albums = [r[0] for r in conn.execute(
                    "SELECT DISTINCT album FROM tracks "
                    "WHERE udn=? AND album_key=?", (udn, album_key))]
                return [dict(r, book_key=book_key(album_key, r["album"],
                                                  r["url"], albums))
                        for r in rows]
            else:
                rows = conn.execute(
                    f"""SELECT {cols} FROM tracks t
                  LEFT JOIN (SELECT url, year FROM metadata_overrides) m
                         ON m.url = t.url
                       WHERE t.udn=? AND t.album=?
                         AND (? = '' OR t.artist=?)
                         AND {dedup}
                       ORDER BY t.title""",
                    (udn, album, artist, artist)).fetchall()
        return [dict(r) for r in rows]
    def all_albums(self, udn: str, *, order: str = "album",
                   limit: int | None = None, offset: int = 0) -> list:
        """All distinct albums, grouping compilations under 'Various Artists'.
        Track count reflects browse-visible (deduped) tracks only.
        LocalFs sources group by FOLDER (album_key) and carry it as the
        album identity; other sources keep (artist, album) grouping.

        `order` ∈ {'album', 'artist'} chooses the sort (both COLLATE NOCASE).
        `limit`/`offset` push pagination into SQL so a paged consumer
        (Subsonic getAlbumList2) fetches one page's worth of rows instead of
        the whole library per page. `limit=None` returns everything (default)."""
        order_sql = ("artist COLLATE NOCASE, album COLLATE NOCASE"
                     if order == "artist" else "album COLLATE NOCASE")
        page_sql = ""
        extra: tuple = ()
        if limit is not None:
            page_sql = " LIMIT ? OFFSET ?"
            extra = (int(limit), max(0, int(offset)))
        dedup = _dedup_clause("t")
        with self._pool.read() as conn:
            if _is_localfs(udn):
                rows = conn.execute(
                    f"""SELECT {album_id_sql("t")} as album_key,
                              {_localfs_album_name("t")} as album,
                              {_localfs_album_artist("t")} as artist,
                              COUNT(*) as track_count,
                              MAX(t.art) as art,
                              {_ALBUM_EDITION_YEAR} as year,
                              {_ALBUM_ORIGINAL_YEAR} as year_original
                       FROM tracks t
                  LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url
                       WHERE t.udn=?
                         AND {dedup}
                       GROUP BY {_localfs_album_group("t")}
                       ORDER BY {order_sql}{page_sql}""",
                    (udn,) + extra).fetchall()
            else:
                rows = conn.execute(
                    f"""SELECT t.album,
                              CASE WHEN COUNT(DISTINCT t.artist) > 1
                                   THEN 'Various Artists'
                                   ELSE MAX(t.artist) END as artist,
                              COUNT(*) as track_count,
                              MAX(t.art) as art,
                              {_ALBUM_EDITION_YEAR} as year,
                              {_ALBUM_ORIGINAL_YEAR} as year_original
                       FROM tracks t
                  LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url
                       WHERE t.udn=? AND t.album != ''
                         AND {dedup}
                       GROUP BY t.album
                       ORDER BY {order_sql}{page_sql}""",
                    (udn,) + extra).fetchall()
        return [dict(r) for r in rows]
    def artist_albums(self, udn: str, artist: str) -> list:
        """All albums for a given artist, A-Z, from THAT ARTIST'S point of
        view: each row reports the QUERIED artist and the count of THEIR
        tracks in the folder, not the folder's `Various Artists`
        aggregate.

        The PWA, the Naim's UPnP tree and CarPlay all build their album
        link from this row's `artist`, so this one choice is what makes
        `album_tracks` narrow on all three without any of them knowing
        the rule exists. `HAVING track_count > 0` keeps out folders where
        none of the tracks are theirs. Non-localfs sources keep the
        legacy (artist, album) grouping. See CLAUDE.md, "Show me this
        artist".

        ORDERED OLDEST FIRST (2026-09-21), because an artist page is a
        career and reads best in the order the records were made. The
        year is the EFFECTIVE year — MIN of the file tag and the
        MusicBrainz original, the same rule the decade browse uses — so
        a 2011 remaster of a 1975 album sits at 1975 rather than at the
        end. `year IS NULL` sorts first in SQLite's ASC, hence the
        explicit leading term: an undated album goes LAST, since
        placing it first would misrepresent it as the earliest work."""
        dedup = _dedup_clause("t")
        with self._pool.read() as conn:
            if _is_localfs(udn):
                rows = conn.execute(
                    f"""SELECT {album_id_sql("t")} as album_key,
                              {_localfs_album_name("t")} as album,
                              ? as artist,
                              SUM(CASE WHEN t.artist=? THEN 1 ELSE 0 END)
                                  as track_count,
                              COUNT(*) as folder_tracks,
                              COUNT(DISTINCT t.artist) as folder_artists,
                              MAX(t.art) as art,
                              {_ALBUM_EDITION_YEAR} as year,
                              {_ALBUM_ORIGINAL_YEAR} as year_original
                       FROM tracks t
                       LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url
                       WHERE t.udn=?
                         AND ((t.album_key != '' AND t.album_key IN (
                                 SELECT album_key FROM tracks
                                  WHERE udn=? AND artist=? AND album_key != ''))
                              OR (t.album_key = '' AND t.artist = ?))
                         AND {dedup}
                       GROUP BY {_localfs_album_group("t")}
                       HAVING track_count > 0
                       ORDER BY {_ALBUM_EDITION_YEAR} IS NULL,
                                {_ALBUM_EDITION_YEAR},
                                album COLLATE NOCASE""",
                    (artist, artist, udn, udn, artist, artist)).fetchall()
                # `own` separates their records from the compilations
                # they merely appear on — decided here so every surface
                # reads the same rule.
                return [{**dict(r), "own": is_own_album(
                    r["track_count"], r["folder_tracks"],
                    r["folder_artists"])} for r in rows]
            else:
                rows = conn.execute(
                    f"""SELECT t.album, t.artist,
                              COUNT(*) as track_count,
                              MAX(t.art) as art,
                              {_ALBUM_EDITION_YEAR} as year,
                              {_ALBUM_ORIGINAL_YEAR} as year_original
                       FROM tracks t
                       LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url
                       WHERE t.udn=? AND t.artist=?
                         AND {dedup}
                       GROUP BY t.album
                       ORDER BY {_ALBUM_EDITION_YEAR} IS NULL,
                                {_ALBUM_EDITION_YEAR},
                                t.album COLLATE NOCASE""",
                    (udn, artist)).fetchall()
        return [dict(r) for r in rows]
    def browse_letter(self, udn: str, mode: str, letter: str,
                      offset: int = 0, limit: int = 100) -> dict:
        """
        Return paginated Artists, Albums or Tracks starting with `letter`.
        letter: 'A'..'Z', '0' (digits), or '#' (everything else).
        mode: 'artists' | 'albums' | 'tracks'
        Returns: {items, total, offset, limit, letter, mode}
        """
        if letter == "0":
            like, where_extra = None, "AND SUBSTR(UPPER({col}),1,1) BETWEEN '0' AND '9'"
        elif letter == "#":
            like, where_extra = None, (
                "AND SUBSTR(UPPER({col}),1,1) NOT BETWEEN 'A' AND 'Z' "
                "AND SUBSTR(UPPER({col}),1,1) NOT BETWEEN '0' AND '9'")
        else:
            like = letter.upper() + "%"
            where_extra = "AND UPPER({col}) LIKE ?"

        def _q(col, select, group_by=""):
            we = where_extra.format(col=col)
            params = [udn] + ([like] if like else [])
            cnt_q = f"SELECT COUNT(*) FROM (SELECT {col} FROM tracks WHERE udn=? {we} AND {col}!='' {group_by})"
            tot = conn.execute(cnt_q, params).fetchone()[0]
            rows = conn.execute(
                f"""SELECT {select} FROM tracks
                    WHERE udn=? {we} AND {col}!=''
                    {group_by}
                    ORDER BY {col} COLLATE NOCASE
                    LIMIT ? OFFSET ?""",
                params + [limit, offset]).fetchall()
            return tot, rows

        with self._pool.read() as conn:
            if mode == "artists":
                total, rows = _q(
                    "artist",
                    f"artist, {artist_album_count(udn, 'tracks')} as album_count, "
                    "COUNT(*) as track_count, MAX(art) as art",
                    "GROUP BY artist")
                items = [dict(r) for r in rows]
            elif mode == "albums" and _is_localfs(udn):
                # Folder-based grouping: one album = one folder. The
                # letter filter applies to the DISPLAY name, which is an
                # aggregate, so it moves from WHERE to HAVING.
                name        = _localfs_album_name("t")
                artist_expr = _localfs_album_artist("t")
                dedup       = _dedup_clause("t")
                having      = where_extra.format(col=name)
                params      = [udn] + ([like] if like else [])
                # LEFT JOIN so the album's YEAR can be aggregated with
                # the same effective-year rule the rest of the app uses;
                # 1:1 on url, so grouping is unaffected.
                base = (f"FROM tracks t "
                        f"LEFT JOIN (SELECT url, year FROM metadata_overrides) m ON m.url = t.url "
                        f"WHERE t.udn=? "
                        f"AND {dedup} GROUP BY {_localfs_album_group('t')} HAVING 1=1 {having}")
                total = conn.execute(
                    f"SELECT COUNT(*) FROM (SELECT 1 {base})",
                    params).fetchone()[0]
                rows = conn.execute(
                    f"""SELECT {album_id_sql("t")} as album_key,
                              {name} as album,
                              {artist_expr} as artist,
                              COUNT(*) as track_count, MAX(t.art) as art,
                              {_ALBUM_EDITION_YEAR} as year,
                              {_ALBUM_ORIGINAL_YEAR} as year_original
                       {base}
                       ORDER BY album COLLATE NOCASE
                       LIMIT ? OFFSET ?""",
                    params + [limit, offset]).fetchall()
                items = [dict(r) for r in rows]
            elif mode == "albums":
                total, rows = _q(
                    "album",
                    """album,
                       CASE WHEN COUNT(DISTINCT artist)>1 THEN 'Various Artists'
                            ELSE MAX(artist) END as artist,
                       COUNT(*) as track_count, MAX(art) as art""",
                    "GROUP BY album")
                items = [dict(r) for r in rows]
            elif mode == "genres":
                total, rows = _q(
                    "genre",
                    "genre, COUNT(DISTINCT album) as album_count, COUNT(*) as track_count",
                    "GROUP BY genre")
                items = [dict(r) for r in rows]
            else:  # tracks
                total, rows = _q(
                    "title",
                    "obj_id as id, url, title, artist, album, duration, art, mime, genre, 'audio' as type",
                    "")
                items = [dict(r) for r in rows]

        return {"items": items, "total": total, "offset": offset,
                "limit": limit, "letter": letter, "mode": mode}
