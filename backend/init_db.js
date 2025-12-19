const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const dbPath = path.join(__dirname, 'data.sqlite3');

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) return console.error('Failed to open DB', err);
  console.log('Opened DB at', dbPath);
});

const bcrypt = require('bcryptjs');

db.serialize(() => {
  // Recreate users table (drops existing) so seeded passwords are stored as hashes
  db.run('DROP TABLE IF EXISTS supervisor_model_permissions');
  db.run('DROP TABLE IF EXISTS users');
  db.run(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      password TEXT,
      name TEXT,
      role TEXT,
      supervisor_id INTEGER,
      viewer_analyst_id INTEGER
    )
  `);

  db.run(`
    CREATE TABLE supervisor_model_permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supervisor_id INTEGER NOT NULL,
      model_key TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(supervisor_id, model_key)
    )
  `);

  db.run(`
    CREATE TABLE analyst_model_permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      analyst_id INTEGER NOT NULL,
      model_key TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(analyst_id, model_key)
    )
  `);

  const users = [
    { u: 'admin', p: 'admin', n: 'Admin User', r: 'ADMIN' },
    { u: 'analyst', p: 'analyst', n: 'Analyst User', r: 'ANALYST' },
    { u: 'supervisor', p: 'supervisor', n: 'Supervisor User', r: 'SUPERVISOR' },
    { u: 'viewer', p: 'viewer', n: 'Viewer User', r: 'VIEWER' }
  ];

  const stmt = db.prepare('INSERT INTO users (username,password,name,role) VALUES (?,?,?,?)');
  users.forEach(item => {
    const hash = bcrypt.hashSync(item.p, 10);
    stmt.run(item.u, hash, item.n, item.r);
  });
  stmt.finalize();

  console.log('Recreated users table and seeded demo users with hashed passwords.');
});

db.close();
