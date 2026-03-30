#!/usr/bin/env python3
"""Extract text from a PDF URL or local file using PyMuPDF.

Usage: python3 scripts/extract_pdf.py <url-or-path>
Output: JSON to stdout { "title", "text" }
Error:  JSON to stderr { "error" }, exit code 1
"""

import json
import sys
import tempfile
import urllib.request


def main():
    if len(sys.argv) < 2:
        json.dump({"error": "URL or path argument required"}, sys.stderr)
        sys.exit(1)

    try:
        import pymupdf
    except ImportError as e:
        json.dump({"error": f"Missing dependency: {e}"}, sys.stderr)
        sys.exit(1)

    source = sys.argv[1]

    try:
        # Support both URLs and local file paths
        if source.startswith("http://") or source.startswith("https://"):
            req = urllib.request.Request(source, headers={
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                              "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            })
            with tempfile.NamedTemporaryFile(suffix=".pdf", delete=True) as tmp:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    tmp.write(resp.read())
                tmp.flush()
                pdf_path = tmp.name
                doc = pymupdf.open(pdf_path)
        else:
            doc = pymupdf.open(source)

        title = doc.metadata.get("title", "") or ""
        pages = []
        for page in doc:
            text = page.get_text()
            if text.strip():
                pages.append(text)
        doc.close()

    except Exception as e:
        json.dump({"error": f"PDF extraction failed: {e}"}, sys.stderr)
        sys.exit(1)

    if not pages:
        json.dump({"error": "PDF contained no extractable text"}, sys.stderr)
        sys.exit(1)

    full_text = "\n\n---\n\n".join(pages)
    json.dump({"title": title, "text": full_text}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
