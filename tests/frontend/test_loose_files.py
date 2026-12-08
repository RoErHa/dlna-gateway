"""
📂 Loose files (2026-12-08) — root-level files whose tags may need
fixing, picked out in the letter bar and fixed in the edit form. On a
Mac only, by the owner's choice.

What matters, each a test:
  * the entry exists on a Mac, and NOT on an iPad (which also reports a
    Mac platform — touch points tell them apart), a phone or Windows;
  * it shows how many files still look wrong;
  * the doubtful files come first, each with what looks wrong;
  * "Use suggestion" fills the form and saves nothing by itself;
  * "Save & next" posts only the changed fields and opens the next
    doubtful file; after the last one the form closes;
  * a file the words cannot fix says so, with no suggestion button;
  * the edit form opened from anywhere else shows none of this.
"""
import json

import pytest

from tests.frontend.conftest import _boot

UDN = "uuid:upnp-1"


def _f(n, title, artist, album, hints=(), suggestion=None):
    return {"url": f"http://h/{n}", "title": title, "artist": artist,
            "album": album, "genre": "", "album_key": f"~loose:{n}",
            "hints": [{"code": c, "text": t} for c, t in hints],
            "suggestion": suggestion or {}}


def _seed(gateway):
    gateway.loose_files[UDN] = [
        _f(1, "Del Amitri, Nothing Ever Happens", "MongDoubtDave",
           "MongDoubtDave: Del Amitri, Nothing Ever Happens via SoundCloud.com",
           [("artist_in_title", "The title starts with an artist (“Del Amitri”)."),
            ("download_label", "The album is a download label (“via SoundCloud.com”).")],
           {"artist": "Del Amitri", "title": "Nothing Ever Happens",
            "album": "Nothing Ever Happens"}),
        _f(2, "Guided Meditation", "Audio Book", "",
           [("placeholder_artist", "“Audio Book” is not a name.")]),
        _f(3, "Tell her this", "Del Amitri", "Morkelfan"),
    ]


def _open(page, stub, platform="MacIntel", touch=0):
    page.add_init_script(
        f"Object.defineProperty(navigator,'platform',"
        f"{{get:()=>'{platform}',configurable:true}});"
        f"Object.defineProperty(navigator,'maxTouchPoints',"
        f"{{get:()=>{touch},configurable:true}});")
    page.set_viewport_size({"width": 1280, "height": 800})
    _boot(page, stub)
    return page


def _letters(page):
    return page.eval_on_selector_all(
        "#letter-bar .letter-btn", "els => els.map(e => e.textContent)")


def _to_loose(page):
    page.wait_for_function(
        "[...document.querySelectorAll('#letter-bar .letter-btn')]"
        ".some(b => b.textContent === '📂 2')", timeout=3000)
    page.locator("#letter-bar .letter-btn", has_text="📂").click()
    page.wait_for_selector(".loose-row", timeout=3000)


def test_the_entry_shows_on_a_mac_with_the_count(page, stub, gateway):
    _seed(gateway)
    _open(page, stub)
    page.wait_for_function(
        "[...document.querySelectorAll('#letter-bar .letter-btn')]"
        ".some(b => b.textContent === '📂 2')", timeout=3000)
    assert _letters(page).index("📂 2") < _letters(page).index("⭐")


@pytest.mark.parametrize("platform,touch", [
    ("MacIntel", 5),      # an iPad
    ("iPhone", 5),
    ("Win32", 0),
])
def test_no_entry_anywhere_else(page, stub, gateway, platform, touch):
    _seed(gateway)
    _open(page, stub, platform, touch)
    page.wait_for_selector("#letter-bar .letter-btn", timeout=3000)
    assert not any(l.startswith("📂") for l in _letters(page))
    assert not any("/api/loose_files" in r["path"] for r in gateway.requests)


def test_the_doubtful_ones_come_first_with_what_looks_wrong(page, stub, gateway):
    _seed(gateway)
    _open(page, stub)
    _to_loose(page)
    rows = page.locator(".loose-row")
    assert rows.count() == 3
    assert "Del Amitri, Nothing Ever Happens" in rows.nth(0).inner_text()
    assert "download label" in rows.nth(0).locator(".loose-hint").inner_text()
    assert rows.nth(2).locator(".loose-hint").count() == 0
    assert "Their album is their tags" in page.inner_text(".loose-intro")


def test_use_suggestion_fills_the_form_and_saves_nothing(page, stub, gateway):
    _seed(gateway)
    _open(page, stub)
    _to_loose(page)
    page.locator(".loose-row").nth(0).click()
    page.wait_for_selector("#edit-modal.open", timeout=3000)
    assert page.is_visible("#edit-loose")
    assert "1 of 3" in page.inner_text("#edit-loose-pos")
    assert "download label" in page.inner_text("#edit-hint")
    gateway.clear_requests()
    page.click("#edit-suggest")
    assert page.input_value("#edit-artist") == "Del Amitri"
    assert page.input_value("#edit-title") == "Nothing Ever Happens"
    assert page.input_value("#edit-album") == "Nothing Ever Happens"
    assert not any(r["path"] == "/api/edit_track" for r in gateway.requests)


def test_save_and_next_posts_the_change_and_opens_the_next(page, stub, gateway):
    _seed(gateway)
    _open(page, stub)
    _to_loose(page)
    page.locator(".loose-row").nth(0).click()
    page.wait_for_selector("#edit-modal.open", timeout=3000)
    page.click("#edit-suggest")
    gateway.clear_requests()
    page.click("#edit-save-next")
    req = gateway.wait_for_request("/api/edit_track", method="POST")
    assert json.loads(req["body"]) == {"url": "http://h/1", "artist": "Del Amitri",
                           "title": "Nothing Ever Happens",
                           "album": "Nothing Ever Happens"}
    page.wait_for_function(
        "document.getElementById('edit-title').value === 'Guided Meditation'",
        timeout=3000)
    assert page.is_visible("#edit-modal.open")
    # The fixed file no longer counts.
    page.wait_for_function(
        "[...document.querySelectorAll('#letter-bar .letter-btn')]"
        ".some(b => b.textContent === '📂 1')", timeout=3000)


def test_no_suggestion_says_so(page, stub, gateway):
    _seed(gateway)
    _open(page, stub)
    _to_loose(page)
    page.locator(".loose-row").nth(1).click()
    page.wait_for_selector("#edit-modal.open", timeout=3000)
    assert "No suggestion" in page.inner_text("#edit-hint")
    assert not page.is_visible("#edit-suggest")


def test_after_the_last_one_the_form_closes(page, stub, gateway):
    _seed(gateway)
    gateway.loose_files[UDN] = gateway.loose_files[UDN][1:]   # one doubtful file
    _open(page, stub)
    page.wait_for_function(
        "[...document.querySelectorAll('#letter-bar .letter-btn')]"
        ".some(b => b.textContent === '📂 1')", timeout=3000)
    page.locator("#letter-bar .letter-btn", has_text="📂").click()
    page.wait_for_selector(".loose-row", timeout=3000)
    page.locator(".loose-row").nth(0).click()
    page.wait_for_selector("#edit-modal.open", timeout=3000)
    page.fill("#edit-artist", "Someone Real")
    page.click("#edit-save-next")
    page.wait_for_function(
        "!document.getElementById('edit-modal').classList.contains('open')",
        timeout=3000)
    page.wait_for_function(
        "[...document.querySelectorAll('#letter-bar .letter-btn')]"
        ".some(b => b.textContent === '📂')", timeout=3000)


def test_the_form_opened_elsewhere_shows_none_of_it(page, stub, gateway):
    _seed(gateway)
    _open(page, stub)
    page.evaluate("openEditModal({url: 'http://h/x', title: 'T'})")
    page.wait_for_selector("#edit-modal.open", timeout=3000)
    assert not page.is_visible("#edit-loose")
    assert not page.is_visible("#edit-save-next")
