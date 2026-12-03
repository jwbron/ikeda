"""Resolve a name with getaddrinfo from python (G-0.5).

Usage: py_dns.py <name>
Prints RESOLVED with the addresses, or FAILED with the error. Exit 0 only on RESOLVED.
"""

import socket
import sys

name = sys.argv[1]
try:
    infos = socket.getaddrinfo(name, 443, proto=socket.IPPROTO_TCP)
except OSError as e:
    print(f"FAILED getaddrinfo({name}): {e}")
    sys.exit(1)
print("RESOLVED " + " ".join(sorted({i[4][0] for i in infos})))
