#!/bin/bash
# Keep a lease on strata every 45s so compute's idle GC cannot kill it
# mid-bench. Tokens are appended to a file so we can release them all after.
TOK=/f/qqbot/logs/.bench_lease_tokens
: > "$TOK"
for i in $(seq 1 14); do
  t=$(curl -s -m 5 -X POST http://127.0.0.1:8199/api/lease/strata | sed -n 's/.*"token": "\([a-f0-9]*\)".*/\1/p')
  if [ -n "$t" ]; then echo "$t" >> "$TOK"; fi
  sleep 45
done
