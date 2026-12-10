export function getServerUrl() {
  const configuredUrl = import.meta.env.VITE_SERVER_URL?.trim();
  if (!configuredUrl) {
    if (import.meta.env.DEV) return '';
    throw new Error('VITE_SERVER_URL must be set to the HTTPS backend URL for production.');
  }

  let url;
  try {
    url = new URL(configuredUrl);
  } catch {
    throw new Error('VITE_SERVER_URL must be a valid backend URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || url.username
    || url.password
    || url.pathname !== '/'
    || url.search
    || url.hash
    || (import.meta.env.PROD && url.protocol !== 'https:')) {
    throw new Error('VITE_SERVER_URL must be a backend origin, using HTTPS in production.');
  }
  return url.origin;
}
