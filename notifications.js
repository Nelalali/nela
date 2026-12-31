const validEmail = value => /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(value || ""));
function normalizePhone(value) {
  let phone = String(value || "").replace(/[\\s().-]/g, "");
  if (phone.startsWith("00")) phone = "+" + phone.slice(2);
  if (/^69\\d{8}$/.test(phone)) phone = "+30" + phone;
  if (/^30\\d{10}$/.test(phone)) phone = "+" + phone;
  return /^\\+[1-9]\\d{7,14}$/.test(phone) ? phone : "";
}
function dateLabel(value) {
  return new Intl.DateTimeFormat("el-GR", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Athens" }).format(new Date(value));
}
function messageFor(event, booking, businessName) {
  const when = dateLabel(booking.starts_at);
  const service = booking.service_name || "Ραντεβού";
  if (event === "reminder") return {
    subject: "Υπενθύμιση ραντεβού NELA",
    text: `Υπενθύμιση: έχεις ραντεβού για ${service} στην επιχείρηση ${businessName} στις ${when}.`
  };
  if (event === "cancelled") return {
    subject: "Ακύρωση ραντεβού NELA",
    text: `Το ραντεβού για ${service} στην επιχείρηση ${businessName}, στις ${when}, ακυρώθηκε.`
  };
  return {
    subject: "Επιβεβαίωση ραντεβού NELA",
    text: `Το ραντεβού σου για ${service} στην επιχείρηση ${businessName} επιβεβαιώθηκε για ${when}.`
  };
}
async function sendEmail(to, subject, text) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS || !process.env.SMTP_FROM) {
    const error = new Error("EMAIL_PROVIDER_NOT_CONFIGURED"); error.waitingForConfig = true; throw error;
  }
  const nodemailer = (await import("nodemailer")).default;
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
  try { await transport.sendMail({ from: process.env.SMTP_FROM, to, subject, text }); }
  finally { transport.close(); }
}
async function sendSms(to, text) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM_NUMBER;
  if (!sid || !token || !from) { const error = new Error("SMS_PROVIDER_NOT_CONFIGURED"); error.waitingForConfig = true; throw error; }
  const body = new URLSearchParams({ To: to, From: from, Body: text });
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(sid + ":" + token).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  if (!response.ok) throw new Error("TWILIO_SEND_FAILED_" + response.status);
}
export async function initializeNotificationSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS nela_notification_outbox (
      id BIGSERIAL PRIMARY KEY,
      booking_id BIGINT NOT NULL REFERENCES nela_bookings(id) ON DELETE CASCADE,
      event_type VARCHAR(24) NOT NULL CHECK (event_type IN ('created','cancelled','reminder')),
      recipient_role VARCHAR(16) NOT NULL CHECK (recipient_role IN ('customer','business')),
      channel VARCHAR(8) NOT NULL CHECK (channel IN ('email','sms')),
      recipient TEXT NOT NULL,
      subject TEXT,
      message TEXT NOT NULL,
      scheduled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','waiting_config','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (booking_id,event_type,recipient_role,channel,recipient)
    );
    CREATE INDEX IF NOT EXISTS nela_notification_outbox_due_idx
      ON nela_notification_outbox(status, scheduled_at) WHERE status IN ('pending','waiting_config','sending');
  `);
}
export async function enqueueBookingNotifications(pool, bookingId, eventType) {
  if (!["created","cancelled"].includes(eventType)) return;
  const result = await pool.query(`
    SELECT b.id,b.customer_name,b.customer_email,b.customer_phone,b.service_name,b.starts_at,
           bs.display_name AS business_name,bs.email AS business_email,bs.phone AS business_phone
    FROM nela_bookings b JOIN nela_businesses bs ON bs.id=b.business_id
    WHERE b.id=$1
  `, [bookingId]);
  if (!result.rowCount) return;
  const booking = result.rows[0];
  if (eventType === "cancelled") {
    await pool.query("UPDATE nela_notification_outbox SET status='cancelled',last_error='BOOKING_CANCELLED' WHERE booking_id=$1 AND event_type='reminder' AND status IN ('pending','waiting_config','sending')",[booking.id]);
  }
  const content = messageFor(eventType, booking, booking.business_name);
  const recipients = [
    { role: "customer", email: booking.customer_email, phone: booking.customer_phone },
    { role: "business", email: booking.business_email, phone: booking.business_phone }
  ];
  for (const recipient of recipients) {
    if (validEmail(recipient.email)) await pool.query(`
      INSERT INTO nela_notification_outbox(booking_id,event_type,recipient_role,channel,recipient,subject,message)
      VALUES($1,$2,$3,'email',$4,$5,$6) ON CONFLICT DO NOTHING
    `, [booking.id,eventType,recipient.role,recipient.email,content.subject,content.text]);
    const phone = normalizePhone(recipient.phone);
    if (phone) await pool.query(`
      INSERT INTO nela_notification_outbox(booking_id,event_type,recipient_role,channel,recipient,subject,message)
      VALUES($1,$2,$3,'sms',$4,$5,$6) ON CONFLICT DO NOTHING
    `, [booking.id,eventType,recipient.role,phone,content.subject,content.text]);
  }
  if (eventType === "created") {
    const reminderAt = new Date(new Date(booking.starts_at).getTime() - 60 * 60 * 1000);
    if (reminderAt > new Date()) {
      const reminder = messageFor("reminder", booking, booking.business_name);
      if (validEmail(booking.customer_email)) await pool.query(`
        INSERT INTO nela_notification_outbox(booking_id,event_type,recipient_role,channel,recipient,subject,message,scheduled_at)
        VALUES($1,'reminder','customer','email',$2,$3,$4,$5) ON CONFLICT DO NOTHING
      `, [booking.id,booking.customer_email,reminder.subject,reminder.text,reminderAt]);
      const phone = normalizePhone(booking.customer_phone);
      if (phone) await pool.query(`
        INSERT INTO nela_notification_outbox(booking_id,event_type,recipient_role,channel,recipient,subject,message,scheduled_at)
        VALUES($1,'reminder','customer','sms',$2,$3,$4,$5) ON CONFLICT DO NOTHING
      `, [booking.id,phone,reminder.subject,reminder.text,reminderAt]);
    }
  }
}
export function startNotificationWorker(pool) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const claimed = await pool.query(`
        WITH due AS (
          SELECT n.id FROM nela_notification_outbox n
          JOIN nela_bookings b ON b.id=n.booking_id
          WHERE n.status IN ('pending','waiting_config')
            AND n.scheduled_at <= NOW()
            AND (n.event_type <> 'reminder' OR b.status='confirmed')
          ORDER BY n.scheduled_at,n.id
          FOR UPDATE OF n SKIP LOCKED LIMIT 20
        )
        UPDATE nela_notification_outbox n SET status='sending',attempts=attempts+1
        FROM due WHERE n.id=due.id
        RETURNING n.*
      `);
      for (const item of claimed.rows) {
        try {
          if (item.event_type === "reminder") {
            const current = await pool.query("SELECT status FROM nela_bookings WHERE id=$1",[item.booking_id]);
            if (!current.rowCount || current.rows[0].status !== "confirmed") {
              await pool.query("UPDATE nela_notification_outbox SET status='cancelled',last_error='BOOKING_NOT_CONFIRMED' WHERE id=$1",[item.id]);
              continue;
            }
          }
          if (item.channel === "email") await sendEmail(item.recipient,item.subject,item.message);
          else await sendSms(item.recipient,item.message);
          await pool.query("UPDATE nela_notification_outbox SET status='sent',sent_at=NOW(),last_error=NULL WHERE id=$1",[item.id]);
        } catch (error) {
          const status = error.waitingForConfig ? "waiting_config" : item.attempts >= 5 ? "failed" : "pending";
          await pool.query("UPDATE nela_notification_outbox SET status=$2,last_error=$3,scheduled_at=CASE WHEN $2='pending' THEN NOW()+LEAST(POWER(2,attempts)::int,30)*INTERVAL '1 minute' ELSE scheduled_at END WHERE id=$1",
            [item.id,status,String(error.message || error).slice(0,500)]);
          if (!error.waitingForConfig) console.error("NELA notification delivery failed:", item.channel, error.message);
        }
      }
      // Recover jobs left in sending if the process stopped mid-delivery.
      await pool.query("UPDATE nela_notification_outbox SET status='pending',scheduled_at=NOW()+INTERVAL '1 minute' WHERE status='sending' AND created_at<NOW()-INTERVAL '10 minutes'");
    } catch (error) {
      console.error("NELA notification worker error:", error.message);
    } finally { running = false; }
  };
  const timer = setInterval(tick, 30000);
  timer.unref?.();
  tick();
}
