#!/usr/bin/env python3
import json
import sys

BASELINE = 231


def main() -> int:
    """Fail unless pyright analyzed files and its error count equals BASELINE."""
    report = json.load(sys.stdin)
    summary = report["summary"]
    errors = summary["errorCount"]
    if summary["filesAnalyzed"] == 0:
        print("pyright analyzed no files. Check the [tool.pyright] include path.")
        return 1
    if errors > BASELINE:
        for diag in report["generalDiagnostics"]:
            if diag["severity"] == "error":
                line = diag["range"]["start"]["line"] + 1
                print(f"{diag['file']}:{line}: {diag['message']}")
        print(f"pyright found {errors} errors, above the baseline of {BASELINE}. Fix the new ones.")
        return 1
    if errors < BASELINE:
        print(f"pyright found {errors} errors, below the baseline of {BASELINE}. Set BASELINE = {errors}.")
        return 1
    print(f"pyright found {errors} errors, matching the baseline of {BASELINE}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
