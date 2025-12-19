const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, 'data.sqlite3');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) return console.error('Failed to open DB', err);
});

db.all('SELECT id, username, name, role FROM users', (err, rows) => {
  if (err) {
    console.error('DB error', err);
    process.exit(1);
  }
  console.log('Users in DB:');
  rows.forEach(r => {
    console.log(`${r.id}. username=${r.username} name=${r.name} role=${r.role}`);
  });
  db.close();
});
