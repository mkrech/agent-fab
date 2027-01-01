#!/usr/bin/env python3
# The stop helper of a box, from docs/research/sandbox-openshell/03-openshell-provider.mjs.
# It becomes the reaper of everything its command starts, also what starts a session of its own
# and one that clears its environment, and ends all of them on SIGTERM. OpenShell refuses signals
# to a process group, and one exec cannot read the environment of another, so the environment
# arrives over standard input as eight ASCII digits of its JSON length followed by the JSON.
import ctypes
import json
import os
import signal
import sys
import time

ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
marker, grace, args = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
marker_path = "/tmp/fab-" + marker


def exactly(n):
    got = b""
    while len(got) < n:
        part = os.read(0, n - len(got))
        if not part:
            sys.exit("no environment on standard input")
        got += part
    return got


os.environ.update(json.loads(exactly(int(exactly(8)))))


def tree():
    parent = {}
    for p in os.listdir("/proc"):
        if p.isdigit():
            try:
                with open("/proc/%s/stat" % p) as f:
                    parent[int(p)] = int(f.read().rsplit(")", 1)[1].split()[1])
            except Exception:
                pass
    found, todo = set(), [os.getpid()]
    while todo:
        top = todo.pop()
        for p, pp in parent.items():
            if pp == top and p not in found:
                found.add(p)
                todo.append(p)
    return found


def send(sig):
    for p in tree():
        try:
            os.kill(p, sig)
        except OSError:
            pass


def reap():
    try:
        while os.waitpid(-1, os.WNOHANG)[0]:
            pass
    except ChildProcessError:
        pass


def remove_marker():
    try:
        os.unlink(marker_path)
    except OSError:
        pass


def stop(*_):
    end = time.time() + grace
    send(signal.SIGTERM)
    while tree():
        if time.time() > end:
            send(signal.SIGKILL)
        time.sleep(0.03)
        reap()
    remove_marker()
    os._exit(143)


child = os.fork()
if child == 0:
    try:
        os.execvp(args[0], args)
    except OSError as e:
        sys.stderr.write("%s: %s\n" % (args[0], e.strerror))
        os._exit(127)
signal.signal(signal.SIGTERM, stop)
# renamed into place: whoever waits for the file must not read it while it is still empty
with open(marker_path + ".tmp", "w") as f:
    f.write(str(os.getpid()))
os.replace(marker_path + ".tmp", marker_path)
while True:
    try:
        pid, status = os.wait()
    except InterruptedError:
        continue
    if pid == child:
        break
remove_marker()
os._exit(os.waitstatus_to_exitcode(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
