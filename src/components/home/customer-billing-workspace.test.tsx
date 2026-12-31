import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CustomerBillingWorkspace } from "./customer-billing-workspace";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const id = "10000000-0000-4000-8000-000000000001";
const payload = { canWrite: true, canReadCalendar: true, expenses: [], reconciliations: [], preview: { customerName: "Argede", month: "2026-10", includeService: true, lines: [{ id: "service", kind: "service", description: "October service", date: "2026-10-01", documentNumber: "", netAmount: "100", vatAmount: "20", totalAmount: "120" }], netAmount: "100", vatAmount: "20", totalAmount: "120" } };
it("builds scoped calendar links and saves a reconciliation for the selected firm", async () => {
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) => new Response(JSON.stringify(init?.method === "POST" ? { status: "ok" } : payload), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  render(<CustomerBillingWorkspace customerId={id} customerName="Argede" />);
  const user = userEvent.setup();
  const link = await screen.findByRole("link", { name: "Aylık ziyaret programı / PDF" });
  expect(link.getAttribute("href")).toContain(`customerId=${id}`);
  await user.click(screen.getByRole("button", { name: "Mutabakat formu oluştur" }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(JSON.parse(call[1]!.body as string)).toMatchObject({ action: "reconcile", customerId: id, includeService: true });
});
it("lets the user show collections while allowing a prior-balance-only form", async () => {
  const account = { asOfUtc: "2026-10-08T11:00:00.000Z", totalAmount: "1500", collectedAmount: "700", outstandingAmount: "800", receivables: [
    { id: "past", description: "Remaining prior balance", periodMonth: null, dueOn: "2026-08-01", projectName: null, totalAmount: "1000", collectedAmount: "200", outstandingAmount: "800" },
    { id: "paid", description: "Fully paid claim", periodMonth: "2026-09", dueOn: "2026-09-01", projectName: null, totalAmount: "500", collectedAmount: "500", outstandingAmount: "0" },
  ] };
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) => new Response(JSON.stringify(init?.method === "POST" ? { status: "ok" } : { ...payload, preview: { ...payload.preview, lines: [], totalAmount: "0", account } }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  render(<CustomerBillingWorkspace customerId={id} customerName="Argede" />);
  const user = userEvent.setup();
  await screen.findByText("Remaining prior balance");
  const toggle = screen.getByRole("checkbox", { name: "Tahsilatları formda göster" });
  expect(toggle).not.toBeChecked();
  expect(screen.queryByText("Fully paid claim")).toBeNull();
  expect(screen.getByText("Mutabakata esas kalan toplam: 800,00 TL")).toBeInTheDocument();
  await user.click(toggle);
  expect(screen.getByText("Fully paid claim")).toBeInTheDocument();
  expect(screen.getByText("Mutabakata esas kalan toplam: 800,00 TL")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Mutabakat formu oluştur" }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
  expect(JSON.parse(call[1]!.body as string)).toMatchObject({ customerId: id, includeCollections: true });
});
it("hides mutation controls for readers and resets the visible firm on switching", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ...payload, canWrite: false }), { status: 200 })));
  const { rerender } = render(<CustomerBillingWorkspace customerId={id} customerName="Argede" />);
  await screen.findByText("October service");
  expect(screen.queryByRole("button", { name: "Masrafı kaydet" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Mutabakat formu oluştur" })).toBeNull();
  rerender(<CustomerBillingWorkspace customerId="20000000-0000-4000-8000-000000000001" customerName="Other" />);
  expect(screen.queryByText("October service")).toBeNull();
});
