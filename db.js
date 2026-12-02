import pg from "pg";
import { randomUUID } from "node:crypto";

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL;
export const dbConfigured = Boolean(connectionString);

export const pool = dbConfigured
  ? new Pool({
      connectionString,
      ssl: /sslmode=require/i.test(connectionString) || process.env.DATABASE_SSL === "true"
        ? { rejectUnauthorized: false }
        : undefined,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    })
  : null;

export async function initializeDatabase() {
  if (!pool) {
    console.warn("NELA database is not configured. Set DATABASE_URL to enable business accounts and bookings.");
    return false;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS businesses (
      id UUID PRIMARY KEY,
      public_code CHAR(4) UNIQUE NOT NULL,
      business_name TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      area TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      postal_code TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      services JSONB NOT NULL DEFAULT '[]'::jsonb,
      employee_count TEXT NOT NULL DEFAULT '',
      opening_hours JSONB NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review','active','suspended','rejected')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS businesses_active_directory_idx
      ON businesses (status, category, area);

    CREATE TABLE IF NOT EXISTS bookings (
      id UUID PRIMARY KEY,
      business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '',
      service TEXT NOT NULL,
      booking_date DATE NOT NULL,
      booking_time TIME NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'confirmed'
        CHECK (status IN ('confirmed','cancelled','completed','no_show')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS bookings_business_date_idx
      ON bookings (business_id, booking_date, booking_time);

    CREATE UNIQUE INDEX IF NOT EXISTS bookings_one_active_slot_idx
      ON bookings (business_id, booking_date, booking_time)
      WHERE status = 'confirmed';
  `);

  // Seed only the two launch partners agreed for the initial NELA rollout.
  // Their opening hours remain empty until the business owner configures them.
  const seeds = [
    {
      code: "0001",
      name: "Λογιστήριο Τελεία",
      owner: "NELA Initial Partner",
      email: "seed-accounting-0001@nela.invalid",
      category: "Accountant",
      area: "Ταύρος",
      city: "Αθήνα",
      services: ["Λογιστικές υπηρεσίες", "Φορολογικές δηλώσεις", "Συμβουλευτική"],
    },
    {
      code: "0002",
      name: "Barber Bank",
      owner: "NELA Initial Partner",
      email: "seed-barber-0002@nela.invalid",
      category: "Barbershop",
      area: "Ταύρος",
      city: "Αθήνα",
      services: ["Κούρεμα", "Περιποίηση γενειάδας", "Ξύρισμα"],
    },
  ];

  for (const item of seeds) {
    const existing = await pool.query("SELECT id FROM businesses WHERE public_code = $1", [item.code]);
    if (existing.rowCount) continue;
    const id = randomUUID();
    // Seed-only accounts cannot log in; a real owner account must be linked by an administrator.
    const unusableHash = await (await import("bcryptjs")).default.hash(randomUUID(), 12);
    await pool.query(
      `INSERT INTO businesses
       (id, public_code, business_name, owner_name, email, password_hash, category, area, city, services, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'active')
       ON CONFLICT DO NOTHING`,
      [id, item.code, item.name, item.owner, item.email, unusableHash, item.category, item.area, item.city, JSON.stringify(item.services)]
    );
  }

  return true;
}
