// Salon holiday closures (the client has a copy in client/src/holidays.js; keep
// the two in sync). Dates are calculated for any year, so nothing needs to be
// updated annually. To reopen on a holiday, set its `closed` value to false.
//
// The salon is closed on the holiday's actual date (no weekday "observed" shift).

const SALON_HOLIDAYS = [
  { name: "New Year's Day", closed: true, date: (year) => fixedDate(year, 1, 1) },
  { name: 'Martin Luther King Jr. Day', closed: true, date: (year) => nthWeekday(year, 1, 1, 3) },
  { name: "Presidents' Day", closed: true, date: (year) => nthWeekday(year, 2, 1, 3) },
  { name: 'Memorial Day', closed: true, date: (year) => lastWeekday(year, 5, 1) },
  { name: 'Juneteenth', closed: true, date: (year) => fixedDate(year, 6, 19) },
  { name: 'Independence Day', closed: true, date: (year) => fixedDate(year, 7, 4) },
  { name: 'Labor Day', closed: true, date: (year) => nthWeekday(year, 9, 1, 1) },
  { name: "Columbus Day / Indigenous Peoples' Day", closed: true, date: (year) => nthWeekday(year, 10, 1, 2) },
  { name: 'Veterans Day', closed: true, date: (year) => fixedDate(year, 11, 11) },
  { name: 'Thanksgiving Day', closed: true, date: (year) => nthWeekday(year, 11, 4, 4) },
  { name: 'Christmas Day', closed: true, date: (year) => fixedDate(year, 12, 25) },
];

function toDateString(year, month, day) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function fixedDate(year, month, day) {
  return toDateString(year, month, day);
}

// nth occurrence (1-based) of a weekday (0 = Sunday ... 6 = Saturday) in a month.
function nthWeekday(year, month, weekday, n) {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((weekday - firstWeekday + 7) % 7) + (n - 1) * 7;
  return toDateString(year, month, day);
}

function lastWeekday(year, month, weekday) {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastDayWeekday = new Date(Date.UTC(year, month - 1, lastDay)).getUTCDay();
  return toDateString(year, month, lastDay - ((lastDayWeekday - weekday + 7) % 7));
}

// Returns the holiday the salon is closed for on this YYYY-MM-DD date, or null.
function getSalonHoliday(dateString) {
  if (typeof dateString !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateString)) return null;
  const year = Number(dateString.slice(0, 4));
  return SALON_HOLIDAYS.find((holiday) => holiday.closed && holiday.date(year) === dateString) || null;
}

module.exports = { getSalonHoliday, SALON_HOLIDAYS };
