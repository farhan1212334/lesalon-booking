function getPickupSchedule(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (dayOfWeek === 0) return [];

  const opening = 10 * 60;
  const closing = (dayOfWeek === 6 ? 18 : 20) * 60;
  const slots = [];
  for (let startMinute = opening; startMinute < closing; startMinute += 15) {
    slots.push({ startMinute, endMinute: startMinute + 15 });
  }
  return slots;
}

module.exports = { getPickupSchedule };
