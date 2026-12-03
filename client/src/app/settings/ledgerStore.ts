// The ledger as the signed-in account sees it (docs/ledger.md): its
// balance, its entries, and on a device the switch that turns the ledger
// on and off. A session can only read: there is no route that changes a
// balance.
//
// The unit has no name here. Its name and decimals come from the server
// with every answer.

import { type Signal, batch, signal } from "@preact/signals";

import { type Requester, RequestError, answerObject, expectOk } from "../../platform/request";

export interface LedgerUnit {
  /** What people see after an amount; empty for none. */
  readonly name: string;
  /** How many of the last digits are decimals. */
  readonly decimals: number;
}

export interface LedgerBalance {
  /** A whole number of the server's smallest unit. */
  readonly balance: number;
  readonly unit: LedgerUnit;
  /** The server's own text for it, such as "12.50 Credits"; empty if none. */
  readonly display: string;
}

export interface LedgerEntry {
  readonly id: number;
  /** Plus for a credit, minus for a debit. */
  readonly amount: number;
  readonly balanceAfter: number;
  readonly kind: string;
  /** The other side: an account or a service name. */
  readonly counterparty: string;
  readonly note: string;
  /** Milliseconds since 1970. */
  readonly time: number;
}

export interface LedgerPage {
  readonly entries: readonly LedgerEntry[];
  /** Pass it as `before` for the next page; null on the last. */
  readonly nextBefore: number | null;
  readonly unit: LedgerUnit;
}

export interface LedgerSettings {
  readonly enabled: boolean;
  readonly unit: LedgerUnit;
}

const NO_UNIT: LedgerUnit = { name: "", decimals: 0 };

function parseUnit(value: unknown): LedgerUnit {
  if (typeof value !== "object" || value === null) {
    return NO_UNIT;
  }
  const r = value as Record<string, unknown>;
  const decimals = r["decimals"];
  return {
    name: typeof r["name"] === "string" ? r["name"] : "",
    decimals: typeof decimals === "number" && Number.isInteger(decimals) && decimals >= 0 && decimals <= 18 ? decimals : 0,
  };
}

function parseEntry(value: unknown): LedgerEntry | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const r = value as Record<string, unknown>;
  if (typeof r["id"] !== "number" || typeof r["amount"] !== "number") {
    return null;
  }
  const party = r["counterparty"];
  const account =
    typeof party === "object" && party !== null ? (party as Record<string, unknown>)["account"] : undefined;
  return {
    id: r["id"],
    amount: r["amount"],
    balanceAfter: typeof r["balance_after"] === "number" ? r["balance_after"] : 0,
    kind: typeof r["kind"] === "string" ? r["kind"] : "",
    counterparty: typeof account === "string" ? account : "",
    note: typeof r["note"] === "string" ? r["note"] : "",
    time: typeof r["time"] === "number" ? r["time"] : 0,
  };
}

/** How many entries one page asks for. */
export const ENTRIES_PAGE = 50;

export class LedgerApi {
  constructor(private readonly request: Requester) {}

  /** `GET /ledger/balance`; null while the ledger is off (404). */
  async balance(): Promise<LedgerBalance | null> {
    const answer = await this.request("/ledger/balance");
    if (answer.status === 404) {
      return null;
    }
    const body = answerObject(expectOk(answer));
    if (typeof body["balance"] !== "number") {
      throw new RequestError(answer.status, "The server sent no balance.");
    }
    return {
      balance: body["balance"],
      unit: parseUnit(body["unit"]),
      display: typeof body["display"] === "string" ? body["display"] : "",
    };
  }

  /** `GET /ledger/entries`, newest first. */
  async entries(before: number | null): Promise<LedgerPage> {
    const query = `limit=${ENTRIES_PAGE}${before === null ? "" : `&before=${before}`}`;
    const body = answerObject(expectOk(await this.request(`/ledger/entries?${query}`)));
    const list = Array.isArray(body["entries"]) ? (body["entries"] as unknown[]) : [];
    return {
      entries: list.map(parseEntry).filter((e): e is LedgerEntry => e !== null),
      nextBefore: typeof body["next_before"] === "number" ? body["next_before"] : null,
      unit: parseUnit(body["unit"]),
    };
  }

  /** `GET /ledger/settings`; null on a server, which has no switch (404). */
  async settings(): Promise<LedgerSettings | null> {
    const answer = await this.request("/ledger/settings");
    if (answer.status === 404) {
      return null;
    }
    return parseSettings(answerObject(expectOk(answer)));
  }

  /** `PUT /ledger/settings`: the device's switch. */
  async setEnabled(enabled: boolean): Promise<LedgerSettings> {
    return parseSettings(answerObject(expectOk(await this.request("/ledger/settings", { method: "PUT", json: { enabled } }))));
  }
}

function parseSettings(body: Record<string, unknown>): LedgerSettings {
  return { enabled: body["enabled"] === true, unit: parseUnit(body["unit"]) };
}

// ---- text ----

/** An amount in the unit's decimals, without the unit's name: 1250 with 2 decimals is "12.50". */
export function amountDigits(amount: number, decimals: number): string {
  const negative = amount < 0;
  const digits = String(Math.abs(Math.trunc(amount)));
  let text: string;
  if (decimals <= 0) {
    text = digits;
  } else {
    const padded = digits.padStart(decimals + 1, "0");
    text = `${padded.slice(0, padded.length - decimals)}.${padded.slice(padded.length - decimals)}`;
  }
  return negative ? `-${text}` : text;
}

/** An amount with the unit's name, as the server writes it: "12.50 Credits". */
export function amountText(amount: number, unit: LedgerUnit): string {
  const digits = amountDigits(amount, unit.decimals);
  return unit.name === "" ? digits : `${digits} ${unit.name}`;
}

/** The balance for people: the server's text if it sent one. */
export function balanceText(balance: LedgerBalance): string {
  return balance.display !== "" ? balance.display : amountText(balance.balance, balance.unit);
}

/** The change of an entry, with its sign: "+5.00 Credits", "-0.05 Credits". */
export function entryAmountText(entry: Pick<LedgerEntry, "amount">, unit: LedgerUnit): string {
  const text = amountText(entry.amount, unit);
  return entry.amount > 0 ? `+${text}` : text;
}

/** What an entry was: its note, else its kind and the other side. */
export function entryText(entry: LedgerEntry): string {
  if (entry.note.trim() !== "") {
    return entry.note.trim();
  }
  const kind = entry.kind === "" ? "entry" : entry.kind;
  const what = kind.charAt(0).toUpperCase() + kind.slice(1);
  return entry.counterparty === "" ? what : `${what}, ${entry.counterparty}`;
}

// ---- store ----

export interface LedgerStoreOptions {
  /** `/session` says the ledger is on. */
  readonly enabled: boolean;
  /** A device node: its owner has the switch. */
  readonly device: boolean;
}

export const LEDGER_TEXT = {
  failed: "Could not read the ledger. Try again.",
  switchFailed: "Could not change the ledger setting. Try again.",
} as const;

export class LedgerStore {
  /** The balance; null while the ledger is off or not yet read. */
  readonly balance: Signal<LedgerBalance | null> = signal<LedgerBalance | null>(null);
  /** The entries read so far, newest first; null until asked for. */
  readonly entries: Signal<readonly LedgerEntry[] | null> = signal<readonly LedgerEntry[] | null>(null);
  /** Whether older entries are left to read. */
  readonly more: Signal<boolean> = signal(false);
  /** The device's switch; null on a server, and until read. */
  readonly settings: Signal<LedgerSettings | null> = signal<LedgerSettings | null>(null);
  readonly busy: Signal<boolean> = signal(false);
  readonly problem: Signal<string | null> = signal<string | null>(null);

  private nextBefore: number | null = null;
  private enabled: boolean;
  private disposed = false;

  constructor(
    private readonly api: LedgerApi,
    private readonly options: LedgerStoreOptions,
  ) {
    this.enabled = options.enabled;
  }

  dispose(): void {
    this.disposed = true;
  }

  /** The unit of what is shown. */
  get unit(): LedgerUnit {
    return this.balance.value?.unit ?? this.settings.value?.unit ?? NO_UNIT;
  }

  /** Reads the switch (on a device) and the balance. Called when shown. */
  async load(): Promise<void> {
    try {
      if (this.options.device) {
        const settings = await this.api.settings();
        if (this.disposed) {
          return;
        }
        this.settings.value = settings;
        if (settings !== null) {
          this.enabled = settings.enabled;
        }
      }
      await this.readBalance();
    } catch {
      if (!this.disposed) {
        this.problem.value = LEDGER_TEXT.failed;
      }
    }
  }

  /**
   * Reads the balance again, and the entries if they are shown. Called
   * when the page gets the focus back: an agent's answer may have been
   * paid meanwhile.
   */
  refresh = async (): Promise<void> => {
    if (this.busy.value) {
      return;
    }
    try {
      await this.readBalance();
      if (this.entries.value !== null && !this.disposed) {
        await this.readEntries(null);
      }
    } catch {
      // What is shown stays; the next refresh tries again.
    }
  };

  private async readBalance(): Promise<void> {
    const balance = this.enabled ? await this.api.balance() : null;
    if (this.disposed) {
      return;
    }
    batch(() => {
      this.balance.value = balance;
      this.problem.value = null;
      if (balance === null) {
        this.entries.value = null;
        this.more.value = false;
      }
    });
  }

  private async readEntries(before: number | null): Promise<void> {
    const page = await this.api.entries(before);
    if (this.disposed) {
      return;
    }
    this.nextBefore = page.nextBefore;
    batch(() => {
      this.entries.value = before === null ? page.entries : [...(this.entries.value ?? []), ...page.entries];
      this.more.value = page.nextBefore !== null;
    });
  }

  private async run(action: () => Promise<void>, failure: string): Promise<void> {
    if (this.busy.value) {
      return;
    }
    batch(() => {
      this.busy.value = true;
      this.problem.value = null;
    });
    try {
      await action();
    } catch {
      if (!this.disposed) {
        this.problem.value = failure;
      }
    } finally {
      if (!this.disposed) {
        this.busy.value = false;
      }
    }
  }

  /** Shows the entries: reads the first page. */
  showEntries = (): Promise<void> => this.run(() => this.readEntries(null), LEDGER_TEXT.failed);

  hideEntries = (): void => {
    batch(() => {
      this.entries.value = null;
      this.more.value = false;
    });
  };

  /** Reads the next page of older entries. */
  loadMore = (): Promise<void> =>
    this.run(async () => {
      if (this.nextBefore !== null) {
        await this.readEntries(this.nextBefore);
      }
    }, LEDGER_TEXT.failed);

  /** The device's switch. */
  setEnabled = (enabled: boolean): Promise<void> =>
    this.run(async () => {
      const settings = await this.api.setEnabled(enabled);
      if (this.disposed) {
        return;
      }
      this.settings.value = settings;
      this.enabled = settings.enabled;
      await this.readBalance();
    }, LEDGER_TEXT.switchFailed);
}
