// The macos half of the file worker's verified open (src/fs/vfs.ts, ledger L-065). macos has no /proc/self/fd, so
// node cannot open a name relative to a directory descriptor. This addon exposes openat(2), mkdirat(2), unlinkat(2),
// renameat(2), and a readdir of a descriptor, each limited to one path component relative to the descriptor. The
// host-side scan (src/scan/hostfs.ts) uses unlinkat and renameat to remove and quarantine entries without a path
// lookup a sandboxed process could redirect. It uses only Node-API 8.
//
// A failed call throws an Error carrying `errno` (negative, as node's fs errors do) and `syscall`.
// src/fs/macos-openat.ts adds node's `code` and message, which node derives from libuv's tables. Every descriptor the
// addon opens carries O_CLOEXEC, so none leaks into a child the worker spawns (rg, fd).
//
// Integer arguments must be finite whole numbers in range: a fraction, NaN, an infinity, or a negative descriptor
// throws a TypeError rather than being truncated to some other descriptor. openAt's flags are required: an absent or
// undefined flags throws a TypeError rather than opening with 0 (O_RDONLY). Only a mode may be left out.
//
// Build from the repository root on an arm64 mac (one line, the same clang gives the same bytes), then pin the new
// sha256 in src/fs/addon/hashes.json and in ADDON_SHA256 in src/fs/macos-openat.ts:
// clang -arch arm64 -shared -undefined dynamic_lookup -O2 -Wall -Wextra -Werror -DNAPI_VERSION=8 -I/opt/homebrew/include/node -o src/fs/addon/macos-openat-arm64.node src/fs/addon/openat.c
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define CHECK(call)                                                                                                    \
	if ((call) != napi_ok) return NULL

static napi_value throw_errno(napi_env env, int err, const char *syscall) {
	napi_value message, error, value;
	CHECK(napi_create_string_utf8(env, syscall, NAPI_AUTO_LENGTH, &message));
	CHECK(napi_create_error(env, NULL, message, &error));
	CHECK(napi_create_int32(env, -err, &value));
	CHECK(napi_set_named_property(env, error, "errno", value));
	CHECK(napi_create_string_utf8(env, syscall, NAPI_AUTO_LENGTH, &value));
	CHECK(napi_set_named_property(env, error, "syscall", value));
	napi_throw(env, error);
	return NULL;
}

// One path component: not empty, not "." or "..", and free of "/" and NUL. The caller frees the result.
static char *component(napi_env env, napi_value value, const char *syscall) {
	size_t length = 0;
	if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) {
		napi_throw_type_error(env, NULL, "name must be a string");
		return NULL;
	}
	if (length == SIZE_MAX) {
		throw_errno(env, ENAMETOOLONG, syscall);
		return NULL;
	}
	char *name = malloc(length + 1);
	if (name == NULL) {
		throw_errno(env, ENOMEM, syscall);
		return NULL;
	}
	if (napi_get_value_string_utf8(env, value, name, length + 1, &length) != napi_ok) {
		free(name);
		napi_throw_type_error(env, NULL, "name must be a string");
		return NULL;
	}
	if (length == 0 || strlen(name) != length || strchr(name, '/') != NULL || strcmp(name, ".") == 0 ||
	    strcmp(name, "..") == 0) {
		free(name);
		throw_errno(env, EINVAL, syscall);
		return NULL;
	}
	return name;
}

// Argument i as a whole number in [min, max], or `fallback` when it is absent or undefined. Throws a TypeError and
// returns 0 for anything else, a fraction, NaN, or an infinity included.
static int int_arg(napi_env env, napi_value *argv, size_t argc, size_t i, int32_t fallback, int32_t min, int32_t max,
                   int32_t *out) {
	napi_valuetype type = napi_undefined;
	if (i < argc && napi_typeof(env, argv[i], &type) != napi_ok) return 0;
	if (type == napi_undefined) {
		*out = fallback;
		return 1;
	}
	double d = 0;
	if (type != napi_number || napi_get_value_double(env, argv[i], &d) != napi_ok || !isfinite(d) || trunc(d) != d ||
	    d < (double)min || d > (double)max) {
		napi_throw_type_error(env, NULL, "expected a whole number in range");
		return 0;
	}
	*out = (int32_t)d;
	return 1;
}

// Argument i as a whole number in [min, max], required: absent or undefined throws a TypeError and returns 0.
static int required_int_arg(napi_env env, napi_value *argv, size_t argc, size_t i, int32_t min, int32_t max,
                            int32_t *out) {
	napi_valuetype type = napi_undefined;
	if (i < argc && napi_typeof(env, argv[i], &type) != napi_ok) return 0;
	if (type == napi_undefined) {
		napi_throw_type_error(env, NULL, "expected a whole number in range");
		return 0;
	}
	return int_arg(env, argv, argc, i, 0, min, max, out);
}

// A directory descriptor, argument i: required, and 0 or more.
static int dir_fd_arg(napi_env env, napi_value *argv, size_t argc, size_t i, int32_t *out) {
	if (!int_arg(env, argv, argc, i, -1, 0, INT32_MAX, out)) return 0;
	if (*out < 0) {
		napi_throw_type_error(env, NULL, "dirFd must be a descriptor");
		return 0;
	}
	return 1;
}

// openAt(dirFd, name, flags, mode = 0): number, with flags required. The descriptor always carries O_CLOEXEC.
static napi_value open_at(napi_env env, napi_callback_info info) {
	size_t argc = 4;
	napi_value argv[4], result;
	int32_t dir_fd, flags, mode;
	CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
	// An absent flags is left to required_int_arg, which throws the same TypeError as an undefined one.
	if (argc < 2) return throw_errno(env, EINVAL, "openat");
	if (!dir_fd_arg(env, argv, argc, 0, &dir_fd) || !required_int_arg(env, argv, argc, 2, 0, INT32_MAX, &flags) ||
	    !int_arg(env, argv, argc, 3, 0, 0, 07777, &mode))
		return NULL;
	char *name = component(env, argv[1], "openat");
	if (name == NULL) return NULL;
	int fd = openat(dir_fd, name, flags | O_CLOEXEC, (mode_t)mode);
	int err = errno;
	free(name);
	if (fd < 0) return throw_errno(env, err, "openat");
	if (napi_create_int32(env, fd, &result) != napi_ok) {
		close(fd);
		return NULL;
	}
	return result;
}

// mkdirAt(dirFd, name, mode = 0o777): undefined
static napi_value mkdir_at(napi_env env, napi_callback_info info) {
	size_t argc = 3;
	napi_value argv[3];
	int32_t dir_fd, mode;
	CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
	if (argc < 2) return throw_errno(env, EINVAL, "mkdirat");
	if (!dir_fd_arg(env, argv, argc, 0, &dir_fd) || !int_arg(env, argv, argc, 2, 0777, 0, 07777, &mode)) return NULL;
	char *name = component(env, argv[1], "mkdirat");
	if (name == NULL) return NULL;
	int rc = mkdirat(dir_fd, name, (mode_t)mode);
	int err = errno;
	free(name);
	if (rc != 0) return throw_errno(env, err, "mkdirat");
	return NULL;
}

// unlinkAt(dirFd, name, flags = 0): undefined. flags is 0 (unlink a non-directory) or AT_REMOVEDIR (remove an empty
// directory), and anything else throws EINVAL. unlinkat never follows a symlink named by `name`, it removes the link.
static napi_value unlink_at(napi_env env, napi_callback_info info) {
	size_t argc = 3;
	napi_value argv[3];
	int32_t dir_fd, flags;
	CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
	if (argc < 2) return throw_errno(env, EINVAL, "unlinkat");
	if (!dir_fd_arg(env, argv, argc, 0, &dir_fd) || !int_arg(env, argv, argc, 2, 0, 0, INT32_MAX, &flags)) return NULL;
	if (flags != 0 && flags != AT_REMOVEDIR) return throw_errno(env, EINVAL, "unlinkat");
	char *name = component(env, argv[1], "unlinkat");
	if (name == NULL) return NULL;
	int rc = unlinkat(dir_fd, name, flags);
	int err = errno;
	free(name);
	if (rc != 0) return throw_errno(env, err, "unlinkat");
	return NULL;
}

// renameAt(oldDirFd, oldName, newDirFd, newName): undefined. renameat never follows a symlink named by either name.
static napi_value rename_at(napi_env env, napi_callback_info info) {
	size_t argc = 4;
	napi_value argv[4];
	int32_t old_dir_fd, new_dir_fd;
	CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
	if (argc < 4) return throw_errno(env, EINVAL, "renameat");
	if (!dir_fd_arg(env, argv, argc, 0, &old_dir_fd) || !dir_fd_arg(env, argv, argc, 2, &new_dir_fd)) return NULL;
	char *old_name = component(env, argv[1], "renameat");
	if (old_name == NULL) return NULL;
	char *new_name = component(env, argv[3], "renameat");
	if (new_name == NULL) {
		free(old_name);
		return NULL;
	}
	int rc = renameat(old_dir_fd, old_name, new_dir_fd, new_name);
	int err = errno;
	free(old_name);
	free(new_name);
	if (rc != 0) return throw_errno(env, err, "renameat");
	return NULL;
}

static int by_name(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

// readdirAt(dirFd, maxEntries?): string[], sorted by byte order as node's readdir is. The listing reads its own
// descriptor, opened as "." relative to dirFd, so it starts at the top every time and leaves the caller's descriptor and
// its offset alone. With maxEntries (a whole number, 0 or more) the read stops once it holds that many names, so a huge
// directory is never read whole: the result is then the first maxEntries names in the directory's own order, sorted.
static napi_value readdir_at(napi_env env, napi_callback_info info) {
	size_t argc = 2, count = 0, capacity = 0;
	napi_value argv[2], result, entry;
	int32_t dir_fd, max_entries;
	char **names = NULL;
	CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
	if (!dir_fd_arg(env, argv, argc, 0, &dir_fd)) return NULL;
	// Absent or undefined: no limit (-1), which an argument can never be.
	if (!int_arg(env, argv, argc, 1, -1, 0, INT32_MAX, &max_entries)) return NULL;
	int fd = openat(dir_fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
	if (fd < 0) return throw_errno(env, errno, "scandir");
	DIR *dir = fdopendir(fd);
	if (dir == NULL) {
		int err = errno;
		close(fd);
		return throw_errno(env, err, "scandir");
	}
	int err = 0;
	for (;;) {
		if (max_entries >= 0 && count >= (size_t)max_entries) break;
		errno = 0;
		struct dirent *d = readdir(dir);
		if (d == NULL) {
			err = errno;
			break;
		}
		if (strcmp(d->d_name, ".") == 0 || strcmp(d->d_name, "..") == 0) continue;
		if (count == capacity) {
			// The array index is a uint32_t, and the allocation must not overflow size_t.
			size_t grown_capacity = capacity == 0 ? 64 : capacity * 2;
			if (grown_capacity <= capacity || grown_capacity > UINT32_MAX || grown_capacity > SIZE_MAX / sizeof(char *)) {
				err = ENOMEM;
				break;
			}
			char **grown = realloc(names, grown_capacity * sizeof(char *));
			if (grown == NULL) {
				err = ENOMEM;
				break;
			}
			names = grown;
			capacity = grown_capacity;
		}
		names[count] = strdup(d->d_name);
		if (names[count] == NULL) {
			err = ENOMEM;
			break;
		}
		count++;
	}
	closedir(dir);
	napi_status status = err == 0 ? napi_create_array_with_length(env, count, &result) : napi_ok;
	if (err == 0 && count >= 2) qsort(names, count, sizeof(char *), by_name);
	for (size_t i = 0; i < count; i++) {
		if (err == 0 && status == napi_ok) status = napi_create_string_utf8(env, names[i], NAPI_AUTO_LENGTH, &entry);
		if (err == 0 && status == napi_ok) status = napi_set_element(env, result, (uint32_t)i, entry);
		free(names[i]);
	}
	free(names);
	if (err != 0) return throw_errno(env, err, "scandir");
	return status == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT() {
	napi_value fn, constant;
	CHECK(napi_create_function(env, "openAt", NAPI_AUTO_LENGTH, open_at, NULL, &fn));
	CHECK(napi_set_named_property(env, exports, "openAt", fn));
	CHECK(napi_create_function(env, "mkdirAt", NAPI_AUTO_LENGTH, mkdir_at, NULL, &fn));
	CHECK(napi_set_named_property(env, exports, "mkdirAt", fn));
	CHECK(napi_create_function(env, "readdirAt", NAPI_AUTO_LENGTH, readdir_at, NULL, &fn));
	CHECK(napi_set_named_property(env, exports, "readdirAt", fn));
	CHECK(napi_create_function(env, "unlinkAt", NAPI_AUTO_LENGTH, unlink_at, NULL, &fn));
	CHECK(napi_set_named_property(env, exports, "unlinkAt", fn));
	CHECK(napi_create_function(env, "renameAt", NAPI_AUTO_LENGTH, rename_at, NULL, &fn));
	CHECK(napi_set_named_property(env, exports, "renameAt", fn));
	CHECK(napi_create_int32(env, O_NOFOLLOW_ANY, &constant));
	CHECK(napi_set_named_property(env, exports, "O_NOFOLLOW_ANY", constant));
	CHECK(napi_create_int32(env, AT_REMOVEDIR, &constant));
	CHECK(napi_set_named_property(env, exports, "AT_REMOVEDIR", constant));
	return exports;
}
