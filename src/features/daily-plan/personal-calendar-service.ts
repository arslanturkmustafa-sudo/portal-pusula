import "server-only";

import type { Pool } from "mysql2/promise";
import { z } from "zod";

import { withUtcConsistentRead } from "@/platform/jobs/mysql-transaction";

import { listPersonalCalendarVisits } from "./personal-calendar-repository";
import { dailyAgendaRange } from "./service";
import {
  dailyPlanCustomerIdSchema, dailyPlanDateSchema, dailyPlanLocationLabelSchema, dailyPlanViewSchema,
} from "./validation";

export const personalCalendarQuerySchema = z.object({
  date: dailyPlanDateSchema,
  view: dailyPlanViewSchema.default("day"),
  customerId: dailyPlanCustomerIdSchema.optional(),
  location: dailyPlanLocationLabelSchema.optional(),
}).strict();

export type PersonalCalendarQuery = z.infer<typeof personalCalendarQuerySchema>;

export async function getPersonalCalendarVisits(pool: Pool, input: PersonalCalendarQuery) {
  const validated = personalCalendarQuerySchema.parse(input);
  const { range } = dailyAgendaRange(validated.date, validated.view);
  return withUtcConsistentRead(pool, (connection) =>
    listPersonalCalendarVisits(connection, range, validated.customerId, validated.location));
}
