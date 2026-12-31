import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CustomerStatementWorkspace } from "./customer-statement-workspace";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("customer statement in the customer menu", () => {
  it("loads only the requested firm and can refresh its balances", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ receivables: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<CustomerStatementWorkspace customerId="argede" customerName="Argede" />);
    await screen.findByText("Bu firma için tahsilat kaydı yok.");
    expect(fetchMock).toHaveBeenCalledWith("/api/finance/receivables?customerId=argede", expect.objectContaining({ cache: "no-store", credentials: "same-origin" }));
    expect(screen.getByRole("region", { name: "Argede cari hesabı" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cari hesabı yenile" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("allows retry after a failed statement read", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ receivables: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<CustomerStatementWorkspace customerId="argede" customerName="Argede" />);
    await screen.findByRole("alert");
    expect(screen.queryByText("Bu firma için tahsilat kaydı yok.")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cari hesabı yenile" }));
    await screen.findByText("Bu firma için tahsilat kaydı yok.");
  });
});
