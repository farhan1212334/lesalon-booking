const test = require('node:test');
const assert = require('node:assert/strict');
const { getPickupSchedule } = require('./pickup-schedule');

test('weekday pickup slots run every 15 minutes during salon hours', () => {
  const slots = getPickupSchedule('2026-12-16');

  assert.equal(slots.length, 40);
  assert.deepEqual(slots[0], { startMinute: 600, endMinute: 615 });
  assert.deepEqual(slots.at(-1), { startMinute: 1185, endMinute: 1200 });
  assert.ok(slots.every((slot, index) => index === 0 || slot.startMinute - slots[index - 1].startMinute === 15));
});

test('Saturday pickup slots end at closing and Sunday has no slots', () => {
  assert.equal(getPickupSchedule('2026-12-19').length, 32);
  assert.deepEqual(getPickupSchedule('2026-12-20'), []);
});
