import { describe, expect, it } from "vitest";
import { SUPPORT_EMAIL, supportMailto } from "@/utils/support";

describe("support contact", () => {
  it("uses the shared support inbox", () => {
    expect(SUPPORT_EMAIL).toBe("support@interacti.xyz");
    expect(supportMailto()).toBe("mailto:support@interacti.xyz");
  });

  it("encodes the email subject", () => {
    expect(supportMailto("V3ST support")).toBe(
      "mailto:support@interacti.xyz?subject=V3ST%20support",
    );
  });
});
