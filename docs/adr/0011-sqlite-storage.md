# 0011. One SQLite storage at `durable/pi.sqlite`

Status: proposed (2026-12-13; records the 2026-11-27 SQLite cutover)

**Context.** [0004](0004-jsonl-storage.md) chose one shared JSONL directory at `WORKING_DIR/durable/` for plain-text git diffs in dotfiles. Once `main.jsonl` and its sidecars grew past several hundred MB, JSONL startup replayed the entire journal into the V8 heap and died around 2 GB, and `main.jsonl` exceeded GitHub's 100 MB file limit.

**Decision.** Keep one shared storage directory at `WORKING_DIR/durable/` for all chats, forks and tasks under `owner.lock` (`open(..., "wx")`, never stolen), and store Durable state in SQLite at `WORKING_DIR/durable/pi.sqlite` (`openNodeSqliteStorage`):

- If `pi.sqlite` does not exist and `main.jsonl` does, migrate the JSONL directory into `pi.sqlite` once before taking `owner.lock`, so a crash during migration never leaves a lock file that blocks the next start. Leave the old JSONL files untouched beside `pi.sqlite` as an unopened archive.
- Flush queued interim direct-send callbacks before evaluating final replies: SQLite commits return before that microtask records the direct send, which otherwise sends the same text twice.
- The framework runs no backup job; `durable/pi.sqlite*` stays out of git and workspace operations own backups ([0010](0010-framework-and-workspace.md)).

This supersedes [0004](0004-jsonl-storage.md)'s JSONL format and git-diff backup; its single shared storage and `owner.lock` remain in force.

**Consequences.** Startup reads live rows and current document revisions instead of loading full history into RAM. History on disk is binary (`sqlite3` read-only queries replace `git diff`).

**Rejected.** Keeping JSONL with periodic truncation (drops searchable chat history). One SQLite file per chat (more locks, and no cross-chat tasks).
