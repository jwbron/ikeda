"""Security.framework item query for the kit's throwaway generic password (G-0.1).

Asks SecItemCopyMatching for the one item with service ikeda-spike-test and account
ikeda-spike, with authentication UI disabled so no dialog can appear. Prints the OSStatus,
the number of bytes returned, and their sha256. It never prints the bytes themselves.
The driver compares the hash with the value it created. Standard library only (ctypes).
"""

import ctypes
import hashlib
import sys

SERVICE = b"ikeda-spike-test"
ACCOUNT = b"ikeda-spike"

cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
sec = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")

Ref = ctypes.c_void_p
UTF8 = 0x08000100

cf.CFStringCreateWithCString.restype = Ref
cf.CFStringCreateWithCString.argtypes = [Ref, ctypes.c_char_p, ctypes.c_uint32]
cf.CFDictionaryCreateMutable.restype = Ref
cf.CFDictionaryCreateMutable.argtypes = [Ref, ctypes.c_long, Ref, Ref]
cf.CFDictionarySetValue.restype = None
cf.CFDictionarySetValue.argtypes = [Ref, Ref, Ref]
cf.CFDataGetLength.restype = ctypes.c_long
cf.CFDataGetLength.argtypes = [Ref]
cf.CFDataGetBytePtr.restype = ctypes.POINTER(ctypes.c_ubyte)
cf.CFDataGetBytePtr.argtypes = [Ref]
cf.CFRelease.restype = None
cf.CFRelease.argtypes = [Ref]
sec.SecItemCopyMatching.restype = ctypes.c_int32
sec.SecItemCopyMatching.argtypes = [Ref, ctypes.POINTER(Ref)]


def const(lib, name):
    return Ref.in_dll(lib, name).value


def cfstr(b):
    return cf.CFStringCreateWithCString(None, b, UTF8)


def main():
    key_cb = ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeDictionaryKeyCallBacks"))
    val_cb = ctypes.addressof(ctypes.c_char.in_dll(cf, "kCFTypeDictionaryValueCallBacks"))
    q = cf.CFDictionaryCreateMutable(None, 0, key_cb, val_cb)
    cf.CFDictionarySetValue(q, const(sec, "kSecClass"), const(sec, "kSecClassGenericPassword"))
    cf.CFDictionarySetValue(q, const(sec, "kSecAttrService"), cfstr(SERVICE))
    cf.CFDictionarySetValue(q, const(sec, "kSecAttrAccount"), cfstr(ACCOUNT))
    cf.CFDictionarySetValue(q, const(sec, "kSecReturnData"), const(cf, "kCFBooleanTrue"))
    cf.CFDictionarySetValue(q, const(sec, "kSecMatchLimit"), const(sec, "kSecMatchLimitOne"))
    try:
        # Deprecated but still honored: fail instead of showing an authentication dialog.
        cf.CFDictionarySetValue(q, const(sec, "kSecUseAuthenticationUI"), const(sec, "kSecUseAuthenticationUIFail"))
    except ValueError:
        pass
    result = Ref()
    status = sec.SecItemCopyMatching(q, ctypes.byref(result))
    n = 0
    digest = "none"
    if status == 0 and result.value:
        n = cf.CFDataGetLength(result)
        data = bytes(cf.CFDataGetBytePtr(result)[:n])
        digest = hashlib.sha256(data).hexdigest()
        del data
        cf.CFRelease(result)
    print(f"status={status} bytes={n} sha256={digest}")
    return 0 if status == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
