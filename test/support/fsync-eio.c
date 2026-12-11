/*
 * fsync-eio.c: an LD_PRELOAD shim that makes fsync(2) and fdatasync(2) fail
 * with EIO (plan 19-08, T-D2; ADR-001 §7 "injected at the system-call level,
 * not as a flag"; D-19-35). Test-only: never built into the package.
 *
 * Build (the journal-multi CI job):
 *   cc -shared -fPIC -O2 -o mcpack-fsync-eio.so test/support/fsync-eio.c -ldl
 *
 * The child under test runs with LD_PRELOAD naming the library and
 * MCPACK_FSYNC_EIO naming an argument file. On every fsync the shim reads the
 * argument file: "<n> <path>". Once the descriptor being synced names <path>
 * (through /proc/self/fd), the first n such calls pass and every later one
 * fails with EIO, without reaching the disk. A missing or empty argument file
 * changes nothing, so a test arms the shim by writing the file.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static long counted = 0;

/* Whether this call on fd must fail: the argument file names fd's path, and n calls on it already passed. */
static int should_fail(int fd) {
  const char *file = getenv("MCPACK_FSYNC_EIO");
  if (file == NULL) return 0;
  FILE *args = fopen(file, "r");
  if (args == NULL) return 0;
  long n = -1;
  char target[PATH_MAX];
  int fields = fscanf(args, "%ld %4095s", &n, target);
  fclose(args);
  if (fields != 2 || n < 0) return 0;
  char link[64];
  char path[PATH_MAX];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t len = readlink(link, path, sizeof path - 1);
  if (len < 0) return 0;
  path[len] = '\0';
  if (strcmp(path, target) != 0) return 0;
  return __sync_add_and_fetch(&counted, 1) > n;
}

int fsync(int fd) {
  static int (*real)(int) = NULL;
  if (real == NULL) real = (int (*)(int))dlsym(RTLD_NEXT, "fsync");
  if (should_fail(fd)) {
    errno = EIO;
    return -1;
  }
  return real(fd);
}

int fdatasync(int fd) {
  static int (*real)(int) = NULL;
  if (real == NULL) real = (int (*)(int))dlsym(RTLD_NEXT, "fdatasync");
  if (should_fail(fd)) {
    errno = EIO;
    return -1;
  }
  return real(fd);
}
