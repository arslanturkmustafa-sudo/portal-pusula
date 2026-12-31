import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HomeScreen } from "@/components/home/home-screen";

function istanbulToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "Europe/Istanbul",
    year: "numeric",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("HomeScreen", () => {
  it("renders the focused customer workspace without unrelated modules", () => {
    render(<HomeScreen />);

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName("Müşteriler");
    expect(screen.getByRole("button", { name: "Müşteri ekle" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Müşteri ara" })).toBeInTheDocument();

    expect(screen.getByRole("region", { name: "Müşteri kayıtları" })).toBeInTheDocument();

    const table = screen.getByRole("table", { name: "Müşteri kayıtları" });
    expect(within(table).getAllByRole("row")).toHaveLength(6);
    expect(within(table).getByText("Atlas Makina")).toBeInTheDocument();
    expect(within(table).getByText("İzleyen ayın 5. günü")).toBeInTheDocument();
    expect(within(table).getAllByText("Gecikti")).toHaveLength(2);

    expect(screen.queryByText("Yerel tasarım önizlemesi")).not.toBeInTheDocument();
    expect(screen.queryByText(/İşlerinizi tek bir yerde/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Hesabım" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Bugünün planı" })).not.toBeInTheDocument();
  });

  it("never presents sample customers as live records while data is loading", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));

    render(<HomeScreen live />);

    expect(screen.getByText("Müşteri kayıtları yükleniyor…")).toBeInTheDocument();
    expect(screen.queryByText("Atlas Makina")).not.toBeInTheDocument();
    expect(screen.getByText("Henüz müşteri kaydı yok. İlk müşteriyi ekleyerek başlayın.")).toBeInTheDocument();
  });

  it("opens date-based contract and monthly visit planning from a customer row", async () => {
    const user = userEvent.setup();
    render(<HomeScreen />);

    await user.click(screen.getByRole("button", { name: /Atlas Makina/, expanded: false }));

    expect(
      screen.getByRole("region", { name: "Atlas Makina" }),
    ).toBeInTheDocument();
    const startsOn = screen.getByLabelText("Başlangıç") as HTMLInputElement;
    const endsOn = screen.getByLabelText("Bitiş") as HTMLInputElement;
    expect(startsOn.value).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(endsOn.value).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(endsOn.value > startsOn.value).toBe(true);
    expect(screen.getByText("₺60.000,00")).toBeInTheDocument();
    expect(screen.queryByLabelText(/haftalık gün/iu)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/ziyaret adedi/iu)).not.toBeInTheDocument();
    expect(screen.getByText("Önce sözleşmeyi kaydedin.")).toBeInTheDocument();
  });

  it("opens a focused detail view, keeps list filters and switches customers in the current section", async () => {
    const user = userEvent.setup();
    render(<HomeScreen />);
    const search = screen.getByRole("searchbox", { name: "Müşteri ara" });
    await user.type(search, "Atlas");
    await user.click(screen.getByRole("button", { name: /Atlas Makina/u, expanded: false }));
    expect(screen.queryByRole("table", { name: "Müşteri kayıtları" })).not.toBeInTheDocument();
    expect(document.getElementById("customer-detail")).toHaveFocus();
    expect(screen.getByRole("tab", { name: "Genel bilgiler" })).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("button", { name: "Müşteri listesine dön" }));
    expect(search).toHaveValue("Atlas");
    expect(screen.getByRole("button", { name: /Atlas Makina/u, expanded: false })).toHaveFocus();
    await user.clear(search);
    await user.click(screen.getByRole("button", { name: /Atlas Makina/u, expanded: false }));
    await user.click(screen.getByRole("tab", { name: "Ziyaret planı" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Müşteri değiştir" }), "sample-2");
    expect(screen.getByRole("heading", { name: "Vega Endüstri" })).toBeInTheDocument();
    expect(screen.getByRole("tabpanel", { name: "Ziyaret planı" })).toBeVisible();
    expect(screen.queryByRole("tabpanel", { name: "Genel bilgiler" })).not.toBeInTheDocument();
  });

  it("keeps the chosen year when returning and shows a renewal in both applicable years", async () => {
    const project = { id: "project", displayName: "Danışmanlık", shortCode: "DAN", status: "active" };
    const customer = {
      id: "firma", displayName: "Örnek Firma", shortCode: "ORNEK", status: "active",
      email: null, phone: null, contactNote: null, projects: [project],
      overview: { contractYears: ["2026"], nextVisitOn: null },
    };
    const original = {
      id: "first", customerId: customer.id, projectId: project.id, status: "active",
      startsOn: "2026-01-01", endsOn: "2026-12-31", monthlyFeeAmount: "50000",
      currency: "TRY", paymentDay: 5, vatMode: "exempt", vatRate: "0", internalNote: null,
    };
    const contracts = [original];
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "/api/customers?relationship=customer") return Response.json({ customers: [customer] });
      if (url === "/api/projects") return Response.json({ projects: [project] });
      if (url === "/api/finance/receivables") {
        return Response.json({ receivables: [], summary: { outstanding: "0", overdue: "0" } });
      }
      if (url.includes("/month-plans/")) return Response.json({ monthPlan: { visits: [] } });
      if (url === "/api/customers/firma/contracts") {
        if (init?.method === "POST") {
          const renewal = { ...original, ...JSON.parse(String(init.body)), id: "renewal" };
          contracts.push(renewal);
          return Response.json({ contract: renewal }, { status: 201 });
        }
        return Response.json({ contracts });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const user = userEvent.setup();
    render(<HomeScreen live />);
    const year = screen.getByRole("combobox", { name: "Sözleşme yılı" });
    expect(await screen.findByText(/2027 yılında geçerli sözleşmesi olan müşteri yok/)).toBeVisible();
    await user.selectOptions(year, "2026");
    await user.click(screen.getByRole("button", { name: /Örnek Firma/, expanded: false }));
    await user.click(await screen.findByRole("button", { name: "+ Yeni dönem ekle" }));
    await user.click(screen.getByRole("button", { name: "Yeni dönemi kaydet" }));
    await screen.findByRole("button", { name: /2027-01-01/, pressed: true });
    await user.click(screen.getByRole("button", { name: "Müşteri listesine dön" }));
    expect(year).toHaveValue("2026");
    expect(screen.getByText("Örnek Firma")).toBeVisible();
    await user.selectOptions(year, "2027");
    await user.click(screen.getByRole("button", { name: /Örnek Firma/, expanded: false }));
    expect(await screen.findByRole("button", { name: /2027-01-01/, pressed: true })).toBeVisible();
  });

  it("shows, searches and filters customer projects and requires one on create", async () => {
    const muhendisKafasi = {
      displayName: "Mühendis Kafası",
      id: "40000000-0000-4000-8000-000000000001",
      shortCode: "MUHENDIS_KAFASI",
      status: "active" as const,
    };
    const byPusula = {
      displayName: "ByPusula",
      id: "40000000-0000-4000-8000-000000000002",
      shortCode: "BYPUSULA",
      status: "planned" as const,
    };
    const optiPusula = {
      displayName: "OptiPusula",
      id: "40000000-0000-4000-8000-000000000003",
      shortCode: "OPTIPUSULA",
      status: "on_hold" as const,
    };
    const completedProject = {
      displayName: "Tamamlanan İç Proje",
      id: "40000000-0000-4000-8000-000000000004",
      shortCode: "TAMAMLANAN",
      status: "completed" as const,
    };
    const customers = [
      {
        contactNote: null,
        displayName: "Zevahir Home",
        email: null,
        id: "10000000-0000-4000-8000-000000000001",
        overview: { contractYears: ["2026", "2027"], nextVisitOn: istanbulToday() },
        phone: null,
        projects: [muhendisKafasi],
        shortCode: "ZEVAHIR",
        status: "active" as const,
      },
      {
        contactNote: null,
        displayName: "Rota Teknoloji",
        email: null,
        id: "10000000-0000-4000-8000-000000000002",
        overview: { contractYears: ["2027"], nextVisitOn: null },
        phone: null,
        projects: [byPusula],
        shortCode: "ROTA",
        status: "active" as const,
      },
      {
        archivedAtUtc: "2026-09-01 08:00:00.000000",
        contactNote: null,
        displayName: "Arşiv Lojistik",
        email: null,
        id: "10000000-0000-4000-8000-000000000003",
        overview: { contractYears: [], nextVisitOn: istanbulToday() },
        phone: null,
        projects: [muhendisKafasi],
        shortCode: "ARSIV",
        status: "inactive" as const,
      },
    ];
    let postBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "/api/customers" && init?.method === "POST") {
        postBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            customer: {
              ...customers[0],
              overview: { nextVisitOn: null },
              displayName: postBody.displayName,
              id: "10000000-0000-4000-8000-000000000004",
              projects: [muhendisKafasi],
              shortCode: postBody.shortCode,
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 201 },
        );
      }
      if (url.endsWith("/contracts")) {
        return new Response(JSON.stringify({ contracts: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/customers?relationship=customer") {
        return new Response(JSON.stringify({ customers }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/projects") {
        return new Response(
          JSON.stringify({
            projects: [
              muhendisKafasi,
              byPusula,
              optiPusula,
              completedProject,
            ],
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/finance/receivables") {
        return new Response(
          JSON.stringify({
            receivables: [
              {
                customerId: customers[0].id,
                status: "overdue",
              },
              {
                customerId: customers[2].id,
                status: "overdue",
              },
            ],
            summary: {
              dueThisMonth: "25000.0000",
              outstanding: "900719925474099.1249",
              overdue: "35000.0000",
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<HomeScreen live />);

    const table = await screen.findByRole("table", { name: "Müşteri kayıtları" });
    const year = screen.getByRole("combobox", { name: "Sözleşme yılı" });
    expect(year).toHaveValue("2027");
    expect(within(table).getByText("Zevahir Home")).toBeInTheDocument();
    expect(within(table).getByText("Rota Teknoloji")).toBeInTheDocument();
    expect(within(table).queryByText("Arşiv Lojistik")).not.toBeInTheDocument();
    await user.selectOptions(year, "2026");
    expect(within(table).getByText("Zevahir Home")).toBeInTheDocument();
    expect(within(table).queryByText("Rota Teknoloji")).not.toBeInTheDocument();
    expect(screen.getByText("Kayıt / 01")).toBeInTheDocument();
    await user.selectOptions(year, "all");
    const summary = screen.getByRole("region", { name: "Müşteri özeti" });
    expect(within(summary).getByText("Aktif müşteri").parentElement).toHaveTextContent(
      "02",
    );
    expect(
      within(summary).getByText("Bugün ziyaretli aktif müşteri").parentElement,
    ).toHaveTextContent("01");
    expect(screen.getByText("₺35.000,00")).toBeInTheDocument();
    expect(screen.getByText("₺900.719.925.474.099,12")).toBeInTheDocument();
    expect(within(table).getAllByText("Mühendis Kafası")).toHaveLength(2);
    expect(within(table).getByText("ByPusula")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Geciken/u }));
    expect(within(table).getByText("Zevahir Home")).toBeInTheDocument();
    expect(within(table).getByText("Arşiv Lojistik")).toBeInTheDocument();
    expect(within(table).getByText("Pasif · gecikmiş ödeme")).toBeInTheDocument();
    expect(within(table).queryByText("Rota Teknoloji")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Tümü" }));

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Projeye göre filtrele" }),
      byPusula.id,
    );
    expect(within(table).getByText("Rota Teknoloji")).toBeInTheDocument();
    expect(within(table).queryByText("Zevahir Home")).not.toBeInTheDocument();

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Projeye göre filtrele" }),
      "all",
    );
    await user.type(screen.getByRole("searchbox", { name: "Müşteri ara" }), "BYPUSULA");
    expect(within(table).getByText("Rota Teknoloji")).toBeInTheDocument();
    expect(within(table).queryByText("Zevahir Home")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Müşteri ekle" }));
    expect(
      screen.getByRole("checkbox", { name: /ByPusula/u }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /OptiPusula/u }),
    ).toBeInTheDocument();
    expect(screen.getByText("BYPUSULA · planlandı")).toBeInTheDocument();
    expect(screen.getByText("OPTIPUSULA · beklemede")).toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: /Tamamlanan İç Proje/u }),
    ).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Müşteri / şirket adı"), "Yeni Müşteri");
    await user.click(screen.getByRole("button", { name: "Müşteriyi kaydet" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Müşteriyi en az bir projeye bağlayın.",
    );

    await user.click(screen.getByRole("checkbox", { name: /Mühendis Kafası/u }));
    await user.click(screen.getByRole("button", { name: "Müşteriyi kaydet" }));
    await waitFor(() =>
      expect(postBody).toEqual(
        expect.objectContaining({ projectIds: [muhendisKafasi.id] }),
      ),
    );
  });

  it("keeps payment state unknown and disables the overdue filter when finance data fails", async () => {
    const customer = {
      contactNote: null,
      displayName: "Zevahir Home",
      email: null,
      id: "10000000-0000-4000-8000-000000000001",
      overview: { contractYears: ["2027"], nextVisitOn: null },
      phone: null,
      projects: [],
      shortCode: "ZEVAHIR",
      status: "active" as const,
    };
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "/api/customers?relationship=customer") {
        return new Response(JSON.stringify({ customers: [customer] }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/finance/receivables") {
        return new Response(JSON.stringify({ status: "service_unavailable" }), {
          headers: { "Content-Type": "application/json" },
          status: 503,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <HomeScreen
        capabilities={{
          canLifecycleContracts: false,
          canLifecycleCustomers: false,
          canOpenCustomerDetails: false,
          canReadAudit: false,
          canReadBilling: false,
          canReadContracts: true,
          canReadProjects: false,
          canReadReceivables: true,
          canReadVisits: true,
          canWriteCustomers: false,
        }}
        live
      />,
    );

    expect(await screen.findByText("Aktif · ödeme durumu bilinmiyor")).toBeVisible();
    expect(screen.getByRole("button", { name: "Geciken" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Ödeme durumları alınamadı",
    );
    expect(screen.queryByText("Gecikmiş ödeme")).not.toBeInTheDocument();
  });

  it("does not request or infer receivable data without finance permission", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url !== "/api/customers?relationship=customer") {
        throw new Error(`Unexpected request: ${url}`);
      }
      return new Response(
        JSON.stringify({
          customers: [
            {
              contactNote: null,
              displayName: "Yetki Sınırlı Firma",
              email: null,
              id: "10000000-0000-4000-8000-000000000002",
              overview: { nextVisitOn: null },
              phone: null,
              projects: [],
              shortCode: "SINIRLI",
              status: "active",
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <HomeScreen
        capabilities={{
          canLifecycleContracts: false,
          canLifecycleCustomers: false,
          canOpenCustomerDetails: false,
          canReadAudit: false,
          canReadBilling: false,
          canReadContracts: false,
          canReadProjects: false,
          canReadReceivables: false,
          canReadVisits: false,
          canWriteCustomers: false,
        }}
        live
      />,
    );

    expect(
      await screen.findByText("Aktif · ödeme durumu bilinmiyor"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Geciken" })).toBeDisabled();
    expect(screen.getAllByText("Kısıtlı")).toHaveLength(3);
    expect(screen.queryByRole("combobox", { name: "Sözleşme yılı" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Ödeme durumları alınamadı")).not.toBeInTheDocument();
  });
});
