import { cpSync, existsSync, mkdirSync, rmSync } from 'fs';
import { resolve } from 'path';

const src = resolve('dist-safari');
const dst = resolve('safari/Nomada/Shared (Extension)/Resources');

if (!existsSync(src)) {
  console.error('dist-safari/ not found. Run `npm run build:safari:web` first.');
  process.exit(1);
}

rmSync(dst, { recursive: true, force: true });
mkdirSync(dst, { recursive: true });
cpSync(src, dst, { recursive: true });
console.log(`Synced ${src} -> ${dst}`);
