/* run-as-agent: runs a command as the unprivileged "agent" user (uid/gid 1001).
 *
 * Installed setuid root, mode 4750, group "node": only the engine (uid 1000) can run it,
 * and all it can do is drop to uid 1001. Agents' shells, the Claude Code CLI and the
 * project's own build and test commands run as that user, so they cannot read the
 * engine's environment (/proc/<pid>/environ), its data folder or anything else that is
 * private to uid 1000. umask 002 keeps the files they write editable by the engine
 * (both are in group 1001 "agentwork"). */
#define _GNU_SOURCE
#include <grp.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

#define AGENT_UID 1001
#define AGENT_GID 1001
#define ENGINE_UID 1000

int main(int argc, char **argv) {
  if (argc < 2) {
    fputs("usage: run-as-agent <command> [args...]\n", stderr);
    return 2;
  }
  if (getuid() != ENGINE_UID) {
    fputs("run-as-agent: only the engine may use this\n", stderr);
    return 126;
  }
  gid_t g = AGENT_GID;
  if (setgroups(1, &g) != 0 || setresgid(AGENT_GID, AGENT_GID, AGENT_GID) != 0 || setresuid(AGENT_UID, AGENT_UID, AGENT_UID) != 0) {
    perror("run-as-agent: dropping privileges");
    return 126;
  }
  if (setuid(0) == 0 || seteuid(0) == 0) {
    fputs("run-as-agent: privileges were not dropped\n", stderr);
    return 126;
  }
  umask(002);
  execvp(argv[1], argv + 1);
  perror("run-as-agent: exec");
  return 127;
}
