// Pi Browser: lets Pi use the user's real Chrome through the Pi Browser extension and its native host.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { check, extensionPath } from "../scripts/install.mjs";
import { Bridge } from "./bridge.ts";
import { registerTools } from "./tools.ts";

export default function (pi: ExtensionAPI) {
  const bridge = new Bridge(pi);
  registerTools(pi, bridge);

  pi.on("agent_settled", async () => {
    await bridge.endTurn();
  });

  pi.on("session_shutdown", async (event) => {
    await bridge.shutdown(event.reason === "reload");
  });

  pi.registerCommand("browser", {
    description: "Pi Browser: status | doctor",
    getArgumentCompletions: (prefix) => {
      const items = ["status", "doctor"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const command = args.trim() || "status";
      try {
        if (command === "doctor") {
          const result = await check();
          ctx.ui.notify(`${result.lines.join("\n")}\nextension folder: ${extensionPath()}`, result.ok ? "info" : "warning");
        } else ctx.ui.notify(await bridge.status(ctx), "info");
      } catch (error: any) {
        ctx.ui.notify(error.message, "error");
      }
    },
  });
}
