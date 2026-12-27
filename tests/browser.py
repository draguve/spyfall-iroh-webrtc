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

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait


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
    return [row.text for row in element(browser, "players").find_elements(By.TAG_NAME, "li")]


def role(browser):
    element(browser, "show-role").click()
    return element(browser, "role").text


def run(url, headed):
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
                  and sum(row.endswith(("Direct", "Relay")) for row in roster(driver)) == 2)
        print("Roster and observed network paths:", roster(host), flush=True)

        element(host, "start").click()
        for browser in (host, left, right):
            until(browser, lambda driver: element(driver, "phase").text == "Round in play")
        roles = [role(browser) for browser in (host, left, right)]
        assert roles.count("You are the spy.") == 1, roles
        location_cards = [card for card in roles if card.startswith("Location · ")]
        assert len(location_cards) == 2 and len(set(location_cards)) == 1, roles

        host.quit()
        for guest in (left, right):
            until(guest, lambda driver: any(row.startswith("Alex") and row.endswith("Away")
                                           for row in roster(driver)), seconds=35)
            assert element(guest, "phase").text == "Round in play"
        timer = element(left, "timer").text
        until(left, lambda driver: element(driver, "timer").text != timer, seconds=4)

        host = player("host")
        host.get(invite)
        until(host, lambda driver: element(driver, "show-role").is_displayed())
        assert role(host) == roles[0]
        for guest in (left, right):
            until(guest, lambda driver: any(row.startswith("Alex") and row.endswith(("Direct", "Relay"))
                                           for row in roster(driver)))
            assert len(roster(guest)) == 3
        element(host, "reveal").click()
        spy_name = ["Alex", "Blair", "Casey"][roles.index("You are the spy.")]
        for browser in (host, left, right):
            until(browser, lambda driver: element(driver, "result").is_displayed())
            assert element(browser, "result").text.startswith(f"{spy_name} was the spy.")
        print("PASS: private roles, host disconnect, continuing timer, rejoin and reveal")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", help="Use an already hosted build")
    parser.add_argument("--headed", action="store_true", help="Show the Chrome windows")
    args = parser.parse_args()
    if args.url:
        run(args.url, args.headed)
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
            run(f"http://127.0.0.1:{server.server_port}/", args.headed)
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    main()
