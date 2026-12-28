"""Stream Go diagnostics and report elapsed times, including failed tests."""

import heapq
import html
import json
import os
import sys

packages = []
slowest = []
for line in sys.stdin:
    try:
        event = json.loads(line)
    except json.JSONDecodeError:
        # Preserve any plain-text diagnostics from the toolchain.
        print(line, end="")
        continue

    action = event["Action"]
    output = event.get("Output", "")
    if output and not output.startswith(("=== RUN ", "=== PAUSE ", "=== CONT ", "--- PASS: ")):
        print(output, end="")

    if action not in ("pass", "fail", "skip"):
        continue
    package = event["Package"]
    test = event.get("Test")
    elapsed = event.get("Elapsed", 0)
    if not test:
        packages.append((elapsed, package, action))
    elif "/" not in test:
        row = (elapsed, f"{package} {test}", action)
        if len(slowest) < 20:
            heapq.heappush(slowest, row)
        else:
            heapq.heappushpop(slowest, row)

with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
    print("## Go test (race)\n", file=summary)
    print("Elapsed seconds; parallel runs overlap. Package times exclude compilation.\n", file=summary)
    for title, rows in (("Packages", packages), ("Slowest top-level tests", slowest)):
        print(f"### {title}\n\n<pre>", file=summary)
        for elapsed, name, action in sorted(rows, reverse=True):
            print(f"{elapsed:8.3f}  {action}  {html.escape(name)}", file=summary)
        print("</pre>\n", file=summary)
