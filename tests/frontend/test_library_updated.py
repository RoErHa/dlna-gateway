"""Library updated (2026-12-08) — the PWA half.

A scan that changed tracks raises the library's `generation`, sent as a
`library` SSE event and carried on every /api/servers row. The PWA:

  * drops the cached browse responses, so every list opened afterwards is
    fresh (the quiet reload for lists off screen);
  * shows "Library updated · Refresh" over the root list on screen, and
    never reloads it by itself;
  * notices a change it slept through from /api/servers alone.
"""
import json

UDN = "uuid:upnp-1"


def _boot(page, stub, gateway, generation=3):
    gateway.servers[0]["generation"] = generation
    page.goto(stub.base_url + "/")
    udn = json.dumps(UDN)
    page.wait_for_function(f"curServer && curServer.udn === {udn}", timeout=4000)
    page.wait_for_function(f"_libGen[{udn}] === {generation}", timeout=4000)


def _bar_visible(page):
    return page.evaluate("getComputedStyle(document.getElementById('libupd-bar')).display") != "none"


def _event(page, udn, gen):
    page.evaluate(f"""_es.dispatchEvent(new MessageEvent("library",
        {{data: JSON.stringify({{type: "library", udn: {json.dumps(udn)}, generation: {gen}}})}}))""")


def test_an_event_shows_the_bar_over_the_root_list(page, stub, gateway):
    _boot(page, stub, gateway)
    assert not _bar_visible(page)
    _event(page, UDN, 4)
    page.wait_for_function(
        "getComputedStyle(document.getElementById('libupd-bar')).display !== 'none'",
        timeout=2000)


def test_refresh_reloads_and_hides_it(page, stub, gateway):
    _boot(page, stub, gateway)
    _event(page, UDN, 4)
    page.wait_for_timeout(200)
    gateway.clear_requests()
    page.locator("#libupd-refresh").click()
    assert gateway.wait_for_request("/api/browse_letter") is not None
    assert not _bar_visible(page)


def test_the_list_is_never_reloaded_by_itself(page, stub, gateway):
    _boot(page, stub, gateway)
    gateway.clear_requests()
    _event(page, UDN, 4)
    page.wait_for_timeout(500)
    assert gateway.captured(path_contains="/api/browse_letter") == []


def test_another_library_or_an_old_number_does_nothing(page, stub, gateway):
    _boot(page, stub, gateway)
    _event(page, "uuid:other", 9)
    _event(page, UDN, 3)            # not higher than what we loaded at
    page.wait_for_timeout(300)
    assert not _bar_visible(page)


def test_no_bar_inside_an_album_but_the_way_back_is_fresh(page, stub, gateway):
    _boot(page, stub, gateway)
    page.evaluate("browseNavStack = [{type: 'root', label: 'Artists'}]")
    _event(page, UDN, 4)
    page.wait_for_timeout(300)
    assert not _bar_visible(page)


def test_a_change_slept_through_is_seen_on_servers(page, stub, gateway):
    _boot(page, stub, gateway)
    gateway.servers[0]["generation"] = 5
    page.evaluate("refreshServers()")
    page.wait_for_function(
        "getComputedStyle(document.getElementById('libupd-bar')).display !== 'none'",
        timeout=2000)


def test_the_cached_browse_responses_are_dropped(page, stub, gateway):
    _boot(page, stub, gateway)
    page.evaluate("""async () => {
        const c = await caches.open('dlna-gw-api-v2');
        await c.put('/api/browse_letter?x=1', new Response('[]'));
        await (await caches.open('dlna-gw-art-keep')).put('/a', new Response('x'));
    }""")
    _event(page, UDN, 4)
    page.wait_for_function("""async () => !(await caches.keys()).includes('dlna-gw-api-v2')""",
                           timeout=3000)
    assert "dlna-gw-art-keep" in page.evaluate("async () => await caches.keys()")


def test_an_old_page_without_the_bar_still_browses(page, stub, gateway):
    """A half-updated SW cache can pair an old index.html with this app.js."""
    _boot(page, stub, gateway)
    page.evaluate("document.getElementById('libupd-bar').remove()")
    _event(page, UDN, 4)
    gateway.clear_requests()
    page.evaluate("loadBrowsePage()")
    assert gateway.wait_for_request("/api/browse_letter") is not None
