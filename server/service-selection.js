function getServiceSelection(serviceIds, catalog) {
  if (!Array.isArray(serviceIds) || serviceIds.length === 0 || serviceIds.length > catalog.length) {
    return null;
  }
  if (serviceIds.some((id) => !Number.isInteger(id)) || new Set(serviceIds).size !== serviceIds.length) {
    return null;
  }
  const services = serviceIds.map((id) => catalog.find((service) => service.id === id));
  if (services.some((service) => !service) || !services.some((service) => !service.isAddOn)) {
    return null;
  }
  return {
    services,
    duration: services.reduce((total, service) => total + (service.isAddOn ? 0 : service.duration), 0),
    price: services.reduce((total, service) => total + (service.price || 0), 0),
    consultationRequired: services.some((service) => service.price === null),
    names: services.map((service) => service.name),
  };
}

module.exports = { getServiceSelection };
