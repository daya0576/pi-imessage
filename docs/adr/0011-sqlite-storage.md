# 0011. One SQLite storage at `durable/pi.sqlite`

Status: accepted (2026-12-13; supersedes [0004](0004-jsonl-storage.md))

**Problem.** [0004](0004-jsonl-storage.md) stored all Durable state as JSONL under `WORKING_DIR/durable/` for plain-text git diffs. Once `main.jsonl` (523 MB) and its ~6,400 document sidecars grew large, startup replayed the entire journal into the V8 heap and crashed around 2 GB, and `main.jsonl` exceeded GitHub's 100 MB file limit.

**Decision.**

- **Keep one shared storage directory**: all chats, forks and background tasks still share `WORKING_DIR/durable/` under a single `owner.lock` (`open(..., "wx")`, never stolen).
- **Store state in SQLite (`durable/pi.sqlite`)**: open `WORKING_DIR/durable/pi.sqlite` via `openNodeSqliteStorage` so startup reads only live rows and current document revisions instead of replaying full history into RAM.
- **One-time pre-lock migration**: if `pi.sqlite` is absent and `main.jsonl` exists, migrate JSONL into `pi.sqlite` once *before* acquiring `owner.lock` (so an interrupted migration never leaves a stale lock), and leave the old `*.jsonl` files untouched as an unopened archive.
- **Keep backups in the workspace**: the framework runs no backup job; `durable/pi.sqlite*` is ignored in git and backed up by workspace operations ([0010](0010-framework-and-workspace.md)).

This supersedes [0004](0004-jsonl-storage.md)'s JSONL format and git-diff backup; its single shared storage and `owner.lock` remain in force.

**Consequences.** Startup memory depends on active work rather than total history size. History on disk is binary and inspected read-only with `sqlite3` instead of `git diff`.

**Rejected.** Keeping JSONL with periodic truncation (loses searchable chat history). One SQLite file per chat (more locks, and no cross-chat tasks).
