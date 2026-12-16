function getServiceSelection(serviceIds, catalog) {
  if (!Array.isArray(serviceIds) || serviceIds.length === 0 || serviceIds.length > catalog.length) {
    return null;
  }
  if (serviceIds.some((id) => !Number.isInteger(id)) || new Set(serviceIds).size !== serviceIds.length) {
    return null;
  }
  const services = serviceIds.map((id) => catalog.find((service) => service.id === id));
  if (services.some((service) => !service)) return null;
  const timedServices = services.filter((service) => !service.isProduct);
  return {
    services,
    duration: timedServices.reduce((total, service) => total + service.duration, 0),
    price: services.reduce((total, service) => total + (service.price || 0), 0),
    consultationRequired: timedServices.some((service) => service.price === null),
    names: services.map((service) => service.name),
    isPickup: timedServices.length === 0,
  };
}

module.exports = { getServiceSelection };
