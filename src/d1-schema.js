const hasColumn = async (db, table, column) => {
  const result = await db.prepare(`PRAGMA table_info(${table})`).all();
  return (result.results || []).some(item => item.name === column);
};

// Safely add a D1 column when multiple Worker requests initialize schema concurrently.
export async function ensureD1Column(db, table, column, definition) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await hasColumn(db, table, column)) return false;
    try {
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
      return true;
    } catch (error) {
      // Another request may have completed the exact same ALTER after our PRAGMA.
      if (await hasColumn(db, table, column)) return false;
      const message = error instanceof Error ? error.message : String(error);
      if (attempt < 2 && /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)) {
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  return false;
}
