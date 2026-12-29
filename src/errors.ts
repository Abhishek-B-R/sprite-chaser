/** The call may work later: network, timeout, 429 or 5xx. */
export class TransientError extends Error {}

export async function postJson(url: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "sprite-chaser/1.0", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      // A gateway that redirects is misconfigured; do not follow it elsewhere.
      redirect: "error",
    });
    text = await response.text();
  } catch (error) {
    throw new TransientError(`request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const retry = response.status === 429 || response.status >= 500 || (response.status === 409 && text.includes("concurrent"));
  if (retry) throw new TransientError(`HTTP ${response.status}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TransientError("response was not JSON");
  }
}
