#!/usr/bin/env python3
"""
tests/test_shuffle.py — fair shuffle (2026-12-08): the rules, the store,
the renderer queue's refill and the two routes.

The owner's rules, each a test below:
  * a play is MORE than 20 s heard; ⏭ before that is a skip (back of the
    line, not a play); a renderer that vanished is neither;
  * a batch is 20 tracks: never played first, then the longest since last
    played, then the fewest plays, then chance;
  * up to 3 places go to favourites from the same list;
  * no artist twice in a row where the batch allows it;
  * once 18 have played the next batch is added, without the 2 still queued.

`TestEveryTrackGetsItsTurn` is the property the whole feature is for: over
any run of batches, no track of a playlist is played twice before every
other track has played once.
"""
import json
import os
import random
import sys
import tempfile
import unittest
from unittest import mock

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT not in sys.path:
    sys.path.insert(0, PROJECT)

import dlna_asgi_state
import dlna_library
import dlna_shuffle as S
from dlna_library import LibraryDB
from dlna_library_sql import FAVOURITES_ID
from dlna_player import RendererQueue
from tests.test_playlist_editing import _request

DAY = 86400
NOW = 1_765_000_000


def _t(n, artist=None):
    return {"url": f"http://h/{n}", "title": f"T{n}",
            "artist": f"A{n}" if artist is None else artist}


class TestPlayOutcome(unittest.TestCase):
    def test_more_than_20_seconds_is_a_play(self):
        self.assertEqual(S.play_outcome(20.1, "finished"), "play")
        self.assertEqual(S.play_outcome(200, "user_stop"), "play")
        self.assertEqual(S.play_outcome(25, "user_next"), "play")

    def test_exactly_20_is_not(self):
        self.assertIsNone(S.play_outcome(20, "finished"))

    def test_next_before_20_is_a_skip(self):
        self.assertEqual(S.play_outcome(3, "user_next"), "skip")

    def test_stopping_early_is_nothing(self):
        for reason in ("user_stop", "queue_replaced", "user_prev", "finished"):
            self.assertIsNone(S.play_outcome(5, reason), reason)

    def test_a_lost_renderer_says_nothing(self):
        for reason in ("watchdog", "renderer_lost", "send_failed"):
            self.assertIsNone(S.play_outcome(500, reason), reason)

    def test_garbage_is_nothing(self):
        self.assertIsNone(S.play_outcome("x", "finished"))
        self.assertIsNone(S.play_outcome(None, "user_next"))


class TestParseSource(unittest.TestCase):
    def test_the_three_kinds(self):
        self.assertEqual(S.parse_source({"kind": "playlist", "id": "p1", "x": 1}),
                         {"kind": "playlist", "id": "p1"})
        self.assertEqual(S.parse_source({"kind": "genre", "udn": "u", "genre": "Jazz"}),
                         {"kind": "genre", "udn": "u", "genre": "Jazz"})
        self.assertEqual(S.parse_source({"kind": "decade", "udn": "u", "decade": "1970"}),
                         {"kind": "decade", "udn": "u", "decade": 1970})

    def test_never_an_album_or_a_half_source(self):
        for raw in ({"kind": "album", "id": "x"}, {"kind": "playlist"},
                    {"kind": "playlist", "id": 7}, {"kind": "genre", "genre": "J"},
                    {"kind": "genre", "udn": "u", "genre": ""},
                    {"kind": "decade", "udn": "u", "decade": 1975},
                    {"kind": "decade", "udn": "u", "decade": True},
                    {"kind": "decade", "udn": "u", "decade": "x"},
                    None, "playlist", []):
            self.assertIsNone(S.parse_source(raw), raw)


class TestPickBatch(unittest.TestCase):
    def pick(self, tracks, stats=None, favs=(), **kw):
        return S.pick_batch(tracks, stats or {}, set(favs),
                            rng=random.Random(1), **kw)[0]

    def urls(self, batch):
        return {t["url"] for t in batch}

    def test_a_batch_is_20(self):
        self.assertEqual(len(self.pick([_t(n) for n in range(50)])), 20)

    def test_a_short_list_plays_whole(self):
        self.assertEqual(len(self.pick([_t(n) for n in range(7)])), 7)

    def test_never_played_comes_first(self):
        tracks = [_t(n) for n in range(40)]
        stats = {_t(n)["url"]: (1, NOW) for n in range(20)}     # 0..19 heard
        self.assertEqual(self.urls(self.pick(tracks, stats)),
                         {_t(n)["url"] for n in range(20, 40)})

    def test_longest_ago_comes_before_fewest_plays(self):
        tracks = [_t(n) for n in range(40)]
        stats = {}
        for n in range(20):          # heard often, but long ago
            stats[_t(n)["url"]] = (9, NOW - 30 * DAY)
        for n in range(20, 40):      # heard once, yesterday
            stats[_t(n)["url"]] = (1, NOW - DAY)
        self.assertEqual(self.urls(self.pick(tracks, stats)),
                         {_t(n)["url"] for n in range(20)})

    def test_a_tie_goes_to_fewest_plays(self):
        tracks = [_t(n) for n in range(40)]
        stats = {_t(n)["url"]: (5 if n < 20 else 2, NOW) for n in range(40)}
        self.assertEqual(self.urls(self.pick(tracks, stats)),
                         {_t(n)["url"] for n in range(20, 40)})

    def test_a_skipped_track_waits_behind_the_never_played(self):
        tracks = [_t(n) for n in range(21)]
        stats = {_t(0)["url"]: (0, NOW)}         # skipped: stamped, not counted
        self.assertNotIn(_t(0)["url"], self.urls(self.pick(tracks, stats)))

    def test_at_most_three_favourites_when_there_are_others(self):
        tracks = [_t(n) for n in range(60)]
        favs = {_t(n)["url"] for n in range(30)}
        batch = self.pick(tracks, favs=favs)
        self.assertEqual(len(self.urls(batch) & favs), 3)
        self.assertEqual(len(batch), 20)

    def test_favourites_get_their_three_places_even_when_heard_recently(self):
        tracks = [_t(n) for n in range(60)]
        favs = {_t(n)["url"] for n in range(5)}
        stats = dict.fromkeys(favs, (4, NOW))
        self.assertEqual(len(self.urls(self.pick(tracks, stats, favs)) & favs), 3)

    def test_an_all_favourites_list_still_plays_20(self):
        tracks = [_t(n) for n in range(30)]
        favs = {t["url"] for t in tracks}
        self.assertEqual(len(self.pick(tracks, favs=favs)), 20)

    def test_still_queued_tracks_are_left_out(self):
        tracks = [_t(n) for n in range(30)]
        out = {_t(0)["url"], _t(1)["url"]}
        self.assertFalse(self.urls(self.pick(tracks, exclude=out)) & out)

    def test_a_list_of_only_queued_tracks_still_plays(self):
        tracks = [_t(0), _t(1)]
        self.assertEqual(len(self.pick(tracks, exclude=[_t(0)["url"], _t(1)["url"]])), 2)

    def test_duplicates_count_once(self):
        self.assertEqual(len(self.pick([_t(1), _t(1), _t(2)])), 2)


def _adjacent(batch, after=""):
    names = [after.casefold()] + [t["artist"].casefold() for t in batch]
    return sum(1 for a, b in zip(names, names[1:], strict=False) if a and a == b)


class TestSpreadArtists(unittest.TestCase):
    def test_no_artist_twice_in_a_row_when_possible(self):
        tracks = ([_t(n, "Big") for n in range(10)]
                  + [_t(n) for n in range(10, 20)])
        for seed in range(50):
            out = S.spread_artists(tracks, random.Random(seed))
            self.assertEqual(_adjacent(out), 0, seed)
            self.assertEqual(len(out), 20)

    def test_case_and_spaces_are_one_artist(self):
        tracks = [_t(1, "Abba"), _t(2, " ABBA "), _t(3, "X")]
        out = S.spread_artists(tracks, random.Random(3))
        self.assertEqual(out[1]["artist"], "X")

    def test_the_seam_with_the_previous_batch(self):
        tracks = [_t(1, "Abba"), _t(2, "X")]
        for seed in range(20):
            out = S.spread_artists(tracks, random.Random(seed), after_artist="abba")
            self.assertEqual(out[0]["artist"], "X", seed)

    def test_impossible_still_plays_everything(self):
        tracks = [_t(n, "Solo") for n in range(5)]
        self.assertEqual(len(S.spread_artists(tracks, random.Random(1))), 5)

    def test_untagged_tracks_are_not_one_artist(self):
        tracks = [_t(n, "") for n in range(4)] + [_t(9, "X")]
        out = S.spread_artists(tracks, random.Random(2))
        self.assertEqual(len(out), 5)

    def test_it_is_still_random(self):
        tracks = [_t(n) for n in range(20)]
        orders = {tuple(t["url"] for t in S.spread_artists(tracks, random.Random(s)))
                  for s in range(10)}
        self.assertEqual(len(orders), 10)


class _Sim:
    """The store, in memory: plays one per `step` seconds, refills like the
    queue (18 heard → next batch without the 2 still queued) and keeps the
    rounds exactly as `PlaysMixin.shuffle_batch` does."""

    def __init__(self, n, favs=0, seed=0, step=3600):
        self.tracks = [_t(i, f"A{i % 7}") for i in range(n)]
        self.favs = {t["url"] for t in self.tracks[:favs]}
        self.stats, self.clock, self.step = {}, NOW, step
        self.rounds = {"fav": {"cur": {}, "prev": {}}, "all": {"cur": {}, "prev": {}}}
        self.rng = random.Random(seed)
        self.start()

    def pick(self, exclude):
        batch, memo = S.pick_batch(self.tracks, self.stats, self.favs,
                                   exclude=exclude, rounds=self.rounds, rng=self.rng)
        for pool, (restarted, cur, prev) in memo.items():
            if restarted:
                self.rounds[pool] = {"cur": {}, "prev": self.rounds[pool]["cur"]}
            for u in cur:
                self.rounds[pool]["cur"][u] = self.clock
            for u in prev:
                self.rounds[pool]["prev"][u] = self.clock
        return batch

    def start(self):                      # ▶ on the playlist (or after a stop)
        self.clock += DAY
        self.queue, self.pos = self.pick([]), 0

    def hear_next(self):
        self.clock += self.step
        url = self.queue[self.pos]["url"]
        count, _ = self.stats.get(url, (0, None))
        self.stats[url] = (count + 1, self.clock)
        self.pos += 1
        if self.pos >= len(self.queue) - (S.BATCH - S.REFILL_AT):
            self.queue += self.pick([t["url"] for t in self.queue[self.pos:]])
        return url

    def gap(self, urls=None):
        counts = [self.stats.get(u, (0, 0))[0]
                  for u in (urls or [t["url"] for t in self.tracks])]
        return max(counts) - min(counts)


class TestEveryTrackGetsItsTurn(unittest.TestCase):
    """The property the feature is for. Measured while it was built: with
    "longest unplayed first" alone a 47-track playlist drifted to a 6-play
    gap in 240 plays (21 on a 7-track one); rounds keep it at 1."""

    def test_while_you_keep_listening_counts_never_drift_apart(self):
        for n in (5, 19, 21, 47, 100):
            for seed in range(3):
                sim = _Sim(n, seed=seed)
                for _ in range(600):
                    sim.hear_next()
                    self.assertLessEqual(sim.gap(), 1, (n, seed))

    def test_favourites_rotate_evenly_and_more_often(self):
        sim = _Sim(60, favs=6, seed=1)
        heard = [sim.hear_next() for _ in range(400)]
        favs = sorted(sim.favs)
        rest = [t["url"] for t in sim.tracks if t["url"] not in sim.favs]
        self.assertLessEqual(sim.gap(favs), 1)
        self.assertLessEqual(sim.gap(rest), 1)
        # 3 places in 20 against 6 in 60 tracks: about 1.5× as often.
        self.assertGreater(sum(u in sim.favs for u in heard), 400 * 6 / 60 * 1.4)

    def test_stopping_now_and_then_stays_close(self):
        """Stopping returns what was dealt but never heard; a round that
        turned over while its last tracks were still queued owes them a
        turn. Measured over 12 seeds × 3,000 plays: stopping every ~30
        tracks stays within 2; even every ~7, within 4 at 25 tracks and 2
        from 100 up. Bounded — it does not grow with time."""
        for n, every, bound in ((25, 30, 2), (47, 30, 2), (25, 7, 4), (100, 7, 2)):
            for seed in range(3):
                sim, stops = _Sim(n, seed=seed), random.Random(seed + 50)
                worst = 0
                for _ in range(2000):
                    sim.hear_next()
                    if stops.random() < 1 / every:
                        sim.start()
                    worst = max(worst, sim.gap())
                self.assertLessEqual(worst, bound, (n, every, seed))


class TestRounds(unittest.TestCase):
    def tracks(self, n):
        return [_t(i) for i in range(n)]

    def test_dealt_but_never_heard_is_due_again(self):
        tracks = self.tracks(30)
        rounds = {"all": {"cur": {t["url"]: NOW for t in tracks[:20]}, "prev": {}}}
        heard = {t["url"]: (1, NOW + 60) for t in tracks[:5]}   # 5 heard, 15 not
        batch, memo = S.pick_batch(tracks, heard, set(), rounds=rounds,
                                   rng=random.Random(1))
        urls = {t["url"] for t in batch}
        self.assertFalse(urls & {t["url"] for t in tracks[:5]})
        self.assertEqual(len(urls), 20)
        self.assertFalse(memo["all"][0])

    def test_a_round_ends_short_and_never_mixes_with_the_next(self):
        tracks = self.tracks(30)
        rounds = {"all": {"cur": {t["url"]: NOW for t in tracks}, "prev": {}}}
        heard = {t["url"]: (1, NOW + 60) for t in tracks[:27]}
        batch, memo = S.pick_batch(tracks, heard, set(), rounds=rounds,
                                   rng=random.Random(1))
        self.assertEqual({t["url"] for t in batch}, {t["url"] for t in tracks[27:]})
        self.assertFalse(memo["all"][0])

    def test_nothing_due_starts_a_new_round(self):
        tracks = self.tracks(30)
        rounds = {"all": {"cur": {t["url"]: NOW for t in tracks}, "prev": {}}}
        heard = {t["url"]: (1, NOW + 60 + i) for i, t in enumerate(tracks)}
        batch, memo = S.pick_batch(tracks, heard, set(), rounds=rounds,
                                   rng=random.Random(1))
        restarted, cur, prev = memo["all"]
        self.assertTrue(restarted)
        self.assertEqual(len(batch), 20)
        # Longest unheard first within the new round, too.
        self.assertEqual(set(cur), {t["url"] for t in tracks[:20]})
        self.assertEqual(prev, [])

    def test_a_track_owed_by_the_last_round_plays_for_both(self):
        tracks = self.tracks(30)
        owed = tracks[0]["url"]
        rounds = {"all": {"cur": {t["url"]: NOW for t in tracks[1:]},
                          "prev": {owed: NOW - DAY}}}
        heard = {t["url"]: (1, NOW + 60) for t in tracks[1:]}
        batch, memo = S.pick_batch(tracks, heard, set(), rounds=rounds,
                                   rng=random.Random(1))
        self.assertEqual([t["url"] for t in batch], [owed])
        self.assertEqual(memo["all"][2], [owed])     # re-dealt in the OLD round
        self.assertEqual(memo["all"][1], [])

    def test_favourites_have_their_own_round(self):
        tracks = self.tracks(40)
        favs = {t["url"] for t in tracks[:4]}
        rounds = {"fav": {"cur": dict.fromkeys(favs, NOW), "prev": {}}}
        heard = dict.fromkeys(favs, (1, NOW + 60))            # all four heard
        batch, memo = S.pick_batch(tracks, heard, favs, rounds=rounds,
                                   rng=random.Random(1))
        self.assertTrue(memo["fav"][0])                  # their round restarts
        self.assertFalse(memo["all"][0])                 # the others' does not
        self.assertEqual(len({t["url"] for t in batch} & favs), 3)

    def test_source_keys(self):
        self.assertEqual(S.source_key({"kind": "playlist", "id": "p"}), "playlist:p")
        self.assertEqual(S.source_key({"kind": "genre", "udn": "u", "genre": "Jazz"}),
                         "genre:u:Jazz")
        self.assertEqual(S.source_key({"kind": "decade", "udn": "u", "decade": 1970}),
                         "decade:u:1970")


class _DB(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".db")
        os.close(fd)
        self.db = LibraryDB(db_file=self.path)

    def tearDown(self):
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(self.path + suffix):
                os.unlink(self.path + suffix)

    def track(self, n, udn="uuid:u", genre="Jazz", album_key="", album="Al"):
        with self.db._pool.write() as c:
            c.execute("INSERT INTO tracks (udn, obj_id, url, title, artist, "
                      "album, genre, album_key) VALUES (?,?,?,?,?,?,?,?)",
                      (udn, f"o{n}", f"http://h/{n}", f"T{n}", f"A{n}", album,
                       genre, album_key))

    def stat(self, url):
        with self.db._pool.read() as c:
            r = c.execute("SELECT count, last_played FROM play_counts "
                          "WHERE url=?", (url,)).fetchone()
        return (r["count"], r["last_played"]) if r else None


class TestRecordPlay(_DB):
    def test_a_play_counts_and_stamps(self):
        self.db.record_play("http://h/1", "play")
        self.db.record_play("http://h/1", "play")
        count, last = self.stat("http://h/1")
        self.assertEqual(count, 2)
        self.assertTrue(last)

    def test_a_skip_only_stamps(self):
        self.db.record_play("http://h/1", "skip")
        self.assertEqual(self.stat("http://h/1")[0], 0)
        self.assertTrue(self.stat("http://h/1")[1])
        self.db.record_play("http://h/1", "play")
        self.db.record_play("http://h/1", "skip")
        self.assertEqual(self.stat("http://h/1")[0], 1)

    def test_anything_else_is_ignored(self):
        self.assertFalse(self.db.record_play("http://h/1", "maybe"))
        self.assertFalse(self.db.record_play("", "play"))
        self.assertIsNone(self.stat("http://h/1"))

    def test_plays_survive_a_rebuild(self):
        self.track(1)
        self.db.record_play("http://h/1", "play")
        self.db.clear("uuid:u")
        self.assertEqual(self.stat("http://h/1")[0], 1)


class TestFavouritesAndBatches(_DB):
    def test_favourite_tracks_and_albums(self):
        self.track(1)
        self.track(2, album_key="/m/Fav", album="F")
        self.track(3, album="Plain")
        with self.db._pool.write() as c:
            c.execute("UPDATE tracks SET artist='Ab', album='Old' WHERE obj_id='o3'")
        self.db.pl_add_track(FAVOURITES_ID, {"url": "http://h/1", "title": "T1"})
        self.db.album_fav_add("A2", "F", "/m/Fav")
        self.db.album_fav_add("Ab", "Old")
        self.assertEqual(self.db.favourite_urls(),
                         {"http://h/1", "http://h/2", "http://h/3"})

    def test_a_playlist_batch_prefers_the_unheard(self):
        pid = self.db.pl_create("Mix")
        for n in range(30):
            self.db.pl_add_track(pid, {"url": f"http://h/{n}", "title": f"T{n}",
                                       "artist": f"A{n}"})
        for n in range(10):
            self.db.record_play(f"http://h/{n}", "play")
        batch = self.db.shuffle_batch({"kind": "playlist", "id": pid})
        self.assertEqual({t["url"] for t in batch},
                         {f"http://h/{n}" for n in range(10, 30)})

    def test_a_genre_batch(self):
        for n in range(5):
            self.track(n, genre="Jazz")
        self.track(9, genre="Rock")
        batch = self.db.shuffle_batch({"kind": "genre", "udn": "uuid:u",
                                       "genre": "Jazz"})
        self.assertEqual(len(batch), 5)

    def test_a_missing_playlist_is_none(self):
        self.assertIsNone(self.db.shuffle_batch({"kind": "playlist", "id": "nope"}))

    def dealt(self):
        with self.db._pool.read() as c:
            return c.execute("SELECT pool, url, round FROM shuffle_dealt "
                             "ORDER BY round, url").fetchall()

    def test_a_round_is_remembered_and_turns_over(self):
        pid = self.db.pl_create("Mix")
        for n in range(5):
            self.db.pl_add_track(pid, {"url": f"http://h/{n}", "title": f"T{n}"})
        src = {"kind": "playlist", "id": pid}
        first = self.db.shuffle_batch(src)
        self.assertEqual(len(first), 5)
        self.assertEqual({r["round"] for r in self.dealt()}, {1})
        # Nothing heard: the same five are still due, still round 1.
        self.assertEqual(len(self.db.shuffle_batch(src)), 5)
        with self.db._pool.write() as c:        # all heard, after being dealt
            c.execute("UPDATE shuffle_dealt SET dealt_at = dealt_at - 100")
        for n in range(5):
            self.db.record_play(f"http://h/{n}", "play")
        self.db.shuffle_batch(src)
        self.assertEqual({r["round"] for r in self.dealt()}, {1, 2})
        with self.db._pool.write() as c:
            c.execute("UPDATE shuffle_dealt SET dealt_at = dealt_at - 100")
        for n in range(5):
            self.db.record_play(f"http://h/{n}", "play")
        self.db.shuffle_batch(src)
        self.assertEqual({r["round"] for r in self.dealt()}, {2, 3})   # 1 pruned

    def test_rounds_survive_a_rebuild(self):
        self.track(1)
        self.db.shuffle_batch({"kind": "genre", "udn": "uuid:u", "genre": "Jazz"})
        self.db.clear("uuid:u")
        self.assertEqual(len(self.dealt()), 1)


class _FakeDB:
    def __init__(self, batch=None):
        self.batch = batch
        self.plays, self.asked = [], []

    def record_play(self, url, outcome):
        self.plays.append((url, outcome))

    def shuffle_batch(self, source, exclude, after_artist):
        self.asked.append((source, list(exclude), after_artist))
        return self.batch


class TestRendererQueue(unittest.TestCase):
    SRC = {"kind": "playlist", "id": "p"}

    def queue(self, n=20, **kw):
        q = RendererQueue("uuid:r")
        with mock.patch("dlna_avtransport.avtransport_stop", return_value=True), \
             mock.patch("dlna_avtransport.avtransport_send", return_value=True), \
             mock.patch("dlna_avtransport.avtransport_set_next_uri"), \
             mock.patch.object(RendererQueue, "_monitor"):
            q.start("http://av", [_t(i) for i in range(n)], "Naim", **kw)
        return q

    def send(self, q, idx):
        with mock.patch("dlna_avtransport.avtransport_send", return_value=True), \
             mock.patch("dlna_avtransport.avtransport_set_next_uri") as nxt:
            q._index = idx
            q._send_current()
        return nxt

    def test_the_next_batch_comes_when_18_have_played(self):
        fake = _FakeDB([_t(f"n{i}") for i in range(20)])
        with mock.patch.object(dlna_library, "DB", fake):
            q = self.queue(shuffle=self.SRC)
            self.send(q, 17)
            self.assertEqual(fake.asked, [])
            nxt = self.send(q, 18)
        self.assertEqual(len(q._tracks), 40)
        source, exclude, after = fake.asked[0]
        self.assertEqual(source, self.SRC)
        self.assertEqual(exclude, [_t(18)["url"], _t(19)["url"]])
        self.assertEqual(after, "A19")
        self.assertEqual(nxt.call_args[0][1], _t(19)["url"])

    def test_only_once_per_batch(self):
        fake = _FakeDB([_t(f"n{i}") for i in range(20)])
        with mock.patch.object(dlna_library, "DB", fake):
            q = self.queue(shuffle=self.SRC)
            self.send(q, 18)
            self.send(q, 19)
        self.assertEqual(len(fake.asked), 1)

    def test_no_source_no_refill(self):
        fake = _FakeDB([_t("x")])
        with mock.patch.object(dlna_library, "DB", fake):
            q = self.queue()
            self.send(q, 19)
        self.assertEqual(fake.asked, [])
        self.assertEqual(len(q._tracks), 20)

    def test_a_vanished_playlist_lets_the_queue_end(self):
        fake = _FakeDB(None)
        with mock.patch.object(dlna_library, "DB", fake):
            q = self.queue(shuffle=self.SRC)
            self.send(q, 18)
        self.assertEqual(len(q._tracks), 20)

    def test_plays_and_skips_are_recorded(self):
        fake = _FakeDB()
        with mock.patch.object(dlna_library, "DB", fake):
            q = self.queue(n=3)
            q._started_at -= 30
            q._log_track_end("finished")
            self.send(q, 1)
            q._started_at -= 4
            q._log_track_end("user_next")
        self.assertEqual(fake.plays, [(_t(0)["url"], "play"), (_t(1)["url"], "skip")])

    def test_books_and_streams_are_never_counted(self):
        fake = _FakeDB()
        with mock.patch.object(dlna_library, "DB", fake):
            q = self.queue(n=2, is_book=True)
            q._started_at -= 300
            q._log_track_end("finished")
            q2 = self.queue(n=1)
            q2._tracks[0]["is_stream"] = True
            q2._started_at -= 300
            q2._log_track_end("user_stop")
        self.assertEqual(fake.plays, [])

    def test_a_failing_store_never_breaks_playback(self):
        broken = mock.Mock()
        broken.record_play.side_effect = RuntimeError("disk")
        with mock.patch.object(dlna_library, "DB", broken), \
             self.assertLogs("dlna.player", "WARNING"):
            q = self.queue(n=2)
            q._started_at -= 30
            q._log_track_end("finished")


class TestRoutes(_DB):
    def setUp(self):
        super().setUp()
        p = mock.patch.object(dlna_asgi_state, "DB", self.db)
        p.start()
        self.addCleanup(p.stop)
        self.pid = self.db.pl_create("Mix")
        for n in range(25):
            self.db.pl_add_track(self.pid, {"url": f"http://h/{n}",
                                            "title": f"T{n}", "artist": f"A{n}"})

    def post(self, path, payload, raw=None, headers=()):
        body = raw if raw is not None else json.dumps(payload).encode()
        return _request("POST", path, body=body, headers=headers)

    def test_a_batch(self):
        status, body = self.post("/api/shuffle_batch", {
            "source": {"kind": "playlist", "id": self.pid},
            "exclude": ["http://h/0", "http://h/1"]})
        self.assertEqual(status, 200)
        urls = [t["url"] for t in body["tracks"]]
        self.assertEqual(len(urls), 20)
        self.assertNotIn("http://h/0", urls)

    def test_refusals_have_a_code(self):
        for payload, status, code in (
                ({"source": {"kind": "album"}}, 400, "bad_source"),
                ({"source": {"kind": "playlist", "id": "gone"}}, 404, "not_found"),
                ({"source": {"kind": "playlist", "id": "x"}, "exclude": "u"},
                 400, "bad_request")):
            got = self.post("/api/shuffle_batch", payload)
            self.assertEqual((got[0], got[1]["code"]), (status, code), payload)
        for raw in (b"", b"{", b"[]", b"7"):
            self.assertEqual(self.post("/api/shuffle_batch", None, raw)[1]["code"],
                             "bad_request")

    def test_played(self):
        self.assertEqual(self.post("/api/played", {"url": "http://h/3",
                                                   "outcome": "play"})[0], 200)
        self.assertEqual(self.stat("http://h/3")[0], 1)
        for bad in ({"url": "http://h/3", "outcome": "loved"},
                    {"url": "file:///etc/passwd", "outcome": "play"},
                    {"url": 5, "outcome": "play"}):
            self.assertEqual(self.post("/api/played", bad)[1]["code"], "bad_request")
        self.assertEqual(self.stat("http://h/3")[0], 1)

    def test_get_is_405_and_cross_site_is_403(self):
        for path in ("/api/shuffle_batch", "/api/played"):
            self.assertEqual(_request("GET", path)[0], 405, path)
        status, _ = self.post("/api/played", {"url": "http://h/3", "outcome": "play"},
                              headers=[("sec-fetch-site", "cross-site")])
        self.assertEqual(status, 403)
        self.assertIsNone(self.stat("http://h/3"))


if __name__ == "__main__":
    unittest.main()
