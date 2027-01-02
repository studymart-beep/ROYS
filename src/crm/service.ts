import { z } from "zod";
import { DatabaseError } from "../db/errors.js";
import {
  domainFromWebsite,
  isUuid,
  normalizeDomain,
  normalizeEmail,
  normalizePhone,
  normalizeSourceUrls,
  normalizeWebsite,
} from "./normalize.js";
import { LEAD_STAGES, type CrmService, type CrmStore } from "./types.js";

const ownerIdSchema = z.string().trim().min(1).max(128);

const metadataSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => Object.keys(value).length <= 50, {
    message: "must have at most 50 keys",
  })
  .refine(
    (value) => {
      try {
        return Buffer.byteLength(JSON.stringify(value), "utf8") <= 8192;
      } catch {
        return false;
      }
    },
    { message: "must be JSON-serializable and at most 8192 bytes" },
  );

const sourceUrlsSchema = z
  .array(z.string().min(1).max(2048))
  .max(20)
  .transform(normalizeSourceUrls);

const nullableText = (max: number) =>
  z.preprocess(
    (value) =>
      typeof value === "string" && value.trim().length === 0 ? null : value,
    z.string().trim().min(1).max(max).nullable().optional(),
  );

const nullableEmail = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z.string().trim().max(320).transform(normalizeEmail).nullable().optional(),
);

const nullablePhone = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z.string().trim().max(60).transform(normalizePhone).nullable().optional(),
);

const nullableUuid = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z.string().refine(isUuid, "must be a UUID").nullable().optional(),
);

const nullableIsoDateTime = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z
    .string()
    .datetime({ offset: true })
    .transform((value) => new Date(value).toISOString())
    .nullable()
    .optional(),
);

const domainField = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z.string().trim().max(2048).transform(normalizeDomain).nullable().optional(),
);

const websiteField = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z.string().trim().max(2048).transform(normalizeWebsite).nullable().optional(),
);

const linkedinField = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0 ? null : value,
  z
    .string()
    .trim()
    .max(2048)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:";
      } catch {
        return false;
      }
    }, "must be an http(s) URL")
    .nullable()
    .optional(),
);

const scoreSchema = z.number().int().min(0).max(100);

const createCompanySchema = z.object({
  name: z.string().trim().min(1).max(200),
  domain: domainField,
  website: websiteField,
  industry: nullableText(120),
  country: nullableText(120),
  description: nullableText(4000),
  sourceUrls: sourceUrlsSchema.optional(),
  metadata: metadataSchema.optional(),
});

const updateCompanySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    domain: domainField,
    website: websiteField,
    industry: nullableText(120),
    country: nullableText(120),
    description: nullableText(4000),
    sourceUrls: sourceUrlsSchema.optional(),
    metadata: metadataSchema.optional(),
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    { message: "at least one field to update is required" },
  );

const createContactSchema = z.object({
  fullName: z.string().trim().min(1).max(200),
  companyId: nullableUuid,
  jobTitle: nullableText(160),
  email: nullableEmail,
  phone: nullablePhone,
  linkedinUrl: linkedinField,
  sourceUrls: sourceUrlsSchema.optional(),
  metadata: metadataSchema.optional(),
});

const updateContactSchema = z
  .object({
    fullName: z.string().trim().min(1).max(200).optional(),
    companyId: nullableUuid,
    jobTitle: nullableText(160),
    email: nullableEmail,
    phone: nullablePhone,
    linkedinUrl: linkedinField,
    sourceUrls: sourceUrlsSchema.optional(),
    metadata: metadataSchema.optional(),
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    { message: "at least one field to update is required" },
  );

const createLeadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  companyId: nullableUuid,
  contactId: nullableUuid,
  stage: z.enum(LEAD_STAGES).optional(),
  score: scoreSchema.optional(),
  priority: scoreSchema.optional(),
  qualificationSummary: nullableText(4000),
  qualification: metadataSchema.optional(),
  sourceUrls: sourceUrlsSchema.optional(),
  dedupeKey: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
      "must be 1-200 characters of letters, digits, dot, underscore, colon or hyphen",
    )
    .nullable()
    .optional(),
  nextFollowUpAt: nullableIsoDateTime,
});

const updateLeadSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    companyId: nullableUuid,
    contactId: nullableUuid,
    stage: z.enum(LEAD_STAGES).optional(),
    score: scoreSchema.optional(),
    priority: scoreSchema.optional(),
    qualificationSummary: nullableText(4000),
    qualification: metadataSchema.optional(),
    sourceUrls: sourceUrlsSchema.optional(),
    dedupeKey: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
        "must be 1-200 characters of letters, digits, dot, underscore, colon or hyphen",
      )
      .nullable()
      .optional(),
    nextFollowUpAt: nullableIsoDateTime,
    lastContactedAt: nullableIsoDateTime,
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    { message: "at least one field to update is required" },
  );

const companySearchSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  industry: z.string().trim().min(1).max(120).optional(),
  country: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

const contactSearchSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  companyId: z.string().refine(isUuid, "must be a UUID").optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

const leadSearchSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  stage: z.enum(LEAD_STAGES).optional(),
  companyId: z.string().refine(isUuid, "must be a UUID").optional(),
  contactId: z.string().refine(isUuid, "must be a UUID").optional(),
  minPriority: scoreSchema.optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

const noteSchema = z.object({
  entityType: z.enum(["company", "contact", "lead"]),
  entityId: z.string().refine(isUuid, "must be a UUID"),
  content: z.string().trim().min(1).max(8000),
});

const listNotesSchema = z.object({
  entityType: z.enum(["company", "contact", "lead"]),
  entityId: z.string().refine(isUuid, "must be a UUID"),
  limit: z.number().int().min(1).max(50).default(20),
});

const listActivitiesSchema = z.object({
  leadId: z.string().refine(isUuid, "must be a UUID"),
  limit: z.number().int().min(1).max(100).default(50),
});

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "input";
      return `${field} ${issue.message}`;
    })
    .join("; ");
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid ${label}: ${formatIssues(result.error)}`);
  }
  return result.data;
}

function parseOwnerId(ownerId: string): string {
  return parseInput(ownerIdSchema, ownerId, "owner id");
}

function parseId(value: string, label: string): string {
  return parseInput(z.string().refine(isUuid, "must be a UUID"), value, label);
}

function isConflict(error: unknown): boolean {
  return error instanceof DatabaseError && error.code === "conflict";
}

function compactPatch<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}

export function createCrmService(store: CrmStore): CrmService {
  async function createCompany(ownerId: string, input: unknown) {
    const owner = parseOwnerId(ownerId);
    const parsed = parseInput(createCompanySchema, input, "company input");
    const domain =
      parsed.domain ??
      (parsed.website ? domainFromWebsite(parsed.website) : null);

    if (domain !== null) {
      const existing = await store.findCompanyByDomain(owner, domain);
      if (existing !== null) return { company: existing, created: false };
    }

    const createInput = {
      name: parsed.name,
      domain,
      website: parsed.website ?? null,
      industry: parsed.industry ?? null,
      country: parsed.country ?? null,
      description: parsed.description ?? null,
      sourceUrls: parsed.sourceUrls ?? [],
      metadata: parsed.metadata ?? {},
    };

    try {
      const company = await store.createCompany(owner, createInput);
      return { company, created: true };
    } catch (error) {
      if (domain !== null && isConflict(error)) {
        const existing = await store.findCompanyByDomain(owner, domain);
        if (existing !== null) return { company: existing, created: false };
      }
      throw error;
    }
  }

  return {
    createCompany,

    async updateCompany(ownerId, companyId, patch) {
      const owner = parseOwnerId(ownerId);
      const id = parseId(companyId, "company id");
      const parsed = parseInput(updateCompanySchema, patch, "company update");
      const existing = await store.getCompany(owner, id);
      if (existing === null) throw new Error("Company not found");

      const compacted = compactPatch({
        name: parsed.name,
        domain: parsed.domain,
        website: parsed.website,
        industry: parsed.industry,
        country: parsed.country,
        description: parsed.description,
        sourceUrls: parsed.sourceUrls,
        metadata: parsed.metadata,
      });
      if (
        typeof compacted.website === "string" &&
        (compacted.domain === undefined || compacted.domain === null)
      ) {
        compacted.domain = domainFromWebsite(compacted.website);
      }
      const updated = await store.updateCompany(owner, id, compacted);
      if (updated === null) throw new Error("Company not found");
      return updated;
    },

    async getCompany(ownerId, companyId) {
      const owner = parseOwnerId(ownerId);
      const id = parseId(companyId, "company id");
      const company = await store.getCompany(owner, id);
      if (company === null) throw new Error("Company not found");
      return company;
    },

    async searchCompanies(ownerId, filters) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(
        companySearchSchema,
        filters ?? {},
        "company search",
      );
      return store.searchCompanies(owner, parsed);
    },

    async createContact(ownerId, input) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(createContactSchema, input, "contact input");

      if (parsed.companyId != null) {
        const company = await store.getCompany(owner, parsed.companyId);
        if (company === null) throw new Error("Referenced company not found");
      }

      if (parsed.email != null) {
        const existing = await store.findContactByEmail(owner, parsed.email);
        if (existing !== null) return { contact: existing, created: false };
      }
      if (parsed.phone != null) {
        const existing = await store.findContactByPhone(owner, parsed.phone);
        if (existing !== null) return { contact: existing, created: false };
      }

      try {
        const contact = await store.createContact(owner, {
          fullName: parsed.fullName,
          companyId: parsed.companyId ?? null,
          jobTitle: parsed.jobTitle ?? null,
          email: parsed.email ?? null,
          phone: parsed.phone ?? null,
          linkedinUrl: parsed.linkedinUrl ?? null,
          sourceUrls: parsed.sourceUrls ?? [],
          metadata: parsed.metadata ?? {},
        });
        return { contact, created: true };
      } catch (error) {
        if (isConflict(error)) {
          const existing =
            (parsed.email != null
              ? await store.findContactByEmail(owner, parsed.email)
              : null) ??
            (parsed.phone != null
              ? await store.findContactByPhone(owner, parsed.phone)
              : null);
          if (existing !== null) return { contact: existing, created: false };
        }
        throw error;
      }
    },

    async updateContact(ownerId, contactId, patch) {
      const owner = parseOwnerId(ownerId);
      const id = parseId(contactId, "contact id");
      const parsed = parseInput(updateContactSchema, patch, "contact update");
      const existing = await store.getContact(owner, id);
      if (existing === null) throw new Error("Contact not found");

      if (parsed.companyId != null) {
        const company = await store.getCompany(owner, parsed.companyId);
        if (company === null) throw new Error("Referenced company not found");
      }

      const updated = await store.updateContact(
        owner,
        id,
        compactPatch({
          fullName: parsed.fullName,
          companyId: parsed.companyId,
          jobTitle: parsed.jobTitle,
          email: parsed.email,
          phone: parsed.phone,
          linkedinUrl: parsed.linkedinUrl,
          sourceUrls: parsed.sourceUrls,
          metadata: parsed.metadata,
        }),
      );
      if (updated === null) throw new Error("Contact not found");
      return updated;
    },

    async getContact(ownerId, contactId) {
      const owner = parseOwnerId(ownerId);
      const id = parseId(contactId, "contact id");
      const contact = await store.getContact(owner, id);
      if (contact === null) throw new Error("Contact not found");
      return contact;
    },

    async searchContacts(ownerId, filters) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(
        contactSearchSchema,
        filters ?? {},
        "contact search",
      );
      return store.searchContacts(owner, parsed);
    },

    async createLead(ownerId, input) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(createLeadSchema, input, "lead input");

      if (parsed.companyId != null) {
        const company = await store.getCompany(owner, parsed.companyId);
        if (company === null) throw new Error("Referenced company not found");
      }
      if (parsed.contactId != null) {
        const contact = await store.getContact(owner, parsed.contactId);
        if (contact === null) throw new Error("Referenced contact not found");
      }

      const dedupeKey = parsed.dedupeKey ?? null;
      if (dedupeKey !== null) {
        const existing = await store.findLeadByDedupeKey(owner, dedupeKey);
        if (existing !== null) return { lead: existing, created: false };
      }

      try {
        const lead = await store.createLead(owner, {
          title: parsed.title,
          companyId: parsed.companyId ?? null,
          contactId: parsed.contactId ?? null,
          stage: parsed.stage ?? "new",
          score: parsed.score ?? 0,
          priority: parsed.priority ?? 0,
          qualificationSummary: parsed.qualificationSummary ?? null,
          qualification: parsed.qualification ?? {},
          sourceUrls: parsed.sourceUrls ?? [],
          dedupeKey,
          nextFollowUpAt: parsed.nextFollowUpAt ?? null,
        });
        await store.createActivity(owner, {
          leadId: lead.id,
          activityType: "created",
          summary: `Lead created at stage ${lead.stage}`,
        });
        return { lead, created: true };
      } catch (error) {
        if (dedupeKey !== null && isConflict(error)) {
          const existing = await store.findLeadByDedupeKey(owner, dedupeKey);
          if (existing !== null) return { lead: existing, created: false };
        }
        throw error;
      }
    },

    async updateLead(ownerId, leadId, patch) {
      const owner = parseOwnerId(ownerId);
      const id = parseId(leadId, "lead id");
      const parsed = parseInput(updateLeadSchema, patch, "lead update");
      const existing = await store.getLead(owner, id);
      if (existing === null) throw new Error("Lead not found");

      if (parsed.companyId != null && parsed.companyId !== existing.companyId) {
        const company = await store.getCompany(owner, parsed.companyId);
        if (company === null) throw new Error("Referenced company not found");
      }
      if (parsed.contactId != null && parsed.contactId !== existing.contactId) {
        const contact = await store.getContact(owner, parsed.contactId);
        if (contact === null) throw new Error("Referenced contact not found");
      }

      const compacted = compactPatch({
        title: parsed.title,
        companyId: parsed.companyId,
        contactId: parsed.contactId,
        stage: parsed.stage,
        score: parsed.score,
        priority: parsed.priority,
        qualificationSummary: parsed.qualificationSummary,
        qualification: parsed.qualification,
        sourceUrls: parsed.sourceUrls,
        dedupeKey: parsed.dedupeKey,
        nextFollowUpAt: parsed.nextFollowUpAt,
        lastContactedAt: parsed.lastContactedAt,
      });
      const updated = await store.updateLead(owner, id, compacted);
      if (updated === null) throw new Error("Lead not found");

      const changedFields = Object.keys(compacted);
      if (parsed.stage !== undefined && parsed.stage !== existing.stage) {
        await store.createActivity(owner, {
          leadId: id,
          activityType: "stage_changed",
          summary: `Stage changed from ${existing.stage} to ${updated.stage}`,
          metadata: { from: existing.stage, to: updated.stage },
        });
      }
      if (
        parsed.nextFollowUpAt !== undefined &&
        parsed.nextFollowUpAt !== existing.nextFollowUpAt
      ) {
        await store.createActivity(owner, {
          leadId: id,
          activityType: "follow_up_scheduled",
          summary:
            parsed.nextFollowUpAt === null
              ? "Follow-up cleared"
              : `Follow-up scheduled for ${parsed.nextFollowUpAt}`,
          ...(parsed.nextFollowUpAt !== null
            ? { metadata: { next_follow_up_at: parsed.nextFollowUpAt } }
            : {}),
        });
      }
      if (
        parsed.lastContactedAt !== undefined &&
        parsed.lastContactedAt !== null
      ) {
        await store.createActivity(owner, {
          leadId: id,
          activityType: "contacted",
          summary: `Contacted at ${parsed.lastContactedAt}`,
        });
      }
      const otherChanged = changedFields.filter(
        (field) =>
          !["stage", "nextFollowUpAt", "lastContactedAt"].includes(field),
      );
      if (otherChanged.length > 0) {
        await store.createActivity(owner, {
          leadId: id,
          activityType: "updated",
          summary: `Updated fields: ${otherChanged.join(", ")}`,
          metadata: { fields: otherChanged },
        });
      }

      return updated;
    },

    async getLead(ownerId, leadId) {
      const owner = parseOwnerId(ownerId);
      const id = parseId(leadId, "lead id");
      const lead = await store.getLead(owner, id);
      if (lead === null) throw new Error("Lead not found");
      const [notes, activities] = await Promise.all([
        store.listNotes(owner, "lead", id, 50),
        store.listLeadActivities(owner, id, 100),
      ]);
      return { lead, notes, activities };
    },

    async searchLeads(ownerId, filters) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(leadSearchSchema, filters ?? {}, "lead search");
      return store.searchLeads(owner, parsed);
    },

    async addNote(ownerId, input) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(noteSchema, input, "note input");
      const exists = await store.entityExists(
        owner,
        parsed.entityType,
        parsed.entityId,
      );
      if (!exists) throw new Error(`${parsed.entityType} not found`);
      const note = await store.createNote(owner, parsed);
      if (parsed.entityType === "lead") {
        await store.createActivity(owner, {
          leadId: parsed.entityId,
          activityType: "note_added",
          summary: "Note added to lead",
        });
      }
      return note;
    },

    async listNotes(ownerId, input) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(listNotesSchema, input, "note list query");
      const exists = await store.entityExists(
        owner,
        parsed.entityType,
        parsed.entityId,
      );
      if (!exists) throw new Error(`${parsed.entityType} not found`);
      return store.listNotes(
        owner,
        parsed.entityType,
        parsed.entityId,
        parsed.limit,
      );
    },

    async listLeadActivities(ownerId, input) {
      const owner = parseOwnerId(ownerId);
      const parsed = parseInput(
        listActivitiesSchema,
        input,
        "lead activity query",
      );
      const lead = await store.getLead(owner, parsed.leadId);
      if (lead === null) throw new Error("Lead not found");
      return store.listLeadActivities(owner, parsed.leadId, parsed.limit);
    },
  };
}
