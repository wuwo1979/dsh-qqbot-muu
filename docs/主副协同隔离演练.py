"""Isolated SQLite teaching exercise. No network, accounts or project databases."""
import hashlib
import sqlite3
from contextlib import ExitStack, closing
from pathlib import Path
from tempfile import TemporaryDirectory


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def ingest(db, rows):
    with db:
        for seq, body in rows:
            old = db.execute("SELECT body FROM events WHERE seq=?", (seq,)).fetchone()
            if old and old[0] != body:
                raise ValueError("conflicting event")
            db.execute("INSERT OR IGNORE INTO events VALUES(?,?)", (seq, body))


def records(db, after=0):
    return db.execute("SELECT seq,body FROM events WHERE seq>? ORDER BY seq", (after,)).fetchall()


def contiguous(db):
    n = 0
    for seq, _ in records(db):
        if seq != n + 1:
            break
        n = seq
    return n


def digest(db):
    return hashlib.sha256(repr(records(db)).encode()).hexdigest()


def batch(first, last, owner):
    return [(i, f"{owner}-sample-{i}") for i in range(first, last + 1)]


def main():
    with TemporaryDirectory(prefix="replica-demo-") as folder, ExitStack() as handles:
        def open_db(name):
            db = handles.enter_context(closing(sqlite3.connect(Path(folder) / name)))
            db.execute("CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,body TEXT NOT NULL)")
            return db

        a, b, c, backup, restored = map(open_db, ("a", "b", "c", "backup", "restored"))
        ingest(c, batch(1, 100, "A"))
        for db in (a, b):
            ingest(db, records(c))
        a.backup(backup)
        ingest(b, batch(101, 150, "B"))
        ingest(c, records(b, 100))
        ingest(c, batch(151, 160, "queue"))
        tail = records(c, 100)
        ingest(a, [row for row in reversed(tail) if row[0] != 132])
        ingest(a, [tail[19]])
        check(contiguous(a) == 131, "skipped gap")
        print("PASS duplicate 120, missing 132, contiguous 131")
        ingest(a, records(c, contiguous(a)))
        check(records(a) == records(c) and contiguous(a) == 160, "A incomplete")
        print("PASS A recovered B and queue through 160")
        try:
            ingest(a, [(161, "rollback"), (120, "conflict")])
        except ValueError:
            check(records(a) == records(c), "conflict rollback")
        else:
            raise RuntimeError("conflict accepted")
        print("PASS conflicting sequence rejected and batch rolled back")
        ingest(a, batch(161, 180, "A"))
        ingest(c, records(a, 160))
        ingest(b, records(c, contiguous(b)))
        check(len({digest(db) for db in (a, b, c)}) == 1 and contiguous(b) == 180, "B incomplete")
        print("PASS A B C match through 180")
        backup.backup(restored)
        check(contiguous(restored) == 100, "snapshot boundary")
        ingest(restored, records(c, 100))
        check(restored.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "integrity")
        check(not restored.execute("PRAGMA foreign_key_check").fetchall(), "foreign keys")
        check(digest(restored) == digest(c) and len(records(restored)) == 180, "restored mismatch")
        print("PASS snapshot 100 + log 80 restored 180, integrity and digest OK")


if __name__ == "__main__":
    main()
