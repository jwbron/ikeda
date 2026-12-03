# usage: python3 py_req.py <urllib|requests> <method> <url> [bodyBytes]
import sys
lib, method, url = sys.argv[1:4]
body = b"p" * int(sys.argv[4]) if len(sys.argv) > 4 else None
try:
    if lib == "requests":
        import requests
        r = requests.request(method, url, data=body, timeout=20)
        print(f"requests status={r.status_code} len={len(r.content)} head={r.text[:80]!r}")
    else:
        import urllib.request, urllib.error
        req = urllib.request.Request(url, data=body, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                t = r.read()
                print(f"urllib status={r.status} len={len(t)} head={t[:80]!r}")
        except urllib.error.HTTPError as e:
            t = e.read()
            print(f"urllib status={e.code} len={len(t)} head={t[:80]!r}")
except Exception as e:
    print(f"{lib} error={type(e).__name__}: {str(e)[:200]}")
    sys.exit(1)
