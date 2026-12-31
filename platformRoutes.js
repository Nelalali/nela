import crypto from "node:crypto";
import { promisify } from "node:util";
import { enqueueBookingNotifications } from "./notifications.js";

const scryptAsync = promisify(crypto.scrypt);

const WINDOW=15*60*1000, MAX_ATTEMPTS=8, attempts=new Map();
const hashPassword=async(password,salt=crypto.randomBytes(16).toString("hex"))=>`scrypt:${salt}:${(await scryptAsync(password,salt,64)).toString("hex")}`;
async function checkPassword(password,stored){
  const [kind,salt,expected]=String(stored||"").split(":");
  if(kind!=="scrypt"||!salt||!expected)return false;
  const actual=Buffer.from((await scryptAsync(password,salt,64)).toString("hex"),"hex"),target=Buffer.from(expected,"hex");
  return actual.length===target.length&&crypto.timingSafeEqual(actual,target);
}
function sign(payload,secret){
  const h=Buffer.from(JSON.stringify({alg:"HS256",typ:"JWT"})).toString("base64url");
  const b=Buffer.from(JSON.stringify({...payload,iat:Date.now(),exp:Date.now()+12*60*60*1000})).toString("base64url");
  const input=h+"."+b;return input+"."+crypto.createHmac("sha256",secret).update(input).digest("base64url");
}
function verify(token,secret){
  const p=String(token||"").split(".");if(p.length!==3)return null;
  const sig=crypto.createHmac("sha256",secret).update(p[0]+"."+p[1]).digest(),given=Buffer.from(p[2],"base64url");
  if(sig.length!==given.length||!crypto.timingSafeEqual(sig,given))return null;
  try{const c=JSON.parse(Buffer.from(p[1],"base64url").toString());const expiry=Number(c.exp)>1e12?Number(c.exp):Number(c.exp)*1000;return expiry>Date.now()?c:null;}catch{return null;}
}
function rateLimited(key){
  const now=Date.now(),recent=(attempts.get(key)||[]).filter(t=>now-t<WINDOW);
  if(recent.length>=MAX_ATTEMPTS)return true;
  recent.push(now);attempts.set(key,recent);return false;
}
const emailOK=e=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const tokenHash=t=>crypto.createHash("sha256").update(t).digest("hex");

export async function initializePlatformSchema(pool){
  await pool.query(`
    ALTER TABLE nela_business_owners ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
    ALTER TABLE nela_customers ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE nela_customers ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
    CREATE TABLE IF NOT EXISTS nela_auth_tokens(
      id BIGSERIAL PRIMARY KEY, subject_type VARCHAR(20) NOT NULL CHECK(subject_type IN ('owner','customer')),
      subject_id BIGINT NOT NULL, purpose VARCHAR(30) NOT NULL CHECK(purpose IN ('verify_email','password_reset')),
      token_hash TEXT NOT NULL UNIQUE, expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS nela_auth_tokens_expiry_idx ON nela_auth_tokens(expires_at);
    CREATE TABLE IF NOT EXISTS nela_business_staff(
      id BIGSERIAL PRIMARY KEY,business_id BIGINT NOT NULL REFERENCES nela_businesses(id) ON DELETE CASCADE,
      full_name VARCHAR(180) NOT NULL,email VARCHAR(254),role VARCHAR(60) NOT NULL DEFAULT 'employee',
      active BOOLEAN NOT NULL DEFAULT TRUE,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS nela_business_staff_business_idx ON nela_business_staff(business_id,active);
    CREATE TABLE IF NOT EXISTS nela_usage_events(
      id BIGSERIAL PRIMARY KEY,business_id BIGINT NOT NULL REFERENCES nela_businesses(id) ON DELETE CASCADE,
      event_type VARCHAR(40) NOT NULL,quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity>0),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS nela_usage_events_business_type_date_idx ON nela_usage_events(business_id,event_type,created_at);
  `);
}

export function mountPlatformRoutes(app,{pool,requireDatabase,cleanString}){
  const secret=process.env.NELA_AUTH_SECRET;
  const ownerAuth=async(req,res,next)=>{
    if(!secret)return res.status(503).json({error:"AUTH_NOT_CONFIGURED"});
    const claims=verify(req.get("authorization")?.replace(/^Bearer\s+/i,""),secret||"");
    if(!claims?.ownerId||!claims?.businessId)return res.status(401).json({error:"UNAUTHORIZED"});
    const q=await pool.query("SELECT id,public_code,display_name,status FROM nela_businesses WHERE id=$1 AND owner_id=$2",[claims.businessId,claims.ownerId]);
    if(!q.rowCount)return res.status(403).json({error:"BUSINESS_ACCESS_DENIED"});
    req.owner={id:claims.ownerId,business:q.rows[0]};next();
  };
  const customerAuth=async(req,res,next)=>{
    if(!secret)return res.status(503).json({error:"AUTH_NOT_CONFIGURED"});
    const claims=verify(req.get("authorization")?.replace(/^Bearer\s+/i,""),secret||"");
    if(!claims?.customerId)return res.status(401).json({error:"UNAUTHORIZED"});
    const q=await pool.query("SELECT id,email,full_name,phone,email_verified_at FROM nela_customers WHERE id=$1",[claims.customerId]);
    if(!q.rowCount)return res.status(401).json({error:"UNAUTHORIZED"});
    req.customer=q.rows[0];next();
  };
  async function sendMail(to,subject,text){
    if(!process.env.SMTP_HOST||!process.env.SMTP_USER||!process.env.SMTP_PASS||!process.env.SMTP_FROM)throw new Error("SMTP_NOT_CONFIGURED");
    const nodemailer=(await import("nodemailer")).default;
    const transport=nodemailer.createTransport({host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),secure:process.env.SMTP_SECURE==="true",auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}});
    await transport.sendMail({from:process.env.SMTP_FROM,to,subject,text});
  }
  async function issueToken(type,id,purpose,email){
    const raw=crypto.randomBytes(32).toString("base64url");
    await pool.query("INSERT INTO nela_auth_tokens(subject_type,subject_id,purpose,token_hash,expires_at) VALUES($1,$2,$3,$4,NOW()+INTERVAL '30 minutes')",[type,id,purpose,tokenHash(raw)]);
    const base=(process.env.FRONTEND_URL||"").split(",")[0].trim().replace(/\/$/,"");
    if(!base)throw new Error("FRONTEND_URL_NOT_CONFIGURED");
    const url=base+"/?auth="+purpose+"&accountType="+(type==="owner"?"business":"customer")+"&token="+encodeURIComponent(raw);
    await sendMail(email,purpose==="verify_email"?"Επιβεβαίωση email NELA":"Επαναφορά κωδικού NELA",`Άνοιξε τον σύνδεσμο για να ολοκληρώσεις την ενέργεια: ${url}`);
  }

  app.post("/api/customers/register",requireDatabase,async(req,res)=>{
    if(!secret)return res.status(503).json({error:"AUTH_NOT_CONFIGURED"});
    const name=cleanString(req.body?.fullName,180),email=cleanString(req.body?.email,254).toLowerCase(),phone=cleanString(req.body?.phone,40),password=String(req.body?.password||"");
    if(!name||!emailOK(email)||password.length<10)return res.status(400).json({error:"INVALID_REGISTRATION",message:"Συμπλήρωσε όνομα, έγκυρο email και κωδικό τουλάχιστον 10 χαρακτήρων."});
    try{
      const r=await pool.query("INSERT INTO nela_customers(email,full_name,phone,password_hash,email_verified_at) VALUES($1,$2,$3,$4,NOW()) RETURNING id,email,full_name,phone",[email,name,phone||null,await hashPassword(password)]);
      return res.status(201).json({customer:r.rows[0],verificationRequired:false,token:sign({customerId:r.rows[0].id},secret)});
    }catch(e){if(e.code==="23505")return res.status(409).json({error:"EMAIL_ALREADY_REGISTERED"});if(e.message?.startsWith("SMTP_")||e.message==="FRONTEND_URL_NOT_CONFIGURED")return res.status(503).json({error:"EMAIL_DELIVERY_NOT_CONFIGURED"});console.error("Customer registration:",e.message);return res.status(500).json({error:"CUSTOMER_REGISTRATION_FAILED"});}
  });
  app.post("/api/customers/login",requireDatabase,async(req,res)=>{
    if(!secret)return res.status(503).json({error:"AUTH_NOT_CONFIGURED"});
    const email=cleanString(req.body?.email,254).toLowerCase(),password=String(req.body?.password||""),key="customer:"+req.ip+":"+email;
    if(rateLimited(key))return res.status(429).json({error:"TOO_MANY_ATTEMPTS"});
    const q=await pool.query("SELECT * FROM nela_customers WHERE email=$1",[email]),u=q.rows[0];
    if(!u||!u.password_hash||!(await checkPassword(password,u.password_hash)))return res.status(401).json({error:"INVALID_CREDENTIALS"});
    attempts.delete(key);
    return res.json({token:sign({customerId:u.id},secret),customer:{id:u.id,email:u.email,fullName:u.full_name,phone:u.phone}});
  });
  app.post("/api/auth/verify-email",requireDatabase,async(req,res)=>{
    const raw=cleanString(req.body?.token,200);if(!raw)return res.status(400).json({error:"TOKEN_REQUIRED"});
    const client=await pool.connect();try{
      await client.query("BEGIN");const q=await client.query("SELECT * FROM nela_auth_tokens WHERE token_hash=$1 AND purpose='verify_email' AND consumed_at IS NULL AND expires_at>NOW() FOR UPDATE",[tokenHash(raw)]);
      if(!q.rowCount){await client.query("ROLLBACK");return res.status(400).json({error:"INVALID_OR_EXPIRED_TOKEN"});}
      const t=q.rows[0],table=t.subject_type==="owner"?"nela_business_owners":"nela_customers";
      await client.query(`UPDATE ${table} SET email_verified_at=NOW(),updated_at=NOW() WHERE id=$1`,[t.subject_id]);
      await client.query("UPDATE nela_auth_tokens SET consumed_at=NOW() WHERE id=$1",[t.id]);await client.query("COMMIT");
      return res.json({success:true});
    }catch(e){await client.query("ROLLBACK").catch(()=>{});console.error("Verify email:",e.message);return res.status(500).json({error:"VERIFICATION_FAILED"});}finally{client.release();}
  });
  app.post("/api/auth/resend-verification",requireDatabase,async(req,res)=>{
    const email=cleanString(req.body?.email,254).toLowerCase(),type=req.body?.accountType==="business"?"owner":"customer",table=type==="owner"?"nela_business_owners":"nela_customers";
    const q=await pool.query(`SELECT id,email_verified_at FROM ${table} WHERE email=$1`,[email]);
    if(q.rowCount&&!q.rows[0].email_verified_at){try{await issueToken(type,q.rows[0].id,"verify_email",email);}catch(e){return res.status(503).json({error:"EMAIL_DELIVERY_UNAVAILABLE"});}}
    return res.json({success:true});
  });
  app.post("/api/auth/forgot-password",requireDatabase,async(req,res)=>{
    const email=cleanString(req.body?.email,254).toLowerCase(),type=req.body?.accountType==="business"?"owner":"customer",table=type==="owner"?"nela_business_owners":"nela_customers";
    const q=await pool.query(`SELECT id FROM ${table} WHERE email=$1`,[email]);
    if(q.rowCount){
      try{
        await issueToken(type,q.rows[0].id,"password_reset",email);
      }catch(e){
        // Keep detailed SMTP diagnostics in server logs only. Never expose them to the client.
        console.error("NELA password reset email failed:",{
          message:e?.message||"Unknown email delivery error",
          code:e?.code||null,
          responseCode:e?.responseCode||null,
          command:e?.command||null,
          response:e?.response||null,
          host:process.env.SMTP_HOST||null,
          port:process.env.SMTP_PORT||"587",
          secure:process.env.SMTP_SECURE==="true"
        });
        return res.status(503).json({error:"EMAIL_DELIVERY_UNAVAILABLE"});
      }
    }
    return res.json({success:true,message:"Αν υπάρχει λογαριασμός, θα σταλούν οδηγίες."});
  });
  app.post("/api/auth/reset-password",requireDatabase,async(req,res)=>{
    const raw=cleanString(req.body?.token,200),password=String(req.body?.password||"");
    if(!raw||password.length<10)return res.status(400).json({error:"INVALID_RESET_REQUEST"});
    const client=await pool.connect();try{
      await client.query("BEGIN");const q=await client.query("SELECT * FROM nela_auth_tokens WHERE token_hash=$1 AND purpose='password_reset' AND consumed_at IS NULL AND expires_at>NOW() FOR UPDATE",[tokenHash(raw)]);
      if(!q.rowCount){await client.query("ROLLBACK");return res.status(400).json({error:"INVALID_OR_EXPIRED_TOKEN"});}
      const t=q.rows[0],table=t.subject_type==="owner"?"nela_business_owners":"nela_customers";
      await client.query(`UPDATE ${table} SET password_hash=$2,updated_at=NOW() WHERE id=$1`,[t.subject_id,await hashPassword(password)]);
      await client.query("UPDATE nela_auth_tokens SET consumed_at=NOW() WHERE subject_type=$1 AND subject_id=$2 AND purpose='password_reset' AND consumed_at IS NULL",[t.subject_type,t.subject_id]);
      await client.query("COMMIT");return res.json({success:true});
    }catch(e){await client.query("ROLLBACK").catch(()=>{});console.error("Reset password:",e.message);return res.status(500).json({error:"PASSWORD_RESET_FAILED"});}finally{client.release();}
  });

  app.get("/api/owner/bookings",requireDatabase,ownerAuth,async(req,res)=>{
    const q=await pool.query("SELECT id,customer_name,customer_email,customer_phone,service_name,employee_name,starts_at,ends_at,status,notes,created_at FROM nela_bookings WHERE business_id=$1 ORDER BY starts_at DESC LIMIT 1000",[req.owner.business.id]);
    return res.json({bookings:q.rows});
  });
  app.patch("/api/owner/bookings/:id/status",requireDatabase,ownerAuth,async(req,res)=>{
    const id=Number(req.params.id),status=cleanString(req.body?.status,24);
    if(!Number.isSafeInteger(id)||id<1||!["confirmed","cancelled","completed","no_show"].includes(status))return res.status(400).json({error:"INVALID_BOOKING_STATUS"});
    const q=await pool.query("UPDATE nela_bookings SET status=$3,updated_at=NOW() WHERE id=$1 AND business_id=$2 AND status IN ('pending','confirmed') RETURNING id,status,starts_at,ends_at",[id,req.owner.business.id,status]);
    if(!q.rowCount)return res.status(404).json({error:"BOOKING_NOT_FOUND"});
    if(status==="cancelled")enqueueBookingNotifications(pool,q.rows[0].id,"cancelled").catch(error=>console.error("NELA cancellation notification enqueue failed:",error.message));
    return res.json({booking:q.rows[0]});
  });
  app.get("/api/owner/availability-blocks",requireDatabase,ownerAuth,async(req,res)=>{
    const q=await pool.query("SELECT id,employee_name,starts_at,ends_at,reason,created_at FROM nela_availability_blocks WHERE business_id=$1 ORDER BY starts_at LIMIT 1000",[req.owner.business.id]);return res.json({blocks:q.rows});
  });
  app.post("/api/owner/availability-blocks",requireDatabase,ownerAuth,async(req,res)=>{
    const business=req.owner.business.id;
    const plan=await pool.query("SELECT p.features,s.status,s.current_period_end FROM nela_business_subscriptions s JOIN nela_subscription_plans p ON p.id=s.plan_id WHERE s.business_id=$1",[business]);
    if(!plan.rowCount||!["trialing","active"].includes(plan.rows[0].status)||(plan.rows[0].current_period_end&&new Date(plan.rows[0].current_period_end)<new Date()))return res.status(403).json({error:"SUBSCRIPTION_INACTIVE"});
    if(plan.rows[0].features?.calendar===false)return res.status(403).json({error:"FEATURE_NOT_INCLUDED",feature:"calendar"});
    const start=req.body?.startsAt,end=req.body?.endsAt,employee=cleanString(req.body?.employeeName,180);
    if(!start||!end||!Number.isFinite(Date.parse(start))||!Number.isFinite(Date.parse(end))||Date.parse(end)<=Date.parse(start))return res.status(400).json({error:"INVALID_AVAILABILITY_BLOCK"});
    const client=await pool.connect();try{
      await client.query("BEGIN");await client.query("SELECT pg_advisory_xact_lock($1::bigint)",[business]);
      const conflict=await client.query("SELECT id FROM nela_bookings WHERE business_id=$1 AND status IN ('pending','confirmed') AND starts_at<$3 AND ends_at>$2 AND ($4='' OR employee_name IS NULL OR employee_name='' OR employee_name=$4) LIMIT 1",[business,start,end,employee]);
      if(conflict.rowCount){await client.query("ROLLBACK");return res.status(409).json({error:"EXISTING_BOOKING_CONFLICT"});}
      const q=await client.query("INSERT INTO nela_availability_blocks(business_id,employee_name,starts_at,ends_at,reason) VALUES($1,$2,$3,$4,$5) RETURNING *",[business,employee||null,start,end,cleanString(req.body?.reason,500)||null]);
      await client.query("COMMIT");return res.status(201).json({block:q.rows[0]});
    }catch(e){await client.query("ROLLBACK").catch(()=>{});console.error("Block create:",e.message);return res.status(500).json({error:"BLOCK_CREATION_FAILED"});}finally{client.release();}
  });
  app.delete("/api/owner/availability-blocks/:id",requireDatabase,ownerAuth,async(req,res)=>{
    const id=Number(req.params.id),q=await pool.query("DELETE FROM nela_availability_blocks WHERE id=$1 AND business_id=$2 RETURNING id",[id,req.owner.business.id]);
    if(!q.rowCount)return res.status(404).json({error:"BLOCK_NOT_FOUND"});return res.json({success:true});
  });
  app.get("/api/owner/staff",requireDatabase,ownerAuth,async(req,res)=>{
    const q=await pool.query("SELECT id,full_name,email,role,active FROM nela_business_staff WHERE business_id=$1 ORDER BY id",[req.owner.business.id]);return res.json({staff:q.rows});
  });
  app.post("/api/owner/staff",requireDatabase,ownerAuth,async(req,res)=>{
    const name=cleanString(req.body?.fullName,180),email=cleanString(req.body?.email,254).toLowerCase(),role=cleanString(req.body?.role,60)||"employee",business=req.owner.business.id;
    if(!name)return res.status(400).json({error:"STAFF_NAME_REQUIRED"});
    const plan=await pool.query("SELECT p.limits,p.features,s.status,s.current_period_end FROM nela_business_subscriptions s JOIN nela_subscription_plans p ON p.id=s.plan_id WHERE s.business_id=$1",[business]);
    if(!plan.rowCount||!["trialing","active"].includes(plan.rows[0].status)||(plan.rows[0].current_period_end&&new Date(plan.rows[0].current_period_end)<new Date()))return res.status(403).json({error:"SUBSCRIPTION_INACTIVE"});
    if(plan.rows[0].features?.staffManagement===false)return res.status(403).json({error:"FEATURE_NOT_INCLUDED",feature:"staffManagement"});
    const max=Number(plan.rows[0].limits?.employees??3),count=await pool.query("SELECT COUNT(*)::int AS n FROM nela_business_staff WHERE business_id=$1 AND active=TRUE",[business]);
    if(count.rows[0].n>=max)return res.status(403).json({error:"PLAN_LIMIT_REACHED",limit:"employees",max});
    const q=await pool.query("INSERT INTO nela_business_staff(business_id,full_name,email,role) VALUES($1,$2,$3,$4) RETURNING id,full_name,email,role,active",[business,name,email||null,role]);return res.status(201).json({staff:q.rows[0]});
  });
  app.patch("/api/owner/staff/:id",requireDatabase,ownerAuth,async(req,res)=>{
    const id=Number(req.params.id),active=typeof req.body?.active==="boolean"?req.body.active:null;
    const q=await pool.query("UPDATE nela_business_staff SET full_name=COALESCE(NULLIF($3,''),full_name),email=COALESCE($4,email),role=COALESCE(NULLIF($5,''),role),active=COALESCE($6,active),updated_at=NOW() WHERE id=$1 AND business_id=$2 RETURNING id,full_name,email,role,active",[id,req.owner.business.id,cleanString(req.body?.fullName,180),cleanString(req.body?.email,254)||null,cleanString(req.body?.role,60),active]);
    if(!q.rowCount)return res.status(404).json({error:"STAFF_NOT_FOUND"});return res.json({staff:q.rows[0]});
  });
  app.delete("/api/owner/staff/:id",requireDatabase,ownerAuth,async(req,res)=>{
    const id=Number(req.params.id),q=await pool.query("DELETE FROM nela_business_staff WHERE id=$1 AND business_id=$2 RETURNING id",[id,req.owner.business.id]);
    if(!q.rowCount)return res.status(404).json({error:"STAFF_NOT_FOUND"});return res.json({success:true});
  });
  app.put("/api/owner/business",requireDatabase,ownerAuth,async(req,res)=>{
    const b=req.body||{},services=Array.isArray(b.services)?JSON.stringify(b.services.slice(0,100)):null;
    const hours=b.openingHours&&typeof b.openingHours==="object"&&!Array.isArray(b.openingHours)?JSON.stringify(b.openingHours):null;
    const q=await pool.query("UPDATE nela_businesses SET display_name=COALESCE(NULLIF($3,''),display_name),description=COALESCE($4,description),services=COALESCE($5::jsonb,services),opening_hours=COALESCE($6::jsonb,opening_hours),updated_at=NOW() WHERE id=$1 AND owner_id=$2 RETURNING id,public_code,display_name,category,description,services,opening_hours,status",[req.owner.business.id,req.owner.id,cleanString(b.businessName,180),b.description===undefined?null:cleanString(b.description,4000),services,hours]);
    return res.json({business:q.rows[0]});
  });
  app.get("/api/owner/subscription",requireDatabase,ownerAuth,async(req,res)=>{
    const business=req.owner.business.id;
    const q=await pool.query("SELECT s.status,s.trial_started_at,s.trial_ends_at,s.current_period_start,s.current_period_end,p.code,p.name,p.limits,p.features FROM nela_business_subscriptions s JOIN nela_subscription_plans p ON p.id=s.plan_id WHERE s.business_id=$1",[business]);
    if(!q.rowCount)return res.status(404).json({error:"SUBSCRIPTION_NOT_FOUND"});
    const usage=await pool.query("SELECT event_type,SUM(quantity)::int AS count FROM nela_usage_events WHERE business_id=$1 AND created_at>=COALESCE($2::timestamptz,date_trunc('month',NOW())) GROUP BY event_type",[business,q.rows[0].current_period_start]);
    return res.json({subscription:q.rows[0],usage:Object.fromEntries(usage.rows.map(x=>[x.event_type,x.count]))});
  });
  app.get("/api/customer/bookings",requireDatabase,customerAuth,async(req,res)=>{
    const q=await pool.query(
      `SELECT b.id,b.business_id,bs.public_code,bs.display_name AS business_name,b.customer_name,b.service_name,b.employee_name,b.starts_at,b.ends_at,b.status,b.created_at
       FROM nela_bookings b JOIN nela_businesses bs ON bs.id=b.business_id
       WHERE b.customer_id=$1 ORDER BY b.starts_at DESC LIMIT 200`,[req.customer.id]);
    return res.json({bookings:q.rows});
  });
  app.patch("/api/customer/bookings/:id/cancel",requireDatabase,customerAuth,async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"INVALID_BOOKING_ID"});
    const q=await pool.query(
      "UPDATE nela_bookings SET status='cancelled',updated_at=NOW() WHERE id=$1 AND customer_id=$2 AND status IN ('pending','confirmed') AND starts_at>NOW() RETURNING id,status",
      [id,req.customer.id]);
    if(!q.rowCount)return res.status(404).json({error:"CANCELLABLE_BOOKING_NOT_FOUND"});
    enqueueBookingNotifications(pool,q.rows[0].id,"cancelled").catch(error=>console.error("NELA customer cancellation notification enqueue failed:",error.message));
    return res.json({booking:q.rows[0]});
  });
  app.get("/api/customer/me",requireDatabase,customerAuth,(req,res)=>res.json({customer:req.customer}));
}
