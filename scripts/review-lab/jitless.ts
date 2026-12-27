import { z } from 'zod';

// Configure Zod before importing the shared schema. Its object constructors
// probe dynamic code support immediately, even if parsing happens later.
if (typeof window !== 'undefined') z.config({ jitless: true });
