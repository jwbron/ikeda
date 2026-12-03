# python clients. argv: mode url. modes: urllib (default context), certifi (urllib with
# ssl.create_default_context(cafile=certifi.where())), requests.
import sys

mode, url = sys.argv[1], sys.argv[2]
if mode == "requests":
    import requests

    r = requests.get(url, timeout=30)
    print("status", r.status_code)
    sys.exit(0 if r.ok else 1)
import ssl
import urllib.request

ctx = None
if mode == "certifi":
    import certifi

    print("certifi.where()", certifi.where())
    ctx = ssl.create_default_context(cafile=certifi.where())
r = urllib.request.urlopen(url, timeout=30, context=ctx)
print("status", r.status)
sys.exit(0 if r.status < 300 else 1)
