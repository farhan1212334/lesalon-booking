const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEmail, validatePhone } = require('./contact-validation');

test('accepts real-looking email addresses', () => {
  for (const email of ['jacktamburro1@gmail.com', 'jane.doe+salon@yahoo.com', "o'neil@example.co.uk", 'a_b-c@mail.example.org', ' Name@Example.com ']) {
    assert.equal(validateEmail(email), null, email);
  }
});

test('rejects masked, spaced, and malformed email addresses', () => {
  for (const email of ['jm*********@yahoo.com', 'jm********* @ yahoo.com', 'jm @yahoo.com', 'name@yahoo', 'name@@yahoo.com',
    'name@yahoo..com', '.name@yahoo.com', 'name.@yahoo.com', 'na..me@yahoo.com', 'name@-yahoo.com', 'name@yahoo.c', 'name', '']) {
    assert.notEqual(validateEmail(email), null, email);
  }
});

test('accepts valid US phone numbers in common formats', () => {
  for (const phone of ['(631) 625 - 7303', '2013234124', '212-555-0199', '+1 (917) 555-0123', '1 718 555 0123', '646.555.0123']) {
    assert.equal(validatePhone(phone), null, phone);
  }
});

test('rejects invalid phone numbers', () => {
  for (const phone of ['12345', '555-1234', '(012) 555-0123', '(112) 555-0123', '(911) 555-0123', '(212) 055-0123',
    '(212) 411-0123', '2222222222', '+44 20 7946 0958', '212-555-0123 ext 4', 'call me', '']) {
    assert.notEqual(validatePhone(phone), null, phone);
  }
});
