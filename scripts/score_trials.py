"""Summarize blinded trial outcomes without sending or storing any data.

Use opaque, unique trial IDs and short client/version labels. Never include
prompts, names, credentials, or other personal data. Mark route=mcp only with
evidence of a call. Mark unverified routes unknown. Score correct independently
of route against the expected outcome, including appropriate refusals.
"""

import argparse
import csv
import math
import sys
from collections import Counter, defaultdict

FIELDS = ("client", "version", "condition", "trial_id", "route", "correct")
CONDITIONS = ("direct", "branded", "unbranded", "negative")
ROUTES = ("mcp", "web", "other", "unknown")
NOTE = (
    "Rates use all trials. Unknown routes lack evidence, so confirmed MCP rates "
    "are lower bounds on actual usage in this sample. On negative controls, MCP use may be "
    "undesirable. Wilson 95% intervals assume independent trials and do not "
    "account for missing evidence, shared accounts, or repeated prompts."
)


def wilson(k, n):
    """Return a proportion and its two-sided Wilson 95% interval."""
    z = 1.959963984540054
    p = k / n
    center = (k + z * z / 2) / (n + z * z)
    half = z * math.sqrt(k * (1 - p) + z * z / 4) / (n + z * z)
    return p, max(0, center - half), min(1, center + half)


def score(source, output):
    rows = csv.DictReader(source, strict=True)
    if sorted(rows.fieldnames or []) != sorted(FIELDS):
        raise ValueError("Expected exactly these columns: " + ",".join(FIELDS))
    groups = defaultdict(Counter)
    seen = set()
    for row in rows:
        if None in row or any(not (value or "").strip() for value in row.values()):
            raise ValueError(f"Line {rows.line_num}: missing or extra field")
        client, version, condition, trial_id, route, correct = (row[k].strip() for k in FIELDS)
        if condition not in CONDITIONS or route not in ROUTES or correct not in ("0", "1"):
            raise ValueError(f"Line {rows.line_num}: invalid condition, route, or correct")
        if trial_id in seen:
            raise ValueError(f"Line {rows.line_num}: duplicate trial_id")
        seen.add(trial_id)
        counts = groups[client, version, condition]
        counts[route] += 1
        counts["correct"] += int(correct)
        counts["correct_mcp"] += int(route == "mcp" and correct == "1")
    if not groups:
        raise ValueError("No trials to score")

    out = csv.writer(output, lineterminator="\n")
    out.writerow([*FIELDS[:3], "n", *ROUTES, "correct", "correct_mcp",
                  "mcp_rate", "mcp_low95", "mcp_high95",
                  "correct_mcp_rate", "correct_mcp_low95", "correct_mcp_high95"])
    for key, counts in sorted(groups.items()):
        routes = [counts[r] for r in ROUTES]
        n = sum(routes)
        stats = (*wilson(counts["mcp"], n), *wilson(counts["correct_mcp"], n))
        out.writerow([*key, n, *routes, counts["correct"], counts["correct_mcp"],
                      *(f"{x:.4f}" for x in stats)])


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog=f"Columns: {','.join(FIELDS)}. Conditions: {', '.join(CONDITIONS)}. "
               f"Routes: {', '.join(ROUTES)}. Correct: 1 or 0. {NOTE}",
    )
    parser.add_argument("csv_file", help="Input CSV. Summary CSV goes to stdout.")
    args = parser.parse_args()
    try:
        with open(args.csv_file, newline="", encoding="utf-8-sig") as source:
            score(source, sys.stdout)
    except (ValueError, csv.Error, OSError) as exc:
        parser.error(str(exc))
    print(NOTE, file=sys.stderr)


if __name__ == "__main__":
    main()
