const test = require('node:test');
const assert = require('node:assert/strict');
const {
  csvCell, buildAppointmentsCsv, buildCustomersCsv, buildServicesCsv, buildJsonBackup,
} = require('./backup');

const appointment = (overrides = {}) => ({
  id: 1, reference_code: 'A1B2C3D4E5', full_name: 'Jane Doe', email: 'Jane@Example.com',
  phone: '(212) 555-0100', notes: '', service_ids: [1], service_names: ['Shampoo and blow dry'],
  starting_price: '40.00', consultation_required: false, duration_minutes: 45, stylist_id: 'ashraf',
  appointment_date: '2026-12-10', start_minute: 600, end_minute: 645, status: 'confirmed',
  created_at: new Date('2026-12-01T15:00:00Z'), reminder_sent_at: null,
  created_local: '2026-12-01 10:00', reminder_local: null, ...overrides,
});

test('csv cells are quoted and spreadsheet formulas are neutralized', () => {
  assert.equal(csvCell('a "b"'), '"a ""b"""');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('+1 212'), '"\'+1 212"');
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(['a', 'b']), '"a; b"');
});

test('appointments csv has a header row and readable times', () => {
  const csv = buildAppointmentsCsv([appointment()]);
  assert.ok(csv.startsWith('﻿"Reference"'));
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /"10:00 AM","10:45 AM"/);
  assert.match(lines[1], /"2026-12-01 10:00"/);
});

test('pickup exports show the pickup date and time without service duration details', () => {
  const csv = buildAppointmentsCsv([appointment({
    is_pickup: true,
    stylist_id: 'pickup',
    duration_minutes: 15,
    end_minute: 615,
    service_names: ['Control Volume Mousse'],
  })]);
  const lines = csv.trim().split('\r\n');
  assert.match(lines[0], /"Booking type"/);
  assert.match(lines[1], /"Product pick-up","2026-12-10","10:00 AM","","","Control Volume Mousse"/);
});

test('customers csv groups by email and keeps the latest contact details', () => {
  const csv = buildCustomersCsv([
    appointment(),
    appointment({ id: 2, email: 'jane@example.com', appointment_date: '2026-12-20', phone: '(212) 555-0199', status: 'canceled' }),
    appointment({ id: 3, email: 'bob@example.com', full_name: 'Bob', status: 'completed' }),
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 3);
  const jane = lines.find((line) => line.includes('jane@example.com'));
  assert.match(jane, /"\(212\) 555-0199","2","1","0","1","2026-12-10","2026-12-20"/);
});

test('services csv and json backup include every record', () => {
  const service = { id: 1, name: 'Cut', category: 'Haircuts', price: null, price_suffix: 'upon consultation',
    duration_minutes: 60, active: false, description: '' };
  const product = { id: 2, name: 'Control Volume Mousse', category: 'Product', price: '25', price_suffix: '',
    duration_minutes: 0, is_product: true, active: true, description: 'Soft hold mousse.' };
  assert.match(buildServicesCsv([service]), /"No \(archived\)"/);
  assert.match(buildServicesCsv([product]), /"2","Control Volume Mousse","Product","25","","","Yes","Soft hold mousse\."/);
  const json = JSON.parse(buildJsonBackup({ appointments: [appointment()], services: [service, product] }));
  assert.equal(json.counts.appointments, 1);
  assert.equal(json.tables.booking_services[1].is_product, true);
  assert.equal(json.tables.booking_appointments[0].reference_code, 'A1B2C3D4E5');
  assert.equal(json.tables.booking_appointments[0].created_local, undefined);
});

test('backup PDFs are generated for each admin download report', async () => {
  const { buildBackupPdf } = require('./backup-pdf');
  const data = {
    appointments: [appointment({ full_name: 'Zoë Ślusarczyk 李', notes: 'Line one\nline two' })],
    services: [{ id: 1, name: 'Cut', category: 'Haircuts', price: '75', price_suffix: 'and up',
      duration_minutes: 60, active: true, description: '' }],
  };
  for (const report of ['appointments', 'customers', 'services', 'full']) {
    const pdf = await buildBackupPdf(data, {
      today: '2026-12-09',
      generatedLabel: 'Wednesday, December 9, 2026 at 9:00 AM',
      report,
    });
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-', `${report} report should be a PDF`);
  }
  const empty = await buildBackupPdf(
    { appointments: [], services: [] },
    { today: '2026-12-09', generatedLabel: 'now' }
  );
  assert.equal(empty.subarray(0, 5).toString(), '%PDF-');
});
