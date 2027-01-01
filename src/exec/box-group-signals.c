// From docs/research/sandbox-openshell/02-openshell-group-signals.c.
// kill(-pgid) and kill(0) as one kill per process, because OpenShell's seccomp refuses the group form.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>
int kill(pid_t pid, int sig) {
  if (pid > 0 || pid == -1) return syscall(SYS_kill, pid, sig);
  pid_t group = pid ? -pid : getpgrp(), self = getpid(); int found = 0, mine = 0, err = ESRCH;
  DIR *d = opendir("/proc"); if (!d) return -1;
  for (struct dirent *e; (e = readdir(d));) { pid_t p = atoi(e->d_name); if (p <= 0 || getpgid(p) != group) continue;
    if (p == self) { mine = 1; continue; }
    if (syscall(SYS_kill, p, sig) == 0) found = 1; else err = errno; }
  closedir(d);
  if (mine) return syscall(SYS_kill, self, sig);
  if (found) return 0; errno = err; return -1;
}
int killpg(pid_t g, int sig) { return kill(-g, sig); }
