import React, { Suspense, lazy, useEffect, useState } from 'react';
import { validateEmail, validatePhone } from './contactValidation.js';
import { getSalonHoliday } from './holidays.js';

// The admin panel is only downloaded when someone opens the Admin tab, so
// customers load a smaller page.
const AdminPanel = lazy(() => import('./AdminPanel.jsx'));

const SALON_TIME_ZONE = 'America/New_York';

// Network resilience for slow or unreliable mobile connections.
const READ_TIMEOUT_MS = 20000;
const WRITE_TIMEOUT_MS = 60000;
const READ_RETRY_DELAYS_MS = [700, 2000];
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timeoutId);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

// One fetch attempt with a timeout. A caller's own abort is passed through as
// an AbortError; a timeout is reported as a connection problem.
async function fetchWithTimeout(path, options, timeoutMs) {
  const controller = new AbortController();
  const callerSignal = options.signal;
  const abortFromCaller = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(path, { ...options, signal: controller.signal });
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    const networkError = new Error(timedOut
      ? 'The connection is slow and the booking server did not respond in time. Please try again.'
      : 'Could not connect to the booking server. Check your internet connection and try again.');
    networkError.isNetworkError = true;
    throw networkError;
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener('abort', abortFromCaller);
  }
}

async function apiRequest(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const isRead = method === 'GET';
  const requestOptions = {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  };

  // Reads are retried automatically on a dropped connection or a temporary
  // server error. Bookings and cancellations are never retried automatically,
  // so a slow connection can never submit the same request twice.
  let response;
  for (let attempt = 0; ; attempt += 1) {
    const canRetry = isRead && attempt < READ_RETRY_DELAYS_MS.length;
    try {
      response = await fetchWithTimeout(path, requestOptions, isRead ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
    } catch (error) {
      if (error.name === 'AbortError' || !canRetry) throw error;
      await wait(READ_RETRY_DELAYS_MS[attempt], options.signal);
      continue;
    }
    if (canRetry && RETRYABLE_STATUSES.has(response.status)) {
      await wait(READ_RETRY_DELAYS_MS[attempt], options.signal);
      continue;
    }
    break;
  }

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const requestError = new Error(result.error || 'The request could not be completed. Please try again.');
    requestError.status = response.status;
    requestError.field = result.field;
    throw requestError;
  }
  return result;
}

function requestAvailability(date, duration, stylistId, signal) {
  const params = new URLSearchParams({ date, duration: String(duration), stylistId });
  return apiRequest(`/api/availability?${params}`, { signal, cache: 'no-store' })
    .then((result) => ({
      bookedSlots: result.bookedSlots || [],
      overlappingSlots: result.overlappingSlots || [],
      pastSlots: result.pastSlots || [],
      manualClosure: Boolean(result.manualClosure),
      closedReason: result.closedReason || '',
      loading: false,
      error: '',
    }));
}

function requestPickupAvailability(date, signal) {
  const params = new URLSearchParams({ date });
  return apiRequest(`/api/pickup-availability?${params}`, { signal, cache: 'no-store' })
    .then((result) => ({
      bookedSlots: result.bookedSlots || [],
      overlappingSlots: result.overlappingSlots || [],
      pastSlots: result.pastSlots || [],
      manualClosure: Boolean(result.manualClosure),
      closedReason: result.closedReason || '',
      loading: false,
      error: '',
    }));
}

const EMPTY_AVAILABILITY = { bookedSlots: [], overlappingSlots: [], pastSlots: [], loading: false, error: '' };

function getCurrentSalonMinutes() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SALON_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

function formatPriceEstimate(price, hasConsultation) {
  if (hasConsultation) return price > 0 ? `$${price} + consultation` : 'Price upon consultation';
  return `$${price}`;
}

function SalonIntroAnimation() {
  return (
    <div className="intro-splash" role="status" aria-label="Welcome to Le Salon NYC">
      <div className="intro-splash-orbit intro-splash-orbit-one" aria-hidden="true" />
      <div className="intro-splash-orbit intro-splash-orbit-two" aria-hidden="true" />
      <div className="intro-splash-content">
        <div className="intro-splash-emblem" aria-hidden="true"><span>LS</span></div>
        <p className="intro-splash-title">LE Salon NYC</p>
        <p className="intro-splash-subtitle">EXCLUSIVELY ORGANIC</p>
        <span className="intro-splash-rule" aria-hidden="true" />
        <p className="intro-splash-message">A more natural beauty experience</p>
      </div>
    </div>
  );
}

function getSalonDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SALON_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function getDayOfWeek(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

const STYLISTS_DATA = [
  { id: 'any', name: 'Any Available Stylist', title: 'First available professional' },
  { id: 'ashraf', name: 'Ashraf', title: 'Master Stylist & Founder' }
];

// Treatments in this category are recommended as add-ons whenever a customer
// selects any other service.
const ADD_ON_CATEGORY = 'Shampoo & Conditioning Treatments';

const COLOR_PRODUCT_FREE_FROM = [
  'AMMONIA',
  'PARABENS',
  'RESORCINOL',
  'ARTIFICIAL FRAGRANCES',
  'PHTHALATES',
  'PROPYLENE GLYCOL',
  'GMOs',
  'GLUTEN',
  'SODIUM LAURYL SULFATE',
  'THIOGLYCOLATES',
];

// Helper: Convert Minutes to 12-Hour Time Format (e.g., 600 -> "10:00 AM")
function formatMinutesTo12H(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  const mStr = m < 10 ? `0${m}` : m;
  return `${h12}:${mStr} ${ampm}`;
}

// Generate Start & End Time Slots for Specific Date & Duration
function generateStartAndEndSlots(dateString, totalDurationMinutes, manualClosedDates = []) {
  if (!dateString || totalDurationMinutes <= 0) return { closed: false, slots: [] };
  
  const dayOfWeek = getDayOfWeek(dateString); // 0 = Sunday, 6 = Saturday

  if (dayOfWeek === 0) {
    return { closed: true, reason: 'Sunday Closed', slots: [] };
  }

  if (manualClosedDates.includes(dateString)) {
    return { closed: true, reason: 'Salon Closed', holidayName: 'Manual Closure', slots: [] };
  }

  const holiday = getSalonHoliday(dateString);
  if (holiday) {
    return { closed: true, reason: 'Holiday Closed', holidayName: holiday.name, slots: [] };
  }

  const startHourMins = 10 * 60; // 10:00 AM
  const closingHourMins = (dayOfWeek === 6 ? 18 : 20) * 60; // Sat = 6 PM (18:00), Mon-Fri = 8 PM (20:00)

  const slots = [];
  let currentMins = startHourMins;

  while (currentMins + totalDurationMinutes <= closingHourMins) {
    const startTimeStr = formatMinutesTo12H(currentMins);
    const endTimeStr = formatMinutesTo12H(currentMins + totalDurationMinutes);
    
    slots.push({
      start: startTimeStr,
      end: endTimeStr,
      label: `${startTimeStr} – ${endTimeStr}`,
      duration: totalDurationMinutes,
      startMinute: currentMins,
    });

    currentMins += 30; // 30-minute interval increments
  }

  return { closed: false, slots };
}

function generatePickupSlots(dateString, manualClosedDates = []) {
  if (!dateString) return { closed: false, slots: [] };
  const dayOfWeek = getDayOfWeek(dateString);
  if (dayOfWeek === 0) return { closed: true, reason: 'Sunday Closed', slots: [] };

  if (manualClosedDates.includes(dateString)) {
    return { closed: true, reason: 'Salon Closed', holidayName: 'Manual Closure', slots: [] };
  }

  const holiday = getSalonHoliday(dateString);
  if (holiday) return { closed: true, reason: 'Holiday Closed', holidayName: holiday.name, slots: [] };

  const closingMinute = (dayOfWeek === 6 ? 18 : 20) * 60;
  const slots = [];
  for (let startMinute = 10 * 60; startMinute < closingMinute; startMinute += 15) {
    const start = formatMinutesTo12H(startMinute);
    slots.push({
      start,
      end: formatMinutesTo12H(startMinute + 15),
      label: start,
      duration: 15,
      startMinute,
    });
  }
  return { closed: false, slots };
}

// Get Today's Date String (YYYY-MM-DD)
const getTodayStr = () => getSalonDateString();

// Get Maximum Booking Horizon Date (90 Days Out)
const getMaxDateStr = () => {
  const d = new Date(`${getTodayStr()}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 90);
  return d.toISOString().split('T')[0];
};

export default function App() {
  const [activeTab, setActiveTab] = useState('book'); // 'book' | 'manage' | 'admin'
  const [navigationError, setNavigationError] = useState('');
  // The welcome animation plays once per browser visit (not on every reload)
  // and is skipped for visitors who prefer reduced motion.
  const [showIntroAnimation, setShowIntroAnimation] = useState(() => {
    try {
      if (window.sessionStorage.getItem('lesalon-intro-seen') === '1') return false;
    } catch {
      // Storage can be unavailable (e.g. strict private browsing); show it once.
    }
    return typeof window.matchMedia !== 'function'
      || !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  const [hasStartedBooking, setHasStartedBooking] = useState(false);
  const [step, setStep] = useState(1);
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [services, setServices] = useState([]);
  const [servicesLoading, setServicesLoading] = useState(true);
  const [servicesError, setServicesError] = useState('');
  const [servicesReloadKey, setServicesReloadKey] = useState(0);
  
  // Selection States
  const [selectedServices, setSelectedServices] = useState([]);
  const [selectedStylist, setSelectedStylist] = useState(STYLISTS_DATA[0]);
  const [selectedDate, setSelectedDate] = useState(getTodayStr());
  const [manualClosedDates, setManualClosedDates] = useState([]);

  useEffect(() => {
    if (activeTab !== 'book') return undefined;
    const controller = new AbortController();
    apiRequest('/api/public-closed-dates', { signal: controller.signal })
      .then((result) => setManualClosedDates(result.closedDates || []))
      .catch((error) => {
        if (error.name !== 'AbortError') setManualClosedDates([]);
      });
    return () => controller.abort();
  }, [activeTab, servicesReloadKey]);

  useEffect(() => {
    if (!showIntroAnimation) return undefined;
    try {
      window.sessionStorage.setItem('lesalon-intro-seen', '1');
    } catch {
      // Storage unavailable; the animation simply plays again next time.
    }
    const timeoutId = window.setTimeout(() => setShowIntroAnimation(false), 1800);
    return () => window.clearTimeout(timeoutId);
  }, [showIntroAnimation]);

  // Reload the service menu whenever the visitor returns to the browser tab, so
  // price or menu changes saved in Admin show up without a manual refresh.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') setServicesReloadKey((key) => key + 1);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  // Fetch the latest service menu each time the Book Service tab is opened.
  useEffect(() => {
    if (activeTab !== 'book') return undefined;
    const controller = new AbortController();
    setServicesLoading(true);
    setServicesError('');
    apiRequest('/api/services', { signal: controller.signal })
      .then((result) => {
        setServices(result.services);
        setCategoryFilter((current) =>
          current === 'All' || result.services.some((service) => service.category === current)
            ? current
            : 'All'
        );
        setSelectedServices((current) => current.flatMap((selected) => {
          const updated = result.services.find((service) => service.id === selected.id);
          return updated ? [updated] : [];
        }));
      })
      .catch((error) => {
        if (error.name !== 'AbortError') setServicesError(error.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setServicesLoading(false);
      });
    return () => controller.abort();
  }, [servicesReloadKey, activeTab]);
  
  // Calculate Cumulative Totals
  const selectedTimedServices = selectedServices.filter((service) => !service.isProduct);
  const selectedServiceCount = selectedTimedServices.length;
  const totalDuration = selectedTimedServices.reduce((sum, service) => sum + service.duration, 0);
  const totalPrice = selectedServices.reduce((sum, s) => sum + (s.price || 0), 0);
  const hasConsultationService = selectedTimedServices.some(s => s.price === null);
  const isPickupOnly = selectedServices.length > 0 && selectedTimedServices.length === 0;
  const bookingStylistId = isPickupOnly ? 'pickup' : selectedStylist.id;

  // Time Slot Schedule Generator
  const scheduleInfo = isPickupOnly
    ? generatePickupSlots(selectedDate, manualClosedDates)
    : generateStartAndEndSlots(selectedDate, totalDuration, manualClosedDates);
  const [selectedSlotObj, setSelectedSlotObj] = useState(null);
  const [availability, setAvailability] = useState(EMPTY_AVAILABILITY);
  const [availabilityRefreshKey, setAvailabilityRefreshKey] = useState(0);

  // A slot is unavailable when it is booked, overlaps a booking, or has already started today.
  const isSlotUnavailable = (slot) => (
    availability.manualClosure ||
    availability.bookedSlots.includes(slot.start) ||
    availability.overlappingSlots.includes(slot.start) ||
    availability.pastSlots.includes(slot.start) ||
    (selectedDate === getTodayStr() && slot.startMinute <= getCurrentSalonMinutes())
  );
  const availableSlots = availability.loading || availability.error
    ? []
    : scheduleInfo.slots.filter((slot) => !isSlotUnavailable(slot));
  const selectedSlotIsAvailable = Boolean(selectedSlotObj) &&
    availableSlots.some((slot) => slot.start === selectedSlotObj.start);

  // Keep the selection on an open time: pick the first available slot when the
  // current one is missing or no longer available.
  useEffect(() => {
    if (availability.loading || availability.error) return;
    if (!selectedSlotIsAvailable) setSelectedSlotObj(availableSlots[0] || null);
  }, [availability, selectedDate, totalDuration]);

  useEffect(() => {
    if (selectedServices.length === 0) {
      setAvailability(EMPTY_AVAILABILITY);
      return undefined;
    }

    const controller = new AbortController();
    setAvailability({ ...EMPTY_AVAILABILITY, loading: true });
    const request = isPickupOnly
      ? requestPickupAvailability(selectedDate, controller.signal)
      : requestAvailability(selectedDate, totalDuration, bookingStylistId, controller.signal);
    request
      .then(setAvailability)
      .catch((error) => {
        if (error.name !== 'AbortError') {
          setAvailability({ ...EMPTY_AVAILABILITY, error: error.message });
        }
      });

    return () => controller.abort();
  }, [activeTab, step, selectedDate, selectedServices.length, totalDuration, isPickupOnly, bookingStylistId, availabilityRefreshKey]);

  useEffect(() => {
    if (activeTab !== 'book' || step !== 3 || selectedServices.length === 0) return undefined;

    let controller;
    const refreshAvailability = () => {
      if (controller) controller.abort();
      controller = new AbortController();
      const request = isPickupOnly
        ? requestPickupAvailability(selectedDate, controller.signal)
        : requestAvailability(selectedDate, totalDuration, bookingStylistId, controller.signal);
      request
        .then(setAvailability)
        .catch((error) => {
          if (error.name !== 'AbortError') {
            setAvailability((current) => ({ ...current, loading: false, error: error.message }));
          }
        });
    };

    const intervalId = setInterval(refreshAvailability, 20000);
    return () => {
      clearInterval(intervalId);
      if (controller) controller.abort();
    };
  }, [activeTab, step, selectedDate, selectedServices.length, totalDuration, isPickupOnly, bookingStylistId]);

  // Guest Contact & Form State
  const [guest, setGuest] = useState({ fullName: '', email: '', phone: '', notes: '' });
  const [honeypot, setHoneypot] = useState('');
  // Contact fields the customer has left (or tried to submit); errors show only
  // for these so the form does not complain while someone is still typing.
  const [touchedFields, setTouchedFields] = useState({});
  const [serverFieldErrors, setServerFieldErrors] = useState({});
  const [policyAccepted, setPolicyAccepted] = useState(false);
  const [validationError, setValidationError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  
  // Active confirmation view
  const [activeConfirmation, setActiveConfirmation] = useState(null);

  // Manage Tab Search Form State
  const [cancelCodeInput, setCancelCodeInput] = useState('');
  const [cancelEmailInput, setCancelEmailInput] = useState('');
  const [cancelFeedback, setCancelFeedback] = useState(null);
  const [isCanceling, setIsCanceling] = useState(false);

  const categories = ['All', ...new Set(services.map((service) => service.category))];

  const filteredServices = categoryFilter === 'All'
    ? services
    : services.filter(s => s.category === categoryFilter);

  // Recommended add-on treatments: shown once the customer picks any other service.
  const [showAddOnReminder, setShowAddOnReminder] = useState(false);
  const addOnTreatments = services.filter((service) => service.category === ADD_ON_CATEGORY);
  const hasBaseService = selectedServices.some((service) =>
    !service.isProduct && service.category !== ADD_ON_CATEGORY
  );
  const hasAddOnTreatment = selectedServices.some((service) => service.category === ADD_ON_CATEGORY);
  const showAddOnPanel = hasBaseService && addOnTreatments.length > 0;

  useEffect(() => {
    if (isPickupOnly && step === 2) setStep(3);
  }, [isPickupOnly, step]);

  const continueFromServices = () => {
    if (isPickupOnly) {
      setShowAddOnReminder(false);
      setStep(3);
      return;
    }
    if (showAddOnPanel && !hasAddOnTreatment && !showAddOnReminder) {
      setShowAddOnReminder(true);
      return;
    }
    setShowAddOnReminder(false);
    setStep(2);
  };

  const scrollToAddOns = () => {
    setShowAddOnReminder(false);
    document.getElementById('addOnPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Toggle Service Selection (Multi-select)
  const toggleService = (service) => {
    const exists = selectedServices.some(s => s.id === service.id);
    if (exists) {
      setSelectedServices(selectedServices.filter(s => s.id !== service.id));
    } else {
      setSelectedServices([...selectedServices, service]);
    }
  };

  // Input Validation Helper Functions (TC-016, TC-017, TC-018)
  const guestFieldErrors = {
    fullName: guest.fullName.trim().length < 2
      ? 'Please enter your full name (minimum 2 characters).'
      : null,
    email: validateEmail(guest.email) || serverFieldErrors.email || null,
    phone: validatePhone(guest.phone) || serverFieldErrors.phone || null,
  };
  const visibleFieldError = (field) => (touchedFields[field] ? guestFieldErrors[field] : null);
  const markTouched = (field) => setTouchedFields((current) => ({ ...current, [field]: true }));
  const updateGuestField = (field, value) => {
    setGuest((current) => ({ ...current, [field]: value }));
    setServerFieldErrors((current) => (current[field] ? { ...current, [field]: null } : current));
  };

  const validateGuestDetails = () => {
    setTouchedFields({ fullName: true, email: true, phone: true });
    const firstError = guestFieldErrors.fullName || guestFieldErrors.email || guestFieldErrors.phone;
    if (firstError) return firstError;

    if (!policyAccepted) {
      return 'Please review and check the Le Salon NYC Terms & Policies box to confirm.';
    }

    return null;
  };

  // Confirm Booking Submission
  const handleBookingConfirm = async (e) => {
    e.preventDefault();
    setValidationError('');

    const error = validateGuestDetails();
    if (error) {
      setValidationError(error);
      return;
    }

    if (!selectedSlotIsAvailable) {
      setValidationError(`Please go back and select an available ${isPickupOnly ? 'pick-up time' : 'appointment time'}.`);
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await apiRequest('/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          fullName: guest.fullName,
          email: guest.email,
          phone: guest.phone,
          notes: guest.notes,
          serviceIds: selectedServices.map(({ id }) => id),
          stylistId: bookingStylistId,
          date: selectedDate,
          startTime: selectedSlotObj.start,
          acceptedPolicies: policyAccepted,
          website: honeypot,
        }),
      });
      const appointment = result.appointment;
      const refreshRequest = isPickupOnly
        ? requestPickupAvailability(selectedDate)
        : requestAvailability(selectedDate, totalDuration, bookingStylistId);
      refreshRequest
        .then(setAvailability)
        .catch((error) => setAvailability({ ...EMPTY_AVAILABILITY, error: error.message }));
      setActiveConfirmation({
        code: appointment.referenceCode,
        guestEmail: appointment.email,
        isPickup: appointment.isPickup,
        servicesList: appointment.serviceNames.join(', '),
        totalDuration: appointment.duration,
        totalPriceDisplay: formatPriceEstimate(appointment.price, appointment.consultationRequired),
        stylistName: appointment.stylistName,
        date: appointment.date,
        timeLabel: appointment.isPickup
          ? appointment.startTime
          : `${appointment.startTime} – ${appointment.endTime}`,
        emailStatus: result.emailStatus,
      });
    } catch (error) {
      if (error.status === 409) {
        const refreshRequest = isPickupOnly
          ? requestPickupAvailability(selectedDate)
          : requestAvailability(selectedDate, totalDuration, bookingStylistId);
        refreshRequest
          .then(setAvailability)
          .catch((availabilityError) => setAvailability({ ...EMPTY_AVAILABILITY, error: availabilityError.message }));
      }
      if (error.field === 'email' || error.field === 'phone') {
        setServerFieldErrors((current) => ({ ...current, [error.field]: error.message }));
        markTouched(error.field);
      }
      setValidationError(error.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelSearch = async (e) => {
    e.preventDefault();
    setCancelFeedback(null);
    setIsCanceling(true);
    try {
      const result = await apiRequest('/api/cancel', {
        method: 'POST',
        body: JSON.stringify({
          referenceCode: cancelCodeInput.trim().toUpperCase(),
          email: cancelEmailInput.trim().toLowerCase(),
        }),
      });
      const appointment = result.appointment;
      setAvailabilityRefreshKey((key) => key + 1);
      const customerEmailMessage = result.emailStatus?.customer?.accepted
        ? ' A cancellation confirmation has been emailed to you.'
        : ' We could not send a confirmation email, but your cancellation is saved.';
      setCancelFeedback({
        success: true,
        message: `Reservation ${appointment.referenceCode} for ${appointment.date} at ${appointment.startTime} has been canceled.${customerEmailMessage}`
      });
    } catch (error) {
      setCancelFeedback({
        success: false,
        message: error.message,
      });
    } finally {
      setIsCanceling(false);
    }
  };

  // Clear every part of the booking form so the next appointment starts fresh.
  const resetBookingForm = () => {
    setActiveConfirmation(null);
    setHasStartedBooking(false);
    setStep(1);
    setCategoryFilter('All');
    setSelectedServices([]);
    setSelectedStylist(STYLISTS_DATA[0]);
    setSelectedDate(getTodayStr());
    setSelectedSlotObj(null);
    setGuest({ fullName: '', email: '', phone: '', notes: '' });
    setHoneypot('');
    setPolicyAccepted(false);
    setValidationError('');
    setTouchedFields({});
    setServerFieldErrors({});
    setShowAddOnReminder(false);
  };

  const handlePrimaryTabChange = async (nextTab) => {
    setNavigationError('');
    if (activeTab === 'admin' && nextTab !== 'admin') {
      try {
        await apiRequest('/api/admin-logout', {
          method: 'POST',
          body: '{}',
        });
      } catch (error) {
        setNavigationError(`Could not securely sign out of Admin: ${error.message}`);
        return;
      }
    }

    if (nextTab === 'book') {
      // After a confirmed booking, Book Service always starts a brand-new
      // appointment instead of reopening the finished one.
      if (activeConfirmation) {
        resetBookingForm();
      } else {
        setHasStartedBooking(false);
      }
    } else if (nextTab === 'manage') {
      setCancelFeedback(null);
    }
    setActiveTab(nextTab);
  };

  return (
    <div>
      {showIntroAnimation && <SalonIntroAnimation />}
      {/* Header Bar */}
      <header className={`app-header ${activeTab === 'book' && !hasStartedBooking ? 'app-header-welcome' : ''}`}>
        <div className="header-container">
          <div className="brand-block">
            <span className="brand-title">LE Salon NYC</span>
            <span className="brand-subtitle">EXCLUSIVELY ORGANIC</span>
          </div>

          <div className="tab-nav" role="tablist" aria-label="Salon navigation">
            <button
              role="tab"
              aria-selected={activeTab === 'book'}
              className={`tab-btn ${activeTab === 'book' ? 'active' : ''}`}
              onClick={() => handlePrimaryTabChange('book')}
            >
              Book Service
            </button>
            <button
              role="tab"
              aria-selected={activeTab === 'manage'}
              className={`tab-btn ${activeTab === 'manage' ? 'active' : ''}`}
              onClick={() => handlePrimaryTabChange('manage')}
            >
              Manage / Cancel
            </button>
            <button
              role="tab"
              aria-selected={activeTab === 'admin'}
              className={`tab-btn ${activeTab === 'admin' ? 'active' : ''}`}
              onClick={() => handlePrimaryTabChange('admin')}
            >
              Admin
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="main-wrapper">
        {navigationError && (
          <div className="status-alert alert-warning" role="alert">{navigationError}</div>
        )}
        {activeTab === 'admin' ? (
          <Suspense fallback={<section className="card-box admin-panel"><p role="status">Loading admin…</p></section>}>
            <AdminPanel />
          </Suspense>
        ) : activeTab === 'book' ? (
          !hasStartedBooking ? (
            <section className="welcome-page" aria-labelledby="product-intro-title">
              <div className="welcome-heading">
                <div className="welcome-brand" aria-label="LE Salon NYC, Exclusively Organic">
                  <span className="welcome-brand-name">LE Salon NYC</span>
                  <span className="welcome-brand-tagline">EXCLUSIVELY ORGANIC</span>
                </div>
                <h1 id="product-intro-title">BEAUTIFUL HAIR. A MORE NATURAL CHOICE.</h1>
                <p>Discover the products and treatments we use before you book.</p>
              </div>

              <section className="treatment-highlights" aria-label="Formaldehyde-free treatments">
                <div className="treatment-highlight">
                  <div className="treatment-highlight-copy">
                    <p className="treatment-highlight-eyebrow">Formaldehyde-free salon treatments</p>
                    <div className="treatment-highlight-names">
                      <span>Organic Curly Perms</span>
                      <span className="treatment-highlight-divider" aria-hidden="true">+</span>
                      <span>Keratin Protein Treatments</span>
                    </div>
                    <p className="treatment-highlight-note">
                      Both our Organic Curly Perms and Keratin Protein Treatments are formaldehyde-free.
                    </p>
                  </div>
                </div>
              </section>

              <section className="color-products" aria-labelledby="color-products-title">
                <div className="color-products-copy">
                  <h2 id="color-products-title">Our professional color products are formulated without:</h2>
                  <ul className="ingredient-list">
                    {COLOR_PRODUCT_FREE_FROM.map((ingredient) => (
                      <li key={ingredient}>{ingredient}</li>
                    ))}
                  </ul>
                </div>
                <p className="vegan-products-note">
                  Our products are never tested on animals, vegan, and provide 100% gray coverage,
                  helping your hair look healthy, vibrant, and radiant.
                </p>
              </section>

              <button
                type="button"
                className="btn-primary welcome-continue"
                onClick={() => setHasStartedBooking(true)}
              >
                Start Booking
              </button>
            </section>
          ) : activeConfirmation ? (
            /* Confirmation Screen (TC-022) */
            <div className="card-box" style={{ textAlign: 'center', padding: '36px 20px' }}>
              <div style={{ fontSize: '3rem', color: '#059669', marginBottom: '12px' }}>✓</div>
              <h2 className="font-serif" style={{ fontSize: '1.6rem', marginBottom: '8px' }}>
                {activeConfirmation.isPickup ? 'Product Pick-up Confirmed' : 'Reservation Confirmed'}
              </h2>
              <p style={{ color: '#6b6560', fontSize: '0.88rem', marginBottom: '24px' }}>
                {activeConfirmation.emailStatus?.customer?.accepted
                  ? `A confirmation email is on its way to ${activeConfirmation.guestEmail}. If you don't see it, please check your spam folder.`
                  : "Your booking is saved, but we couldn't send the confirmation email. Please save your reference code below."}
              </p>
              <p style={{ color: '#6b6560', fontSize: '0.88rem', marginBottom: '16px' }}>
                No payment is collected through this website when you book. The displayed price is an estimate.
              </p>

              <div style={{ background: '#faf9f6', border: '1px solid #e7e3da', borderRadius: '14px', padding: '20px', textAlign: 'left', marginBottom: '24px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #efece6' }}>
                  <span style={{ color: '#6b6560', fontSize: '0.88rem' }}>Reference Code:</span>
                  <strong style={{ fontFamily: 'var(--font-sans)', fontSize: '1.2rem', color: 'var(--gold-primary)' }}>{activeConfirmation.code}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #efece6' }}>
                  <span style={{ color: '#6b6560', fontSize: '0.88rem' }}>
                    {activeConfirmation.isPickup ? 'Products:' : 'Selected Services & products:'}
                  </span>
                  <strong style={{ fontSize: '0.88rem', maxWidth: '60%', textAlign: 'right' }}>{activeConfirmation.servicesList}</strong>
                </div>
                {!activeConfirmation.isPickup && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #efece6' }}>
                    <span style={{ color: '#6b6560', fontSize: '0.88rem' }}>Total Duration:</span>
                    <span style={{ fontSize: '0.88rem', fontWeight: 600 }}>{activeConfirmation.totalDuration} Mins</span>
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #efece6' }}>
                  <span style={{ color: '#6b6560', fontSize: '0.88rem' }}>Total Estimate:</span>
                  <span style={{ fontSize: '0.88rem', fontWeight: 700 }}>{activeConfirmation.totalPriceDisplay}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0' }}>
                  <span style={{ color: '#6b6560', fontSize: '0.88rem' }}>
                    {activeConfirmation.isPickup ? 'Pick-up Date & Time:' : 'Schedule Window:'}
                  </span>
                  <span style={{ fontSize: '0.88rem', fontWeight: 700 }}>{activeConfirmation.date} ({activeConfirmation.timeLabel})</span>
                </div>
              </div>

              <button className="btn-primary" onClick={resetBookingForm}>
                {activeConfirmation.isPickup ? 'Place Another Product Order' : 'Book Another Service'}
              </button>
            </div>
          ) : (
            <div>
              {/* Stepper Bar Navigation (TC-025) */}
              <div className="stepper-container" role="navigation" aria-label="Booking steps">
                <div className={`step-item ${step === 1 ? 'active' : step > 1 ? 'completed' : ''}`} onClick={() => setStep(1)}>
                  <div className="step-badge">{step > 1 ? '✓' : '1'}</div>
                  <span>1. Items ({selectedServices.length})</span>
                </div>
                {!isPickupOnly && (
                  <div className={`step-item ${step === 2 ? 'active' : step > 2 ? 'completed' : ''}`} onClick={() => selectedServiceCount > 0 && setStep(2)}>
                    <div className="step-badge">{step > 2 ? '✓' : '2'}</div>
                    <span>2. Stylist</span>
                  </div>
                )}
                <div className={`step-item ${step === 3 ? 'active' : step > 3 ? 'completed' : ''}`} onClick={() => selectedServices.length > 0 && setStep(3)}>
                  <div className="step-badge">{step > 3 ? '✓' : isPickupOnly ? '2' : '3'}</div>
                  <span>{isPickupOnly ? '2. Pick-up Time' : '3. Time Slots'}</span>
                </div>
                <div className={`step-item ${step === 4 ? 'active' : ''}`} onClick={() => selectedServices.length > 0 && selectedSlotIsAvailable && setStep(4)}>
                  <div className="step-badge">{isPickupOnly ? '3' : '4'}</div>
                  <span>{isPickupOnly ? '3. Confirm' : '4. Confirm'}</span>
                </div>
              </div>

              {/* STEP 1: Multi-Service Selection (TC-006 to TC-009) */}
              {step === 1 && (
                <div>
                  <div className="summary-drawer">
                    {selectedServices.length === 0 ? (
                      <div style={{ width: '100%', textAlign: 'center', padding: '4px 0' }}>
                        <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--gold-primary)' }}>
                          ✨ Choose Salon Services & Products
                        </div>
                        <div style={{ fontSize: '0.8rem', color: '#6b6560', marginTop: '2px' }}>
                          Select one or more items below to build your booking
                        </div>
                      </div>
                    ) : (
                      <>
                        <div>
                          <div style={{ fontSize: '0.82rem', color: '#6b6560', fontWeight: 600 }}>
                            Selected Items ({selectedServices.length})
                          </div>
                          <div className="summary-tags">
                            {selectedServices.map(s => (
                              <span key={s.id} className="summary-tag">
                                {s.isProduct ? `${s.name} (Product)` : `${s.name} (${s.duration}m)`}
                              </span>
                            ))}
                          </div>
                        </div>
                        <div style={{ textAlign: 'right', minWidth: '110px' }}>
                          <div style={{ fontSize: '1.2rem', fontWeight: 700, color: 'var(--gold-primary)' }}>
                            {hasConsultationService && totalPrice === 0 ? 'Consultation' : `$${totalPrice}${hasConsultationService ? ' +' : ''}`}
                          </div>
                          <div style={{ fontSize: '0.78rem', color: '#6b6560', fontWeight: 600 }}>
                            {isPickupOnly ? 'Product pick-up' : `⏱ ${totalDuration} Mins Total`}
                          </div>
                        </div>
                      </>
                    )}
                  </div>

                  {showAddOnPanel && (
                    <section className="addon-panel" id="addOnPanel" aria-labelledby="addOnTitle">
                      <div className="addon-header">
                        <span className="addon-badge">Recommended Add-Ons</span>
                        <h3 id="addOnTitle" className="font-serif">Complete your service with a treatment</h3>
                        <p>
                          Pair your service with one of our organic Shampoo &amp; Conditioning
                          treatments for healthier, stronger, better-protected hair.
                        </p>
                      </div>
                      <div className="addon-list">
                        {addOnTreatments.map((treatment) => {
                          const isAdded = selectedServices.some((s) => s.id === treatment.id);
                          return (
                            <div key={treatment.id} className={`addon-card ${isAdded ? 'selected' : ''}`}>
                              <div className="addon-details">
                                <span className="addon-name">{treatment.name}</span>
                                {treatment.description && (
                                  <span className="addon-description">{treatment.description}</span>
                                )}
                                <span className="addon-meta">
                                  ⏱ +{treatment.duration} Mins
                                  {treatment.price !== null ? ` • $${treatment.price}` : ''}
                                  {treatment.priceSuffix ? ` ${treatment.priceSuffix}` : ''}
                                </span>
                              </div>
                              <button
                                type="button"
                                className={`select-btn ${isAdded ? 'selected' : ''}`}
                                aria-pressed={isAdded}
                                onClick={() => toggleService(treatment)}
                              >
                                {isAdded ? '✓ Added' : '+ Add'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {servicesError && (
                    <div className="status-alert alert-warning" role="alert">
                      {servicesError}
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setServicesReloadKey((key) => key + 1)}
                      >
                        Retry loading services
                      </button>
                    </div>
                  )}
                  {servicesLoading && <p className="admin-loading" role="status">Loading salon services…</p>}

                  {/* Category Pills */}
                  {!servicesError && !servicesLoading && (
                    <div className="category-pills">
                      {categories.map((cat) => (
                        <button
                          key={cat}
                          className={`cat-pill ${categoryFilter === cat ? 'active' : ''}`}
                          onClick={() => setCategoryFilter(cat)}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Services Menu */}
                  {!servicesError && filteredServices.map((service) => {
                    const isSelected = selectedServices.some(s => s.id === service.id);
                    return (
                      <div key={service.id} className={`service-card ${isSelected ? 'selected' : ''}`}>
                        <div className="service-details">
                          <span className="service-title">{service.name}</span>
                          {service.description && (
                            <span className="service-description">{service.description}</span>
                          )}
                          <span className="service-sub">
                            {service.isProduct
                              ? 'Product • Available for pick-up at the salon'
                              : `⏱ ${service.duration} Mins • ${service.category}`}
                          </span>
                        </div>
                        <div className="service-action">
                          <span className="service-price">
                            {service.price !== null ? `$${service.price}` : ''} {service.priceSuffix}
                          </span>
                          <button
                            type="button"
                            className={`select-btn ${isSelected ? 'selected' : ''}`}
                            onClick={() => toggleService(service)}
                          >
                            {isSelected ? '✓ Added' : '+ Add'}
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {/* Pinned to the bottom of the screen so customers can continue
                      without scrolling past the whole service menu. */}
                  <div className={`sticky-continue ${selectedServices.length > 0 ? 'has-selection' : ''}`}>
                  {showAddOnReminder && showAddOnPanel && !hasAddOnTreatment && (
                    <div className="addon-reminder" role="alertdialog" aria-labelledby="addOnReminderTitle">
                      <p id="addOnReminderTitle">
                        <strong>Don't miss your treatment!</strong> Our Shampoo &amp; Conditioning
                        treatments are recommended with your service. Would you like to add one?
                      </p>
                      <div className="addon-reminder-actions">
                        <button type="button" className="btn-primary" onClick={scrollToAddOns}>
                          Choose a treatment
                        </button>
                        <button type="button" className="btn-secondary" onClick={continueFromServices}>
                          Continue without a treatment
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="action-row">
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={selectedServices.length === 0 || servicesLoading || Boolean(servicesError)}
                      onClick={continueFromServices}
                    >
                      {selectedServices.length === 0
                        ? 'Select at least 1 item to continue'
                        : isPickupOnly
                          ? 'Continue to Product Pick-up Scheduling →'
                          : `Continue with ${selectedServiceCount} Service${selectedServiceCount > 1 ? 's' : ''} (${totalDuration} Mins) →`}
                    </button>
                  </div>
                  </div>
                </div>
              )}

              {/* STEP 2: Stylist Selection */}
              {step === 2 && (
                <div>
                  <h3 className="font-serif" style={{ marginBottom: '16px', fontSize: '1.25rem' }}>Select Preferred Stylist</h3>

                  <div className="grid-2">
                    {STYLISTS_DATA.map((stylist) => {
                      const isSelected = selectedStylist.id === stylist.id;
                      return (
                        <div
                          key={stylist.id}
                          className="service-card"
                          style={{ cursor: 'pointer', border: isSelected ? '2px solid var(--gold-primary)' : '1px solid #e7e3da' }}
                          onClick={() => setSelectedStylist(stylist)}
                        >
                          <div>
                            <div style={{ fontWeight: 600, fontSize: '0.98rem' }}>{stylist.name}</div>
                            <div style={{ fontSize: '0.8rem', color: '#6b6560' }}>{stylist.title}</div>
                          </div>
                          <button type="button" className={`select-btn ${isSelected ? 'selected' : ''}`}>
                            {isSelected ? 'Selected' : 'Select'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  {!availability.loading && !availability.error && !scheduleInfo.closed &&
                    availableSlots.length === 0 && (
                      <p role="status" style={{ color: '#6b6560', marginTop: '12px' }}>
                        No appointment times are available for this date and service duration.
                      </p>
                    )}

                  <div className="action-row">
                    <button type="button" className="btn-secondary" onClick={() => setStep(1)}>
                      ← Back
                    </button>
                    <button type="button" className="btn-primary" onClick={() => setStep(3)}>
                      Continue to Schedule →
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 3: Date & Start/End Time Slots (TC-010 to TC-014) */}
              {step === 3 && (
                <div>
                  <h3 className="font-serif" style={{ marginBottom: '16px', fontSize: '1.25rem' }}>
                    {isPickupOnly ? 'Select Product Pick-up Date & Time' : 'Select Schedule Window'}
                  </h3>

                  <div className="card-box">
                    <div className="form-field">
                      <label className="form-label" htmlFor="appointmentDate">{isPickupOnly ? 'Pick-up Date' : 'Appointment Date'}</label>
                      <input
                        type="date"
                        id="appointmentDate"
                        className="form-input"
                        min={getTodayStr()}
                        max={getMaxDateStr()}
                        value={selectedDate}
                        onChange={(e) => {
                          if (e.target.value) setSelectedDate(e.target.value);
                        }}
                      />
                    </div>

                    {scheduleInfo.closed ? (
                      <div className="status-alert alert-warning">
                        {scheduleInfo.reason === 'Salon Closed' ? (
                          <><strong>Salon Closed:</strong> The salon is closed on this date. Please select another date.</>
                        ) : scheduleInfo.holidayName ? (
                          <><strong>Salon Closed for {scheduleInfo.holidayName}:</strong> Le Salon NYC is closed on this holiday. Please select another date.</>
                        ) : (
                          <><strong>Salon Closed:</strong> Le Salon NYC is closed on Sundays. Please select a date between Monday and Saturday.</>
                        )}
                      </div>
                    ) : (
                      <div>
                        <label className="form-label" style={{ marginTop: '14px' }}>
                          {isPickupOnly
                            ? `Available pick-up times (${getDayOfWeek(selectedDate) === 6 ? 'Saturday: 10 AM – 6 PM' : 'Mon – Fri: 10 AM – 8 PM'})`
                            : `Available Windows for ${totalDuration} Mins Duration (${getDayOfWeek(selectedDate) === 6 ? 'Saturday: 10 AM – 6 PM' : 'Mon – Fri: 10 AM – 8 PM'})`}
                        </label>
                        <p className="availability-note">
                          {isPickupOnly
                            ? 'Choose a 15-minute pick-up time. Pick-up choices are independent of service bookings.'
                            : 'Available start times adjust to the service duration. Times that overlap another appointment are unavailable to prevent double-booking.'}
                        </p>

                        {availability.error && (
                          <div className="status-alert alert-warning" role="alert">
                            {availability.error}
                          </div>
                        )}
                        {availability.loading && (
                          <p role="status" style={{ color: '#6b6560', marginBottom: '12px' }}>
                            Checking live availability…
                          </p>
                        )}

                        {!availability.loading && !availability.error && availableSlots.length === 0 && (
                          <div className="status-alert alert-warning" role="status">
                            {isPickupOnly
                              ? 'No pick-up times are available on this date. Please choose another date.'
                              : `No appointment times are available on this date for ${totalDuration} minutes. Please choose another date.`}
                          </div>
                        )}

                        <div className="grid-slots-wide">
                          {scheduleInfo.slots.map((slot) => {
                            const isBooked = availability.bookedSlots.includes(slot.start);
                            const overlapsBooking = availability.overlappingSlots.includes(slot.start);
                            const hasPassed = !isBooked && !overlapsBooking && isSlotUnavailable(slot);
                            const isSelected = selectedSlotObj && selectedSlotObj.start === slot.start;

                            return (
                              <button
                                key={slot.start}
                                type="button"
                                disabled={isSlotUnavailable(slot) || availability.loading || Boolean(availability.error)}
                                className={`slot-btn-wide ${isSelected ? 'selected' : ''}`}
                                onClick={() => setSelectedSlotObj(slot)}
                              >
                                <span>{slot.label}</span>
                                <span className="slot-duration-text">
                                  {isBooked
                                    ? 'Already Reserved'
                                    : hasPassed
                                      ? 'Time has passed'
                                      : overlapsBooking
                                        ? 'Unavailable — overlaps another appointment'
                                        : isPickupOnly
                                          ? 'Product pick-up'
                                          : `Full ${totalDuration} min window`}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="action-row">
                    <button type="button" className="btn-secondary" onClick={() => setStep(isPickupOnly ? 1 : 2)}>
                      ← Back
                    </button>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={scheduleInfo.closed || !selectedSlotIsAvailable}
                      onClick={() => setStep(4)}
                    >
                      {isPickupOnly ? 'Continue to Contact Details →' : 'Continue to Guest Details →'}
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 4: Guest Form & Policy Validation (TC-015 to TC-021) */}
              {step === 4 && (
                <form onSubmit={handleBookingConfirm} noValidate>
                  <h3 className="font-serif" style={{ marginBottom: '16px', fontSize: '1.25rem' }}>
                    {isPickupOnly ? 'Review & Confirm Product Pick-up' : 'Review & Complete Reservation'}
                  </h3>

                  <div className="card-box">
                    <div className="card-box-header">{isPickupOnly ? 'Product Pick-up Summary' : 'Reservation Summary'}</div>
                    <p style={{ fontSize: '0.9rem', marginBottom: '6px' }}>
                      <strong>{isPickupOnly ? 'Products' : 'Services & products'}:</strong> {selectedServices.map(s => s.name).join(', ')}
                    </p>
                    <p style={{ fontSize: '0.9rem', marginBottom: '6px' }}>
                      <strong>{isPickupOnly ? 'Estimated total' : 'Combined Duration & Cost'}:</strong> {isPickupOnly
                        ? formatPriceEstimate(totalPrice, false)
                        : `${totalDuration} Mins (${formatPriceEstimate(totalPrice, hasConsultationService)})`}
                    </p>
                    {!isPickupOnly && (
                      <p style={{ fontSize: '0.9rem', marginBottom: '6px' }}>
                        <strong>Stylist:</strong> {selectedStylist.name}
                      </p>
                    )}
                    <p style={{ fontSize: '0.9rem' }}>
                      <strong>{isPickupOnly ? 'Pick-up Date & Time' : 'Time Window'}:</strong> {selectedDate} ({selectedSlotObj?.label})
                    </p>
                  </div>

                  <div className="card-box">
                    <div className="card-box-header">Guest Contact Details</div>
                    <div className="hp-field" aria-hidden="true">
                      <label htmlFor="website">Leave this field empty</label>
                      <input
                        type="text"
                        id="website"
                        name="website"
                        tabIndex={-1}
                        autoComplete="off"
                        value={honeypot}
                        onChange={(e) => setHoneypot(e.target.value)}
                      />
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="fullName">Full Name *</label>
                      <input
                        type="text"
                        id="fullName"
                        className="form-input"
                        placeholder="Jane Doe"
                        autoComplete="name"
                        value={guest.fullName}
                        onChange={(e) => updateGuestField('fullName', e.target.value)}
                        onBlur={() => markTouched('fullName')}
                        aria-invalid={Boolean(visibleFieldError('fullName'))}
                        aria-describedby={visibleFieldError('fullName') ? 'fullNameError' : undefined}
                        required
                      />
                      {visibleFieldError('fullName') && (
                        <p className="field-error" id="fullNameError" role="alert">{visibleFieldError('fullName')}</p>
                      )}
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="emailAddress">Email Address *</label>
                      <input
                        type="email"
                        id="emailAddress"
                        className="form-input"
                        placeholder="jane@example.com"
                        autoComplete="email"
                        inputMode="email"
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={254}
                        value={guest.email}
                        onChange={(e) => updateGuestField('email', e.target.value)}
                        onBlur={() => markTouched('email')}
                        aria-invalid={Boolean(visibleFieldError('email'))}
                        aria-describedby={visibleFieldError('email') ? 'emailError' : undefined}
                        required
                      />
                      {visibleFieldError('email') && (
                        <p className="field-error" id="emailError" role="alert">{visibleFieldError('email')}</p>
                      )}
                    </div>
                    <div className="form-field">
                      <label className="form-label" htmlFor="phoneNumber">Phone Number *</label>
                      <input
                        type="tel"
                        id="phoneNumber"
                        className="form-input"
                        placeholder="(212) 555-0199"
                        autoComplete="tel"
                        inputMode="tel"
                        maxLength={20}
                        value={guest.phone}
                        onChange={(e) => updateGuestField('phone', e.target.value)}
                        onBlur={() => markTouched('phone')}
                        aria-invalid={Boolean(visibleFieldError('phone'))}
                        aria-describedby={visibleFieldError('phone') ? 'phoneError' : 'phoneHint'}
                        required
                      />
                      {visibleFieldError('phone') ? (
                        <p className="field-error" id="phoneError" role="alert">{visibleFieldError('phone')}</p>
                      ) : (
                        <p className="field-hint" id="phoneHint">US numbers only, e.g. (212) 555-0199</p>
                      )}
                    </div>
                    <div className="form-field">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <label className="form-label" htmlFor="specialNotes">Special Requests / Hair Notes</label>
                        <span style={{ fontSize: '0.75rem', color: '#6b6560' }}>{guest.notes.length}/500</span>
                      </div>
                      <textarea
                        id="specialNotes"
                        className="form-textarea"
                        maxLength={500}
                        placeholder="Mention any hair goals, allergies, or special requests..."
                        value={guest.notes}
                        onChange={(e) => setGuest({ ...guest, notes: e.target.value })}
                      />
                    </div>
                  </div>

                  <div className="card-box">
                    <div className="card-box-header">Le Salon NYC Terms & Policies</div>
                    <p style={{ color: '#6b6560', fontSize: '0.85rem', marginBottom: '12px' }}>
                      No payment is collected through this website when you book. Service prices shown are estimates.
                    </p>
                    
                    <div className="policy-list">
                      <div className="policy-item">
                        <span>•</span>
                        <span><strong>24-Hour Cancellation Window:</strong> You can cancel online within 24 hours of making your booking using your reference code. After 24 hours, or to change your appointment, please call the salon at <a href="tel:2129496693">(212) 949-6693</a>.</span>
                      </div>
                      <div className="policy-item">
                        <span>•</span>
                        <span><strong>{isPickupOnly ? 'Pick-up Reminder' : 'Appointment Reminder'}:</strong> We will send one reminder email the day before your {isPickupOnly ? 'pick-up' : 'appointment'}.</span>
                      </div>
                      <div className="policy-item">
                        <span>•</span>
                        <span><strong>{isPickupOnly ? 'Pick-up Time' : 'Arrival Time'}:</strong> {isPickupOnly ? 'Please arrive at your selected pick-up time.' : 'Please arrive 10–15 minutes before your appointment.'}</span>
                      </div>
                      <div className="policy-item">
                        <span>•</span>
                        <span><strong>Exclusively Organic:</strong> We exclusively use certified organic, non-toxic hair products.</span>
                      </div>
                      <div className="policy-item">
                        <span>•</span>
                        <span><strong>Service Satisfaction:</strong> If you are not satisfied with the work, we will work with you to correct it. Refunds are not available.</span>
                      </div>
                      <div className="policy-item">
                        <span>•</span>
                        <span><strong>Payment Methods:</strong> We accept all payment methods except American Express.</span>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '16px' }}>
                      <input
                        type="checkbox"
                        id="policyCheck"
                        style={{ width: '20px', height: '20px', cursor: 'pointer' }}
                        checked={policyAccepted}
                        onChange={(e) => setPolicyAccepted(e.target.checked)}
                      />
                      <label htmlFor="policyCheck" style={{ fontSize: '0.85rem', cursor: 'pointer', color: '#1c1917' }}>
                        I agree to the <strong>Le Salon NYC Reservation Policies</strong>.
                      </label>
                    </div>
                  </div>

                  {validationError && (
                    <div className="status-alert alert-warning" style={{ color: '#b91c1c', background: '#fef2f2', borderColor: '#fecaca' }}>
                      {validationError}
                    </div>
                  )}

                  <div className="action-row">
                    <button type="button" className="btn-secondary" onClick={() => setStep(3)}>
                      ← Back
                    </button>
                    <button type="submit" disabled={isSubmitting} className="btn-primary">
                      {isSubmitting
                        ? isPickupOnly ? 'Confirming Pick-up...' : 'Confirming Reservation...'
                        : `${isPickupOnly ? 'Confirm Product Pick-up' : 'Confirm Reservation'} — ${formatPriceEstimate(totalPrice, hasConsultationService)}`}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )
        ) : (
          /* MANAGE / CANCEL TAB (TC-027) */
          <div className="card-box">
            <h3 className="font-serif" style={{ marginBottom: '8px', fontSize: '1.3rem' }}>Manage / Cancel Reservation</h3>
            <p style={{ fontSize: '0.85rem', color: '#6b6560', marginBottom: '20px' }}>
              Enter your Reference Code and Email address to cancel your booking or product pick-up. Online cancellation is available only within 24 hours of making your booking. After 24 hours have passed, please call the salon at <a href="tel:2129496693">(212) 949-6693</a> to cancel or change a service appointment.
            </p>

            {cancelFeedback && (
              <div className={`status-alert ${cancelFeedback.success ? 'alert-success' : 'alert-warning'}`}>
                {cancelFeedback.message}
              </div>
            )}

            <form onSubmit={handleCancelSearch}>
              <div className="form-field">
                <label className="form-label" htmlFor="cancelCode">Reference Code</label>
                <input
                  type="text"
                  id="cancelCode"
                  className="form-input"
                  placeholder="e.g. A1B2C3D4E5"
                  maxLength={10}
                  value={cancelCodeInput}
                  onChange={(e) => setCancelCodeInput(e.target.value)}
                  required
                />
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="cancelEmail">Registered Email</label>
                <input
                  type="email"
                  id="cancelEmail"
                  className="form-input"
                  placeholder="jane@example.com"
                  value={cancelEmailInput}
                  onChange={(e) => setCancelEmailInput(e.target.value)}
                  required
                />
              </div>

              <button type="submit" disabled={isCanceling} className="btn-danger" style={{ marginTop: '12px' }}>
                {isCanceling ? 'Canceling Reservation…' : 'Cancel Reservation'}
              </button>
            </form>
          </div>
        )}
      </main>
    </div>
  );
}