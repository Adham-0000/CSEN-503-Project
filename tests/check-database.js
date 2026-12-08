
const { db, DB_PATH } = require('../src/database');

console.log('\nDatabase location:', DB_PATH);

const tables = db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
).all();

console.log('\nDatabase tables:');

tables.forEach((table, index) => {
  console.log(`${index + 1}. ${table.name}`);
});

console.log('\nTotal tables:', tables.length);

db.close();

