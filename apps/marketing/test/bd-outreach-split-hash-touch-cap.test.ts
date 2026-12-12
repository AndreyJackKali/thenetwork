// spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks"
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { maxOpTouchesPerDay } from "../../../packages/core/src/generated/marketingPolicy.ts";
import { gateBdOutreach } from "../src/bd-engine.ts";
import { keyedContactHash } from "../src/policy.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const env = { PLATFORM_HASH_KEY: "test-platform-hash-key-32bytes-min" };

describe('spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns ... spam streaks" for BD outreach', () => {
  test("operational touches recorded under the email hash and the phone hash add up against the daily cap", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 12, 15, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const deal = {
      id: "bd_split_hash",
      campaignId: "camp_bd",
      contactEmail: "owner@venue.example",
      businessPhone: "+14155550123",
    };
    const emailHash = keyedContactHash("email", deal.contactEmail, env)!;
    const phoneHash = keyedContactHash("phone", deal.businessPhone, env)!;
    expect(emailHash).not.toBe(phoneHash);

    const viaEmail = Math.ceil(maxOpTouchesPerDay / 2);
    const viaPhone = maxOpTouchesPerDay - viaEmail;
    expect(viaEmail).toBeLessThan(maxOpTouchesPerDay);
    expect(viaPhone).toBeLessThan(maxOpTouchesPerDay);
    for (let i = 0; i < viaEmail; i += 1) {
      await store.recordContactTouchpoint({ contactHash: emailHash, surface: "bd", isCold: false });
    }
    for (let i = 0; i < viaPhone; i += 1) {
      await store.recordContactTouchpoint({ contactHash: phoneHash, surface: "bd", isCold: false });
    }

    const gate = await gateBdOutreach({ deal, store, clock, env, isCold: false, isQuietHours: false });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("operational_daily_touch_cap_reached");
  });
});
