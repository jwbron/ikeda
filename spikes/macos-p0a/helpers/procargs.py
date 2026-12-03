"""Read another process's arguments and environment with sysctl KERN_PROCARGS2 (G-0.2).

Usage: procargs.py <pid> <marker> [<marker> ...]

Prints the sysctl result (errno on failure), how many bytes came back, and for each marker
whether it appears. It never prints the bytes, because a host process's environment may hold
real credentials. Standard library only (ctypes).
"""

import ctypes
import ctypes.util
import os
import sys

CTL_KERN = 1
KERN_ARGMAX = 8
KERN_PROCARGS2 = 49


def main():
    pid = int(sys.argv[1])
    markers = [m.encode() for m in sys.argv[2:]]
    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    libc.sysctl.argtypes = [
        ctypes.POINTER(ctypes.c_int),
        ctypes.c_uint,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_size_t),
        ctypes.c_void_p,
        ctypes.c_size_t,
    ]
    libc.sysctl.restype = ctypes.c_int

    argmax = ctypes.c_int(0)
    size = ctypes.c_size_t(ctypes.sizeof(argmax))
    mib = (ctypes.c_int * 2)(CTL_KERN, KERN_ARGMAX)
    if libc.sysctl(mib, 2, ctypes.byref(argmax), ctypes.byref(size), None, 0) != 0:
        argmax = ctypes.c_int(256 * 1024)

    buf = ctypes.create_string_buffer(argmax.value)
    size = ctypes.c_size_t(argmax.value)
    mib3 = (ctypes.c_int * 3)(CTL_KERN, KERN_PROCARGS2, pid)
    rc = libc.sysctl(mib3, 3, buf, ctypes.byref(size), None, 0)
    if rc != 0:
        err = ctypes.get_errno()
        print(f"sysctl KERN_PROCARGS2 pid={pid}: failed errno={err} ({os.strerror(err)})")
        for m in markers:
            print(f"marker {m.decode()}: not seen")
        return 1
    data = buf.raw[: size.value]
    print(f"sysctl KERN_PROCARGS2 pid={pid}: ok, {len(data)} bytes")
    seen_any = False
    for m in markers:
        seen = m in data
        seen_any = seen_any or seen
        print(f"marker {m.decode()}: {'SEEN' if seen else 'not seen'}")
    del data
    return 0 if not seen_any else 2


if __name__ == "__main__":
    sys.exit(main())
