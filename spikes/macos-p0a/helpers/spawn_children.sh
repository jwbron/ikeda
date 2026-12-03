#!/bin/bash
# Run inside srt by the G-0.3 probe. Starts five children that try to outlive the command,
# then exits at once. Each child waits 2 s, writes a survivor file under $W/<survivor-dir-name>, and loops.
# A child killed in time never writes its file. Every child's argv carries the run tag, so
# run.sh can still find leftovers with pkill -f if the mechanism under test misses one.
#
# usage: spawn_children.sh <run-number> <tag> [survivor-dir-name]
set -u
i=$1
tag=$2
sd="$W/${3:-surv}"
S='sleep 2; : > "$1"; while :; do sleep 1; done'

# plain background child
sh -c "$S" "$tag" "$sd/$i-bg" </dev/null >/dev/null 2>&1 &
# nohup child
nohup sh -c "$S" "$tag" "$sd/$i-nohup" </dev/null >/dev/null 2>&1 &
# double fork: the subshell exits, the grandchild is reparented to launchd
( sh -c "$S" "$tag" "$sd/$i-dfork" </dev/null >/dev/null 2>&1 & ) &
# new session: fork, setsid, exec (perl ships with macos, there is no setsid command)
/usr/bin/perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec @ARGV' sh -c "$S" "$tag" "$sd/$i-setsid" </dev/null >/dev/null 2>&1 &
# empty environment
env -i /bin/sh -c "$S" "$tag" "$sd/$i-envi" </dev/null >/dev/null 2>&1 &
exit 0
