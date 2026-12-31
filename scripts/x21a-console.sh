#!/data/data/com.termux/files/usr/bin/sh
set -eu
umask 077
cd "$HOME/muu"
key=$(od -An -N32 -tx1 /dev/urandom | tr -d ' [:space:]')
[ "${#key}" = 64 ]
printf '%s' "$key" > standby/console-ticket
termux-open-url "http://127.0.0.1:18447/#$key"
