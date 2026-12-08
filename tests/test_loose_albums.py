#!/usr/bin/env python3
"""
tests/test_loose_albums.py — a file with no folder still has an album
(dlna_loose_album, 2026-12-08), and an edit tells clients the library
changed (rAudio docs/gateway-note-edits.md, A and B).

Before: a root-level file had `album_key = ''` and every album list
dropped it, while the artist row counted its album NAME — "2 albums" on
the row, 1 on the page — and the eleven root-level audiobooks were in no
list on any surface. An edit in the PWA changed tracks without bumping the
library generation, so no client heard of it.

Run standalone:
    python3 -m unittest tests.test_loose_albums -v
"""
import json
import os
import re
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT not in sys.path:
    sys.path.insert(0, PROJECT)

from dlna_library import LibraryDB
from dlna_library_generation import bump_for_urls
from dlna_loose_album import album_id_sql, is_loose, loose_key

LF = "uuid:localfs-test"
BOOKS = "uuid:localfs-books"


def _row(tid, key, artist, album, title, genre="Rock", year=None):
    path = f"/m/{key}/{tid}.flac" if key else f"/m/{tid}.flac"
    return {"id": tid, "url": f"http://h/{tid}", "title": title,
            "artist": artist, "album": album, "album_key": key,
            "file_path": path, "mime": "audio/flac", "genre": genre,
            "year": year}


def _seed(db):
    db.upsert_tracks(LF, [
        # Del Amitri's folder album …
        _row("f1", "Del Amitri/Waking Hours", "Del Amitri", "Waking Hours",
             "Kiss This Thing Goodbye", year=1989),
        _row("f2", "Del Amitri/Waking Hours", "Del Amitri", "Waking Hours",
             "Nothing Ever Happens", year=1989),
        # … and a corrected loose file in the root.
        _row("r1", "", "Del Amitri", "Morkelfan", "Tell her this", year=1985),
        # Two loose files sharing an album NAME, by different artists.
        _row("r2", "", "Queen", "Greatest Hits", "Bohemian Rhapsody"),
        _row("r3", "", "ABBA", "Greatest Hits", "Mamma Mia", genre="Pop"),
        # A loose file with no album tag: its title is its album.
        _row("r4", "", "Solo", "", "A Single"),
        # A folder album whose name equals a loose album of the same artist:
        # opening one must never pull in the other.
        _row("q1", "Queen/Greatest Hits", "Queen", "Greatest Hits",
             "We Will Rock You"),
    ])


class _Base(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.db = LibraryDB(db_file=self.path)
        _seed(self.db)

    def tearDown(self):
        os.unlink(self.path)

    def _albums(self, rows):
        return {a["album_key"]: a for a in rows}


class TestTheKey(unittest.TestCase):
    """The Python key and the SQL key are one rule, written twice."""

    CASES = [("Del Amitri", "Morkelfan", "Tell her this"),
             ("AC/DC", "Back in Black", "Hells Bells"),
             ("A / B", "C", "t"), ("A", "B / C", "t"),
             ("", "", "Only a title"), ("Björk", "", "Jóga"),
             (None, None, "x")]

    def test_python_and_sql_agree(self):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE t (album_key, artist, album, title)")
        for a, al, ti in self.CASES:
            conn.execute("INSERT INTO t VALUES ('',?,?,?)", (a, al, ti))
        got = [r[0] for r in conn.execute(f"SELECT {album_id_sql('t')} FROM t")]
        self.assertEqual(got, [loose_key(*c) for c in self.CASES])

    def test_no_collision_when_a_slash_moves(self):
        self.assertNotEqual(loose_key("A / B", "C", ""),
                            loose_key("A", "B / C", ""))

    def test_blank_album_falls_back_to_the_title(self):
        self.assertTrue(loose_key("Solo", "", "A Single").endswith("/A Single"))

    def test_a_folder_row_keeps_its_folder(self):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE t (album_key, artist, album, title)")
        conn.execute("INSERT INTO t VALUES ('X/Y','a','b','c')")
        self.assertEqual(conn.execute(
            f"SELECT {album_id_sql('t')} FROM t").fetchone()[0], "X/Y")

    def test_is_loose(self):
        self.assertTrue(is_loose(loose_key("a", "b", "c")))
        self.assertFalse(is_loose("Del Amitri/Waking Hours"))
        self.assertFalse(is_loose(""))


class TestLists(_Base):

    def test_root_files_are_albums(self):
        albums = self._albums(self.db.all_albums(LF))
        key = loose_key("Del Amitri", "Morkelfan", "Tell her this")
        self.assertIn(key, albums)
        self.assertEqual(albums[key]["album"], "Morkelfan")
        self.assertEqual(albums[key]["artist"], "Del Amitri")
        self.assertEqual(albums[key]["track_count"], 1)

    def test_same_album_name_by_two_artists_stays_two(self):
        names = [a["album"] for a in self.db.all_albums(LF)]
        # Queen's folder + Queen's loose + ABBA's loose.
        self.assertEqual(names.count("Greatest Hits"), 3)

    def test_blank_album_is_named_by_its_title(self):
        albums = self._albums(self.db.all_albums(LF))
        self.assertEqual(albums[loose_key("Solo", "", "A Single")]["album"],
                         "A Single")

    def test_the_artist_count_matches_the_artist_page(self):
        """The bug rAudio filed: the row said 2, the page showed 1."""
        counts = {a["artist"]: a["album_count"] for a in self.db.all_artists(LF)}
        for artist, n in counts.items():
            with self.subTest(artist=artist):
                self.assertEqual(n, len(self.db.artist_albums(LF, artist)))
        self.assertEqual(counts["Del Amitri"], 2)

    def test_the_letter_bar_agrees(self):
        rows = self.db.browse_letter(LF, "artists", "D", 0, 100)["items"]
        self.assertEqual([r["album_count"] for r in rows
                          if r["artist"] == "Del Amitri"], [2])

    def test_search_counts_the_whole_artist(self):
        """Searching a title must not make the artist row claim 1 album."""
        res = self.db.search(LF, "Tell her")
        self.assertEqual([(a["artist"], a["album_count"]) for a in res["artists"]],
                         [("Del Amitri", 2)])
        self.assertIn(loose_key("Del Amitri", "Morkelfan", "Tell her this"),
                      [a["album_key"] for a in res["albums"]])

    def test_artist_page_lists_the_loose_album_as_their_own(self):
        rows = self.db.artist_albums(LF, "Del Amitri")
        loose = [r for r in rows if is_loose(r["album_key"])]
        self.assertEqual([r["album"] for r in loose], ["Morkelfan"])
        self.assertTrue(loose[0]["own"])

    def test_letter_list_includes_it(self):
        items = self.db.browse_letter(LF, "albums", "M", 0, 100)["items"]
        self.assertIn("Morkelfan", [i["album"] for i in items])

    def test_genre_and_decade(self):
        rock = [a["album"] for a in self.db.genre_albums(LF, "Rock")]
        pop = [a["album"] for a in self.db.genre_albums(LF, "Pop")]
        self.assertIn("Morkelfan", rock)
        self.assertEqual(pop, ["Greatest Hits"])         # ABBA's only
        eighties = [a["album"] for a in self.db.decade_albums(LF, 1980)]
        self.assertEqual(sorted(eighties), ["Morkelfan", "Waking Hours"])

    def test_album_count(self):
        # 2 folders + 4 loose albums.
        self.assertEqual(self.db.album_count(LF), 6)


class TestOpening(_Base):

    def test_opens_only_its_own_file(self):
        key = loose_key("Queen", "Greatest Hits", "Bohemian Rhapsody")
        rows = self.db.album_tracks(LF, "Queen", "Greatest Hits", album_key=key)
        self.assertEqual([r["title"] for r in rows], ["Bohemian Rhapsody"])

    def test_a_track_row_keeps_no_folder_and_resumes_by_url(self):
        key = loose_key("Solo", "", "A Single")
        row = self.db.album_tracks(LF, "Solo", "A Single", album_key=key)[0]
        self.assertEqual(row["album_key"], "")
        self.assertEqual(row["book_key"], row["url"])

    def test_the_folder_album_is_untouched(self):
        rows = self.db.album_tracks(LF, "Queen", "Greatest Hits",
                                    album_key="Queen/Greatest Hits")
        self.assertEqual([r["title"] for r in rows], ["We Will Rock You"])


class TestFavouritesAndPositions(_Base):

    def test_a_loose_album_can_be_a_favourite(self):
        key = loose_key("Del Amitri", "Morkelfan", "Tell her this")
        self.db.album_fav_add("Del Amitri", "Morkelfan", key)
        fav = [f for f in self.db.album_fav_list() if f["album_key"] == key]
        self.assertEqual(fav[0]["track_count"], 1)
        self.assertEqual(fav[0]["udn"], LF)
        self.assertIn("http://h/r1", self.db.favourite_urls())
        self.assertNotIn("http://h/f1", self.db.favourite_urls())

    def test_the_album_finds_the_url_keyed_bookmark(self):
        self.db.position_set("http://h/r4", "http://h/r4", 120.0, 600.0)
        pos = self.db.position_get(loose_key("Solo", "", "A Single"))
        self.assertEqual(pos["url"], "http://h/r4")
        self.assertIsNone(self.db.position_get(
            loose_key("Queen", "Greatest Hits", "Bohemian Rhapsody")))

    def test_continue_opens_the_loose_album(self):
        import api_playback_meta
        import api_playback_state
        self.db.position_set("http://h/r4", "http://h/r4", 120.0, 600.0)
        with patch.object(api_playback_state, "DB", self.db):
            _, body = api_playback_meta.positions_list_payload({})
        self.assertEqual(body["positions"][0]["folder"],
                         loose_key("Solo", "", "A Single"))


class TestBooks(unittest.TestCase):

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.db = LibraryDB(db_file=self.path)
        self.db.upsert_tracks(BOOKS, [
            _row("b1", "", "Gene Wolfe", "The Shadow of the Torturer",
                 "The Shadow of the Torturer"),
            _row("b2", "Wolfe/Claw", "Gene Wolfe", "The Claw of the Conciliator",
                 "Chapter 1"),
        ])

    def tearDown(self):
        os.unlink(self.path)

    def test_a_root_level_book_is_on_its_authors_page(self):
        self.assertEqual(sorted(a["album"] for a in
                                self.db.artist_albums(BOOKS, "Gene Wolfe")),
                         ["The Claw of the Conciliator",
                          "The Shadow of the Torturer"])

    def test_and_in_the_language_view(self):
        total = sum(f["books"] for f in self.db.book_language_facets(BOOKS))
        self.assertEqual(total, 2)

    def test_its_language_can_be_set(self):
        info = self.db.book_language_of("http://h/b1", BOOKS)
        self.assertEqual(info["album_key"],
                         loose_key("Gene Wolfe", "The Shadow of the Torturer",
                                   "The Shadow of the Torturer"))


class TestDeviceSurfaces(_Base):

    def test_naim_opens_the_loose_album(self):
        import api_upnp_browse as ub
        import api_upnp_ids as ids
        real_db, ids.DB = ids.DB, self.db
        self.db.primary_udn = lambda among=None: LF
        try:
            page = ub._gw_browse("gartist:" + ids._b64e("Del Amitri"),
                                 "BrowseDirectChildren", 0, 0)[0]
            cid = [m for m in re.findall(r'<container id="([^"]+)"', page)
                   if "Morkelfan" in page.split(m, 1)[1].split("</container>")[0]]
            items = ub._gw_browse(cid[0], "BrowseDirectChildren", 0, 0)[0]
        finally:
            ids.DB = real_db
        self.assertIn("Tell her this", items)
        self.assertNotIn("Kiss This Thing Goodbye", items)

    def test_subsonic_album_id_round_trips(self):
        from api_subsonic_ids import _album_id_decode, _so_album
        row = [a for a in self.db.artist_albums(LF, "Del Amitri")
               if a["album"] == "Morkelfan"][0]
        artist, album, key = _album_id_decode(_so_album(row)["id"])
        rows = self.db.album_tracks(LF, artist, album, album_key=key)
        self.assertEqual([r["title"] for r in rows], ["Tell her this"])


class TestAnEditIsALibraryChange(_Base):

    def _gen(self):
        return self.db.library_state(LF)["generation"]

    def test_a_change_bumps_once(self):
        before = self._gen()
        res = self.db.edit_track_meta("http://h/r1", title="Tell Her This")
        self.assertEqual(res, {"found": True, "written": True, "changed": True})
        self.assertEqual(self._gen(), before + 1)

    def test_saving_unchanged_bumps_nothing(self):
        before = self._gen()
        res = self.db.edit_track_meta("http://h/r1", title="Tell her this",
                                      artist="Del Amitri")
        self.assertFalse(res["changed"])
        self.assertEqual(self._gen(), before)

    def test_a_year_is_a_change(self):
        before = self._gen()
        self.db.edit_track_meta("http://h/r1", year=1986)
        self.assertEqual(self._gen(), before + 1)
        self.db.edit_track_meta("http://h/r1", year=1986)
        self.assertEqual(self._gen(), before + 1)

    def test_an_unknown_url_is_not_found(self):
        self.assertFalse(self.db.edit_track_meta("http://h/nope", title="x")["found"])

    def test_update_track_meta_still_answers_a_bool(self):
        self.assertTrue(self.db.update_track_meta("http://h/r1", genre="Pop"))


class TestEditTrackReply(_Base):

    def _edit(self, body):
        import api_playback
        import api_playback_state

        class _H:
            last = None
            def _json(s, code, payload): s.last = (code, payload)
        h = _H()
        with patch.object(api_playback_state, "DB", self.db):
            api_playback.edit_track(h, json.dumps(body))
        return h.last

    def test_the_reply_carries_the_new_row_and_generation(self):
        code, body = self._edit({"url": "http://h/r1", "album": "Nineteen"})
        self.assertEqual(code, 200, body)
        self.assertTrue(body["ok"])
        self.assertTrue(body["changed"])
        self.assertEqual(body["generation"], self.db.library_state(LF)["generation"])
        self.assertEqual(body["track"]["album"], "Nineteen")
        # The album moved, so its key moved with it — and it opens.
        key = body["track"]["album_key"]
        self.assertEqual(key, loose_key("Del Amitri", "Nineteen", "Tell her this"))
        self.assertEqual(len(self.db.album_tracks(LF, "Del Amitri", "Nineteen",
                                                  album_key=key)), 1)

    def test_a_folder_track_reports_its_folder(self):
        _, body = self._edit({"url": "http://h/f1", "genre": "Pop"})
        self.assertEqual(body["track"]["album_key"], "Del Amitri/Waking Hours")

    def test_unknown_url_is_404_with_a_code(self):
        code, body = self._edit({"url": "http://h/nope", "title": "x"})
        self.assertEqual((code, body["code"], body["ok"]),
                         (404, "track_not_found", False))

    def test_clearing_a_field_is_refused(self):
        for field in ("title", "artist", "album", "genre"):
            with self.subTest(field=field):
                code, body = self._edit({"url": "http://h/r1", field: "  "})
                self.assertEqual((code, body["code"]), (400, "bad_request"))

    def test_a_bad_year_is_refused(self):
        code, body = self._edit({"url": "http://h/r1", "year": 1700})
        self.assertEqual((code, body["code"]), (400, "bad_request"))

    def test_null_year_clears_the_override(self):
        self._edit({"url": "http://h/r1", "year": 1990})
        code, body = self._edit({"url": "http://h/r1", "year": None})
        self.assertEqual(code, 200, body)
        self.assertTrue(body["changed"])

    def test_missing_url_is_refused(self):
        code, body = self._edit({"title": "x"})
        self.assertEqual((code, body["code"]), (400, "bad_request"))


class TestToolsBumpOncePerLibrary(_Base):

    def test_once_per_library_however_many_urls(self):
        self.db.upsert_tracks("uuid:localfs-other", [_row("o1", "X", "a", "b", "c")])
        before = self.db.generations()
        with self.db._pool.write() as conn:
            udns = bump_for_urls(conn, ["http://h/r1", "http://h/r2",
                                        "http://h/o1", "http://h/gone", ""])
        after = self.db.generations()
        self.assertEqual(udns, sorted([LF, "uuid:localfs-other"]))
        for udn in udns:
            self.assertEqual(after[udn][0],
                             before.get(udn, (0, None))[0] + 1)

    def test_a_database_without_the_table_is_left_alone(self):
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE TABLE tracks (udn, url)")
        conn.execute("INSERT INTO tracks VALUES ('u', 'x')")
        self.assertEqual(bump_for_urls(conn, ["x"]), [])


if __name__ == "__main__":
    unittest.main()
