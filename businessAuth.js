import crypto from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(crypto.scrypt);

const TOKEN_TTL_SECONDS = 60 * 60 * 12;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map();

async function passwordHash(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = (await scryptAsync(password, salt, 64)).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

async function verifyPassword(password, stored) {
  const [algorithm, salt, expected] = String(stored || "").split(":");
  if (algorithm !== "scrypt" || !salt || !expected) return false;
  const actual = Buffer.from((await scryptAsync(password, salt, 64)).toString("hex"), "hex");
  const target = Buffer.from(expected, "hex");
  return actual.length === target.length && crypto.timingSafeEqual(actual, target);
}

function signToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS })).toString("base64url");
  const input = `${header}.${body}`;
  const signature = crypto.createHmac("sha256", secret).update(input).digest("base64url");
  return `${input}.${signature}`;
}

function verifyToken(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const input = `${parts[0]}.${parts[1]}`;
  const expected = crypto.createHmac("sha256", secret).update(input).digest();
  let actual;
  try { actual = Buffer.from(parts[2], "base64url"); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload.exp > Math.floor(Date.now() / 1000) ? payload : null;
  } catch { return null; }
}

function tooManyAttempts(key) {
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter((time) => now - time < LOGIN_WINDOW_MS);
  if (recent.length >= LOGIN_MAX_ATTEMPTS) return true;
  recent.push(now);
  loginAttempts.set(key, recent);
  if (loginAttempts.size > 5000) {
    for (const [entry, times] of loginAttempts) if (!times.some((time) => now - time < LOGIN_WINDOW_MS)) loginAttempts.delete(entry);
  }
  return false;
}

export async function initializeBusinessAuthSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS nela_business_owners (
      id BIGSERIAL PRIMARY KEY,
      full_name VARCHAR(180) NOT NULL,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE nela_businesses ADD COLUMN IF NOT EXISTS tax_id VARCHAR(9);
    CREATE UNIQUE INDEX IF NOT EXISTS nela_businesses_tax_id_unique_idx
      ON nela_businesses(tax_id) WHERE tax_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS nela_business_staff (
      id BIGSERIAL PRIMARY KEY,
      business_id BIGINT NOT NULL REFERENCES nela_businesses(id) ON DELETE CASCADE,
      full_name VARCHAR(180) NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (business_id, full_name)
    );
    -- Older installations may already have this table without the unique constraint.
    -- Remove exact duplicate names before adding the index required by ON CONFLICT.
    DELETE FROM nela_business_staff a
    USING nela_business_staff b
    WHERE a.business_id = b.business_id
      AND a.full_name = b.full_name
      AND a.id > b.id;
    CREATE UNIQUE INDEX IF NOT EXISTS nela_business_staff_business_full_name_uidx
      ON nela_business_staff (business_id, full_name);
    ALTER TABLE nela_businesses ADD COLUMN IF NOT EXISTS owner_id BIGINT
      REFERENCES nela_business_owners(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS nela_businesses_owner_id_idx ON nela_businesses(owner_id);

    CREATE TABLE IF NOT EXISTS nela_subscription_plans (
      id BIGSERIAL PRIMARY KEY,
      code VARCHAR(40) NOT NULL UNIQUE,
      name VARCHAR(100) NOT NULL,
      billing_period VARCHAR(20) NOT NULL DEFAULT 'month',
      price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
      trial_days INTEGER NOT NULL DEFAULT 14 CHECK (trial_days >= 0),
      limits JSONB NOT NULL DEFAULT '{}'::jsonb,
      features JSONB NOT NULL DEFAULT '{}'::jsonb,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO nela_subscription_plans (code,name,billing_period,price_cents,trial_days,limits,features)
    VALUES ('starter','Starter','month',0,14,
      '{"locations":1,"employees":3,"monthlyBookings":100,"monthlyAiMessages":300}'::jsonb,
      '{"onlineBooking":true,"calendar":true,"analytics":true,"aiReceptionist":true,"staffManagement":true}'::jsonb)
    ON CONFLICT (code) DO NOTHING;

    CREATE TABLE IF NOT EXISTS nela_business_subscriptions (
      id BIGSERIAL PRIMARY KEY,
      business_id BIGINT NOT NULL UNIQUE REFERENCES nela_businesses(id) ON DELETE CASCADE,
      plan_id BIGINT NOT NULL REFERENCES nela_subscription_plans(id),
      status VARCHAR(24) NOT NULL DEFAULT 'trialing'
        CHECK (status IN ('trialing','active','past_due','cancelled','expired','paused')),
      trial_started_at TIMESTAMPTZ,
      trial_ends_at TIMESTAMPTZ,
      current_period_start TIMESTAMPTZ,
      current_period_end TIMESTAMPTZ,
      cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
      provider VARCHAR(40),
      provider_customer_id VARCHAR(180),
      provider_subscription_id VARCHAR(180),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export function mountBusinessAuthRoutes(app, { pool, requireDatabase, cleanString }) {
  const authSecret = process.env.NELA_AUTH_SECRET;
  const requireOwner = async (req, res, next) => {
    if (!authSecret) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED", message: "NELA_AUTH_SECRET is not configured." });
    const token = req.get("authorization")?.replace(/^Bearer\s+/i, "");
    const claims = verifyToken(token, authSecret);
    if (!claims?.ownerId || !claims?.businessId) return res.status(401).json({ error: "UNAUTHORIZED" });
    try {
      const result = await pool.query(
        "SELECT id, public_code, display_name, status FROM nela_businesses WHERE id = $1 AND owner_id = $2",
        [claims.businessId, claims.ownerId]
      );
      if (!result.rowCount) return res.status(403).json({ error: "BUSINESS_ACCESS_DENIED" });
      req.nelaOwner = { ownerId: claims.ownerId, business: result.rows[0] };
      next();
    } catch (error) {
      console.error("NELA owner authorization failed:", error.message);
      return res.status(500).json({ error: "AUTHORIZATION_FAILED" });
    }
  };

  app.post("/api/businesses/register", requireDatabase, async (req, res) => {
    if (!authSecret) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED", message: "Ο διαχειριστής πρέπει να ορίσει το NELA_AUTH_SECRET." });
    const body = req.body || {};
    const ownerName = cleanString(body.ownerName, 180);
    const email = cleanString(body.email, 254).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    const displayName = cleanString(body.businessName || body.displayName, 180);
    const category = cleanString(body.category, 100);
    const taxId = String(body.taxId || "").replace(/\D/g, "");
    const isValidGreekTaxId = (value) => {
      if (!/^\d{9}$/.test(value) || /^0+$/.test(value)) return false;
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += Number(value[i]) * (2 ** (8 - i));
      return (sum % 11) % 10 === Number(value[8]);
    };
    const staffNames = [...new Set((Array.isArray(body.staffNames) ? body.staffNames : [])
      .map((name) => cleanString(name, 180)).filter(Boolean))].slice(0, 100);
    if (!isValidGreekTaxId(taxId)) {
      return res.status(400).json({ error: "INVALID_TAX_ID", message: "Το ΑΦΜ δεν είναι έγκυρο. Έλεγξε τα 9 ψηφία." });
    }
    if (!ownerName || !displayName || !category || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 10) {
      return res.status(400).json({ error: "INVALID_REGISTRATION", message: "Συμπλήρωσε τα υποχρεωτικά πεδία και βάλε κωδικό τουλάχιστον 10 χαρακτήρων." });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const owner = await client.query(
        "INSERT INTO nela_business_owners (full_name,email,password_hash,email_verified_at) VALUES ($1,$2,$3,NOW()) RETURNING id,full_name,email",
        [ownerName, email, await passwordHash(password)]
      );
      const services = Array.isArray(body.services) ? body.services : String(body.services || "").split(",").map((x) => x.trim()).filter(Boolean);
      const business = await client.query(
        `INSERT INTO nela_businesses
          (public_code,owner_id,display_name,category,tax_id,address,area,city,postal_code,phone,email,website,description,services,opening_hours,employee_count,status)
         VALUES (LPAD(nextval('nela_business_code_seq')::text,4,'0'),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,'pending_review')
         RETURNING id,public_code,display_name,category,status`,
        [owner.rows[0].id,displayName,category,taxId,cleanString(body.address,240)||null,cleanString(body.area,120)||null,
          cleanString(body.city,120)||null,cleanString(body.postalCode,20)||null,cleanString(body.phone,40)||null,
          email,cleanString(body.website,500)||null,cleanString(body.description,4000)||null,
          JSON.stringify(services.map((item)=>typeof item==="string"?{name:item}:item)),
          JSON.stringify(body.openingHours && typeof body.openingHours==="object"?body.openingHours:{}),
          Number.isInteger(Number(body.employeeCount)) && Number(body.employeeCount)>0 ? Number(body.employeeCount) : null]
      );
      for (const fullName of staffNames) {
        await client.query(
          "INSERT INTO nela_business_staff (business_id,full_name,active) VALUES ($1,$2,TRUE) ON CONFLICT (business_id,full_name) DO NOTHING",
          [business.rows[0].id, fullName]
        );
      }
      const plan = await client.query("SELECT id,trial_days FROM nela_subscription_plans WHERE code='starter' AND active=TRUE");
      if (plan.rowCount) await client.query(
        `INSERT INTO nela_business_subscriptions (business_id,plan_id,status,trial_started_at,trial_ends_at,current_period_start,current_period_end)
         VALUES ($1,$2,'trialing',NOW(),NOW()+($3::text || ' days')::interval,NOW(),NOW()+($3::text || ' days')::interval)`,
        [business.rows[0].id,plan.rows[0].id,plan.rows[0].trial_days]
      );
      await client.query("COMMIT");
      const token = signToken({ ownerId: owner.rows[0].id, businessId: business.rows[0].id }, authSecret);
      return res.status(201).json({
        owner: owner.rows[0],
        business: { ...business.rows[0], code: business.rows[0].public_code },
        token,
        subscription: { plan: "starter", status: "trialing", trialDays: plan.rows[0]?.trial_days ?? 14 },
        message: "Η αίτηση καταχωρίστηκε και περιμένει έγκριση."
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") {
        if (String(error.constraint || "").includes("tax_id")) return res.status(409).json({ error: "TAX_ID_ALREADY_REGISTERED", message: "Το ΑΦΜ χρησιμοποιείται ήδη σε άλλη επιχείρηση." });
        return res.status(409).json({ error: "EMAIL_ALREADY_REGISTERED", message: "Υπάρχει ήδη λογαριασμός με αυτό το email." });
      }
      console.error("NELA business account registration failed:", error.message);
      return res.status(500).json({ error: "BUSINESS_REGISTRATION_FAILED" });
    } finally { client.release(); }
  });

  app.post("/api/businesses/login", requireDatabase, async (req, res) => {
    if (!authSecret) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED" });
    const email = cleanString(req.body?.email,254).toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const ip = req.ip || "unknown";
    if (!email || !password) return res.status(400).json({ error: "CREDENTIALS_REQUIRED" });
    if (tooManyAttempts(`${ip}:${email}`)) return res.status(429).json({ error: "TOO_MANY_ATTEMPTS", message: "Πολλές προσπάθειες. Δοκίμασε ξανά σε 15 λεπτά." });
    try {
      const result = await pool.query(
        `SELECT o.id AS owner_id,o.full_name,o.email,o.password_hash,o.email_verified_at,b.id AS business_id,b.public_code,b.display_name,b.status
         FROM nela_business_owners o JOIN nela_businesses b ON b.owner_id=o.id
         WHERE o.email=$1 ORDER BY b.created_at DESC LIMIT 1`, [email]
      );
      const row = result.rows[0];
      if (!row || !(await verifyPassword(password,row.password_hash))) return res.status(401).json({ error: "INVALID_CREDENTIALS", message: "Λανθασμένο email ή κωδικός." });
      loginAttempts.delete(`${ip}:${email}`);
      return res.json({
        token: signToken({ ownerId:row.owner_id,businessId:row.business_id },authSecret),
        owner:{ id:row.owner_id,name:row.full_name,email:row.email },
        business:{ id:row.business_id,code:row.public_code,displayName:row.display_name,status:row.status }
      });
    } catch (error) {
      console.error("NELA business login failed:",error.message);
      return res.status(500).json({ error:"BUSINESS_LOGIN_FAILED" });
    }
  });

  app.get("/api/businesses/me", requireDatabase, requireOwner, async (req,res) => {
    const result = await pool.query(
      `SELECT b.id,b.public_code,b.display_name,b.category,b.address,b.area,b.city,b.phone,b.email,b.website,b.description,b.services,b.opening_hours,b.employee_count,b.status,
        s.status AS subscription_status,s.trial_ends_at,p.code AS plan_code,p.name AS plan_name,p.limits,p.features
       FROM nela_businesses b
       LEFT JOIN nela_business_subscriptions s ON s.business_id=b.id
       LEFT JOIN nela_subscription_plans p ON p.id=s.plan_id
       WHERE b.id=$1 AND b.owner_id=$2`,
      [req.nelaOwner.business.id,req.nelaOwner.ownerId]
    );
    return res.json({ business:result.rows[0] });
  });
}
