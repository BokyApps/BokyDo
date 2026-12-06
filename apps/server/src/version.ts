import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

const envVersion = process.env.BOKYDO_VERSION?.trim().replace(/^v(?=\d)/, '');

export const VERSION: string = envVersion || pkg.version;
