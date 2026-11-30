import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const cartoKey = (env.CARTO_API_KEY || process.env.CARTO_API_KEY || '').trim();

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    define: {
      __CARTO_PROXY_ENABLED__: JSON.stringify(Boolean(cartoKey)),
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: cartoKey
        ? {
            '/tiles/carto': {
              target: 'https://basemaps.cartocdn.com',
              changeOrigin: true,
              rewrite: (p) =>
                p.replace(
                  /^\/tiles\/carto\/([^/]+)\/(\d+)\/(\d+)\/(\d+).*$/,
                  `/rastertiles/$1/$2/$3/$4.png?key=${cartoKey}`
                ),
            },
          }
        : undefined,
    },
    build: {
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom'],
            'vendor-leaflet': ['leaflet'],
            'vendor-recharts': ['recharts'],
          },
        },
      },
    },
  };
});
