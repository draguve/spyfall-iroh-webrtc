# /// script
# requires-python = ">=3.11"
# dependencies = ["selenium>=4.27,<5"]
# ///
"""Exercise the deployed static app with three independent Chrome profiles."""

import argparse
from contextlib import ExitStack
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic

from selenium import webdriver
from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.by import By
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


def player_rows(browser):
    return element(browser, "players").find_elements(By.TAG_NAME, "li")


def roster(browser):
    return [
        (row.find_element(By.CSS_SELECTOR, ":scope > span").text,
         row.find_element(By.CSS_SELECTOR, ".player-tools span").text)
        for row in player_rows(browser)
    ]


def connection_details(browser):
    rows = element(browser, "connection-errors").find_elements(By.TAG_NAME, "li")
    return " | ".join(row.get_property("textContent") for row in rows)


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

        deal_round(host, (host, left, right))
        roles = [role(browser) for browser in (host, left, right)]
        assert roles.count("You are the spy.") == 1, roles
        location_cards = [card for card in roles if card.startswith("Location · ")]
        assert len(location_cards) == 2 and len(set(location_cards)) == 1, roles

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
            assert result.endswith("Most votes: Blair (2)"), result
        print("PASS: private roles, host disconnect, continuing timer, rejoin and automatic vote reveal")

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
