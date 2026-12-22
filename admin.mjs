/**
 * Central admin for techservice.ng (/admin)
 * Cross-product overview: traffic, registered users (school / form / business),
 * activity log, admin accounts, and vendor follow-up CRM.
 *
 * Mount with: registerCentralAdmin(app, { / optional overrides / });
*/
import mysql from 'mysql2/promise';
import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sendAdminActivityNotice, sendAdminOtp, mailConfigured } from './mail.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DAYS = 7;
const VALID_ADMIN_ROLES = ['super_admin', 'admin', 'support'];
const FACEBOOK_IP_FILTER = `ip_addr NOT LIKE '173.252.%' AND ip_addr NOT REGEXP '^69\\\\.63\\\\.(17[6-9]|18[0-9]|19[01])\\\\.'`;

function env(name, fallback = '') {
  return process.env[name] ?? fallback;
}

function createPoolFor(database) {
  if (!database) return null;
  return mysql.createPool({
    host: env('DB_HOST', 'localhost'),
    port: Number(env('DB_PORT', '3306')),
    user: env('DB_USER', 'doksummz_techservice'),
    password: env('DB_PASSWORD', '@FultSWGTFd][x&?'),
    database,
    waitForConnections: true,
    connectionLimit: 5,
    charset: 'utf8mb4',
    timezone: '+01:00'
  });
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) reject(err);
      else resolve(`${salt}:${derived.toString('hex')}`);
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const [salt, key] = String(stored || '').split(':');
    if (!salt || !key) return resolve(false);
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) return resolve(false);
      try {
        resolve(crypto.timingSafeEqual(Buffer.from(key, 'hex'), derived));
      } catch {
        resolve(false);
      }
    });
  });
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.length) return xf.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function dateInt(d = new Date()) {
  // Africa/Lagos-ish wall clock: use local if server is set, else UTC+1 approximation
  const t = new Date(d.getTime() + 60 * 60 * 1000); // rough +1h if UTC
  const y = t.getUTCFullYear();
  const m = String(t.getUTCMonth() + 1).padStart(2, '0');
  const day = String(t.getUTCDate()).padStart(2, '0');
  return Number(`${y}${m}${day}`);
}

/**
 * Register central admin routes and middleware on an Express app.
 * @param {import('express').Express} app
 * @param {object} [opts]
 * @param {string} [opts.adminHtmlPath] absolute path to admin.html
 * @param {string} [opts.centralDb] database name for central tables
 */
export function registerCentralAdmin(app, opts = {}) {
  const centralDb = opts.centralDb || env('CENTRAL_DB_NAME', env('DB_NAME', 'doksummz_techservice'));
  const schoolDb = env('SCHOOL_DB_NAME', 'doksummz_school');
  const formDb = env('FORM_DB_NAME', 'doksummz_form');
  const posDb = env('POS_DB_NAME', 'doksummz_pos');
  const blogDb = env('BLOG_DB_NAME', 'doksummz_blog');

  const pool = createPoolFor(centralDb);
  const schoolPool = createPoolFor(schoolDb);
  const formPool = createPoolFor(formDb);
  const posPool = createPoolFor(posDb);
  const blogPool = createPoolFor(blogDb);

  let schemaReady = false;

  async function ensureSchema() {
    if (schemaReady) return;
    // Admins
    await pool.query(`CREATE TABLE IF NOT EXISTS admins (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      username VARCHAR(64) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      display_name VARCHAR(120) NOT NULL DEFAULT '',
      email VARCHAR(190) NULL,
      role ENUM('super_admin','admin','support') NOT NULL DEFAULT 'admin',
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      notify_email TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      last_login_at TIMESTAMP NULL DEFAULT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_admins_username (username),
      UNIQUE KEY uq_admins_email (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(`CREATE TABLE IF NOT EXISTS admin_sessions (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      admin_id INT UNSIGNED NOT NULL,
      token CHAR(64) NOT NULL,
      expires_at DATETIME NOT NULL,
      ip_addr VARCHAR(45) NULL,
      user_agent VARCHAR(512) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_admin_sessions_token (token),
      KEY idx_admin_sessions_admin (admin_id),
      KEY idx_admin_sessions_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(`CREATE TABLE IF NOT EXISTS admin_otps (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      admin_id INT UNSIGNED NOT NULL,
      code_hash CHAR(64) NOT NULL,
      purpose ENUM('login','verify_email') NOT NULL DEFAULT 'login',
      expires_at DATETIME NOT NULL,
      used_at DATETIME NULL,
      attempts INT UNSIGNED NOT NULL DEFAULT 0,
      ip_addr VARCHAR(45) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_admin_otps_admin (admin_id),
      KEY idx_admin_otps_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(`CREATE TABLE IF NOT EXISTS admin_activity_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      admin_id INT UNSIGNED NULL,
      admin_username VARCHAR(64) NOT NULL,
      action VARCHAR(64) NOT NULL,
      entity_type VARCHAR(64) NULL,
      entity_id VARCHAR(64) NULL,
      details JSON NULL,
      ip_addr VARCHAR(45) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_admin_activity_admin (admin_id),
      KEY idx_admin_activity_created (created_at),
      KEY idx_admin_activity_action (action)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(`CREATE TABLE IF NOT EXISTS traffic (
      id INT NOT NULL AUTO_INCREMENT,
      url VARCHAR(200) NOT NULL,
      url_referal VARCHAR(200) NOT NULL DEFAULT '',
      ip_addr VARCHAR(45) NOT NULL,
      user_agent TEXT NULL,
      date_time DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      date_int INT NOT NULL,
      date DATE NOT NULL,
      PRIMARY KEY (id),
      KEY idx_traffic_date_int (date_int),
      KEY idx_traffic_ip (ip_addr),
      KEY idx_traffic_date (date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(`CREATE TABLE IF NOT EXISTS vendor_followups (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      vendor_uid VARCHAR(500) NOT NULL,
      vendor_email VARCHAR(500) NULL,
      vendor_name VARCHAR(500) NULL,
      store_name VARCHAR(500) NULL,
      status ENUM('new','contacted','demo','trial','active','churned','not_interested') NOT NULL DEFAULT 'new',
      assigned_to INT UNSIGNED NULL,
      amount_due DECIMAL(12,2) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_vendor_uid (vendor_uid),
      KEY idx_vf_status (status),
      KEY idx_vf_assigned (assigned_to)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await pool.query(`CREATE TABLE IF NOT EXISTS vendor_notes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      vendor_followup_id BIGINT UNSIGNED NOT NULL,
      admin_id INT UNSIGNED NULL,
      admin_username VARCHAR(64) NOT NULL DEFAULT '',
      note TEXT NOT NULL,
      outcome ENUM('reached','no_answer','voicemail','promised_pay','paid','not_interested','callback','other') NOT NULL DEFAULT 'other',
      next_follow_up_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_vn_followup (vendor_followup_id),
      KEY idx_vn_next (next_follow_up_at),
      KEY idx_vn_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    const [adminRows] = await pool.query('SELECT id FROM admins LIMIT 1');
    if (!adminRows.length) {
      const defaultUser = env('ADMIN_USERNAME', 'admin');
      const defaultPass = env('ADMIN_PASSWORD', 'ChangeMe123!');
      const hash = await hashPassword(defaultPass);
      await pool.execute(
        'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
        [defaultUser, hash, 'Central Administrator', 'super_admin']
      );
      console.log(`[central-admin] Default admin created: username="${defaultUser}". Change the password after first login.`);
    }

    schemaReady = true;
  }

  const IMPORTANT_ACTIONS = new Set(['delete_vendor','delete_form_user','delete_user','create_admin','update_admin','login']);
  async function logActivity(admin, action, entityType, entityId, details, ip) {
    try {
      await pool.execute(
        `INSERT INTO admin_activity_logs (admin_id, admin_username, action, entity_type, entity_id, details, ip_addr)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          admin?.id ?? null,
          admin?.username || 'unknown',
          action,
          entityType || null,
          entityId != null ? String(entityId) : null,
          details ? JSON.stringify(details) : null,
          ip || null
        ]
      );
      const important = new Set([
        'delete_vendor', 'delete_form_user', 'delete_user', 'delete_enrollment',
        'create_admin', 'update_admin', 'login'
      ]);
      if (important.has(String(action))) {
        notifyAdminsOfActivity(pool, admin, action, entityType, entityId, details, ip).catch(() => {});
      }
    } catch (err) {
      console.error('[central-admin] activity log failed:', err.message);
    }
  }

  async function notifyAdminsOfActivity(pool, actor, action, entityType, entityId, details, ip) {
    try {
      if (!mailConfigured()) return;
      const [rows] = await pool.query(
        `SELECT id, username, display_name, email, notify_email FROM admins
         WHERE is_active = 1 AND notify_email = 1 AND email IS NOT NULL AND email != ''`
      );
      const summary = [
        `Action: ${action}`,
        `By: ${actor?.username || 'unknown'} (${actor?.role || ''})`,
        entityType ? `Entity: ${entityType} ${entityId ?? ''}`.trim() : '',
        details ? `Details: ${typeof details === 'string' ? details : JSON.stringify(details)}` : '',
        ip ? `IP: ${ip}` : ''
      ].filter(Boolean).join('\n');
      await Promise.allSettled(
        (rows || [])
          .filter(r => r.email && r.username !== actor?.username)
          .map(r => sendAdminActivityNotice(r, summary))
      );
    } catch (e) {
      console.error('[central-admin] notifyAdminsOfActivity', e.message);
    }
  }


  async function issueSession(admin, req, res) {
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
    const ip = clientIp(req);
    const ua = req.headers['user-agent'] || '';
    await pool.execute(
      'INSERT INTO admin_sessions (admin_id, token, expires_at, ip_addr, user_agent) VALUES (?, ?, ?, ?, ?)',
      [admin.id, token, expires, ip, ua.slice(0, 512) || null]
    );
    await pool.execute('UPDATE admins SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?', [admin.id]);
    await logActivity(admin, 'login', 'admin', admin.id, { method: 'password' }, ip);

    const secure = env('COOKIE_SECURE', 'true') !== 'false' ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `central_admin_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 24 * 60 * 60}${secure}`
    );
    const role = VALID_ADMIN_ROLES.includes(admin.role) ? admin.role : 'admin';
    return {
      success: true,
      admin: {
        id: admin.id,
        username: admin.username,
        display_name: admin.display_name,
        email: admin.email || null,
        role
      }
    };
  }

  async function requireAdmin(req, res, next) {
    try {
      await ensureSchema();
      const cookies = parseCookies(req);
      const token =
        cookies.central_admin_token ||
        (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
          ? req.headers.authorization.slice(7).trim()
          : null);
      if (!token) return res.status(401).json({ success: false, message: 'Authentication required.' });

      const [rows] = await pool.query(
        `SELECT s.id AS session_id, s.token, s.expires_at, a.id, a.username, a.display_name, a.email, a.role, a.is_active, a.notify_email
         FROM admin_sessions s
         JOIN admins a ON a.id = s.admin_id
         WHERE s.token = ? LIMIT 1`,
        [token]
      );
      if (!rows.length) return res.status(401).json({ success: false, message: 'Invalid or expired session.' });
      const row = rows[0];
      if (!row.is_active) return res.status(403).json({ success: false, message: 'Account is disabled.' });
      if (new Date(row.expires_at) < new Date()) {
        await pool.execute('DELETE FROM admin_sessions WHERE id = ?', [row.session_id]);
        return res.status(401).json({ success: false, message: 'Session expired.' });
      }
      const role = VALID_ADMIN_ROLES.includes(row.role) ? row.role : 'admin';
      req.admin = {
        id: row.id,
        username: row.username,
        display_name: row.display_name,
        email: row.email || null,
        role,
        notify_email: row.notify_email != null ? !!row.notify_email : true
      };
      req.adminToken = token;
      next();
    } catch (error) {
      console.error('[central-admin] requireAdmin:', error.message);
      res.status(500).json({ success: false, message: 'Auth check failed.' });
    }
  }

  function requireRole(...roles) {
    const allowed = roles.flat();
    return (req, res, next) => {
      if (!req.admin) return res.status(401).json({ success: false, message: 'Authentication required.' });
      if (!allowed.includes(req.admin.role)) {
        return res.status(403).json({ success: false, message: 'You do not have permission for this action.' });
      }
      next();
    };
  }

  const requireSuperAdmin = requireRole('super_admin');


  async function countTrafficToday(p) {
    if (!p) return null;
    try {
      const [rows] = await p.query(
        `SELECT COUNT(*) AS c FROM traffic WHERE date = CURDATE() AND ${FACEBOOK_IP_FILTER}`
      );
      return Number(rows?.[0]?.c) || 0;
    } catch {
      try {
        const [rows] = await p.query(`SELECT COUNT(*) AS c FROM traffic WHERE date = CURDATE()`);
        return Number(rows?.[0]?.c) || 0;
      } catch {
        return null;
      }
    }
  }

  async function countTrafficDays(p, days) {
    if (!p) return null;
    try {
      const [rows] = await p.query(
        `SELECT COUNT(*) AS c FROM traffic WHERE date >= DATE_SUB(CURDATE(), INTERVAL ? DAY) AND ${FACEBOOK_IP_FILTER}`,
        [days]
      );
      return Number(rows?.[0]?.c) || 0;
    } catch {
      try {
        const [rows] = await p.query(
          `SELECT COUNT(*) AS c FROM traffic WHERE date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)`,
          [days]
        );
        return Number(rows?.[0]?.c) || 0;
      } catch {
        return null;
      }
    }
  }

  async function safeQuery(p, sql, params = []) {
    if (!p) return [null, 'not_configured'];
    try {
      const [rows] = await p.query(sql, params);
      return [rows, null];
    } catch (err) {
      return [null, err.message];
    }
  }

  // -------- Traffic logger middleware for public pages --------
  app.use(async (req, res, next) => {
    // Skip admin API, static assets, health
    const p = req.path || '';
    if (
      p.startsWith('/admin') ||
      p.startsWith('/assets') ||
      p.startsWith('/.well-known') ||
      p === '/health' ||
      p === '/favicon.ico' ||
      p === '/robots.txt' ||
      p === '/sitemap.xml'
    ) {
      return next();
    }
    // Only log GET page views
    if (req.method !== 'GET') return next();
    try {
      await ensureSchema();
      const ip = clientIp(req);
      const url = (p + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')).slice(0, 200);
      const ref = String(req.get('referer') || req.get('referrer') || '').slice(0, 200);
      const ua = String(req.get('user-agent') || '').slice(0, 500);
      const di = dateInt();
      await pool.execute(
        `INSERT INTO traffic (url, url_referal, ip_addr, user_agent, date_int, date) VALUES (?, ?, ?, ?, ?, CURDATE())`,
        [url || '/', ref, ip, ua, di]
      );
    } catch (err) {
      // never block the page
      if (err.code !== 'ER_BAD_DB_ERROR') {
        /* quiet */
      }
    }
    next();
  });

  // -------- Admin page --------
  const adminHtmlPath = opts.adminHtmlPath || path.join(__dirname, 'web', 'admin.html');

  app.get('/admin', async (_req, res) => {
    try {
      const html = await readFile(adminHtmlPath, 'utf8');
      res.type('html').send(html);
    } catch (err) {
      console.error('[central-admin] serve admin.html:', err.message);
      res.status(500).type('text').send('Admin UI not found. Deploy web/admin.html next to admin.mjs.');
    }
  });

  app.get('/admin/', (_req, res) => res.redirect(302, '/admin'));

  // -------- Auth API --------
  app.post('/admin/api/login', async (req, res) => {
    try {
      await ensureSchema();
      const username = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      if (!username || !password) {
        return res.status(400).json({
          success: false,
          message: 'Username and password required. If this persists, ensure express.json() is mounted in index.mjs before registerCentralAdmin(app).'
        });
      }
      const [rows] = await pool.query(
        'SELECT id, username, password_hash, display_name, email, role, is_active FROM admins WHERE username = ? LIMIT 1',
        [username]
      );
      if (!rows.length || !rows[0].is_active) {
        return res.status(401).json({ success: false, message: 'Invalid credentials.' });
      }
      const admin = rows[0];
      const ok = await verifyPassword(password, admin.password_hash);
      if (!ok) return res.status(401).json({ success: false, message: 'Invalid credentials.' });
      const payload = await issueSession(admin, req, res);
      return res.json(payload);
    } catch (err) {
      console.error('[central-admin] login:', err.message);
      return res.status(500).json({ success: false, message: 'Login failed.' });
    }
  });

  app.post('/admin/api/logout', requireAdmin, async (req, res) => {
    try {
      await pool.execute('DELETE FROM admin_sessions WHERE token = ?', [req.adminToken]);
      res.setHeader('Set-Cookie', 'central_admin_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      return res.json({ success: true });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Logout failed.' });
    }
  });

  app.get('/admin/api/me', requireAdmin, (req, res) => {
    res.json({ success: true, admin: req.admin });
  });

  app.post('/admin/api/change-password', requireAdmin, async (req, res) => {
    try {
      const current = String(req.body?.current_password || '');
      const next = String(req.body?.new_password || '');
      if (next.length < 8) {
        return res.status(400).json({ success: false, message: 'New password must be at least 8 characters.' });
      }
      const [rows] = await pool.query('SELECT password_hash FROM admins WHERE id = ?', [req.admin.id]);
      if (!rows.length) return res.status(404).json({ success: false, message: 'Admin not found.' });
      const ok = await verifyPassword(current, rows[0].password_hash);
      if (!ok) return res.status(401).json({ success: false, message: 'Current password is wrong.' });
      const hash = await hashPassword(next);
      await pool.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [hash, req.admin.id]);
      await logActivity(req.admin, 'change_password', 'admin', req.admin.id, {}, clientIp(req));
      return res.json({ success: true });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not change password.' });
    }
  });

  app.patch('/admin/api/me', requireAdmin, async (req, res) => {
    try {
      const display_name = req.body?.display_name != null ? String(req.body.display_name).trim().slice(0, 120) : undefined;
      const email = req.body?.email != null ? String(req.body.email).trim().slice(0, 190) : undefined;
      const notify_email = req.body?.notify_email != null ? (req.body.notify_email ? 1 : 0) : undefined;
      const sets = [];
      const params = [];
      if (display_name !== undefined) {
        sets.push('display_name = ?');
        params.push(display_name);
      }
      if (email !== undefined) {
        sets.push('email = ?');
        params.push(email || null);
      }
      if (notify_email !== undefined) {
        sets.push('notify_email = ?');
        params.push(notify_email);
      }
      if (!sets.length) return res.status(400).json({ success: false, message: 'Nothing to update.' });
      params.push(req.admin.id);
      await pool.execute(`UPDATE admins SET ${sets.join(', ')} WHERE id = ?`, params);
      return res.json({ success: true });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, message: 'Email already in use.' });
      }
      return res.status(500).json({ success: false, message: 'Update failed.' });
    }
  });

  // -------- Stats (cross-product) --------
  app.get('/admin/api/stats', requireAdmin, async (req, res) => {
    try {
      await ensureSchema();

      // Traffic per product + totals
      const centralToday = await countTrafficToday(pool) ?? 0;
      const central7 = await countTrafficDays(pool, 7) ?? 0;
      const schoolToday = await countTrafficToday(schoolPool);
      const formToday = await countTrafficToday(formPool);
      const businessToday = await countTrafficToday(posPool);
      const blogToday = await countTrafficToday(blogPool);

      const sumKnown = (...vals) =>
        vals.reduce((acc, v) => acc + (typeof v === 'number' ? v : 0), 0);

      let trafficToday = sumKnown(centralToday, schoolToday, formToday, businessToday, blogToday);
      let trafficLast7Days = central7; // 7-day still primarily central; extend if needed
      // Prefer school 7d if central empty
      if (!trafficLast7Days && schoolPool) {
        const s7 = await countTrafficDays(schoolPool, 7);
        if (typeof s7 === 'number') trafficLast7Days = s7;
      }

      // School
      let school = {
        enrollments: null,
        new: null,
        accepted: null,
        trafficToday: null,
        error: null
      };
      {
        const [rows, err] = await safeQuery(
          schoolPool,
          `SELECT
             COUNT(*) AS total,
             SUM(status = 'new') AS new_count,
             SUM(status = 'accepted') AS accepted_count
           FROM enrollments`
        );
        if (err) school.error = err;
        else if (rows?.[0]) {
          school.enrollments = Number(rows[0].total) || 0;
          school.new = Number(rows[0].new_count) || 0;
          school.accepted = Number(rows[0].accepted_count) || 0;
        }
        school.trafficToday = schoolToday;
      }

      // Form
      let form = { users: null, forms: null, submissions: null, trafficToday: null, error: null };
      {
        const [u, ue] = await safeQuery(formPool, 'SELECT COUNT(*) AS c FROM users');
        const [f, fe] = await safeQuery(formPool, 'SELECT COUNT(*) AS c FROM forms');
        const [s, se] = await safeQuery(formPool, 'SELECT COUNT(*) AS c FROM form_submission');
        if (ue || fe || se) form.error = ue || fe || se;
        form.users = u?.[0] ? Number(u[0].c) : null;
        form.forms = f?.[0] ? Number(f[0].c) : null;
        form.submissions = s?.[0] ? Number(s[0].c) : null;
      }

      // Business / POS
      let business = { vendors: null, staff: null, outlets: null, trafficToday: null, error: null };
      {
        const [v, ve] = await safeQuery(posPool, 'SELECT COUNT(*) AS c FROM vendors');
        const [st, ste] = await safeQuery(posPool, 'SELECT COUNT(*) AS c FROM staffs');
        const [o, oe] = await safeQuery(posPool, 'SELECT COUNT(*) AS c FROM outlets');
        if (ve || ste || oe) business.error = ve || ste || oe;
        business.vendors = v?.[0] ? Number(v[0].c) : null;
        business.staff = st?.[0] ? Number(st[0].c) : null;
        business.outlets = o?.[0] ? Number(o[0].c) : null;
      }

      // Blog
      let blog = { posts: null, trafficToday: null, error: null };
      {
        const [p, pe] = await safeQuery(blogPool, 'SELECT COUNT(*) AS c FROM posts');
        if (pe) blog.error = pe;
        blog.posts = p?.[0] ? Number(p[0].c) : null;
        blog.trafficToday = blogToday;
      }
      form.trafficToday = formToday;
      business.trafficToday = businessToday;


      // Vendor follow-ups due
      let followupsDue = 0;
      try {
        const [r] = await pool.query(
          `SELECT COUNT(DISTINCT vendor_followup_id) AS c FROM vendor_notes
           WHERE next_follow_up_at IS NOT NULL AND next_follow_up_at <= NOW()`
        );
        followupsDue = Number(r[0]?.c) || 0;
      } catch { /* */ }

      return res.json({
        success: true,
        stats: {
          trafficToday,
          trafficLast7Days,
          trafficBreakdown: {
            central: centralToday,
            school: schoolToday,
            form: formToday,
            business: businessToday,
            blog: blogToday
          },
          followupsDue,
          school,
          form,
          business,
          blog,
          links: {
            schoolAdmin: env('SCHOOL_ADMIN_URL', 'https://school.techservice.ng/admin'),
            businessAdmin: env('BUSINESS_ADMIN_URL', 'https://business.techservice.ng/admin'),
            blogAdmin: env('BLOG_ADMIN_URL', 'https://blog.techservice.ng/admin'),
            formDashboard: env('FORM_URL', 'https://forms.techservice.ng'),
            businessUrl: env('BUSINESS_URL', 'https://business.techservice.ng'),
            blogUrl: env('BLOG_URL', 'https://blog.techservice.ng')
          }
        }
      });
    } catch (err) {
      console.error('[central-admin] stats:', err.message);
      return res.status(500).json({ success: false, message: 'Could not load stats.' });
    }
  });

  // -------- Traffic (central site) --------
  app.get('/admin/api/traffic', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      await ensureSchema();
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      let from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 7 * 86400000);
      let to = req.query.to ? new Date(req.query.to) : new Date();
      if (Number.isNaN(from.getTime())) from = new Date(Date.now() - 7 * 86400000);
      if (Number.isNaN(to.getTime())) to = new Date();

      const baseWhere = `WHERE date_time >= ? AND date_time <= ? AND ${FACEBOOK_IP_FILTER}`;
      const params = [from, to];

      const [countRows] = await pool.query(`SELECT COUNT(*) AS total FROM traffic ${baseWhere}`, params);
      const [rows] = await pool.query(
        `SELECT id, url, url_referal, ip_addr, user_agent, date_time, date_int, date
         FROM traffic ${baseWhere}
         ORDER BY date_time DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      const [byUrl] = await pool.query(
        `SELECT url, COUNT(*) AS hits FROM traffic ${baseWhere} GROUP BY url ORDER BY hits DESC LIMIT 20`,
        params
      );

      return res.json({
        success: true,
        total: countRows[0].total,
        limit,
        offset,
        from: from.toISOString(),
        to: to.toISOString(),
        topUrls: byUrl,
        traffic: rows,
        source: 'techservice.ng'
      });
    } catch (err) {
      console.error('[central-admin] traffic:', err.message);
      return res.status(500).json({ success: false, message: 'Could not load traffic.' });
    }
  });

  // Optional: school traffic proxy
  app.get('/admin/api/traffic/school', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const [rows, err] = await safeQuery(
        schoolPool,
        `SELECT id, url, url_referal, ip_addr, date_time, date
         FROM traffic
         WHERE ${FACEBOOK_IP_FILTER}
         ORDER BY date_time DESC
         LIMIT ?`,
        [limit]
      );
      if (err) return res.status(502).json({ success: false, message: `School DB: ${err}` });
      return res.json({ success: true, traffic: rows || [], source: 'school' });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load school traffic.' });
    }
  });

  // -------- Users across products --------
  app.get('/admin/api/users/school', requireAdmin, async (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const where = [];
      const params = [];
      if (status) {
        where.push('status = ?');
        params.push(status);
      }
      if (q) {
        where.push('(full_name LIKE ? OR email LIKE ? OR phone LIKE ? OR application_reference LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const [countRows, cerr] = await safeQuery(
        schoolPool,
        `SELECT COUNT(*) AS total FROM enrollments ${whereSql}`,
        params
      );
      if (cerr) return res.status(502).json({ success: false, message: `School DB: ${cerr}` });
      const [rows, err] = await safeQuery(
        schoolPool,
        `SELECT id, application_reference, full_name, email, phone, course_slug, course_name, status, learning_mode, created_at
         FROM enrollments ${whereSql}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      if (err) return res.status(502).json({ success: false, message: `School DB: ${err}` });
      return res.json({
        success: true,
        total: countRows?.[0]?.total || 0,
        limit,
        offset,
        enrollments: rows || []
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load school enrollments.' });
    }
  });

  app.get('/admin/api/users/form', requireAdmin, async (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const [countRows, cerr] = await safeQuery(formPool, 'SELECT COUNT(*) AS total FROM users');
      if (cerr) return res.status(502).json({ success: false, message: `Form DB: ${cerr}` });
      const [rows, err] = await safeQuery(
        formPool,
        `SELECT id, email, fullname, uid, status, date, email_notifications
         FROM users
         ORDER BY id DESC
         LIMIT ? OFFSET ?`,
        [limit, offset]
      );
      if (err) return res.status(502).json({ success: false, message: `Form DB: ${err}` });
      return res.json({ success: true, total: countRows?.[0]?.total || 0, users: rows || [] });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load form users.' });
    }
  });

  app.get('/admin/api/users/business', requireAdmin, async (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const where = [];
      const params = [];
      if (q) {
        where.push('(fullname LIKE ? OR email LIKE ? OR store_name LIKE ? OR uid LIKE ?)');
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const [countRows, cerr] = await safeQuery(posPool, `SELECT COUNT(*) AS total FROM vendors ${whereSql}`, params);
      if (cerr) return res.status(502).json({ success: false, message: `POS DB: ${cerr}` });
      const [rows, err] = await safeQuery(
        posPool,
        `SELECT id, uid, fullname, email, store_name, store_phone, plan, type, email_verified, date
         FROM vendors ${whereSql}
         ORDER BY id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      if (err) return res.status(502).json({ success: false, message: `POS DB: ${err}` });
      return res.json({ success: true, total: countRows?.[0]?.total || 0, vendors: rows || [] });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load business vendors.' });
    }
  });

  // -------- Vendor follow-ups (business CRM) --------
  app.get('/admin/api/followups', requireAdmin, async (req, res) => {
    try {
      await ensureSchema();
      // Sync missing vendors from POS into vendor_followups
      if (posPool) {
        try {
          const [vendors] = await posPool.query(
            `SELECT uid, fullname, email, store_name FROM vendors ORDER BY id DESC LIMIT 500`
          );
          for (const v of vendors || []) {
            await pool.execute(
              `INSERT IGNORE INTO vendor_followups (vendor_uid, vendor_email, vendor_name, store_name, status)
               VALUES (?, ?, ?, ?, 'new')`,
              [v.uid, v.email || null, v.fullname || null, v.store_name || null]
            );
          }
        } catch (e) {
          console.warn('[central-admin] vendor sync:', e.message);
        }
      }

      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const due = req.query.due === '1' || req.query.due === 'true';
      const where = [];
      const params = [];
      if (status) {
        where.push('vf.status = ?');
        params.push(status);
      }
      if (due) {
        where.push(`EXISTS (
          SELECT 1 FROM vendor_notes vn
          WHERE vn.vendor_followup_id = vf.id
            AND vn.next_follow_up_at IS NOT NULL
            AND vn.next_follow_up_at <= NOW()
        )`);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const [rows] = await pool.query(
        `SELECT vf.*,
           (SELECT vn.next_follow_up_at FROM vendor_notes vn
            WHERE vn.vendor_followup_id = vf.id AND vn.next_follow_up_at IS NOT NULL
            ORDER BY vn.created_at DESC LIMIT 1) AS next_follow_up_at,
           (SELECT vn.outcome FROM vendor_notes vn
            WHERE vn.vendor_followup_id = vf.id
            ORDER BY vn.created_at DESC LIMIT 1) AS last_outcome,
           (SELECT COUNT(*) FROM vendor_notes vn WHERE vn.vendor_followup_id = vf.id) AS note_count
         FROM vendor_followups vf
         ${whereSql}
         ORDER BY COALESCE(
           (SELECT vn.next_follow_up_at FROM vendor_notes vn
            WHERE vn.vendor_followup_id = vf.id AND vn.next_follow_up_at IS NOT NULL
            ORDER BY vn.created_at DESC LIMIT 1),
           vf.updated_at
         ) ASC
         LIMIT 200`,
        params
      );
      return res.json({ success: true, followups: rows });
    } catch (err) {
      console.error('[central-admin] followups:', err.message);
      return res.status(500).json({ success: false, message: 'Could not load follow-ups.' });
    }
  });

  app.get('/admin/api/followups/:id/notes', requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const [rows] = await pool.query(
        `SELECT id, vendor_followup_id, admin_id, admin_username, note, outcome, next_follow_up_at, created_at
         FROM vendor_notes WHERE vendor_followup_id = ? ORDER BY created_at DESC LIMIT 100`,
        [id]
      );
      return res.json({ success: true, notes: rows });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load notes.' });
    }
  });

  app.post('/admin/api/followups/:id/notes', requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const note = String(req.body?.note || '').trim();
      const outcome = String(req.body?.outcome || 'other');
      const nextFollow = req.body?.next_follow_up_at ? new Date(req.body.next_follow_up_at) : null;
      const newStatus = req.body?.status ? String(req.body.status) : null;
      if (!note) return res.status(400).json({ success: false, message: 'Note is required.' });
      const validOutcomes = ['reached', 'no_answer', 'voicemail', 'promised_pay', 'paid', 'not_interested', 'callback', 'other'];
      if (!validOutcomes.includes(outcome)) {
        return res.status(400).json({ success: false, message: 'Invalid outcome.' });
      }

      await pool.execute(
        `INSERT INTO vendor_notes (vendor_followup_id, admin_id, admin_username, note, outcome, next_follow_up_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          id,
          req.admin.id,
          req.admin.username,
          note,
          outcome,
          nextFollow && !Number.isNaN(nextFollow.getTime()) ? nextFollow : null
        ]
      );

      if (newStatus) {
        const validStatus = ['new', 'contacted', 'demo', 'trial', 'active', 'churned', 'not_interested'];
        if (validStatus.includes(newStatus)) {
          await pool.execute('UPDATE vendor_followups SET status = ? WHERE id = ?', [newStatus, id]);
        }
      } else if (outcome === 'reached' || outcome === 'callback') {
        await pool.execute(
          `UPDATE vendor_followups SET status = IF(status = 'new', 'contacted', status) WHERE id = ?`,
          [id]
        );
      } else if (outcome === 'not_interested') {
        await pool.execute(`UPDATE vendor_followups SET status = 'not_interested' WHERE id = ?`, [id]);
      }

      await logActivity(
        req.admin,
        'add_vendor_note',
        'vendor_followup',
        id,
        { outcome, note_preview: note.slice(0, 120) },
        clientIp(req)
      );

      return res.json({ success: true });
    } catch (err) {
      console.error('[central-admin] add note:', err.message);
      return res.status(500).json({ success: false, message: 'Could not save note.' });
    }
  });

  app.patch('/admin/api/followups/:id', requireAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const sets = [];
      const params = [];
      if (req.body?.status) {
        sets.push('status = ?');
        params.push(String(req.body.status));
      }
      if (req.body?.assigned_to !== undefined) {
        sets.push('assigned_to = ?');
        params.push(req.body.assigned_to ? Number(req.body.assigned_to) : null);
      }
      if (!sets.length) return res.status(400).json({ success: false, message: 'Nothing to update.' });
      params.push(id);
      await pool.execute(`UPDATE vendor_followups SET ${sets.join(', ')} WHERE id = ?`, params);
      await logActivity(req.admin, 'update_vendor_followup', 'vendor_followup', id, req.body, clientIp(req));
      return res.json({ success: true });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Update failed.' });
    }
  });


  // -------- Super admin: delete form user / business vendor --------
  app.delete('/admin/api/users/form/:id', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id.' });
      if (!formPool) return res.status(502).json({ success: false, message: 'Form DB not configured.' });
      const [rows] = await formPool.query('SELECT id, email, uid, fullname FROM users WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) return res.status(404).json({ success: false, message: 'User not found.' });
      const user = rows[0];
      // Clean related data best-effort
      try {
        if (user.uid) {
          await formPool.execute('DELETE FROM forms WHERE owner_id = ?', [user.uid]);
          await formPool.execute('DELETE FROM form_submission WHERE owner_id = ?', [user.uid]);
          await formPool.execute('DELETE FROM sessions WHERE uid = ?', [user.uid]);
          await formPool.execute('DELETE FROM webhooks WHERE owner_id = ?', [user.uid]);
        }
      } catch (e) {
        console.warn('[central-admin] form cascade:', e.message);
      }
      await formPool.execute('DELETE FROM users WHERE id = ?', [id]);
      await logActivity(req.admin, 'delete_form_user', 'form_user', id, { email: user.email, fullname: user.fullname }, clientIp(req));
      return res.json({ success: true });
    } catch (err) {
      console.error('[central-admin] delete form user:', err.message);
      return res.status(500).json({ success: false, message: 'Could not delete form user.' });
    }
  });

  app.delete('/admin/api/users/business/:id', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) return res.status(400).json({ success: false, message: 'Invalid id.' });
      if (!posPool) return res.status(502).json({ success: false, message: 'POS DB not configured.' });
      const [rows] = await posPool.query(
        'SELECT id, uid, fullname, email, store_name FROM vendors WHERE id = ? LIMIT 1',
        [id]
      );
      if (!rows.length) return res.status(404).json({ success: false, message: 'Vendor not found.' });
      const vendor = rows[0];
      const uid = vendor.uid;
      // Best-effort cascade for common POS tables keyed by vendor uid
      const tables = [
        'staffs', 'outlets', 'products', 'orders', 'sales', 'clients', 'bookings',
        'lodging', 'services', 'spaces', 'logs', 'sync', 'updates', 'delete'
      ];
      for (const t of tables) {
        try {
          await posPool.execute(`DELETE FROM \`${t}\` WHERE vendor = ?`, [uid]);
        } catch (e) {
          /* table may not exist or different schema */
        }
      }
      await posPool.execute('DELETE FROM vendors WHERE id = ?', [id]);
      try {
        await pool.execute('DELETE FROM vendor_followups WHERE vendor_uid = ?', [uid]);
      } catch { /* */ }
      await logActivity(
        req.admin,
        'delete_vendor',
        'vendor',
        id,
        { uid, email: vendor.email, fullname: vendor.fullname, store_name: vendor.store_name },
        clientIp(req)
      );
      return res.json({ success: true });
    } catch (err) {
      console.error('[central-admin] delete vendor:', err.message);
      return res.status(500).json({ success: false, message: 'Could not delete vendor.' });
    }
  });

  // -------- Activity --------
  app.get('/admin/api/activity', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      await ensureSchema();
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      const [countRows] = await pool.query('SELECT COUNT(*) AS total FROM admin_activity_logs');
      const [rows] = await pool.query(
        `SELECT id, admin_id, admin_username, action, entity_type, entity_id, details, ip_addr, created_at
         FROM admin_activity_logs
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
        [limit, offset]
      );
      const activity = rows.map((r) => ({
        ...r,
        details: typeof r.details === 'string' ? JSON.parse(r.details) : r.details
      }));
      return res.json({ success: true, total: countRows[0].total, activity });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load activity.' });
    }
  });

  // -------- Admins CRUD --------
  app.get('/admin/api/admins', requireAdmin, requireSuperAdmin, async (_req, res) => {
    try {
      const [rows] = await pool.query(
        `SELECT id, username, display_name, email, role, is_active, notify_email, created_at, last_login_at
         FROM admins ORDER BY id ASC`
      );
      return res.json({ success: true, admins: rows });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Could not load admins.' });
    }
  });

  app.post('/admin/api/admins', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      const username = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      const display_name = String(req.body?.display_name || username).trim().slice(0, 120);
      const email = req.body?.email ? String(req.body.email).trim().slice(0, 190) : null;
      const role = VALID_ADMIN_ROLES.includes(req.body?.role) ? req.body.role : 'admin';
      if (!username || password.length < 8) {
        return res.status(400).json({ success: false, message: 'Username and password (8+ chars) required.' });
      }
      const hash = await hashPassword(password);
      const [result] = await pool.execute(
        `INSERT INTO admins (username, password_hash, display_name, email, role) VALUES (?, ?, ?, ?, ?)`,
        [username, hash, display_name, email, role]
      );
      await logActivity(req.admin, 'create_admin', 'admin', result.insertId, { username, role }, clientIp(req));
      return res.json({ success: true, id: result.insertId });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, message: 'Username or email already exists.' });
      }
      return res.status(500).json({ success: false, message: 'Could not create admin.' });
    }
  });

  app.patch('/admin/api/admins/:id', requireAdmin, requireSuperAdmin, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const sets = [];
      const params = [];
      if (req.body?.display_name != null) {
        sets.push('display_name = ?');
        params.push(String(req.body.display_name).trim().slice(0, 120));
      }
      if (req.body?.email !== undefined) {
        sets.push('email = ?');
        params.push(req.body.email ? String(req.body.email).trim().slice(0, 190) : null);
      }
      if (req.body?.role && VALID_ADMIN_ROLES.includes(req.body.role)) {
        sets.push('role = ?');
        params.push(req.body.role);
      }
      if (req.body?.is_active !== undefined) {
        sets.push('is_active = ?');
        params.push(req.body.is_active ? 1 : 0);
      }
      if (req.body?.password && String(req.body.password).length >= 8) {
        sets.push('password_hash = ?');
        params.push(await hashPassword(String(req.body.password)));
      }
      if (!sets.length) return res.status(400).json({ success: false, message: 'Nothing to update.' });
      params.push(id);
      await pool.execute(`UPDATE admins SET ${sets.join(', ')} WHERE id = ?`, params);
      await logActivity(req.admin, 'update_admin', 'admin', id, req.body, clientIp(req));
      return res.json({ success: true });
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Update failed.' });
    }
  });

  app.get('/admin/api/mail-status', requireAdmin, (req, res) => {
    res.json({ success: true, configured: mailConfigured() });
  });

  console.log('[central-admin] Registered at /admin (DB:', centralDb, ')');
  return { pool, ensureSchema, requireAdmin };
}

export default registerCentralAdmin;
