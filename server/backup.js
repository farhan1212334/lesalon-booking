// Backup and export helpers: read every booking record and turn it into files
// the salon can open in Excel / Google Sheets (CSV) or keep as a complete
// machine-readable copy (JSON). Used by the admin "Backup" downloads, the daily
// automatic backup email, and the safety copy taken before "Erase all".

const TIME_ZONE = 'America/New_York';
const BACKUP_FORMAT_VERSION = 1;

function formatMinute(minutes) {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${String(minute).padStart(2, '0')} ${suffix}`;
}

// Quote every cell, and neutralize values that a spreadsheet would otherwise
// run as a formula (names, notes and emails come from the public booking form).
function csvCell(value) {
  if (value === null || value === undefined) return '""';
  let text = Array.isArray(value) ? value.join('; ') : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  // Byte-order mark so Excel opens accented names correctly; CRLF for Excel.
  return `﻿${lines.join('\r\n')}\r\n`;
}

async function collectBackupData(queryable) {
  const [appointments, services] = await Promise.all([
    queryable.query(
      `SELECT id, reference_code, full_name, email, phone, notes,
              service_ids, service_names, starting_price::TEXT AS starting_price,
              consultation_required, duration_minutes, stylist_id, is_pickup,
              appointment_date::TEXT AS appointment_date, start_minute, end_minute, status,
              created_at, reminder_sent_at,
              TO_CHAR(created_at AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI') AS created_local,
              TO_CHAR(reminder_sent_at AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI') AS reminder_local
       FROM booking_appointments
       ORDER BY appointment_date, start_minute, id;`,
      [TIME_ZONE]
    ),
    queryable.query(
      `SELECT id, name, category, price::TEXT AS price, price_suffix, duration_minutes,
              is_product, active, description, created_at, updated_at
       FROM booking_services
       ORDER BY id;`
    ),
  ]);
  return { appointments: appointments.rows, services: services.rows };
}

function buildAppointmentsCsv(appointments) {
  return toCsv(
    ['Reference', 'Status', 'Booking type', 'Date', 'Start', 'End', 'Duration (min)', 'Services & products',
      'Starting price ($)', 'Consultation required', 'Stylist', 'Customer name',
      'Email', 'Phone', 'Notes', 'Booked at (New York time)', 'Reminder sent at (New York time)'],
    appointments.map((row) => [
      row.reference_code,
      row.status,
      row.is_pickup ? 'Product pick-up' : 'Service appointment',
      row.appointment_date,
      formatMinute(row.start_minute),
      row.is_pickup ? '' : formatMinute(row.end_minute),
      row.is_pickup ? '' : row.duration_minutes,
      row.service_names,
      row.starting_price,
      row.consultation_required ? 'Yes' : 'No',
      row.is_pickup ? 'Product pick-up' : row.stylist_id ? row.stylist_id.charAt(0).toUpperCase() + row.stylist_id.slice(1) : '',
      row.full_name,
      row.email,
      row.phone,
      row.notes,
      row.created_local,
      row.reminder_local || '',
    ])
  );
}

// One row per customer (grouped by email, latest name and phone).
function buildCustomersCsv(appointments) {
  const customers = new Map();
  for (const row of appointments) {
    const key = String(row.email).toLowerCase();
    const customer = customers.get(key) || {
      email: key, name: '', phone: '', total: 0, confirmed: 0, completed: 0, canceled: 0,
      first: row.appointment_date, last: row.appointment_date,
    };
    customer.total += 1;
    if (customer[row.status] !== undefined) customer[row.status] += 1;
    if (row.appointment_date < customer.first) customer.first = row.appointment_date;
    if (row.appointment_date >= customer.last) {
      customer.last = row.appointment_date;
      customer.name = row.full_name;
      customer.phone = row.phone;
    }
    customers.set(key, customer);
  }
  const rows = [...customers.values()].sort((a, b) => a.name.localeCompare(b.name));
  return toCsv(
    ['Customer name', 'Email', 'Phone', 'Total appointments', 'Upcoming (confirmed)',
      'Completed', 'Canceled', 'First appointment', 'Latest appointment'],
    rows.map((c) => [c.name, c.email, c.phone, c.total, c.confirmed, c.completed,
      c.canceled, c.first, c.last])
  );
}

function buildServicesCsv(services) {
  return toCsv(
    ['ID', 'Name', 'Category', 'Price ($)', 'Price note', 'Duration (min)', 'Shown to customers', 'Description'],
    services.map((row) => [row.id, row.name, row.category, row.price ?? '', row.price_suffix,
      row.is_product ? '' : row.duration_minutes, row.active ? 'Yes' : 'No (archived)', row.description])
  );
}

// Complete copy of both tables, exactly as stored, for a full restore.
function buildJsonBackup(data, generatedAt = new Date()) {
  const strip = ({ created_local: _a, reminder_local: _b, ...row }) => row;
  return JSON.stringify({
    backupFormat: BACKUP_FORMAT_VERSION,
    source: 'Le Salon NYC booking system',
    generatedAt: generatedAt.toISOString(),
    counts: { appointments: data.appointments.length, services: data.services.length },
    tables: {
      booking_appointments: data.appointments.map(strip),
      booking_services: data.services,
    },
  }, null, 2);
}

function getBackupDateStamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

module.exports = {
  csvCell,
  toCsv,
  collectBackupData,
  buildAppointmentsCsv,
  buildCustomersCsv,
  buildServicesCsv,
  buildJsonBackup,
  getBackupDateStamp,
};
