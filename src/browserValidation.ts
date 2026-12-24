import { config } from 'zod';

// Load before App creates any schemas. A strict script-src rejects Zod's
// Function probe even though the library catches the error and falls back.
config({ jitless: true });
