const hasColumn = async (db, table, column) => {
  const result = await db.prepare(`PRAGMA table_info(${table})`).all();
  return (result.results || []).some(item => item.name === column);
};

// Safely add a D1 column when multiple Worker requests initialize schema concurrently.
export async function ensureD1Column(db, table, column, definition) {
  if (await hasColumn(db, table, column)) return false;
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
    return true;
  } catch (error) {
    // Another request may have completed the exact same ALTER after our PRAGMA.
    if (await hasColumn(db, table, column)) return false;
    throw error;
  }
}
