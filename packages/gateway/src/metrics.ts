/** Counters and gauges for `/metrics` (Prometheus text format). No pubkeys or endpoints. */

type Labels = Record<string, string>;

const key = (name: string, labels: Labels = {}): string => {
  const l = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, "_")}"`)
    .join(",");
  return l ? `${name}{${l}}` : name;
};

export class Metrics {
  readonly #counters = new Map<string, number>();
  readonly #help = new Map<string, string>();

  inc(name: string, labels?: Labels, by = 1): void {
    const k = key(name, labels);
    this.#counters.set(k, (this.#counters.get(k) ?? 0) + by);
  }

  get(name: string, labels?: Labels): number {
    return this.#counters.get(key(name, labels)) ?? 0;
  }

  describe(name: string, help: string): void {
    this.#help.set(name, help);
  }

  /** Renders counters plus caller-supplied gauges. */
  render(gauges: { name: string; labels?: Labels; value: number; help?: string }[]): string {
    const lines: string[] = [];
    const typed = new Set<string>();
    const header = (name: string, type: string, help?: string) => {
      if (typed.has(name)) {
        return;
      }
      typed.add(name);
      const h = help ?? this.#help.get(name);
      if (h) {
        lines.push(`# HELP ${name} ${h}`);
      }
      lines.push(`# TYPE ${name} ${type}`);
    };
    for (const [k, v] of [...this.#counters.entries()].sort()) {
      header(k.split("{")[0] as string, "counter");
      lines.push(`${k} ${v}`);
    }
    for (const g of gauges) {
      header(g.name, "gauge", g.help);
      lines.push(`${key(g.name, g.labels)} ${Number.isFinite(g.value) ? g.value : "NaN"}`);
    }
    return `${lines.join("\n")}\n`;
  }
}
