# /// script
# requires-python = ">=3.11"
# dependencies = ["selenium>=4.27,<5"]
# ///
"""Exercise the deployed static app with independent Chrome profiles."""

import argparse
from contextlib import ExitStack
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic
from urllib.parse import parse_qs, urlsplit

from selenium import webdriver
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import Select, WebDriverWait


def element(browser, element_id):
    return browser.find_element(By.ID, element_id)


def until(browser, predicate, seconds=80):
    return WebDriverWait(browser, seconds).until(predicate)


def new_browser(profile, headed):
    options = webdriver.ChromeOptions()
    if not headed:
        options.add_argument("--headless=new")
    options.add_argument("--window-size=390,844")
    options.add_argument(f"--user-data-dir={profile}")
    return webdriver.Chrome(options=options)


def quit_browser(browser):
    if browser.service.is_connectable():
        browser.quit()


def join(browser, url, name):
    browser.get(url)
    element(browser, "name").send_keys(name)
    element(browser, "enter").click()
    until(browser, lambda driver: element(driver, "room").is_displayed())


def roster(browser):
    # Capture the labels and paths together, even when presence refreshes the rows.
    rows = browser.execute_script("""
        return Array.from(document.querySelectorAll("#players > li"), row => [
            row.querySelector(":scope > span").innerText.trim(),
            row.querySelector(".player-tools span").innerText.trim(),
        ]);
    """)
    return [tuple(row) for row in rows]


def connection_details(browser):
    return browser.execute_script("""
        return Array.from(document.querySelectorAll("#connection-errors > li"), row => row.textContent).join(" | ");
    """)


def cast_vote(browser, suspect):
    Select(element(browser, "suspect")).select_by_visible_text(suspect)
    element(browser, "cast-vote").click()


def deal_round(host, browsers):
    element(host, "start").click()
    for browser in browsers:
        until(browser, lambda driver: element(driver, "phase").text == "Round in play")


def role(browser):
    element(browser, "show-role").click()
    return element(browser, "role").text


def location_check(host, location):
    return element(host, "location-options").find_element(By.CSS_SELECTOR, f'input[value="{location}"]')


def configure_round(host):
    element(host, "host-options").find_element(By.TAG_NAME, "summary").click()
    presets = Select(element(host, "location-preset"))
    assert {option.text for option in presets.options} == {"SpyFall", "SpyFall2", "Custom"}
    presets.select_by_visible_text("SpyFall2")
    stock_location = location_check(host, "Book fair")
    assert stock_location.is_selected()
    stock_location.click()
    assert not stock_location.is_selected()
    assert Select(element(host, "location-preset")).first_selected_option.text == "Custom"

    duration = element(host, "round-minutes")
    duration.clear()
    duration.send_keys("4", Keys.TAB)
    # The custom list keeps locations in the order they were enabled.
    expected = ["Neighborhood café", "Aquarium", "Book fair"]
    element(host, "add-location-name").send_keys(expected[0])
    element(host, "add-location").click()
    for location in expected[1:]:
        if not location_check(host, location).is_selected():
            location_check(host, location).click()
    active = [
        checkbox.get_property("value")
        for checkbox in element(host, "location-options").find_elements(By.CSS_SELECTOR, "input:checked")
    ]
    for location in active:
        if location not in expected:
            location_check(host, location).click()

    element(host, "preset-name").send_keys("Test locations")
    element(host, "save-preset").click()
    select = Select(element(host, "location-preset"))
    assert select.first_selected_option.text == "Test locations"
    select.select_by_visible_text("SpyFall2")
    assert location_check(host, "Book fair").is_selected()
    select.select_by_visible_text("Test locations")
    assert all(location_check(host, location).is_selected() for location in expected)
    assert element(host, "character-roles").is_selected()
    return expected


def check_round_reference(browsers, expected):
    starter_lines = [element(browser, "question-starter").text for browser in browsers]
    assert len(set(starter_lines)) == 1, starter_lines
    assert starter_lines[0].startswith("Roll ") and starter_lines[0].endswith("asks the first question.")
    for browser in browsers:
        minutes, seconds = map(int, element(browser, "timer").text.split(":"))
        assert 0 < minutes * 60 + seconds <= 240
        details = element(browser, "round-locations")
        assert not details.get_property("open")
        details.find_element(By.TAG_NAME, "summary").click()
        labels = details.find_elements(By.TAG_NAME, "label")
        actual = [label.text for label in labels]
        assert actual == expected, (expected, actual)

    first_checkbox = element(browsers[0], "location-reference").find_element(By.TAG_NAME, "input")
    first_checkbox.send_keys(Keys.SPACE)
    assert first_checkbox.is_selected()
    # Wait through a room presence pulse while the checkbox has keyboard focus.
    browsers[0].execute_async_script("const done = arguments[0]; setTimeout(done, 1700);")
    assert browsers[0].switch_to.active_element == first_checkbox
    for browser in browsers[1:]:
        assert not element(browser, "location-reference").find_element(By.TAG_NAME, "input").is_selected()


def run(url, headed, require_direct):
    with TemporaryDirectory(prefix="spyfall-selenium-") as directory, ExitStack() as cleanup:
        def player(name):
            browser = new_browser(Path(directory) / name, headed)
            cleanup.callback(quit_browser, browser)
            return browser

        host = player("host")
        left = player("left")
        right = player("right")

        join(host, url, "Alex")
        invite = element(host, "invite").get_property("value")
        page, shared = urlsplit(host.current_url), urlsplit(invite)
        assert (shared.scheme, shared.netloc, shared.path) == (page.scheme, page.netloc, page.path)
        assert set(parse_qs(shared.fragment)) == {"room", "host"}
        join(left, invite, "Blair")
        join(right, invite, "Casey")

        for browser in (host, left, right):
            until(browser, lambda driver: len(roster(driver)) == 3
                  and sum(path in ("Direct", "Relay") for _, path in roster(driver)) == 2)
        initial_paths = roster(host)
        print("Initial host connection paths:", initial_paths, flush=True)

        def diagnostics():
            return "; ".join(
                f"{name}: {details}"
                for name, browser in zip(("Alex", "Blair", "Casey"), (host, left, right), strict=True)
                if (details := connection_details(browser))
            )

        initial_details = diagnostics()
        if initial_details:
            print(f"Initial relay details: {initial_details}", flush=True)
        if require_direct:
            started = monotonic()
            try:
                direct_peers = until(
                    host,
                    lambda driver: [name for name, path in roster(driver) if path == "Direct"],
                    seconds=50,
                )
            except TimeoutException as error:
                raise AssertionError(f"No direct link to host. Latest relay details: {diagnostics()}") from error
            elapsed = monotonic() - started
            print(f"PASS: direct host link to {', '.join(direct_peers)} "
                  f"({elapsed:.1f}s after the initial roster check)", flush=True)

        expected_locations = configure_round(host)
        assert not element(left, "host-options").is_displayed()
        assert not element(right, "host-options").is_displayed()
        deal_round(host, (host, left, right))
        check_round_reference((host, left, right), expected_locations)
        roles = [role(browser) for browser in (host, left, right)]
        assert roles.count("You are the spy.") == 1, roles
        location_cards = [card for card in roles if card.startswith("Location · ")]
        assert len(location_cards) == 2 and len(set(location_cards)) == 1, roles
        assert location_cards[0].removeprefix("Location · ") in expected_locations
        characters = [element(browser, "character-role").text for browser in (host, left, right)]
        assert characters[roles.index("You are the spy.")] == ""
        non_spy_characters = {character for character in characters if character}
        assert len(non_spy_characters) == 2 and all(role.startswith("Role · ") for role in non_spy_characters)
        print("PASS: invite URL, host settings, saved presets, round timer, first question and private locations")

        host.quit()
        for guest in (left, right):
            until(guest, lambda driver: any(name.startswith("Alex") and path == "Away"
                                           for name, path in roster(driver)), seconds=35)
            assert element(guest, "phase").text == "Round in play"
        timer = element(left, "timer").text
        until(left, lambda driver: element(driver, "timer").text != timer, seconds=4)

        host = player("host")
        host.get(invite)
        until(host, lambda driver: element(driver, "show-role").is_displayed())
        assert role(host) == roles[0]
        assert element(host, "character-role").text == characters[0]
        for guest in (left, right):
            until(guest, lambda driver: any(name.startswith("Alex") and path in ("Direct", "Relay")
                                           for name, path in roster(driver)))
            assert len(roster(guest)) == 3
        cast_vote(host, "Blair")
        cast_vote(left, "Blair")
        until(right, lambda driver: "2 of 3 voted" in element(driver, "vote-progress").text)
        assert element(right, "phase").text == "Round in play"
        assert not element(right, "result").is_displayed()

        cast_vote(right, "Alex")
        spy_name = ["Alex", "Blair", "Casey"][roles.index("You are the spy.")]
        for browser in (host, left, right):
            until(browser, lambda driver: element(driver, "result").is_displayed())
            result = element(browser, "result").text
            assert result.startswith(f"{spy_name} was the spy.")
            if spy_name == "Casey":
                assert result.endswith("Most votes: Blair (2)"), result
            else:
                assert "Tie:" in result and result.endswith("(1 each)"), result
            vote_rows = element(browser, "vote-flow").find_elements(By.TAG_NAME, "li")
            assert len(vote_rows) == 3
            assert sum("excluded from tally" in row.text for row in vote_rows) == 1
        print("PASS: private roles, host disconnect, continuing timer, rejoin and automatic vote reveal")

        late = player("late")
        join(late, invite, "Late arrival")
        until(late, lambda driver: ("Late arrival", "This device") in roster(driver))
        assert element(late, "phase").text == "Round revealed"
        host.find_element(By.CSS_SELECTOR, 'button[aria-label="Kick Late arrival"]').click()
        host.switch_to.alert.accept()
        until(late, lambda driver: "removed you" in element(driver, "status").text)
        until(host, lambda driver: len(roster(driver)) == 3)
        print("PASS: a new player can join between rounds")

        deal_round(host, (host, left, right))
        cast_vote(left, "Alex")
        element(host, "stop").click()
        host.switch_to.alert.accept()
        for browser in (host, left, right):
            until(browser, lambda driver: element(driver, "phase").text == "Lobby")
            assert not element(browser, "result").is_displayed()
            assert not element(browser, "show-role").is_displayed()
        print("PASS: host can end a round without revealing it")

        assert not left.find_elements(By.CSS_SELECTOR, "#players button.kick")
        right.quit()
        until(host, lambda driver: ("Casey", "Away") in roster(driver), seconds=35)
        host.find_element(By.CSS_SELECTOR, 'button[aria-label="Kick Casey"]').click()
        host.switch_to.alert.accept()
        for browser in (host, left):
            until(browser, lambda driver: len(roster(driver)) == 2)
        right = player("right")
        right.get(invite)
        until(right, lambda driver: "removed you" in element(driver, "status").text)
        assert not element(right, "room").is_displayed()
        assert len(roster(host)) == 2
        print("PASS: host kicks an absent seat and the removed profile cannot rejoin")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="Use an already hosted build")
    parser.add_argument("--headed", action="store_true", help="Show the Chrome windows")
    parser.add_argument("--require-direct", action="store_true", help="Require at least one direct host connection")
    args = parser.parse_args()
    if args.url:
        run(args.url, args.headed, args.require_direct)
        return

    web = Path(__file__).resolve().parents[1] / "web"
    required = ("spyfall_core.wasm", "spyfall_net.js", "spyfall_net_bg.wasm")
    if any(not (web / "pkg" / name).is_file() for name in required):
        parser.error("Build the WebAssembly files with ./build.sh before running the browser test.")
    handler = partial(SimpleHTTPRequestHandler, directory=web)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            run(f"http://127.0.0.1:{server.server_port}/", args.headed, args.require_direct)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    main()
