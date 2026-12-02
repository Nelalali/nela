# NELA AI backend

This repository contains the NELA chat API and the multi-business directory/booking API.

## Required Render environment

- `GEMINI_API_KEY`: private Google AI Studio API key.
- `FRONTEND_URL`: deployed frontend origin.
- `DATABASE_URL`: PostgreSQL connection string (Render PostgreSQL or another managed PostgreSQL provider).
- `BUSINESS_JWT_SECRET`: a long random secret used to sign business login sessions.
- `NELA_ADMIN_API_KEY`: a separate long random secret used only by the NELA operator to activate pending businesses.

The server creates the required PostgreSQL tables automatically at startup and seeds the two agreed launch partners if their codes are not already present:

- `0001` — Λογιστήριο Τελεία (Ταύρος, Αθήνα)
- `0002` — Barber Bank (Ταύρος, Αθήνα)

Opening hours are intentionally left unconfigured for these seed records. A real owner must configure the schedule before the booking API will offer or confirm slots. Replace/complete seed contact and address details with verified business information before public launch.

## API overview

- `GET /businesses/directory?q=...` — active partners only.
- `GET /businesses/lookup/:term` — find by four-digit code, business name, area, address or category.
- `POST /businesses/register` — register a business; it receives a unique four-digit public code and starts as `pending_review`.
- `POST /businesses/login` — issue a short-lived business JWT.
- `GET /businesses/me` and `PATCH /businesses/me` — read/update the authenticated business profile and opening hours.
- `GET /businesses/:id/availability?date=YYYY-MM-DD` — get currently available slots.
- `POST /businesses/bookings` — create a booking against an active business and its configured schedule.
- `GET /businesses/bookings/business` — list bookings for the authenticated business.
- `POST /businesses/admin/:id/activate` — operator-only activation using the `x-nela-admin-key` header.

The four-digit public code is an identifier, not a password. Business access is protected separately with email/password authentication and JWT sessions. New businesses do not enter the public AI directory until reviewed and activated.

## Deployment

1. Create a managed PostgreSQL database and set its connection string as `DATABASE_URL`.
2. Configure the environment variables above in Render.
3. Deploy the `feature/multi-business-directory-bookings` branch after reviewing/merging its pull request.
4. Check `/health`; `businessDatabaseConfigured` must be `true`.
5. Do not put database credentials, admin keys, JWT secrets or AI keys in the frontend or Git repository.

## Existing AI

The existing multi-provider AI fallback remains in place. The chat endpoint adds only active directory matches from PostgreSQL to the AI context. If no active business matches, NELA is instructed not to invent one.
