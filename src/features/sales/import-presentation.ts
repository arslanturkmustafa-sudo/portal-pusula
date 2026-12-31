import type { SalesData } from "./model";
import { importedInteractionDay } from "./interaction-date";

// Legacy import notes included research evidence. Keep the operational note,
// but do not send source links, address derivation or workbook metadata to UI.
export function importedOperationalNote(value: string): string {
  return value.split(/(?:^|\r?\n)(?:Adres dayanağı|Kaynaklar|Kaynak|Belge\s*\/\s*Sürüm)\s*:/iu)[0]
    .replace(/^Excel gönderim aşaması:/u, "Gönderim aşaması:")
    .replace(/^Excel’de gönderildi olarak kayıtlı\./u, "Gönderildi olarak kayıtlı.")
    .trim();
}

export function presentImportedSalesData(data: SalesData): SalesData {
  const imported = new Set(data.firms.filter((firm) => /^OPTI_ADAY_\d{3}$/u.test(firm.shortCode)).map((firm) => firm.customerId));
  return {
    ...data,
    firms: data.firms.map((firm) => imported.has(firm.customerId) ? { ...firm, source: "", rationale: importedOperationalNote(firm.rationale) } : firm),
    contacts: data.contacts.map((contact) => imported.has(contact.customerId) ? { ...contact, source: "" } : contact),
    opportunities: data.opportunities.map((opportunity) => imported.has(opportunity.customerId) ? { ...opportunity, note: importedOperationalNote(opportunity.note) } : opportunity),
    interactions: data.interactions.map((interaction) => {
      if (!imported.has(interaction.customerId)) return interaction;
      const day = importedInteractionDay(interaction);
      const importReference = /^(?:Excel: OptiPusula_Musteri_Takibi\.xlsx \||@calendar-day:)/u.test(interaction.documentRef);
      return { ...interaction, summary: importedOperationalNote(interaction.summary),
        subject: interaction.subject.replace(/^Excel’den aktarılan /u, ""),
        documentRef: importReference ? (day ? `@calendar-day:${day}` : "") : interaction.documentRef };
    }),
  };
}
