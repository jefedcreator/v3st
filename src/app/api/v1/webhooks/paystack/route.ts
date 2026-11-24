import { withMiddleware } from "@/backend/middleware";
import { webhookService } from "@/backend/services/webhooks";
import { ok } from "@/utils/response";

export const POST = withMiddleware<null, null, null>(
  async (request) => {
    const result = await webhookService.acceptPaystack(
      request.headers,
      request.rawBody ?? new Uint8Array(),
    );
    return ok(result, "Accepted");
  },
  [],
  { bodyMode: "raw" },
);
