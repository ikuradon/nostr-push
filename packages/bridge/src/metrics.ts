/**
 * Counters and gauges in Prometheus' text format. Labels say what kind of thing happened, never
 * to whom: no handle, device token, key or address.
 */
type Labels = Record<string, string>;

export interface Gauge {
  labels: Labels;
  value: number;
}

const HTTP = "nostr_push_bridge_http_requests_total";
const APNS = "nostr_push_bridge_apns_answers_total";
const HANDLES = "nostr_push_bridge_handles";

const HELP: [name: string, type: string, help: string][] = [
  [HTTP, "counter", "Requests by route, method and status"],
  [
    APNS,
    "counter",
    "What APNs answered, by environment, push type (background: a code), status and reason; status none: no answer",
  ],
  [HANDLES, "gauge", "Handles in the table by environment and state"],
];

const line = (name: string, labels: Labels, value: number): string =>
  `${name}{${Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(",")}} ${value}`;

export class Metrics {
  readonly #counters = new Map<string, { name: string; labels: Labels; value: number }>();
  readonly #handles: () => Gauge[];

  constructor(handles: () => Gauge[]) {
    this.#handles = handles;
  }

  #inc(name: string, labels: Labels): void {
    const key = line(name, labels, 0);
    const counter = this.#counters.get(key) ?? { name, labels, value: 0 };
    counter.value += 1;
    this.#counters.set(key, counter);
  }

  request(route: string, method: string, status: number): void {
    this.#inc(HTTP, { route, method, status: String(status) });
  }

  apns(env: string, push: string, status: number | "none", reason = ""): void {
    this.#inc(APNS, { env, push, status: String(status), reason });
  }

  text(): string {
    const values = [
      ...this.#counters.values(),
      ...this.#handles().map((g) => ({ name: HANDLES, ...g })),
    ];
    const lines = HELP.flatMap(([name, type, help]) => [
      `# HELP ${name} ${help}`,
      `# TYPE ${name} ${type}`,
      ...values.filter((v) => v.name === name).map((v) => line(name, v.labels, v.value)),
    ]);
    return `${lines.join("\n")}\n`;
  }
}
