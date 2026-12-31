import "server-only";

import { parseGoogleCalendarEnvironment } from "./google-calendar-env.schema";

export function getGoogleCalendarEnvironment() {
  return parseGoogleCalendarEnvironment(process.env);
}
