#!/usr/bin/env python3
"""
tests/test_subsonic_loose.py — a root-level file's songs name the album
the album lists show (2.7.1).

Since 2.7.0 a file with no folder is an album by its tags, and Subsonic's
album rows carry its `~loose:` key. The SONG objects still used the old
`(artist, album)` pair for `albumId`/`parent`/`coverArt`, so Amperfy filed
the song apart from the album it had just listed. Clients match by id, so
the test is always the same: the song's albumId must EQUAL the album
row's id, byte for byte. Plus the cover art behind a loose album id,
which found no tracks at all (it looked the key up as a folder).

Run standalone:
    python3 -m unittest tests.test_subsonic_loose -v
"""
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT not in sys.path:
    sys.path.insert(0, PROJECT)

import api_subsonic
import api_subsonic_proto
from dlna_library import LibraryDB
from dlna_loose_album import loose_key
from tests.test_subsonic import _call

UDN = "uuid:localfs-x"
FS = "http://h:8200/localfs/stream/"


def _row(i, artist, album, title, key="", art=""):
    return {"id": i, "url": FS + i, "title": title, "artist": artist,
            "album": album, "album_key": key, "art": art, "mime": "audio/flac",
            "file_path": f"/m/{key + '/' if key else ''}{i}.flac"}


class _Loose(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
        self.tmp.close()
        self.db = LibraryDB(self.tmp.name)
        self.db.upsert_tracks(UDN, [
            _row("f1", "Del Amitri", "Waking Hours", "Kiss This",
                 key="Del Amitri/Waking Hours"),
            _row("r1", "Del Amitri", "Morkelfan", "Tell her this",
                 art="http://h:8200/localfs/art/r1"),
            _row("r2", "Cixin Liu", "", "The Dark Forest"),
        ])
        self.morkelfan = api_subsonic._album_id(
            "Del Amitri", "Morkelfan",
            loose_key("Del Amitri", "Morkelfan", "Tell her this"))

    def tearDown(self):
        self.db._pool.close()
        os.unlink(self.tmp.name)

    def _albums(self):
        _, body = _call("getAlbumList2",
                        {"type": "alphabeticalByName", "size": "50"}, db=self.db)
        return {a["name"]: a for a in body["albumList2"]["album"]}


class TestSongsNameTheirLooseAlbum(_Loose):

    def test_album_list_and_its_songs_agree(self):
        album = self._albums()["Morkelfan"]
        self.assertEqual(album["id"], self.morkelfan)
        _, body = _call("getAlbum", {"id": album["id"]}, db=self.db)
        (song,) = body["album"]["song"]
        self.assertEqual(song["albumId"], album["id"])
        self.assertEqual(song["parent"], album["id"])
        self.assertEqual(song["coverArt"], album["id"])

    def test_a_blank_album_tag_is_named_by_the_title(self):
        """The album row is named by the title; the song says the same,
        in its id AND its `album` field."""
        album = self._albums()["The Dark Forest"]
        _, body = _call("getAlbum", {"id": album["id"]}, db=self.db)
        (song,) = body["album"]["song"]
        self.assertEqual(song["albumId"], album["id"])
        self.assertEqual(song["album"], "The Dark Forest")

    def test_the_artist_page_lists_the_album_the_song_names(self):
        _, body = _call("getArtist", {"id": api_subsonic._artist_id("Del Amitri")},
                        db=self.db)
        ids = {a["id"] for a in body["artist"]["album"]}
        self.assertIn(self.morkelfan, ids)

    def test_search3_song_and_album_agree(self):
        _, body = _call("search3", {"query": "Tell her"}, db=self.db)
        res = body["searchResult3"]
        (song,) = res["song"]
        self.assertIn(song["albumId"], {a["id"] for a in res.get("album", [])})
        self.assertEqual(song["albumId"], self.morkelfan)

    def test_folder_songs_are_unchanged(self):
        album = self._albums()["Waking Hours"]
        self.assertEqual(api_subsonic._album_id_decode(album["id"])[2],
                         "Del Amitri/Waking Hours")
        _, body = _call("getAlbum", {"id": album["id"]}, db=self.db)
        self.assertEqual(body["album"]["song"][0]["albumId"], album["id"])

    def test_a_bookmark_entry_names_the_loose_album(self):
        """getBookmarks builds its song from track_by_url, a row WITH udn."""
        self.db.position_set(FS + "r2", FS + "r2", 61.0, 3600.0)
        _, body = _call("getBookmarks", {}, db=self.db)
        (bm,) = body["bookmarks"]["bookmark"]
        self.assertEqual(bm["entry"]["albumId"],
                         self._albums()["The Dark Forest"]["id"])

    def test_cover_art_of_a_loose_album_is_its_files_art(self):
        with patch.object(api_subsonic_proto, "DB", self.db):
            cands = api_subsonic._cover_art_candidates(self.morkelfan)
        self.assertEqual(cands, ["http://h:8200/localfs/art/r1"])


class TestOtherSourcesKeepTheirIds(unittest.TestCase):
    """The ids of everything that is not a root-level LocalFs file must
    stay byte-identical: a changed id makes a client re-file the album."""

    def test_a_upnp_song_keeps_the_two_field_id(self):
        s = api_subsonic._so_song({"url": "http://srv/x.flac", "title": "Pigs",
                                   "artist": "Pink Floyd", "album": "Animals",
                                   "album_key": "", "udn": "uuid:srv1"})
        self.assertEqual(s["albumId"], api_subsonic._album_id("Pink Floyd", "Animals"))

    def test_a_upnp_song_without_udn_keeps_the_two_field_id(self):
        s = api_subsonic._so_song({"url": "http://srv/x.flac", "title": "Pigs",
                                   "artist": "Pink Floyd", "album": "Animals",
                                   "album_key": ""})
        self.assertEqual(s["albumId"], api_subsonic._album_id("Pink Floyd", "Animals"))

    def test_a_row_that_does_not_say_its_key_is_left_alone(self):
        """Playlist rows carry no album_key at all; they are not guessed."""
        s = api_subsonic._so_song({"url": FS + "r1", "title": "Tell her this",
                                   "artist": "Del Amitri", "album": "Morkelfan"})
        self.assertEqual(s["albumId"], api_subsonic._album_id("Del Amitri", "Morkelfan"))


if __name__ == "__main__":
    unittest.main()
