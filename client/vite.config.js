import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const useHttps = env.VITE_HTTPS === 'true';
  const proxyTarget = env.VITE_SERVER_URL || 'http://localhost:3001';

  return {
    plugins: [
      react(),
      tailwindcss(),
      useHttps && basicSsl(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['favicon.svg', 'icons/apple-touch-icon.png'],
        manifest: {
          name: 'P2P Share',
          short_name: 'P2P Share',
          description: 'Send files and clipboard between your devices, directly and privately.',
          theme_color: '#ffffff',
          background_color: '#ffffff',
          display: 'standalone',
          start_url: '/',
          icons: [
            { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
            { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        // Never let the service worker cache signaling traffic.
        workbox: { navigateFallbackDenylist: [/^\/socket\.io/, /^\/healthz/] },
      }),
    ].filter(Boolean),
    build: { sourcemap: false },
    server: {
      port: 5173,
      proxy: {
        '/socket.io': { target: proxyTarget, ws: true, changeOrigin: true },
        '/healthz': { target: proxyTarget, changeOrigin: true },
        '/api': { target: proxyTarget, changeOrigin: true },
      },
    },
  };
});
