import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    // Web works offline too (app shell cached); desktop/mobile are the primary offline targets.
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      manifest: {
        name: 'Daily Dost',
        short_name: 'Daily Dost',
        description: 'Offline-first CRM for sales teams',
        start_url: '/',
        scope: '/',
        theme_color: '#562C4D',
        background_color: '#F4F0EB',
        display: 'standalone',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webmanifest}'],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/v1\//, /^\/docs(?:\/|$)/, /^\/health(?:\/|$)/, /^\/metrics(?:\/|$)/],
      },
    }),
  ],
  server: { port: 5173, strictPort: true },
  clearScreen: false, // keeps Tauri's logs visible
});
