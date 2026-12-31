export type GoogleCalendarEnvironment = Readonly<{ enabled: false }> | Readonly<{
  enabled: true;
  calendarId: string;
  serviceAccountEmail: string;
  privateKey: string;
  privateKeyId?: string;
  configurationId: string;
}>;

export type GoogleCalendarReminder = Readonly<{ method: "popup"; minutes: number }>;

export type GoogleCalendarEventBody = Readonly<{
  summary: string;
  description: string;
  location: string;
  start: Readonly<{ dateTime: string; timeZone: "Europe/Istanbul" }>;
  end: Readonly<{ dateTime: string; timeZone: "Europe/Istanbul" }>;
  visibility: "private";
  status: "confirmed";
  transparency: "opaque";
  reminders: Readonly<{ useDefault: false; overrides: readonly GoogleCalendarReminder[] }>;
  extendedProperties: Readonly<{ private: Readonly<Record<string, string>> }>;
}>;

export type GoogleCalendarEvent = Readonly<{
  id: string;
  etag: string;
  iCalUID?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  visibility?: string;
  transparency?: string;
  recurrence?: readonly string[];
  recurringEventId?: string;
  start?: Readonly<{ dateTime?: string; date?: string; timeZone?: string }>;
  end?: Readonly<{ dateTime?: string; date?: string; timeZone?: string }>;
  reminders?: Readonly<{
    useDefault?: boolean;
    overrides?: readonly Readonly<{ method: string; minutes: number }>[];
  }>;
  extendedProperties?: Readonly<{ private?: Readonly<Record<string, string>> }>;
}>;

export type GoogleCalendarClient = Readonly<{
  /** Returns the complete, bounded active-event listing, or throws. Never a partial listing. */
  listEvents(signal?: AbortSignal): Promise<readonly GoogleCalendarEvent[]>;
  insertEvent(id: string, body: GoogleCalendarEventBody, signal?: AbortSignal): Promise<GoogleCalendarEvent>;
  updateEvent(id: string, body: GoogleCalendarEventBody, etag: string, signal?: AbortSignal): Promise<GoogleCalendarEvent>;
  deleteEvent(id: string, etag: string, signal?: AbortSignal): Promise<void>;
}>;
