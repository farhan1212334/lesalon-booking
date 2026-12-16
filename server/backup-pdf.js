// Builds the weekly records backup as an easy-to-read PDF (large print,
// landscape tables, page numbers) for the salon. Uses pdf-lib's built-in
// Helvetica, so no font files are needed on the server.
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

const PAGE_WIDTH = 792; // US Letter, landscape
const PAGE_HEIGHT = 612;
const MARGIN = 40;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const BODY_SIZE = 11;
const LINE_HEIGHT = 14;
const CELL_PADDING = 5;
const GOLD = rgb(0.66, 0.51, 0.11);
const DARK = rgb(0.11, 0.1, 0.09);
const MUTED = rgb(0.42, 0.4, 0.38);
const STRIPE = rgb(0.98, 0.97, 0.95);
const HEADER_BG = rgb(0.95, 0.92, 0.85);
const RULE = rgb(0.85, 0.83, 0.78);

const STATUS_LABELS = { confirmed: 'Upcoming', completed: 'Completed', canceled: 'Canceled' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatMinute(minutes) {
  const hour = Math.floor(minutes / 60);
  const suffix = hour >= 12 ? 'PM' : 'AM';
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${suffix}`;
}

function formatDate(dateString, withWeekday = true) {
  const [year, month, day] = String(dateString).split('-').map(Number);
  if (!year || !month || !day) return String(dateString || '');
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${withWeekday ? `${weekday}, ` : ''}${MONTHS[month - 1].slice(0, 3)} ${day}, ${year}`;
}

function formatLongDate(dateString) {
  const [year, month, day] = String(dateString).split('-').map(Number);
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

function shiftDate(dateString, days) {
  const date = new Date(`${dateString}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function formatPrice(row) {
  if (row.consultation_required) return 'Consultation';
  const value = Number(row.starting_price);
  return Number.isFinite(value) ? `$${value % 1 ? value.toFixed(2) : value}` : '';
}

class PdfWriter {
  constructor(doc, fonts, title, subtitle) {
    this.doc = doc;
    this.fonts = fonts;
    this.title = title;
    this.subtitle = subtitle;
    this.supported = new Set(fonts.regular.getCharacterSet());
    this.page = null;
    this.y = 0;
  }

  // Helvetica only covers Western characters; anything else becomes '?'
  // instead of breaking the whole PDF.
  clean(value) {
    const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    let output = '';
    for (const char of text) {
      if (this.supported.has(char.codePointAt(0))) {
        output += char;
      } else {
        // Try the plain letter (e.g. "S" for an accented S) before giving up.
        const base = char.normalize('NFD')[0];
        output += base && base !== char && this.supported.has(base.codePointAt(0)) ? base : '?';
      }
    }
    return output;
  }

  width(text, font, size) {
    return font.widthOfTextAtSize(text, size);
  }

  // A line break in the value starts a new line inside the same table cell.
  wrap(value, font, size, maxWidth) {
    return String(value ?? '').split('\n').flatMap((part) => this.wrapLine(part, font, size, maxWidth));
  }

  wrapLine(value, font, size, maxWidth) {
    const words = this.clean(value).split(' ').filter(Boolean);
    if (words.length === 0) return [''];
    const lines = [];
    let line = '';
    for (let word of words) {
      // Break words that are longer than the whole column (e.g. long emails).
      while (this.width(word, font, size) > maxWidth) {
        let cut = word.length - 1;
        while (cut > 1 && this.width(word.slice(0, cut), font, size) > maxWidth) cut -= 1;
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      const candidate = line ? `${line} ${word}` : word;
      if (this.width(candidate, font, size) <= maxWidth) {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
    return lines;
  }

  text(value, x, y, { font = this.fonts.regular, size = BODY_SIZE, color = DARK } = {}) {
    this.page.drawText(this.clean(value), { x, y, size, font, color });
  }

  newPage() {
    this.page = this.doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    this.text('Le Salon NYC', MARGIN, PAGE_HEIGHT - MARGIN, { font: this.fonts.bold, size: 13, color: GOLD });
    const right = this.clean(this.subtitle);
    this.text(right, PAGE_WIDTH - MARGIN - this.width(right, this.fonts.regular, 9.5),
      PAGE_HEIGHT - MARGIN, { size: 9.5, color: MUTED });
    this.page.drawLine({
      start: { x: MARGIN, y: PAGE_HEIGHT - MARGIN - 8 },
      end: { x: PAGE_WIDTH - MARGIN, y: PAGE_HEIGHT - MARGIN - 8 },
      thickness: 1, color: GOLD,
    });
    this.y = PAGE_HEIGHT - MARGIN - 30;
  }

  ensureSpace(height) {
    if (!this.page || this.y - height < MARGIN + 20) this.newPage();
  }

  heading(value, note) {
    this.ensureSpace(80);
    this.y -= 6;
    this.text(value, MARGIN, this.y, { font: this.fonts.bold, size: 16 });
    this.y -= 18;
    if (note) {
      for (const line of this.wrap(note, this.fonts.regular, 10.5, CONTENT_WIDTH)) {
        this.text(line, MARGIN, this.y, { size: 10.5, color: MUTED });
        this.y -= 14;
      }
    }
    this.y -= 4;
  }

  paragraph(value, { size = 11.5, font = this.fonts.regular, color = DARK } = {}) {
    for (const line of this.wrap(value, font, size, CONTENT_WIDTH)) {
      this.ensureSpace(size + 6);
      this.text(line, MARGIN, this.y, { size, font, color });
      this.y -= size + 5;
    }
  }

  tableHeader(columns) {
    const height = LINE_HEIGHT + CELL_PADDING * 2;
    this.page.drawRectangle({ x: MARGIN, y: this.y - height + LINE_HEIGHT - 2, width: CONTENT_WIDTH, height, color: HEADER_BG });
    let x = MARGIN;
    for (const column of columns) {
      this.text(column.label, x + CELL_PADDING, this.y - CELL_PADDING + 2, { font: this.fonts.bold, size: 10 });
      x += column.width;
    }
    this.y -= height;
  }

  // columns: [{ label, width (fraction of the content width) }]
  table(columns, rows, emptyMessage) {
    const sized = columns.map((column) => ({ ...column, width: column.width * CONTENT_WIDTH }));
    if (rows.length === 0) {
      this.paragraph(emptyMessage, { size: 11, color: MUTED });
      this.y -= 10;
      return;
    }
    this.ensureSpace(LINE_HEIGHT * 4);
    this.tableHeader(sized);
    rows.forEach((row, index) => {
      const cells = row.map((value, column) => this.wrap(value, column === 0 ? this.fonts.bold : this.fonts.regular,
        BODY_SIZE, sized[column].width - CELL_PADDING * 2));
      const lineCount = Math.max(...cells.map((lines) => lines.length));
      const height = lineCount * LINE_HEIGHT + CELL_PADDING * 2;
      if (this.y + LINE_HEIGHT - 2 - height < MARGIN) {
        this.newPage();
        this.tableHeader(sized);
      }
      const top = this.y + LINE_HEIGHT - 2;
      if (index % 2 === 1) {
        this.page.drawRectangle({ x: MARGIN, y: top - height, width: CONTENT_WIDTH, height, color: STRIPE });
      }
      let x = MARGIN;
      cells.forEach((lines, column) => {
        lines.forEach((line, lineIndex) => {
          this.text(line, x + CELL_PADDING, this.y - CELL_PADDING + 2 - lineIndex * LINE_HEIGHT, {
            font: column === 0 ? this.fonts.bold : this.fonts.regular,
          });
        });
        x += sized[column].width;
      });
      this.page.drawLine({
        start: { x: MARGIN, y: top - height }, end: { x: PAGE_WIDTH - MARGIN, y: top - height },
        thickness: 0.5, color: RULE,
      });
      this.y -= height;
    });
    this.y -= 16;
  }

  finish(confidential = true) {
    const pages = this.doc.getPages();
    pages.forEach((page, index) => {
      const label = `Page ${index + 1} of ${pages.length}`;
      page.drawText(label, {
        x: PAGE_WIDTH - MARGIN - this.fonts.regular.widthOfTextAtSize(label, 9.5),
        y: MARGIN - 18, size: 9.5, font: this.fonts.regular, color: MUTED,
      });
      if (confidential) {
        page.drawText('Confidential: contains customer contact details.', {
          x: MARGIN, y: MARGIN - 18, size: 9.5, font: this.fonts.regular, color: MUTED,
        });
      }
    });
  }
}

function groupCustomers(appointments) {
  const customers = new Map();
  for (const row of appointments) {
    const key = String(row.email).toLowerCase();
    const customer = customers.get(key) || {
      email: key, name: '', phone: '', total: 0, completed: 0, canceled: 0, upcoming: 0, last: '',
    };
    customer.total += 1;
    if (row.status === 'completed') customer.completed += 1;
    if (row.status === 'canceled') customer.canceled += 1;
    if (row.status === 'confirmed') customer.upcoming += 1;
    if (row.appointment_date >= customer.last) {
      customer.last = row.appointment_date;
      customer.name = row.full_name;
      customer.phone = row.phone;
    }
    customers.set(key, customer);
  }
  return [...customers.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const APPOINTMENT_COLUMNS = [
  { label: 'Date', width: 0.16 },
  { label: 'Time', width: 0.17 },
  { label: 'Customer', width: 0.14 },
  { label: 'Phone / Email', width: 0.21 },
  { label: 'Services', width: 0.19 },
  { label: 'Notes', width: 0.13 },
];

function appointmentRow(row) {
  return [
    formatDate(row.appointment_date),
    row.is_pickup
      ? formatMinute(row.start_minute)
      : `${formatMinute(row.start_minute)} – ${formatMinute(row.end_minute)}`,
    row.full_name,
    `${row.phone}\n${row.email}`,
    `${row.is_pickup ? 'Product pick-up: ' : ''}${(row.service_names || []).join(', ')}`,
    row.notes || '',
  ];
}

// Which sections each PDF contains. "full" is the weekly backup email; the
// others are the Admin -> Backup download buttons.
const REPORTS = {
  full: {
    title: 'Salon Records Backup',
    sections: ['upcoming', 'pastWeek', 'customers', 'history', 'services'],
    intro: 'This document is a complete copy of the salon\'s appointment and customer records from the online booking system. '
      + 'Please keep it somewhere safe. It contains customer names, phone numbers, and email addresses, so do not share it.',
  },
  appointments: {
    title: 'Appointment Records',
    sections: ['upcoming', 'detailedHistory'],
    intro: 'Every appointment booked online. It contains customer names, phone numbers, and email addresses, so please keep it private.',
  },
  customers: {
    title: 'Customer Directory',
    sections: ['customers'],
    intro: 'Every customer who has booked online. It contains customer phone numbers and email addresses, so please keep it private.',
  },
  services: {
    title: 'Service Menu',
    sections: ['services'],
    intro: '',
  },
};

async function buildBackupPdf(data, { today, generatedLabel, report = 'full' }) {
  const config = REPORTS[report] || REPORTS.full;
  const has = (section) => config.sections.includes(section);
  let sectionNumber = 0;
  // Multi-section reports get numbered headings; a single-section report is
  // already named by its title, so only the short description is shown.
  const sectionHeading = (title, note) => {
    if (config.sections.length > 1) {
      pdf.heading(`${++sectionNumber}. ${title}`, note);
    } else {
      pdf.paragraph(note, { size: 10.5, color: MUTED });
      pdf.y -= 8;
    }
  };
  const doc = await PDFDocument.create();
  doc.setTitle(`Le Salon NYC ${config.title.toLowerCase()} - ${formatLongDate(today)}`);
  doc.setAuthor('Le Salon NYC booking system');
  const fonts = {
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
  };
  const pdf = new PdfWriter(doc, fonts, 'Le Salon NYC', `Records as of ${formatLongDate(today)}`);
  const weekAgo = shiftDate(today, -7);
  const byDateAsc = (a, b) => a.appointment_date.localeCompare(b.appointment_date) || a.start_minute - b.start_minute;

  const upcoming = data.appointments
    .filter((row) => row.status === 'confirmed' && row.appointment_date >= today)
    .sort(byDateAsc);
  const pastWeek = data.appointments
    .filter((row) => row.appointment_date >= weekAgo && row.appointment_date < today)
    .sort(byDateAsc);
  const history = [...data.appointments].sort((a, b) => byDateAsc(b, a));
  const customers = groupCustomers(data.appointments);
  const counts = data.appointments.reduce((total, row) => {
    total[row.status] = (total[row.status] || 0) + 1;
    return total;
  }, {});

  // Summary
  pdf.newPage();
  pdf.text(config.title, MARGIN, pdf.y, { font: fonts.bold, size: 24 });
  pdf.y -= 26;
  pdf.text(`Prepared ${generatedLabel}`, MARGIN, pdf.y, { size: 12, color: MUTED });
  pdf.y -= 34;
  const summary = report !== 'full' ? [] : [
    ['Upcoming appointments', upcoming.length],
    ['Appointments in the past 7 days', pastWeek.length],
    ['Customers on record', customers.length],
    ['All appointments on record', data.appointments.length],
    ['   Completed', counts.completed || 0],
    ['   Canceled', counts.canceled || 0],
  ];
  for (const [label, value] of summary) {
    pdf.text(label, MARGIN, pdf.y, { size: 13 });
    pdf.text(String(value), MARGIN + 300, pdf.y, { font: fonts.bold, size: 13 });
    pdf.y -= 22;
  }
  if (summary.length) pdf.y -= 10;
  if (config.intro) {
    pdf.paragraph(config.intro, { size: 11.5, color: MUTED });
    pdf.y -= 14;
  }

  if (has('upcoming')) {
    sectionHeading('Upcoming Appointments', 'Confirmed appointments from today onward, in date order.');
    pdf.table(APPOINTMENT_COLUMNS, upcoming.map(appointmentRow), 'There are no upcoming appointments.');
  }

  if (has('pastWeek')) {
    sectionHeading('The Past 7 Days', `Appointments from ${formatDate(weekAgo, false)} to ${formatDate(shiftDate(today, -1), false)}.`);
    pdf.table(
      [
        { label: 'Date', width: 0.16 },
        { label: 'Time', width: 0.17 },
        { label: 'Status', width: 0.1 },
        { label: 'Customer', width: 0.14 },
        { label: 'Phone / Email', width: 0.21 },
        { label: 'Services', width: 0.22 },
      ],
      pastWeek.map((row) => {
        const [date, time, name, contact, services] = appointmentRow(row);
        return [date, time, STATUS_LABELS[row.status] || row.status, name, contact, services];
      }),
      'There were no appointments in the past 7 days.'
    );
  }

  if (has('customers')) {
    sectionHeading('Customer Directory', 'Every customer who has booked online, in alphabetical order, with their latest contact details.');
    pdf.table(
      [
        { label: 'Customer', width: 0.2 },
        { label: 'Phone', width: 0.13 },
        { label: 'Email', width: 0.25 },
        { label: 'Completed', width: 0.08 },
        { label: 'Upcoming', width: 0.09 },
        { label: 'Canceled', width: 0.09 },
        { label: 'Latest appointment', width: 0.16 },
      ],
      customers.map((customer) => [customer.name, customer.phone, customer.email, customer.completed,
        customer.upcoming, customer.canceled, formatDate(customer.last)]),
      'There are no customers on record yet.'
    );
  }

  if (has('detailedHistory')) {
    sectionHeading('All Appointments', 'Every appointment on record, newest first, with contact details and notes.');
    pdf.table(
      [
        { label: 'Date', width: 0.16 },
        { label: 'Time', width: 0.1 },
        { label: 'Status', width: 0.1 },
        { label: 'Customer', width: 0.13 },
        { label: 'Phone / Email', width: 0.2 },
        { label: 'Services', width: 0.18 },
        { label: 'Notes', width: 0.13 },
      ],
      history.map((row) => {
        const [date, , name, contact, services, notes] = appointmentRow(row);
        return [date, formatMinute(row.start_minute), STATUS_LABELS[row.status] || row.status,
          name, contact, services, notes];
      }),
      'There are no appointments on record yet.'
    );
  }

  if (has('history')) {
    sectionHeading('Full Appointment History', 'Every appointment on record, newest first.');
    pdf.table(
      [
        { label: 'Date', width: 0.16 },
        { label: 'Time', width: 0.09 },
        { label: 'Status', width: 0.1 },
        { label: 'Customer', width: 0.16 },
        { label: 'Phone', width: 0.13 },
        { label: 'Services', width: 0.26 },
        { label: 'Price', width: 0.1 },
      ],
      history.map((row) => [
        formatDate(row.appointment_date),
        formatMinute(row.start_minute),
        STATUS_LABELS[row.status] || row.status,
        row.full_name,
        row.phone,
        `${row.is_pickup ? 'Product pick-up: ' : ''}${(row.service_names || []).join(', ')}`,
        formatPrice(row),
      ]),
      'There are no appointments on record yet.'
    );
  }

  if (has('services')) {
    sectionHeading('Service Menu', 'Services and prices currently saved in the booking system.');
    pdf.table(
      [
        { label: 'Service', width: 0.34 },
        { label: 'Category', width: 0.26 },
        { label: 'Price', width: 0.16 },
        { label: 'Length', width: 0.1 },
        { label: 'Shown', width: 0.14 },
      ],
      data.services.map((service) => [
        service.name,
        service.category,
        service.price === null || service.price === undefined
          ? service.price_suffix
          : `$${Number(service.price)}${service.price_suffix ? ` ${service.price_suffix}` : ''}`,
        service.is_product ? '' : `${service.duration_minutes} min`,
        service.active ? 'Yes' : 'No (archived)',
      ]),
      'No services are saved.'
    );
  }

  pdf.finish(report !== 'services');
  return Buffer.from(await doc.save());
}

module.exports = { buildBackupPdf };
