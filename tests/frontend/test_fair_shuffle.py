"""Fair shuffle (2026-12-08) — the PWA half.

Playlists, genres and decades with 🔀 on ask the gateway for a BATCH
(`POST /api/shuffle_batch`) instead of shuffling the whole list here, play
it in the order given, and ask for the next batch once 18 have played.
What was heard goes back as `POST /api/played`: a play past 20 s, a skip
on ⏭ before that. The rules themselves are tested in tests/test_shuffle.py;
these check the wiring the browser owns.
"""
import json


def _tracks(prefix, n, artist="A"):
    return [{"url": f"http://stub/{prefix}{i}.flac", "title": f"{prefix}{i}",
             "artist": f"{artist}{i}", "album": "B", "art": "", "mime": ""}
            for i in range(n)]


def _boot(page, stub, gateway, renderer=False):
    gateway.add_playlist("pl-1", "Mix", _tracks("p", 5))
    if renderer:
        gateway.renderers = [{"udn": "uuid:naim", "name": "Naim"}]
    page.goto(stub.base_url + "/")
    page.wait_for_function("typeof playPlaylist === 'function'", timeout=4000)
    if renderer:
        page.wait_for_function(
            "document.querySelectorAll('#output-sel option').length >= 2",
            timeout=4000)
        page.select_option("#output-sel", "upnp:uuid:naim")
    page.evaluate("shuffleEnabled = true")


def _body(req):
    return json.loads(req["body"])


def test_playlist_plays_the_gateways_batch_in_its_order(page, stub, gateway):
    _boot(page, stub, gateway)
    batch = _tracks("b", 20)
    gateway.shuffle_batches = [batch]
    gateway.clear_requests()
    page.evaluate("playPlaylist('pl-1')")
    req = gateway.wait_for_request("/api/shuffle_batch", method="POST")
    assert _body(req)["source"] == {"kind": "playlist", "id": "pl-1"}
    page.wait_for_function("browserQueue.length === 20", timeout=3000)
    # Not reshuffled here: the gateway's order is the order.
    assert page.evaluate("browserQueue.map(t => t.url)") == [t["url"] for t in batch]


def test_shuffle_off_plays_the_list_in_order(page, stub, gateway):
    _boot(page, stub, gateway)
    page.evaluate("shuffleEnabled = false")
    gateway.shuffle_batches = [_tracks("b", 20)]
    gateway.clear_requests()
    page.evaluate("playPlaylist('pl-1')")
    page.wait_for_function("browserQueue.length === 5", timeout=3000)
    assert gateway.captured(method="POST", path_contains="/api/shuffle_batch") == []
    assert page.evaluate("browserQueue.map(t => t.title)") == [f"p{i}" for i in range(5)]


def test_no_batch_falls_back_to_the_whole_list(page, stub, gateway):
    _boot(page, stub, gateway)
    gateway.shuffle_batches = []          # the stub answers 404 not_found
    page.evaluate("playPlaylist('pl-1')")
    page.wait_for_function("browserQueue.length === 5", timeout=3000)
    assert page.evaluate("browserShuffleSrc") is None


def test_the_next_batch_is_asked_for_once_18_have_played(page, stub, gateway):
    _boot(page, stub, gateway)
    first, second = _tracks("b", 20), _tracks("c", 20)
    gateway.shuffle_batches = [first, second]
    page.evaluate("playPlaylist('pl-1')")
    page.wait_for_function("browserQueue.length === 20", timeout=3000)
    gateway.clear_requests()
    page.evaluate("browserIdx = 17; _browserPlayIdx(17)")
    page.wait_for_timeout(300)
    assert gateway.captured(method="POST", path_contains="/api/shuffle_batch") == []
    page.evaluate("browserIdx = 18; _browserPlayIdx(18)")
    req = gateway.wait_for_request("/api/shuffle_batch", method="POST")
    body = _body(req)
    assert body["exclude"] == [first[18]["url"], first[19]["url"]]
    assert body["after_artist"] == first[19]["artist"]
    page.wait_for_function("browserQueue.length === 40", timeout=3000)
    assert page.evaluate("browserQueue[20].url") == second[0]["url"]


def test_a_new_queue_is_never_extended_by_an_old_refill(page, stub, gateway):
    _boot(page, stub, gateway)
    gateway.shuffle_batches = [_tracks("b", 20)]
    page.evaluate("playPlaylist('pl-1')")
    page.wait_for_function("browserQueue.length === 20", timeout=3000)
    page.evaluate(f"playTracklist({json.dumps(_tracks('a', 3))}, 'Album', 'X')")
    page.wait_for_function("browserQueue.length === 3", timeout=3000)
    gateway.clear_requests()
    page.evaluate("browserIdx = 2; _browserPlayIdx(2)")
    page.wait_for_timeout(300)
    assert gateway.captured(method="POST", path_contains="/api/shuffle_batch") == []


def test_renderer_queue_carries_the_source(page, stub, gateway):
    _boot(page, stub, gateway, renderer=True)
    gateway.shuffle_batches = [_tracks("b", 20)]
    gateway.clear_requests()
    page.evaluate("playPlaylist('pl-1')")
    req = gateway.wait_for_request("/api/render_queue", method="POST")
    body = _body(req)
    assert body["shuffle"] == {"kind": "playlist", "id": "pl-1"}
    assert len(body["tracks"]) == 20


def test_genre_play_all_shuffles_by_genre(page, stub, gateway):
    _boot(page, stub, gateway)
    gateway.shuffle_batches = [_tracks("g", 20)]
    page.evaluate("""_showGenreAlbumsInner({genre: 'Jazz', album_count: 2})""")
    gateway.clear_requests()
    page.evaluate("document.getElementById('browse-play-all').onclick()")
    req = gateway.wait_for_request("/api/shuffle_batch", method="POST")
    src = _body(req)["source"]
    assert src["kind"] == "genre" and src["genre"] == "Jazz" and src["udn"]


def _armed(page, book=False):
    page.evaluate(f"""
      activeDevice = 'browser';
      browserQueueIsBook = {str(book).lower()};
      browserQueue = {json.dumps(_tracks('h', 3))};
      browserIdx = 0;
      _playRepStart(browserQueue[0]);
    """)


def _tick(page, heard):
    page.evaluate(f"""
      _playRep && (_playRep.heard = {heard});
      document.getElementById('browser-audio').dispatchEvent(new Event('timeupdate'));
    """)


def _played(gateway):
    return [_body(r) for r in gateway.captured(method="POST",
                                               path_contains="/api/played")]


def test_more_than_20_seconds_is_one_play(page, stub, gateway):
    _boot(page, stub, gateway)
    _armed(page)
    gateway.clear_requests()
    _tick(page, 19.5)
    page.wait_for_timeout(200)
    assert _played(gateway) == []
    _tick(page, 20.5)
    _tick(page, 40)
    gateway.wait_for_request("/api/played", method="POST")
    page.wait_for_timeout(200)
    assert _played(gateway) == [{"url": "http://stub/h0.flac", "outcome": "play"}]


def test_next_before_20_seconds_is_a_skip(page, stub, gateway):
    _boot(page, stub, gateway)
    _armed(page)
    gateway.clear_requests()
    _tick(page, 5)
    page.evaluate("control({action: 'next'})")
    gateway.wait_for_request("/api/played", method="POST")
    assert _played(gateway)[0] == {"url": "http://stub/h0.flac", "outcome": "skip"}


def test_next_after_a_play_is_not_also_a_skip(page, stub, gateway):
    _boot(page, stub, gateway)
    _armed(page)
    gateway.clear_requests()
    _tick(page, 25)
    gateway.wait_for_request("/api/played", method="POST")
    page.evaluate("control({action: 'next'})")
    page.wait_for_timeout(300)
    assert [p["outcome"] for p in _played(gateway)
            if p["url"] == "http://stub/h0.flac"] == ["play"]


def test_audiobook_chapters_are_never_counted(page, stub, gateway):
    _boot(page, stub, gateway)
    _armed(page, book=True)
    gateway.clear_requests()
    _tick(page, 60)
    page.evaluate("control({action: 'next'})")
    page.wait_for_timeout(300)
    assert _played(gateway) == []
