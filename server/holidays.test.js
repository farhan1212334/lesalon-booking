const test = require('node:test');
const assert = require('node:assert/strict');
const { getSalonHoliday } = require('./holidays');

test('detects 2026 holidays on their correct dates', () => {
  const expected = {
    '2026-01-01': "New Year's Day",
    '2026-01-19': 'Martin Luther King Jr. Day',
    '2026-02-16': "Presidents' Day",
    '2026-05-25': 'Memorial Day',
    '2026-06-19': 'Juneteenth',
    '2026-07-04': 'Independence Day',
    '2026-09-07': 'Labor Day',
    '2026-10-12': "Columbus Day / Indigenous Peoples' Day",
    '2026-11-11': 'Veterans Day',
    '2026-11-26': 'Thanksgiving Day',
    '2026-12-25': 'Christmas Day',
  };
  for (const [date, name] of Object.entries(expected)) {
    assert.equal(getSalonHoliday(date)?.name, name, date);
  }
});

test('calculates moving holidays for other years', () => {
  assert.equal(getSalonHoliday('2027-11-25')?.name, 'Thanksgiving Day');
  assert.equal(getSalonHoliday('2027-05-31')?.name, 'Memorial Day');
  assert.equal(getSalonHoliday('2027-01-18')?.name, 'Martin Luther King Jr. Day');
  assert.equal(getSalonHoliday('2028-09-04')?.name, 'Labor Day');
});

test('regular days are not holidays', () => {
  for (const date of ['2026-12-24', '2026-12-26', '2026-11-27', '2026-07-03', '2027-01-02', 'bad']) {
    assert.equal(getSalonHoliday(date), null, date);
  }
});
