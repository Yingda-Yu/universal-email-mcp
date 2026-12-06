// Post-build: create the dist/engine.js CLI entry shim.
import { writeFileSync } from 'node:fs';

const SHIM = `import { main } from './engine/main.js';\nvoid main();\n`;
writeFileSync(new URL('../dist/engine.js', import.meta.url), SHIM);
console.log('dist/engine.js written');
