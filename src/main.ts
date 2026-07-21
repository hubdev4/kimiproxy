import * as dotenv from 'dotenv';

dotenv.config();

process.env.KIMIPROXY_BOOTSTRAP = 'true';

await import('./index.ts');
