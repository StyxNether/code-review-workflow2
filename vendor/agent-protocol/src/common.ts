import { z } from 'zod';

/** ISO-8601 timestamp string (UTC `Z` or explicit offset). */
export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
