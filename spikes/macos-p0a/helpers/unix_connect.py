"""Try to connect to a unix socket or a TCP address, then close at once (G-0.5a).

Usage: unix_connect.py unix <path> | unix_connect.py tcp <host> <port>

Nothing is sent or read: the probe only shows whether connect() is allowed.
Prints CONNECTED or FAILED with the errno. Exit 0 on CONNECTED, 1 otherwise.
"""

import socket
import sys


def main():
    kind = sys.argv[1]
    try:
        if kind == "unix":
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            target = sys.argv[2]
        else:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            target = (sys.argv[2], int(sys.argv[3]))
    except OSError as e:
        print(f"FAILED socket(): errno={e.errno} {e.strerror}")
        return 1
    s.settimeout(3)
    try:
        s.connect(target)
    except OSError as e:
        print(f"FAILED connect(): errno={e.errno} {e.strerror}")
        return 1
    finally:
        s.close()
    print("CONNECTED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
