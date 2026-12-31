import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FinanceWorkspace } from "@/components/home/finance-workspace";

const customers = [
  { id: "sample-1", name: "Atlas Makina" },
  { id: "sample-2", name: "Vega Endüstri" },
] as const;

const accounts = [
  {
    accountType: "bank" as const,
    bankName: "Örnek Banka",
    displayName: "Ana TL Hesabı",
    id: "60000000-0000-4000-8000-000000000001",
    status: "active" as const,
  },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    status: 200,
  });
}

describe("FinanceWorkspace", () => {
  it("keeps voided records in a closed archive with reasons and history, scoped by firm and source", async () => {
    const base = {
      customerId: "sample-1", customerName: "Atlas Makina", dueOn: "2026-10-05",
      totalAmount: "100", collectedAmount: "0", outstandingAmount: "0",
      projectId: null, projectName: null, projectShortCode: null, periodMonth: "2026-09",
      sourceType: "contract_month", status: "voided", recordState: "voided",
      voidReason: "Hatalı ücret", collections: [],
    };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes("customer-billing")) return jsonResponse({ expenses: [], reconciliations: [] });
      return jsonResponse({ receivables: [
        { ...base, id: "wrong-month", description: "Hatalı Eylül bedeli" },
        { ...base, id: "wrong-opening", description: "Hatalı devir", periodMonth: null, sourceType: "opening_balance", status: "open" },
        { ...base, id: "other-void", description: "Başka firmanın iptali", customerId: "sample-2", customerName: "Vega Endüstri" },
        { ...base, id: "paid-month", description: "Geçerli Eylül bedeli", recordState: "active", status: "paid", collectedAmount: "100", voidReason: null },
      ], summary: {} });
    }));
    const user = userEvent.setup();
    render(<FinanceWorkspace customers={customers} live />);
    await screen.findByText("Geçerli Eylül bedeli");
    expect(screen.queryByText("Hatalı Eylül bedeli")).not.toBeInTheDocument();
    expect(screen.queryByText("Hatalı devir")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Geçersiz kayıtlar (3)" })).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: "Geçersiz kayıtlar (3)" }));
    const archive = screen.getByRole("table", { name: "Geçersiz alacak kayıtları" });
    expect(within(archive).getByText("Hatalı Eylül bedeli")).toBeInTheDocument();
    expect(within(archive).getAllByText("Hatalı ücret")).toHaveLength(3);
    await user.click(within(archive).getAllByText("İşlemler")[0]);
    expect(within(archive).getAllByRole("button", { name: "İşlem geçmişi" })).not.toHaveLength(0);
    expect(within(archive).queryByRole("button", { name: "Geçersiz kıl" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Alacak türü" }), "contract_month");
    expect(within(archive).queryByText("Hatalı devir")).not.toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Alacak firma filtresi" }), "sample-1");
    await waitFor(() => expect(screen.getByRole("button", { name: "Geçersiz kayıtlar (1)" })).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByRole("table", { name: "Geçersiz alacak kayıtları" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Geçersiz kayıtlar (1)" }));
    expect(screen.queryByText("Başka firmanın iptali")).not.toBeInTheDocument();
    expect(screen.getByText("Hatalı Eylül bedeli")).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Alacak ve tahsilat kayıtları" })).queryByText("Hatalı Eylül bedeli")).not.toBeInTheDocument();
  });

  it("moves a newly voided month out of the working list and refreshes a replacement without claiming a duplicate was created", async () => {
    const record = {
      id: "wrong-month", customerId: "sample-1", customerName: "Atlas Makina",
      description: "Eylül bedeli", dueOn: "2026-10-05", periodMonth: "2026-09",
      projectName: null, projectShortCode: null, sourceType: "contract_month",
      status: "open", recordState: "active", totalAmount: "100", collectedAmount: "0",
      outstandingAmount: "100", version: 1,
    };
    let voided = false;
    let generated = false;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/lifecycle")) { voided = true; return jsonResponse({}); }
      if (url.endsWith("/generate")) {
        expect(JSON.parse(String(init?.body))).toEqual({ contractId: "contract-1", month: "2026-09" });
        const created = !generated; generated = true; return jsonResponse({ created });
      }
      if (url.endsWith("/contracts")) return jsonResponse({ contracts: [{ id: "contract-1", monthlyFeeAmount: "200", startsOn: "2026-09-01", endsOn: "2027-08-31", status: "active", projectId: null }] });
      return jsonResponse({ receivables: [
        { ...record, ...(voided ? { status: "voided", recordState: "voided", voidReason: "Hatalı ücret", outstandingAmount: "0" } : {}) },
        ...(generated ? [{ ...record, id: "correct-month", description: "Düzeltilmiş Eylül bedeli", totalAmount: "200", outstandingAmount: "200" }] : []),
      ], summary: {} });
    }));
    const user = userEvent.setup();
    render(<FinanceWorkspace customers={customers} live />);
    await screen.findByText("Eylül bedeli");
    await user.click(screen.getByText("İşlemler"));
    await user.click(screen.getByRole("button", { name: "Geçersiz kıl" }));
    await user.type(screen.getByLabelText("İşlem gerekçesi"), "Hatalı ücret");
    await user.click(screen.getByRole("button", { name: "Onayla" }));
    await screen.findByRole("button", { name: "Geçersiz kayıtlar (1)" });
    expect(screen.queryByText("Eylül bedeli")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tahsilat gir" })).toBeDisabled();
    for (const duplicate of [false, true]) {
      await user.click(screen.getByRole("button", { name: "Ayı oluştur" }));
      await user.selectOptions(screen.getByRole("combobox", { name: "Ay oluşturulacak müşteri" }), "sample-1");
      const contract = screen.getByRole("combobox", { name: "Aylık alacak sözleşmesi" });
      await waitFor(() => expect(contract).toBeEnabled());
      await user.selectOptions(contract, "contract-1");
      await user.clear(screen.getByLabelText("Hizmet ayı"));
      await user.type(screen.getByLabelText("Hizmet ayı"), "2026-09");
      await user.click(screen.getByRole("button", { name: "Alacağı oluştur" }));
      await screen.findByText(duplicate ? "Bu sözleşmenin seçilen ayına ait geçerli bir alacak zaten mevcut." : "Kayıt tamamlandı; alacak tablosu güncellendi.");
    }
    expect(within(screen.getByRole("table", { name: "Alacak ve tahsilat kayıtları" })).getAllByRole("row")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Geçersiz kayıtlar (1)" }));
    expect(within(screen.getByRole("table", { name: "Geçersiz alacak kayıtları" })).getByText("Hatalı ücret")).toBeInTheDocument();
  });

  it("shows only the selected firm's records and restricts new past debts to that firm", async () => {
    const user = userEvent.setup();
    render(<FinanceWorkspace customers={customers} live={false} />);
    await user.selectOptions(screen.getByRole("combobox", { name: "Alacak firma filtresi" }), "sample-2");
    const ledger = screen.getByRole("table", { name: "Alacak ve tahsilat kayıtları" });
    expect(within(ledger).queryByText("Atlas Makina")).not.toBeInTheDocument();
    expect(within(ledger).getByText("Vega Endüstri")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Vega Endüstri cari hesabı" })).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Alacak türü" }), "opening_balance");
    expect(within(ledger).queryByText("Vega Endüstri")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Geçmiş alacak ekle" }));
    const customerSelect = screen.getByRole("combobox", { name: "Müşteri" });
    expect(customerSelect).toHaveValue("sample-2");
    expect(within(customerSelect).queryByRole("option", { name: "Atlas Makina" })).not.toBeInTheDocument();
  });

  it("opens the firm from a customer link and hides its old rows while switching firms", async () => {
    let resolveFirst: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn<typeof fetch>(() => new Promise((resolve) => { resolveFirst = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<FinanceWorkspace customers={customers} initialCustomerId="sample-1" live />);
    expect(fetchMock).toHaveBeenCalledWith("/api/finance/receivables?customerId=sample-1", expect.anything());
    resolveFirst(jsonResponse({ receivables: [{ customerId: "sample-1", customerName: "Atlas Makina", id: "r1", description: "Eski firma kaydı", dueOn: "2026-09-01", totalAmount: "100", collectedAmount: "0", outstandingAmount: "100", sourceType: "opening_balance", status: "open", projectName: null, projectShortCode: null, periodMonth: null }], summary: {} }));
    await screen.findByText("Eski firma kaydı");
    await user.selectOptions(screen.getByRole("combobox", { name: "Alacak firma filtresi" }), "sample-2");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/finance/receivables?customerId=sample-2", expect.anything());
    expect(screen.queryByText("Eski firma kaydı")).not.toBeInTheDocument();
  });
  it("shows the receivable summary, ledger and three focused actions", async () => {
    const user = userEvent.setup();
    render(<FinanceWorkspace customers={customers} live={false} />);

    const summary = screen.getByRole("region", { name: "Alacak özeti" });
    for (const label of [
      "Toplam açık",
      "Geciken",
      "Bu ay beklenen",
      "Bu ay tahsil edilen",
    ]) {
      expect(within(summary).getByText(label)).toBeInTheDocument();
    }

    const ledger = screen.getByRole("table", {
      name: "Alacak ve tahsilat kayıtları",
    });
    expect(within(ledger).getAllByRole("row")).toHaveLength(4);
    expect(within(ledger).getByText("Atlas Makina")).toBeInTheDocument();
    expect(within(ledger).getByText("Kısmi tahsilat")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Ayı oluştur" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Geçmiş alacak ekle" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tahsilat gir" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Geçmiş alacak ekle" }));
    expect(
      screen.getByRole("heading", { name: "Geçmiş alacak ekle" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Net tutar")).toBeInTheDocument();
    expect(screen.getByLabelText("KDV tutarı")).toHaveValue(0);
  });

  it("explains that a generated receivable is due in the month after service", async () => {
    const user = userEvent.setup();
    render(<FinanceWorkspace customers={customers} live={false} />);

    await user.click(screen.getByRole("button", { name: "Ayı oluştur" }));

    expect(screen.getByLabelText("Hizmet ayı")).toBeInTheDocument();
    expect(
      screen.getByText(/vade, sözleşmedeki ödeme gününe göre izleyen ayda oluşur/u),
    ).toBeInTheDocument();
  });

  it("does not present sample money while live records are loading", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));

    render(<FinanceWorkspace customers={[]} live />);

    expect(screen.getByText("Alacak kayıtları yükleniyor…")).toBeInTheDocument();
    expect(screen.queryByText("Atlas Makina")).not.toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Tahsilat gir" })).toBeDisabled();
  });

  it("reuses the same client operation key when an opening-balance retry follows a network failure", async () => {
    const operationKey = "40000000-0000-4000-8000-000000000001";
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(operationKey);
    const postBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          if (postBodies.length === 1) throw new TypeError("network lost");
        }
        return {
          json: async () => ({ receivables: [], summary: {} }),
          ok: true,
        };
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<FinanceWorkspace customers={customers} live />);
    await screen.findByText(
      "Henüz alacak kaydı yok. Ayı oluşturarak veya geçmiş alacak ekleyerek başlayın.",
    );
    await user.click(screen.getByRole("button", { name: "Geçmiş alacak ekle" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Müşteri" }), "sample-1");
    await user.type(screen.getByLabelText("Net tutar"), "100");
    const submit = screen.getByRole("button", { name: "Geçmiş alacağı kaydet" });

    await user.click(submit);
    await screen.findByText(
      "İşlem tamamlanamadı. Bağlantıyı kontrol edip yeniden deneyin.",
    );
    await user.click(submit);
    await screen.findByText("Kayıt tamamlandı; alacak tablosu güncellendi.");

    await waitFor(() => expect(postBodies).toHaveLength(2));
    expect(postBodies[0]?.clientOperationKey).toBe(operationKey);
    expect(postBodies[1]?.clientOperationKey).toBe(operationKey);
  });

  it("posts the selected destination account with a collection", async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const receivablePayload = {
      receivables: [{
        collectedAmount: "0.0000",
        collections: [],
        contractId: null,
        createdAtUtc: "2026-09-01T08:00:00.000Z",
        customerId: "sample-1",
        customerName: "Atlas Makina",
        description: "Eylül danışmanlığı",
        dueOn: "2026-09-10",
        id: "30000000-0000-4000-8000-000000000001",
        netAmount: "1000.0000",
        outstandingAmount: "1000.0000",
        periodMonth: "2026-09",
        projectId: null,
        projectName: null,
        projectShortCode: null,
        recordState: "active",
        sourceType: "opening_balance",
        status: "open",
        totalAmount: "1000.0000",
        vatAmount: "0.0000",
        version: 1,
      }],
      summary: {
        collectedThisMonth: "0.0000",
        dueThisMonth: "1000.0000",
        overdue: "0.0000",
        outstanding: "1000.0000",
      },
    };
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        postedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return jsonResponse({ created: true });
      }
      return jsonResponse(receivablePayload);
    }));
    const user = userEvent.setup();

    render(
      <FinanceWorkspace accounts={accounts} customers={customers} live />,
    );
    const collectionButton = await screen.findByRole("button", {
      name: "Tahsilat gir",
    });
    await waitFor(() => expect(collectionButton).toBeEnabled());
    await user.click(collectionButton);
    await user.selectOptions(
      screen.getByLabelText("Alacak kaydı"),
      "30000000-0000-4000-8000-000000000001",
    );
    await user.type(screen.getByLabelText("Tahsil edilen tutar"), "250");
    await user.selectOptions(
      screen.getByLabelText("Tahsilatın geldiği kasa / banka hesabı"),
      accounts[0].id,
    );
    await user.click(screen.getByRole("button", { name: "Tahsilatı işle" }));

    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]).toMatchObject({
      amount: "250",
      receivableId: "30000000-0000-4000-8000-000000000001",
      targetAccountId: accounts[0].id,
    });
  });

  it("offers collection reversal only for an unreversed original movement", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => jsonResponse({
        receivables: [{
          collectedAmount: "300.0000",
          collections: [
            {
              amount: "100.0000",
              collectedOn: "2026-09-01",
              entryType: "collection",
              id: "collection-open",
              reasonSummary: null,
              receivableId: "receivable-1",
              reversalOfId: null,
              reversed: false,
            },
            {
              amount: "100.0000",
              collectedOn: "2026-09-02",
              entryType: "collection",
              id: "collection-reversed",
              reasonSummary: null,
              receivableId: "receivable-1",
              reversalOfId: null,
              reversed: true,
            },
            {
              amount: "-100.0000",
              collectedOn: "2026-09-03",
              entryType: "reversal",
              id: "reversal-1",
              reasonSummary: "Mükerrer tahsilat",
              receivableId: "receivable-1",
              reversalOfId: "collection-reversed",
              reversed: false,
            },
          ],
          contractId: null,
          createdAtUtc: "2026-09-01T08:00:00.000Z",
          customerId: "sample-1",
          customerName: "Atlas Makina",
          description: "Eylül danışmanlığı",
          dueOn: "2026-09-10",
          id: "receivable-1",
          netAmount: "1000.0000",
          outstandingAmount: "700.0000",
          periodMonth: "2026-09",
          projectId: null,
          projectName: null,
          projectShortCode: null,
          recordState: "active",
          sourceType: "opening_balance",
          status: "partial",
          totalAmount: "1000.0000",
          vatAmount: "0.0000",
          version: 2,
        }],
        summary: {
          collectedThisMonth: "300.0000",
          dueThisMonth: "1000.0000",
          overdue: "0.0000",
          outstanding: "700.0000",
        },
      })),
    );

    render(<FinanceWorkspace customers={customers} live />);

    expect(await screen.findAllByText("Tahsilatı ters kaydet")).toHaveLength(1);
  });
});
