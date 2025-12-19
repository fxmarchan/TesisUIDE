require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(bodyParser.json());

const PORT = process.env.PORT || 3002;
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-for-production';

// Use SQLite for users
const sqlite3 = require('sqlite3').verbose();
const dbPath = path.join(__dirname, 'data.sqlite3');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error('Failed to open DB', err);
});

// Ensure required tables exist (simple migration)
db.serialize(() => {
  db.run('PRAGMA foreign_keys = ON');
  db.run(`
    CREATE TABLE IF NOT EXISTS supervisor_model_permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supervisor_id INTEGER NOT NULL,
      model_key TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(supervisor_id, model_key),
      FOREIGN KEY(supervisor_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS analyst_model_permissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      analyst_id INTEGER NOT NULL,
      model_key TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(analyst_id, model_key),
      FOREIGN KEY(analyst_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Add users.supervisor_id if missing (SQLite doesn't support IF NOT EXISTS for ALTER)
  db.all("PRAGMA table_info(users)", (err, cols) => {
    if (err) return;
    const hasSupervisorId = (cols || []).some(c => String(c.name) === 'supervisor_id');
    if (!hasSupervisorId) {
      db.run('ALTER TABLE users ADD COLUMN supervisor_id INTEGER');
    }

    const hasViewerAnalystId = (cols || []).some(c => String(c.name) === 'viewer_analyst_id');
    if (!hasViewerAnalystId) {
      db.run('ALTER TABLE users ADD COLUMN viewer_analyst_id INTEGER');
    }
  });

  // Viewer can be assigned to multiple analysts.
  // Keep legacy users.viewer_analyst_id for backward compatibility, but prefer this join table.
  db.run(`
    CREATE TABLE IF NOT EXISTS viewer_analyst_permissions (
      viewer_id INTEGER NOT NULL,
      analyst_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(viewer_id, analyst_id),
      FOREIGN KEY(viewer_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(analyst_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_viewer_analyst_permissions_viewer ON viewer_analyst_permissions (viewer_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_viewer_analyst_permissions_analyst ON viewer_analyst_permissions (analyst_id)');
  // Migrate legacy single assignment into the join table (idempotent).
  db.run(
    `INSERT OR IGNORE INTO viewer_analyst_permissions (viewer_id, analyst_id)
     SELECT id, viewer_analyst_id
     FROM users
     WHERE role = 'VIEWER' AND viewer_analyst_id IS NOT NULL`
  );

  db.run(`
    CREATE TABLE IF NOT EXISTS analysis_report (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      analyst_id INTEGER NOT NULL,
      image_url TEXT NOT NULL,
      report_version INTEGER,
      parent_report_id INTEGER,
      conclusions_html TEXT,
      status TEXT NOT NULL DEFAULT 'DRAFT',
      supervisor_observation TEXT,
      observed_at TEXT,
      observed_by INTEGER,
      approved_at TEXT,
      approved_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(analyst_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(parent_report_id) REFERENCES analysis_report(id) ON DELETE SET NULL,
      FOREIGN KEY(observed_by) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY(approved_by) REFERENCES users(id) ON DELETE SET NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_analyst_status ON analysis_report (analyst_id, status)');
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_status ON analysis_report (status)');

  // Add report_version and parent_report_id if missing (SQLite doesn't support IF NOT EXISTS for ALTER)
  db.all("PRAGMA table_info(analysis_report)", (err, cols) => {
    if (err) return;
    const hasVersion = (cols || []).some(c => String(c.name) === 'report_version');
    const hasParent = (cols || []).some(c => String(c.name) === 'parent_report_id');

    const pending = [];
    if (!hasVersion) pending.push("ALTER TABLE analysis_report ADD COLUMN report_version INTEGER");
    if (!hasParent) pending.push("ALTER TABLE analysis_report ADD COLUMN parent_report_id INTEGER");

    function finalizeIndexesAndBackfill(){
      // Backfill default version = 1 for existing rows.
      db.run("UPDATE analysis_report SET report_version = COALESCE(report_version, 1) WHERE report_version IS NULL");
      // Indexes that depend on the newly added columns.
      db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_analyst_image_version ON analysis_report (analyst_id, image_url, report_version)');
      db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_parent ON analysis_report (parent_report_id)');
    }

    if (!pending.length) {
      finalizeIndexesAndBackfill();
      return;
    }

    // Run ALTERs sequentially.
    (function runNext(){
      const sql = pending.shift();
      if (!sql) return finalizeIndexesAndBackfill();
      db.run(sql, () => runNext());
    })();
  });

  // Per-image conclusions for a report
  db.run(`
    CREATE TABLE IF NOT EXISTS analysis_report_image (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER NOT NULL,
      model_type TEXT NOT NULL,
      image_ref TEXT NOT NULL,
      analyst_conclusion TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(report_id, model_type, image_ref),
      FOREIGN KEY(report_id) REFERENCES analysis_report(id) ON DELETE CASCADE
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_image_report ON analysis_report_image (report_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_image_report_model ON analysis_report_image (report_id, model_type)');

  // Prepared for supervisor observations (not yet used by UI)
  db.run(`
    CREATE TABLE IF NOT EXISTS analysis_report_observation (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER NOT NULL,
      report_image_id INTEGER,
      supervisor_id INTEGER NOT NULL,
      observation TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(report_id) REFERENCES analysis_report(id) ON DELETE CASCADE,
      FOREIGN KEY(report_image_id) REFERENCES analysis_report_image(id) ON DELETE CASCADE,
      FOREIGN KEY(supervisor_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_observation_report ON analysis_report_observation (report_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_observation_image ON analysis_report_observation (report_image_id)');

  // Optional but recommended: audit history for report actions
  db.run(`
    CREATE TABLE IF NOT EXISTS analysis_report_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      actor_id INTEGER NOT NULL,
      comment TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(report_id) REFERENCES analysis_report(id) ON DELETE CASCADE,
      FOREIGN KEY(actor_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_analysis_report_history_report ON analysis_report_history (report_id, created_at)');
});

const REPORT_STATUSES = new Set(['DRAFT', 'IN_REVIEW', 'OBSERVED', 'APPROVED']);
function normalizeStatus(s) {
  const v = String(s || '').trim().toUpperCase();
  return REPORT_STATUSES.has(v) ? v : null;
}

function canAnalystEditStatus(status) {
  return status === 'DRAFT' || status === 'OBSERVED';
}

const REPORT_IMAGE_MODEL_TYPES = new Set(['DECISION_TREE', 'NN', 'RF', 'XGBOOST']);
function normalizeModelType(s) {
  const v = String(s || '').trim().toUpperCase();
  return REPORT_IMAGE_MODEL_TYPES.has(v) ? v : null;
}

function folderFromModelType(modelType) {
  const mt = normalizeModelType(modelType);
  if (mt === 'DECISION_TREE') return 'ArbolesDecision';
  if (mt === 'NN') return 'REDES NEURONALES';
  if (mt === 'RF') return 'RandomForest';
  if (mt === 'XGBOOST') return 'XGBOOST';
  return null;
}

function labelFromModelType(modelType) {
  const mt = normalizeModelType(modelType);
  if (mt === 'DECISION_TREE') return 'Árboles de Decisión';
  if (mt === 'NN') return 'Redes Neuronales';
  if (mt === 'RF') return 'Random Forest';
  if (mt === 'XGBOOST') return 'XGBoost';
  return null;
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function logReportHistory(reportId, actorId, action, comment) {
  const rid = Number(reportId);
  const aid = Number(actorId);
  const act = String(action || '').trim();
  const c = typeof comment === 'string' ? comment : null;
  if (!rid || !aid || !act) return;
  db.run(
    'INSERT INTO analysis_report_history (report_id, action, actor_id, comment, created_at) VALUES (?, ?, ?, ?, datetime(\'now\'))',
    [rid, act, aid, c]
  );
}

function dbGetAsync(sql, params) {
  return new Promise((resolve, reject) => {
    db.get(sql, params || [], (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function dbAllAsync(sql, params) {
  return new Promise((resolve, reject) => {
    db.all(sql, params || [], (err, rows) => {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

function dbRunAsync(sql, params) {
  return new Promise((resolve, reject) => {
    db.run(sql, params || [], function (err) {
      if (err) return reject(err);
      resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function mimeFromExt(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === '.png') return 'image/png';
  if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
  if (e === '.gif') return 'image/gif';
  if (e === '.webp') return 'image/webp';
  if (e === '.svg') return 'image/svg+xml';
  return 'application/octet-stream';
}

function safeJoinImagePath(modelType, imageRef) {
  const folder = folderFromModelType(modelType);
  if (!folder) return null;
  const baseDir = path.join(__dirname, '..', 'Images', folder);
  const ref = String(imageRef || '');
  // Prevent path traversal: only allow basename.
  const file = path.basename(ref);
  const abs = path.join(baseDir, file);
  const normalizedBase = path.normalize(baseDir + path.sep);
  const normalizedAbs = path.normalize(abs);
  if (!normalizedAbs.startsWith(normalizedBase)) return null;
  return normalizedAbs;
}

const MODEL_CATALOG = [
  { key: 'random_forest', label: 'Random Forest' },
  { key: 'xgboost', label: 'XGBoost' },
  { key: 'neural_networks', label: 'Redes Neuronales' },
  { key: 'decision_tree', label: 'Árboles de Decisión' }
];
const ALLOWED_MODEL_KEYS = new Set(MODEL_CATALOG.map(m => m.key));

const MODEL_IMAGES_DIR = path.join(__dirname, '..', 'Images');
const MODEL_KEY_TO_FOLDER = {
  random_forest: 'RandomForest',
  xgboost: 'XGBOOST',
  neural_networks: 'REDES NEURONALES',
  decision_tree: 'ArbolesDecision'
};

const MODEL_SCRIPTS_DIR = path.join(__dirname, '..', 'scripts');
const MODEL_KEY_TO_SCRIPT = {
  random_forest: 'RandomForest.py',
  xgboost: 'XGBOOST.py',
  neural_networks: 'REDES NEURONALES.py',
  decision_tree: 'ArbolesDecision.py'
};

function isImageFile(filename) {
  const ext = String(path.extname(filename) || '').toLowerCase();
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext);
}

function normalizeModelKeys(input) {
  const arr = Array.isArray(input) ? input : [];
  const keys = arr
    .map(x => String(x || '').trim())
    .filter(Boolean);
  // de-duplicate while preserving order
  const seen = new Set();
  const out = [];
  for (const k of keys) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function generateToken(user) {
  const payload = { id: user.id, name: user.name, role: user.role };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '2h' });
}

app.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  db.get('SELECT id, username, name, role, password as hash FROM users WHERE username = ?', [username], (err, user) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!user) return res.status(401).json({ error: 'Credenciales inválidas' });
    const bcrypt = require('bcryptjs');
    const match = bcrypt.compareSync(password, user.hash || '');
    if (!match) return res.status(401).json({ error: 'Credenciales inválidas' });
    // remove hash before returning
    delete user.hash;
    const token = generateToken(user);
    return res.json({ token, user });
  });
});

const { authenticateJWT, roleGuard } = require('./middleware/auth');

// Sample endpoints
app.get('/cases', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const sample = [
    { id: 'C-1001', date: '2025-11-01', channel: 'web', score: 0.92, status: 'OPEN' },
    { id: 'C-1002', date: '2025-11-02', channel: 'mobile', score: 0.45, status: 'REVIEW' }
  ];
  res.json({ cases: sample });
});

// Analyst: get authorized models for the logged-in analyst
app.get('/analyst/models', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  db.all(
    'SELECT model_key FROM analyst_model_permissions WHERE analyst_id = ? ORDER BY model_key',
    [analystId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      const modelKeys = (rows || []).map(r => r.model_key);
      res.json({ analystId, modelKeys, modelCatalog: MODEL_CATALOG });
    }
  );
});

// Analyst: list images for an authorized model
app.get('/analyst/models/:modelKey/images', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  const modelKey = String(req.params.modelKey || '').trim();
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  if (!ALLOWED_MODEL_KEYS.has(modelKey)) return res.status(400).json({ error: 'Invalid model_key' });

  db.get(
    'SELECT 1 as ok FROM analyst_model_permissions WHERE analyst_id = ? AND model_key = ? LIMIT 1',
    [analystId, modelKey],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(403).json({ error: 'No autorizado para este modelo' });

      const folder = MODEL_KEY_TO_FOLDER[modelKey];
      if (!folder) return res.status(500).json({ error: 'Folder mapping missing' });

      const absDir = path.join(MODEL_IMAGES_DIR, folder);
      fs.readdir(absDir, (e, files) => {
        if (e) return res.status(500).json({ error: 'No se pudo leer carpeta de imágenes' });
        const imageFiles = (files || []).filter(isImageFile);
        const images = imageFiles.map(name => ({
          name,
          url: '/Images/' + encodeURIComponent(folder) + '/' + encodeURIComponent(name)
        }));
        res.json({ modelKey, folder, images });
      });
    }
  );
});

app.get('/metrics', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  res.json({ opened: 12, in_review: 5, closed: 48 });
});

// Supervisor: get authorized models for the logged-in supervisor
app.get('/supervisor/models', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  db.all(
    'SELECT model_key FROM supervisor_model_permissions WHERE supervisor_id = ? ORDER BY model_key',
    [supervisorId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      const modelKeys = (rows || []).map(r => r.model_key);
      res.json({ supervisorId, modelKeys, modelCatalog: MODEL_CATALOG });
    }
  );
});

// Supervisor: list images for an authorized model
app.get('/supervisor/models/:modelKey/images', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const modelKey = String(req.params.modelKey || '').trim();
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!ALLOWED_MODEL_KEYS.has(modelKey)) return res.status(400).json({ error: 'Invalid model_key' });

  db.get(
    'SELECT 1 as ok FROM supervisor_model_permissions WHERE supervisor_id = ? AND model_key = ? LIMIT 1',
    [supervisorId, modelKey],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(403).json({ error: 'No autorizado para este modelo' });

      const folder = MODEL_KEY_TO_FOLDER[modelKey];
      if (!folder) return res.status(500).json({ error: 'Folder mapping missing' });

      const absDir = path.join(MODEL_IMAGES_DIR, folder);
      fs.readdir(absDir, (e, files) => {
        if (e) return res.status(500).json({ error: 'No se pudo leer carpeta de imágenes' });
        const imageFiles = (files || []).filter(isImageFile);

        // Build URLs served by express.static('/Images', ...)
        const images = imageFiles.map(name => ({
          name,
          url: '/Images/' + encodeURIComponent(folder) + '/' + encodeURIComponent(name)
        }));
        res.json({ modelKey, folder, images });
      });
    }
  );
});

// Supervisor: get script (.py) for an authorized model
app.get('/supervisor/models/:modelKey/script', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const modelKey = String(req.params.modelKey || '').trim();
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!ALLOWED_MODEL_KEYS.has(modelKey)) return res.status(400).json({ error: 'Invalid model_key' });

  db.get(
    'SELECT 1 as ok FROM supervisor_model_permissions WHERE supervisor_id = ? AND model_key = ? LIMIT 1',
    [supervisorId, modelKey],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(403).json({ error: 'No autorizado para este modelo' });

      const filename = MODEL_KEY_TO_SCRIPT[modelKey];
      if (!filename) return res.status(404).json({ error: 'No hay script disponible para este modelo' });

      const absPath = path.join(MODEL_SCRIPTS_DIR, filename);
      fs.readFile(absPath, 'utf8', (e, content) => {
        if (e) return res.status(500).json({ error: 'No se pudo leer el script' });
        res.json({ modelKey, filename, language: 'python', content });
      });
    }
  );
});

// =====================================================
// Supervisor: Review workflow for analysis reports
// =====================================================

function clampInt(n, min, max, fallback) {
  const x = Number(n);
  if (!Number.isFinite(x)) return fallback;
  const i = Math.trunc(x);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

// Supervisor: list reports by status (IN_REVIEW or APPROVED)
app.get('/supervisor/reports', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });

  const statusRaw = String(req.query.status || 'IN_REVIEW').trim().toUpperCase();
  if (statusRaw !== 'IN_REVIEW' && statusRaw !== 'APPROVED') {
    return res.status(400).json({ error: 'status inválido (use IN_REVIEW o APPROVED)' });
  }

  const page = clampInt(req.query.page, 1, 10_000, 1);
  const pageSize = clampInt(req.query.pageSize, 1, 100, 10);
  const offset = (page - 1) * pageSize;

  const orderBy = statusRaw === 'APPROVED' ? 'ar.approved_at DESC, ar.updated_at DESC' : 'ar.updated_at DESC';

  db.get(
    `SELECT COUNT(1) as total
     FROM analysis_report ar
     WHERE ar.status = ?`,
    [statusRaw],
    (cErr, countRow) => {
      if (cErr) return res.status(500).json({ error: 'DB error' });
      const total = (countRow && countRow.total) ? Number(countRow.total) : 0;

      db.all(
        `SELECT
           ar.id,
           ar.analyst_id,
           u.name as analyst_name,
           ar.status,
           ar.updated_at as submitted_at,
           ar.created_at,
           ar.approved_at,
           ar.approved_by,
           ar.observed_at,
           ar.observed_by,
           ari.model_type as thumb_model_type,
           ari.image_ref as thumb_image_ref
         FROM analysis_report ar
         JOIN users u ON u.id = ar.analyst_id
         LEFT JOIN analysis_report_image ari
           ON ari.report_id = ar.id
          AND ari.id = (
            SELECT id FROM analysis_report_image
            WHERE report_id = ar.id
            ORDER BY model_type, image_ref
            LIMIT 1
          )
         WHERE ar.status = ?
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
        [statusRaw, pageSize, offset],
        (err, rows) => {
          if (err) return res.status(500).json({ error: 'DB error' });
          const out = (rows || []).map(r => {
            const folder = folderFromModelType(r.thumb_model_type);
            const thumbnailUrl = (folder && r.thumb_image_ref)
              ? '/Images/' + encodeURIComponent(folder) + '/' + encodeURIComponent(String(r.thumb_image_ref))
              : null;
            return {
              id: r.id,
              analyst_id: r.analyst_id,
              analyst_name: r.analyst_name,
              status: r.status,
              submitted_at: r.submitted_at,
              created_at: r.created_at,
              approved_at: r.approved_at,
              observed_at: r.observed_at,
              thumbnail_url: thumbnailUrl
            };
          });
          res.json({ status: statusRaw, page, pageSize, total, reports: out });
        }
      );
    }
  );
});

// Supervisor: full report context for review (report + images + observations + history)
app.get('/supervisor/reports/:id', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  db.get(
    `SELECT
       ar.id,
       ar.analyst_id,
       u.name as analyst_name,
       ar.status,
       ar.updated_at as submitted_at,
       ar.created_at,
       ar.updated_at,
       ar.supervisor_observation,
       ar.observed_at,
       ar.observed_by,
       ar.approved_at,
       ar.approved_by
     FROM analysis_report ar
     JOIN users u ON u.id = ar.analyst_id
     WHERE ar.id = ?`,
    [id],
    (err, reportRow) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!reportRow) return res.status(404).json({ error: 'Report not found' });

      db.all(
        `SELECT id, report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at
         FROM analysis_report_image
         WHERE report_id = ?
         ORDER BY model_type, image_ref`,
        [id],
        (iErr, imagesRows) => {
          if (iErr) return res.status(500).json({ error: 'DB error' });
          const images = (imagesRows || [])
            .filter(r => stripHtmlToText(r.analyst_conclusion).length > 0)
            .map(r => {
            const folder = folderFromModelType(r.model_type);
            const imageUrl = folder
              ? '/Images/' + encodeURIComponent(folder) + '/' + encodeURIComponent(String(r.image_ref || ''))
              : null;
            return {
              ...r,
              model_label: labelFromModelType(r.model_type),
              image_url: imageUrl
            };
          });

          db.all(
            `SELECT o.id, o.report_id, o.report_image_id, o.supervisor_id, u.name as supervisor_name, o.observation, o.created_at
             FROM analysis_report_observation o
             JOIN users u ON u.id = o.supervisor_id
             WHERE o.report_id = ?
             ORDER BY o.created_at ASC`,
            [id],
            (oErr, obsRows) => {
              if (oErr) return res.status(500).json({ error: 'DB error' });

              db.all(
                `SELECT id, report_id, action, actor_id, comment, created_at
                 FROM analysis_report_history
                 WHERE report_id = ?
                 ORDER BY created_at ASC`,
                [id],
                (hErr, historyRows) => {
                  if (hErr) return res.status(500).json({ error: 'DB error' });
                  res.json({ report: reportRow, images, observations: obsRows || [], history: historyRows || [] });
                }
              );
            }
          );
        }
      );
    }
  );
});

// Supervisor: approve report (IN_REVIEW -> APPROVED)
app.post('/supervisor/reports/:id/approve', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  db.get('SELECT id, status FROM analysis_report WHERE id = ?', [id], (err, row) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!row) return res.status(404).json({ error: 'Report not found' });
    const status = String(row.status || '');
    if (status !== 'IN_REVIEW') return res.status(403).json({ error: 'Solo se puede aprobar un reporte en IN_REVIEW' });

    db.all(
      'SELECT analyst_conclusion FROM analysis_report_image WHERE report_id = ?',
      [id],
      (lErr, list) => {
        if (lErr) return res.status(500).json({ error: 'DB error' });
        const hasAny = (list || []).some(r => stripHtmlToText(r.analyst_conclusion).length > 0);
        if (!hasAny) return res.status(400).json({ error: 'No se puede aprobar un reporte sin conclusiones' });

        db.run(
          `UPDATE analysis_report
           SET status = 'APPROVED', approved_at = datetime('now'), approved_by = ?, updated_at = datetime('now')
           WHERE id = ?`,
          [supervisorId, id],
          (uErr) => {
            if (uErr) return res.status(500).json({ error: 'DB error' });
            logReportHistory(id, supervisorId, 'APPROVED', null);
            res.json({ ok: true });
          }
        );
      }
    );
  });
});

// Supervisor: add observation (IN_REVIEW -> OBSERVED)
app.post('/supervisor/reports/:id/observe', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  const body = req.body || {};
  const observation = typeof body.observation === 'string' ? body.observation.trim() : '';
  const reportImageId = body.reportImageId ? Number(body.reportImageId) : null;
  if (!observation) return res.status(400).json({ error: 'observation requerido' });
  if (observation.length > 5000) return res.status(413).json({ error: 'La observación es demasiado larga' });

  db.get('SELECT id, status FROM analysis_report WHERE id = ?', [id], (err, row) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!row) return res.status(404).json({ error: 'Report not found' });
    const status = String(row.status || '');
    if (status !== 'IN_REVIEW') return res.status(403).json({ error: 'Solo se puede observar un reporte en IN_REVIEW' });

    const afterInsert = () => {
      db.run(
        `UPDATE analysis_report
         SET status = 'OBSERVED', supervisor_observation = ?, observed_at = datetime('now'), observed_by = ?, updated_at = datetime('now')
         WHERE id = ?`,
        [observation, supervisorId, id],
        (uErr) => {
          if (uErr) return res.status(500).json({ error: 'DB error' });
          logReportHistory(id, supervisorId, 'OBSERVED', observation);
          res.json({ ok: true });
        }
      );
    };

    if (reportImageId) {
      db.get(
        'SELECT id FROM analysis_report_image WHERE id = ? AND report_id = ?',
        [reportImageId, id],
        (vErr, vRow) => {
          if (vErr) return res.status(500).json({ error: 'DB error' });
          if (!vRow) return res.status(400).json({ error: 'reportImageId inválido para este reporte' });
          db.run(
            `INSERT INTO analysis_report_observation (report_id, report_image_id, supervisor_id, observation, created_at)
             VALUES (?, ?, ?, ?, datetime('now'))`,
            [id, reportImageId, supervisorId, observation],
            (iErr) => {
              if (iErr) return res.status(500).json({ error: 'DB error' });
              afterInsert();
            }
          );
        }
      );
      return;
    }

    db.run(
      `INSERT INTO analysis_report_observation (report_id, report_image_id, supervisor_id, observation, created_at)
       VALUES (?, NULL, ?, ?, datetime('now'))`,
      [id, supervisorId, observation],
      (iErr) => {
        if (iErr) return res.status(500).json({ error: 'DB error' });
        afterInsert();
      }
    );
  });
});

// Supervisor: update script (.py) for an authorized model
app.put('/supervisor/models/:modelKey/script', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const modelKey = String(req.params.modelKey || '').trim();
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!ALLOWED_MODEL_KEYS.has(modelKey)) return res.status(400).json({ error: 'Invalid model_key' });

  const body = req.body || {};
  const content = (typeof body.content === 'string') ? body.content : null;
  if (content === null) return res.status(400).json({ error: 'content requerido (string)' });
  if (content.length > 800_000) return res.status(413).json({ error: 'El contenido es demasiado grande' });

  db.get(
    'SELECT 1 as ok FROM supervisor_model_permissions WHERE supervisor_id = ? AND model_key = ? LIMIT 1',
    [supervisorId, modelKey],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(403).json({ error: 'No autorizado para este modelo' });

      const filename = MODEL_KEY_TO_SCRIPT[modelKey];
      if (!filename) return res.status(404).json({ error: 'No hay script disponible para este modelo' });

      const absPath = path.join(MODEL_SCRIPTS_DIR, filename);
      fs.writeFile(absPath, content, { encoding: 'utf8' }, (e) => {
        if (e) return res.status(500).json({ error: 'No se pudo guardar el script' });
        res.json({ ok: true, modelKey, filename });
      });
    }
  );
});
// Supervisor-only: get authorized models for the current supervisor

app.get('/reports', authenticateJWT, roleGuard(['VIEWER','ADMIN']), (req, res) => {
  res.json({ total: 65, approved_pct: 72, rejected_pct: 28 });
});

// =====================================================
// Viewer: Read-only report browser + PDF export
// Roles:
//  - ANALYST: can view own reports
//  - SUPERVISOR: can view all reports
// =====================================================

function normalizeStatusForViewer(s) {
  if (!s) return null;
  return normalizeStatus(s);
}

async function getViewerAssignedAnalystId(viewerUserId) {
  const ids = await getViewerAssignedAnalystIds(viewerUserId);
  return ids.length ? ids[0] : null;
}

async function getViewerAssignedAnalystIds(viewerUserId) {
  const viewerId = Number(viewerUserId);
  if (!viewerId) return [];

  // Prefer join table.
  const rows = await dbAllAsync(
    `SELECT analyst_id
     FROM viewer_analyst_permissions
     WHERE viewer_id = ?
     ORDER BY analyst_id ASC`,
    [viewerId]
  );

  const ids = (rows || [])
    .map(r => Number(r.analyst_id))
    .filter(n => Number.isFinite(n) && n > 0);

  if (ids.length) return ids;

  // Backward-compatible fallback.
  const row = await dbGetAsync(
    "SELECT viewer_analyst_id FROM users WHERE id = ? AND role = 'VIEWER'",
    [viewerId]
  );
  const v = row && row.viewer_analyst_id ? Number(row.viewer_analyst_id) : null;
  return v ? [v] : [];
}

async function setViewerAssignedAnalystIds(viewerUserId, analystIds) {
  const viewerId = Number(viewerUserId);
  if (!viewerId) return;
  const ids = Array.from(
    new Set((analystIds || []).map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0))
  );

  await dbRunAsync('DELETE FROM viewer_analyst_permissions WHERE viewer_id = ?', [viewerId]);
  for (const aid of ids) {
    await dbRunAsync(
      'INSERT OR IGNORE INTO viewer_analyst_permissions (viewer_id, analyst_id) VALUES (?, ?)',
      [viewerId, aid]
    );
  }
}

// List analysts for viewer filters
app.get('/viewer/analysts', authenticateJWT, roleGuard(['SUPERVISOR', 'VIEWER']), async (req, res) => {
  const userId = req.user && req.user.id;
  const role = req.user && req.user.role;
  if (!userId) return res.status(401).json({ error: 'No autenticado' });

  try {
    if (role === 'SUPERVISOR') {
      const rows = await dbAllAsync(
        "SELECT id, name FROM users WHERE role = 'ANALYST' ORDER BY name ASC",
        []
      );
      return res.json({ analysts: rows || [] });
    }

    // VIEWER: only analysts assigned to this viewer
    const ids = await getViewerAssignedAnalystIds(userId);
    if (!ids.length) return res.json({ analysts: [] });
    const placeholders = ids.map(() => '?').join(',');
    const rows = await dbAllAsync(
      `SELECT id, name FROM users WHERE role = 'ANALYST' AND id IN (${placeholders}) ORDER BY name ASC`,
      ids
    );
    return res.json({ analysts: rows || [] });
  } catch (_e) {
    return res.status(500).json({ error: 'DB error' });
  }
});

// List reports with filters
app.get('/viewer/reports', authenticateJWT, roleGuard(['ANALYST', 'SUPERVISOR', 'VIEWER']), async (req, res) => {
  const userId = req.user && req.user.id;
  const role = req.user && req.user.role;
  if (!userId) return res.status(401).json({ error: 'No autenticado' });

  const status = normalizeStatusForViewer(req.query && req.query.status ? String(req.query.status) : null);
  if (req.query && req.query.status && !status) return res.status(400).json({ error: 'Invalid status' });

  const analystIdParam = (req.query && req.query.analystId) ? Number(req.query.analystId) : null;
  const analystIdFilter = Number.isFinite(analystIdParam) && analystIdParam > 0 ? analystIdParam : null;

  const where = [];
  const params = [];
  if (role === 'ANALYST') {
    where.push('ar.analyst_id = ?');
    params.push(userId);
  }
  if (role === 'SUPERVISOR' && analystIdFilter) {
    where.push('ar.analyst_id = ?');
    params.push(analystIdFilter);
  }
  if (role === 'VIEWER') {
    let assignedIds = [];
    try { assignedIds = await getViewerAssignedAnalystIds(userId); } catch (_e) { assignedIds = []; }
    if (!assignedIds.length) return res.status(403).json({ error: 'VIEWER sin analista asignado' });

    // Viewer can only see approved reports for assigned analysts.
    if (analystIdFilter) {
      if (!assignedIds.includes(analystIdFilter)) return res.status(403).json({ error: 'No autorizado' });
      where.push('ar.analyst_id = ?');
      params.push(analystIdFilter);
    } else {
      const placeholders = assignedIds.map(() => '?').join(',');
      where.push(`ar.analyst_id IN (${placeholders})`);
      params.push(...assignedIds);
    }
    where.push("ar.status = 'APPROVED'");
  } else {
    if (status) {
      where.push('ar.status = ?');
      params.push(status);
    }
  }

  const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  db.all(
    `SELECT
       ar.id,
       ar.analyst_id,
       ua.name as analyst_name,
       ar.report_version,
       ar.status,
       ar.created_at,
       ar.approved_at,
       ar.approved_by,
       us.name as supervisor_name
     FROM analysis_report ar
     JOIN users ua ON ua.id = ar.analyst_id
     LEFT JOIN users us ON us.id = ar.approved_by
     ${whereSql}
     ORDER BY datetime(ar.updated_at) DESC, ar.id DESC`,
    params,
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      res.json({ reports: rows || [] });
    }
  );
});

// Get full report context (read-only)
app.get('/viewer/reports/:id', authenticateJWT, roleGuard(['ANALYST', 'SUPERVISOR', 'VIEWER']), async (req, res) => {
  const userId = req.user && req.user.id;
  const role = req.user && req.user.role;
  const id = Number(req.params.id);
  if (!userId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  const baseSql = `SELECT
      ar.*,
      ua.name as analyst_name,
      us.name as supervisor_name
    FROM analysis_report ar
    JOIN users ua ON ua.id = ar.analyst_id
    LEFT JOIN users us ON us.id = ar.approved_by
    WHERE ar.id = ?`;

  db.get(baseSql, [id], async (err, reportRow) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!reportRow) return res.status(404).json({ error: 'Report not found' });
    if (role === 'ANALYST' && Number(reportRow.analyst_id) !== Number(userId)) {
      return res.status(403).json({ error: 'No autorizado' });
    }
    if (role === 'VIEWER') {
      let assignedIds = [];
      try { assignedIds = await getViewerAssignedAnalystIds(userId); } catch (_e) { assignedIds = []; }
      if (!assignedIds.length) return res.status(403).json({ error: 'VIEWER sin analista asignado' });
      if (String(reportRow.status || '') !== 'APPROVED') return res.status(403).json({ error: 'No autorizado' });
      if (!assignedIds.includes(Number(reportRow.analyst_id))) return res.status(403).json({ error: 'No autorizado' });
    }

    db.all(
      `SELECT id, report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at
       FROM analysis_report_image
       WHERE report_id = ?
       ORDER BY model_type, image_ref`,
      [id],
      (iErr, imagesRows) => {
        if (iErr) return res.status(500).json({ error: 'DB error' });
        const images = (imagesRows || []).map(r => {
          const folder = folderFromModelType(r.model_type);
          const imageUrl = folder
            ? '/Images/' + encodeURIComponent(folder) + '/' + encodeURIComponent(String(r.image_ref || ''))
            : null;
          return {
            ...r,
            model_label: labelFromModelType(r.model_type),
            image_url: imageUrl
          };
        });

        db.all(
          `SELECT o.id, o.report_id, o.report_image_id, o.supervisor_id, u.name as supervisor_name, o.observation, o.created_at
           FROM analysis_report_observation o
           JOIN users u ON u.id = o.supervisor_id
           WHERE o.report_id = ?
           ORDER BY o.created_at ASC`,
          [id],
          (oErr, obsRows) => {
            if (oErr) return res.status(500).json({ error: 'DB error' });

            db.all(
              `SELECT id, report_id, action, actor_id, comment, created_at
               FROM analysis_report_history
               WHERE report_id = ?
               ORDER BY created_at ASC`,
              [id],
              (hErr, historyRows) => {
                if (hErr) return res.status(500).json({ error: 'DB error' });
                res.json({ report: reportRow, images, observations: obsRows || [], history: historyRows || [] });
              }
            );
          }
        );
      }
    );
  });
});

// Optional delete: only DRAFT or OBSERVED
app.delete('/viewer/reports/:id', authenticateJWT, roleGuard(['ANALYST', 'SUPERVISOR', 'VIEWER']), (req, res) => {
  const userId = req.user && req.user.id;
  const role = req.user && req.user.role;
  const id = Number(req.params.id);
  if (!userId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  if (role === 'VIEWER') return res.status(403).json({ error: 'VIEWER no puede eliminar reportes' });

  db.get(
    'SELECT id, analyst_id, status FROM analysis_report WHERE id = ?',
    [id],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      if (role === 'ANALYST' && Number(row.analyst_id) !== Number(userId)) {
        return res.status(403).json({ error: 'No autorizado' });
      }
      const status = String(row.status || '');
      if (!(status === 'DRAFT' || status === 'OBSERVED')) {
        return res.status(403).json({ error: 'Solo se puede eliminar en DRAFT u OBSERVED' });
      }

      db.run('DELETE FROM analysis_report WHERE id = ?', [id], (dErr) => {
        if (dErr) return res.status(500).json({ error: 'DB error' });
        res.json({ ok: true });
      });
    }
  );
});

// Server-side PDF export for APPROVED reports only
app.get('/viewer/reports/:id/pdf', authenticateJWT, roleGuard(['ANALYST', 'SUPERVISOR', 'VIEWER']), async (req, res) => {
  const userId = req.user && req.user.id;
  const role = req.user && req.user.role;
  const id = Number(req.params.id);
  if (!userId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  try {
    const report = await dbGetAsync(
      `SELECT
         ar.*,
         ua.name as analyst_name,
         us.name as supervisor_name
       FROM analysis_report ar
       JOIN users ua ON ua.id = ar.analyst_id
       LEFT JOIN users us ON us.id = ar.approved_by
       WHERE ar.id = ?`,
      [id]
    );
    if (!report) return res.status(404).json({ error: 'Report not found' });
    if (role === 'ANALYST' && Number(report.analyst_id) !== Number(userId)) {
      return res.status(403).json({ error: 'No autorizado' });
    }
    if (role === 'VIEWER') {
      let assignedIds = [];
      try { assignedIds = await getViewerAssignedAnalystIds(userId); } catch (_e) { assignedIds = []; }
      if (!assignedIds.length) return res.status(403).json({ error: 'VIEWER sin analista asignado' });
      if (!assignedIds.includes(Number(report.analyst_id))) return res.status(403).json({ error: 'No autorizado' });
    }
    if (String(report.status || '') !== 'APPROVED') {
      return res.status(403).json({ error: 'Solo se puede exportar a PDF cuando el reporte está APPROVED' });
    }

    const images = await dbAllAsync(
      `SELECT id, report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at
       FROM analysis_report_image
       WHERE report_id = ?
       ORDER BY model_type, image_ref`,
      [id]
    );

    const observations = await dbAllAsync(
      `SELECT o.id, o.report_id, o.report_image_id, o.supervisor_id, u.name as supervisor_name, o.observation, o.created_at
       FROM analysis_report_observation o
       JOIN users u ON u.id = o.supervisor_id
       WHERE o.report_id = ?
       ORDER BY o.created_at ASC`,
      [id]
    );

    const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const version = (typeof report.report_version === 'number' && report.report_version > 0) ? report.report_version : 1;

    const imageSections = [];
    for (const img of images) {
      const modelLabel = labelFromModelType(img.model_type);
      const absPath = safeJoinImagePath(img.model_type, img.image_ref);
      let dataUri = null;
      try {
        if (absPath && fs.existsSync(absPath)) {
          const buf = fs.readFileSync(absPath);
          dataUri = `data:${mimeFromExt(path.extname(absPath))};base64,${buf.toString('base64')}`;
        }
      } catch (_e) {
        dataUri = null;
      }

      const obsForImage = observations.filter(o => {
        const rid = o.report_image_id ? Number(o.report_image_id) : null;
        return rid === null || rid === Number(img.id);
      });

      const obsHtml = obsForImage.length
        ? `<ul class="obs">${obsForImage.map(o => {
            const when = String(o.created_at || '').replace('T', ' ').slice(0, 19);
            return `<li><div class="obs-meta">${escapeHtml(o.supervisor_name)} · ${escapeHtml(when)}</div><div class="obs-text">${escapeHtml(o.observation)}</div></li>`;
          }).join('')}</ul>`
        : `<div class="muted">Sin observaciones.</div>`;

      imageSections.push(`
        <section class="section">
          <h2 class="h2">${escapeHtml(modelLabel)} — ${escapeHtml(img.image_ref)}</h2>
          ${dataUri ? `<img class="img" src="${dataUri}" alt="${escapeHtml(img.image_ref)}" />` : `<div class="muted">Imagen no disponible.</div>`}
          <h3 class="h3">Conclusión del analista</h3>
          <div class="conclusion">${img.analyst_conclusion || '<div class="muted">(Sin conclusión)</div>'}</div>
          <h3 class="h3">Observaciones del supervisor</h3>
          ${obsHtml}
        </section>
      `);
    }

    const html = `
      <!doctype html>
      <html lang="es">
      <head>
        <meta charset="utf-8" />
        <style>
          body { font-family: Arial, sans-serif; color: #111; font-size: 12px; }
          .cover { border-bottom: 2px solid #111; padding-bottom: 10px; margin-bottom: 18px; }
          .title { font-size: 20px; font-weight: 700; margin: 0 0 6px 0; }
          .meta { margin: 0; color: #333; }
          .badge { display: inline-block; padding: 2px 8px; border: 1px solid #111; border-radius: 999px; font-size: 11px; }
          .section { page-break-inside: avoid; margin: 18px 0 22px 0; }
          .h2 { font-size: 15px; margin: 0 0 10px 0; }
          .h3 { font-size: 13px; margin: 12px 0 6px 0; }
          .img { width: 100%; max-height: 520px; object-fit: contain; border: 1px solid #ddd; }
          .conclusion { border: 1px solid #ddd; background: #f7f7f7; padding: 10px; border-radius: 6px; }
          .obs { padding-left: 16px; }
          .obs-meta { font-size: 11px; color: #444; margin-bottom: 2px; }
          .obs-text { white-space: pre-wrap; }
          .muted { color: #666; }
          .footer { border-top: 1px solid #ddd; margin-top: 18px; padding-top: 8px; color: #555; font-size: 11px; }
        </style>
      </head>
      <body>
        <div class="cover">
          <div class="title">FraudOps — Reporte #${escapeHtml(String(report.id))} (v${escapeHtml(String(version))})</div>
          <p class="meta">Analista: ${escapeHtml(report.analyst_name || '')}</p>
          <p class="meta">Supervisor: ${escapeHtml(report.supervisor_name || '')}</p>
          <p class="meta">Fecha de aprobación: ${escapeHtml(String(report.approved_at || '').replace('T',' ').slice(0,19))}</p>
          <span class="badge">${escapeHtml(String(report.status || ''))}</span>
        </div>

        ${imageSections.join('\n')}

        <div class="footer">
          Generado: ${escapeHtml(nowIso)} · Sistema: FraudOps
        </div>
      </body>
      </html>
    `;

    let puppeteer;
    try {
      puppeteer = require('puppeteer');
    } catch (_e) {
      return res.status(500).json({ error: 'Dependencia faltante: instale puppeteer en backend (npm install)' });
    }

    const browser = await puppeteer.launch({
      headless: 'new',
      protocolTimeout: 120000,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(120000);
      page.setDefaultNavigationTimeout(120000);

      // Avoid hanging on external resources embedded in rich text.
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const url = String(req.url() || '');
        if (url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:')) return req.continue();
        // allow localhost images if present
        if (
          url.startsWith('http://localhost') ||
          url.startsWith('http://127.0.0.1') ||
          url.startsWith('http://[::1]') ||
          url.startsWith('https://localhost')
        ) {
          return req.continue();
        }
        return req.abort();
      });

      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 60000 });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '18mm', right: '14mm', bottom: '18mm', left: '14mm' }
      });

      // Puppeteer may return a Uint8Array; Express would serialize it as JSON.
      // Always send a binary Buffer so the client receives a valid PDF file.
      const pdfBuffer = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);

      const filename = `FraudOps_Report_${report.id}_v${version}.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', String(pdfBuffer.length));
      res.send(pdfBuffer);
    } finally {
      try { await browser.close(); } catch(_e) {}
    }
  } catch (e) {
    console.error('PDF export failed', e);
    const detail = (e && (e.message || e.toString)) ? (e.message || String(e)) : String(e);
    res.status(500).json({ error: 'No se pudo generar el PDF', detail });
  }
});

// Analyst: list own reports
app.get('/analyst/reports', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });

  const status = req.query && req.query.status ? normalizeStatus(req.query.status) : null;
  if (req.query && req.query.status && !status) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  const where = ['analyst_id = ?'];
  const params = [analystId];
  if (status) { where.push('status = ?'); params.push(status); }

  db.all(
    `SELECT id, image_url, report_version, parent_report_id, status, supervisor_observation, observed_at, created_at, updated_at
     FROM analysis_report
     WHERE ${where.join(' AND ')}
     ORDER BY datetime(updated_at) DESC, id DESC`,
    params,
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      res.json({ reports: rows || [] });
    }
  );
});

// Analyst: get a single own report
app.get('/analyst/reports/:id', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  db.get(
    `SELECT id, analyst_id, image_url, report_version, parent_report_id, conclusions_html, status, supervisor_observation, observed_at, created_at, updated_at
     FROM analysis_report
     WHERE id = ? AND analyst_id = ?`,
    [id, analystId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      res.json({ report: row });
    }
  );
});

// Analyst: list per-image conclusions for a report
app.get('/analyst/reports/:id/images', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  db.get(
    'SELECT id, status FROM analysis_report WHERE id = ? AND analyst_id = ?',
    [id, analystId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });

      db.all(
        `SELECT id, report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at
         FROM analysis_report_image
         WHERE report_id = ?
         ORDER BY model_type, image_ref`,
        [id],
        (e, rows) => {
          if (e) return res.status(500).json({ error: 'DB error' });
          const images = (rows || []).map(r => {
            const folder = folderFromModelType(r.model_type);
            const imageUrl = folder
              ? '/Images/' + encodeURIComponent(folder) + '/' + encodeURIComponent(String(r.image_ref || ''))
              : null;
            return {
              ...r,
              model_label: labelFromModelType(r.model_type),
              image_url: imageUrl
            };
          });
          res.json({ reportId: id, images });
        }
      );
    }
  );
});

// Analyst: upsert per-image conclusion (only DRAFT/OBSERVED)
app.put('/analyst/reports/:id/images', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  const body = req.body || {};
  const modelType = normalizeModelType(body.modelType);
  const imageRef = typeof body.imageRef === 'string' ? body.imageRef.trim() : '';
  const analystConclusionHtml = typeof body.analystConclusionHtml === 'string' ? body.analystConclusionHtml : null;

  if (!modelType) return res.status(400).json({ error: 'Invalid modelType' });
  if (!imageRef) return res.status(400).json({ error: 'imageRef requerido' });
  if (imageRef.length > 600) return res.status(413).json({ error: 'imageRef demasiado largo' });
  if (analystConclusionHtml === null) return res.status(400).json({ error: 'analystConclusionHtml requerido' });
  if (analystConclusionHtml.length > 250_000) return res.status(413).json({ error: 'La conclusión es demasiado grande' });

  // Treat empty/whitespace-only (after stripping HTML) as deletion so empty rows don't appear in review.
  const conclusionText = stripHtmlToText(analystConclusionHtml);

  db.get(
    'SELECT id, status FROM analysis_report WHERE id = ? AND analyst_id = ?',
    [id, analystId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      const status = String(row.status || '');
      if (!canAnalystEditStatus(status)) return res.status(403).json({ error: 'El reporte no se puede editar en este estado' });

      if (!conclusionText) {
        db.run(
          `DELETE FROM analysis_report_image
           WHERE report_id = ? AND model_type = ? AND image_ref = ?`,
          [id, modelType, imageRef],
          (dErr) => {
            if (dErr) return res.status(500).json({ error: 'DB error' });
            db.run(
              `UPDATE analysis_report SET updated_at = datetime('now') WHERE id = ? AND analyst_id = ?`,
              [id, analystId],
              () => res.json({ ok: true, deleted: true })
            );
          }
        );
        return;
      }

      db.run(
        `INSERT INTO analysis_report_image (report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
         ON CONFLICT(report_id, model_type, image_ref)
         DO UPDATE SET analyst_conclusion = excluded.analyst_conclusion, updated_at = datetime('now')`,
        [id, modelType, imageRef, analystConclusionHtml],
        function (uErr) {
          if (uErr) return res.status(500).json({ error: 'DB error' });
          // Touch report.updated_at so lists reflect activity
          db.run(
            `UPDATE analysis_report SET updated_at = datetime('now') WHERE id = ? AND analyst_id = ?`,
            [id, analystId],
            () => {
              db.get(
                `SELECT id, report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at
                 FROM analysis_report_image
                 WHERE report_id = ? AND model_type = ? AND image_ref = ?`,
                [id, modelType, imageRef],
                (gErr, out) => {
                  if (gErr) return res.status(500).json({ error: 'DB error' });
                  res.json({ image: out });
                }
              );
            }
          );
        }
      );
    }
  );
});

// Analyst: create a new report draft
app.post('/analyst/reports', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  const body = req.body || {};
  const parentReportId = body.parentReportId ? Number(body.parentReportId) : null;
  const imageUrlInput = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : '';
  const conclusionsHtml = typeof body.conclusionsHtml === 'string' ? body.conclusionsHtml : '';

  function getContextAndCreate(contextImageUrl, inferredParentId) {
    const ctxUrl = String(contextImageUrl || '').trim();
    if (!ctxUrl) return res.status(400).json({ error: 'imageUrl requerido' });

    // Determine next version per (analyst_id, image_url)
    db.get(
      `SELECT COALESCE(MAX(COALESCE(report_version, 1)), 0) as max_v
       FROM analysis_report
       WHERE analyst_id = ? AND image_url = ?`,
      [analystId, ctxUrl],
      (vErr, vRow) => {
        if (vErr) return res.status(500).json({ error: 'DB error' });
        const nextVersion = Number(vRow && vRow.max_v ? vRow.max_v : 0) + 1;

        // If no explicit parent was provided, use the latest report for the same context as parent.
        const parentToUse = inferredParentId ? Number(inferredParentId) : null;

        db.run(
          `INSERT INTO analysis_report (analyst_id, image_url, report_version, parent_report_id, conclusions_html, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'DRAFT', datetime('now'), datetime('now'))`,
          [analystId, ctxUrl, nextVersion, parentToUse, conclusionsHtml],
          function (iErr) {
            if (iErr) return res.status(500).json({ error: 'DB error' });
            const newId = this.lastID;

            function finalize() {
              db.get(
                `SELECT id, analyst_id, image_url, report_version, parent_report_id, conclusions_html, status, supervisor_observation, observed_at, created_at, updated_at
                 FROM analysis_report WHERE id = ?`,
                [newId],
                (e, row) => {
                  if (e) return res.status(500).json({ error: 'DB error' });
                  res.status(201).json({ report: row });
                }
              );
            }

            // Seed the new report with the same image/model set as the parent (if available)
            if (parentToUse) {
              db.run(
                `INSERT INTO analysis_report_image (report_id, model_type, image_ref, analyst_conclusion, created_at, updated_at)
                 SELECT ?, model_type, image_ref, NULL, datetime('now'), datetime('now')
                 FROM analysis_report_image
                 WHERE report_id = ?
                 GROUP BY model_type, image_ref
                 ON CONFLICT(report_id, model_type, image_ref) DO NOTHING`,
                [newId, parentToUse],
                (_seedErr) => finalize()
              );
            } else {
              finalize();
            }
          }
        );
      }
    );
  }

  if (parentReportId) {
    // Create a new version based on an existing report (same context + seed image list)
    db.get(
      `SELECT id, image_url
       FROM analysis_report
       WHERE id = ? AND analyst_id = ?`,
      [parentReportId, analystId],
      (pErr, parentRow) => {
        if (pErr) return res.status(500).json({ error: 'DB error' });
        if (!parentRow) return res.status(404).json({ error: 'Report not found' });
        getContextAndCreate(parentRow.image_url, parentRow.id);
      }
    );
    return;
  }

  // If not cloning from a parent report, infer parent from latest report in same context.
  const imageUrl = imageUrlInput;
  if (!imageUrl) return res.status(400).json({ error: 'imageUrl requerido' });
  db.get(
    `SELECT id
     FROM analysis_report
     WHERE analyst_id = ? AND image_url = ?
     ORDER BY COALESCE(report_version, 1) DESC, id DESC
     LIMIT 1`,
    [analystId, imageUrl],
    (_lpErr, lastRow) => {
      const inferredParentId = lastRow ? lastRow.id : null;
      getContextAndCreate(imageUrl, inferredParentId);
    }
  );
});

// Analyst: save report (only DRAFT/OBSERVED)
app.put('/analyst/reports/:id', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  const body = req.body || {};
  const conclusionsHtml = (typeof body.conclusionsHtml === 'string') ? body.conclusionsHtml : null;
  if (conclusionsHtml === null) return res.status(400).json({ error: 'conclusionsHtml requerido' });

  db.get(
    'SELECT id, status FROM analysis_report WHERE id = ? AND analyst_id = ?',
    [id, analystId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      const status = String(row.status || '');
      if (!canAnalystEditStatus(status)) return res.status(403).json({ error: 'El reporte no se puede editar en este estado' });

      db.run(
        `UPDATE analysis_report
         SET conclusions_html = ?, updated_at = datetime('now')
         WHERE id = ? AND analyst_id = ?`,
        [conclusionsHtml, id, analystId],
        (uErr) => {
          if (uErr) return res.status(500).json({ error: 'DB error' });
          db.get(
            `SELECT id, analyst_id, image_url, report_version, parent_report_id, conclusions_html, status, supervisor_observation, observed_at, created_at, updated_at
             FROM analysis_report WHERE id = ? AND analyst_id = ?`,
            [id, analystId],
            (gErr, out) => {
              if (gErr) return res.status(500).json({ error: 'DB error' });
              res.json({ report: out });
            }
          );
        }
      );
    }
  );
});

// Analyst: submit for review (DRAFT/OBSERVED -> IN_REVIEW)
app.post('/analyst/reports/:id/submit', authenticateJWT, roleGuard(['ANALYST']), (req, res) => {
  const analystId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!analystId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  db.get(
    'SELECT id, status FROM analysis_report WHERE id = ? AND analyst_id = ?',
    [id, analystId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      const status = String(row.status || '');
      if (!(status === 'DRAFT' || status === 'OBSERVED')) {
        return res.status(403).json({ error: 'Solo se puede enviar a revisión desde DRAFT u OBSERVED' });
      }

      // Cleanup empty conclusions (legacy/accidental) and validate at least one remains.
      db.all(
        'SELECT model_type, image_ref, analyst_conclusion FROM analysis_report_image WHERE report_id = ?',
        [id],
        (lErr, rows) => {
          if (lErr) return res.status(500).json({ error: 'DB error' });
          const list = rows || [];
          const empties = list
            .filter(r => stripHtmlToText(r.analyst_conclusion).length === 0)
            .map(r => ({ model_type: r.model_type, image_ref: r.image_ref }));

          const deleteNext = () => {
            const next = empties.pop();
            if (!next) return afterCleanup();
            db.run(
              'DELETE FROM analysis_report_image WHERE report_id = ? AND model_type = ? AND image_ref = ?',
              [id, next.model_type, next.image_ref],
              () => deleteNext()
            );
          };

          const afterCleanup = () => {
            db.all(
              'SELECT analyst_conclusion FROM analysis_report_image WHERE report_id = ?',
              [id],
              (vErr, vRows) => {
                if (vErr) return res.status(500).json({ error: 'DB error' });
                const hasAny = (vRows || []).some(r => stripHtmlToText(r.analyst_conclusion).length > 0);
                if (!hasAny) {
                  return res.status(400).json({ error: 'Debe ingresar al menos una conclusión antes de enviar a revisión' });
                }

                db.run(
                  `UPDATE analysis_report
                   SET status = 'IN_REVIEW', updated_at = datetime('now')
                   WHERE id = ? AND analyst_id = ?`,
                  [id, analystId],
                  (uErr) => {
                    if (uErr) return res.status(500).json({ error: 'DB error' });
                    res.json({ ok: true, id, status: 'IN_REVIEW' });
                  }
                );
              }
            );
          };

          deleteNext();
        }
      );
    }
  );
});

// Supervisor: list reports from assigned analysts
app.get('/supervisor/reports', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });

  const status = req.query && req.query.status ? normalizeStatus(req.query.status) : null;
  if (req.query && req.query.status && !status) {
    return res.status(400).json({ error: 'Invalid status' });
  }

  const where = ["u.role = 'ANALYST'", 'u.supervisor_id = ?'];
  const params = [supervisorId];
  if (status) { where.push('ar.status = ?'); params.push(status); }

  db.all(
    `SELECT ar.id, ar.analyst_id, u.name as analyst_name, ar.image_url, ar.status,
            ar.supervisor_observation, ar.observed_at, ar.created_at, ar.updated_at
     FROM analysis_report ar
     JOIN users u ON u.id = ar.analyst_id
     WHERE ${where.join(' AND ')}
     ORDER BY datetime(ar.updated_at) DESC, ar.id DESC`,
    params,
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      res.json({ reports: rows || [] });
    }
  );
});

// Supervisor: observe a report (IN_REVIEW -> OBSERVED)
app.post('/supervisor/reports/:id/observe', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const id = Number(req.params.id);
  const observation = req.body && typeof req.body.observation === 'string' ? req.body.observation.trim() : '';
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  if (!observation) return res.status(400).json({ error: 'observation requerido' });

  db.get(
    `SELECT ar.id, ar.status, ar.analyst_id
     FROM analysis_report ar
     JOIN users u ON u.id = ar.analyst_id
     WHERE ar.id = ? AND u.supervisor_id = ? AND u.role = 'ANALYST'`,
    [id, supervisorId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      const status = String(row.status || '');
      if (status !== 'IN_REVIEW') return res.status(403).json({ error: 'Solo se puede observar un reporte en IN_REVIEW' });

      db.run(
        `UPDATE analysis_report
         SET status = 'OBSERVED', supervisor_observation = ?, observed_at = datetime('now'), observed_by = ?, updated_at = datetime('now')
         WHERE id = ?`,
        [observation, supervisorId, id],
        (uErr) => {
          if (uErr) return res.status(500).json({ error: 'DB error' });
          res.json({ ok: true, id, status: 'OBSERVED' });
        }
      );
    }
  );
});

// Supervisor: approve a report (IN_REVIEW -> APPROVED)
app.post('/supervisor/reports/:id/approve', authenticateJWT, roleGuard(['SUPERVISOR']), (req, res) => {
  const supervisorId = req.user && req.user.id;
  const id = Number(req.params.id);
  if (!supervisorId) return res.status(401).json({ error: 'No autenticado' });
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  db.get(
    `SELECT ar.id, ar.status
     FROM analysis_report ar
     JOIN users u ON u.id = ar.analyst_id
     WHERE ar.id = ? AND u.supervisor_id = ? AND u.role = 'ANALYST'`,
    [id, supervisorId],
    (err, row) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (!row) return res.status(404).json({ error: 'Report not found' });
      const status = String(row.status || '');
      if (status !== 'IN_REVIEW') return res.status(403).json({ error: 'Solo se puede aprobar un reporte en IN_REVIEW' });

      db.run(
        `UPDATE analysis_report
         SET status = 'APPROVED', approved_at = datetime('now'), approved_by = ?, updated_at = datetime('now')
         WHERE id = ?`,
        [supervisorId, id],
        (uErr) => {
          if (uErr) return res.status(500).json({ error: 'DB error' });
          res.json({ ok: true, id, status: 'APPROVED' });
        }
      );
    }
  );
});

// Admin-only: list users
app.get('/admin/users', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  db.all(
    `SELECT
       u.id,
       u.username,
       u.name,
       u.role,
       u.supervisor_id,
       u.viewer_analyst_id,
       GROUP_CONCAT(vap.analyst_id) AS viewer_analyst_ids
     FROM users u
     LEFT JOIN viewer_analyst_permissions vap ON vap.viewer_id = u.id
     GROUP BY u.id
     ORDER BY u.id`,
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      const users = (rows || []).map(r => {
        const ids = String(r.viewer_analyst_ids || '')
          .split(',')
          .map(x => Number(x))
          .filter(n => Number.isFinite(n) && n > 0);
        return { ...r, viewer_analyst_ids: ids };
      });
      res.json({ users });
    }
  );
});

// Admin-only: list analysts (for viewer assignment)
app.get('/admin/analysts', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  db.all("SELECT id, username, name FROM users WHERE role = 'ANALYST' ORDER BY id", (err, rows) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    res.json({ analysts: rows || [] });
  });
});

// Admin-only: list supervisors
app.get('/admin/supervisors', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  db.all("SELECT id, username, name, role FROM users WHERE role = 'SUPERVISOR' ORDER BY id", (err, rows) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    const supervisors = (rows || []).map(r => ({ id: r.id, username: r.username, name: r.name, role: r.role }));
    res.json({ supervisors, modelCatalog: MODEL_CATALOG });
  });
});

// Admin-only: get authorized models for a supervisor
app.get('/admin/supervisors/:id/models', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  const supervisorId = Number(req.params.id);
  if (!supervisorId) return res.status(400).json({ error: 'Invalid id' });
  db.get('SELECT id, role FROM users WHERE id = ?', [supervisorId], (err, user) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role !== 'SUPERVISOR') return res.status(400).json({ error: 'User is not a supervisor' });
    db.all('SELECT model_key FROM supervisor_model_permissions WHERE supervisor_id = ? ORDER BY model_key', [supervisorId], (e, rows) => {
      if (e) return res.status(500).json({ error: 'DB error' });
      const modelKeys = (rows || []).map(r => r.model_key);
      res.json({ supervisorId, modelKeys });
    });
  });
});

// Admin-only: replace authorized models for a supervisor
app.put('/admin/supervisors/:id/models', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  const supervisorId = Number(req.params.id);
  if (!supervisorId) return res.status(400).json({ error: 'Invalid id' });
  const body = req.body || {};
  const modelKeys = normalizeModelKeys(body.modelKeys || body.models);
  for (const key of modelKeys) {
    if (!ALLOWED_MODEL_KEYS.has(key)) return res.status(400).json({ error: `Invalid model_key: ${key}` });
  }

  db.get('SELECT id, role FROM users WHERE id = ?', [supervisorId], (err, user) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role !== 'SUPERVISOR') return res.status(400).json({ error: 'User is not a supervisor' });

    db.serialize(() => {
      db.run('BEGIN TRANSACTION');
      db.run('DELETE FROM supervisor_model_permissions WHERE supervisor_id = ?', [supervisorId], (delErr) => {
        if (delErr) {
          return db.run('ROLLBACK', () => res.status(500).json({ error: 'DB error' }));
        }

        // Sync analysts assigned to this supervisor: clear and re-add
        db.run(
          "DELETE FROM analyst_model_permissions WHERE analyst_id IN (SELECT id FROM users WHERE role = 'ANALYST' AND supervisor_id = ?)",
          [supervisorId]
        );

        if (modelKeys.length === 0) {
          return db.run('COMMIT', (cErr) => {
            if (cErr) return res.status(500).json({ error: 'DB error' });
            return res.json({ ok: true, supervisorId, modelKeys: [] });
          });
        }

        const stmt = db.prepare('INSERT INTO supervisor_model_permissions (supervisor_id, model_key) VALUES (?, ?)');
        let hadError = false;
        for (const key of modelKeys) {
          stmt.run([supervisorId, key], (insErr) => {
            if (insErr && !hadError) {
              hadError = true;
              stmt.finalize(() => {
                db.run('ROLLBACK', () => res.status(500).json({ error: 'DB error' }));
              });
            }
          });
        }
        stmt.finalize((finErr) => {
          if (hadError) return;
          if (finErr) {
            return db.run('ROLLBACK', () => res.status(500).json({ error: 'DB error' }));
          }
          db.run('COMMIT', (cErr) => {
            if (cErr) return res.status(500).json({ error: 'DB error' });

            // After supervisor perms updated, re-add same perms for all analysts assigned to this supervisor
            db.all(
              "SELECT id FROM users WHERE role = 'ANALYST' AND supervisor_id = ?",
              [supervisorId],
              (aErr, analystRows) => {
                if (aErr) return res.json({ ok: true, supervisorId, modelKeys });
                const analystIds = (analystRows || []).map(r => r.id);
                if (analystIds.length === 0) return res.json({ ok: true, supervisorId, modelKeys });

                db.serialize(() => {
                  db.run('BEGIN TRANSACTION');
                  const stmtA = db.prepare('INSERT OR IGNORE INTO analyst_model_permissions (analyst_id, model_key) VALUES (?, ?)');
                  for (const analystId of analystIds) {
                    for (const key of modelKeys) {
                      stmtA.run([analystId, key]);
                    }
                  }
                  stmtA.finalize(() => {
                    db.run('COMMIT', () => res.json({ ok: true, supervisorId, modelKeys }));
                  });
                });
              }
            );
          });
        });
      });
    });
  });
});

// Admin-only: delete a single authorized model for a supervisor
app.delete('/admin/supervisors/:id/models/:modelKey', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  const supervisorId = Number(req.params.id);
  const modelKey = String(req.params.modelKey || '').trim();
  if (!supervisorId) return res.status(400).json({ error: 'Invalid id' });
  if (!ALLOWED_MODEL_KEYS.has(modelKey)) return res.status(400).json({ error: 'Invalid model_key' });
  db.run('DELETE FROM supervisor_model_permissions WHERE supervisor_id = ? AND model_key = ?', [supervisorId, modelKey], function(err) {
    if (err) return res.status(500).json({ error: 'DB error' });

    // Keep analysts in sync
    db.run(
      "DELETE FROM analyst_model_permissions WHERE model_key = ? AND analyst_id IN (SELECT id FROM users WHERE role = 'ANALYST' AND supervisor_id = ?)",
      [modelKey, supervisorId]
    );

    res.json({ ok: true, deleted: this.changes });
  });
});

// Create user (ADMIN)
app.post('/admin/users', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  const { username, password, name, role, supervisorId, analystId, analystIds } = req.body || {};
  if (!username || !password || !role) return res.status(400).json({ error: 'username, password and role required' });
  const allowedRoles = new Set(['ADMIN', 'ANALYST', 'SUPERVISOR', 'VIEWER']);
  if (!allowedRoles.has(String(role))) return res.status(400).json({ error: 'Invalid role' });

  const supId = supervisorId != null ? Number(supervisorId) : null;
  if (String(role) === 'ANALYST') {
    if (!supId) return res.status(400).json({ error: 'supervisorId requerido para ANALYST' });
  }

  const normalizedViewerAnalystIds = Array.from(
    new Set(
      (Array.isArray(analystIds) ? analystIds : (analystId != null ? [analystId] : []))
        .map(n => Number(n))
        .filter(n => Number.isFinite(n) && n > 0)
    )
  );
  const viewerAnalystId = normalizedViewerAnalystIds.length ? normalizedViewerAnalystIds[0] : null;
  if (String(role) === 'VIEWER') {
    if (!normalizedViewerAnalystIds.length) return res.status(400).json({ error: 'analystIds requerido para VIEWER' });
  }

  const bcrypt = require('bcryptjs');
  const hash = bcrypt.hashSync(password, 10);

  const createUserRow = () => {
    const stmt = 'INSERT INTO users (username,password,name,role,supervisor_id,viewer_analyst_id) VALUES (?,?,?,?,?,?)';
    db.run(
      stmt,
      [
        username,
        hash,
        name || username,
        role,
        (String(role) === 'ANALYST' ? supId : null),
        (String(role) === 'VIEWER' ? viewerAnalystId : null)
      ],
      async function(err) {
      if (err) {
        if (err.message && err.message.includes('UNIQUE')) return res.status(409).json({ error: 'Username already exists' });
        return res.status(500).json({ error: 'DB error' });
      }
      const id = this.lastID;

      if (String(role) === 'VIEWER') {
        try {
          await setViewerAssignedAnalystIds(id, normalizedViewerAnalystIds);
        } catch (_e) {
          // If this fails, do not block user creation; permissions can be fixed by editing.
        }
      }

      // If ANALYST: copy supervisor model permissions -> analyst_model_permissions
      if (String(role) === 'ANALYST') {
        db.all('SELECT model_key FROM supervisor_model_permissions WHERE supervisor_id = ? ORDER BY model_key', [supId], (pErr, rows) => {
          if (pErr) return res.status(500).json({ error: 'DB error' });
          const keys = (rows || []).map(r => r.model_key);
          db.serialize(() => {
            db.run('BEGIN TRANSACTION');
            db.run('DELETE FROM analyst_model_permissions WHERE analyst_id = ?', [id]);
            const stmtA = db.prepare('INSERT OR IGNORE INTO analyst_model_permissions (analyst_id, model_key) VALUES (?, ?)');
            for (const k of keys) stmtA.run([id, k]);
            stmtA.finalize(() => {
              db.run('COMMIT', () => {
                db.get('SELECT id, username, name, role, supervisor_id, viewer_analyst_id FROM users WHERE id = ?', [id], (e, user) => {
                  if (e) return res.status(500).json({ error: 'DB error' });
                  res.status(201).json({ user });
                });
              });
            });
          });
        });
      } else {
        db.get('SELECT id, username, name, role, supervisor_id, viewer_analyst_id FROM users WHERE id = ?', [id], (e, user) => {
          if (e) return res.status(500).json({ error: 'DB error' });
          res.status(201).json({ user });
        });
      }
    });
  };

  if (String(role) === 'ANALYST') {
    db.get("SELECT id, role FROM users WHERE id = ?", [supId], (sErr, sup) => {
      if (sErr) return res.status(500).json({ error: 'DB error' });
      if (!sup) return res.status(400).json({ error: 'Supervisor no encontrado' });
      if (sup.role !== 'SUPERVISOR') return res.status(400).json({ error: 'supervisorId no es SUPERVISOR' });
      createUserRow();
    });
  } else {
    if (String(role) === 'VIEWER') {
      const placeholders = normalizedViewerAnalystIds.map(() => '?').join(',');
      db.all(
        `SELECT id FROM users WHERE role = 'ANALYST' AND id IN (${placeholders})`,
        normalizedViewerAnalystIds,
        (aErr, rows) => {
          if (aErr) return res.status(500).json({ error: 'DB error' });
          const found = new Set((rows || []).map(r => Number(r.id)));
          for (const aid of normalizedViewerAnalystIds) {
            if (!found.has(Number(aid))) return res.status(400).json({ error: 'Uno o más analystIds no son válidos' });
          }
          createUserRow();
        }
      );
    } else {
      createUserRow();
    }
  }
});

// Update user (ADMIN)
app.put('/admin/users/:id', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  const id = Number(req.params.id);
  const { username, password, name, role, supervisorId, analystId, analystIds } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  const allowedRoles = new Set(['ADMIN', 'ANALYST', 'SUPERVISOR', 'VIEWER']);
  if (role && !allowedRoles.has(String(role))) return res.status(400).json({ error: 'Invalid role' });

  // Prevent changing role away from ADMIN
  db.get('SELECT id, role FROM users WHERE id = ?', [id], (gErr, existing) => {
    if (gErr) return res.status(500).json({ error: 'DB error' });
    if (!existing) return res.status(404).json({ error: 'User not found' });
    if (existing.role === 'ADMIN' && role && String(role) !== 'ADMIN') {
      return res.status(403).json({ error: 'El usuario ADMIN no puede cambiar de rol' });
    }

    const targetRole = role ? String(role) : String(existing.role);
    const supId = supervisorId != null ? Number(supervisorId) : null;
    if (targetRole === 'ANALYST' && supervisorId != null && !supId) {
      return res.status(400).json({ error: 'supervisorId inválido' });
    }

    const normalizedViewerAnalystIds = Array.from(
      new Set(
        (Array.isArray(analystIds) ? analystIds : (analystId != null ? [analystId] : []))
          .map(n => Number(n))
          .filter(n => Number.isFinite(n) && n > 0)
      )
    );
    const viewerAnalystId = normalizedViewerAnalystIds.length ? normalizedViewerAnalystIds[0] : null;
    if (targetRole === 'VIEWER' && (analystIds != null || analystId != null) && !normalizedViewerAnalystIds.length) {
      return res.status(400).json({ error: 'analystIds inválido' });
    }

    const proceed = () => {
      // Build update dynamically
      const updates = [];
      const params = [];
      if (username) { updates.push('username = ?'); params.push(username); }
      if (name) { updates.push('name = ?'); params.push(name); }
      if (role) { updates.push('role = ?'); params.push(role); }
      if (targetRole === 'ANALYST' && supervisorId != null) {
        updates.push('supervisor_id = ?');
        params.push(supId);
      }
      if (targetRole !== 'ANALYST' && role) {
        // if changing away from analyst, clear supervisor_id
        updates.push('supervisor_id = NULL');
      }

      if (targetRole === 'VIEWER' && (analystIds != null || analystId != null)) {
        updates.push('viewer_analyst_id = ?');
        params.push(viewerAnalystId);
      }
      if (targetRole !== 'VIEWER' && role) {
        updates.push('viewer_analyst_id = NULL');
      }
      if (password) {
        const bcrypt = require('bcryptjs');
        const hash = bcrypt.hashSync(password, 10);
        updates.push('password = ?'); params.push(hash);
      }
      if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' });
      params.push(id);
      const sql = `UPDATE users SET ${updates.join(', ')} WHERE id = ?`;
      db.run(sql, params, async function(err) {
        if (err) return res.status(500).json({ error: 'DB error' });

        // Sync viewer analyst assignments if needed.
        if (targetRole === 'VIEWER' && (analystIds != null || analystId != null)) {
          try {
            if (!normalizedViewerAnalystIds.length) {
              await setViewerAssignedAnalystIds(id, []);
            } else {
              const placeholders = normalizedViewerAnalystIds.map(() => '?').join(',');
              const rows = await dbAllAsync(
                `SELECT id FROM users WHERE role = 'ANALYST' AND id IN (${placeholders})`,
                normalizedViewerAnalystIds
              );
              const found = new Set((rows || []).map(r => Number(r.id)));
              for (const aid of normalizedViewerAnalystIds) {
                if (!found.has(Number(aid))) {
                  return res.status(400).json({ error: 'Uno o más analystIds no son válidos' });
                }
              }
              await setViewerAssignedAnalystIds(id, normalizedViewerAnalystIds);
            }
          } catch (_e) {
            return res.status(500).json({ error: 'DB error' });
          }
        }
        if (targetRole !== 'VIEWER' && role) {
          try {
            await setViewerAssignedAnalystIds(id, []);
          } catch (_e) {
            // ignore
          }
        }

        // Sync analyst permissions if needed
        if (targetRole === 'ANALYST') {
          // determine supervisor_id (from body or existing row after update)
          db.get('SELECT supervisor_id FROM users WHERE id = ?', [id], (sErr2, row2) => {
            if (sErr2) return res.status(500).json({ error: 'DB error' });
            const sid = row2 && row2.supervisor_id ? Number(row2.supervisor_id) : null;
            if (!sid) {
              return db.get('SELECT id, username, name, role, supervisor_id FROM users WHERE id = ?', [id], (e, user) => {
                if (e) return res.status(500).json({ error: 'DB error' });
                res.json({ user });
              });
            }
            db.all('SELECT model_key FROM supervisor_model_permissions WHERE supervisor_id = ? ORDER BY model_key', [sid], (pErr, rows) => {
              if (pErr) return res.status(500).json({ error: 'DB error' });
              const keys = (rows || []).map(r => r.model_key);
              db.serialize(() => {
                db.run('BEGIN TRANSACTION');
                db.run('DELETE FROM analyst_model_permissions WHERE analyst_id = ?', [id]);
                const stmtA = db.prepare('INSERT OR IGNORE INTO analyst_model_permissions (analyst_id, model_key) VALUES (?, ?)');
                for (const k of keys) stmtA.run([id, k]);
                stmtA.finalize(() => {
                  db.run('COMMIT', () => {
                    db.get('SELECT id, username, name, role, supervisor_id, viewer_analyst_id FROM users WHERE id = ?', [id], (e, user) => {
                      if (e) return res.status(500).json({ error: 'DB error' });
                      res.json({ user });
                    });
                  });
                });
              });
            });
          });
        } else {
          // if user is not analyst, ensure no analyst perms remain
          db.run('DELETE FROM analyst_model_permissions WHERE analyst_id = ?', [id], () => {
            db.get('SELECT id, username, name, role, supervisor_id, viewer_analyst_id FROM users WHERE id = ?', [id], (e, user) => {
              if (e) return res.status(500).json({ error: 'DB error' });
              res.json({ user });
            });
          });
        }
      });
    };

    if (targetRole === 'ANALYST' && supervisorId != null) {
      db.get('SELECT id, role FROM users WHERE id = ?', [supId], (sErr, sup) => {
        if (sErr) return res.status(500).json({ error: 'DB error' });
        if (!sup) return res.status(400).json({ error: 'Supervisor no encontrado' });
        if (sup.role !== 'SUPERVISOR') return res.status(400).json({ error: 'supervisorId no es SUPERVISOR' });
        proceed();
      });
    } else if (targetRole === 'VIEWER' && (analystIds != null || analystId != null)) {
      if (!normalizedViewerAnalystIds.length) return res.status(400).json({ error: 'analystIds requerido para VIEWER' });
      const placeholders = normalizedViewerAnalystIds.map(() => '?').join(',');
      db.all(
        `SELECT id FROM users WHERE role = 'ANALYST' AND id IN (${placeholders})`,
        normalizedViewerAnalystIds,
        (aErr, rows) => {
          if (aErr) return res.status(500).json({ error: 'DB error' });
          const found = new Set((rows || []).map(r => Number(r.id)));
          for (const aid of normalizedViewerAnalystIds) {
            if (!found.has(Number(aid))) return res.status(400).json({ error: 'Uno o más analystIds no son válidos' });
          }
          proceed();
        }
      );
    } else {
      proceed();
    }
  });
});

// Delete user (ADMIN)
app.delete('/admin/users/:id', authenticateJWT, roleGuard(['ADMIN']), (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  db.get('SELECT id, role FROM users WHERE id = ?', [id], (gErr, user) => {
    if (gErr) return res.status(500).json({ error: 'DB error' });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.role === 'ADMIN') return res.status(403).json({ error: 'El usuario ADMIN no se puede eliminar' });

    db.run('DELETE FROM users WHERE id = ?', [id], function(err) {
      if (err) return res.status(500).json({ error: 'DB error' });
      if (this.changes === 0) return res.status(404).json({ error: 'User not found' });
      res.json({ ok: true });
    });
  });
});

// Change own password
app.post('/users/change-password', authenticateJWT, (req, res) => {
  const userId = req.user && req.user.id;
  const { oldPassword, newPassword } = req.body || {};
  if (!userId) return res.status(401).json({ error: 'No autenticado' });
  if (!oldPassword || !newPassword) return res.status(400).json({ error: 'oldPassword and newPassword required' });
  db.get('SELECT id, password as hash FROM users WHERE id = ?', [userId], (err, row) => {
    if (err) return res.status(500).json({ error: 'DB error' });
    if (!row) return res.status(404).json({ error: 'User not found' });
    const bcrypt = require('bcryptjs');
    const ok = bcrypt.compareSync(oldPassword, row.hash || '');
    if (!ok) return res.status(403).json({ error: 'Contraseña actual incorrecta' });
    const newHash = bcrypt.hashSync(newPassword, 10);
    db.run('UPDATE users SET password = ? WHERE id = ?', [newHash, userId], function(e) {
      if (e) return res.status(500).json({ error: 'DB error' });
      res.json({ ok: true });
    });
  });
});

// Serve frontend static files (after API routes)
const frontendPath = path.join(__dirname, '..', 'frontend');
// Serve model images from the project root Images/ folder
app.use('/Images', express.static(path.join(__dirname, '..', 'Images')));
app.use(express.static(frontendPath));

// Fallback to index.html for SPA-like navigation
app.get('*', (req, res) => {
  // If request starts with /api or /auth, let it 404 via API
  if (
    req.path.startsWith('/auth') ||
    req.path.startsWith('/cases') ||
    req.path.startsWith('/metrics') ||
    req.path.startsWith('/reports') ||
    req.path.startsWith('/analyst') ||
    req.path.startsWith('/supervisor') ||
    req.path.startsWith('/admin') ||
    req.path.startsWith('/users')
  ) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.sendFile(path.join(frontendPath, 'index.html'));
});

app.listen(PORT, () => console.log(`FraudOps backend running on http://localhost:${PORT}`));
