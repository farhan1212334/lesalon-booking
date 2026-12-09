# Le Salon NYC Booking

## Deploy frontend and API together on Vercel

Deploy the repository root as one Vercel project. In the Vercel project settings, set **Root Directory** to the repository root (not `client` or `server`). The included `vercel.json` builds the Vite client into `client/dist`; `api/[...route].js` serves the Express booking API from the same domain.

Add these environment variables to the Vercel project:

- `DATABASE_URL` (required): PostgreSQL connection string.
- `BREVO_API_KEY` (required for booking emails): Brevo API key.
- `SENDER_EMAIL` (required for booking emails): verified sender email address.
- `ADMIN_EMAIL` (required for salon notifications): recipient for new bookings and customer-initiated cancellations.
- `ADMIN_PIN` (required for the admin panel): exactly six digits. Sign-in is locked for 15 minutes after five incorrect attempts from the same client.
- `CRON_SECRET` (required for appointment reminders): a long random secret used to authorize Vercel Cron requests.
- `REPLY_TO_EMAIL` (optional): reply-to address.

Do not set `VITE_API_BASE_URL`; the client calls `/api` on its own domain. Redeploy after updating the root directory or environment variables.
Generate `CRON_SECRET` locally with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
then add it to the **Production** environment of the Vercel project serving the
live app. Keep the value private.

The current booking flow confirms reservations without collecting online
payment. Prices are estimates; payment integration will be added after the
salon's payment rules are confirmed.

The Admin tab requires the `ADMIN_PIN` environment variable (exactly six digits) and uses
database-backed sessions in an HTTP-only, same-site cookie. PIN failures are
rate-limited using PostgreSQL. Leaving the Admin tab signs out the current
session; opening it again requires the PIN. Signed-in admins can browse appointments in a
day/week calendar or the existing paginated list. The calendar places
appointments on their matching date and time; the list shows upcoming confirmed
appointments in nearest-first order, followed by completed, past, and canceled
records.
Canceled and completed appointments are excluded from the default confirmed
calendar/list and remain available through status filters. The daily Vercel job
marks appointments completed after their scheduled end time and preserves them
in history; completion may appear on the next daily run. Admins can search and
filter appointments, and search customer records by name, email, or phone to
view their history grouped by email address. Admins can add, edit, and archive services in
the database-backed catalog; catalog changes affect new bookings, while
existing appointments retain their saved service, price, and duration. Admin
cancellations use the existing customer cancellation email flow. Admins can
also permanently erase every appointment record, including canceled and
completed bookings, after confirming; this removes the associated customer
appointment history and releases all booked time slots without deleting the
service catalog or admin settings. When a customer cancels a reservation, the
customer receives a confirmation and the salon receives a cancellation notice
at `ADMIN_EMAIL` (or `SALON_NOTIFICATION_EMAIL` as a fallback).
Customers who accept the reservation policies receive one transactional email
reminder on the day before a confirmed appointment. Vercel runs the reminder
job daily at 14:00 UTC (approximately 9:00 or 10:00 a.m. in New York, depending
on daylight saving time); this daily schedule is compatible with Vercel Hobby.
The job tracks successful reminders in PostgreSQL; unsuccessful deliveries
remain eligible for another attempt on a later run while the appointment is
still upcoming. Set `CRON_SECRET` in the production Vercel environment and
redeploy to enable reminders.

Confirmed appointments reserve their full service-duration interval across all
stylists. Available start times are recalculated for the selected service
duration; a start is unavailable if its time window overlaps a confirmed
appointment, while back-to-back appointments are allowed. Canceled appointments
and completed appointments do not block availability. Booking requests for the
same date are serialized in PostgreSQL and checked against the same interval
rule, so concurrent submissions cannot create overlapping appointments.

## Security and concurrent requests

- Security headers (HSTS, Content-Security-Policy, nosniff, referrer and
  permissions policies) are set in `vercel.json` for the site and by Express
  for the API. The booking page may be framed only by lesalonnyc.com.
- State-changing API requests from other websites are rejected (Origin check).
  Set `ALLOWED_ORIGINS` (comma-separated, optional) to allow extra origins.
- PostgreSQL-backed rate limits apply across all serverless instances:
  20 bookings per hour, 10 cancellation attempts per 15 minutes, and 180
  availability checks per minute per connection. Admin PIN sign-in keeps its
  own lockout (5 failures, 15 minutes).
- A hidden form field rejects simple spam bots.
- Overlapping confirmed appointments are blocked by a PostgreSQL exclusion
  constraint (`btree_gist`) in addition to the per-date booking lock. Schema
  setup is serialized with a transaction-level advisory lock, so simultaneous
  cold starts are safe with Neon pooled connection strings.
- For many simultaneous visitors, use Neon's **pooled** connection string
  (host contains `-pooler`) as `DATABASE_URL`.

## Performance and reliability

- Cold starts skip schema setup when the database already matches the current
  setup code (one query instead of the full CREATE/ALTER run).
- The public service menu is cached at Vercel's edge for 10 seconds (plus 20
  seconds stale-while-revalidate); Admin menu changes appear within ~30 seconds.
- Fonts are self-hosted (Latin subset); the Admin panel is loaded only when the
  Admin tab is opened.
- Read requests time out after 20 seconds and retry twice on network errors or
  502/503/504. Bookings and cancellations are never retried automatically.
- `GET /api/health` reports `overlapProtection` (the database overlap constraint
  is active) and `pooledConnection` (DATABASE_URL uses Neon's `-pooler` host).
- Admin sign-in also pauses site-wide for 15 minutes after 30 failed PIN
  attempts across all networks, and erasing all appointments requires the PIN.

## Backups and exports

- **Admin → Backup** downloads appointments, customers, and services as CSV files
  (open in Excel, Numbers, or Google Sheets), plus a complete JSON backup of both
  database tables for a full restore.
- **Weekly automatic backup:** a Vercel cron (`/api/cron-weekly-backup`, Mondays
  13:00 UTC, about 8–9 a.m. in New York) emails a large-print PDF (upcoming
  appointments, the past 7 days, customer directory, full history, service menu)
  to `BACKUP_EMAIL`, or `ADMIN_EMAIL` when that is not set. It uses the same
  `CRON_SECRET` as the reminder cron. "Email a backup now" sends the same PDF.
- **Before "Clear all appointments"** the same PDF backup is emailed automatically. If that
  email cannot be sent, nothing is erased.
- Every backup attempt is recorded in the `backup_log` table (kept 180 days) and
  shown in Admin → Backup.
- Neon also keeps point-in-time history (Neon console → Backup & Restore) for
  restoring the whole database to an earlier moment.

## Local development

Start the API from `server` with `npm start`, then start the client from `client` with `npm run dev`. Vite proxies `/api` requests to `http://localhost:5000`. Configure the backend environment as described in `server/.env.example`.
