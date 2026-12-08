#!/usr/bin/env python3
"""
dlna_shuffle.py — fair shuffle: which 20 tracks play next, and in what order.

Pure on purpose: every judgement here is a rule the owner chose
(2026-12-08), so it is tested directly, without a database or a renderer.

Why it exists. Plain shuffle reshuffles the WHOLE list every time it is
started, so a playlist played often keeps opening with tracks you heard
yesterday while others never come round. Here:

  * A batch is `BATCH` (20) tracks from one source — a playlist, a genre or
    a decade; never an album, whose order is the content.
  * A source deals its tracks in ROUNDS: every track once before any track
    twice. Within a round: longest since last played first (never played
    first of all), then fewest plays, then chance. Plays anywhere else (an
    album, the car) count towards "last played", so a song heard yesterday
    waits until late in the round.
  * A track dealt but never heard (you stopped after five) goes back into
    the round; "heard" means played or skipped AFTER it was dealt.
  * Up to `FAV_SLOTS` (3) places go to favourites FROM THAT SOURCE (a ⭐
    track, or a track on a favourite album). Favourites deal in a round of
    their own, so every batch can carry three — they come round more often
    than the rest, and still evenly among themselves. Either pool running
    short is topped up from the other (the ⭐ Favourites playlist itself
    still plays 20 at a time).
  * The batch is shuffled, then no artist plays twice in a row where the
    batch allows it — including across the seam with the previous batch.
  * When `REFILL_AT` (18) tracks of a batch have played, the next batch is
    appended, leaving out the tracks still queued.

Why rounds, and not just "longest unplayed first". That order alone was
built first and `TestEveryTrackGetsItsTurn` failed it: a batch plays in
shuffled order, so a track's last-played time says where it fell in its
batch, not how often it has played — nothing pulls the counts back
together, and over 240 plays a 47-track playlist drifted to a 6-play gap
(21 on a 7-track one). Comparing by calendar day instead was tried too and
drifted the same way. A round is what makes "ALL songs played equally" a
guarantee; the owner's order still decides who goes first inside it.

What counts as a play (`play_outcome`): more than `PLAY_MIN_SEC` (20 s)
heard. A ⏭ before that is a SKIP: not a play, but the track is stamped as
heard, so a song skipped on purpose goes to the back of the line (and is
done for this round) instead of returning in the next batch.
"""
from __future__ import annotations

import random

BATCH = 20
REFILL_AT = 18
FAV_SLOTS = 3
PLAY_MIN_SEC = 20.0

KINDS = ("playlist", "genre", "decade")

# END reasons that say nothing about what was heard: the renderer was gone or
# never started the track, so neither a play nor a skip is recorded.
_NO_VERDICT = frozenset({"send_failed", "watchdog", "renderer_lost"})


def play_outcome(played_sec: float, reason: str = "") -> str | None:
    """'play', 'skip' or None for one track that stopped after `played_sec`."""
    if reason in _NO_VERDICT:
        return None
    try:
        played = float(played_sec)
    except (TypeError, ValueError):
        return None
    if played > PLAY_MIN_SEC:
        return "play"
    if reason == "user_next":
        return "skip"
    return None


def parse_source(raw) -> dict | None:
    """The normalised shuffle source, or None if it is not one we serve."""
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind")
    if kind == "playlist":
        pl = raw.get("id")
        return {"kind": kind, "id": pl} if isinstance(pl, str) and pl else None
    udn = raw.get("udn")
    if not isinstance(udn, str) or not udn:
        return None
    if kind == "genre":
        genre = raw.get("genre")
        if isinstance(genre, str) and genre:
            return {"kind": kind, "udn": udn, "genre": genre}
        return None
    if kind == "decade":
        dec = raw.get("decade")
        if isinstance(dec, bool):
            return None
        try:
            dec = int(dec)
        except (TypeError, ValueError):
            return None
        return {"kind": kind, "udn": udn, "decade": dec} if dec % 10 == 0 else None
    return None


def order_key(stats: dict, url: str, rng: random.Random) -> tuple:
    """Sort key: never played first, then the longest since last played,
    then the fewest plays, then chance. `stats[url] = (count, last_played)`."""
    count, last = stats.get(url, (0, None))
    return (int(last or -1), int(count or 0), rng.random())


def _artist_key(track: dict, n: int) -> str:
    a = (track.get("artist") or "").strip().casefold()
    return a or f"\0blank{n}"     # untagged tracks are not one artist


def spread_artists(tracks: list, rng: random.Random,
                   after_artist: str = "") -> list:
    """Shuffle, then order so no artist plays twice in a row where possible.

    Greedy: each step takes a track of the artist with the MOST tracks left
    (ties by chance) among those that differ from the last one. Taking the
    biggest first is what makes it succeed whenever an order without repeats
    exists; with mostly one track per artist it is plain chance."""
    items = list(tracks)
    rng.shuffle(items)
    groups: dict[str, list] = {}
    for n, t in enumerate(items):
        groups.setdefault(_artist_key(t, n), []).append(t)
    out: list = []
    prev = (after_artist or "").strip().casefold() or None
    while groups:
        sizes = [(len(v), rng.random(), k) for k, v in groups.items()]
        allowed = [s for s in sizes if s[2] != prev] or sizes
        _, _, key = max(allowed)
        out.append(groups[key].pop())
        if not groups[key]:
            del groups[key]
        prev = key
    return out


def source_key(source: dict) -> str:
    """The store's name for a parsed source: one set of rounds each."""
    if source["kind"] == "playlist":
        return f"playlist:{source['id']}"
    if source["kind"] == "genre":
        return f"genre:{source['udn']}:{source['genre']}"
    return f"decade:{source['udn']}:{source['decade']}"


def _heard_since(url: str, stats: dict, at) -> bool:
    last = stats.get(url, (0, None))[1]
    return at is not None and bool(last) and last > at


def _due(pool: list, stats: dict, rounds: dict,
         rng: random.Random) -> tuple[list, bool, set]:
    """One rotation's tracks due now, in play order →
    (due, round_restarted, owed_urls).

    `rounds = {"cur": {url: dealt_at}, "prev": {url: dealt_at}}`. A track is
    DONE for the current round once heard (played or skipped) after it was
    dealt; dealt and never heard, it is due again. A track dealt in the
    PREVIOUS round and never heard is OWED: the round ended while it was
    still queued and then playback stopped. It is due as well, and since it
    is also due in the current round, it plays once for each — without this,
    stopping just after a round turned over cost those tracks a turn for
    good.

    Nothing due → a new round. A batch never reaches across into the next
    round (mixing the two is exactly what let counts drift), so the end of a
    round may make a short batch; the queue asks for the next one two tracks
    later anyway."""
    cur, prev = rounds.get("cur", {}), rounds.get("prev", {})

    def owed(u):
        return u in prev and not _heard_since(u, stats, prev[u])

    def by_order(ts):
        return sorted(ts, key=lambda t: order_key(stats, t["url"], rng))

    due = [t for t in pool if owed(t["url"])
           or not _heard_since(t["url"], stats, cur.get(t["url"]))]
    if due or not pool:
        return by_order(due), False, {t["url"] for t in due if owed(t["url"])}
    # New round: this one becomes the previous; nothing in it is owed yet
    # except what is queued right now (excluded from `pool`, so not here).
    return by_order(pool), True, set()


def pick_batch(tracks: list, stats: dict, favs: set, exclude=(),
               rounds: dict | None = None, n: int = BATCH,
               fav_slots: int = FAV_SLOTS, after_artist: str = "",
               rng: random.Random | None = None) -> tuple[list, dict]:
    """The next batch from `tracks` (dicts with a `url`), ready to play,
    and what the store must remember about it.

    `rounds = {pool: {"cur": {url: at}, "prev": {url: at}}}` for the pools
    "fav" and "all". Returns `(batch, memo)`, `memo[pool] = (restarted,
    dealt_cur, dealt_prev)`: on a restart the store starts a new round
    first (the current one becomes the previous), then stamps `dealt_cur`
    in the current round and `dealt_prev` — owed tracks dealt again — in
    the previous one."""
    rng = rng or random.Random()
    rounds = rounds or {}
    seen: set = set()
    pool = []
    for t in tracks:
        url = t.get("url") or ""
        if url and url not in seen:
            seen.add(url)
            pool.append(t)
    skip = set(exclude or ())
    # The excluded tracks are still queued; leaving them out keeps a song
    # from playing twice in a row. A list that is nothing BUT them (one or
    # two tracks) still plays rather than stopping.
    pool = [t for t in pool if t["url"] not in skip] or pool
    picked, memo = {}, {}
    for name, group in (("fav", [t for t in pool if t["url"] in favs]),
                        ("all", [t for t in pool if t["url"] not in favs])):
        picked[name] = _due(group, stats, rounds.get(name, {}), rng)
    fav, rest = picked["fav"][0], picked["all"][0]
    k_fav = min(fav_slots, len(fav))
    k_rest = min(n - k_fav, len(rest))
    k_fav = min(n - k_rest, len(fav))     # too few others: favourites fill in
    chosen = {"fav": fav[:k_fav], "all": rest[:k_rest]}
    for name, (_, restarted, owed) in picked.items():
        urls = [t["url"] for t in chosen[name]]
        memo[name] = (restarted, [u for u in urls if u not in owed],
                      [u for u in urls if u in owed])
    return spread_artists(chosen["fav"] + chosen["all"], rng, after_artist), memo
