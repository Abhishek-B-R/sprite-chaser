/** One signature for the server and the sender script. */
export async function sign(secret: string, timestamp: number, path: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.POST.${path}.${body}`));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signedPost(base: string, path: string, secret: string, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  return fetch(`${base.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-chaser-timestamp": String(timestamp), "x-chaser-signature": await sign(secret, timestamp, path, body) },
    body,
    signal: AbortSignal.timeout(90_000),
  });
}
