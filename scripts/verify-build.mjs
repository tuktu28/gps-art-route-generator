import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const distDir = path.resolve(process.cwd(), 'dist');
const secretKey = (process.env.CARTO_API_KEY || '').trim();

const forbiddenPatterns = [
  'VITE_CARTO_API_KEY',
  'api_key=',
  'router.project-osrm.org',
  'nominatim.openstreetmap.org',
  ...(secretKey && secretKey.length >= 8 ? [secretKey] : []),
];

function walkFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (full.includes(`${path.sep}assets${path.sep}aistudio`)) continue;
    if (statSync(full).isDirectory()) {
      results.push(...walkFiles(full));
    } else if (/\.(js|css|html|json|txt)$/i.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

const files = walkFiles(distDir);
for (const file of files) {
  const content = readFileSync(file, 'utf8');
  for (const pattern of forbiddenPatterns) {
    if (content.includes(pattern)) {
      console.error(`Build verification failed: forbidden string "${pattern}" found in ${file}`);
      process.exit(1);
    }
  }
}

console.log(`Build verification passed (${files.length} dist files scanned).`);
