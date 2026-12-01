/*
 * Raw durability-call latency on macOS: fsync(2) vs fcntl(F_FULLFSYNC) vs
 * fcntl(F_BARRIERFSYNC). Each iteration appends 256 bytes and then calls the
 * selected primitive. Prints p50/p99/max in microseconds.
 *
 * Build: cc -O2 -o /tmp/fsync-raw fsync-raw.c     (build output stays outside the repo)
 * Run:   fsync-raw <dir> <iterations>
 */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifndef F_BARRIERFSYNC
#define F_BARRIERFSYNC 85
#endif

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

static double now_us(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e6 + ts.tv_nsec / 1e3;
}

static void run(const char *dir, const char *mode, int n) {
  char path[1024];
  snprintf(path, sizeof path, "%s/fsync-raw-%s.log", dir, mode);
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_APPEND, 0600);
  if (fd < 0) { perror("open"); exit(1); }
  char buf[256];
  memset(buf, 'x', sizeof buf);
  buf[255] = '\n';
  double *s = malloc(sizeof(double) * n);
  for (int i = 0; i < n + 50; i++) {
    if (write(fd, buf, sizeof buf) != sizeof buf) { perror("write"); exit(1); }
    double t0 = now_us();
    int r;
    if (strcmp(mode, "fsync") == 0) r = fsync(fd);
    else if (strcmp(mode, "fullfsync") == 0) r = fcntl(fd, F_FULLFSYNC);
    else r = fcntl(fd, F_BARRIERFSYNC);
    double dt = now_us() - t0;
    if (r != 0) { perror(mode); exit(1); }
    if (i >= 50) s[i - 50] = dt;
  }
  qsort(s, n, sizeof(double), cmp);
  printf("{\"mode\":\"%s\",\"n\":%d,\"p50_us\":%.1f,\"p99_us\":%.1f,\"max_us\":%.1f}\n", mode, n, s[n / 2], s[(int)(n * 0.99)], s[n - 1]);
  close(fd);
  unlink(path);
  free(s);
}

int main(int argc, char **argv) {
  if (argc < 3) { fprintf(stderr, "usage: %s <dir> <iterations>\n", argv[0]); return 2; }
  int n = atoi(argv[2]);
  run(argv[1], "fsync", n);
  run(argv[1], "fullfsync", n);
  run(argv[1], "barrierfsync", n);
  return 0;
}
