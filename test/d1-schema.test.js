import test from "node:test";
import assert from "node:assert/strict";
import { ensureD1Column } from "../src/d1-schema.js";

const mockDb = ({ columns = [], race = false, fail = false, busyOnce = false } = {}) => {
  const present = new Set(columns);
  let alters = 0;
  return {
    present,
    get alters() { return alters; },
    prepare(sql) {
      if (sql.startsWith("PRAGMA table_info(")) {
        return { all: async () => ({ results: [...present].map(name => ({ name })) }) };
      }
      if (sql.startsWith("ALTER TABLE ")) {
        return { run: async () => {
          alters++;
          if (race && alters === 1) {
            present.add("required_minor");
            throw new Error("duplicate column name: required_minor");
          }
          if (fail || (busyOnce && alters === 1)) throw new Error("database is locked");
          const match = sql.match(/ADD COLUMN ([a-z_]+)/);
          present.add(match[1]);
          return { success: true };
        } };
      }
      throw new Error("Unexpected SQL: " + sql);
    }
  };
};

test("adds a missing D1 column", async () => {
  const db = mockDb();
  assert.equal(await ensureD1Column(db, "platform_reserve_balances", "required_minor", "INTEGER NOT NULL DEFAULT 0"), true);
  assert.equal(db.present.has("required_minor"), true);
  assert.equal(db.alters, 1);
});

test("does not alter a column that already exists", async () => {
  const db = mockDb({ columns: ["required_minor"] });
  assert.equal(await ensureD1Column(db, "platform_reserve_balances", "required_minor", "INTEGER NOT NULL DEFAULT 0"), false);
  assert.equal(db.alters, 0);
});

test("treats a concurrent duplicate-column ALTER as success", async () => {
  const db = mockDb({ race: true });
  assert.equal(await ensureD1Column(db, "platform_reserve_balances", "required_minor", "INTEGER NOT NULL DEFAULT 0"), false);
  assert.equal(db.present.has("required_minor"), true);
  assert.equal(db.alters, 1);
});

test("rethrows ALTER failures when the column is still missing", async () => {
  const db = mockDb({ fail: true });
  await assert.rejects(
    ensureD1Column(db, "platform_reserve_balances", "required_minor", "INTEGER NOT NULL DEFAULT 0"),
    /database is locked/
  );
});

test("retries transient D1 write contention", async () => {
  const db = mockDb({ busyOnce: true });
  assert.equal(await ensureD1Column(db, "platform_reserve_balances", "required_minor", "INTEGER NOT NULL DEFAULT 0"), true);
  assert.equal(db.present.has("required_minor"), true);
  assert.equal(db.alters, 2);
});
