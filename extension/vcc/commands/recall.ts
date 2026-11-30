import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parseCommandRequest } from "../core/recall-request";
import { openRecallView, runRecall, type RecallPagingHints } from "../core/recall-run";

const scopeArg = (scope: string) => (scope === "all" ? " scope:all" : "");

const COMMAND_PAGING_HINTS: RecallPagingHints = {
  outOfRange: (query, scope, totalPages, truncated) =>
    `Use /vcc-hybrid recall ${query}${scopeArg(scope)} page:N with N between 1 and ${totalPages}` +
    (truncated ? "." : ", or refine your query."),
  nextPage: (query, scope, page) => `\n--- /vcc-hybrid recall ${query}${scopeArg(scope)} page:${page} ---`,
};

export const runRecallCommand = (pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): void => {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) {
    ctx.ui.notify("No session file available.", "error");
    return;
  }
  const request = parseCommandRequest(args);
  const view = openRecallView(sessionFile, request.scope, ctx.sessionManager);
  const content = runRecall(request, view, COMMAND_PAGING_HINTS);
  pi.sendMessage({ customType: "vcc-hybrid-recall", content, display: true }, { triggerTurn: true });
};
