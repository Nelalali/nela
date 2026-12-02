import crypto from "node:crypto";

const loginAttempts = new Map();
const hashPassword = (password, salt = crypto.randomBytes(16).toString("hex")) =>
  `scrypt:${salt}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;

function verifyPassword(password, stored) {
  const [kind, salt, expected] = String(stored || "").split(":");
  if (kind !== "scrypt" || !salt || !expected) return false;
  const actual = Buffer.from(crypto.scryptSync(password, salt, 64).toString("hex"), "hex");
  const target = Buffer.from(expected, "hex");
  return actual.length === target.length && crypto.timingSafeEqual(actual, target);
}

function signToken(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ ...payload, iat: now, exp: now + 8 * 60 * 60 })).toString("base64url");
  const input = header + "." + body;
  return input + "." + crypto.createHmac("sha256", secret).update(input).digest("base64url");
}

function verifyToken(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const input = parts[0] + "." + parts[1];
  const expected = crypto.createHmac("sha256", secret).update(input).digest();
  const actual = Buffer.from(parts[2], "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return claims.exp > Math.floor(Date.now() / 1000) ? claims : null;
  } catch { return null; }
}

export async function initializePlatformAdminSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS nela_platform_admins (
      id BIGSERIAL PRIMARY KEY,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_login_at TIMESTAMPTZ
    );
  `);

  const email = String(process.env.NELA_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.NELA_ADMIN_PASSWORD || "");
  if (email && /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) && password.length >= 14) {
    await pool.query(
      `INSERT INTO nela_platform_admins(email,password_hash)
       VALUES($1,$2)
       ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,active=TRUE,updated_at=NOW()`,
      [email, hashPassword(password)]
    );
    console.log("NELA platform administrator configured.");
  } else {
    console.warn("NELA platform admin is not configured. Set NELA_ADMIN_EMAIL and a NELA_ADMIN_PASSWORD of at least 14 characters in the backend environment.");
  }
}

export function mountPlatformAdminRoutes(app, { pool, requireDatabase }) {
  const secret = process.env.NELA_AUTH_SECRET;

  const requirePlatformAdmin = async (req, res, next) => {
    if (!secret) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED" });
    const claims = verifyToken(req.get("authorization")?.replace(/^Bearer\\s+/i, ""), secret);
    if (!claims?.adminId || claims.role !== "platform_admin") return res.status(401).json({ error: "ADMIN_UNAUTHORIZED" });
    try {
      const result = await pool.query(
        "SELECT id,email FROM nela_platform_admins WHERE id=$1 AND active=TRUE",
        [claims.adminId]
      );
      if (!result.rowCount) return res.status(401).json({ error: "ADMIN_UNAUTHORIZED" });
      req.platformAdmin = result.rows[0];
      return next();
    } catch (error) {
      console.error("NELA platform admin authorization failed:", error.message);
      return res.status(500).json({ error: "ADMIN_AUTHORIZATION_FAILED" });
    }
  };

  app.post("/api/platform-admin/login", requireDatabase, async (req, res) => {
    if (!secret) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED" });
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const key = (req.ip || "unknown") + ":" + email;
    const now = Date.now();
    const recent = (loginAttempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
    if (recent.length >= 8) return res.status(429).json({ error: "TOO_MANY_ATTEMPTS" });
    recent.push(now);
    loginAttempts.set(key, recent);
    try {
      const result = await pool.query(
        "SELECT id,email,password_hash FROM nela_platform_admins WHERE email=$1 AND active=TRUE",
        [email]
      );
      const admin = result.rows[0];
      if (!admin || !verifyPassword(password, admin.password_hash)) {
        return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "Λανθασμένο email ή κωδικός διαχειριστή." });
      }
      loginAttempts.delete(key);
      await pool.query("UPDATE nela_platform_admins SET last_login_at=NOW() WHERE id=$1", [admin.id]);
      return res.json({
        token: signToken({ adminId: admin.id, role: "platform_admin" }, secret),
        admin: { id: admin.id, email: admin.email },
      });
    } catch (error) {
      console.error("NELA platform admin login failed:", error.message);
      return res.status(500).json({ error: "ADMIN_LOGIN_FAILED" });
    }
  });

  app.get("/api/platform-admin/me", requireDatabase, requirePlatformAdmin, (req, res) =>
    res.json({ admin: req.platformAdmin })
  );

  app.get("/api/platform-admin/overview", requireDatabase, requirePlatformAdmin, async (_req, res) => {
    try {
      const [businesses, customers, bookings, today, pending, recent] = await Promise.all([
        pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='active')::int AS active, COUNT(*) FILTER (WHERE status='pending_review')::int AS pending, COUNT(*) FILTER (WHERE status='suspended')::int AS suspended FROM nela_businesses"),
        pool.query("SELECT COUNT(*)::int AS total FROM nela_customers"),
        pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='confirmed')::int AS confirmed, COUNT(*) FILTER (WHERE status='pending')::int AS pending, COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled FROM nela_bookings"),
        pool.query("SELECT COUNT(*)::int AS total FROM nela_bookings WHERE starts_at >= date_trunc('day', NOW()) AND starts_at < date_trunc('day', NOW()) + INTERVAL '1 day'"),
        pool.query("SELECT COUNT(*)::int AS total FROM nela_businesses WHERE status='pending_review'"),
        pool.query("SELECT id,display_name,category,city,status,created_at FROM nela_businesses ORDER BY created_at DESC LIMIT 6"),
      ]);
      return res.json({
        businesses: businesses.rows[0],
        customers: customers.rows[0],
        bookings: bookings.rows[0],
        todayBookings: today.rows[0].total,
        pendingApprovals: pending.rows[0].total,
        recentBusinesses: recent.rows,
        server: { uptimeSeconds: Math.floor(process.uptime()), node: process.version },
      });
    } catch (error) {
      console.error("NELA admin overview failed:", error.message);
      return res.status(500).json({ error: "ADMIN_OVERVIEW_FAILED" });
    }
  });

  app.get("/api/platform-admin/businesses", requireDatabase, requirePlatformAdmin, async (_req, res) => {
    try {
      const result = await pool.query(
        `SELECT b.id,b.public_code,b.display_name,b.category,b.city,b.email,b.status,b.created_at,
          o.email AS owner_email,s.status AS subscription_status,p.name AS plan_name
         FROM nela_businesses b
         LEFT JOIN nela_business_owners o ON o.id=b.owner_id
         LEFT JOIN nela_business_subscriptions s ON s.business_id=b.id
         LEFT JOIN nela_subscription_plans p ON p.id=s.plan_id
         ORDER BY b.created_at DESC LIMIT 500`
      );
      return res.json({ businesses: result.rows });
    } catch (error) {
      console.error("NELA admin businesses failed:", error.message);
      return res.status(500).json({ error: "ADMIN_BUSINESSES_FAILED" });
    }
  });

  app.patch("/api/platform-admin/businesses/:id/status", requireDatabase, requirePlatformAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const status = String(req.body?.status || "");
    if (!Number.isSafeInteger(id) || id < 1 || !["active", "rejected", "suspended", "pending_review"].includes(status)) {
      return res.status(400).json({ error: "INVALID_BUSINESS_STATUS" });
    }
    try {
      const result = await pool.query(
        "UPDATE nela_businesses SET status=$2,updated_at=NOW() WHERE id=$1 RETURNING id,display_name,status",
        [id, status]
      );
      if (!result.rowCount) return res.status(404).json({ error: "BUSINESS_NOT_FOUND" });
      return res.json({ business: result.rows[0] });
    } catch (error) {
      console.error("NELA admin business status update failed:", error.message);
      return res.status(500).json({ error: "BUSINESS_STATUS_UPDATE_FAILED" });
    }
  });

  app.get("/api/platform-admin/bookings", requireDatabase, requirePlatformAdmin, async (_req, res) => {
    try {
      const result = await pool.query(
        `SELECT b.id,b.customer_name,b.customer_email,b.service_name,b.employee_name,b.starts_at,b.ends_at,b.status,b.created_at,
          bs.display_name AS business_name,bs.public_code
         FROM nela_bookings b JOIN nela_businesses bs ON bs.id=b.business_id
         ORDER BY b.starts_at DESC LIMIT 500`
      );
      return res.json({ bookings: result.rows });
    } catch (error) {
      console.error("NELA admin bookings failed:", error.message);
      return res.status(500).json({ error: "ADMIN_BOOKINGS_FAILED" });
    }
  });

  app.get("/api/platform-admin/diagnostics", requireDatabase, requirePlatformAdmin, async (_req, res) => {
    const started = Date.now();
    try {
      await pool.query("SELECT 1");
      return res.json({
        database: { status: "connected", responseMs: Date.now() - started },
        ai: {
          configuredProviders: [
            process.env.GROQ_API_KEY ? "Groq" : null,
            process.env.GEMINI_API_KEY ? "Gemini" : null,
            process.env.OPENAI_API_KEY ? "OpenAI" : null,
            process.env.ANTHROPIC_API_KEY ? "Claude" : null,
          ].filter(Boolean),
        },
        backend: { status: "online", uptimeSeconds: Math.floor(process.uptime()), node: process.version },
        checkedAt: new Date().toISOString(),
      });
    } catch (error) {
      return res.status(503).json({
        database: { status: "error", message: "Database check failed." },
        backend: { status: "online" },
        checkedAt: new Date().toISOString(),
      });
    }
  });
}
