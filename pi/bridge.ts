// Connection to the native host, scoped to the current Pi session.
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BrowserClient } from "../shared/client.mjs";

export class Bridge {
  private client: any = null;
  private connecting: Promise<any> | null = null;
  private usedThisRun = false;

  constructor(private pi: ExtensionAPI) {}

  get connected(): boolean {
    return this.client !== null;
  }

  private async ensure(ctx: ExtensionContext): Promise<any> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const client = await BrowserClient.connect();
      client.on("close", () => {
        if (this.client === client) this.client = null;
      });
      await client.call("session.start", {
        sessionId: ctx.sessionManager.getSessionId(),
        name: this.pi.getSessionName() || path.basename(ctx.cwd),
      });
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async call(ctx: ExtensionContext, method: string, params: object, signal?: AbortSignal, timeoutMs = 60000): Promise<any> {
    const client = await this.ensure(ctx);
    this.usedThisRun = true;
    return client.call(method, params, { signal, timeoutMs });
  }

  /** Release the debugger when the agent goes idle so Chrome's debugging bar disappears. Tabs stay controlled. */
  async endTurn(): Promise<void> {
    if (!this.client || !this.usedThisRun) return;
    this.usedThisRun = false;
    await this.client.call("turn.end", {}, { timeoutMs: 5000 }).catch(() => {});
  }

  /** On reload keep the session's tabs; otherwise close tabs Pi opened (unless marked keep) and release claimed ones. */
  async shutdown(keepSession: boolean): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    if (!keepSession) await client.call("session.end", { closeTabs: true }, { timeoutMs: 5000 }).catch(() => {});
    client.close();
  }

  async status(ctx: ExtensionContext): Promise<string> {
    try {
      const client = await this.ensure(ctx);
      const { tabs } = await client.call("tabs.list", {}, { timeoutMs: 5000 });
      return `Chrome connected (extension v${client.info.version}), ${tabs.length} controlled tab(s)`;
    } catch (error: any) {
      return error.message;
    }
  }
}
