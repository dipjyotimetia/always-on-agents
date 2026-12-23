/** Sent with every request: the server takes no write without the first. The session itself is a cookie. */
export function authHeaders(json = false): Record<string, string> {
  return {
    "x-nightporter-csrf": "1",
    ...(json ? { "content-type": "application/json" } : {}),
  };
}
