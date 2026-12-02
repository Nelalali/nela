import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { pool } from "./db.js";

const router = express.Router();
const JWT_SECRET = process.env.BUSINESS_JWT_SECRET;

const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const normalizeEmail = (value) => clean(value, 254).toLowerCase();
const publicBusiness = (row) => ({
  id: row.id,
  businessId: row.id,
  code: String(row.public_code).padStart(4, "0"),
  businessName: row.business_name,
  ownerName: row.owner_name,
  category: row.category,
  phone: row.phone,
  address: row.address,
  area: row.area,
  city: row.city,
  postalCode: row.postal_code,
  website: row.website,
  description: row.description,
  services: row.services || [],
  employeeCount: row.employee_count,
  openingHours: row.opening_hours || {},
  status: row.status,
});

function requireDatabase(_req, res, next) {
  if (!pool) return res.status(503).json({ error: "DATABASE_NOT_CONFIGURED", message: "NELA business services require DATABASE_URL." });
  next();
}

function requireAuth(req, res, next) {
  if (!JWT_SECRET) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED" });
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "AUTH_REQUIRED" });
  try {
    req.businessAuth = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "INVALID_SESSION" });
  }
}

function normalizeServices(value) {
  if (Array.isArray(value)) return value.map((item) => clean(item, 120)).filter(Boolean).slice(0, 100);
  return clean(value, 5000).split(",").map((item) => clean(item, 120)).filter(Boolean).slice(0, 100);
}

router.use(requireDatabase);

// Public directory: only approved, active partners are discoverable by customers.
router.get("/directory", async (req, res) => {
  try {
    const term = clean(req.query.q, 120);
    const category = clean(req.query.category, 100);
    const values = [];
    const filters = ["status = 'active'"];
    if (term) {
      const rawWords = term.toLocaleLowerCase("el-GR").match(/[\\p{L}\\p{N}]{2,}/gu) || [];
      const synonymMap = [
        [/κουρεί|barber|κούρεμ/i, ["Barbershop", "Barber", "Κούρεμα"]],
        [/κομμωτ|hair/i, ["Hair Salon", "Κομμωτήριο"]],
        [/λογιστ|account/i, ["Accountant", "Λογιστήριο", "Λογιστικές"]],
        [/οδοντ|dent/i, ["Dentist", "Οδοντίατρος"]],
        [/παιδίατρ|pediatric/i, ["Pediatrician", "Παιδίατρος"]],
        [/κτηνίατρ|vet/i, ["Veterinarian", "Veterinary Clinic"]],
        [/νύχ|νυχ|nail/i, ["Nail Salon", "Nail Studio"]],
      ];
      const expanded = [...rawWords];
      for (const [pattern, synonyms] of synonymMap) if (pattern.test(term)) expanded.push(...synonyms);
      const patterns = [...new Set(expanded)].slice(0, 20).map((word) => `%${word}%`);
      values.push(patterns);
      values.push(term.replace(/\\D/g, "").slice(0, 4));
      filters.push(`(business_name ILIKE ANY($1) OR public_code = $2 OR area ILIKE ANY($1) OR city ILIKE ANY($1) OR address ILIKE ANY($1) OR category ILIKE ANY($1) OR services::text ILIKE ANY($1))`);
    }
    if (category) {
      values.push(category);
      filters.push(`category ILIKE $${values.length}`);
    }
    const result = await pool.query(
      `SELECT * FROM businesses WHERE ${filters.join(" AND ")} ORDER BY business_name LIMIT 50`,
      values
    );
    res.json({ businesses: result.rows.map(publicBusiness) });
  } catch (error) {
    console.error("NELA directory error:", error);
    res.status(500).json({ error: "DIRECTORY_LOOKUP_FAILED" });
  }
});

router.get("/lookup/:term", async (req, res) => {
  try {
    const term = clean(req.params.term, 120);
    const code = term.replace(/\D/g, "");
    let result;
    if (/^\d{1,4}$/.test(term) || /^\d{4}$/.test(code)) {
      result = await pool.query("SELECT * FROM businesses WHERE status='active' AND public_code=$1 LIMIT 2", [code.padStart(4, "0")]);
    } else {
      const words = term.toLocaleLowerCase("el-GR").match(/[\\p{L}\\p{N}]{2,}/gu) || [term];
      const synonyms = [];
      if (/κουρεί|barber|κούρεμ/i.test(term)) synonyms.push("Barbershop","Barber","Κούρεμα");
      if (/κομμωτ|hair/i.test(term)) synonyms.push("Hair Salon","Κομμωτήριο");
      if (/λογιστ|account/i.test(term)) synonyms.push("Accountant","Λογιστήριο","Λογιστικές");
      if (/οδοντ|dent/i.test(term)) synonyms.push("Dentist","Οδοντίατρος");
      if (/παιδίατρ|pediatric/i.test(term)) synonyms.push("Pediatrician","Παιδίατρος");
      if (/κτηνίατρ|vet/i.test(term)) synonyms.push("Veterinarian","Veterinary Clinic");
      if (/νύχ|νυχ|nail/i.test(term)) synonyms.push("Nail Salon","Nail Studio");
      const patterns = [...new Set([...words,...synonyms])].slice(0,20).map((word) => `%${word}%`);
      result = await pool.query(
        `SELECT * FROM businesses WHERE status='active'
         AND (business_name ILIKE ANY($1) OR area ILIKE ANY($1) OR city ILIKE ANY($1) OR address ILIKE ANY($1) OR category ILIKE ANY($1) OR services::text ILIKE ANY($1))
         ORDER BY CASE WHEN business_name ILIKE ANY($1) THEN 0 ELSE 1 END, business_name LIMIT 10`,
        [patterns]
      );
    }
    res.json({ businesses: result.rows.map(publicBusiness) });
  } catch (error) {
    console.error("NELA business lookup error:", error);
    res.status(500).json({ error: "BUSINESS_LOOKUP_FAILED" });
  }
});

router.post("/register", async (req, res) => {
  const businessName = clean(req.body?.businessName, 180);
  const ownerName = clean(req.body?.ownerName, 180);
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || "");
  const category = clean(req.body?.category, 120);
  if (!businessName || !ownerName || !/^\S+@\S+\.\S+$/.test(email) || password.length < 10 || !category) {
    return res.status(400).json({ error: "INVALID_REGISTRATION", message: "Provide business name, owner, valid email, category and a password of at least 10 characters." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(72024001)");
    const duplicate = await client.query("SELECT id FROM businesses WHERE email=$1", [email]);
    if (duplicate.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "EMAIL_ALREADY_REGISTERED" });
    }
    const available = await client.query(
      `SELECT candidate FROM generate_series(5,9999) AS candidate
       WHERE NOT EXISTS (SELECT 1 FROM businesses WHERE public_code=LPAD(candidate::text,4,'0'))
       ORDER BY candidate LIMIT 1`
    );
    if (!available.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "BUSINESS_CODES_EXHAUSTED" });
    }
    const code = String(available.rows[0].candidate).padStart(4, "0");
    const id = randomUUID();
    const passwordHash = await bcrypt.hash(password, 12);
    const services = normalizeServices(req.body?.services);
    const result = await client.query(
      `INSERT INTO businesses
       (id, public_code, business_name, owner_name, email, password_hash, phone, category, address, area, city, postal_code, website, description, services, employee_count, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,'pending_review')
       RETURNING *`,
      [id, code, businessName, ownerName, email, passwordHash, clean(req.body?.phone,40), category, clean(req.body?.address,240), clean(req.body?.area,120), clean(req.body?.city,120), clean(req.body?.postalCode,20), clean(req.body?.website,240), clean(req.body?.description,2000), JSON.stringify(services), clean(req.body?.employeeCount,20)]
    );
    await client.query("COMMIT");
    res.status(201).json({
      business: publicBusiness(result.rows[0]),
      message: "Registration received. The business will appear in the NELA directory after verification.",
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("NELA business registration error:", error);
    res.status(500).json({ error: "BUSINESS_REGISTRATION_FAILED" });
  } finally {
    client.release();
  }
});

router.post("/login", async (req, res) => {
  try {
    if (!JWT_SECRET) return res.status(503).json({ error: "AUTH_NOT_CONFIGURED" });
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || "");
    const result = await pool.query("SELECT * FROM businesses WHERE email=$1 LIMIT 1", [email]);
    const business = result.rows[0];
    if (!business || !(await bcrypt.compare(password, business.password_hash))) {
      return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    }
    if (business.status === "suspended" || business.status === "rejected") {
      return res.status(403).json({ error: "BUSINESS_NOT_ACTIVE", status: business.status });
    }
    const token = jwt.sign({ sub: business.id, type: "business" }, JWT_SECRET, { expiresIn: "12h", issuer: "nela" });
    res.json({ token, business: publicBusiness(business) });
  } catch (error) {
    console.error("NELA business login error:", error);
    res.status(500).json({ error: "BUSINESS_LOGIN_FAILED" });
  }
});

router.get("/me", requireAuth, async (req, res) => {
  const result = await pool.query("SELECT * FROM businesses WHERE id=$1", [req.businessAuth.sub]);
  if (!result.rowCount) return res.status(404).json({ error: "BUSINESS_NOT_FOUND" });
  res.json({ business: publicBusiness(result.rows[0]) });
});

router.patch("/me", requireAuth, async (req, res) => {
  try {
    const fields = {
      businessName: ["business_name", 180],
      ownerName: ["owner_name", 180],
      phone: ["phone", 40],
      category: ["category", 120],
      address: ["address", 240],
      area: ["area", 120],
      city: ["city", 120],
      postalCode: ["postal_code", 20],
      website: ["website", 240],
      description: ["description", 2000],
      employeeCount: ["employee_count", 20],
    };
    const sets = [];
    const values = [];
    for (const [key, [column, max]] of Object.entries(fields)) {
      if (req.body?.[key] !== undefined) {
        values.push(clean(req.body[key], max));
        sets.push(`${column}=$${values.length}`);
      }
    }
    if (req.body?.services !== undefined) {
      values.push(JSON.stringify(normalizeServices(req.body.services)));
      sets.push(`services=$${values.length}::jsonb`);
    }
    if (req.body?.openingHours !== undefined) {
      values.push(JSON.stringify(req.body.openingHours && typeof req.body.openingHours === "object" ? req.body.openingHours : {}));
      sets.push(`opening_hours=$${values.length}::jsonb`);
    }
    if (!sets.length) return res.status(400).json({ error: "NO_UPDATES" });
    values.push(req.businessAuth.sub);
    const result = await pool.query(
      `UPDATE businesses SET ${sets.join(",")}, updated_at=NOW() WHERE id=$${values.length} RETURNING *`,
      values
    );
    if (!result.rowCount) return res.status(404).json({ error: "BUSINESS_NOT_FOUND" });
    res.json({ business: publicBusiness(result.rows[0]) });
  } catch (error) {
    console.error("NELA business update error:", error);
    res.status(500).json({ error: "BUSINESS_UPDATE_FAILED" });
  }
});

router.get("/:id/availability", async (req, res) => {
  try {
    const date = clean(req.query.date, 10);
    const month = clean(req.query.month, 7);
    if (!date && !/^\\d{4}-\\d{2}$/.test(month)) return res.status(400).json({ error: "INVALID_DATE_OR_MONTH" });
    if (date && !/^\\d{4}-\\d{2}-\\d{2}$/.test(date)) return res.status(400).json({ error: "INVALID_DATE" });
    const businessResult = await pool.query("SELECT * FROM businesses WHERE id=$1 AND status='active'", [req.params.id]);
    const business = businessResult.rows[0];
    if (!business) return res.status(404).json({ error: "ACTIVE_BUSINESS_NOT_FOUND" });

    const startDate = date || `${month}-01`;
    const start = new Date(`${startDate}T00:00:00Z`);
    const end = date ? new Date(start.getTime() + 86400000) : new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const booked = await pool.query(
      "SELECT booking_date::text AS date, to_char(booking_time,'HH24:MI') AS time FROM bookings WHERE business_id=$1 AND booking_date >= $2 AND booking_date < $3 AND status='confirmed'",
      [business.id, startDate, end.toISOString().slice(0,10)]
    );
    const occupiedByDate = new Map();
    for (const row of booked.rows) {
      if (!occupiedByDate.has(row.date)) occupiedByDate.set(row.date, new Set());
      occupiedByDate.get(row.date).add(row.time);
    }

    const days = [];
    for (let cursor = new Date(start); cursor < end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      const key = cursor.toISOString().slice(0,10);
      const weekday = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"][cursor.getUTCDay()];
      const hours = business.opening_hours?.[weekday];
      const slots = [];
      if (hours?.open && hours?.close) {
        const [openH,openM]=String(hours.open).split(":").map(Number);
        const [closeH,closeM]=String(hours.close).split(":").map(Number);
        const duration=Math.max(10,Math.min(240,Number(hours.slotMinutes)||30));
        const first=openH*60+openM, last=closeH*60+closeM;
        const occupied=occupiedByDate.get(key)||new Set();
        for(let minute=first;minute+duration<=last;minute+=duration){
          const time=`${String(Math.floor(minute/60)).padStart(2,"0")}:${String(minute%60).padStart(2,"0")}`;
          if(!occupied.has(time)) slots.push(time);
        }
      }
      days.push({ date:key, slots });
    }
    res.json({ business: publicBusiness(business), ...(date ? { date, slots: days[0]?.slots || [] } : { month, days }) });
  } catch (error) {
    console.error("NELA availability error:", error);
    res.status(500).json({ error: "AVAILABILITY_LOOKUP_FAILED" });
  }
});

router.post("/admin/:id/activate", async (req, res) => {
  const supplied = String(req.headers["x-nela-admin-key"] || "");
  if (!process.env.NELA_ADMIN_API_KEY || supplied !== process.env.NELA_ADMIN_API_KEY) {
    return res.status(403).json({ error: "ADMIN_ACCESS_DENIED" });
  }
  try {
    const result = await pool.query(
      "UPDATE businesses SET status='active', updated_at=NOW() WHERE id=$1 RETURNING *",
      [req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "BUSINESS_NOT_FOUND" });
    res.json({ business: publicBusiness(result.rows[0]) });
  } catch (error) {
    console.error("NELA business activation error:", error);
    res.status(500).json({ error: "BUSINESS_ACTIVATION_FAILED" });
  }
});

router.post("/bookings", async (req, res) => {
  const businessCode = clean(req.body?.businessCode, 4).padStart(4, "0");
  const customerName = clean(req.body?.customerName, 180);
  const customerEmail = normalizeEmail(req.body?.customerEmail);
  const customerPhone = clean(req.body?.customerPhone, 40);
  const service = clean(req.body?.service, 180);
  const date = clean(req.body?.date, 10);
  const time = clean(req.body?.time, 5);
  if (!customerName || !service || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: "INVALID_BOOKING_DETAILS" });
  }
  try {
    const found = await pool.query("SELECT * FROM businesses WHERE public_code=$1 AND status='active'", [businessCode]);
    const business = found.rows[0];
    if (!business) return res.status(404).json({ error: "ACTIVE_BUSINESS_NOT_FOUND" });
    const allowedServices = (business.services || []).map((item) => String(item).toLocaleLowerCase());
    if (allowedServices.length && !allowedServices.includes(service.toLocaleLowerCase())) {
      return res.status(400).json({ error: "SERVICE_NOT_OFFERED" });
    }
    const availability = await pool.query(
      "SELECT to_char(booking_time,'HH24:MI') AS time FROM bookings WHERE business_id=$1 AND booking_date=$2 AND status='confirmed'",
      [business.id, date]
    );
    const weekday = ["sunday","monday","tuesday","wednesday","thursday","friday","saturday"][new Date(`${date}T12:00:00Z`).getUTCDay()];
    const hours = business.opening_hours?.[weekday];
    if (!hours?.open || !hours?.close) return res.status(409).json({ error: "BUSINESS_SCHEDULE_NOT_CONFIGURED" });
    const [oh,om]=String(hours.open).split(":").map(Number), [ch,cm]=String(hours.close).split(":").map(Number);
    const duration=Math.max(10,Math.min(240,Number(hours.slotMinutes)||30));
    const requested=time.split(":").map(Number), minute=requested[0]*60+requested[1];
    const start=oh*60+om, end=ch*60+cm;
    const occupied=new Set(availability.rows.map(row=>row.time));
    if (minute<start || minute+duration>end || (minute-start)%duration!==0 || occupied.has(time)) {
      return res.status(409).json({ error: "TIME_SLOT_UNAVAILABLE" });
    }
    const result=await pool.query(
      `INSERT INTO bookings (id,business_id,customer_name,customer_email,customer_phone,service,booking_date,booking_time)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,business_id,customer_name,customer_email,customer_phone,service,booking_date,booking_time,status,created_at`,
      [randomUUID(),business.id,customerName,customerEmail,customerPhone,service,date,time]
    );
    res.status(201).json({ booking: result.rows[0], business: publicBusiness(business) });
  } catch (error) {
    if (error?.code === "23505") return res.status(409).json({ error: "TIME_SLOT_UNAVAILABLE" });
    console.error("NELA booking creation error:", error);
    res.status(500).json({ error: "BOOKING_CREATION_FAILED" });
  }
});

router.patch("/bookings/:id", requireAuth, async (req, res) => {
  const status = clean(req.body?.status, 20).toLowerCase();
  if (!["cancelled","completed","no_show","confirmed"].includes(status)) {
    return res.status(400).json({ error: "INVALID_BOOKING_STATUS" });
  }
  try {
    const result = await pool.query(
      "UPDATE bookings SET status=$1 WHERE id=$2 AND business_id=$3 RETURNING id,business_id,customer_name,customer_email,customer_phone,service,booking_date,booking_time,status,created_at",
      [status, req.params.id, req.businessAuth.sub]
    );
    if (!result.rowCount) return res.status(404).json({ error: "BOOKING_NOT_FOUND" });
    res.json({ booking: result.rows[0] });
  } catch (error) {
    console.error("NELA booking update error:", error);
    res.status(500).json({ error: "BOOKING_UPDATE_FAILED" });
  }
});

router.get("/bookings/business", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id,customer_name,customer_email,customer_phone,service,booking_date,booking_time,status,created_at
       FROM bookings WHERE business_id=$1 ORDER BY booking_date DESC,booking_time DESC LIMIT 500`,
      [req.businessAuth.sub]
    );
    res.json({ bookings: result.rows });
  } catch (error) {
    console.error("NELA business bookings error:", error);
    res.status(500).json({ error: "BOOKINGS_LOOKUP_FAILED" });
  }
});

export default router;
