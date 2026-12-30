require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');
const { getSlotAvailability, hasTimeConflict } = require('./booking-schedule');
const { formatDateOnly } = require('./date-format');
const dns = require('dns');
const { validateEmail, validatePhone } = require('./contact-validation');
const { getSalonHoliday } = require('./holidays');
const backup = require('./backup');
const { buildBackupPdf } = require('./backup-pdf');
const { getServiceSelection } = require('./service-selection');
const { getPickupSchedule } = require('./pickup-schedule');

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const DB_POOL_MAX = Number(process.env.PG_POOL_MAX) || 2;
const TIME_ZONE = 'America/New_York';
const BOOKING_HORIZON_DAYS = 90;
const ADMIN_SESSION_COOKIE = 'salon_admin_session';
const ADMIN_SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_MAX_FAILURES = 5;
const ADMIN_LOGIN_GLOBAL_MAX_FAILURES = 30;
const APPOINTMENT_REMINDER_LOCK_KEY = 1280267665;
const DATABASE_INIT_LOCK_KEY = 1280267666;
// Customers may cancel online only within this many hours after booking.
const CUSTOMER_CANCELLATION_WINDOW_HOURS = 24;
const SALON_PHONE = '(212) 949-6693';
const SALON_ADDRESS = '310 East 44th St. (between 1st and 2nd Avenue), New York, NY 10017';
const STYLISTS = [
  { id: 'ashraf', name: 'Ashraf' },
];
const STYLIST_NAMES = {
  ashraf: 'Ashraf',
  ricardo: 'Ricardo',
};
const SERVICE_SEEDS = [
  { id: 1, name: 'Shampoo haircut and blow dry', category: 'Haircuts & Styling', price: 75, priceSuffix: 'and up', duration: 75 },
  { id: 2, name: 'Shampoo and blow dry', category: 'Haircuts & Styling', price: 40, priceSuffix: 'and up', duration: 45 },
  { id: 3, name: 'Barber Haircut', category: 'Haircuts & Styling', price: 40, priceSuffix: '', duration: 45 },
  { id: 4, name: 'Single process color', category: 'Color Services', price: 100, priceSuffix: 'and up', duration: 75 },
  { id: 5, name: 'Single process color and blow dry', category: 'Color Services', price: 130, priceSuffix: 'and up', duration: 120 },
  { id: 6, name: 'Single process and full head of highlights', category: 'Color & Highlights', price: 330, priceSuffix: 'and up', duration: 150 },
  { id: 7, name: 'Single process with full head of highlights and blow dry', category: 'Color & Highlights', price: 380, priceSuffix: 'and up', duration: 180 },
  { id: 8, name: 'Full head highlights', category: 'Highlights', price: 250, priceSuffix: '', duration: 120 },
  { id: 9, name: 'Full head highlights and blow dry', category: 'Highlights', price: 290, priceSuffix: '', duration: 150 },
  { id: 10, name: 'Half head highlights', category: 'Highlights', price: 180, priceSuffix: '', duration: 90 },
  { id: 11, name: 'Half head highlights and blow dry', category: 'Highlights', price: 220, priceSuffix: '', duration: 120 },
  { id: 12, name: 'Hair treatment', category: 'Treatments & Perms', price: 35, priceSuffix: '', duration: 45 },
  { id: 13, name: 'Organic Perm', category: 'Treatments & Perms', price: 150, priceSuffix: 'and up', duration: 120 },
  { id: 14, name: 'Makeup', category: 'Specialized Consultations', price: null, priceSuffix: 'upon consultation', duration: 60 },
  { id: 15, name: 'Keratin Protein Treatment', category: 'Specialized Consultations', price: null, priceSuffix: 'upon consultation', duration: 120 },
];

app.disable('x-powered-by');

// Baseline security headers for every API response.
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});

app.use(express.json({ limit: '20kb' }));

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().toLowerCase())
  .filter(Boolean);

// Reject state-changing requests sent by other websites (cross-site request
// forgery and form spam). Same-site requests from the booking page pass.
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return res.status(403).json({ error: 'This request is not allowed.' });
  }
  const requestHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (originHost === requestHost || ALLOWED_ORIGINS.includes(origin.toLowerCase())) return next();
  console.warn(`Blocked cross-site ${req.method} ${req.path} from origin ${origin}.`);
  return res.status(403).json({ error: 'This request is not allowed.' });
});

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required. The API will not start without its database.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  max: DB_POOL_MAX,
});

pool.on('error', (error) => {
  console.error('Unexpected PostgreSQL pool error:', error.message);
});

function getTimeZoneParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function getSalonDate(date = new Date()) {
  const parts = getTimeZoneParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function getDayOfWeek(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function validateBookableDate(dateString) {
  if (!isValidDateString(dateString)) return 'Choose a valid appointment date.';
  const today = getSalonDate();
  if (dateString < today) return 'Appointments cannot be booked in the past.';
  if (dateString > addDays(today, BOOKING_HORIZON_DAYS)) {
    return `Appointments can only be booked up to ${BOOKING_HORIZON_DAYS} days ahead.`;
  }
  if (getDayOfWeek(dateString) === 0) return 'The salon is closed on Sundays.';
  const holiday = getSalonHoliday(dateString);
  if (holiday) return `The salon is closed on ${holiday.name}. Please choose another date.`;
  return null;
}

async function getManualClosure(dateString) {
  const result = await pool.query(
    'SELECT 1 FROM salon_closed_dates WHERE closed_date = $1 LIMIT 1;',
    [dateString]
  );
  return result.rowCount > 0;
}

function formatTime(minutes) {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function formatLongDate(dateString) {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${dateString}T00:00:00.000Z`));
}

function getMinutesUntilAppointment(dateString, startMinute) {
  const today = getSalonDate();
  const dayDifference = Math.round(
    (new Date(`${dateString}T00:00:00.000Z`) - new Date(`${today}T00:00:00.000Z`)) / 86400000
  );
  return dayDifference * 1440 + startMinute - getCurrentSalonMinutes();
}

function parseTime(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(1[0-2]|0?[1-9]):([0-5]\d)\s*(AM|PM)$/i);
  if (!match) return null;
  let hour = Number(match[1]) % 12;
  if (match[3].toUpperCase() === 'PM') hour += 12;
  return hour * 60 + Number(match[2]);
}

function getSchedule(dateString, duration) {
  const day = getDayOfWeek(dateString);
  if (day === 0) return [];
  const opening = 10 * 60;
  const closing = (day === 6 ? 18 : 20) * 60;
  const slots = [];
  for (let start = opening; start + duration <= closing; start += 30) {
    slots.push({
      start: formatTime(start),
      end: formatTime(start + duration),
      startMinute: start,
      endMinute: start + duration,
    });
  }
  return slots;
}

function getCurrentSalonMinutes() {
  const parts = getTimeZoneParts();
  return Number(parts.hour) * 60 + Number(parts.minute);
}

function validateSlot(dateString, startTime, duration) {
  const dateError = validateBookableDate(dateString);
  if (dateError) return dateError;
  const slots = getSchedule(dateString, duration);
  const slot = slots.find((candidate) => candidate.start === startTime);
  if (!slot) return 'That appointment time is outside the salon schedule.';
  if (dateString === getSalonDate() && slot.startMinute <= getCurrentSalonMinutes()) {
    return 'Choose an appointment time that has not passed in New York.';
  }
  return null;
}

function validatePickupSlot(dateString, startTime) {
  const dateError = validateBookableDate(dateString);
  if (dateError) return dateError;
  const startMinute = parseTime(startTime);
  const slot = getPickupSchedule(dateString).find((candidate) => candidate.startMinute === startMinute);
  if (!slot) return 'Choose a pick-up time during salon hours.';
  if (dateString === getSalonDate() && slot.startMinute <= getCurrentSalonMinutes()) {
    return 'Choose a pick-up time that has not passed in New York.';
  }
  return null;
}

function normalizeGuest(body) {
  const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
  if (fullName.length < 2 || fullName.length > 255) return { error: 'Enter a name between 2 and 255 characters.' };
  const emailError = validateEmail(email);
  if (emailError) return { error: emailError, field: 'email' };
  const phoneError = validatePhone(phone);
  if (phoneError) return { error: phoneError, field: 'phone' };
  if (notes.length > 500) return { error: 'Special requests must be 500 characters or fewer.' };
  return { fullName, email, phone, notes };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}

const SALON_EMAIL_FOOTER = `
      <p style="color:#6b6560;font-size:13px;border-top:1px solid #e7e3da;padding-top:12px;margin-top:20px">
        Le Salon NYC · ${escapeHtml(SALON_ADDRESS)}<br>
        Phone: <a href="tel:2129496693">${escapeHtml(SALON_PHONE)}</a>
      </p>`;
const SALON_EMAIL_ADDRESS = 'info@lesalonnyc.com';

// Confirms the email domain exists and can receive mail (MX record, or an
// address record as the standard fallback). Only a definite "domain does not
// exist / has no mail records" answer rejects the email; DNS timeouts or
// server errors allow the booking so customers are never blocked by DNS issues.
const emailDomainCache = new Map();

async function emailDomainAcceptsMail(email) {
  const domain = email.split('@')[1].toLowerCase();
  if (emailDomainCache.has(domain)) return emailDomainCache.get(domain);
  const resolver = new dns.promises.Resolver({ timeout: 2500, tries: 2 });
  const isMissing = (error) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(error.code);
  let accepts = true;
  try {
    const records = await resolver.resolveMx(domain);
    accepts = records.some((record) => record.exchange && record.exchange !== '.');
  } catch (error) {
    if (error.code === 'ENODATA') {
      try {
        await resolver.resolve4(domain);
      } catch (fallbackError) {
        accepts = !isMissing(fallbackError);
      }
    } else if (error.code === 'ENOTFOUND' || error.code === 'NXDOMAIN') {
      accepts = false;
    } else {
      console.warn(`Email domain check skipped for ${domain}:`, error.code || error.message);
      return true;
    }
  }
  if (emailDomainCache.size > 1000) emailDomainCache.clear();
  emailDomainCache.set(domain, accepts);
  return accepts;
}

async function sendBrevoEmail({ to, subject, htmlContent }) {
  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  if (!apiKey) throw new Error('Missing BREVO_API_KEY in the backend environment.');

  const payload = {
    sender: { name: 'Le Salon NYC', email: SALON_EMAIL_ADDRESS },
    to: [{ email: to }],
    subject,
    htmlContent,
  };
  payload.replyTo = { email: SALON_EMAIL_ADDRESS };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const responseBody = await response.text();
    if (!response.ok) {
      let details = responseBody;
      try {
        const parsed = JSON.parse(responseBody);
        details = parsed.message || parsed.code || responseBody;
      } catch {
        // Keep Brevo's response text when it is not JSON.
      }
      throw new Error(`Brevo rejected the email (HTTP ${response.status}): ${String(details).slice(0, 300)}`);
    }
    return { accepted: true };
  } finally {
    clearTimeout(timeout);
  }
}

async function sendBookingEmails(appointment) {
  const customerName = escapeHtml(appointment.fullName);
  const serviceNames = escapeHtml(appointment.serviceNames.join(', '));
  const isPickup = appointment.isPickup;
  const stylistName = escapeHtml(appointment.stylistName);
  const date = escapeHtml(formatLongDate(appointment.date));
  const startTime = escapeHtml(appointment.startTime);
  const endTime = escapeHtml(appointment.endTime);
  const referenceCode = escapeHtml(appointment.referenceCode);
  const orderLabel = isPickup ? 'Products' : 'Services & products';
  const timeDetails = isPickup
    ? `<strong>Pick-up date and time:</strong> ${date}, ${startTime} (New York time)<br>`
    : `<strong>Stylist:</strong> ${stylistName}<br>
      <strong>Date:</strong> ${date}<br>
      <strong>Time:</strong> ${startTime} – ${endTime} (New York time)<br>`;
  const price = appointment.consultationRequired
    ? `$${appointment.price} + consultation`
    : `$${appointment.price}`;
  const customerHtml = `
    <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:auto;padding:24px">
      <h2>Le Salon NYC — ${isPickup ? 'Product Pick-up Confirmation' : 'Appointment Confirmation'}</h2>
      <p>Hello ${customerName},</p>
      <p>Your ${isPickup ? 'product pick-up' : 'appointment'} has been confirmed.</p>
      <p><strong>${orderLabel}:</strong> ${serviceNames}<br>
      ${timeDetails}
      <strong>Estimate:</strong> ${price}<br>
      <strong>Reference code:</strong> ${referenceCode}</p>
      <p>${isPickup ? 'Please arrive at your selected pick-up time.' : 'Please arrive 10–15 minutes before your appointment.'} To cancel, use your reference code and email address in the Manage / Cancel tab of our booking page at least 24 hours before your ${isPickup ? 'pick-up' : 'appointment'}. For changes within 24 hours, please call ${escapeHtml(SALON_PHONE)}.</p>
      ${SALON_EMAIL_FOOTER}
    </div>`;
  const salonHtml = `
    <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:auto;padding:24px">
      <h2>New ${isPickup ? 'product pick-up' : 'appointment'}</h2>
      <p><strong>Customer:</strong> ${customerName}<br>
      <strong>Email:</strong> ${escapeHtml(appointment.email)}<br>
      <strong>Phone:</strong> ${escapeHtml(appointment.phone)}<br>
      <strong>${orderLabel}:</strong> ${serviceNames}<br>
      ${timeDetails}
      <strong>Notes:</strong> ${escapeHtml(appointment.notes || 'None')}<br>
      <strong>Reference code:</strong> ${referenceCode}</p>
    </div>`;

  const deliveries = [
    {
      recipient: 'customer',
      send: () => sendBrevoEmail({
        to: appointment.email,
        subject: `${isPickup ? 'Product pick-up confirmed' : 'Appointment confirmed'} — ${appointment.referenceCode}`,
        htmlContent: customerHtml,
      }),
    },
    {
      recipient: 'admin',
      send: () => sendBrevoEmail({
        to: SALON_EMAIL_ADDRESS,
        subject: `New ${isPickup ? 'product pick-up' : 'appointment'} — ${appointment.referenceCode}`,
        htmlContent: salonHtml,
      }),
    },
  ];
  const results = await Promise.all(deliveries.map(async ({ recipient, send }) => {
    try {
      await send();
      console.info(`Brevo accepted ${recipient} booking email for reference ${appointment.referenceCode}.`);
      return { recipient, accepted: true };
    } catch (error) {
      console.error(`Brevo ${recipient} booking email failed for reference ${appointment.referenceCode}:`, error.message);
      return { recipient, accepted: false, error: error.message };
    }
  }));
  const customer = results.find((result) => result.recipient === 'customer');
  const admin = results.find((result) => result.recipient === 'admin');
  const failures = results.filter((result) => !result.accepted);
  return {
    sent: failures.length === 0,
    customer: { accepted: customer.accepted, error: customer.error },
    admin: { accepted: admin.accepted, error: admin.error },
    message: failures.length === 0 ? undefined : 'Booking saved, but one or more emails were not accepted by Brevo.',
  };
}

async function sendAppointmentReminder(appointment) {
  const customerName = escapeHtml(appointment.fullName);
  const serviceNames = escapeHtml(appointment.serviceNames.join(', '));
  const stylistName = escapeHtml(appointment.stylistName);
  const date = escapeHtml(formatLongDate(appointment.date));
  const startTime = escapeHtml(appointment.startTime);
  const endTime = escapeHtml(appointment.endTime);
  const referenceCode = escapeHtml(appointment.referenceCode);
  const htmlContent = `
    <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:auto;padding:24px">
      <h2>Le Salon NYC — ${appointment.isPickup ? 'Product Pick-up Reminder' : 'Appointment Reminder'}</h2>
      <p>Hello ${customerName},</p>
      <p>This is a reminder of your upcoming ${appointment.isPickup ? 'product pick-up' : 'appointment'}:</p>
      <p><strong>${appointment.isPickup ? 'Products' : 'Services & products'}:</strong> ${serviceNames}<br>
      ${appointment.isPickup
    ? `<strong>Pick-up date and time:</strong> ${date}, ${startTime} (New York time)<br>`
    : `<strong>Stylist:</strong> ${stylistName}<br>
      <strong>Date:</strong> ${date}<br>
      <strong>Time:</strong> ${startTime} – ${endTime} (New York time)<br>`}
      <strong>Reference code:</strong> ${referenceCode}</p>
      <p>${appointment.isPickup ? 'Please arrive at your selected pick-up time.' : 'Please arrive 10–15 minutes before your appointment.'} If you need to cancel or make changes, please call us at ${escapeHtml(SALON_PHONE)}.</p>
      ${SALON_EMAIL_FOOTER}
    </div>`;
  return sendBrevoEmail({
    to: appointment.email,
    subject: `${appointment.isPickup ? 'Product pick-up reminder' : 'Appointment reminder'} — ${appointment.referenceCode}`,
    htmlContent,
  });
}

function formatAppointment(row) {
  return {
    id: row.id,
    referenceCode: row.reference_code,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    notes: row.notes,
    serviceIds: row.service_ids,
    serviceNames: row.service_names,
    price: Number(row.starting_price),
    consultationRequired: row.consultation_required,
    duration: row.duration_minutes,
    isPickup: Boolean(row.is_pickup),
    stylistId: row.stylist_id,
    stylistName: row.is_pickup ? 'Product pick-up' : STYLIST_NAMES[row.stylist_id] || row.stylist_id,
    date: formatDateOnly(row.appointment_date),
    startTime: formatTime(row.start_minute),
    endTime: formatTime(row.end_minute),
    status: row.status,
  };
}

function formatService(row) {
  const isProduct = Boolean(row.is_product);
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    price: row.price === null ? null : Number(row.price),
    priceSuffix: row.price_suffix,
    duration: isProduct ? 0 : row.duration_minutes,
    isProduct,
    active: row.active,
    description: row.description || '',
  };
}

function normalizeService(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const category = typeof body.category === 'string' ? body.category.trim() : '';
  const priceSuffix = typeof body.priceSuffix === 'string' ? body.priceSuffix.trim() : '';
  const price = body.price === '' || body.price === null ? null : Number(body.price);
  const isProduct = category.toLowerCase() === 'product';
  const duration = isProduct ? 0 : Number(body.duration);
  if (name.length < 2 || name.length > 120) {
    return { error: 'Service name must be between 2 and 120 characters.' };
  }
  if (category.length < 2 || category.length > 60) {
    return { error: 'Service category must be between 2 and 60 characters.' };
  }
  if (price !== null && (!Number.isFinite(price) || price < 0 || price > 100000)) {
    return { error: 'Enter a valid service price from $0 to $100,000, or leave it blank for a consultation.' };
  }
  if (priceSuffix.length > 40) {
    return { error: 'Price label must be 40 characters or fewer.' };
  }
  if (!isProduct && (!Number.isInteger(duration) || duration < 15 || duration > 600)) {
    return { error: 'Service duration must be from 15 to 600 minutes.' };
  }
  // Description is optional; null means "not sent" so an update keeps the
  // existing description.
  const description = typeof body.description === 'string'
    ? body.description.trim().replace(/\s+/g, ' ')
    : null;
  if (description !== null && description.length > 300) {
    return { error: 'Service description must be 300 characters or fewer.' };
  }
  return {
    value: {
      name,
      category,
      price,
      priceSuffix,
      duration,
      isProduct,
      description,
    },
  };
}

function getAdminPin() {
  const pin = process.env.ADMIN_PIN;
  return typeof pin === 'string' && /^\d{6}$/.test(pin) ? pin : null;
}

function getAdminSessionToken(req) {
  const cookieHeader = req.headers.cookie || '';
  const cookie = cookieHeader.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${ADMIN_SESSION_COOKIE}=`));
  if (!cookie) return false;

  let token;
  try {
    token = decodeURIComponent(cookie.slice(ADMIN_SESSION_COOKIE.length + 1));
  } catch {
    return null;
  }
  return /^[a-f0-9]{64}$/.test(token) ? token : null;
}

function getAdminClientKey(req) {
  const forwardedIp = req.headers['x-real-ip'];
  const address = typeof forwardedIp === 'string' && forwardedIp
    ? forwardedIp
    : req.ip || req.socket.remoteAddress || 'unknown';
  return crypto.createHash('sha256').update(address).digest('hex');
}

// Fixed-window rate limiter stored in PostgreSQL so it works across every
// serverless instance. If the limiter itself fails, the request is allowed so
// customers are never blocked by a limiter problem.
function rateLimit(scope, maxRequests, windowSeconds, message) {
  return async (req, res, next) => {
    const bucketKey = crypto.createHash('sha256')
      .update(`${scope}:${getAdminClientKey(req)}`)
      .digest('hex');
    try {
      const result = await pool.query(
        `INSERT INTO api_rate_limits (bucket_key, request_count, window_started_at)
         VALUES ($1, 1, NOW())
         ON CONFLICT (bucket_key) DO UPDATE SET
           request_count = CASE
             WHEN api_rate_limits.window_started_at <= NOW() - make_interval(secs => $2)
             THEN 1 ELSE api_rate_limits.request_count + 1 END,
           window_started_at = CASE
             WHEN api_rate_limits.window_started_at <= NOW() - make_interval(secs => $2)
             THEN NOW() ELSE api_rate_limits.window_started_at END
         RETURNING request_count,
           GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_started_at + make_interval(secs => $2) - NOW()))))::INTEGER AS retry_after;`,
        [bucketKey, windowSeconds]
      );
      const { request_count: count, retry_after: retryAfter } = result.rows[0];
      if (count > maxRequests) {
        res.setHeader('Retry-After', String(retryAfter));
        return res.status(429).json({ error: message });
      }
    } catch (error) {
      console.error(`Rate limiter (${scope}) failed; allowing request:`, error.message);
    }
    return next();
  };
}

const bookingRateLimit = rateLimit(
  'booking', 20, 60 * 60,
  'Too many booking attempts from this connection. Please wait a while or call the salon at (212) 949-6693.'
);
const cancelRateLimit = rateLimit(
  'cancel', 10, 15 * 60,
  'Too many cancellation attempts. Please wait 15 minutes or call the salon at (212) 949-6693.'
);
const availabilityRateLimit = rateLimit(
  'availability', 180, 60,
  'Too many availability requests. Please wait a minute and try again.'
);

async function requireAdmin(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  if (!getAdminPin()) {
    return res.status(503).json({
      error: 'Admin access is not configured. Set ADMIN_PIN to a six-digit numeric PIN in Vercel.',
    });
  }
  const token = getAdminSessionToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Admin sign-in is required.' });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const session = await pool.query(
      'SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW();',
      [tokenHash]
    );
    if (session.rowCount === 0) {
      return res.status(401).json({ error: 'Admin sign-in is required.' });
    }
    return next();
  } catch (error) {
    console.error('Admin session validation failed:', error.message);
    return res.status(503).json({ error: 'Admin access is temporarily unavailable. Please try again.' });
  }
}

function sendAdminSessionCookie(req, res, token) {
  const secure = process.env.VERCEL === '1' || req.secure;
  res.setHeader('Set-Cookie',
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=${ADMIN_SESSION_DURATION_MS / 1000}; Path=/api; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
}

// Fingerprint of everything the schema setup does. When a database has already
// been set up with this exact fingerprint, cold starts skip the CREATE/ALTER
// work entirely (one quick query instead of a full setup), which makes the
// first request after an idle period much faster. Any change to the setup code,
// seeds, or migrations changes the fingerprint, so the setup runs once again.
function getSchemaFingerprint() {
  return `schema:${crypto.createHash('sha256')
    .update(runDatabaseSetup.toString())
    .update(applyServiceMigrations.toString())
    .update(JSON.stringify(SERVICE_SEEDS))
    .update(JSON.stringify(SERVICE_MIGRATIONS))
    .digest('hex')
    .slice(0, 32)}`;
}

async function isSchemaCurrent(fingerprint) {
  try {
    const result = await pool.query('SELECT 1 FROM schema_migrations WHERE id = $1;', [fingerprint]);
    return result.rowCount > 0;
  } catch (error) {
    if (error.code === '42P01') return false; // schema_migrations does not exist yet
    throw error;
  }
}

async function initializeDatabase() {
  const fingerprint = getSchemaFingerprint();
  if (await isSchemaCurrent(fingerprint)) return;

  const client = await pool.connect();
  try {
    // Serialize schema setup so several serverless instances starting at the
    // same time cannot run the CREATE/ALTER statements concurrently. A
    // transaction-level lock is used so it is safe with Neon's pooled
    // (PgBouncer) connection strings.
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock($1);', [DATABASE_INIT_LOCK_KEY]);
      await runDatabaseSetup(client);
      await client.query(
        'INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING;',
        [fingerprint]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  } finally {
    client.release();
  }
}

async function runDatabaseSetup(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_appointments (
      id BIGSERIAL PRIMARY KEY,
      reference_code VARCHAR(16) NOT NULL UNIQUE,
      full_name VARCHAR(255) NOT NULL,
      email VARCHAR(320) NOT NULL,
      phone VARCHAR(50) NOT NULL,
      notes VARCHAR(500) NOT NULL DEFAULT '',
      service_ids INTEGER[] NOT NULL,
      service_names TEXT[] NOT NULL,
      starting_price NUMERIC(10, 2) NOT NULL,
      consultation_required BOOLEAN NOT NULL DEFAULT FALSE,
      duration_minutes INTEGER NOT NULL,
      stylist_id VARCHAR(32) NOT NULL,
      is_pickup BOOLEAN NOT NULL DEFAULT FALSE,
      appointment_date DATE NOT NULL,
      start_minute INTEGER NOT NULL,
      end_minute INTEGER NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'confirmed'
        CHECK (status IN ('confirmed', 'canceled', 'completed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reminder_sent_at TIMESTAMPTZ,
      CHECK (start_minute >= 0 AND end_minute > start_minute AND end_minute <= 1440)
    );
    CREATE TABLE IF NOT EXISTS booking_services (
      id SERIAL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      category VARCHAR(60) NOT NULL,
      price NUMERIC(10, 2),
      price_suffix VARCHAR(40) NOT NULL DEFAULT '',
      duration_minutes INTEGER NOT NULL,
      is_product BOOLEAN NOT NULL DEFAULT FALSE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT booking_services_duration_minutes_check CHECK (
        (is_product AND duration_minutes = 0)
        OR (NOT is_product AND duration_minutes BETWEEN 15 AND 600)
      )
    );
    ALTER TABLE booking_services
      ADD COLUMN IF NOT EXISTS is_product BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE booking_appointments
      ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
    ALTER TABLE booking_appointments
      ADD COLUMN IF NOT EXISTS is_pickup BOOLEAN NOT NULL DEFAULT FALSE;
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'booking_appointments'::regclass
          AND conname = 'booking_appointments_status_check'
          AND pg_get_constraintdef(oid) ILIKE '%completed%'
      ) THEN
        ALTER TABLE booking_appointments
          DROP CONSTRAINT IF EXISTS booking_appointments_status_check;
        ALTER TABLE booking_appointments
          ADD CONSTRAINT booking_appointments_status_check
          CHECK (status IN ('confirmed', 'canceled', 'completed'));
      END IF;
    END $$;
    CREATE INDEX IF NOT EXISTS booking_appointments_date_status_idx
      ON booking_appointments (appointment_date, status);
    CREATE TABLE IF NOT EXISTS admin_login_attempts (
      client_key CHAR(64) PRIMARY KEY,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_until TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash CHAR(64) PRIMARY KEY,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS admin_sessions_expires_at_idx
      ON admin_sessions (expires_at);
    CREATE INDEX IF NOT EXISTS booking_appointments_email_idx
      ON booking_appointments (LOWER(email));
    ALTER TABLE booking_services
      ADD COLUMN IF NOT EXISTS description VARCHAR(300) NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id VARCHAR(100) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS api_rate_limits (
      bucket_key CHAR(64) PRIMARY KEY,
      request_count INTEGER NOT NULL DEFAULT 1,
      window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS backup_log (
      id BIGSERIAL PRIMARY KEY,
      reason VARCHAR(20) NOT NULL,
      succeeded BOOLEAN NOT NULL,
      appointment_count INTEGER,
      sent_to VARCHAR(320),
      error VARCHAR(500),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS backup_log_created_at_idx
      ON backup_log (created_at DESC);
    CREATE TABLE IF NOT EXISTS salon_closed_dates (
      closed_date DATE PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  const productDurationMigration = await db.query(
    `INSERT INTO schema_migrations (id)
     VALUES ('2026-12-product-duration-check')
     ON CONFLICT (id) DO NOTHING
     RETURNING id;`
  );
  if (productDurationMigration.rowCount > 0) {
    await db.query(`
      ALTER TABLE booking_services
        DROP CONSTRAINT IF EXISTS booking_services_duration_minutes_check;
      ALTER TABLE booking_services
        ADD CONSTRAINT booking_services_duration_minutes_check CHECK (
          (is_product AND duration_minutes = 0)
          OR (NOT is_product AND duration_minutes BETWEEN 15 AND 600)
        );
    `);
  }
  // Database-level guarantee that two confirmed appointments can never overlap,
  // even under simultaneous requests. Skipped with a warning (instead of taking
  // the API down) if the extension is unavailable or old data already overlaps.
  await db.query(`
    DO $$
    BEGIN
      CREATE EXTENSION IF NOT EXISTS btree_gist;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'booking_appointments_no_overlap'
      ) THEN
        ALTER TABLE booking_appointments
          ADD CONSTRAINT booking_appointments_no_overlap
          EXCLUDE USING gist (
            appointment_date WITH =,
            int4range(start_minute, end_minute) WITH &&
          ) WHERE (status = 'confirmed');
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Appointment overlap constraint was not added: %', SQLERRM;
    END $$;
  `);
  const pickupOverlapMigration = await db.query(
    `INSERT INTO schema_migrations (id)
     VALUES ('2026-12-product-pickup-overlap')
     ON CONFLICT (id) DO NOTHING
     RETURNING id;`
  );
  if (pickupOverlapMigration.rowCount > 0) {
    await db.query(`
      DO $$
      BEGIN
        ALTER TABLE booking_appointments
          DROP CONSTRAINT IF EXISTS booking_appointments_no_overlap;
        ALTER TABLE booking_appointments
          ADD CONSTRAINT booking_appointments_no_overlap
          EXCLUDE USING gist (
            appointment_date WITH =,
            int4range(start_minute, end_minute) WITH &&
          ) WHERE (status = 'confirmed' AND NOT is_pickup);
      EXCEPTION
        WHEN undefined_object OR insufficient_privilege OR feature_not_supported THEN
          RAISE WARNING 'Pickup-aware overlap constraint was not added: %', SQLERRM;
      END $$;
    `);
  }
  const seedValues = [];
  const seedRows = SERVICE_SEEDS.map((service, index) => {
    const firstParameter = index * 6 + 1;
    seedValues.push(
      service.id,
      service.name,
      service.category,
      service.price,
      service.priceSuffix,
      service.duration
    );
    return `($${firstParameter}, $${firstParameter + 1}, $${firstParameter + 2}, $${firstParameter + 3}, $${firstParameter + 4}, $${firstParameter + 5})`;
  });
  await db.query(
    `INSERT INTO booking_services (id, name, category, price, price_suffix, duration_minutes)
     VALUES ${seedRows.join(', ')}
     ON CONFLICT (id) DO NOTHING;`,
    seedValues
  );
  await db.query(
    `SELECT setval(
      pg_get_serial_sequence('booking_services', 'id'),
      GREATEST(COALESCE((SELECT MAX(id) FROM booking_services), 1), 1),
      EXISTS (SELECT 1 FROM booking_services)
    );`
  );
  await applyServiceMigrations(db);
  const restoreTreatmentCatalog = await db.query(
    `INSERT INTO schema_migrations (id)
     VALUES ('2026-12-restore-treatment-category')
     ON CONFLICT (id) DO NOTHING
     RETURNING id;`
  );
  if (restoreTreatmentCatalog.rowCount > 0) {
    const addOnColumn = await db.query(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_name = 'booking_services' AND column_name = 'is_add_on';`
    );
    const names = [
      'soothe plus treatment',
      'aqua boost hair mask treatment',
      'aqua boost treatment',
      'power build hair mask treatment',
      'power build treatment',
      'power build revamp treatment',
      'power build revamp',
    ];
    const updateQuery = addOnColumn.rowCount > 0
      ? `UPDATE booking_services
         SET category = $1, is_add_on = FALSE, updated_at = NOW()
         WHERE LOWER(name) = ANY($2::TEXT[]);`
      : `UPDATE booking_services
         SET category = $1, updated_at = NOW()
         WHERE LOWER(name) = ANY($2::TEXT[]);`;
    const restored = await db.query(updateQuery, ['Shampoo & Conditioning Treatments', names]);
    console.info(`Restored the original treatment category for ${restored.rowCount} services.`);
  }
  console.log('Connected to PostgreSQL; booking table is ready.');
}

// One-time catalog additions. Each runs exactly once per database (tracked in
// schema_migrations), so later edits, renames, or archives made in Admin are
// never overwritten. A service whose name already exists is not added again.
const SERVICE_MIGRATIONS = [
  {
    id: '2026-12-organic-colour-systems-treatments',
    services: [
      {
        name: 'Soothe Plus Treatment',
        category: 'Shampoo & Conditioning Treatments',
        price: 35,
        priceSuffix: '',
        duration: 30,
        description: 'A cooling, soothing spray-on scalp treatment that calms irritation and inflammation. Ideal for sensitive, itchy, or irritated scalps; naturally preserved and fragrance-free.',
      },
      {
        name: 'Power Build Treatment',
        category: 'Shampoo & Conditioning Treatments',
        price: 35,
        priceSuffix: '',
        duration: 30,
        description: 'An intensive volumizing treatment that lifts fine, limp, colored, or bleached hair. Applied under gentle heat for fuller, stronger-looking hair.',
      },
      {
        name: 'Power Build Revamp',
        category: 'Shampoo & Conditioning Treatments',
        price: 35,
        priceSuffix: '',
        duration: 30,
        description: 'A highly concentrated strengthening treatment for chemically damaged, weak, fine, or limp hair that helps reduce breakage.',
      },
      {
        name: 'Status Quo Protect Treatment',
        category: 'Shampoo & Conditioning Treatments',
        price: 40,
        priceSuffix: '',
        duration: 30,
        description: "A protein and moisture treatment that maintains hair's natural balance and shields it from UV, sun, sea, chlorine, humidity, and pollution.",
      },
    ],
  },
  {
    // Corrected prices, clearer "what it does / hair type" descriptions, and
    // the Aqua Boost Treatment.
    id: '2026-12-treatment-prices-descriptions-aqua-boost',
    updates: [
      {
        name: 'Soothe Plus Treatment',
        price: 40,
        description: 'Calms scalp irritation and inflammation with a cooling, soothing spray-on treatment. Best for sensitive, itchy, or irritated scalps; naturally preserved and fragrance-free.',
      },
      {
        name: 'Power Build Treatment',
        price: 35,
        description: 'An intensive volumizing treatment that lifts and builds body, applied under gentle heat. Best for fine, limp, colored, or bleached hair.',
      },
      {
        name: 'Power Build Revamp',
        price: 35,
        description: 'A highly concentrated treatment that strengthens hair and reduces breakage. Best for chemically damaged, weak, fine, or limp hair.',
      },
      {
        name: 'Status Quo Protect Treatment',
        price: 35,
        description: "A protein and moisture treatment that keeps hair's natural balance and protects it from UV, sun, sea, chlorine, and humidity. Best for all hair types, especially hair exposed to sun or swimming.",
      },
    ],
    services: [
      {
        name: 'Aqua Boost Treatment',
        category: 'Shampoo & Conditioning Treatments',
        price: 35,
        priceSuffix: '',
        duration: 30,
        description: 'An intense moisturizing treatment with aloe vera, wheat protein, and vitamin B5 that revives dry hair and improves color retention. Best for dry, damaged, or colored hair that is low in moisture.',
      },
    ],
  },
  {
    id: '2026-12-control-hair-products',
    services: [
      {
        name: 'Control Volume Mousse',
        category: 'Product',
        price: 25,
        priceSuffix: '',
        duration: 0,
        isProduct: true,
        description: 'Volume mousse is a unique natural soft hold styling product designed to give exceptional curl memory, anti-frizz and lustrous shine. Volume is suitable for all hair types.',
      },
      {
        name: 'Control Shine',
        category: 'Product',
        price: 25,
        priceSuffix: '',
        duration: 0,
        isProduct: true,
        description: 'Shine is a unique blend of marigold and green tea oil creating a lightweight spray that gives outstanding shine, protection and anti-frizz.',
      },
      {
        name: 'Control Glaze',
        category: 'Product',
        price: 25,
        priceSuffix: '',
        duration: 0,
        isProduct: true,
        description: 'Glaze is a unique natural soft hold product that gives exceptional memory and retention to your curls. This product provides anti-frizz with natural shine.',
      },
      {
        name: 'Control Finishing Spray',
        category: 'Product',
        price: 25,
        priceSuffix: '',
        duration: 0,
        isProduct: true,
        description: 'Finale is a firm hold hairspray that contains a blend of natural proteins and conditioners to care for the hair, whilst also protecting it from the sun.',
      },
    ],
  },
];

async function applyServiceMigrations(db) {
  for (const migration of SERVICE_MIGRATIONS) {
    const claimed = await db.query(
      'INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING RETURNING id;',
      [migration.id]
    );
    if (claimed.rowCount === 0) continue;
    for (const update of migration.updates || []) {
      await db.query(
        `UPDATE booking_services
         SET price = $2::NUMERIC, description = $3::VARCHAR, updated_at = NOW()
         WHERE LOWER(name) = LOWER($1::VARCHAR);`,
        [update.name, update.price, update.description]
      );
    }
    for (const service of migration.services || []) {
      await db.query(
        `INSERT INTO booking_services
          (name, category, price, price_suffix, duration_minutes, description, is_product)
         SELECT $1::VARCHAR, $2::VARCHAR, $3::NUMERIC, $4::VARCHAR, $5::INTEGER, $6::VARCHAR, $7::BOOLEAN
         WHERE NOT EXISTS (
           SELECT 1 FROM booking_services WHERE LOWER(name) = LOWER($1::VARCHAR)
         );`,
        [service.name, service.category, service.price, service.priceSuffix, service.duration,
          service.description, service.isProduct === true]
      );
    }
    console.info(`Applied service catalog migration ${migration.id}.`);
  }
}

let databaseInitialization;

function ensureDatabaseInitialized() {
  if (!databaseInitialization) {
    databaseInitialization = initializeDatabase().catch((error) => {
      databaseInitialization = undefined;
      throw error;
    });
  }
  return databaseInitialization;
}

async function markElapsedAppointmentsCompleted(queryable = pool) {
  const result = await queryable.query(
    `UPDATE booking_appointments
     SET status = 'completed'
     WHERE status = 'confirmed'
       AND ((appointment_date + end_minute * INTERVAL '1 minute') AT TIME ZONE $1) <= NOW()
     RETURNING id;`,
    [TIME_ZONE]
  );
  if (result.rowCount > 0) {
    console.info(`Marked ${result.rowCount} elapsed appointments as completed.`);
  }
  return result.rowCount;
}

async function healthCheck(_req, res) {
  try {
    const overlap = await pool.query(
      "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'booking_appointments_no_overlap') AS present;"
    );
    let pooledConnection = false;
    try {
      pooledConnection = new URL(process.env.DATABASE_URL).hostname.includes('-pooler');
    } catch {
      pooledConnection = false;
    }
    const senderConfigured = Boolean(SALON_EMAIL_ADDRESS);
    const adminConfigured = Boolean(SALON_EMAIL_ADDRESS);
    const emailConfigured = Boolean((process.env.BREVO_API_KEY || '').trim() && senderConfigured && adminConfigured);
    res.status(200).json({
      status: 'ok',
      database: 'connected',
      overlapProtection: overlap.rows[0].present,
      pooledConnection,
      email: {
        configured: emailConfigured,
        apiKeyConfigured: Boolean((process.env.BREVO_API_KEY || '').trim()),
        senderConfigured,
        adminConfigured,
      },
    });
  } catch (error) {
    console.error('Health check database query failed:', error.message);
    res.status(503).json({ status: 'error', database: 'unavailable' });
  }
}

app.get('/', (_req, res) => res.status(200).send('Le Salon NYC booking API is running.'));
app.get('/health', healthCheck);
app.get('/api/health', healthCheck);

app.post(['/api/admin/login', '/api/admin-login'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configuredPin = getAdminPin();
  if (!configuredPin) {
    return res.status(503).json({
      error: 'Admin access is not configured. Set ADMIN_PIN to a six-digit numeric PIN in Vercel.',
    });
  }

  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  if (!/^\d{6}$/.test(pin)) {
    return res.status(400).json({ error: 'Enter your six-digit admin PIN.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const clientKey = getAdminClientKey(req);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1));', [clientKey]);
    const attemptsResult = await client.query(
      'SELECT failed_attempts, window_started_at, locked_until FROM admin_login_attempts WHERE client_key = $1 FOR UPDATE;',
      [clientKey]
    );
    const attempts = attemptsResult.rows[0];
    if (attempts?.locked_until && new Date(attempts.locked_until).getTime() > Date.now()) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'Too many incorrect PIN attempts. Please wait 15 minutes before trying again.' });
    }

    // Site-wide guard: if many wrong PINs arrive from many different networks
    // (a distributed guessing attack), pause all admin sign-ins for 15 minutes.
    const recentFailures = await client.query(
      `SELECT COALESCE(SUM(failed_attempts), 0)::INTEGER AS total
       FROM admin_login_attempts
       WHERE window_started_at > NOW() - INTERVAL '15 minutes';`
    );
    if (recentFailures.rows[0].total >= ADMIN_LOGIN_GLOBAL_MAX_FAILURES) {
      await client.query('ROLLBACK');
      console.warn('Admin sign-in paused: too many failed PIN attempts across all clients.');
      return res.status(429).json({
        error: 'Admin sign-in is temporarily paused because of many incorrect PIN attempts. Please try again in 15 minutes.',
      });
    }

    const pinMatches = crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(configuredPin));
    if (!pinMatches) {
      const currentWindow = attempts &&
        Date.now() - new Date(attempts.window_started_at).getTime() < ADMIN_LOGIN_WINDOW_MS;
      const failures = currentWindow ? attempts.failed_attempts + 1 : 1;
      await client.query(
        `INSERT INTO admin_login_attempts (client_key, failed_attempts, window_started_at, locked_until)
         VALUES ($1, $2::INTEGER, NOW(),
                 CASE WHEN $2::INTEGER >= $3::INTEGER THEN NOW() + INTERVAL '15 minutes' ELSE NULL END)
         ON CONFLICT (client_key) DO UPDATE
           SET failed_attempts = EXCLUDED.failed_attempts,
               window_started_at = EXCLUDED.window_started_at,
               locked_until = EXCLUDED.locked_until;`,
        [clientKey, failures, ADMIN_LOGIN_MAX_FAILURES]
      );
      await client.query('COMMIT');
      if (failures >= ADMIN_LOGIN_MAX_FAILURES) {
        return res.status(429).json({ error: 'Too many incorrect PIN attempts. Please wait 15 minutes before trying again.' });
      }
      return res.status(401).json({ error: 'The admin PIN is incorrect.' });
    }

    await client.query('DELETE FROM admin_login_attempts WHERE client_key = $1;', [clientKey]);
    await client.query("DELETE FROM admin_sessions WHERE expires_at < NOW();");
    await client.query("DELETE FROM admin_login_attempts WHERE window_started_at < NOW() - INTERVAL '1 day' AND (locked_until IS NULL OR locked_until < NOW());");
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await client.query(
      `INSERT INTO admin_sessions (token_hash, expires_at)
       VALUES ($1, NOW() + INTERVAL '8 hours');`,
      [tokenHash]
    );
    await client.query('COMMIT');
    sendAdminSessionCookie(req, res, token);
    return res.status(200).json({ authenticated: true });
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Admin login rollback failed:', rollbackError.message);
      }
    }
    console.error('Admin login failed:', error.message);
    return res.status(503).json({ error: 'Admin sign-in is temporarily unavailable. Please try again.' });
  } finally {
    if (client) client.release();
  }
});

app.get(['/api/admin/session', '/api/admin-session'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configured = Boolean(getAdminPin());
  const token = getAdminSessionToken(req);
  if (!configured || !token) {
    return res.status(200).json({ configured, authenticated: false });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = await pool.query(
      'SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW();',
      [tokenHash]
    );
    return res.status(200).json({ configured, authenticated: result.rowCount > 0 });
  } catch (error) {
    console.error('Admin session check failed:', error.message);
    return res.status(503).json({ error: 'Admin access is temporarily unavailable. Please try again.' });
  }
});

app.post(['/api/admin/logout', '/api/admin-logout'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const secure = process.env.VERCEL === '1';
  res.setHeader('Set-Cookie',
    `${ADMIN_SESSION_COOKIE}=; Max-Age=0; Path=/api; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  const token = getAdminSessionToken(req);
  if (token) {
    try {
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      await pool.query('DELETE FROM admin_sessions WHERE token_hash = $1;', [tokenHash]);
    } catch (error) {
      console.error('Admin logout failed:', error.message);
      return res.status(503).json({ error: 'Could not end the admin session. Please try again.' });
    }
  }
  return res.status(200).json({ authenticated: false });
});

app.get('/api/services', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await pool.query(
      `SELECT id, name, category, price, price_suffix, duration_minutes, is_product, active, description
       FROM booking_services
       WHERE active = TRUE
       ORDER BY id;`
    );
    // The public menu is identical for everyone, so Vercel's edge cache may
    // serve it for 10 seconds (and a slightly older copy for up to 20 more while
    // it refreshes). Visitors on slow connections get it instantly, and Admin
    // menu changes still appear within about 30 seconds. Browsers never cache it.
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    res.setHeader('CDN-Cache-Control', 'public, s-maxage=10, stale-while-revalidate=20');
    return res.status(200).json({ services: result.rows.map(formatService) });
  } catch (error) {
    console.error('Public service catalog query failed:', error.message);
    return res.status(503).json({ error: 'The service menu is temporarily unavailable. Please try again.' });
  }
});

app.get('/api/closed-dates', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await pool.query(
      `SELECT closed_date::TEXT AS closed_date
       FROM salon_closed_dates
       WHERE closed_date >= $1
       ORDER BY closed_date;`,
      [getSalonDate()]
    );
    return res.status(200).json({ closedDates: result.rows.map((row) => row.closed_date) });
  } catch (error) {
    console.error('Public closed-date query failed:', error.message);
    return res.status(503).json({ error: 'Salon closure dates are temporarily unavailable. Please try again.' });
  }
});

app.get(['/api/admin/closed-dates', '/api/admin-closed-dates'], requireAdmin, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await pool.query(
      `SELECT closed_date::TEXT AS closed_date
       FROM salon_closed_dates
       ORDER BY closed_date;`
    );
    return res.status(200).json({ closedDates: result.rows.map((row) => row.closed_date) });
  } catch (error) {
    console.error('Admin closed-date query failed:', error.message);
    return res.status(503).json({ error: 'Salon closure dates are temporarily unavailable. Please try again.' });
  }
});

app.post(['/api/admin/closed-dates', '/api/admin-closed-dates'], requireAdmin, async (req, res) => {
  const closedDate = req.body?.closedDate;
  if (!isValidDateString(closedDate)) {
    return res.status(400).json({ error: 'Choose a valid closure date.' });
  }
  const today = getSalonDate();
  if (closedDate < today) {
    return res.status(400).json({ error: 'Closure dates cannot be in the past.' });
  }
  if (closedDate > addDays(today, BOOKING_HORIZON_DAYS)) {
    return res.status(400).json({ error: `Closure dates can only be set up to ${BOOKING_HORIZON_DAYS} days ahead.` });
  }
  try {
    await pool.query(
      `INSERT INTO salon_closed_dates (closed_date)
       VALUES ($1)
       ON CONFLICT (closed_date) DO NOTHING;`,
      [closedDate]
    );
    return res.status(201).json({ closedDate });
  } catch (error) {
    console.error('Adding salon closure failed:', error.message);
    return res.status(503).json({ error: 'The closure date could not be saved. Please try again.' });
  }
});

app.delete(['/api/admin/closed-dates/:closedDate', '/api/admin-closed-dates/:closedDate'], requireAdmin, async (req, res) => {
  const closedDate = req.params.closedDate;
  if (!isValidDateString(closedDate)) {
    return res.status(400).json({ error: 'Choose a valid closure date.' });
  }
  try {
    const result = await pool.query(
      'DELETE FROM salon_closed_dates WHERE closed_date = $1;',
      [closedDate]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'That closure date is no longer set.' });
    }
    return res.status(200).json({ closedDate });
  } catch (error) {
    console.error('Removing salon closure failed:', error.message);
    return res.status(503).json({ error: 'The closure date could not be reopened. Please try again.' });
  }
});

app.get(['/api/admin/services', '/api/admin-services'], requireAdmin, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await pool.query(
      `SELECT id, name, category, price, price_suffix, duration_minutes, is_product, active, description
       FROM booking_services
       ORDER BY active DESC, category, name, id;`
    );
    return res.status(200).json({ services: result.rows.map(formatService) });
  } catch (error) {
    console.error('Admin service catalog query failed:', error.message);
    return res.status(503).json({ error: 'The service catalog is temporarily unavailable. Please try again.' });
  }
});

app.post(['/api/admin/services', '/api/admin-services'], requireAdmin, async (req, res) => {
  const normalized = normalizeService(req.body || {});
  if (normalized.error) return res.status(400).json({ error: normalized.error });
  try {
    const { name, category, price, priceSuffix, duration, isProduct, description } = normalized.value;
    const result = await pool.query(
      `INSERT INTO booking_services
        (name, category, price, price_suffix, duration_minutes, description, is_product)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, category, price, price_suffix, duration_minutes, is_product, active, description;`,
      [name, category, price, priceSuffix, duration, description || '', isProduct]
    );
    return res.status(201).json({ service: formatService(result.rows[0]) });
  } catch (error) {
    console.error('Admin service creation failed:', error.message);
    return res.status(503).json({ error: 'The service could not be added. Please try again.' });
  }
});

// Vercel's catch-all function only serves single-segment /api paths, so the
// flat /api/admin-service-update and /api/admin-service-archive routes (with
// the id in the JSON body) are the ones used in production.
function getServiceId(req) {
  return String(req.params.id ?? req.body?.id ?? '');
}

app.put(['/api/admin/services/:id', '/api/admin-services/:id', '/api/admin-service-update'], requireAdmin, async (req, res) => {
  const serviceId = getServiceId(req);
  if (!/^\d+$/.test(serviceId) || !Number.isSafeInteger(Number(serviceId))) {
    return res.status(400).json({ error: 'Choose a valid service.' });
  }
  const normalized = normalizeService(req.body || {});
  if (normalized.error) return res.status(400).json({ error: normalized.error });
  const active = typeof req.body.active === 'boolean' ? req.body.active : true;
  try {
    const { name, category, price, priceSuffix, duration, isProduct, description } = normalized.value;
    const result = await pool.query(
      `UPDATE booking_services
       SET name = $2, category = $3, price = $4, price_suffix = $5,
           duration_minutes = $6, active = $7, is_product = $8,
           description = COALESCE($9, description), updated_at = NOW()
       WHERE id = $1
       RETURNING id, name, category, price, price_suffix, duration_minutes, is_product, active, description;`,
      [serviceId, name, category, price, priceSuffix, duration, active, isProduct, description]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'That service was not found.' });
    return res.status(200).json({ service: formatService(result.rows[0]) });
  } catch (error) {
    console.error('Admin service update failed:', error.message);
    return res.status(503).json({ error: 'The service could not be updated. Please try again.' });
  }
});

app.patch(['/api/admin/services/:id/archive', '/api/admin-services/:id/archive', '/api/admin-service-archive'], requireAdmin, async (req, res) => {
  const serviceId = getServiceId(req);
  if (!/^\d+$/.test(serviceId) || !Number.isSafeInteger(Number(serviceId))) {
    return res.status(400).json({ error: 'Choose a valid service.' });
  }
  try {
    const result = await pool.query(
      `UPDATE booking_services
       SET active = FALSE, updated_at = NOW()
       WHERE id = $1 AND active = TRUE
       RETURNING id, name, category, price, price_suffix, duration_minutes, is_product, active, description;`,
      [serviceId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'That active service was not found.' });
    return res.status(200).json({ service: formatService(result.rows[0]) });
  } catch (error) {
    console.error('Admin service archive failed:', error.message);
    return res.status(503).json({ error: 'The service could not be archived. Please try again.' });
  }
});

app.get(['/api/admin/customers', '/api/admin-customers'], requireAdmin, async (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const limit = Number(req.query.limit || 50);
  const offset = Number(req.query.offset || 0);

  if (search.length < 2 || search.length > 100) {
    return res.status(400).json({ error: 'Enter between 2 and 100 characters to search customers.' });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: 'Choose a valid customer page.' });
  }

  try {
    const result = await pool.query(
      `SELECT LOWER(email) AS email,
              (ARRAY_AGG(full_name ORDER BY appointment_date DESC, start_minute DESC, id DESC))[1] AS full_name,
              (ARRAY_AGG(phone ORDER BY appointment_date DESC, start_minute DESC, id DESC))[1] AS phone,
              COUNT(*)::INTEGER AS appointment_count,
              MAX(appointment_date)::TEXT AS last_appointment
       FROM booking_appointments
       WHERE full_name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1
       GROUP BY LOWER(email)
       ORDER BY MAX(appointment_date) DESC, LOWER(email)
       LIMIT $2 OFFSET $3;`,
      [`%${search}%`, limit + 1, offset]
    );
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    return res.status(200).json({
      customers: rows.map((row) => ({
        email: row.email,
        fullName: row.full_name,
        phone: row.phone,
        appointmentCount: row.appointment_count,
        lastAppointment: row.last_appointment,
      })),
      hasMore,
    });
  } catch (error) {
    console.error('Admin customer search failed:', error.message);
    return res.status(503).json({ error: 'Customer history is temporarily unavailable. Please try again.' });
  }
});

app.get(['/api/admin/customer-appointments', '/api/admin-customer-appointments'], requireAdmin, async (req, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Choose a valid customer email address.' });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: 'Choose a valid appointment history page.' });
  }

  try {
    await markElapsedAppointmentsCompleted();
    const result = await pool.query(
      `SELECT * FROM booking_appointments
       WHERE LOWER(email) = $1
       ORDER BY appointment_date DESC, start_minute DESC, id DESC
       LIMIT $2 OFFSET $3;`,
      [email, limit + 1, offset]
    );
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    return res.status(200).json({
      appointments: rows.map(formatAppointment),
      hasMore,
    });
  } catch (error) {
    console.error('Admin customer appointment history query failed:', error.message);
    return res.status(503).json({ error: 'Customer appointment history is temporarily unavailable. Please try again.' });
  }
});

app.get(['/api/admin/appointments', '/api/admin-appointments'], requireAdmin, async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : 'all';
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const date = typeof req.query.date === 'string' ? req.query.date : '';
  const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate : '';
  const toDate = typeof req.query.toDate === 'string' ? req.query.toDate : '';
  const limit = Number(req.query.limit || 50);
  const offset = Number(req.query.offset || 0);

  if (!['all', 'confirmed', 'canceled', 'completed'].includes(status)) {
    return res.status(400).json({ error: 'Choose a valid appointment status filter.' });
  }
  if (search.length > 100) {
    return res.status(400).json({ error: 'Search text must be 100 characters or fewer.' });
  }
  if (date && !isValidDateString(date)) {
    return res.status(400).json({ error: 'Choose a valid appointment date.' });
  }
  if ((fromDate && !isValidDateString(fromDate)) ||
      (toDate && !isValidDateString(toDate)) ||
      Boolean(fromDate) !== Boolean(toDate) ||
      (date && (fromDate || toDate))) {
    return res.status(400).json({ error: 'Choose a valid appointment date range.' });
  }
  if (fromDate && (
    fromDate > toDate ||
    (new Date(`${toDate}T00:00:00.000Z`) - new Date(`${fromDate}T00:00:00.000Z`)) / 86400000 > 6
  )) {
    return res.status(400).json({ error: 'Appointment calendar ranges must cover no more than seven days.' });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > (fromDate ? 500 : 100) ||
      !Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: 'Choose a valid appointment page.' });
  }

  const conditions = [];
  const values = [];
  if (status !== 'all') {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  if (date) {
    values.push(date);
    conditions.push(`appointment_date = $${values.length}`);
  }
  if (fromDate) {
    values.push(fromDate);
    conditions.push(`appointment_date >= $${values.length}`);
    values.push(toDate);
    conditions.push(`appointment_date <= $${values.length}`);
  }
  if (search) {
    values.push(`%${search}%`);
    const parameter = `$${values.length}`;
    conditions.push(`(reference_code ILIKE ${parameter} OR full_name ILIKE ${parameter} OR email ILIKE ${parameter} OR phone ILIKE ${parameter})`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  values.push(limit + 1, offset);

  try {
    await markElapsedAppointmentsCompleted();
    const result = await pool.query(
      `SELECT * FROM booking_appointments
       ${whereClause}
       ORDER BY
         CASE
           WHEN status = 'confirmed'
             AND appointment_date + start_minute * INTERVAL '1 minute'
               >= (NOW() AT TIME ZONE 'America/New_York')
           THEN 0
           ELSE 1
         END,
         CASE
           WHEN status = 'confirmed'
             AND appointment_date + start_minute * INTERVAL '1 minute'
               >= (NOW() AT TIME ZONE 'America/New_York')
           THEN appointment_date
         END ASC,
         CASE
           WHEN status = 'confirmed'
             AND appointment_date + start_minute * INTERVAL '1 minute'
               >= (NOW() AT TIME ZONE 'America/New_York')
           THEN start_minute
         END ASC,
         appointment_date DESC, start_minute DESC, id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length};`,
      values
    );
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;
    return res.status(200).json({
      appointments: rows.map(formatAppointment),
      hasMore,
    });
  } catch (error) {
    console.error('Admin appointments query failed:', error.message);
    return res.status(503).json({ error: 'Appointments are temporarily unavailable. Please try again.' });
  }
});

// ---------------------------------------------------------------------------
// Backups and exports
// ---------------------------------------------------------------------------

function getBackupRecipient() {
  return SALON_EMAIL_ADDRESS;
}

// Separate from sendBrevoEmail so the customer and salon emails are untouched.
async function sendBrevoBackupEmail({ to, subject, htmlContent, attachments }) {
  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  if (!apiKey) throw new Error('Missing BREVO_API_KEY in the backend environment.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: { name: 'Le Salon NYC Booking Backup', email: SALON_EMAIL_ADDRESS },
        to: [{ email: to }],
        subject,
        htmlContent,
        attachment: attachments.map(({ name, content }) => ({
          name,
          content: (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')).toString('base64'),
        })),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const details = await response.text();
      throw new Error(`Brevo rejected the backup email (HTTP ${response.status}): ${details.slice(0, 300)}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function recordBackup(reason, succeeded, appointmentCount, sentTo, error) {
  try {
    await pool.query(
      `INSERT INTO backup_log (reason, succeeded, appointment_count, sent_to, error)
       VALUES ($1, $2, $3, $4, $5);`,
      [reason, succeeded, appointmentCount, sentTo || null, error ? String(error).slice(0, 500) : null]
    );
    await pool.query("DELETE FROM backup_log WHERE created_at < NOW() - INTERVAL '180 days';");
  } catch (logError) {
    console.error('Could not record the backup result:', logError.message);
  }
}

const BACKUP_REASON_LABELS = {
  weekly: 'Weekly records backup',
  daily: 'Daily automatic backup',
  manual: 'Backup requested from Admin',
  'before-erase': 'Safety backup taken before erasing all appointments',
};

function getGeneratedLabel() {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  }).format(new Date());
}

// Emails the salon a complete copy of the booking records as an easy-to-read PDF.
async function emailBackup(reason) {
  const recipient = getBackupRecipient();
  let appointmentCount = null;
  try {
    if (!recipient) throw new Error('The salon backup recipient is not configured.');
    const data = await backup.collectBackupData(pool);
    appointmentCount = data.appointments.length;
    const stamp = backup.getBackupDateStamp();
    const statusCounts = data.appointments.reduce((counts, row) => {
      counts[row.status] = (counts[row.status] || 0) + 1;
      return counts;
    }, {});
    const label = BACKUP_REASON_LABELS[reason] || 'Backup';
    const pdf = await buildBackupPdf(data, { today: stamp, generatedLabel: getGeneratedLabel() });
    await sendBrevoBackupEmail({
      to: recipient,
      subject: `Le Salon NYC booking backup – ${stamp}${reason === 'before-erase' ? ' (before erase)' : ''}`,
      htmlContent: `
        <div style="font-family: Arial, sans-serif; color: #111; line-height: 1.5;">
          <h2 style="margin: 0 0 12px;">${escapeHtml(label)}</h2>
          <p>Attached is a PDF with a complete copy of the booking records as of ${escapeHtml(formatLongDate(stamp))}:
             upcoming appointments, the past 7 days, the customer directory, the full appointment history,
             and the service menu. Open the attachment to view or print it.</p>
          <ul>
            <li><strong>Appointments:</strong> ${data.appointments.length}
              (${statusCounts.confirmed || 0} upcoming, ${statusCounts.completed || 0} completed, ${statusCounts.canceled || 0} canceled)</li>
            <li><strong>Customers:</strong> ${new Set(data.appointments.map((row) => String(row.email).toLowerCase())).size}</li>
            <li><strong>Services:</strong> ${data.services.length}</li>
          </ul>
          <p style="color: #555; font-size: 13px;">Keep this email: it is your off-site copy of the salon's
             appointment and customer records. It contains customer contact details, so please do not forward it.</p>
        </div>`,
      attachments: [
        { name: `Le-Salon-NYC-records-${stamp}.pdf`, content: pdf },
      ],
    });
    await recordBackup(reason, true, appointmentCount, recipient, null);
    return { sentTo: recipient, appointmentCount };
  } catch (error) {
    console.error(`Backup email (${reason}) failed:`, error.message);
    await recordBackup(reason, false, appointmentCount, recipient, error.message);
    throw error;
  }
}

function isAuthorizedCronRequest(req) {
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret) return false;
  const authorization = req.get('authorization') || '';
  const supplied = Buffer.from(authorization.startsWith('Bearer ') ? authorization.slice(7) : '');
  const expected = Buffer.from(expectedSecret);
  return expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}

const exportRateLimit = rateLimit(
  'admin-export', 30, 15 * 60,
  'Too many downloads. Please wait 15 minutes and try again.'
);
const backupEmailRateLimit = rateLimit(
  'admin-backup-email', 5, 60 * 60,
  'Too many backup emails requested. Please wait an hour and try again.'
);

const EXPORT_FILES = {
  appointments: { extension: 'csv', type: 'text/csv; charset=utf-8', build: (data) => backup.buildAppointmentsCsv(data.appointments) },
  customers: { extension: 'csv', type: 'text/csv; charset=utf-8', build: (data) => backup.buildCustomersCsv(data.appointments) },
  services: { extension: 'csv', type: 'text/csv; charset=utf-8', build: (data) => backup.buildServicesCsv(data.services) },
  full: { extension: 'json', type: 'application/json; charset=utf-8', build: (data) => backup.buildJsonBackup(data) },
};

app.get(['/api/admin/export', '/api/admin-export'], requireAdmin, exportRateLimit, async (req, res) => {
  const file = EXPORT_FILES[req.query.file];
  if (!file) {
    return res.status(400).json({ error: 'Choose appointments, customers, services, or full.' });
  }
  try {
    const data = await backup.collectBackupData(pool);
    // Easy-to-read PDF versions of the same downloads (Admin -> Backup).
    if (req.query.format === 'pdf') {
      const stamp = backup.getBackupDateStamp();
      const pdf = await buildBackupPdf(data, {
        today: stamp, generatedLabel: getGeneratedLabel(), report: req.query.file,
      });
      const pdfName = `Le-Salon-NYC-${req.query.file === 'full' ? 'all-records' : req.query.file}-${stamp}.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${pdfName}"`);
      return res.status(200).send(pdf);
    }
    const name = `lesalon-${req.query.file === 'full' ? 'full-backup' : req.query.file}-${backup.getBackupDateStamp()}.${file.extension}`;
    res.setHeader('Content-Type', file.type);
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    return res.status(200).send(file.build(data));
  } catch (error) {
    console.error('Admin export failed:', error.message);
    return res.status(503).json({ error: 'The export is temporarily unavailable. Please try again.' });
  }
});

app.get(['/api/admin/backup-status', '/api/admin-backup-status'], requireAdmin, async (_req, res) => {
  try {
    const [log, counts] = await Promise.all([
      pool.query(
        `SELECT reason, succeeded, appointment_count, sent_to, error, created_at
         FROM backup_log ORDER BY created_at DESC LIMIT 10;`
      ),
      pool.query(
        `SELECT COUNT(*)::INTEGER AS appointments,
                COUNT(DISTINCT LOWER(email))::INTEGER AS customers
         FROM booking_appointments;`
      ),
    ]);
    return res.status(200).json({
      recipient: getBackupRecipient(),
      emailConfigured: Boolean(
        (process.env.BREVO_API_KEY || '').trim() &&
        getBackupRecipient()
      ),
      dailyBackupConfigured: Boolean(process.env.CRON_SECRET),
      totals: counts.rows[0],
      history: log.rows.map((row) => ({
        reason: row.reason,
        succeeded: row.succeeded,
        appointmentCount: row.appointment_count,
        sentTo: row.sent_to,
        error: row.error,
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    console.error('Backup status failed:', error.message);
    return res.status(503).json({ error: 'Backup status is temporarily unavailable. Please try again.' });
  }
});

app.post(['/api/admin/backup-email', '/api/admin-backup-email'], requireAdmin, backupEmailRateLimit, async (_req, res) => {
  try {
    const result = await emailBackup('manual');
    return res.status(200).json(result);
  } catch {
    return res.status(502).json({ error: 'The backup email could not be sent. Check the Brevo settings, or use the download buttons instead.' });
  }
});

// Weekly (see vercel.json). The old daily path is kept as an alias.
app.get(['/api/cron/weekly-backup', '/api/cron-weekly-backup', '/api/cron/daily-backup', '/api/cron-daily-backup'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!process.env.CRON_SECRET) {
    console.error('Weekly backup cron is not configured: CRON_SECRET is missing.');
    return res.status(503).json({ error: 'Weekly backups are not configured.' });
  }
  if (!isAuthorizedCronRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  try {
    const result = await emailBackup('weekly');
    return res.status(200).json({ success: true, appointmentCount: result.appointmentCount });
  } catch {
    return res.status(502).json({ success: false, error: 'The weekly backup could not be sent.' });
  }
});

const clearAppointmentsRateLimit = rateLimit(
  'admin-clear', 5, 15 * 60,
  'Too many attempts to erase appointments. Please wait 15 minutes.'
);

// Erasing every record is irreversible, so the admin PIN must be entered again
// even with a valid session (protects against a hijacked or unattended session).
app.delete(['/api/admin/appointments', '/api/admin-appointments'], requireAdmin, clearAppointmentsRateLimit, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const configuredPin = getAdminPin();
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
  if (!configuredPin || !/^\d{6}$/.test(pin) ||
      !crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(configuredPin))) {
    return res.status(401).json({ error: 'Enter the correct six-digit admin PIN to erase all appointments.' });
  }
  // Safety net: a full copy is emailed to the salon first. If that copy cannot
  // be sent, nothing is erased.
  try {
    await emailBackup('before-erase');
  } catch {
    return res.status(502).json({
      error: 'Nothing was erased: the safety backup email could not be sent first. Download a backup from the Backup tab, then try again.',
    });
  }
  try {
    const result = await pool.query('DELETE FROM booking_appointments;');
    return res.status(200).json({ deletedCount: result.rowCount });
  } catch (error) {
    console.error('Admin appointment clear failed:', error.message);
    return res.status(503).json({ error: 'Appointment records could not be cleared. Please try again.' });
  }
});

async function availabilityHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { date, stylistId = 'any' } = req.query;
  const duration = Number(req.query.duration || 30);
  const dateError = validateBookableDate(date);
  if (dateError) return res.status(400).json({ error: dateError });
  if (!Number.isInteger(duration) || duration < 1 || duration > 600) {
    return res.status(400).json({ error: 'A valid appointment duration is required.' });
  }
  if (stylistId !== 'any' && !STYLISTS.some((stylist) => stylist.id === stylistId)) {
    return res.status(400).json({ error: 'Choose a valid stylist.' });
  }

  try {
    if (await getManualClosure(date)) {
      return res.status(200).json({
        bookedSlots: [],
        overlappingSlots: [],
        pastSlots: [],
        manualClosure: true,
        closedReason: 'Salon Closed',
      });
    }
    const result = await pool.query(
      `SELECT start_minute, end_minute
       FROM booking_appointments
       WHERE appointment_date = $1 AND status = 'confirmed' AND NOT is_pickup;`,
      [date]
    );
    const fullSchedule = getSchedule(date, duration);
    const isToday = date === getSalonDate();
    const currentMinutes = getCurrentSalonMinutes();
    const pastSlots = isToday
      ? fullSchedule.filter((slot) => slot.startMinute <= currentMinutes).map((slot) => slot.start)
      : [];
    const schedule = fullSchedule.filter((slot) => !isToday || slot.startMinute > currentMinutes);
    return res.status(200).json({ ...getSlotAvailability(schedule, result.rows), pastSlots });
  } catch (error) {
    console.error('Availability query failed:', error.message);
    return res.status(503).json({ error: 'Availability is temporarily unavailable. Please try again.' });
  }
}

app.get('/api/availability', availabilityRateLimit, availabilityHandler);
app.get('/api/booked-slots', availabilityRateLimit, availabilityHandler);

async function pickupAvailabilityHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const { date } = req.query;
  const dateError = validateBookableDate(date);
  if (dateError) return res.status(400).json({ error: dateError });
  try {
    if (await getManualClosure(date)) {
      return res.status(200).json({
        bookedSlots: [],
        overlappingSlots: [],
        pastSlots: [],
        manualClosure: true,
        closedReason: 'Salon Closed',
      });
    }

    const fullSchedule = getPickupSchedule(date);
    const isToday = date === getSalonDate();
    const currentMinutes = getCurrentSalonMinutes();
    const pastSlots = isToday
      ? fullSchedule
        .filter((slot) => slot.startMinute <= currentMinutes)
        .map((slot) => formatTime(slot.startMinute))
      : [];
    return res.status(200).json({ bookedSlots: [], overlappingSlots: [], pastSlots });
  } catch (error) {
    console.error('Pickup availability query failed:', error.message);
    return res.status(503).json({ error: 'Pickup availability is temporarily unavailable. Please try again.' });
  }
}

app.get('/api/pickup-availability', availabilityRateLimit, pickupAvailabilityHandler);

app.post('/api/appointments', bookingRateLimit, async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Hidden "website" field is invisible to people; bots that fill it are rejected.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return res.status(400).json({ error: 'The booking could not be completed. Please try again.' });
  }
  const guest = normalizeGuest(body);
  if (guest.error) return res.status(400).json({ error: guest.error, field: guest.field });
  if (!(await emailDomainAcceptsMail(guest.email))) {
    return res.status(400).json({
      error: `The email domain "${guest.email.split('@')[1]}" cannot receive email. Please check your email address for typos.`,
      field: 'email',
    });
  }
  if (body.acceptedPolicies !== true) {
    return res.status(400).json({ error: 'Please accept the reservation policies.' });
  }
  if (!Array.isArray(body.serviceIds) || body.serviceIds.length === 0 ||
      body.serviceIds.length > 100 ||
      body.serviceIds.some((id) => !Number.isInteger(id)) ||
      new Set(body.serviceIds).size !== body.serviceIds.length) {
    return res.status(400).json({ error: 'Choose one or more valid items.' });
  }

  const stylistId = body.stylistId;
  if (stylistId !== 'pickup' && stylistId !== 'any' &&
      !STYLISTS.some((stylist) => stylist.id === stylistId)) {
    return res.status(400).json({ error: 'Choose a valid stylist.' });
  }
  const { date, startTime } = body;
  const dateError = validateBookableDate(date);
  if (dateError) return res.status(400).json({ error: dateError });
  let selection;
  let startMinute;
  let endMinute;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 0);', [date]);
    const manualClosure = await client.query(
      'SELECT 1 FROM salon_closed_dates WHERE closed_date = $1 LIMIT 1;',
      [date]
    );
    if (manualClosure.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'The salon is closed on this date. Please choose another date.' });
    }
    const catalogResult = await client.query(
      `      SELECT id, name, category, price, price_suffix, duration_minutes, is_product, active, description
      FROM booking_services
      WHERE active = TRUE AND id = ANY($1::INTEGER[])
      FOR SHARE;`,
      [body.serviceIds]
    );
    const catalog = catalogResult.rows.map(formatService);
    selection = getServiceSelection(body.serviceIds, catalog);
    if (!selection) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'One or more selected items are no longer available. Refresh the service menu and try again.' });
    }
    if (selection.isPickup !== (stylistId === 'pickup')) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: selection.isPickup
          ? 'Choose product pick-up for a product-only order.'
          : 'Choose a stylist for a service booking.',
      });
    }
    const bookingDuration = selection.isPickup ? 15 : selection.duration;
    const slotError = selection.isPickup
      ? validatePickupSlot(date, startTime)
      : validateSlot(date, startTime, selection.duration);
    if (slotError) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: slotError });
    }
    startMinute = parseTime(startTime);
    endMinute = startMinute + bookingDuration;
    if (!selection.isPickup) {
      const existingBookings = await client.query(
        `SELECT start_minute, end_minute
         FROM booking_appointments
         WHERE appointment_date = $1 AND status = 'confirmed' AND NOT is_pickup;`,
        [date]
      );
      if (hasTimeConflict(startMinute, endMinute, existingBookings.rows)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'That time was just booked. Please choose another available time.' });
      }
    }
    const candidates = stylistId === 'any'
      ? STYLISTS.map(({ id }) => id).sort()
      : [stylistId];
    const assignedStylistId = selection.isPickup ? 'pickup' : candidates[0];

    let inserted;
    for (let attempt = 0; attempt < 5 && !inserted?.rowCount; attempt += 1) {
      const referenceCode = crypto.randomBytes(5).toString('hex').toUpperCase();
      inserted = await client.query(
      `INSERT INTO booking_appointments
        (reference_code, full_name, email, phone, notes, service_ids, service_names,
         starting_price, consultation_required, duration_minutes, stylist_id, is_pickup,
         appointment_date, start_minute, end_minute)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (reference_code) DO NOTHING
       RETURNING *;`,
      [
        referenceCode,
        guest.fullName,
        guest.email,
        guest.phone,
        guest.notes,
        selection.services.map(({ id }) => id),
        selection.names,
        selection.price,
        selection.consultationRequired,
        bookingDuration,
        assignedStylistId,
        selection.isPickup,
        date,
        startMinute,
        endMinute,
      ]
      );
    }
    if (!inserted?.rowCount) throw new Error('Could not generate a unique reference code.');
    await client.query('COMMIT');
    // Return the database connection before sending emails so other requests
    // are not kept waiting on Brevo.
    client.release();
    client = undefined;

    const appointment = formatAppointment(inserted.rows[0]);
    const emailStatus = await sendBookingEmails(appointment);
    return res.status(201).json({
      success: true,
      appointment,
      emailStatus,
    });
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Booking transaction rollback failed:', rollbackError.message);
      }
    }
    if (error.code === '23P01') {
      return res.status(409).json({ error: 'That time was just booked. Please choose another available time.' });
    }
    console.error('Appointment creation failed:', error.message);
    return res.status(500).json({ error: 'The booking could not be completed. Please try again.' });
  } finally {
    if (client) client.release();
  }
});

async function sendCancellationEmail(appointment) {
  const isPickup = appointment.isPickup;
  try {
    await sendBrevoEmail({
      to: appointment.email,
      subject: `${isPickup ? 'Product pick-up canceled' : 'Appointment canceled'} — ${appointment.referenceCode}`,
      htmlContent: `
        <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:auto;padding:24px">
          <h2>Le Salon NYC — ${isPickup ? 'Product Pick-up Canceled' : 'Appointment Canceled'}</h2>
          <p>Hello ${escapeHtml(appointment.fullName)}, your ${isPickup ? 'product pick-up' : 'appointment'} has been canceled.</p>
          <p><strong>${isPickup ? 'Products' : 'Services & products'}:</strong> ${escapeHtml(appointment.serviceNames.join(', '))}<br>
          <strong>${isPickup ? 'Pick-up date and time' : 'Date and time'}:</strong> ${escapeHtml(formatLongDate(appointment.date))}, ${escapeHtml(appointment.startTime)}${isPickup ? '' : ` – ${escapeHtml(appointment.endTime)} (New York time)`}<br>
          <strong>Reference code:</strong> ${escapeHtml(appointment.referenceCode)}</p>
          ${SALON_EMAIL_FOOTER}
        </div>`,
    });
    return { sent: true, customer: { accepted: true } };
  } catch (error) {
    console.error(`Brevo cancellation email failed for reference ${appointment.referenceCode}:`, error.message);
    return {
      sent: false,
      customer: { accepted: false, error: error.message },
      message: 'Cancellation saved, but Brevo did not accept the email.',
    };
  }
}

async function sendSalonCancellationNotification(appointment) {
  const isPickup = appointment.isPickup;
  try {
    await sendBrevoEmail({
      to: SALON_EMAIL_ADDRESS,
      subject: `Customer canceled ${isPickup ? 'product pick-up' : 'appointment'} — ${appointment.referenceCode}`,
      htmlContent: `
        <div style="font-family:Arial,sans-serif;color:#333;max-width:600px;margin:auto;padding:24px">
          <h2>Customer canceled ${isPickup ? 'a product pick-up' : 'an appointment'}</h2>
          <p>The following ${isPickup ? 'product pick-up' : 'appointment'} was canceled by the customer.${isPickup ? '' : ' Its time slot is now available.'}</p>
          <p><strong>Customer:</strong> ${escapeHtml(appointment.fullName)}<br>
          <strong>Email:</strong> ${escapeHtml(appointment.email)}<br>
          <strong>Phone:</strong> ${escapeHtml(appointment.phone)}<br>
          <strong>${isPickup ? 'Products' : 'Services & products'}:</strong> ${escapeHtml(appointment.serviceNames.join(', '))}<br>
          ${isPickup ? '' : `<strong>Stylist:</strong> ${escapeHtml(appointment.stylistName)}<br>`}
          <strong>${isPickup ? 'Pick-up date and time' : 'Date and time'}:</strong> ${escapeHtml(formatLongDate(appointment.date))}, ${escapeHtml(appointment.startTime)}${isPickup ? '' : ` – ${escapeHtml(appointment.endTime)} (New York time)`}<br>
          <strong>Notes:</strong> ${escapeHtml(appointment.notes || 'None')}<br>
          <strong>Reference code:</strong> ${escapeHtml(appointment.referenceCode)}</p>
        </div>`,
    });
    console.info(`Brevo salon cancellation notification accepted for reference ${appointment.referenceCode}.`);
    return { accepted: true };
  } catch (error) {
    console.error(`Brevo salon cancellation notification failed for reference ${appointment.referenceCode}:`, error.message);
    return { accepted: false, error: error.message };
  }
}

app.post(['/api/admin/appointments/:id/cancel', '/api/admin-cancel'], requireAdmin, async (req, res) => {
  const appointmentId = req.params.id || req.body?.appointmentId;
  if (typeof appointmentId !== 'string' && typeof appointmentId !== 'number' ||
      !/^\d+$/.test(String(appointmentId)) ||
      !Number.isSafeInteger(Number(appointmentId))) {
    return res.status(400).json({ error: 'Choose a valid appointment.' });
  }

  try {
    const result = await pool.query(
      `UPDATE booking_appointments
       SET status = 'canceled'
       WHERE id = $1 AND status = 'confirmed'
       RETURNING *;`,
      [appointmentId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'No active reservation matches that appointment.' });
    }

    const appointment = formatAppointment(result.rows[0]);
    const emailStatus = await sendCancellationEmail(appointment);
    return res.status(200).json({ success: true, appointment, emailStatus });
  } catch (error) {
    console.error('Admin appointment cancellation failed:', error.message);
    return res.status(500).json({ error: 'The reservation could not be canceled. Please try again.' });
  }
});

app.get(['/api/cron/appointment-reminders', '/api/cron-appointment-reminders'], async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret) {
    console.error('Appointment reminder cron is not configured: CRON_SECRET is missing.');
    return res.status(503).json({ error: 'Appointment reminders are not configured.' });
  }
  const authorization = req.get('authorization') || '';
  const suppliedSecret = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : '';
  const expected = Buffer.from(expectedSecret);
  const supplied = Buffer.from(suppliedSecret);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  let client;
  let lockAcquired = false;
  try {
    client = await pool.connect();
    const lock = await client.query(
      'SELECT pg_try_advisory_lock($1, 1) AS locked;',
      [APPOINTMENT_REMINDER_LOCK_KEY]
    );
    lockAcquired = lock.rows[0].locked;
    if (!lockAcquired) {
      return res.status(200).json({ success: true, skipped: true, reason: 'A reminder run is already in progress.' });
    }

    const completedCount = await markElapsedAppointmentsCompleted(client);
    await client.query("DELETE FROM api_rate_limits WHERE window_started_at < NOW() - INTERVAL '1 day';");
    await client.query('DELETE FROM admin_sessions WHERE expires_at < NOW();');

    const due = await client.query(
      `SELECT * FROM booking_appointments
       WHERE status = 'confirmed'
         AND reminder_sent_at IS NULL
         AND appointment_date BETWEEN $1 AND $2
         AND ((appointment_date + start_minute * INTERVAL '1 minute') AT TIME ZONE $3) > NOW()
       ORDER BY appointment_date, start_minute;`,
      [getSalonDate(), addDays(getSalonDate(), 1), TIME_ZONE]
    );

    let sent = 0;
    let failed = 0;
    for (const row of due.rows) {
      const appointment = formatAppointment(row);
      try {
        await sendAppointmentReminder(appointment);
        const updated = await client.query(
          `UPDATE booking_appointments
           SET reminder_sent_at = NOW()
           WHERE id = $1 AND status = 'confirmed' AND reminder_sent_at IS NULL;`,
          [appointment.id]
        );
        if (updated.rowCount === 1) sent += 1;
        else console.warn(`Reminder delivery state was not updated for ${appointment.referenceCode}.`);
      } catch (error) {
        failed += 1;
        console.error(`Appointment reminder failed for ${appointment.referenceCode}:`, error.message);
      }
    }
    return res.status(failed ? 502 : 200).json({
      success: failed === 0,
      completed: completedCount,
      sent,
      failed,
    });
  } catch (error) {
    console.error('Appointment reminder run failed:', error.message);
    return res.status(503).json({ error: 'Appointment reminders are temporarily unavailable.' });
  } finally {
    if (client) {
      if (lockAcquired) {
        try {
          await client.query('SELECT pg_advisory_unlock($1, 1);', [APPOINTMENT_REMINDER_LOCK_KEY]);
        } catch (error) {
          console.error('Could not release appointment reminder lock:', error.message);
        }
      }
      client.release();
    }
  }
});

app.post('/api/cancel', cancelRateLimit, async (req, res) => {
  const referenceCode = typeof req.body?.referenceCode === 'string'
    ? req.body.referenceCode.trim().toUpperCase()
    : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!/^[A-F0-9]{10}$/.test(referenceCode) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid reference code and email address.' });
  }

  try {
    const existing = await pool.query(
      `SELECT appointment_date, start_minute,
              created_at <= NOW() - make_interval(hours => $3) AS cancellation_window_closed
       FROM booking_appointments
       WHERE reference_code = $1 AND LOWER(email) = $2 AND status = 'confirmed';`,
      [referenceCode, email, CUSTOMER_CANCELLATION_WINDOW_HOURS]
    );
    if (existing.rowCount === 0) {
      return res.status(404).json({ error: 'No active reservation matches that reference code and email.' });
    }
    const minutesUntil = getMinutesUntilAppointment(
      formatDateOnly(existing.rows[0].appointment_date),
      existing.rows[0].start_minute
    );
    if (minutesUntil <= 0) {
      return res.status(409).json({
        error: `This appointment has already started or passed. Please call the salon at ${SALON_PHONE} for help.`,
      });
    }
    if (existing.rows[0].cancellation_window_closed) {
      return res.status(409).json({
        error: `Online cancellation is only available within ${CUSTOMER_CANCELLATION_WINDOW_HOURS} hours of making your booking. To cancel or change this appointment, please call the salon at ${SALON_PHONE}.`,
      });
    }

    // The window is re-checked in the UPDATE so a request that crosses the
    // 24-hour mark mid-way cannot slip through.
    const result = await pool.query(
      `UPDATE booking_appointments
       SET status = 'canceled'
       WHERE reference_code = $1 AND LOWER(email) = $2 AND status = 'confirmed'
         AND created_at > NOW() - make_interval(hours => $3)
       RETURNING *;`,
      [referenceCode, email, CUSTOMER_CANCELLATION_WINDOW_HOURS]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'No active reservation matches that reference code and email.' });
    }

    const appointment = formatAppointment(result.rows[0]);
    const [emailStatus, salonEmailStatus] = await Promise.all([
      sendCancellationEmail(appointment),
      sendSalonCancellationNotification(appointment),
    ]);
    return res.status(200).json({
      success: true,
      message: 'Reservation canceled successfully.',
      appointment,
      emailStatus: { ...emailStatus, admin: salonEmailStatus },
    });
  } catch (error) {
    console.error('Appointment cancellation failed:', error.message);
    return res.status(500).json({ error: 'The reservation could not be canceled. Please try again.' });
  }
});

app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && 'body' in error) {
    return res.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  console.error('Unhandled request error:', error.message);
  return res.status(500).json({ error: 'An unexpected server error occurred.' });
});

async function startServer() {
  try {
    await ensureDatabaseInitialized();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Le Salon NYC booking API listening on port ${PORT}.`);
    });
  } catch (error) {
    console.error('API startup failed; check DATABASE_URL and database availability:', error.message);
    process.exitCode = 1;
    await pool.end();
  }
}

async function handleServerlessRequest(req, res) {
  try {
    await ensureDatabaseInitialized();
  } catch (error) {
    console.error('API request could not initialize PostgreSQL:', error.message);
    return res.status(503).json({ error: 'Booking service is temporarily unavailable. Please try again.' });
  }
  return app(req, res);
}

module.exports = { app, handleServerlessRequest, startServer };

if (require.main === module) {
  startServer();
}