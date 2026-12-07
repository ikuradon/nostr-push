/** The few bearer calls a Service Worker makes. Never logs tokens or endpoints. */

export interface BearerApi {
  renew(gateway: string, sub: string, token: string): Promise<number | undefined>;
  activate(gateway: string, sub: string, token: string, code: string): Promise<boolean>;
  replaceEndpoint(
    gateway: string,
    sub: string,
    token: string,
    body: { endpoint: string; keys: { p256dh: string; auth: string }; vapid_public_key: string },
  ): Promise<{ status: number; error?: string; id?: string }>;
  remove(gateway: string, sub: string, token: string): Promise<boolean>;
}

const url = (gateway: string, sub: string, suffix = ""): string =>
  `${gateway.replace(/\/$/, "")}/subscriptions/${encodeURIComponent(sub)}${suffix}`;

const errorBody = async (res: Response): Promise<{ error?: string; id?: string }> => {
  try {
    const b = (await res.json()) as { error?: unknown; id?: unknown };
    return {
      ...(typeof b.error === "string" ? { error: b.error } : {}),
      ...(typeof b.id === "string" ? { id: b.id } : {}),
    };
  } catch {
    return {};
  }
};

export const bearerApi = (fetchFn: typeof fetch, timeoutMs?: number): BearerApi => {
  // Aborted after `timeoutMs` where `AbortSignal.timeout` exists (the caller also bounds it).
  const signal = () =>
    timeoutMs !== undefined && typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? { signal: AbortSignal.timeout(timeoutMs) }
      : {};
  const call = (u: string, method: string, token: string, body?: unknown): Promise<Response> =>
    fetchFn(u, {
      method,
      ...signal(),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return {
    async renew(gateway, sub, token) {
      const res = await call(url(gateway, sub, "/renew"), "POST", token, {});
      if (!res.ok) {
        return undefined;
      }
      const b = (await res.json()) as { expires_at?: unknown };
      return typeof b.expires_at === "number" ? b.expires_at : undefined;
    },
    async activate(gateway, sub, token, code) {
      const res = await call(url(gateway, sub, "/activate"), "POST", token, { code });
      return res.ok;
    },
    async replaceEndpoint(gateway, sub, token, body) {
      const res = await call(url(gateway, sub, "/endpoint"), "PUT", token, body);
      if (res.ok) {
        return { status: res.status };
      }
      // `409 endpoint_exists` carries the id of the account's other subscription.
      return { status: res.status, ...(await errorBody(res)) };
    },
    async remove(gateway, sub, token) {
      const res = await call(url(gateway, sub), "DELETE", token);
      // 204 and a repeat 404 both mean done.
      return res.status === 204 || res.status === 404;
    },
  };
};
