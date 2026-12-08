# Gateway contract: reporting plays (`POST /api/played`)

For rAudio. When rAudio plays a track **itself** (AVPlayer on `/stream`), the
gateway can't see how much of it was heard. Unless rAudio reports it, that
listening is not counted, and the gateway's fair shuffle and 📻 Radio treat the
track as unheard. This endpoint is how rAudio reports it. Nothing here changes
an existing endpoint.

Since gateway **2.5.0** (`1007ba4`). The refusals below were measured 2026-12-08 on
the live gateway over `:8443`; the writes are covered by `tests/test_shuffle.py`
(`TestRoutes`, `TestRecordPlay`), not measured live, so as not to add plays to the
owner's counts. *(code)* marks what was read, not measured. rAudio has no story
for this yet: this is an offer, not a request.

## Request

`POST /api/played`, JSON:

| Field | |
|---|---|
| `url` | text, required: the track's **own** url, exactly as the gateway gave it (the `url` field from `/api/playlist`, `/api/album_tracks` and the rest; for a Subsonic `tr:` id, the url it encodes). **Not** the `/stream?url=…` address rAudio fetches: counts are keyed by the track's url, and a play reported under another url counts for nothing. Must start `http://` or `https://`, at most 4,096 characters |
| `outcome` | `"play"` or `"skip"` |

| `outcome` | Send it when | The gateway records |
|---|---|---|
| `play` | **more than 20 s** of the track has been heard | `count + 1`, `last_played = now` |
| `skip` | the listener pressed **next** before 20 s were heard | `last_played = now` only: not a play, but the track goes to the back of the line |

## Reply

| Status | Body | When |
|---|---|---|
| 200 | `{"ok": true}` | recorded |
| 400 | `{"ok": false, "code": "bad_request", "error": …}` | not a JSON object, `url` missing or not an http(s) url, or `outcome` not one of the two |
| 403 | `{"error": "forbidden"}` | the request guard refused it (a browser-style cross-site request; rAudio sends no `Origin` and is not affected) |
| 404 | `{"detail": "Not Found"}` | a gateway older than 2.5.0. No `code`, which is how rAudio tells it from a refusal |
| 405 | `{"detail": "Method Not Allowed"}` | not a POST |

Read `code`, never the sentence in `error`.

## The rules rAudio must keep

The gateway checks the shape of a report, not whether it is true. These are the
client's job:

1. **Once per track start.** A report is not idempotent: each `play` adds 1.
   Don't retry a request that got an answer. A retry after a timeout can count a
   play twice; one extra play is harmless, so retrying once is fine, but not in a loop.
2. **"Heard" means listened to.** Add up the time that actually played: a seek
   forward, a stall or a pause is not listening. The PWA sums `timeupdate` steps
   under 2.5 s. When the total passes 20 s, send `play` at once. Don't wait for the
   end of the track, because iOS may suspend the app first.
3. **A skip is only "next" before 20 s.** Previous, stop, an error, the app being
   closed, or a new queue replacing this one is neither a play nor a skip: send
   nothing. After a `play` was sent, a later "next" is not also a skip.
4. **Never for audiobooks or radio.** The gateway does not filter them *(code)*:
   a chapter or a station reported here would be counted as music. Audiobooks keep
   their own bookmark (`/api/position`).
5. **Never for the Naim.** When rAudio sends a queue to a renderer
   (`POST /api/render_queue`), the gateway counts what the renderer plays itself,
   at the end of each track. Reporting it as well would count everything twice.
6. **One reporting path.** If rAudio ever plays through Subsonic and calls
   `scrobble`, that already counts a play: use one or the other, not both.
   (`scrobble` has no 20 s rule and no skip.)

## Related, if rAudio wants fair shuffle too

The same counts drive fair shuffle. A client can ask for batches itself with
`POST /api/shuffle_batch {source, exclude, after_artist}`, or hand the job to the
renderer with a `shuffle` source on `POST /api/render_queue`. Request, reply and
rules are in [FEATURES.md → Fair shuffle](FEATURES.md#fair-shuffle--playlists-genres-and-decades-2026-12-08).
Without `/api/played`, batches built for rAudio's own player would keep offering the
tracks it just played.
