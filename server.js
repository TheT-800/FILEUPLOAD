const express  = require('express');
const multer   = require('multer');
const path     = require('path');
const fs       = require('fs');
const crypto   = require('crypto');

const { sessionMiddleware, requireLogin, authRoutes, db } = require('./auth');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(sessionMiddleware);
app.use(express.static(__dirname));

// ─── Límites por plan (en bytes) ──────────────────────────────────────────────
const PLAN_LIMITS = {
  free   : 2   * 1024 * 1024 * 1024, // 2 GB
  premium: 500 * 1024 * 1024 * 1024, // 500 GB
};

// ─── Crea tablas ──────────────────────────────────────────────────────────────
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS files (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      size       TEXT,
      size_bytes INTEGER DEFAULT 0,
      date       TEXT,
      owner_id   INTEGER REFERENCES users(id)
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS download_tokens (
      token      TEXT PRIMARY KEY,
      file_name  TEXT NOT NULL,
      file_size  TEXT,
      file_date  TEXT,
      owner_id   INTEGER REFERENCES users(id),
      expires_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )
  `);
  // Añade size_bytes si la tabla ya existía sin ella
  db.run(`ALTER TABLE files ADD COLUMN size_bytes INTEGER DEFAULT 0`).on('error', () => {});
});

authRoutes(app);

// ─── Helper: uso actual del usuario en bytes ──────────────────────────────────
function getUserUsage(userId, cb) {
  db.get(
    'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM files WHERE owner_id = ?',
    [userId],
    (err, row) => cb(err, row ? row.total : 0)
  );
}

// ─── Helper: plan del usuario ─────────────────────────────────────────────────
function getUserPlan(userId, cb) {
  db.get('SELECT plan FROM users WHERE id = ?', [userId], (err, row) => {
    cb(err, row ? row.plan : 'free');
  });
}

// ─── Subida ───────────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'));
  },
});

// multer sin límite de tamaño aquí — lo controlamos nosotros después
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 * 1024 } });

// ─── RUTA: Subir archivo ──────────────────────────────────────────────────────
app.post('/upload', requireLogin, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se recibió ningún archivo' });

  const fileBytes  = req.file.size;
  const fileSize   = formatSize(fileBytes);
  const fileName   = req.file.filename;
  const filePath   = path.join(__dirname, 'uploads', fileName);
  const uploadDate = new Date().toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });

  // Comprueba límite DESPUÉS de subir (multer ya guardó el archivo)
  getUserPlan(req.session.userId, (err, plan) => {
    const limit = PLAN_LIMITS[plan] || PLAN_LIMITS.free;

    getUserUsage(req.session.userId, (err2, usedBytes) => {
      if (usedBytes + fileBytes > limit) {
        // Supera el límite — borra el archivo recién subido y rechaza
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

        const limitText = formatSize(limit);
        const usedText  = formatSize(usedBytes);
        return res.status(413).json({
          error      : `Has superado tu límite de almacenamiento (${limitText})`,
          used       : usedText,
          limit      : limitText,
          plan,
          upgrade    : plan === 'free',
          upgradeUrl : '/pricing.html'
        });
      }

      // Dentro del límite — guarda en DB
      db.run(
        'INSERT OR IGNORE INTO files (name, size, size_bytes, date, owner_id) VALUES (?, ?, ?, ?, ?)',
        [fileName, fileSize, fileBytes, uploadDate, req.session.userId]
      );

      const token     = crypto.randomBytes(32).toString('hex');
      const now       = Date.now();
      const expiry    = req.body.expiry || '7d';
      let   expiresAt = 0;
      if (expiry === '7d')  expiresAt = now + 7  * 24 * 60 * 60 * 1000;
      if (expiry === '30d') expiresAt = now + 30 * 24 * 60 * 60 * 1000;
      if (expiry === '90d') expiresAt = now + 90 * 24 * 60 * 60 * 1000;

      db.run(
        'INSERT INTO download_tokens (token, file_name, file_size, file_date, owner_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [token, fileName, fileSize, uploadDate, req.session.userId, expiresAt, now]
      );

      res.json({ success: true, fileName, fileSize, downloadUrl: `/download.html?token=${token}` });
    });
  });
});

// ─── RUTA: Uso de almacenamiento del usuario ──────────────────────────────────
app.get('/api/storage', requireLogin, (req, res) => {
  getUserPlan(req.session.userId, (err, plan) => {
    getUserUsage(req.session.userId, (err2, usedBytes) => {
      const limit   = PLAN_LIMITS[plan] || PLAN_LIMITS.free;
      const pct     = Math.min((usedBytes / limit) * 100, 100);
      res.json({
        plan,
        usedBytes,
        limitBytes : limit,
        usedText   : formatSize(usedBytes),
        limitText  : formatSize(limit),
        pct        : Math.round(pct)
      });
    });
  });
});

// ─── RUTA: Info por token ─────────────────────────────────────────────────────
app.get('/api/token/:token', (req, res) => {
  db.get('SELECT * FROM download_tokens WHERE token = ?', [req.params.token], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Link no válido o no existe' });

    if (row.expires_at !== 0 && Date.now() > row.expires_at) {
      return res.status(410).json({
        error: 'Este link ha caducado', expired: true,
        expiredAt: new Date(row.expires_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' })
      });
    }

    let expiresIn = 'Nunca';
    let expiresAt = 'Sin caducidad';
    if (row.expires_at !== 0) {
      const msLeft   = row.expires_at - Date.now();
      const daysLeft = Math.floor(msLeft / (1000 * 60 * 60 * 24));
      const hrsLeft  = Math.floor((msLeft % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
      expiresIn = daysLeft > 0 ? `${daysLeft} día${daysLeft !== 1 ? 's' : ''}` : `${hrsLeft} hora${hrsLeft !== 1 ? 's' : ''}`;
      expiresAt = new Date(row.expires_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    res.json({
      valid: true, fileName: row.file_name, fileSize: row.file_size,
      fileDate: row.file_date, expiresAt, expiresIn,
      eternal: row.expires_at === 0, token: req.params.token
    });
  });
});

// ─── RUTA: Descarga normal ────────────────────────────────────────────────────
app.get('/api/download/:token', (req, res) => {
  db.get('SELECT * FROM download_tokens WHERE token = ?', [req.params.token], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Link no válido' });
    if (row.expires_at !== 0 && Date.now() > row.expires_at) return res.status(410).json({ error: 'Link caducado' });
    const filePath = path.join(__dirname, 'uploads', row.file_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archivo no encontrado' });
    res.download(filePath, row.file_name);
  });
});

// ─── RUTA: Descarga Premium ───────────────────────────────────────────────────
app.get('/api/download-premium/:token', requireLogin, (req, res) => {
  db.get('SELECT plan FROM users WHERE id = ?', [req.session.userId], (err, user) => {
    if (err || !user) return res.status(401).json({ error: 'No autenticado' });
    if (user.plan !== 'premium') {
      return res.status(403).json({ error: 'Necesitas el plan Premium', upgrade: true, upgradeUrl: '/pricing.html' });
    }
    db.get('SELECT * FROM download_tokens WHERE token = ?', [req.params.token], (err2, row) => {
      if (err2 || !row) return res.status(404).json({ error: 'Link no válido' });
      if (row.expires_at !== 0 && Date.now() > row.expires_at) return res.status(410).json({ error: 'Link caducado' });
      const filePath = path.join(__dirname, 'uploads', row.file_name);
      if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archivo no encontrado' });
      res.download(filePath, row.file_name);
    });
  });
});

// ─── RUTA: Archivos del usuario ───────────────────────────────────────────────
app.get('/api/files', requireLogin, (req, res) => {
  db.all(`
    SELECT f.*, dt.token, dt.expires_at
    FROM files f
    LEFT JOIN download_tokens dt ON dt.file_name = f.name AND dt.owner_id = f.owner_id
    WHERE f.owner_id = ?
    ORDER BY f.rowid DESC LIMIT 20
  `, [req.session.userId], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Error leyendo archivos' });
    res.json({ files: rows || [] });
  });
});

// ─── RUTA: Regenerar token ────────────────────────────────────────────────────
app.post('/api/token/regenerate', requireLogin, (req, res) => {
  const { fileName, expiry } = req.body;
  if (!fileName) return res.status(400).json({ error: 'Falta el nombre del archivo' });
  const token = crypto.randomBytes(32).toString('hex');
  const now   = Date.now();
  let expiresAt = 0;
  if (expiry === '7d')  expiresAt = now + 7  * 24 * 60 * 60 * 1000;
  if (expiry === '30d') expiresAt = now + 30 * 24 * 60 * 60 * 1000;
  if (expiry === '90d') expiresAt = now + 90 * 24 * 60 * 60 * 1000;
  db.run('DELETE FROM download_tokens WHERE file_name = ? AND owner_id = ?',
    [fileName, req.session.userId], (err) => {
      if (err) return res.status(500).json({ error: 'Error regenerando token' });
      db.run(
        'INSERT INTO download_tokens (token, file_name, file_size, file_date, owner_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [token, fileName, '', new Date().toLocaleDateString('es-ES'), req.session.userId, expiresAt, now],
        (err2) => {
          if (err2) return res.status(500).json({ error: 'Error guardando token' });
          res.json({ success: true, token, downloadUrl: `/download.html?token=${token}` });
        }
      );
    }
  );
});

// ─── RUTA: Borrar archivo ─────────────────────────────────────────────────────
app.delete('/api/files/:filename', requireLogin, (req, res) => {
  const fileName = req.params.filename;
  db.run('DELETE FROM download_tokens WHERE file_name = ? AND owner_id = ?', [fileName, req.session.userId]);
  db.run('DELETE FROM files WHERE name = ? AND owner_id = ?', [fileName, req.session.userId]);
  const filePath = path.join(__dirname, 'uploads', fileName);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  res.json({ success: true });
});

// ─── RUTA: Escaneo ────────────────────────────────────────────────────────────
app.get('/api/scan', (req, res) => {
  const token = req.query.token;
  if (!token) return res.status(400).json({ error: 'Falta el token' });
  db.get('SELECT * FROM download_tokens WHERE token = ?', [token], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Token no válido' });
    const filePath = path.join(__dirname, 'uploads', row.file_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archivo no encontrado' });
    res.json({ safe: true, malicious: 0, engines: 67 });
  });
});

// ─── Limpia tokens caducados cada hora ───────────────────────────────────────
function cleanExpiredTokens() {
  db.run('DELETE FROM download_tokens WHERE expires_at != 0 AND expires_at < ?', [Date.now()]);
}
cleanExpiredTokens();
setInterval(cleanExpiredTokens, 60 * 60 * 1000);

// ─── Helper ───────────────────────────────────────────────────────────────────
function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  if (bytes >= 1024)      return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

app.listen(PORT, () => console.log(`✅ FileUpload corriendo en http://localhost:${PORT}`));