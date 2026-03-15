#!/usr/bin/env python3
"""Standalone article extractor using Scrapling (primary) + Trafilatura (fallback/extraction).

Usage: python3 scripts/extract.py <url>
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

    try:
        import trafilatura
    except ImportError as e:
        json.dump({"error": f"Missing dependency: {e}"}, sys.stderr)
        sys.exit(1)

    html = None

    # Tier 1: Scrapling StealthyFetcher (handles anti-bot)
    try:
        from scrapling import StealthyFetcher
        response = StealthyFetcher.fetch(url)
        html = response.html_content
    except Exception:
        pass  # fall through to trafilatura fetch

    # Tier 2: trafilatura's built-in fetcher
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
