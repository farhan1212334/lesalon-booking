// Contact-detail validation shared by the booking API (the client has a copy in
// client/src/contactValidation.js; keep the two in sync).

const EMAIL_LOCAL_PART = /^[A-Za-z0-9](?:[A-Za-z0-9._%+'-]*[A-Za-z0-9_%+'-])?$/;
const EMAIL_DOMAIN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;

function validateEmail(value) {
  const email = typeof value === 'string' ? value.trim() : '';
  if (!email) return 'Enter your email address.';
  if (/\s/.test(email)) return 'Email address cannot contain spaces.';
  if (email.length > 254) return 'Email address is too long.';
  const parts = email.split('@');
  if (parts.length !== 2) return 'Enter a valid email address, for example name@example.com.';
  const [local, domain] = parts;
  if (!local || local.length > 64 || local.includes('..') || !EMAIL_LOCAL_PART.test(local)) {
    return 'Enter a valid email address. Use only letters, numbers, and . _ % + - before the @.';
  }
  if (!EMAIL_DOMAIN.test(domain)) {
    return 'Enter a valid email domain after the @, for example gmail.com or yahoo.com.';
  }
  return null;
}

// US (North American Numbering Plan) numbers: 10 digits, or 11 starting with 1.
// Area code and exchange must start with 2-9 and cannot be N11 service codes.
function getUsPhoneDigits(value) {
  const phone = typeof value === 'string' ? value.trim() : '';
  if (!phone || !/^[0-9+().\-\s]+$/.test(phone)) return null;
  let digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  const areaCode = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  if (!/^[2-9]\d\d$/.test(areaCode) || /^[2-9]11$/.test(areaCode)) return null;
  if (!/^[2-9]\d\d$/.test(exchange) || /^[2-9]11$/.test(exchange)) return null;
  if (/^(\d)\1{9}$/.test(digits)) return null;
  return digits;
}

function validatePhone(value) {
  return getUsPhoneDigits(value)
    ? null
    : 'Enter a valid 10-digit US phone number, for example (212) 555-0123.';
}

module.exports = { validateEmail, validatePhone, getUsPhoneDigits };
