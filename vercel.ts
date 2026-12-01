import { routes, type VercelConfig } from '@vercel/config/v1';

const key = process.env.CARTO_API_KEY?.trim();

const cspDirectives = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://server.arcgisonline.com",
  "font-src 'self' data:",
  "connect-src 'self' https://routing.openstreetmap.de https://overpass-api.de https://lz4.overpass-api.de https://maps.mail.ru https://overpass.private.coffee https://overpass.kumi.systems https://api.open-meteo.com https://photon.komoot.io https://postpass.geofabrik.de",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

export const config: VercelConfig = {
  framework: 'vite',
  buildCommand: 'npm run build',
  outputDirectory: 'dist',
  rewrites: [
    ...(key
      ? [
          routes.rewrite(
            '/tiles/carto/:style/:z/:x/:y',
            `https://basemaps.cartocdn.com/rastertiles/:style/:z/:x/:y.png?key=${key}`
          ),
        ]
      : []),
    routes.rewrite('/((?!tiles/).*)', '/index.html'),
  ],
  headers: [
    routes.header('/tiles/carto/(.*)', [
      { key: 'CDN-Cache-Control', value: 'public, max-age=86400' },
    ]),
    routes.header('/(.*)', [
      { key: 'Content-Security-Policy', value: cspDirectives },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)' },
      { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
    ]),
  ],
};
