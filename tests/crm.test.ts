import { describe, expect, it } from "vitest";
import {
  createToolRegistry,
  executeTool,
  type ToolContext,
} from "../src/ai/tools.js";
import { createLogger } from "../src/core/logger.js";
import { createSupabaseDatabase } from "../src/db/client.js";
import { createSupabaseCrmStore } from "../src/db/crm-store.js";
import { createCrmService } from "../src/crm/service.js";
import { createCrmTools } from "../src/crm/tools.js";
import {
  createFakeSupabase,
  type FakeSupabase,
} from "./helpers/fake-supabase.js";

const OWNER_A = "9000000001";
const OWNER_B = "999999999";
const CHAT_ID = 777;

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function setup(fake: FakeSupabase = createFakeSupabase()) {
  const db = createSupabaseDatabase({
    url: "https://fake-project.supabase.co",
    serviceRoleKey: "sb_secret_synthetic_crm_0123456789",
    fetchImpl: fake.fetch,
  });
  const store = createSupabaseCrmStore({ db, retry: fastRetry });
  const service = createCrmService(store);
  const logger = createLogger({ level: "error", write: () => {} });
  const registry = createToolRegistry(createCrmTools(service));
  const context: ToolContext = {
    logger,
    source: { ownerId: OWNER_A, chatId: CHAT_ID },
  };
  return { fake, db, store, service, registry, context, logger };
}

async function tool(
  registry: ReturnType<typeof createToolRegistry>,
  context: ToolContext,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await executeTool(registry, { name, args }, context);
  expect(result.ok, result.error).toBe(true);
  return JSON.parse(result.output ?? "{}") as Record<string, unknown>;
}

describe("CRM service and Supabase store", () => {
  it("creates normalized companies, deduplicates domains per owner and preserves provenance", async () => {
    const { service, fake } = setup();

    const first = await service.createCompany(OWNER_A, {
      name: "  Acme Roofing  ",
      website: "https://www.AcmeRoofing.com/about#team",
      industry: "Roofing",
      country: "United Kingdom",
      description: "Local roofing company",
      sourceUrls: ["https://www.acmeroofing.com/about#team"],
      metadata: { discoveredVia: "owner" },
    });
    expect(first.created).toBe(true);
    expect(first.company).toMatchObject({
      ownerId: OWNER_A,
      name: "Acme Roofing",
      domain: "acmeroofing.com",
      website: "https://www.acmeroofing.com/about",
      sourceUrls: ["https://www.acmeroofing.com/about"],
    });

    const duplicate = await service.createCompany(OWNER_A, {
      name: "Acme Roofing Ltd",
      domain: "ACMEroofing.com",
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.company.id).toBe(first.company.id);

    const otherOwner = await service.createCompany(OWNER_B, {
      name: "Acme Roofing",
      domain: "acmeroofing.com",
    });
    expect(otherOwner.created).toBe(true);
    expect(otherOwner.company.id).not.toBe(first.company.id);
    expect(fake.state.companies).toHaveLength(2);
  });

  it("updates companies and rejects cross-owner access", async () => {
    const { service } = setup();
    const { company } = await service.createCompany(OWNER_A, {
      name: "Northwind",
      website: "https://northwind.example",
    });

    const updated = await service.updateCompany(OWNER_A, company.id, {
      industry: "HVAC",
      website: "https://www.northwind-hvac.example/",
    });
    expect(updated.industry).toBe("HVAC");
    expect(updated.domain).toBe("northwind-hvac.example");

    await expect(
      service.updateCompany(OWNER_B, company.id, { industry: "Nope" }),
    ).rejects.toThrow(/Company not found/);
    await expect(service.getCompany(OWNER_B, company.id)).rejects.toThrow(
      /Company not found/,
    );
    await expect(
      service.updateCompany(OWNER_A, company.id, {}),
    ).rejects.toThrow(/at least one field/);
  });

  it("validates CRM input and normalizes emails and phone numbers", async () => {
    const { service } = setup();
    const { company } = await service.createCompany(OWNER_A, {
      name: "Bright Smile Dental",
    });

    await expect(service.createCompany(OWNER_A, { name: "" })).rejects.toThrow(
      /Invalid company input/,
    );
    await expect(
      service.createCompany(OWNER_A, {
        name: "Bad Website",
        website: "ftp://example.com",
      }),
    ).rejects.toThrow(/website/);
    await expect(
      service.createCompany(OWNER_A, {
        name: "Generic",
        domain: "not a domain",
      }),
    ).rejects.toThrow(/domain/);

    const first = await service.createContact(OWNER_A, {
      fullName: " Dr Jane Doe ",
      companyId: company.id,
      email: " JANE@Example.COM ",
      phone: "+44 (0) 20 7946 0000",
      jobTitle: "Practice Manager",
      sourceUrls: ["https://brightsmile.example/contact"],
    });
    expect(first.created).toBe(true);
    expect(first.contact).toMatchObject({
      companyId: company.id,
      fullName: "Dr Jane Doe",
      email: "jane@example.com",
      phone: "+4402079460000",
    });

    const emailDuplicate = await service.createContact(OWNER_A, {
      fullName: "Another Name",
      email: "jane@example.com",
    });
    expect(emailDuplicate.created).toBe(false);
    expect(emailDuplicate.contact.id).toBe(first.contact.id);

    const phoneDuplicate = await service.createContact(OWNER_A, {
      fullName: "Phone Match",
      phone: "+44 0 20 7946 0000",
    });
    expect(phoneDuplicate.created).toBe(false);
    expect(phoneDuplicate.contact.id).toBe(first.contact.id);

    await expect(
      service.createContact(OWNER_A, {
        fullName: "Ghost",
        companyId: "123e4567-e89b-12d3-a456-426614174000",
      }),
    ).rejects.toThrow(/Referenced company not found/);

    await expect(
      service.createContact(OWNER_A, { fullName: "Bad", email: "nope" }),
    ).rejects.toThrow(/invalid email/);
  });

  it("manages leads with dedupe, stage/follow-up/contact activity history and notes", async () => {
    const { service, fake } = setup();
    const { company } = await service.createCompany(OWNER_A, {
      name: "Cedar & Co",
      website: "https://cedar.example",
    });
    const { contact } = await service.createContact(OWNER_A, {
      fullName: "Sam Owner",
      companyId: company.id,
      email: "sam@cedar.example",
    });

    const created = await service.createLead(OWNER_A, {
      title: "Cedar & Co website redesign",
      companyId: company.id,
      contactId: contact.id,
      stage: "qualified",
      score: 80,
      priority: 70,
      qualificationSummary: "Owner confirmed budget and timeline",
      qualification: { budget: "confirmed" },
      sourceUrls: ["https://cedar.example"],
      dedupeKey: "lead:cedar-redesign",
      nextFollowUpAt: "2027-01-05T09:00:00+00:00",
    });
    expect(created.created).toBe(true);
    expect(created.lead).toMatchObject({
      ownerId: OWNER_A,
      stage: "qualified",
      priority: 70,
      dedupeKey: "lead:cedar-redesign",
      nextFollowUpAt: "2027-01-05T09:00:00.000Z",
    });

    const duplicate = await service.createLead(OWNER_A, {
      title: "Duplicate",
      dedupeKey: "lead:cedar-redesign",
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.lead.id).toBe(created.lead.id);

    const updated = await service.updateLead(OWNER_A, created.lead.id, {
      stage: "contacted",
      lastContactedAt: "2027-01-02T12:00:00Z",
      nextFollowUpAt: "2027-01-09T09:00:00Z",
      priority: 90,
    });
    expect(updated).toMatchObject({
      stage: "contacted",
      priority: 90,
      lastContactedAt: "2027-01-02T12:00:00.000Z",
    });

    const note = await service.addNote(OWNER_A, {
      entityType: "lead",
      entityId: created.lead.id,
      content: "Owner asked for a proposal by Friday.",
    });
    expect(note.content).toContain("proposal");

    const detail = await service.getLead(OWNER_A, created.lead.id);
    expect(detail.notes.map((item) => item.content)).toEqual([
      "Owner asked for a proposal by Friday.",
    ]);
    expect(detail.activities.map((item) => item.activityType).sort()).toEqual(
      [
        "contacted",
        "created",
        "follow_up_scheduled",
        "note_added",
        "stage_changed",
        "updated",
      ].sort(),
    );
    const followUpActivity = detail.activities.find(
      (item) => item.activityType === "follow_up_scheduled",
    );
    expect(followUpActivity?.summary).toContain("2027-01-09T09:00:00.000Z");

    // Cross-owner lead access fails; owner B cannot attach notes or activity.
    await expect(service.getLead(OWNER_B, created.lead.id)).rejects.toThrow(
      /Lead not found/,
    );
    await expect(
      service.addNote(OWNER_B, {
        entityType: "lead",
        entityId: created.lead.id,
        content: "should fail",
      }),
    ).rejects.toThrow(/lead not found/);

    // Updating only a field that records no new activity still succeeds.
    const unchangedStage = await service.updateLead(OWNER_A, created.lead.id, {
      score: 85,
    });
    expect(unchangedStage.score).toBe(85);

    expect(fake.state.leadActivities.length).toBeGreaterThanOrEqual(6);
    expect(fake.state.crmNotes).toHaveLength(1);
  });

  it("searches companies, contacts and leads with validated filters", async () => {
    const { service } = setup();
    const { company: acme } = await service.createCompany(OWNER_A, {
      name: "Acme Plumbing",
      industry: "Plumbing",
      country: "United Kingdom",
    });
    await service.createCompany(OWNER_A, {
      name: "Beta Electrical",
      industry: "Electrical",
      country: "Ireland",
    });
    const { contact } = await service.createContact(OWNER_A, {
      fullName: "Alex Smith",
      companyId: acme.id,
      email: "alex@acme.example",
    });
    const { lead: high } = await service.createLead(OWNER_A, {
      title: "Acme boiler upgrade",
      companyId: acme.id,
      contactId: contact.id,
      stage: "meeting",
      priority: 80,
    });
    const { lead: low } = await service.createLead(OWNER_A, {
      title: "Beta rewire",
      stage: "new",
      priority: 20,
    });
    // Owner B data must never appear in owner A searches.
    await service.createCompany(OWNER_B, { name: "Acme Plumbing" });
    await service.createLead(OWNER_B, {
      title: "Acme boiler upgrade",
      stage: "meeting",
      priority: 99,
    });

    expect(
      (await service.searchCompanies(OWNER_A, { query: "acme" })).map(
        (item) => item.name,
      ),
    ).toEqual(["Acme Plumbing"]);
    expect(
      await service.searchCompanies(OWNER_A, {
        industry: "electrical",
        country: "ireland",
      }),
    ).toHaveLength(1);
    expect(
      (await service.searchContacts(OWNER_A, { query: "acme.example" })).map(
        (item) => item.id,
      ),
    ).toEqual([contact.id]);
    expect(
      (await service.searchLeads(OWNER_A, { stage: "meeting" })).map(
        (item) => item.id,
      ),
    ).toEqual([high.id]);
    expect(
      (await service.searchLeads(OWNER_A, { minPriority: 50 })).map(
        (item) => item.id,
      ),
    ).toEqual([high.id]);
    expect(await service.searchLeads(OWNER_A, { query: "nothing" })).toEqual(
      [],
    );
    expect(
      (await service.searchLeads(OWNER_A, { limit: 1 })).map((item) => item.id),
    ).toEqual([high.id]);
    expect(low.id).not.toBe(high.id);
  });
});

describe("CRM tools", () => {
  it("registers the expected owner-scoped tools", () => {
    const { registry } = setup();
    expect(registry.declarations().map((item) => item.name)).toEqual([
      "create_company",
      "update_company",
      "search_companies",
      "create_contact",
      "update_contact",
      "search_contacts",
      "create_lead",
      "update_lead",
      "get_lead",
      "search_leads",
      "add_crm_note",
      "list_crm_notes",
    ]);
  });

  it("executes CRM tools with trusted owner context and returns structured JSON", async () => {
    const { registry, context, fake } = setup();
    const createdCompany = await tool(registry, context, "create_company", {
      name: "Tool Test Ltd",
      website: "https://tooltest.example",
      source_urls: ["https://tooltest.example"],
    });
    const company = createdCompany.company as { id: string };
    expect(company.id).toMatch(/^[0-9a-f-]{36}$/);

    const createdLead = await tool(registry, context, "create_lead", {
      title: "Tool Test opportunity",
      company_id: company.id,
      score: 60,
      priority: 75,
      qualification_summary: "Owner confirmed interest",
      source_urls: ["https://tooltest.example"],
      dedupe_key: "lead:tool-test",
    });
    expect(createdLead.created).toBe(true);

    const searched = await tool(registry, context, "search_leads", {
      min_priority: 50,
    });
    expect(searched.count).toBe(1);

    const got = await tool(registry, context, "get_lead", {
      lead_id: (createdLead.lead as { id: string }).id,
    });
    expect((got.lead as { title: string }).title).toBe("Tool Test opportunity");

    await tool(registry, context, "add_crm_note", {
      entity_type: "company",
      entity_id: company.id,
      content: "Called reception; no answer.",
    });
    const notes = await tool(registry, context, "list_crm_notes", {
      entity_type: "company",
      entity_id: company.id,
    });
    expect(notes.count).toBe(1);

    const updated = await tool(registry, context, "update_lead", {
      lead_id: (createdLead.lead as { id: string }).id,
      stage: "follow_up",
    });
    expect((updated.lead as { stage: string }).stage).toBe("follow_up");

    expect(fake.state.companies[0]).toMatchObject({
      owner_id: OWNER_A,
      source_urls: ["https://tooltest.example/"],
    });
  });

  it("rejects calls without owner context and invalid arguments", async () => {
    const { registry, context, logger } = setup();
    const anonymous: ToolContext = { logger };
    const denied = await executeTool(
      registry,
      { name: "search_companies", args: {} },
      anonymous,
    );
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/owner context/);

    const invalid = await executeTool(
      registry,
      { name: "create_lead", args: { score: 500 } },
      context,
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toMatch(/Invalid arguments/);

    const badUuid = await executeTool(
      registry,
      { name: "get_lead", args: { lead_id: "not-a-uuid" } },
      context,
    );
    expect(badUuid.ok).toBe(false);
    expect(badUuid.error).toMatch(/Invalid arguments/);
  });
});
