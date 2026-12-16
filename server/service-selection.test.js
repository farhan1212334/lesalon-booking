const test = require('node:test');
const assert = require('node:assert/strict');
const { getServiceSelection } = require('./service-selection');

test('products add their price but no time to a timed service selection', () => {
  const selection = getServiceSelection([1, 2], [
    { id: 1, name: 'Blow dry', isProduct: false, duration: 45, price: 40 },
    { id: 2, name: 'Control Volume Mousse', isProduct: true, duration: 0, price: 25 },
  ]);

  assert.deepEqual(selection, {
    services: [
      { id: 1, name: 'Blow dry', isProduct: false, duration: 45, price: 40 },
      { id: 2, name: 'Control Volume Mousse', isProduct: true, duration: 0, price: 25 },
    ],
    duration: 45,
    price: 65,
    consultationRequired: false,
    names: ['Blow dry', 'Control Volume Mousse'],
  });
});

test('products cannot be booked without at least one timed service', () => {
  const selection = getServiceSelection([1], [
    { id: 1, name: 'Control Volume Mousse', isProduct: true, duration: 0, price: 25 },
  ]);

  assert.equal(selection, null);
});
