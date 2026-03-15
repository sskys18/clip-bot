#!/usr/bin/env python3
"""Standalone article extractor using Trafilatura (+ optional Scrapling for stealth).

Usage: python3 scripts/extract.py <url> [--stealth]
Output: JSON to stdout { "title", "author", "text" }
Error:  JSON to stderr { "error" }, exit code 1
"""

import json
import sys


def main():
    if len(sys.argv) < 2:
        json.dump({"error": "URL argument required"}, sys.stderr)
        sys.exit(1)

    url = sys.argv[1]
    stealth = "--stealth" in sys.argv

    try:
        import trafilatura
    except ImportError as e:
        json.dump({"error": f"Missing dependency: {e}"}, sys.stderr)
        sys.exit(1)

    html = None

    # If stealth mode, try Scrapling first
    if stealth:
        try:
            from scrapling import StealthFetcher
            response = StealthFetcher().get(url)
            html = response.html_content
        except Exception:
            pass  # fall through to trafilatura fetch

    # Default: use trafilatura's built-in fetcher
    if not html:
        html = trafilatura.fetch_url(url)

    if not html:
        json.dump({"error": "Failed to fetch URL"}, sys.stderr)
        sys.exit(1)

    # Extract article
    text = trafilatura.extract(html, output_format="txt", include_comments=False)
    metadata = trafilatura.extract_metadata(html)

    title = metadata.title if metadata and metadata.title else ""
    author = metadata.author if metadata and metadata.author else ""

    if text and len(text.strip()) >= 200:
        json.dump({"title": title, "author": author, "text": text}, sys.stdout, ensure_ascii=False)
        sys.exit(0)

    # Fallback: try with different trafilatura settings
    text = trafilatura.extract(html, output_format="txt", include_comments=False, favor_recall=True)
    if text and len(text.strip()) >= 200:
        json.dump({"title": title, "author": author, "text": text}, sys.stdout, ensure_ascii=False)
        sys.exit(0)

    json.dump({"error": "Extraction produced insufficient content"}, sys.stderr)
    sys.exit(1)


if __name__ == "__main__":
    main()
