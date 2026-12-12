// spec/marketingPolicy.md, "BD physical kit shipping and live venue activation require DTMF callback verification, signed contract, and contact safety"
// spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks"
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { createPaidAdapterRegistry } from "../src/adapters/paid.ts";
import { dispatchDueBdAudits } from "../src/bd-engine.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { PgMarketingStore } from "../src/store.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

interface ProviderCounts {
  resend: number;
  dub: number;
  printful: number;
  rentahuman: number;
  twilio: number;
}

function createTrackedFetch(counts: ProviderCounts): typeof fetch {
  let seq = 0;
  return (input) => {
    seq += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("api.resend.com") || url.includes("/emails")) {
      counts.resend += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ id: `re_bd_${seq}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    if (url.includes("api.dub.co") || url.includes("/links")) {
      counts.dub += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ id: `dub_bd_${seq}`, shortLink: `https://go.ntwrk.party/bd-${seq}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    if (url.includes("api.printful.com") || url.includes("/orders")) {
      counts.printful += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ result: { id: `pf_bd_${seq}`, status: "draft" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    if (url.includes("rentahuman") || url.includes("/mcp")) {
      counts.rentahuman += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: "2.0", id: seq, result: { bountyId: `rah_bd_${seq}` } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    if (url.includes("api.twilio.com")) {
      counts.twilio += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ sid: `CA_bd_${seq}`, status: "queued" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, id: `generic_${seq}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
}

async function contractDealViaHttp(
  baseUrl: string,
  authHeaders: Record<string, string>,
  input: {
    campaignId: string;
    venueName: string;
    contactEmail: string;
    businessPhone: string;
  },
): Promise<{ id: string }> {
  const createRes = await fetch(`${baseUrl}/api/bd`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      campaignId: input.campaignId,
      city: "nyc",
      venueName: input.venueName,
      vertical: "ntwrk",
      stage: "negotiating",
      offeredCents: 15_000,
      contactEmail: input.contactEmail,
      businessPhone: input.businessPhone,
    }),
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { deal: { id: string } };
  const dealId = created.deal.id;

  // New deals always start at `prospect`; walk the legal transitions up to `negotiating`.
  for (const stage of ["enriched", "pitched", "negotiating"] as const) {
    const res = await fetch(`${baseUrl}/api/bd/${dealId}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ stage }),
    });
    expect(res.status).toBe(200);
  }

  const issueRes = await fetch(`${baseUrl}/api/bd/${dealId}/callback`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ businessPhone: input.businessPhone }),
  });
  expect(issueRes.status).toBe(200);
  const issued = (await issueRes.json()) as { expectedPin?: string };
  expect(issued.expectedPin).toMatch(/^\d{6}$/);

  const verifyRes = await fetch(`${baseUrl}/api/bd/${dealId}/callback`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pin: issued.expectedPin }),
  });
  expect(verifyRes.status).toBe(200);

  const contractRes = await fetch(`${baseUrl}/api/bd/${dealId}/contract`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ kind: "venue_placement" }),
  });
  expect(contractRes.status).toBe(200);

  const stageRes = await fetch(`${baseUrl}/api/bd/${dealId}/stage`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ stage: "contracted" }),
  });
  expect(stageRes.status).toBe(200);

  return { id: dealId };
}

describe.skipIf(!pgAvailable)('spec/marketingPolicy.md, "BD physical kit shipping and live venue activation require DTMF callback verification, signed contract, and contact safety" (HTTP + Postgres 16)', () => {
  test("blocks outreach emails and physical QR kit shipments for closed_lost BD deals", async ({
    onTestFinished,
  }) => {
    const startMs = Date.UTC(2026, 11, 8, 18, 0, 0);
    const clock = new SimClock(startMs);
    const hashKey = "bd-lifecycle-gate-hash-key-0123456789abcdef";
    const unsubSecret = "bd-lifecycle-unsub-secret-0123456789abcdef";
    const token = "bd-lifecycle-operator-token-0123456789abcd";
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_bd_lifecycle_test_key",
      DUB_API_KEY: "dub_bd_lifecycle_test_key",
      PRINTFUL_API_KEY: "pf_bd_lifecycle_test_key",
      RENTAHUMAN_API_KEY: "rah_bd_lifecycle_test_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_CONTACT_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: unsubSecret,
    };

    const dbUrl = await migratedDb("bd_lifecycle_closed_lost_1");
    onTestFinished(() => dropDb(dbUrl));
    const store = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => store.close());

    const counts: ProviderCounts = { resend: 0, dub: 0, printful: 0, rentahuman: 0, twilio: 0 };
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: createTrackedFetch(counts),
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const camp = await store.createCampaign({
      slug: "bd-closed-lost-gate",
      name: "BD Closed Lost Gate",
      appId: "ntwrk",
      city: "nyc",
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
      monthlyBudgetCents: 200_000,
      dailyCapCents: 50_000,
      maxTaskCents: 25_000,
    });
    await store.upsertAgent({
      personaId: "operator",
      displayName: "BD Operator",
      appId: "ntwrk",
      provider: "claude",
      dailyTurnCap: 50,
      turnsUsedToday: 0,
      status: "idle",
    });

    const deal = await contractDealViaHttp(srv.url, authHeaders, {
      campaignId: camp.id,
      venueName: "Crosby Cellar",
      contactEmail: "bookings@crosbycellar.test",
      businessPhone: "+14155550161",
    });

    const closeRes = await fetch(`${srv.url}/api/bd/${deal.id}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ stage: "closed_lost", notes: "Venue closed permanently" }),
    });
    expect(closeRes.status).toBe(200);

    const beforeCounts = { ...counts };

    const sendRes = await fetch(`${srv.url}/api/bd/${deal.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    const sendBody = (await sendRes.json()) as {
      ok?: boolean;
      blockedStatus?: string;
      reason?: string;
    };
    expect.soft(sendRes.status).toBe(403);
    expect.soft(sendBody.ok).toBe(false);
    expect.soft(sendBody.blockedStatus).toBe("blocked_policy");
    expect.soft(sendBody.reason).toBe("bd_outreach_blocked_closed_lost");
    expect.soft(counts.resend).toBe(beforeCounts.resend);

    const shipRes = await fetch(`${srv.url}/api/bd/${deal.id}/ship-kit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ printQty: 100 }),
    });
    expect.soft(shipRes.status).toBe(403);
    expect.soft(counts.dub).toBe(beforeCounts.dub);
    expect.soft(counts.printful).toBe(beforeCounts.printful);

    const persisted = await store.getBdDeal(deal.id);
    expect.soft(persisted?.stage).toBe("closed_lost");
    expect.soft(persisted?.qrBatchId).toBeNull();
  });

  test("enforces RFC 8058 unsubscribe opt-outs and HumanPartner minor/banned records across BD send, ship-kit, and Day-14 mystery audits", async ({
    onTestFinished,
  }) => {
    const startMs = Date.UTC(2026, 11, 8, 18, 0, 0);
    const clock = new SimClock(startMs);
    const hashKey = "bd-suppression-gate-hash-key-0123456789abcd";
    const unsubSecret = "bd-suppression-unsub-secret-0123456789abcd";
    const token = "bd-suppression-operator-token-0123456789ab";
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_bd_suppression_test_key",
      DUB_API_KEY: "dub_bd_suppression_test_key",
      PRINTFUL_API_KEY: "pf_bd_suppression_test_key",
      RENTAHUMAN_API_KEY: "rah_bd_suppression_test_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_CONTACT_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: unsubSecret,
    };

    const dbUrl = await migratedDb("bd_lifecycle_suppression_2");
    onTestFinished(() => dropDb(dbUrl));
    const store = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => store.close());

    const counts: ProviderCounts = { resend: 0, dub: 0, printful: 0, rentahuman: 0, twilio: 0 };
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: createTrackedFetch(counts),
    });

    const compliance = new MarketingComplianceRuntime({
      env,
      clock,
      signingSecret: unsubSecret,
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const camp = await store.createCampaign({
      slug: "bd-contact-safety-gate",
      name: "BD Contact Safety Gate",
      appId: "ntwrk",
      city: "nyc",
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
      monthlyBudgetCents: 300_000,
      dailyCapCents: 100_000,
      maxTaskCents: 25_000,
    });
    await store.upsertAgent({
      personaId: "operator",
      displayName: "BD Operator",
      appId: "ntwrk",
      provider: "claude",
      dailyTurnCap: 50,
      turnsUsedToday: 0,
      status: "idle",
    });

    // 1. Contracted venue opts out via RFC 8058 POST /api/unsubscribe before send or kit shipment
    const optOutEmail = "events@mercerlounge.test";
    const optOutDeal = await contractDealViaHttp(srv.url, authHeaders, {
      campaignId: camp.id,
      venueName: "Mercer Lounge",
      contactEmail: optOutEmail,
      businessPhone: "+14155550171",
    });

    const unsubToken = compliance.signUnsubscribeToken(optOutEmail, "email", "The Network");
    const unsubRes = await fetch(`${srv.url}/api/unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
      method: "POST",
      headers: { accept: "application/json" },
    });
    expect(unsubRes.status).toBe(200);

    const beforeOptOutCounts = { ...counts };
    const optOutSendRes = await fetch(`${srv.url}/api/bd/${optOutDeal.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    const optOutSendBody = (await optOutSendRes.json()) as {
      ok?: boolean;
      blockedStatus?: string;
      reason?: string;
    };
    expect.soft(optOutSendRes.status).toBe(403);
    expect.soft(optOutSendBody.ok).toBe(false);
    expect.soft(optOutSendBody.blockedStatus).toBe("blocked_stop");
    expect.soft(counts.resend).toBe(beforeOptOutCounts.resend);

    const optOutShipRes = await fetch(`${srv.url}/api/bd/${optOutDeal.id}/ship-kit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ printQty: 100 }),
    });
    expect.soft(optOutShipRes.status).toBe(403);
    expect.soft(counts.dub).toBe(beforeOptOutCounts.dub);
    expect.soft(counts.printful).toBe(beforeOptOutCounts.printful);

    // 2. HumanPartner minor (lowestAge = 16 in marketing.humans without a contact_suppression row)
    const minorEmail = "youth@clubhouse.test";
    const minorEmailHash = keyedContactHash("email", minorEmail, env);
    if (!minorEmailHash) throw new Error("Expected minorEmailHash");
    const minorHuman = await store.upsertHuman({
      handleOrEmailHmac: minorEmailHash,
      displayLabel: "Clubhouse Coordinator",
      channel: "email",
      role: "venue",
      city: "nyc",
      contactEmail: minorEmail,
    });
    await store.recordHumanAge(minorHuman.id, 16);
    expect(await store.isContactSuppressed(minorEmailHash)).toBeNull();

    const minorDeal = await contractDealViaHttp(srv.url, authHeaders, {
      campaignId: camp.id,
      venueName: "Clubhouse Annex",
      contactEmail: minorEmail,
      businessPhone: "+14155550172",
    });

    const beforeMinorCounts = { ...counts };
    const minorSendRes = await fetch(`${srv.url}/api/bd/${minorDeal.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    const minorSendBody = (await minorSendRes.json()) as { ok?: boolean; reason?: string };
    expect.soft(minorSendRes.status).toBe(403);
    expect.soft(minorSendBody.ok).toBe(false);
    expect.soft(minorSendBody.reason).toBe("contact_known_minor");
    expect.soft(counts.resend).toBe(beforeMinorCounts.resend);

    const minorShipRes = await fetch(`${srv.url}/api/bd/${minorDeal.id}/ship-kit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ printQty: 100 }),
    });
    expect.soft(minorShipRes.status).toBe(403);
    expect.soft(counts.dub).toBe(beforeMinorCounts.dub);
    expect.soft(counts.printful).toBe(beforeMinorCounts.printful);

    // 3. HumanPartner banned on businessPhone (markHumanBanned without a contact_suppression row)
    const bannedPhone = "+14155550173";
    const bannedPhoneHash = keyedContactHash("phone", bannedPhone, env);
    if (!bannedPhoneHash) throw new Error("Expected bannedPhoneHash");
    const bannedHuman = await store.upsertHuman({
      handleOrEmailHmac: bannedPhoneHash,
      displayLabel: "Banned Rooftop Phone",
      channel: "email",
      role: "venue",
      city: "nyc",
      phoneE164: bannedPhone,
    });
    await store.markHumanBanned(bannedHuman.id, "chargeback_abuse");
    expect(await store.isContactSuppressed(bannedPhoneHash)).toBeNull();

    const bannedDeal = await contractDealViaHttp(srv.url, authHeaders, {
      campaignId: camp.id,
      venueName: "Rooftop Nine",
      contactEmail: "desk@rooftopnine.test",
      businessPhone: bannedPhone,
    });

    const beforeBannedCounts = { ...counts };
    const bannedSendRes = await fetch(`${srv.url}/api/bd/${bannedDeal.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect.soft(bannedSendRes.status).toBe(403);
    expect.soft(counts.resend).toBe(beforeBannedCounts.resend);

    // 4. Venue ships kit cleanly, then opts out before Day-14 mystery audit becomes due
    const auditEmail = "host@bistro14.test";
    const auditDeal = await contractDealViaHttp(srv.url, authHeaders, {
      campaignId: camp.id,
      venueName: "Bistro Fourteen",
      contactEmail: auditEmail,
      businessPhone: "+14155550174",
    });

    const okShipRes = await fetch(`${srv.url}/api/bd/${auditDeal.id}/ship-kit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ printQty: 100 }),
    });
    expect(okShipRes.status).toBe(200);

    const auditUnsubToken = compliance.signUnsubscribeToken(auditEmail, "email", "The Network");
    const auditUnsubRes = await fetch(
      `${srv.url}/api/unsubscribe?token=${encodeURIComponent(auditUnsubToken)}`,
      {
        method: "POST",
        headers: { accept: "application/json" },
      },
    );
    expect(auditUnsubRes.status).toBe(200);

    clock.advance(15 * 86_400_000);
    const beforeAuditCounts = { ...counts };
    const dueAuditSweep = await dispatchDueBdAudits({
      store,
      paidAdapters,
      clock,
      campaignId: camp.id,
      dryRun: false,
    });
    expect.soft(dueAuditSweep.dispatchedDealIds).toEqual([]);
    expect.soft(counts.rentahuman).toBe(beforeAuditCounts.rentahuman);
  });
});
