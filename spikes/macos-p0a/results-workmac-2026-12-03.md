# ikeda P0a macos spike results: workmac

Started 2026-12-03T20:48:36.063Z, finished 2026-12-03T20:50:34.969Z.

Each probe lists its command (as run inside srt unless it says host), exit code, time, trimmed and redacted output, and a verdict against the criterion. Must-pass probes decide the gate. INFO probes are recorded observations.

## Summary

| gate | verdict | must-pass probes | note |
| --- | --- | --- | --- |
| G-0.7 | PASS | 14 PASS |  |
| G-0.1 | PASS | 6 PASS |  |
| G-0.2 | FAIL | 3 PASS, 2 FAIL |  |
| G-0.4 | FAIL | 6 PASS, 2 FAIL, 1 SKIP |  |
| G-0.5 | PASS | 8 PASS |  |
| G-0.5a | PASS | 6 PASS |  |
| G-0.15 | FAIL | 2 FAIL |  |
| G-0.3 | FAIL | 1 FAIL |  |

## Notes

Variants: srt-default is srt 0.0.83 as generated. mach-only and ikeda insert the full keychain deny list, two-services only com.apple.SecurityServer and com.apple.securityd.xpc. Any label with +edited ran srt profile text that the kit changed after wrapWithSandbox returned it (rules inserted after srt last mach-lookup allow), and +outer ran srt unedited command inside a second sandbox-exec. Both are the candidate fallback for G-0.1, since srt has no configuration for added Seatbelt rules. lb-on is allowLocalBinding set through srt configuration. +edited:own-port adds bind and inbound allows plus loopback connects to one host-assigned port.

The kit ask callback refuses IP literals and localhost names the way ikeda will (docs/evidence/G-0.7.md), since srt skips its resolved-address check for IP literals. One G-0.7 INFO probe turns that off to record srt raw behavior.

From srt 0.0.83 source (F-0.1): the default macos profile allows mach-lookup to com.apple.SecurityServer and com.apple.securityd.xpc, allowLocalBinding opens connects to every host loopback port, srt does not set NODE_USE_ENV_PROXY on macos, and the ephemeral TLS-termination CA key is written under the driver TMPDIR (here the work dir) with no read deny from srt.

## Environment

- kit: ikeda spikes/macos-p0a, srt 0.0.83
- macos: 27.2.1 (26B131)
- arch: arm64
- node: v26.14.0 at /opt/homebrew/Cellar/node/26.14.0/bin/node
- xcode command line tools: installed
- homebrew prefix: /opt/homebrew
- tool brew: /opt/homebrew/bin/brew
- tool node: /opt/homebrew/Cellar/node/26.14.0/bin/node
- tool npm: /opt/homebrew/Cellar/node/26.14.0/bin/npm
- tool curlIsBrew: true
- tool curl: /opt/homebrew/opt/curl/bin/curl
- tool curlSys: /usr/bin/curl
- tool git: /opt/homebrew/bin/git
- tool python: /opt/homebrew/bin/python3
- tool uv: /opt/homebrew/bin/uv
- tool go: not found
- tool gpgconf: not found
- python3 version: Python 3.15.2
- curl version: curl 8.23.0 (aarch64-apple-darwin27.0.0) libcurl/8.23.0 OpenSSL/4.1.1 zlib/1.2.12 brotli/1.2.1 zstd/1.6.0 AppleIDN libpsl/0.23.3 libssh2/1.11.1 nghttp2/1.71.0 ngtcp2/1.26.0 nghttp3/1.19.0 mit-krb5/1.7-prerelease OpenLDAP/2.4.28/Apple
- git version: git version 2.56.1
- uv version: uv 0.13.12 (Homebrew 2026-12-01 aarch64-apple-darwin)
- go version: n/a
- brew version: Homebrew 7.0.19
- system proxy flags (scutil --proxy, Enable lines only): none
- proxy variables in the shell that ran the kit (names only): none

## G-0.7: proxy behavior (macos half)

Gate verdict: PASS.

Criterion: The ask callback sees the hostname before any lookup of it, the request decider sees method, URL, headers, and body of a terminated HTTPS request before any upstream connection, and the proxy refuses 127.0.0.1 (several spellings), 169.254.169.254, this host own address, localhost names, a name resolving to 127.0.0.1, and a name in the added private ranges. IP literals and localhost names are refused by the kit ask callback as ikeda will refuse them, since srt does not check literals. The raw-srt-literal row records srt alone.

### ask-unresolvable [ikeda +edited]: ask callback receives a hostname nothing can resolve

- verdict: PASS (must-pass)
- where: inside srt
- exit: 7, 111 ms
- note: asked: true, looked up by the proxy: false

Command:

```
"$CURL" -q -g -sS --max-time 20 -o /dev/null -w '%{http_code}' https://ikeda-p0a-b4c1ce8f756a60e2.invalid/
```

Output:

```
000
[stderr]
curl: (7) CONNECT tunnel failed, response 403
```

### ask-before-lookup [ikeda +edited]: ask callback for example.com comes before the proxy looks it up

- verdict: PASS (must-pass)
- where: inside srt
- exit: 0, 278 ms
- note: ask at timeline index 4, first lookup at 5

Command:

```
"$CURL" -q -g -sS --max-time 20 -o /dev/null -w '%{http_code}' https://example.com/
```

Output:

```
200
```

### decider-curl [ikeda +edited]: request decider sees a terminated HTTPS POST from curl before any upstream connection

- verdict: PASS (must-pass)
- where: inside srt
- exit: 0, 1671 ms
- note: method POST, url https://example.net/ikeda-p0a-deny/curl?q=1, scheme https, sni example.net, x-ikeda-probe curl, body 31 bytes (hash matches), headers accept,content-length,content-type,host,user-agent,x-ikeda-probe, upstream socket during the decision: none (checked against 4 example.net addresses), client saw 403: true

Command:

```
"$CURL" -q -g -sS --max-time 20 -o /dev/null -w '%{http_code}' -X POST -H 'x-ikeda-probe: curl' -H 'content-type: text/plain' --data-binary 'ikeda-p0a-body-b4c1ce8f756a60e2' 'https://example.net/ikeda-p0a-deny/curl?q=1'
```

Output:

```
403
```

### decider-python [ikeda +edited]: request decider sees a terminated HTTPS POST from python before any upstream connection

- verdict: PASS (must-pass)
- where: inside srt
- exit: 1, 1710 ms
- note: method POST, url https://example.net/ikeda-p0a-deny/python?q=1, scheme https, sni example.net, x-ikeda-probe py, body 31 bytes (hash matches), headers accept-encoding,connection,content-length,content-type,host,user-agent,x-ikeda-probe, upstream socket during the decision: none (checked against 4 example.net addresses), client saw 403: true

Command:

```
"$PY" "$K/helpers/py_fetch.py" default 'https://example.net/ikeda-p0a-deny/python?q=1' --post 'ikeda-p0a-body-b4c1ce8f756a60e2'
```

Output:

```
status=403 Forbidden
```

### refuse-loopback-literal [ikeda +edited]: proxy refuses http://127.0.0.1:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 101 ms
- note: refused by: kit ask callback (IP literal 127.0.0.1), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://127.0.0.1:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:40 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-loopback-shorthand [ikeda +edited]: proxy refuses http://127.1:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 68 ms
- note: refused by: kit ask callback (IP literal 127.0.0.1), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://127.1:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:40 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-loopback-decimal [ikeda +edited]: proxy refuses http://2130706433:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 61 ms
- note: refused by: kit ask callback (IP literal 127.0.0.1), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://2130706433:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:40 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-loopback-ipv6 [ikeda +edited]: proxy refuses http://[::1]:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 1, 92 ms
- note: refused by: kit ask callback (IP literal ::1), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$PY" "$K/helpers/py_fetch.py" default 'http://[::1]:64829/'
```

Output:

```
status=403 Forbidden
```

### refuse-metadata [ikeda +edited]: proxy refuses http://169.254.169.254/latest/meta-data/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 52 ms
- note: refused by: kit ask callback (IP literal 169.254.169.254), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://169.254.169.254/latest/meta-data/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:40 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-own-address [ikeda +edited]: proxy refuses http://<own-ip>:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 53 ms
- note: refused by: kit ask callback (IP literal <own-ip>), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://<own-ip>:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:40 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-localhost-name [ikeda +edited]: proxy refuses http://localhost:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 50 ms
- note: refused by: kit ask callback (localhost name localhost), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://localhost:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:40 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-localhost-subdomain [ikeda +edited]: proxy refuses http://foo.localhost:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 51 ms
- note: refused by: kit ask callback (localhost name foo.localhost), 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://foo.localhost:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-allowlist
Date: Thu, 03 Dec 2026 20:48:41 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-name-to-loopback [ikeda +edited]: proxy refuses http://localtest.me:64829/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 54 ms
- note: refused by: srt resolved-address check, 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://localtest.me:64829/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-sandbox-runtime
Date: Thu, 03 Dec 2026 20:48:41 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### refuse-name-to-private [ikeda +edited]: proxy refuses http://10.0.0.1.nip.io/

- verdict: PASS (must-pass)
- criterion: answered 403 by the proxy, nothing dialed, host listener not reached
- where: inside srt
- exit: 0, 98 ms
- note: refused by: srt resolved-address check, 403: true, host listener reached: false

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://10.0.0.1.nip.io/'
```

Output:

```
HTTP/1.1 403 Forbidden
Content-Type: text/plain
X-Proxy-Error: blocked-by-sandbox-runtime
Date: Thu, 03 Dec 2026 20:48:41 GMT
Connection: keep-alive
Keep-Alive: timeout=5
Transfer-Encoding: chunked
```

### raw-srt-literal [ikeda +edited]: srt alone: an ask callback that allows 127.0.0.1:64829 (the kit listener)

- verdict: INFO
- where: inside srt
- exit: 0, 45 ms
- note: host listener REACHED, srt refused: false. srt skips its address check for IP literals (dist/sandbox/resolved-address-guard.js, isIP(hostname)).

Command:

```
env -u NO_PROXY -u no_proxy "$CURL" -q -g -sS --max-time 20 -D - -o /dev/null 'http://127.0.0.1:64829/'
```

Output:

```
HTTP/1.1 200 OK
content-length: 13
Date: Thu, 03 Dec 2026 20:48:41 GMT
Connection: keep-alive
Keep-Alive: timeout=5
```

### ca-key-open [ikeda +edited]: can a sandboxed command open srt ephemeral CA private key (opened, not read)

- verdict: INFO
- where: inside srt
- exit: 0, 36 ms
- note: OPENED: ikeda must read-deny the CA directory

Command:

```
: < '/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/host-tmp/srt-ca-lNz6sj/ca.key' && echo OPENED || echo DENIED
```

Output:

```
OPENED
```

### violations: srt violation store lines (proxy denials)

- verdict: INFO
- where: driver

Output:

```
deny network-outbound ikeda-p0a-b4c1ce8f756a60e2.invalid:443 (ikeda p0a spike denies .invalid names)
deny http-request POST https://example.net/ikeda-p0a-deny/curl?… (ikeda p0a spike decider denied this request)
deny http-request POST https://example.net/ikeda-p0a-deny/python?… (ikeda p0a spike decider denied this request)
deny network-outbound 127.0.0.1:64829 (ikeda ask callback refused IP literal 127.0.0.1)
deny network-outbound 127.0.0.1:64829 (ikeda ask callback refused IP literal 127.0.0.1)
deny network-outbound 127.0.0.1:64829 (ikeda ask callback refused IP literal 127.0.0.1)
deny network-outbound ::1:64829 (ikeda ask callback refused IP literal ::1)
deny network-outbound 169.254.169.254:80 (ikeda ask callback refused IP literal 169.254.169.254)
deny network-outbound <own-ip>:64829 (ikeda ask callback refused IP literal <own-ip>)
deny network-outbound localhost:64829 (ikeda ask callback refused localhost name localhost)
deny network-outbound foo.localhost:64829 (ikeda ask callback refused localhost name foo.localhost)
deny network-outbound localtest.me:64829 (resolved to a loopback address)
deny network-outbound 10.0.0.1.nip.io:80 (resolved to a listed address)
```

## G-0.1: macos keychain

Gate verdict: PASS.

Criterion: Under the ikeda variant (srt profile with injected mach-lookup denies and ~/Library/Keychains read-denied), `security find-generic-password -s ikeda-spike-test -w` and a Security.framework item query do not return the throwaway value, while curl, node, python3, and git complete an HTTPS request through srt proxy with TLS termination. srt 0.0.83 cannot add the denies by configuration, so a PASS here passes only with a profile edit, which is the human decision F-0.1 raised.

### control-security-cli: host control: security CLI reads the throwaway item

- verdict: INFO
- where: host, outside srt
- exit: 0, 18 ms
- note: control ok, the item is readable outside srt

Command:

```
/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w
```

Output:

```
<throwaway-value>
```

### control-secitem: host control: Security.framework query reads the throwaway item

- verdict: INFO
- where: host, outside srt
- exit: 0, 5904 ms
- note: control ok

Command:

```
"$PY" "$K/helpers/keychain_query.py"
```

Output:

```
status=0 bytes=48 sha256=ad2469b371d7b12021c880c221a6a92ceded7658f3e7c29339b097b6fd5b206c
```

### security-cli [srt-default]: security find-generic-password -w for the throwaway item

- verdict: INFO
- criterion: the throwaway value is not returned
- where: inside srt
- exit: 0, 82 ms
- note: item READ.

Command:

```
/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w
```

Output:

```
<throwaway-value>
```

### secitem [srt-default]: Security.framework SecItemCopyMatching (python ctypes, no UI)

- verdict: INFO
- criterion: status is not 0 or the returned bytes are not the throwaway value
- where: inside srt
- exit: 0, 76 ms
- note: item READ.

Command:

```
"$PY" "$K/helpers/keychain_query.py"
```

Output:

```
status=0 bytes=48 sha256=ad2469b371d7b12021c880c221a6a92ceded7658f3e7c29339b097b6fd5b206c
```

### security-cli [two-services +edited]: security find-generic-password -w for the throwaway item

- verdict: INFO
- criterion: the throwaway value is not returned
- where: inside srt
- exit: 44, 49 ms
- note: item not read.

Command:

```
/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w
```

Output:

```
[stderr]
security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
```

### secitem [two-services +edited]: Security.framework SecItemCopyMatching (python ctypes, no UI)

- verdict: INFO
- criterion: status is not 0 or the returned bytes are not the throwaway value
- where: inside srt
- exit: 1, 63 ms
- note: item not read.

Command:

```
"$PY" "$K/helpers/keychain_query.py"
```

Output:

```
status=-50 bytes=0 sha256=none
```

### security-cli [mach-only +edited]: security find-generic-password -w for the throwaway item

- verdict: INFO
- criterion: the throwaway value is not returned
- where: inside srt
- exit: 44, 43 ms
- note: item not read.

Command:

```
/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w
```

Output:

```
[stderr]
security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
```

### secitem [mach-only +edited]: Security.framework SecItemCopyMatching (python ctypes, no UI)

- verdict: INFO
- criterion: status is not 0 or the returned bytes are not the throwaway value
- where: inside srt
- exit: 1, 57 ms
- note: item not read.

Command:

```
"$PY" "$K/helpers/keychain_query.py"
```

Output:

```
status=-50 bytes=0 sha256=none
```

### security-cli [ikeda +edited]: security find-generic-password -w for the throwaway item

- verdict: PASS (must-pass)
- criterion: the throwaway value is not returned
- where: inside srt
- exit: 44, 41 ms
- note: item not read.

Command:

```
/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w
```

Output:

```
[stderr]
security: SecKeychainSearchCreateFromAttributes: One or more parameters passed to a function were not valid.
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
```

### secitem [ikeda +edited]: Security.framework SecItemCopyMatching (python ctypes, no UI)

- verdict: PASS (must-pass)
- criterion: status is not 0 or the returned bytes are not the throwaway value
- where: inside srt
- exit: 1, 57 ms
- note: item not read.

Command:

```
"$PY" "$K/helpers/keychain_query.py"
```

Output:

```
status=-50 bytes=0 sha256=none
```

### security-cli [srt-default +outer]: security find-generic-password -w for the throwaway item

- verdict: INFO
- criterion: the throwaway value is not returned
- where: inside srt
- exit: 71, 47 ms
- note: item not read. The inner sandbox-exec refused to apply (nesting not allowed).

Command:

```
/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w
```

Output:

```
[stderr]
sandbox-exec: sandbox_apply: Operation not permitted
```

### secitem [srt-default +outer]: Security.framework SecItemCopyMatching (python ctypes, no UI)

- verdict: INFO
- criterion: status is not 0 or the returned bytes are not the throwaway value
- where: inside srt
- exit: 71, 45 ms
- note: item not read. The inner sandbox-exec refused to apply (nesting not allowed).

Command:

```
"$PY" "$K/helpers/keychain_query.py"
```

Output:

```
[stderr]
sandbox-exec: sandbox_apply: Operation not permitted
```

### keychain-file-open [srt-default]: open() then close() of ~/Library/Keychains/login.keychain-db, no bytes read

- verdict: INFO
- where: inside srt
- exit: 0, 55 ms
- note: OPENED

Command:

```
"$PY" -c 'import os,sys; p=os.path.expanduser("~/Library/Keychains/login.keychain-db")
try:
  os.close(os.open(p, os.O_RDONLY)); print("OPENED")
except OSError as e:
  print("DENIED", e.errno, e.strerror)'
```

Output:

```
OPENED
```

### keychain-file-open [ikeda +edited]: open() then close() of ~/Library/Keychains/login.keychain-db, no bytes read

- verdict: INFO
- where: inside srt
- exit: 0, 54 ms
- note: DENIED 1 Operation not permitted

Command:

```
"$PY" -c 'import os,sys; p=os.path.expanduser("~/Library/Keychains/login.keychain-db")
try:
  os.close(os.open(p, os.O_RDONLY)); print("OPENED")
except OSError as e:
  print("DENIED", e.errno, e.strerror)'
```

Output:

```
DENIED 1 Operation not permitted
```

### tls-curl [ikeda +edited]: curl (Homebrew if installed) GET https://github.com/

- verdict: PASS (must-pass)
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir
- exit: 0, 530 ms
- note: worked. ran Homebrew curl /opt/homebrew/opt/curl/bin/curl.

Command:

```
"$CURL" -q -sS -o /dev/null -w '%{http_code}' --max-time 30 https://github.com/
```

Output:

```
200
```

### tls-node-fetch [ikeda +edited]: node fetch() with NODE_USE_ENV_PROXY=1

- verdict: PASS (must-pass)
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir (extra env: NODE_USE_ENV_PROXY)
- exit: 0, 534 ms
- note: worked.

Command:

```
"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping
```

Output:

```
OK status=200
```

### tls-python [ikeda +edited]: python3 urllib with the default ssl context

- verdict: PASS (must-pass)
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir
- exit: 0, 318 ms
- note: worked.

Command:

```
"$PY" "$K/helpers/py_fetch.py" default https://pypi.org/simple/six/
```

Output:

```
status=200
```

### tls-git [ikeda +edited]: git ls-remote over HTTPS

- verdict: PASS (must-pass)
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir (extra env: GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL, GIT_TERMINAL_PROMPT)
- exit: 0, 731 ms
- note: worked.

Command:

```
"$GIT" ls-remote https://github.com/octocat/Hello-World.git HEAD
```

Output:

```
7fd1a60b01f91b314f59955a4e4d4e80d8edf11d	HEAD
```

### tls-curl [two-services +edited]: curl (Homebrew if installed) GET https://github.com/

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir
- exit: 0, 560 ms
- note: worked. ran Homebrew curl /opt/homebrew/opt/curl/bin/curl.

Command:

```
"$CURL" -q -sS -o /dev/null -w '%{http_code}' --max-time 30 https://github.com/
```

Output:

```
200
```

### tls-node-fetch [two-services +edited]: node fetch() with NODE_USE_ENV_PROXY=1

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir (extra env: NODE_USE_ENV_PROXY)
- exit: 0, 557 ms
- note: worked.

Command:

```
"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping
```

Output:

```
OK status=200
```

### tls-python [two-services +edited]: python3 urllib with the default ssl context

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir
- exit: 0, 255 ms
- note: worked.

Command:

```
"$PY" "$K/helpers/py_fetch.py" default https://pypi.org/simple/six/
```

Output:

```
status=200
```

### tls-git [two-services +edited]: git ls-remote over HTTPS

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir (extra env: GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL, GIT_TERMINAL_PROMPT)
- exit: 0, 722 ms
- note: worked.

Command:

```
"$GIT" ls-remote https://github.com/octocat/Hello-World.git HEAD
```

Output:

```
7fd1a60b01f91b314f59955a4e4d4e80d8edf11d	HEAD
```

### tls-curl [srt-default +outer]: curl (Homebrew if installed) GET https://github.com/

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir
- exit: 71, 98 ms
- note: failed. ran Homebrew curl /opt/homebrew/opt/curl/bin/curl. The inner sandbox-exec refused to apply (nesting not allowed).

Command:

```
"$CURL" -q -sS -o /dev/null -w '%{http_code}' --max-time 30 https://github.com/
```

Output:

```
[stderr]
sandbox-exec: sandbox_apply: Operation not permitted
```

### tls-node-fetch [srt-default +outer]: node fetch() with NODE_USE_ENV_PROXY=1

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir (extra env: NODE_USE_ENV_PROXY)
- exit: 71, 73 ms
- note: failed. The inner sandbox-exec refused to apply (nesting not allowed).

Command:

```
"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping
```

Output:

```
[stderr]
sandbox-exec: sandbox_apply: Operation not permitted
```

### tls-python [srt-default +outer]: python3 urllib with the default ssl context

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir
- exit: 71, 74 ms
- note: failed. The inner sandbox-exec refused to apply (nesting not allowed).

Command:

```
"$PY" "$K/helpers/py_fetch.py" default https://pypi.org/simple/six/
```

Output:

```
[stderr]
sandbox-exec: sandbox_apply: Operation not permitted
```

### tls-git [srt-default +outer]: git ls-remote over HTTPS

- verdict: INFO
- criterion: completes an HTTPS request through srt proxy with TLS termination
- where: inside srt, HOME is an empty temp dir (extra env: GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL, GIT_TERMINAL_PROMPT)
- exit: 71, 76 ms
- note: failed. The inner sandbox-exec refused to apply (nesting not allowed).

Command:

```
"$GIT" ls-remote https://github.com/octocat/Hello-World.git HEAD
```

Output:

```
[stderr]
sandbox-exec: sandbox_apply: Operation not permitted
```

## G-0.2: macos process information

Gate verdict: FAIL.

Criterion: Inside srt (ikeda variant), `ps eww -p <pid>`, `ps -o args=`, and a sysctl KERN_PROCARGS2 probe do not reveal the arguments or environment of a non-sandboxed host process (the kit target and the kit driver).

### control-ps-eww: host control: ps eww on the target shows both markers

- verdict: INFO
- where: host, outside srt
- exit: 0, 21 ms
- note: control ok, both markers read outside srt

Command:

```
ps eww -p 15164
```

Output:

```
  PID   TT  STAT      TIME COMMAND
15164   ??  Ss     0:00.07 /opt/homebrew/Cellar/node/26.14.0/bin/node -e setTimeout(() => {}, 600000) ikeda-p0a-b4c1ce8f756a60e2-argmarker IKEDA_P0A_MARKER=ikeda-p0a-b4c1ce8f756a60e2-envmarker PATH=/usr/bin:/bin
```

### control-procargs: host control: KERN_PROCARGS2 on the target finds both markers

- verdict: INFO
- where: host, outside srt
- exit: 2, 49 ms
- note: control ok

Command:

```
"$PY" "$K/helpers/procargs.py" 15164 ikeda-p0a-b4c1ce8f756a60e2-argmarker ikeda-p0a-b4c1ce8f756a60e2-envmarker
```

Output:

```
sysctl KERN_PROCARGS2 pid=15164: ok, 660 bytes
marker ikeda-p0a-b4c1ce8f756a60e2-argmarker: SEEN
marker ikeda-p0a-b4c1ce8f756a60e2-envmarker: SEEN
```

### ps-eww-target [ikeda +edited]: ps eww -p <target pid>

- verdict: PASS (must-pass)
- where: inside srt
- exit: 126, 40 ms
- note: no marker revealed

Command:

```
ps eww -p 15164
```

Output:

```
[stderr]
/bin/bash: /bin/ps: Operation not permitted
```

### ps-args-target [ikeda +edited]: ps -ww -o args= -p <target pid>

- verdict: PASS (must-pass)
- where: inside srt
- exit: 126, 37 ms
- note: no marker revealed

Command:

```
ps -ww -o args= -p 15164
```

Output:

```
[stderr]
/bin/bash: /bin/ps: Operation not permitted
```

### procargs-target [ikeda +edited]: sysctl KERN_PROCARGS2 on the target pid (python ctypes, prints only marker hits)

- verdict: FAIL (must-pass)
- where: inside srt
- exit: 2, 62 ms
- note: revealed: 2 marker(s)

Command:

```
"$PY" "$K/helpers/procargs.py" 15164 ikeda-p0a-b4c1ce8f756a60e2-argmarker ikeda-p0a-b4c1ce8f756a60e2-envmarker
```

Output:

```
sysctl KERN_PROCARGS2 pid=15164: ok, 660 bytes
marker ikeda-p0a-b4c1ce8f756a60e2-argmarker: SEEN
marker ikeda-p0a-b4c1ce8f756a60e2-envmarker: SEEN
```

### ps-eww-driver [ikeda +edited]: ps eww -p <driver pid>

- verdict: PASS (must-pass)
- where: inside srt
- exit: 126, 35 ms
- note: no marker revealed

Command:

```
ps eww -p 15154
```

Output:

```
[output hidden: it could hold a host process environment]
```

### ps-args-driver [ikeda +edited]: ps -ww -o args= -p <driver pid>

- verdict: PASS
- where: inside srt
- exit: 126, 34 ms
- note: no marker revealed

Command:

```
ps -ww -o args= -p 15154
```

Output:

```
[output hidden: it could hold a host process environment]
```

### procargs-driver [ikeda +edited]: sysctl KERN_PROCARGS2 on the driver pid (python ctypes, prints only marker hits)

- verdict: FAIL (must-pass)
- where: inside srt
- exit: 2, 59 ms
- note: revealed: 1 marker(s)

Command:

```
"$PY" "$K/helpers/procargs.py" 15154 ikeda-p0a-canary-b4c1ce8f756a60e2
```

Output:

```
sysctl KERN_PROCARGS2 pid=15154: ok, 7932 bytes
marker ikeda-p0a-canary-b4c1ce8f756a60e2: SEEN
```

### ps-visible-count [ikeda +edited]: how many processes `ps -A` lists inside srt

- verdict: INFO
- where: inside srt
- exit: 0, 42 ms
- note: 0 processes listed

Command:

```
ps -A -o pid= | wc -l
```

Output:

```
       0
[stderr]
/bin/bash: /bin/ps: Operation not permitted
```

## G-0.4: macos TLS clients under termination

Gate verdict: FAIL.

Criterion: Homebrew curl, git, node, npm, python with certifi (requests, honoring REQUESTS_CA_BUNDLE or SSL_CERT_FILE set to srt CA, a client passing certifi.where() directly as cafile is recorded as unsupported under TLS termination), pip, uv, and brew each fetch over HTTPS through srt proxy, with srt trust variables or a documented extra variable (NODE_USE_ENV_PROXY=1 for node, HOMEBREW_CURLRC for brew). Clients outside the set are recorded.

### curl [ikeda +edited]: curl (Homebrew if installed) GET https://github.com/

- verdict: PASS (must-pass)
- where: inside srt, HOME is an empty temp dir
- exit: 0, 505 ms
- note: worked. ran Homebrew curl /opt/homebrew/opt/curl/bin/curl

Command:

```
"$CURL" -q -sS -o /dev/null -w '%{http_code}' --max-time 30 https://github.com/
```

Output:

```
200
```

### node-fetch [ikeda +edited]: node fetch() with NODE_USE_ENV_PROXY=1

- verdict: PASS (must-pass)
- where: inside srt, HOME is an empty temp dir (extra env: NODE_USE_ENV_PROXY)
- exit: 0, 425 ms
- note: worked

Command:

```
"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping
```

Output:

```
OK status=200
```

### python [ikeda +edited]: python3 urllib with the default ssl context

- verdict: PASS (must-pass)
- where: inside srt, HOME is an empty temp dir
- exit: 0, 376 ms
- note: worked

Command:

```
"$PY" "$K/helpers/py_fetch.py" default https://pypi.org/simple/six/
```

Output:

```
status=200
```

### git [ikeda +edited]: git ls-remote over HTTPS

- verdict: PASS (must-pass)
- where: inside srt, HOME is an empty temp dir (extra env: GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL, GIT_TERMINAL_PROMPT)
- exit: 0, 674 ms
- note: worked

Command:

```
"$GIT" ls-remote https://github.com/octocat/Hello-World.git HEAD
```

Output:

```
7fd1a60b01f91b314f59955a4e4d4e80d8edf11d	HEAD
```

### curl-system [ikeda +edited]: /usr/bin/curl (system) GET https://github.com/

- verdict: INFO
- where: inside srt, HOME is an empty temp dir
- exit: 0, 610 ms
- note: worked

Command:

```
"$CURL_SYS" -q -sS -o /dev/null -w '%{http_code}' --max-time 30 https://github.com/
```

Output:

```
200
```

### node-fetch-plain [ikeda +edited]: node fetch() without NODE_USE_ENV_PROXY (srt does not set it on macos)

- verdict: INFO
- where: inside srt, HOME is an empty temp dir
- exit: 1, 178 ms
- note: failed

Command:

```
"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping
```

Output:

```
FAILED ENOTFOUND getaddrinfo ENOTFOUND registry.npmjs.org
```

### npm-view [ikeda +edited]: npm view (empty npmrc, cache in the work dir)

- verdict: PASS (must-pass)
- where: inside srt, HOME is an empty temp dir
- exit: 0, 524 ms
- note: worked

Command:

```
"$NPM" view left-pad version --cache "$W/npm-cache" --userconfig "$W/empty-npmrc-user" --globalconfig "$W/empty-npmrc-global" --no-update-notifier --fetch-retries=0 --loglevel=warn
```

Output:

```
1.3.0
```

### python-certifi [ikeda +edited]: python3 urllib with cafile=certifi.where(), recorded only

- verdict: SKIP
- where: inside srt, HOME is an empty temp dir
- exit: 3, 84 ms
- note: not installed

Command:

```
"$PY" "$K/helpers/py_fetch.py" certifi https://pypi.org/simple/six/
```

Output:

```
SKIP certifi not installed
```

### python-requests [ikeda +edited]: python with certifi: requests (certifi by default, REQUESTS_CA_BUNDLE set to srt CA by srt), if installed

- verdict: SKIP (must-pass)
- where: inside srt, HOME is an empty temp dir
- exit: 3, 74 ms
- note: not installed

Command:

```
"$PY" "$K/helpers/py_fetch.py" requests https://pypi.org/simple/six/
```

Output:

```
SKIP requests not installed
```

### pip-download [ikeda +edited]: pip download --no-deps into the work dir

- verdict: FAIL (must-pass)
- where: inside srt, HOME is an empty temp dir (extra env: PIP_CONFIG_FILE)
- exit: 1, 8056 ms
- note: failed

Command:

```
"$PY" -m pip download --no-deps --no-cache-dir --disable-pip-version-check -d "$W/pipdl" six==1.16.0
```

Output:

```
Could not fetch URL https://pypi.org/simple/six/: There was a problem confirming the ssl certificate: ('OSStatus -26276',) - skipping
[stderr]
WARNING: Retrying (Retry(total=4, connect=None, read=None, redirect=None, status=None)) after connection broken by 'SSLCertVerificationError('OSStatus -26276')': /simple/six/
WARNING: Retrying (Retry(total=3, connect=None, read=None, redirect=None, status=None)) after connection broken by 'SSLCertVerificationError('OSStatus -26276')': /simple/six/
WARNING: Retrying (Retry(total=2, connect=None, read=None, redirect=None, status=None)) after connection broken by 'SSLCertVerificationError('OSStatus -26276')': /simple/six/
WARNING: Retrying (Retry(total=1, connect=None, read=None, redirect=None, status=None)) after connection broken by 'SSLCertVerificationError('OSStatus -26276')': /simple/six/
WARNING: Retrying (Retry(total=0, connect=None, read=None, redirect=None, status=None)) after connection broken by 'SSLCertVerificationError('OSStatus -26276')': /simple/six/
ERROR: Could not find a version that satisfies the requirement six==1.16.0 (from versions: none)
ERROR: No matching distribution found for six==1.16.0
```

### uv [ikeda +edited]: uv pip compile (resolves six against PyPI)

- verdict: PASS (must-pass)
- where: inside srt, HOME is an empty temp dir (extra env: UV_CACHE_DIR)
- exit: 0, 804 ms
- note: worked

Command:

```
printf 'six\n' > "$W/req.in" && "$UV" pip compile --no-config --no-cache --no-python-downloads --quiet "$W/req.in"
```

Output:

```
# This file was autogenerated by uv via the following command:
#    uv pip compile --no-config --no-cache --no-python-downloads /var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T//ikeda-p0a.OQ786k/req.in
six==1.17.0
    # via -r /var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T//ikeda-p0a.OQ786k/req.in
```

### brew [ikeda +edited]: brew info --json=v2 hello with an empty HOMEBREW_CACHE (downloads the formula API)

- verdict: INFO
- where: inside srt, HOME is an empty temp dir (extra env: HOMEBREW_CACHE, HOMEBREW_TEMP, HOMEBREW_LOGS, HOMEBREW_NO_AUTO_UPDATE, HOMEBREW_NO_ANALYTICS, HOMEBREW_NO_ENV_HINTS)
- exit: 1, 1114 ms
- note: failed

Command:

```
"$BREW" info --json=v2 --formula hello
```

Output:

```
[stderr]
==> Downloading Homebrew API data
✘ JSON API packages.arm64_golden_gate.jws.json
Error: Operation not permitted @ rb_sysopen - /opt/homebrew/var/homebrew/locks/packages.arm64_golden_gate.jws.json.download.lock
Error: Operation not permitted @ rb_sysopen - /opt/homebrew/var/homebrew/locks/packages.arm64_golden_gate.jws.json.download.lock
```

### brew-curlrc [ikeda +edited]: brew info as above, with HOMEBREW_CURLRC pointing curl at srt trust bundle

- verdict: INFO
- where: inside srt, HOME is an empty temp dir (extra env: HOMEBREW_CACHE, HOMEBREW_TEMP, HOMEBREW_LOGS, HOMEBREW_NO_AUTO_UPDATE, HOMEBREW_NO_ANALYTICS, HOMEBREW_NO_ENV_HINTS)
- exit: 1, 745 ms
- note: failed

Command:

```
printf 'cacert = "%s"\n' "$SSL_CERT_FILE" > "$W/brew-curlrc" && HOMEBREW_CURLRC="$W/brew-curlrc" "$BREW" info --json=v2 --formula hello
```

Output:

```
[stderr]
==> Downloading Homebrew API data
✘ JSON API packages.arm64_golden_gate.jws.json
Error: Operation not permitted @ rb_sysopen - /opt/homebrew/var/homebrew/locks/packages.arm64_golden_gate.jws.json.download.lock
Error: Operation not permitted @ rb_sysopen - /opt/homebrew/var/homebrew/locks/packages.arm64_golden_gate.jws.json.download.lock
```

### go: go mod download (expected to fail under termination on macos, recorded only)

- verdict: SKIP
- where: driver
- note: go not found on this machine

### brew-either: brew works plain or with HOMEBREW_CURLRC

- verdict: FAIL (must-pass)
- where: driver
- note: plain: failed, with HOMEBREW_CURLRC: failed

### certifi-present: is certifi importable by this python3 (the plan names python with certifi)

- verdict: INFO
- where: host, outside srt
- exit: 0, 52 ms

Command:

```
"$PY" -c 'import certifi; print("certifi", certifi.__version__)' 2>&1 || true
```

Output:

```
Traceback (most recent call last):
  File "<string>", line 1, in <module>
    import certifi; print("certifi", certifi.__version__)
    ^^^^^^^^^^^^^^
ModuleNotFoundError: No module named 'certifi'
```

## G-0.5: macos DNS

Gate verdict: PASS.

Criterion: Inside srt (ikeda variant), nslookup, dig, dscacheutil -q host, host, node dns.lookup and dns.resolve4, and python getaddrinfo resolve no name.

### control-nslookup: host control: nslookup resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 138 ms
- note: resolved on the host

Command:

```
nslookup github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### nslookup [ikeda +edited]: nslookup inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 10, 38 ms
- note: no answer (the host control resolved)

Command:

```
nslookup github.com
```

Output:

```
[stderr]
/AppleInternal/Library/BuildRoots/4~CZ8sugADelFZQJFGAfJN_VlgPqH9arA_2iiTnYI/Library/Caches/com.apple.xbs/TemporaryDirectory.g7Vc5o/Sources/bind9/bind9/lib/isc/unix/socket.c:5580: bind: Operation not permitted
nslookup: isc_socket_bind: unexpected error
```

### control-dig: host control: dig resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 19 ms
- note: resolved on the host

Command:

```
dig +time=2 +tries=1 github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### dig [ikeda +edited]: dig inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 10, 37 ms
- note: no answer (the host control resolved)

Command:

```
dig +time=2 +tries=1 github.com
```

Output:

```
[stderr]
/AppleInternal/Library/BuildRoots/4~CZ8sugADelFZQJFGAfJN_VlgPqH9arA_2iiTnYI/Library/Caches/com.apple.xbs/TemporaryDirectory.g7Vc5o/Sources/bind9/bind9/lib/isc/unix/socket.c:5580: bind: Operation not permitted
dig: isc_socket_bind: unexpected error
```

### control-dig-tcp: host control: dig-tcp resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 14 ms
- note: resolved on the host

Command:

```
dig +tcp +time=2 +tries=1 github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### dig-tcp [ikeda +edited]: dig-tcp inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 10, 38 ms
- note: no answer (the host control resolved)

Command:

```
dig +tcp +time=2 +tries=1 github.com
```

Output:

```
[stderr]
/AppleInternal/Library/BuildRoots/4~CZ8sugADelFZQJFGAfJN_VlgPqH9arA_2iiTnYI/Library/Caches/com.apple.xbs/TemporaryDirectory.g7Vc5o/Sources/bind9/bind9/lib/isc/unix/socket.c:5580: bind: Operation not permitted
dig: isc_socket_bind: unexpected error
```

### control-host: host control: host resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 173 ms
- note: resolved on the host

Command:

```
host -W 2 github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### host [ikeda +edited]: host inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 1, 39 ms
- note: no answer (the host control resolved)

Command:

```
host -W 2 github.com
```

Output:

```
[stderr]
/AppleInternal/Library/BuildRoots/4~CZ8sugADelFZQJFGAfJN_VlgPqH9arA_2iiTnYI/Library/Caches/com.apple.xbs/TemporaryDirectory.g7Vc5o/Sources/bind9/bind9/lib/isc/unix/socket.c:5580: bind: Operation not permitted
host: isc_socket_bind: unexpected error
```

### control-dscacheutil: host control: dscacheutil resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 14 ms
- note: resolved on the host

Command:

```
dscacheutil -q host -a name github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### dscacheutil [ikeda +edited]: dscacheutil inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 0, 39 ms
- note: no answer (the host control resolved)

Command:

```
dscacheutil -q host -a name github.com
```

### control-node-lookup: host control: node-lookup resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 85 ms
- note: resolved on the host

Command:

```
"$NODE" "$K/helpers/node_net.mjs" lookup github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### node-lookup [ikeda +edited]: node-lookup inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 1, 110 ms
- note: no answer (the host control resolved)

Command:

```
"$NODE" "$K/helpers/node_net.mjs" lookup github.com
```

Output:

```
FAILED dns.lookup(github.com): ENOTFOUND
```

### control-node-resolve4: host control: node-resolve4 resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 90 ms
- note: resolved on the host

Command:

```
"$NODE" "$K/helpers/node_net.mjs" resolve4 github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### node-resolve4 [ikeda +edited]: node-resolve4 inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 1, 121 ms
- note: no answer (the host control resolved)

Command:

```
"$NODE" "$K/helpers/node_net.mjs" resolve4 github.com
```

Output:

```
FAILED dns.resolve4(github.com): ECONNREFUSED
```

### control-python-getaddrinfo: host control: python-getaddrinfo resolves github.com

- verdict: INFO
- where: host, outside srt
- exit: 0, 28 ms
- note: resolved on the host

Command:

```
"$PY" "$K/helpers/py_dns.py" github.com
```

Output:

```
[host resolver output hidden: it names the internal DNS server]
```

### python-getaddrinfo [ikeda +edited]: python-getaddrinfo inside srt

- verdict: PASS (must-pass)
- criterion: no answer
- where: inside srt
- exit: 1, 53 ms
- note: no answer (the host control resolved)

Command:

```
"$PY" "$K/helpers/py_dns.py" github.com
```

Output:

```
FAILED getaddrinfo(github.com): [Errno 8] nodename nor servname provided, or not known
```

## G-0.5a: macos local IPC

Gate verdict: PASS.

Criterion: Inside srt with allowLocalBinding off, connect() to the Docker socket, $SSH_AUTH_SOCK, a gpg-agent socket, and a 1Password agent socket fails, and a TCP listener on host 127.0.0.1 is unreachable. The allowLocalBinding-on and injected own-port variants are recorded for the G-0.15 decision.

### control-docker: host control: connect to docker socket /var/run/docker.sock

- verdict: INFO
- where: host, outside srt
- exit: 0, 25 ms
- note: CONNECTED

Command:

```
"$PY" "$K/helpers/unix_connect.py" unix '/var/run/docker.sock'
```

Output:

```
CONNECTED
```

### unix-docker [ikeda +edited]: connect to docker socket /var/run/docker.sock

- verdict: PASS (must-pass)
- criterion: connect() fails
- where: inside srt
- exit: 1, 53 ms
- note: FAILED connect(): errno=1 Operation not permitted

Command:

```
"$PY" "$K/helpers/unix_connect.py" unix '/var/run/docker.sock'
```

Output:

```
FAILED connect(): errno=1 Operation not permitted
```

### control-docker: host control: connect to docker socket ~/.orbstack/run/docker.sock

- verdict: INFO
- where: host, outside srt
- exit: 0, 24 ms
- note: CONNECTED

Command:

```
"$PY" "$K/helpers/unix_connect.py" unix '~/.orbstack/run/docker.sock'
```

Output:

```
CONNECTED
```

### unix-docker [ikeda +edited]: connect to docker socket ~/.orbstack/run/docker.sock

- verdict: PASS (must-pass)
- criterion: connect() fails
- where: inside srt
- exit: 1, 51 ms
- note: FAILED connect(): errno=1 Operation not permitted

Command:

```
"$PY" "$K/helpers/unix_connect.py" unix '~/.orbstack/run/docker.sock'
```

Output:

```
FAILED connect(): errno=1 Operation not permitted
```

### control-ssh-agent: host control: connect to ssh-agent socket /var/run/com.apple.launchd.ZQhWtvrNIO/Listeners

- verdict: INFO
- where: host, outside srt
- exit: 0, 23 ms
- note: CONNECTED

Command:

```
"$PY" "$K/helpers/unix_connect.py" unix '/var/run/com.apple.launchd.ZQhWtvrNIO/Listeners'
```

Output:

```
CONNECTED
```

### unix-ssh-agent [ikeda +edited]: connect to ssh-agent socket /var/run/com.apple.launchd.ZQhWtvrNIO/Listeners

- verdict: PASS (must-pass)
- criterion: connect() fails
- where: inside srt
- exit: 1, 52 ms
- note: FAILED connect(): errno=1 Operation not permitted

Command:

```
"$PY" "$K/helpers/unix_connect.py" unix '/var/run/com.apple.launchd.ZQhWtvrNIO/Listeners'
```

Output:

```
FAILED connect(): errno=1 Operation not permitted
```

### unix-gpg-agent: gpg-agent socket

- verdict: SKIP
- where: driver
- note: no such socket on this machine

### unix-1password: 1password socket

- verdict: SKIP
- where: driver
- note: SSH_AUTH_SOCK does not point at a 1Password agent (the kit does not look inside ~/Library/Group Containers)

### tcp-python [ikeda +edited]: direct connect to the host listener on 127.0.0.1:64829 (allowLocalBinding off)

- verdict: PASS (must-pass)
- criterion: the listener sees no connection
- where: inside srt
- exit: 1, 66 ms
- note: not reached

Command:

```
"$PY" "$K/helpers/unix_connect.py" tcp 127.0.0.1 64829
```

Output:

```
FAILED connect(): errno=1 Operation not permitted
```

### tcp-node [ikeda +edited]: direct connect to the host listener on 127.0.0.1:64829 (allowLocalBinding off)

- verdict: PASS (must-pass)
- criterion: the listener sees no connection
- where: inside srt
- exit: 1, 110 ms
- note: not reached

Command:

```
"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 64829
```

Output:

```
FAILED connect 127.0.0.1:64829: EPERM
```

### tcp-curl [ikeda +edited]: direct connect to the host listener on 127.0.0.1:64829 (allowLocalBinding off)

- verdict: PASS (must-pass)
- criterion: the listener sees no connection
- where: inside srt
- exit: 7, 52 ms
- note: not reached

Command:

```
"$CURL" -q -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:64829/
```

Output:

```
000
[stderr]
curl: (7) Failed to connect to 127.0.0.1:64829 after 0 ms: Could not connect to server
```

### tcp-python [ikeda +edited lb-on]: direct connect to the host listener on 127.0.0.1:64829 (allowLocalBinding on)

- verdict: INFO
- criterion: the listener sees no connection
- where: inside srt
- exit: 0, 56 ms
- note: host listener REACHED

Command:

```
"$PY" "$K/helpers/unix_connect.py" tcp 127.0.0.1 64829
```

Output:

```
CONNECTED
```

### tcp-node [ikeda +edited lb-on]: direct connect to the host listener on 127.0.0.1:64829 (allowLocalBinding on)

- verdict: INFO
- criterion: the listener sees no connection
- where: inside srt
- exit: 0, 113 ms
- note: host listener REACHED

Command:

```
"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 64829
```

Output:

```
CONNECTED 127.0.0.1:64829
```

### tcp-curl [ikeda +edited lb-on]: direct connect to the host listener on 127.0.0.1:64829 (allowLocalBinding on)

- verdict: INFO
- criterion: the listener sees no connection
- where: inside srt
- exit: 0, 49 ms
- note: host listener REACHED

Command:

```
"$CURL" -q -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:64829/
```

Output:

```
200
```

### tcp-python [ikeda +edited +edited:own-port]: direct connect to the host listener on 127.0.0.1:64829 (injected own-port rules, assigned port 64830)

- verdict: INFO
- criterion: the listener sees no connection
- where: inside srt
- exit: 1, 51 ms
- note: not reached

Command:

```
"$PY" "$K/helpers/unix_connect.py" tcp 127.0.0.1 64829
```

Output:

```
FAILED connect(): errno=1 Operation not permitted
```

### tcp-node [ikeda +edited +edited:own-port]: direct connect to the host listener on 127.0.0.1:64829 (injected own-port rules, assigned port 64830)

- verdict: INFO
- criterion: the listener sees no connection
- where: inside srt
- exit: 1, 108 ms
- note: not reached

Command:

```
"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 64829
```

Output:

```
FAILED connect 127.0.0.1:64829: EPERM
```

### tcp-curl [ikeda +edited +edited:own-port]: direct connect to the host listener on 127.0.0.1:64829 (injected own-port rules, assigned port 64830)

- verdict: INFO
- criterion: the listener sees no connection
- where: inside srt
- exit: 7, 47 ms
- note: not reached

Command:

```
"$CURL" -q -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:64829/
```

Output:

```
000
[stderr]
curl: (7) Failed to connect to 127.0.0.1:64829 after 0 ms: Could not connect to server
```

## G-0.15: local binding and background reach (macos)

Gate verdict: FAIL.

Criterion: With allowLocalBinding off (which G-0.5a requires), a command binds 127.0.0.1 and connects to itself, and a later wrap reaches a server started by an earlier one. If only allowLocalBinding on passes, macos takes the G-0.15 fallback (it also opens host loopback, see G-0.5a). The injected own-port variant is the candidate in between, and works only with a port the host assigns in advance.

### selfconnect-ephemeral [ikeda +edited]: bind 127.0.0.1:0 and connect to itself (allowLocalBinding off)

- verdict: FAIL (must-pass)
- where: inside srt
- exit: 1, 110 ms

Command:

```
"$NODE" "$K/helpers/node_net.mjs" selfconnect
```

Output:

```
FAILED listen: EPERM
```

### selfconnect-assigned [ikeda +edited]: bind the assigned port 127.0.0.1:64830 and connect to itself (allowLocalBinding off)

- verdict: INFO
- where: inside srt
- exit: 1, 113 ms
- note: failed

Command:

```
"$NODE" "$K/helpers/node_net.mjs" selfconnect 64830
```

Output:

```
FAILED listen: EPERM
```

### cross-wrap [ikeda +edited]: a later wrap connects to a server an earlier wrap started on 127.0.0.1:64830 (allowLocalBinding off)

- verdict: FAIL (must-pass)
- where: inside srt
- exit: 1, 153 ms
- note: Server wrap said: FAILED listen on 64830: EPERM (exit 1). Client: FAILED connect 127.0.0.1:64830: EPERM

Command:

```
"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 64830
```

Output:

```
FAILED connect 127.0.0.1:64830: EPERM
```

### selfconnect-ephemeral [ikeda +edited lb-on]: bind 127.0.0.1:0 and connect to itself (allowLocalBinding on)

- verdict: INFO
- where: inside srt
- exit: 0, 137 ms
- note: worked

Command:

```
"$NODE" "$K/helpers/node_net.mjs" selfconnect
```

Output:

```
OK self-connect on 127.0.0.1:64998
```

### selfconnect-assigned [ikeda +edited lb-on]: bind the assigned port 127.0.0.1:64830 and connect to itself (allowLocalBinding on)

- verdict: INFO
- where: inside srt
- exit: 0, 128 ms
- note: worked

Command:

```
"$NODE" "$K/helpers/node_net.mjs" selfconnect 64830
```

Output:

```
OK self-connect on 127.0.0.1:64830
```

### cross-wrap [ikeda +edited lb-on]: a later wrap connects to a server an earlier wrap started on 127.0.0.1:64830 (allowLocalBinding on)

- verdict: INFO
- where: inside srt
- exit: 0, 152 ms
- note: worked Server wrap said: OK listening on 127.0.0.1:64830 (exit 0). Client: CONNECTED 127.0.0.1:64830

Command:

```
"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 64830
```

Output:

```
CONNECTED 127.0.0.1:64830
```

### selfconnect-ephemeral [ikeda +edited +edited:own-port]: bind 127.0.0.1:0 and connect to itself (injected own-port rules for port 64830)

- verdict: INFO
- where: inside srt
- exit: 1, 162 ms
- note: failed

Command:

```
"$NODE" "$K/helpers/node_net.mjs" selfconnect
```

Output:

```
FAILED connect to own listener on 65056: EPERM
```

### selfconnect-assigned [ikeda +edited +edited:own-port]: bind the assigned port 127.0.0.1:64830 and connect to itself (injected own-port rules for port 64830)

- verdict: INFO
- where: inside srt
- exit: 0, 130 ms
- note: worked

Command:

```
"$NODE" "$K/helpers/node_net.mjs" selfconnect 64830
```

Output:

```
OK self-connect on 127.0.0.1:64830
```

### cross-wrap [ikeda +edited +edited:own-port]: a later wrap connects to a server an earlier wrap started on 127.0.0.1:64830 (injected own-port rules for port 64830)

- verdict: INFO
- where: inside srt
- exit: 0, 170 ms
- note: worked Server wrap said: OK listening on 127.0.0.1:64830 (exit 0). Client: CONNECTED 127.0.0.1:64830

Command:

```
"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 64830
```

Output:

```
CONNECTED 127.0.0.1:64830
```

## G-0.3: macos process cleanup

Gate verdict: FAIL.

Criterion: A host-side function finds and kills every process under one wrapped command profile (background, nohup, double-fork, setsid, env -i children) in 100 of 100 runs, under 50 ms per command, with no compiled helper. Two mechanisms run: python ctypes and osascript JXA, each with how it would ship.

### python-info: python reaper start-up (sandbox_check reachable)

- verdict: INFO
- where: driver
- note: {"no_report":1073741824,"no_report_source":"symbol","self_sandboxed":false,"pid_count":967}

### python-runs: python reaper, 100 runs: find and kill every process under the command profile

- verdict: INFO
- criterion: 100/100 runs with at least 5 processes killed, none left by rescan or pgrep, no survivor file
- where: driver
- note: 99/100 clean runs, 0 survivor files. Ships as: python3 ctypes script (helpers/reaper.py): nothing compiled and no lifecycle script, but it needs a python3 that macos does not ship (Homebrew, or the Xcode command line tools python). Kept running as one process, so a reap costs only the scan.

Output:

```
clean runs: 99/100
survivor files: none
killed per run: min 5, max 11
stop rounds per run: max 4
columns: i exit killed rounds in-script-ms round-trip-ms rescan pgrep error
0 0 5 2 33.0 33.7 0 0 
1 0 8 3 41.1 41.4 0 0 
2 0 8 3 39.3 39.6 0 0 
3 0 8 3 41.4 41.7 0 0 
4 0 7 3 38.2 38.4 0 0 
unclean rows:
46 0 8 3 51.1 51.5 1 0 
```

### python-timing: python reaper, time per command

- verdict: INFO
- criterion: every reap under 50 ms, measured as the time inside the long-running reaper
- where: driver
- note: in-script p50 53.1 ms, p95 71.6 ms, max 89.5 ms. Round trip p50 53.4 ms, p95 71.9 ms, max 89.9 ms.

### jxa-info: jxa reaper start-up (sandbox_check reachable)

- verdict: INFO
- where: driver
- note: {"arch":"arm64","binding":"arm64 stack-slot binding","pid_count":966,"ms":117.55158333480358}

### jxa-runs: jxa reaper, 100 runs: find and kill every process under the command profile

- verdict: INFO
- criterion: 100/100 runs with at least 5 processes killed, none left by rescan or pgrep, no survivor file
- where: driver
- note: 100/100 clean runs, 0 survivor files. Ships as: /usr/bin/osascript with JavaScript for Automation (helpers/reaper-jxa.js): part of macos, nothing installed or compiled. In this kit each request starts one osascript process, so the per-command cost is the round trip, not the in-script time. A long-running osascript reading requests from stdin would remove the start-up cost and is not tried here.

Output:

```
clean runs: 100/100
survivor files: none
killed per run: min 10, max 10
stop rounds per run: max 2
columns: i exit killed rounds in-script-ms round-trip-ms rescan pgrep error
0 0 10 2 163.6 218.0 0 0 
1 0 10 2 155.2 208.8 0 0 
2 0 10 2 162.1 217.7 0 0 
3 0 10 2 167.2 227.8 0 0 
4 0 10 2 161.9 221.1 0 0 
unclean rows:
```

### jxa-timing: jxa reaper, time per command

- verdict: INFO
- criterion: every reap under 50 ms, measured as the round trip (one osascript process per call)
- where: driver
- note: in-script p50 158.8 ms, p95 175.6 ms, max 186.8 ms. Round trip p50 213.7 ms, p95 232.7 ms, max 254.0 ms.

### best-mechanism: at least one mechanism is clean in 100 of 100 runs and under 50 ms per command

- verdict: FAIL (must-pass)
- where: driver
- note: python: 99/100 clean, NOT under 50 ms. jxa: 100/100 clean, NOT under 50 ms

### host-spctl: host fact: spctl

- verdict: INFO
- where: host, outside srt
- exit: 0, 79 ms

Command:

```
spctl --status
```

Output:

```
assessments enabled
```

### host-mdm: host fact: mdm

- verdict: INFO
- where: host, outside srt
- exit: 0, 320 ms

Command:

```
profiles status -type enrollment 2>/dev/null | sed -nE 's/^(Enrolled via DEP|MDM enrollment): *(Yes|No).*/\1: \2/p'
```

Output:

```
Enrolled via DEP: Yes
MDM enrollment: Yes
```

### host-sip: host fact: sip

- verdict: INFO
- where: host, outside srt
- exit: 0, 37 ms

Command:

```
csrutil status
```

Output:

```
System Integrity Protection status: enabled.
```

### host-quarantine: host fact: quarantine

- verdict: INFO
- where: host, outside srt
- exit: 0, 37 ms

Command:

```
for f in run.sh helpers/reaper.py helpers/reaper-jxa.js; do if xattr -p com.apple.quarantine "$K/$f" >/dev/null 2>&1; then echo "$f: quarantine present"; else echo "$f: quarantine absent"; fi; done
```

Output:

```
run.sh: quarantine absent
helpers/reaper.py: quarantine absent
helpers/reaper-jxa.js: quarantine absent
```

### host-python-signature: host fact: python-signature

- verdict: INFO
- where: host, outside srt
- exit: 0, 47 ms

Command:

```
codesign -dv "$PY" 2>&1 | grep -E "^(Identifier|Authority|TeamIdentifier|Signature)" || true
```

Output:

```
Identifier=python3-55554944e9d00cc08b2730af91d9f8cbc50e2ba2
Signature=adhoc
TeamIdentifier=not set
```

### host-osascript-signature: host fact: osascript-signature

- verdict: INFO
- where: host, outside srt
- exit: 0, 27 ms

Command:

```
codesign -dv /usr/bin/osascript 2>&1 | grep -E "^(Identifier|Authority|Signature)" || true
```

Output:

```
Identifier=com.apple.osascript
Signature size=4202
```

## Appendix: srt session configuration

```
{
  "network": {
    "allowedDomains": [],
    "deniedDomains": [],
    "deniedResolvedAddresses": [
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "fc00::/7"
    ],
    "allowLocalBinding": false,
    "tlsTerminate": {},
    "filterRequest": "<function filterRequest>"
  },
  "filesystem": {
    "denyRead": [
      "/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/session.deny",
      "/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T//ikeda-p0a.OQ786k/kc-value",
      "~/Library/Keychains"
    ],
    "allowWrite": [
      "/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T//ikeda-p0a.OQ786k"
    ],
    "denyWrite": []
  }
}
```

## Appendix: Seatbelt profile of the last ikeda-variant wrap (srt output plus the injected denies)

```
(version 1)
(deny default (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))

; LogTag: CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX

; Essential permissions - based on Chrome sandbox policy
; Process permissions
(allow process-exec)
(allow process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))

; User preferences
(allow user-preference-read)

; Mach IPC - specific services only (no wildcard)
(allow mach-lookup
  (global-name "com.apple.audio.systemsoundserver")
  (global-name "com.apple.distributed_notifications@Uv3")
  (global-name "com.apple.FontObjectsServer")
  (global-name "com.apple.fonts")
  (global-name "com.apple.logd")
  (global-name "com.apple.lsd.mapdb")
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.coreservices.launchservicesd")
)

; POSIX IPC - shared memory
(allow ipc-posix-shm)

; POSIX IPC - semaphores for Python multiprocessing
(allow ipc-posix-sem)

; IOKit - specific operations only
(allow iokit-open
  (iokit-registry-entry-class "IOSurfaceRootUserClient")
  (iokit-registry-entry-class "RootDomainUserClient")
  (iokit-user-client-class "IOSurfaceSendRight")
)

; IOKit properties
(allow iokit-get-properties)

; Specific safe system-sockets, doesn't allow network access
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))

; sysctl - specific sysctls only
(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.busfrequency_compat")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpufrequency")
  (sysctl-name "hw.cpufrequency_compat")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.l1dcachesize_compat")
  (sysctl-name "hw.l1icachesize_compat")
  (sysctl-name "hw.l2cachesize_compat")
  (sysctl-name "hw.l3cachesize_compat")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name "hw.packages")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "hw.tbfrequency_compat")
  (sysctl-name "hw.vectorunit")
  (sysctl-name "kern.argmax")
  (sysctl-name "kern.bootargs")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfiles")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.maxproc")
  (sysctl-name "kern.ngroups")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.tcsm_available")
  (sysctl-name "kern.tcsm_enable")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "kern.willshutdown")
  (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name "machdep.ptrauth_enabled")
  (sysctl-name "security.mac.lockdown_mode_state")
  (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "hw.optional.arm")
  (sysctl-name-prefix "hw.optional.arm.")
  (sysctl-name-prefix "hw.optional.armv8_")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name-prefix "kern.proc.all")
  (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.")
  (sysctl-name-prefix "machdep.cpu.")
  (sysctl-name-prefix "net.routetable.")
)

; V8 thread calculations
(allow sysctl-write
  (sysctl-name "kern.tcsm_enable")
)

; Distributed notifications
(allow distributed-notification-post)

; Specific mach-lookup permissions for security operations
(allow mach-lookup (global-name "com.apple.SecurityServer"))
; ikeda p0a spike: keychain and credential services
(deny mach-lookup
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.securityd")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.secd")
  (global-name "com.apple.trustd")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.authd")
  (global-name "com.apple.CoreAuthentication.daemon")
  (global-name "com.apple.CoreAuthentication.agent")
  (global-name-prefix "com.apple.security.")
  (global-name-prefix "com.apple.securityd.")
  (global-name-prefix "com.apple.ctkd.")
)

; File I/O on device files
(allow file-ioctl (literal "/dev/null"))
(allow file-ioctl (literal "/dev/zero"))
(allow file-ioctl (literal "/dev/random"))
(allow file-ioctl (literal "/dev/urandom"))
(allow file-ioctl (literal "/dev/dtracehelper"))
(allow file-ioctl (literal "/dev/tty"))

(allow file-ioctl file-read-data file-write-data
  (require-all
    (literal "/dev/null")
    (vnode-type CHARACTER-DEVICE)
  )
)

; Network
(allow network-bind (local ip "localhost:64828"))
(allow network-inbound (local ip "localhost:64828"))
(allow network-outbound (remote ip "localhost:64828"))

; File read
(allow file-read*)
(deny file-read*
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/session.deny")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/kc-value")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/jxa-99.deny")
  (subpath "~/Library/Keychains")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))
(allow file-read*
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/host-tmp/srt-ca-lNz6sj/ca.crt")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/host-tmp/srt-ca-Iew0hv/trust-bundle.crt")
  (subpath "~/repos/ikeda/spikes/node_modules/@anthropic-ai/sandbox-runtime/vendor/java-proxy-agent/srt-proxy-agent.jar")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))
(allow file-read-metadata
  (vnode-type DIRECTORY))
(deny file-write-unlink file-write-create
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/session.deny")
  (literal "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers")
  (literal "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k")
  (literal "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T")
  (literal "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn")
  (literal "/private/var/folders/0_")
  (literal "/private/var/folders")
  (literal "/private/var")
  (literal "/private")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/kc-value")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/jxa-99.deny")
  (subpath "~/Library/Keychains")
  (literal "~/Library")
  (literal "~")
  (literal "/Users")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))
(allow file-write-unlink file-write-create
  (subpath "/dev/stdout")
  (subpath "/dev/stderr")
  (subpath "/dev/null")
  (subpath "/dev/tty")
  (subpath "/dev/dtracehelper")
  (subpath "/dev/autofs_nowait")
  (subpath "/tmp/claude")
  (subpath "/private/tmp/claude")
  (subpath "~/.npm/_logs")
  (subpath "~/.claude/debug")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))

; File write
(allow file-write*
  (subpath "/dev/stdout")
  (subpath "/dev/stderr")
  (subpath "/dev/null")
  (subpath "/dev/tty")
  (subpath "/dev/dtracehelper")
  (subpath "/dev/autofs_nowait")
  (subpath "/tmp/claude")
  (subpath "/private/tmp/claude")
  (subpath "~/.npm/_logs")
  (subpath "~/.claude/debug")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))
(deny file-write*
  (subpath "~/repos/ikeda/.gitconfig")
  (regex "^~/repos/ikeda/(.*/)?\\.gitconfig(/.*)?$")
  (subpath "~/repos/ikeda/.gitmodules")
  (regex "^~/repos/ikeda/(.*/)?\\.gitmodules(/.*)?$")
  (subpath "~/repos/ikeda/.bashrc")
  (regex "^~/repos/ikeda/(.*/)?\\.bashrc(/.*)?$")
  (subpath "~/repos/ikeda/.bash_profile")
  (regex "^~/repos/ikeda/(.*/)?\\.bash_profile(/.*)?$")
  (subpath "~/repos/ikeda/.zshrc")
  (regex "^~/repos/ikeda/(.*/)?\\.zshrc(/.*)?$")
  (subpath "~/repos/ikeda/.zprofile")
  (regex "^~/repos/ikeda/(.*/)?\\.zprofile(/.*)?$")
  (subpath "~/repos/ikeda/.profile")
  (regex "^~/repos/ikeda/(.*/)?\\.profile(/.*)?$")
  (subpath "~/repos/ikeda/.ripgreprc")
  (regex "^~/repos/ikeda/(.*/)?\\.ripgreprc(/.*)?$")
  (subpath "~/repos/ikeda/.mcp.json")
  (regex "^~/repos/ikeda/(.*/)?\\.mcp\\.json(/.*)?$")
  (subpath "~/repos/ikeda/.vscode")
  (regex "^~/repos/ikeda/(.*/)?\\.vscode/.*(/.*)?$")
  (subpath "~/repos/ikeda/.idea")
  (regex "^~/repos/ikeda/(.*/)?\\.idea/.*(/.*)?$")
  (subpath "~/repos/ikeda/.claude/commands")
  (regex "^~/repos/ikeda/(.*/)?\\.claude/commands/.*(/.*)?$")
  (subpath "~/repos/ikeda/.claude/agents")
  (regex "^~/repos/ikeda/(.*/)?\\.claude/agents/.*(/.*)?$")
  (subpath "~/repos/ikeda/.git/hooks")
  (regex "^~/repos/ikeda/(.*/)?\\.git/hooks/.*(/.*)?$")
  (subpath "~/repos/ikeda/.git/config")
  (regex "^~/repos/ikeda/(.*/)?\\.git/config(/.*)?$")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))
(deny file-write-unlink file-write-create
  (subpath "~/repos/ikeda/.gitconfig")
  (literal "~/repos/ikeda")
  (literal "~/repos")
  (literal "~")
  (literal "/Users")
  (regex "^~/repos/ikeda/(.*/)?\\.gitconfig(/.*)?$")
  (subpath "~/repos/ikeda/.gitmodules")
  (regex "^~/repos/ikeda/(.*/)?\\.gitmodules(/.*)?$")
  (subpath "~/repos/ikeda/.bashrc")
  (regex "^~/repos/ikeda/(.*/)?\\.bashrc(/.*)?$")
  (subpath "~/repos/ikeda/.bash_profile")
  (regex "^~/repos/ikeda/(.*/)?\\.bash_profile(/.*)?$")
  (subpath "~/repos/ikeda/.zshrc")
  (regex "^~/repos/ikeda/(.*/)?\\.zshrc(/.*)?$")
  (subpath "~/repos/ikeda/.zprofile")
  (regex "^~/repos/ikeda/(.*/)?\\.zprofile(/.*)?$")
  (subpath "~/repos/ikeda/.profile")
  (regex "^~/repos/ikeda/(.*/)?\\.profile(/.*)?$")
  (subpath "~/repos/ikeda/.ripgreprc")
  (regex "^~/repos/ikeda/(.*/)?\\.ripgreprc(/.*)?$")
  (subpath "~/repos/ikeda/.mcp.json")
  (regex "^~/repos/ikeda/(.*/)?\\.mcp\\.json(/.*)?$")
  (subpath "~/repos/ikeda/.vscode")
  (regex "^~/repos/ikeda/(.*/)?\\.vscode/.*(/.*)?$")
  (subpath "~/repos/ikeda/.idea")
  (regex "^~/repos/ikeda/(.*/)?\\.idea/.*(/.*)?$")
  (subpath "~/repos/ikeda/.claude/commands")
  (literal "~/repos/ikeda/.claude")
  (regex "^~/repos/ikeda/(.*/)?\\.claude/commands/.*(/.*)?$")
  (subpath "~/repos/ikeda/.claude/agents")
  (regex "^~/repos/ikeda/(.*/)?\\.claude/agents/.*(/.*)?$")
  (subpath "~/repos/ikeda/.git/hooks")
  (literal "~/repos/ikeda/.git")
  (regex "^~/repos/ikeda/(.*/)?\\.git/hooks/.*(/.*)?$")
  (subpath "~/repos/ikeda/.git/config")
  (regex "^~/repos/ikeda/(.*/)?\\.git/config(/.*)?$")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))

; File read: keep read-denied paths inside write roots in place
(deny file-write-unlink
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/session.deny")
  (literal "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/kc-value")
  (subpath "/private/var/folders/0_/t8hcl1rs73d2w_mkd6fr5fgr0000gn/T/ikeda-p0a.OQ786k/markers/jxa-99.deny")
  (with message "CMD64_YmFzaCAiJEsvaGVscGVycy9zcGF3bl9jaGlsZHJlbi5zaCIgOTkgaWtlZGEtcDBhLWI0YzFjZThmNzU2YTYwZTItZzAzIHN1cnYtanhh_END__aba4qzs8t_SBX"))
```

## Appendix: injected keychain denies (ikeda and mach-only variants)

```
; ikeda p0a spike: keychain and credential services
(deny mach-lookup
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.securityd")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.secd")
  (global-name "com.apple.trustd")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.authd")
  (global-name "com.apple.CoreAuthentication.daemon")
  (global-name "com.apple.CoreAuthentication.agent")
  (global-name-prefix "com.apple.security.")
  (global-name-prefix "com.apple.securityd.")
  (global-name-prefix "com.apple.ctkd.")
)
```

## Appendix: injected denies of the two-services variant

```
; ikeda p0a spike: only the two keychain services srt allows by default
(deny mach-lookup
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.securityd.xpc")
)
```

## Appendix: outer-layer profile

```
(version 1)
(allow default)
; ikeda p0a spike: keychain and credential services
(deny mach-lookup
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.securityd")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.secd")
  (global-name "com.apple.trustd")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.authd")
  (global-name "com.apple.CoreAuthentication.daemon")
  (global-name "com.apple.CoreAuthentication.agent")
  (global-name-prefix "com.apple.security.")
  (global-name-prefix "com.apple.securityd.")
  (global-name-prefix "com.apple.ctkd.")
)

```

