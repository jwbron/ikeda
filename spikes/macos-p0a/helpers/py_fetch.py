"""HTTPS GET with python, through the proxy srt advertises in HTTPS_PROXY (G-0.4, G-0.7).

Usage: py_fetch.py <default|certifi|requests> <url> [--post <body>]

default:  urllib with ssl.create_default_context(), which honors SSL_CERT_FILE.
certifi:  urllib with cafile=certifi.where(), which ignores srt's trust variables.
requests: the requests library if installed (honors REQUESTS_CA_BUNDLE).
Prints the HTTP status or the error. Exit 0 on a 2xx or 3xx status.
"""

import ssl
import sys
import urllib.error
import urllib.request


def main():
    mode, url = sys.argv[1], sys.argv[2]
    body = None
    if len(sys.argv) > 4 and sys.argv[3] == "--post":
        body = sys.argv[4].encode()
    headers = {"X-Ikeda-Probe": "py"}
    if mode == "requests":
        try:
            import requests
        except ImportError:
            print("SKIP requests not installed")
            return 3
        try:
            r = requests.request("POST" if body else "GET", url, data=body, headers=headers, timeout=30)
        except Exception as e:  # noqa: BLE001 - the error text is the observation
            print(f"ERROR {type(e).__name__}: {e}")
            return 1
        print(f"status={r.status_code}")
        return 0 if r.status_code < 400 else 1
    if mode == "certifi":
        try:
            import certifi
        except ImportError:
            print("SKIP certifi not installed")
            return 3
        ctx = ssl.create_default_context(cafile=certifi.where())
    else:
        ctx = ssl.create_default_context()
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body else "GET")
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=30) as r:
            print(f"status={r.status}")
            return 0
    except urllib.error.HTTPError as e:
        print(f"status={e.code} {e.reason}")
        return 1
    except Exception as e:  # noqa: BLE001 - the error text is the observation
        print(f"ERROR {type(e).__name__}: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
