// A stand-in for a Resonator app on the other side of the native bridge,
// for unit tests: it answers the protocol of docs/native-bridge.md and
// keeps what was scheduled and shown. Not used by the application.

import type { NativePort, Reminder } from "./native";

type Json = Record<string, unknown>;

export class FakeApp implements NativePort {
  /** Every schedule the page handed over, oldest first. */
  readonly schedules: Reminder[][] = [];
  /** Every notice the page asked to show. */
  readonly notices: Json[] = [];
  permission = "default";
  /** What the person answers when asked. */
  afterAsk = "granted";
  /** How often the system's question was shown. */
  asked = 0;
  private receive: (text: string) => void = () => undefined;

  post(text: string): void {
    const request = JSON.parse(text) as Json;
    let reply: Json = { v: 1, re: request["id"], ok: true };
    switch (request["type"]) {
      case "hello":
        reply = { ...reply, platform: "ios", maxPending: 64, opened: null };
        break;
      case "permissionStatus":
        reply = { ...reply, permission: this.permission };
        break;
      case "requestPermission":
        this.asked++;
        this.permission = this.afterAsk;
        reply = { ...reply, permission: this.permission };
        break;
      case "schedule":
        this.schedules.push(request["reminders"] as Reminder[]);
        reply = { ...reply, scheduled: (request["reminders"] as unknown[]).length };
        break;
      case "notify":
        this.notices.push(request["notice"] as Json);
        reply = { ...reply, shown: true };
        break;
    }
    queueMicrotask(() => this.receive(JSON.stringify(reply)));
  }

  listen(receive: (text: string) => void): void {
    this.receive = receive;
  }
}
