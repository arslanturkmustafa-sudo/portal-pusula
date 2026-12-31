const DISPATCH_URL = "https://portal.muhendiskafasi.com.tr/api/internal/cron/dispatch";
const TIMEOUT_MS = 170_000;

function safeFailure(error) {
  const allowedNames = new Set(["Error", "TypeError", "RangeError", "AbortError", "TimeoutError"]);
  let name = "UnknownError";
  let message = "";
  try {
    if (allowedNames.has(error?.name)) name = error.name;
    if (typeof error?.message === "string") message = error.message;
  } catch { /* Untrusted error properties never escape the static classification. */ }

  let code = "request_failed";
  if (/(?:AbortSignal|AbortController).*(?:not defined|not a function|not implemented|unsupported|not supported)/iu.test(message)) code = "abort_signal_unsupported";
  else if (name === "AbortError" || name === "TimeoutError" || /timed?\s*out|timeout/iu.test(message)) code = "timeout";
  else if (/cache.*(?:not implemented|unsupported|not supported)|unsupported.*cache/iu.test(message)) code = "cache_unsupported";
  else if (/redirect.*(?:not implemented|unsupported|not supported)|unsupported.*redirect/iu.test(message)) code = "redirect_unsupported";
  else if (/credentials.*(?:not implemented|unsupported|not supported)|unsupported.*credentials/iu.test(message)) code = "credentials_unsupported";
  return `${name}/${code}`;
}

const scheduler = {
  fetch() {
    return new Response(null, {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  },

  async scheduled(_event, environment) {
    const token = environment?.CRON_BEARER_TOKEN;
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
      throw new Error("Notification scheduler configuration is invalid.");
    }

    let response;
    try {
      response = await fetch(DISPATCH_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Cache-Control": "no-store" },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      // Provider errors can contain credentials and URLs. Emit static labels only.
      throw new Error(`Notification dispatch failed (${safeFailure(error)}).`);
    }
    if (response.status !== 202) {
      const status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
        ? response.status : "unknown";
      throw new Error(`Notification dispatch was not accepted (HTTP ${status}).`);
    }
  },
};

export default scheduler;
