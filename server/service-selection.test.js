const test = require('node:test');
const assert = require('node:assert/strict');
const { getServiceSelection } = require('./service-selection');

const catalog = [
  { id: 1, name: 'Haircut', duration: 45, price: 40, isAddOn: false },
  { id: 2, name: 'Aqua Boost Treatment', duration: 30, price: 35, isAddOn: true },
  { id: 3, name: 'Soothe Plus Treatment', duration: 30, price: 40, isAddOn: true },
];

test('add-on treatments add their price and name without adding appointment time', () => {
  assert.deepEqual(getServiceSelection([1, 2, 3], catalog), {
    services: [catalog[0], catalog[1], catalog[2]],
    duration: 45,
    price: 115,
    consultationRequired: false,
    names: ['Haircut', 'Aqua Boost Treatment', 'Soothe Plus Treatment'],
  });
});

test('rejects a booking selection containing only add-ons', () => {
  assert.equal(getServiceSelection([2, 3], catalog), null);
});

test('keeps the duration of normal services when no add-on is selected', () => {
  const selection = getServiceSelection([1], catalog);

  assert.equal(selection.duration, 45);
  assert.equal(selection.price, 40);
});
