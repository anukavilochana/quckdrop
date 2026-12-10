const DEVICE_CREDENTIAL_KEY = 'p2p-share-device-credential';
const LINKED_DEVICES_KEY = 'p2p-share-linked-devices';

export function getDeviceCredential() {
  const value = localStorage.getItem(DEVICE_CREDENTIAL_KEY);
  if (!value) return null;
  const credential = JSON.parse(value);
  if (typeof credential.deviceId !== 'string' || typeof credential.deviceSecret !== 'string') {
    throw new Error('Saved device credentials are invalid. Remove them and pair this device again.');
  }
  return credential;
}

export function saveDeviceCredential(credential) {
  localStorage.setItem(DEVICE_CREDENTIAL_KEY, JSON.stringify(credential));
}

export function getLinkedDevices() {
  const value = localStorage.getItem(LINKED_DEVICES_KEY);
  if (!value) return [];
  const devices = JSON.parse(value);
  if (!Array.isArray(devices)) throw new Error('Saved linked-device data is invalid.');
  return devices;
}

export function saveLinkedDevice(device) {
  const devices = getLinkedDevices();
  const index = devices.findIndex((item) => item.linkId === device.linkId);
  if (index === -1) devices.unshift(device);
  else devices[index] = { ...devices[index], ...device };
  localStorage.setItem(LINKED_DEVICES_KEY, JSON.stringify(devices));
  return devices;
}

export function updateLinkedDevice(linkId, updates) {
  const devices = getLinkedDevices().map((device) => (
    device.linkId === linkId ? { ...device, ...updates } : device
  ));
  localStorage.setItem(LINKED_DEVICES_KEY, JSON.stringify(devices));
  return devices;
}

export function removeLinkedDevice(linkId) {
  const devices = getLinkedDevices().filter((device) => device.linkId !== linkId);
  localStorage.setItem(LINKED_DEVICES_KEY, JSON.stringify(devices));
  return devices;
}

export function getLocalDeviceInfo() {
  const userAgent = navigator.userAgent;
  const browser = /Edg\//.test(userAgent) ? 'Microsoft Edge'
    : /Firefox\//.test(userAgent) ? 'Firefox'
      : /CriOS|Chrome\//.test(userAgent) ? 'Chrome'
        : /Safari\//.test(userAgent) ? 'Safari'
          : 'Browser';
  const platform = /Android/.test(userAgent) ? 'Android'
    : /iPhone|iPad|iPod/.test(userAgent) ? 'iOS'
      : /Windows/.test(userAgent) ? 'Windows'
        : /Mac OS/.test(userAgent) ? 'macOS'
          : /Linux/.test(userAgent) ? 'Linux'
            : 'Device';
  return { browser, platform, name: `${platform} · ${browser}` };
}
