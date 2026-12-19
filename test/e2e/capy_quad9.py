#!/usr/bin/env python3
"""Public Quad9 feed regression through a real, isolated Capy Reader emulator."""
import argparse
import re
import subprocess
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

FEED = "https://quad9-news-rss.olejnikmax.workers.dev/feed.xml"
CONTENT = "{http://purl.org/rss/1.0/modules/content/}encoded"


def run(*args):
    return subprocess.check_output(args, stderr=subprocess.DEVNULL)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--serial", required=True)
    parser.add_argument("--isolated", action="store_true",
                        help="Confirm this is a test emulator with only the fresh public Quad9 subscription.")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--expect-icon", action="store_true", help="Assert published Quad9 logo pixels on the synced list.")
    parser.add_argument("--article", default="Trends H1 2026: Cyber Insights")
    parser.add_argument("--cover-ocr", default="Cyber Insights Report")
    parser.add_argument("--chart-accessible", default="Bar chart showing the top blocked domains")
    parser.add_argument("--chart-ocr", default="Cryptojacking (mining pools)")
    parser.add_argument("--last-reference", default="sansec.io/research/polyfill-supply-chain-attack")
    args = parser.parse_args()
    if not args.isolated or not re.fullmatch(r"emulator-\d+", args.serial):
        parser.error("Use a dedicated, isolated Android emulator, never a physical phone.")
    args.output.mkdir(parents=True, exist_ok=True)

    def adb(*command):
        return run("adb", "-s", args.serial, *command)

    def nodes():
        adb("shell", "uiautomator", "dump", "/sdcard/rss-capy-e2e.xml")
        return list(ET.fromstring(adb("shell", "cat", "/sdcard/rss-capy-e2e.xml")).iter("node"))

    def label(n):
        return " ".join([n.get("text", ""), n.get("content-desc", "")]).strip()

    def visible(ns):
        return " ".join(map(label, ns))

    def bounds(n):
        return list(map(int, re.findall(r"\d+", n.get("bounds", ""))))

    def click(n):
        x1, y1, x2, y2 = bounds(n)
        adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))
        time.sleep(.6)

    dims = re.findall(r"(\d+)x(\d+)", adb("shell", "wm", "size").decode())[-1]
    width, height = map(int, dims)

    def swipe(start=.86, end=.30, duration=420):
        adb("shell", "input", "swipe", str(width // 2), str(int(height * start)),
            str(width // 2), str(int(height * end)), str(duration))
        time.sleep(.35)

    def capture(name):
        path = args.output / (name + ".png")
        path.write_bytes(adb("exec-out", "screencap", "-p"))
        return " ".join(run("tesseract", str(path), "stdout", "--psm", "11").decode().split())

    def norm(text):
        return " ".join(text.lower().split())

    def no_footer(text):
        assert "html adapted for rss" not in norm(text), "Generated footer appeared in reader"
        assert "cc by-nc-sa 4.0" not in norm(text), "Generated license footer appeared in reader"

    # The XML check establishes the expected source content independently of app caches.
    req = urllib.request.Request(FEED, headers={"User-Agent": "Quad9NewsRSS/1.0"})
    with urllib.request.urlopen(req, timeout=30) as response:
        items = ET.fromstring(response.read()).findall("./channel/item")
    item = next((i for i in items if i.findtext("title") == args.article), None)
    assert item is not None, "Fixture article expired: choose a current chart-heavy article"
    html = item.findtext(CONTENT, "")
    assert html.count("<img ") >= 2 and args.last_reference in html, "Feed fixture lacks graphics or final reference"
    no_footer(html)

    ns = nodes()
    assert any(n.get("package") == "com.capyreader.app" for n in ns), "Open Capy Reader on the emulator"
    # Start on the test feed's article list; find the fixture by its visible title.
    for _ in range(12):
        match = next((n for n in ns if n.get("text") == args.article and bounds(n)), None)
        if match is not None:
            break
        swipe(.80, .35, 450)
        ns = nodes()
    else:
        raise AssertionError("Start on the fresh public Quad9 article list")
    if args.expect_icon:
        _, top, _, bottom = bounds(match)
        x_end = int(width * .10)
        y_start = max(0, top - int(height * .025))
        crop_height = min(height, bottom) - y_start
        path = args.output / "00-feed-icon.png"
        path.write_bytes(adb("exec-out", "screencap", "-p"))
        rgb = run("magick", str(path), "-crop", f"{x_end}x{crop_height}+0+{y_start}", "-depth", "8", "rgb:-")
        red = sum(1 for r, g, b in zip(rgb[::3], rgb[1::3], rgb[2::3])
                  if r > 135 and r > g * 1.8 and r > b * 1.2)
        assert red > 30, "Quad9 red feed icon missing from article row"
    click(match)
    time.sleep(1.3)
    ns = nodes()
    assert args.article in visible(ns)
    assert "Extract Full Content" in visible(ns), "Full-content extraction must be OFF"
    assert norm(args.cover_ocr) in norm(capture("01-cover")), "No rendered cover found via screenshot OCR"

    for _ in range(20):
        ns = nodes()
        if args.chart_accessible in visible(ns):
            chart = capture("02-chart")
            if norm(args.chart_ocr) in norm(chart):
                break
        swipe(.83, .28, 450)
    else:
        raise AssertionError("No visible rendered in-article chart")
    no_footer(chart)

    for _ in range(70):
        ns = nodes()
        text = visible(ns)
        no_footer(text)
        final = next((n for n in ns if args.last_reference in label(n) and bounds(n)), None)
        if final is not None:
            if bounds(final)[3] > height * .72:
                swipe(.77, .53, 700)
                ns = nodes()
                text = visible(ns)
                final = next((n for n in ns if args.last_reference in label(n) and bounds(n)), None)
            assert final is not None, "Final reference scrolled out of view; retry"
            assert bounds(final)[3] <= height * .91, "Final reference not visible"
            no_footer(text)
            no_footer(capture("03-ending"))
            print("PASS Capy: cover pixels, inline chart pixels, original final reference, no generated footer (extraction off).")
            return
        if "Extract Full Content" in text and "Keeping Private Namespace" in text:
            raise AssertionError("Scrolled into next article before verifying ending")
        swipe(.86, .20, 260)
    raise AssertionError("Final publisher reference not reached")


if __name__ == "__main__":
    main()
