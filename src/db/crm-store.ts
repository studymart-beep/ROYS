import type { RoysDatabase } from "./client.js";
import { DatabaseError, throwIfDatabaseError } from "./errors.js";
import { withDatabaseRetry, type RetryConfig } from "./retry.js";
import type {
  CompanyRecord,
  ContactRecord,
  CrmEntityType,
  CrmNoteRecord,
  CrmStore,
  LeadActivityRecord,
  LeadRecord,
  LeadStage,
} from "../crm/types.js";

export interface SupabaseCrmStoreOptions {
  db: RoysDatabase;
  retry?: RetryConfig;
}

const COMPANY_COLUMNS = [
  "id",
  "owner_id",
  "name",
  "domain",
  "website",
  "industry",
  "country",
  "description",
  "source_urls",
  "metadata",
  "created_at",
  "updated_at",
].join(", ");

const CONTACT_COLUMNS = [
  "id",
  "owner_id",
  "company_id",
  "full_name",
  "job_title",
  "email",
  "phone",
  "linkedin_url",
  "source_urls",
  "metadata",
  "created_at",
  "updated_at",
].join(", ");

const LEAD_COLUMNS = [
  "id",
  "owner_id",
  "company_id",
  "contact_id",
  "title",
  "stage",
  "score",
  "priority",
  "qualification_summary",
  "qualification",
  "source_urls",
  "dedupe_key",
  "next_follow_up_at",
  "last_contacted_at",
  "created_at",
  "updated_at",
].join(", ");

const NOTE_COLUMNS =
  "id, owner_id, entity_type, entity_id, content, created_at";
const ACTIVITY_COLUMNS =
  "id, owner_id, lead_id, activity_type, summary, metadata, created_at";

function schemaError(operation: string): DatabaseError {
  return new DatabaseError("schema", { operation, attempts: 1 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstRow(data: unknown, operation: string): Record<string, unknown> {
  if (Array.isArray(data)) {
    const first: unknown = data[0];
    if (!isRecord(first)) throw schemaError(operation);
    return first;
  }
  if (!isRecord(data)) throw schemaError(operation);
  return data;
}

function optionalRows(
  data: unknown,
  operation: string,
): Record<string, unknown>[] {
  if (!Array.isArray(data)) throw schemaError(operation);
  return data.map((row) => {
    if (!isRecord(row)) throw schemaError(operation);
    return row;
  });
}

function requireString(
  value: unknown,
  operation: string,
  allowEmpty = false,
): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw schemaError(operation);
  }
  return value;
}

function nullableString(value: unknown, operation: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw schemaError(operation);
  return value;
}

function requireNumber(
  value: unknown,
  operation: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw schemaError(operation);
  }
  return value;
}

function jsonObject(
  value: unknown,
  operation: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw schemaError(operation);
  return { ...value };
}

function jsonStringArray(value: unknown, operation: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    throw schemaError(operation);
  }
  return [...value];
}

function parseCompany(
  row: Record<string, unknown>,
  operation: string,
): CompanyRecord {
  const ownerId = requireString(row.owner_id, operation);
  return {
    id: requireString(row.id, operation),
    ownerId,
    name: requireString(row.name, operation),
    domain: nullableString(row.domain, operation),
    website: nullableString(row.website, operation),
    industry: nullableString(row.industry, operation),
    country: nullableString(row.country, operation),
    description: nullableString(row.description, operation),
    sourceUrls: jsonStringArray(row.source_urls, operation),
    metadata: jsonObject(row.metadata, operation),
    createdAt: requireString(row.created_at, operation),
    updatedAt: requireString(row.updated_at, operation),
  };
}

function parseContact(
  row: Record<string, unknown>,
  operation: string,
): ContactRecord {
  return {
    id: requireString(row.id, operation),
    ownerId: requireString(row.owner_id, operation),
    companyId: nullableString(row.company_id, operation),
    fullName: requireString(row.full_name, operation),
    jobTitle: nullableString(row.job_title, operation),
    email: nullableString(row.email, operation),
    phone: nullableString(row.phone, operation),
    linkedinUrl: nullableString(row.linkedin_url, operation),
    sourceUrls: jsonStringArray(row.source_urls, operation),
    metadata: jsonObject(row.metadata, operation),
    createdAt: requireString(row.created_at, operation),
    updatedAt: requireString(row.updated_at, operation),
  };
}

const STAGES = new Set<LeadStage>([
  "new",
  "researching",
  "qualified",
  "contacted",
  "follow_up",
  "meeting",
  "proposal",
  "negotiation",
  "won",
  "lost",
]);

function parseLead(
  row: Record<string, unknown>,
  operation: string,
): LeadRecord {
  if (typeof row.stage !== "string" || !STAGES.has(row.stage as LeadStage)) {
    throw schemaError(operation);
  }
  return {
    id: requireString(row.id, operation),
    ownerId: requireString(row.owner_id, operation),
    companyId: nullableString(row.company_id, operation),
    contactId: nullableString(row.contact_id, operation),
    title: requireString(row.title, operation),
    stage: row.stage as LeadStage,
    score: requireNumber(row.score, operation, 0, 100),
    priority: requireNumber(row.priority, operation, 0, 100),
    qualificationSummary: nullableString(row.qualification_summary, operation),
    qualification: jsonObject(row.qualification, operation),
    sourceUrls: jsonStringArray(row.source_urls, operation),
    dedupeKey: nullableString(row.dedupe_key, operation),
    nextFollowUpAt: nullableString(row.next_follow_up_at, operation),
    lastContactedAt: nullableString(row.last_contacted_at, operation),
    createdAt: requireString(row.created_at, operation),
    updatedAt: requireString(row.updated_at, operation),
  };
}

function parseNote(
  row: Record<string, unknown>,
  operation: string,
): CrmNoteRecord {
  const entityType = requireString(row.entity_type, operation);
  if (
    entityType !== "company" &&
    entityType !== "contact" &&
    entityType !== "lead"
  ) {
    throw schemaError(operation);
  }
  return {
    id: requireString(row.id, operation),
    ownerId: requireString(row.owner_id, operation),
    entityType,
    entityId: requireString(row.entity_id, operation),
    content: requireString(row.content, operation),
    createdAt: requireString(row.created_at, operation),
  };
}

const ACTIVITY_TYPES = new Set([
  "created",
  "updated",
  "stage_changed",
  "note_added",
  "contacted",
  "follow_up_scheduled",
]);

function parseActivity(
  row: Record<string, unknown>,
  operation: string,
): LeadActivityRecord {
  const activityType = requireString(row.activity_type, operation);
  if (!ACTIVITY_TYPES.has(activityType)) throw schemaError(operation);
  return {
    id: requireString(row.id, operation),
    ownerId: requireString(row.owner_id, operation),
    leadId: requireString(row.lead_id, operation),
    activityType: activityType as LeadActivityRecord["activityType"],
    summary: requireString(row.summary, operation),
    metadata: jsonObject(row.metadata, operation),
    createdAt: requireString(row.created_at, operation),
  };
}

function toCompanyRow(
  ownerId: string,
  input: {
    name?: string;
    domain?: string | null;
    website?: string | null;
    industry?: string | null;
    country?: string | null;
    description?: string | null;
    sourceUrls?: string[];
    metadata?: Record<string, unknown>;
  },
): Record<string, unknown> {
  const row: Record<string, unknown> = { owner_id: ownerId };
  if (input.name !== undefined) row.name = input.name;
  if (input.domain !== undefined) row.domain = input.domain;
  if (input.website !== undefined) row.website = input.website;
  if (input.industry !== undefined) row.industry = input.industry;
  if (input.country !== undefined) row.country = input.country;
  if (input.description !== undefined) row.description = input.description;
  if (input.sourceUrls !== undefined) row.source_urls = input.sourceUrls;
  if (input.metadata !== undefined) row.metadata = input.metadata;
  return row;
}

function toContactRow(
  ownerId: string,
  input: {
    fullName?: string;
    companyId?: string | null;
    jobTitle?: string | null;
    email?: string | null;
    phone?: string | null;
    linkedinUrl?: string | null;
    sourceUrls?: string[];
    metadata?: Record<string, unknown>;
  },
): Record<string, unknown> {
  const row: Record<string, unknown> = { owner_id: ownerId };
  if (input.fullName !== undefined) row.full_name = input.fullName;
  if (input.companyId !== undefined) row.company_id = input.companyId;
  if (input.jobTitle !== undefined) row.job_title = input.jobTitle;
  if (input.email !== undefined) row.email = input.email;
  if (input.phone !== undefined) row.phone = input.phone;
  if (input.linkedinUrl !== undefined) row.linkedin_url = input.linkedinUrl;
  if (input.sourceUrls !== undefined) row.source_urls = input.sourceUrls;
  if (input.metadata !== undefined) row.metadata = input.metadata;
  return row;
}

function toLeadRow(
  ownerId: string,
  input: {
    title?: string;
    companyId?: string | null;
    contactId?: string | null;
    stage?: LeadStage;
    score?: number;
    priority?: number;
    qualificationSummary?: string | null;
    qualification?: Record<string, unknown>;
    sourceUrls?: string[];
    dedupeKey?: string | null;
    nextFollowUpAt?: string | null;
    lastContactedAt?: string | null;
  },
): Record<string, unknown> {
  const row: Record<string, unknown> = { owner_id: ownerId };
  if (input.title !== undefined) row.title = input.title;
  if (input.companyId !== undefined) row.company_id = input.companyId;
  if (input.contactId !== undefined) row.contact_id = input.contactId;
  if (input.stage !== undefined) row.stage = input.stage;
  if (input.score !== undefined) row.score = input.score;
  if (input.priority !== undefined) row.priority = input.priority;
  if (input.qualificationSummary !== undefined) {
    row.qualification_summary = input.qualificationSummary;
  }
  if (input.qualification !== undefined) {
    row.qualification = input.qualification;
  }
  if (input.sourceUrls !== undefined) row.source_urls = input.sourceUrls;
  if (input.dedupeKey !== undefined) row.dedupe_key = input.dedupeKey;
  if (input.nextFollowUpAt !== undefined) {
    row.next_follow_up_at = input.nextFollowUpAt;
  }
  if (input.lastContactedAt !== undefined) {
    row.last_contacted_at = input.lastContactedAt;
  }
  return row;
}

export function createSupabaseCrmStore(
  options: SupabaseCrmStoreOptions,
): CrmStore {
  const { db, retry } = options;

  async function query<T>(
    operation: string,
    run: () => PromiseLike<{
      data: unknown;
      error: unknown;
      status?: number;
    }>,
    parse: (data: unknown) => T,
  ): Promise<T> {
    return withDatabaseRetry(
      async () => {
        const response = await run();
        throwIfDatabaseError(response, operation);
        return parse(response.data);
      },
      { ...retry, operation },
    );
  }

  return {
    async createCompany(ownerId, input) {
      const operation = "createCompany";
      return query(
        operation,
        () =>
          db
            .from("companies")
            .insert(toCompanyRow(ownerId, input))
            .select(COMPANY_COLUMNS)
            .retry(false),
        (data) => parseCompany(firstRow(data, operation), operation),
      );
    },

    async updateCompany(ownerId, companyId, patch) {
      const operation = "updateCompany";
      const row = toCompanyRow(ownerId, patch);
      delete row.owner_id;
      return query(
        operation,
        () =>
          db
            .from("companies")
            .update(row)
            .eq("owner_id", ownerId)
            .eq("id", companyId)
            .select(COMPANY_COLUMNS)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseCompany(firstRow(data, operation), operation);
        },
      );
    },

    async findCompanyByDomain(ownerId, domain) {
      const operation = "findCompanyByDomain";
      return query(
        operation,
        () =>
          db
            .from("companies")
            .select(COMPANY_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("domain", domain)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseCompany(firstRow(data, operation), operation);
        },
      );
    },

    async getCompany(ownerId, companyId) {
      const operation = "getCompany";
      return query(
        operation,
        () =>
          db
            .from("companies")
            .select(COMPANY_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("id", companyId)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseCompany(firstRow(data, operation), operation);
        },
      );
    },

    async searchCompanies(ownerId, filters) {
      const operation = "searchCompanies";
      return query(
        operation,
        () => {
          let request = db
            .from("companies")
            .select(COMPANY_COLUMNS)
            .eq("owner_id", ownerId);
          if (filters.query !== undefined) {
            request = request.ilike("name", `%${filters.query}%`);
          }
          if (filters.industry !== undefined) {
            request = request.ilike("industry", `%${filters.industry}%`);
          }
          if (filters.country !== undefined) {
            request = request.ilike("country", `%${filters.country}%`);
          }
          return request
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(filters.limit)
            .retry(false);
        },
        (data) =>
          optionalRows(data, operation).map((row) =>
            parseCompany(row, operation),
          ),
      );
    },

    async createContact(ownerId, input) {
      const operation = "createContact";
      return query(
        operation,
        () =>
          db
            .from("contacts")
            .insert(toContactRow(ownerId, input))
            .select(CONTACT_COLUMNS)
            .retry(false),
        (data) => parseContact(firstRow(data, operation), operation),
      );
    },

    async updateContact(ownerId, contactId, patch) {
      const operation = "updateContact";
      const row = toContactRow(ownerId, patch);
      delete row.owner_id;
      return query(
        operation,
        () =>
          db
            .from("contacts")
            .update(row)
            .eq("owner_id", ownerId)
            .eq("id", contactId)
            .select(CONTACT_COLUMNS)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseContact(firstRow(data, operation), operation);
        },
      );
    },

    async findContactByEmail(ownerId, email) {
      const operation = "findContactByEmail";
      return query(
        operation,
        () =>
          db
            .from("contacts")
            .select(CONTACT_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("email", email)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseContact(firstRow(data, operation), operation);
        },
      );
    },

    async findContactByPhone(ownerId, phone) {
      const operation = "findContactByPhone";
      return query(
        operation,
        () =>
          db
            .from("contacts")
            .select(CONTACT_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("phone", phone)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseContact(firstRow(data, operation), operation);
        },
      );
    },

    async getContact(ownerId, contactId) {
      const operation = "getContact";
      return query(
        operation,
        () =>
          db
            .from("contacts")
            .select(CONTACT_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("id", contactId)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseContact(firstRow(data, operation), operation);
        },
      );
    },

    async searchContacts(ownerId, filters) {
      const operation = "searchContacts";
      return query(
        operation,
        () => {
          let request = db
            .from("contacts")
            .select(CONTACT_COLUMNS)
            .eq("owner_id", ownerId);
          if (filters.query !== undefined) {
            const query = filters.query;
            const column =
              query.includes("@") ||
              (query.includes(".") && !query.includes(" "))
                ? "email"
                : "full_name";
            request = request.ilike(column, `%${query}%`);
          }
          if (filters.companyId !== undefined) {
            request = request.eq("company_id", filters.companyId);
          }
          return request
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(filters.limit)
            .retry(false);
        },
        (data) =>
          optionalRows(data, operation).map((row) =>
            parseContact(row, operation),
          ),
      );
    },

    async createLead(ownerId, input) {
      const operation = "createLead";
      return query(
        operation,
        () =>
          db
            .from("leads")
            .insert(toLeadRow(ownerId, input))
            .select(LEAD_COLUMNS)
            .retry(false),
        (data) => parseLead(firstRow(data, operation), operation),
      );
    },

    async updateLead(ownerId, leadId, patch) {
      const operation = "updateLead";
      const row = toLeadRow(ownerId, patch);
      delete row.owner_id;
      return query(
        operation,
        () =>
          db
            .from("leads")
            .update(row)
            .eq("owner_id", ownerId)
            .eq("id", leadId)
            .select(LEAD_COLUMNS)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseLead(firstRow(data, operation), operation);
        },
      );
    },

    async findLeadByDedupeKey(ownerId, dedupeKey) {
      const operation = "findLeadByDedupeKey";
      return query(
        operation,
        () =>
          db
            .from("leads")
            .select(LEAD_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("dedupe_key", dedupeKey)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseLead(firstRow(data, operation), operation);
        },
      );
    },

    async getLead(ownerId, leadId) {
      const operation = "getLead";
      return query(
        operation,
        () =>
          db
            .from("leads")
            .select(LEAD_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("id", leadId)
            .limit(1)
            .retry(false),
        (data) => {
          if (Array.isArray(data) && data.length === 0) return null;
          return parseLead(firstRow(data, operation), operation);
        },
      );
    },

    async searchLeads(ownerId, filters) {
      const operation = "searchLeads";
      return query(
        operation,
        () => {
          let request = db
            .from("leads")
            .select(LEAD_COLUMNS)
            .eq("owner_id", ownerId);
          if (filters.query !== undefined) {
            request = request.ilike("title", `%${filters.query}%`);
          }
          if (filters.stage !== undefined) {
            request = request.eq("stage", filters.stage);
          }
          if (filters.companyId !== undefined) {
            request = request.eq("company_id", filters.companyId);
          }
          if (filters.contactId !== undefined) {
            request = request.eq("contact_id", filters.contactId);
          }
          if (filters.minPriority !== undefined) {
            request = request.gte("priority", filters.minPriority);
          }
          return request
            .order("priority", { ascending: false })
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(filters.limit)
            .retry(false);
        },
        (data) =>
          optionalRows(data, operation).map((row) => parseLead(row, operation)),
      );
    },

    async createNote(ownerId, input) {
      const operation = "createNote";
      return query(
        operation,
        () =>
          db
            .from("crm_notes")
            .insert({
              owner_id: ownerId,
              entity_type: input.entityType,
              entity_id: input.entityId,
              content: input.content,
            })
            .select(NOTE_COLUMNS)
            .retry(false),
        (data) => parseNote(firstRow(data, operation), operation),
      );
    },

    async listNotes(ownerId, entityType, entityId, limit) {
      const operation = "listNotes";
      return query(
        operation,
        () =>
          db
            .from("crm_notes")
            .select(NOTE_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("entity_type", entityType)
            .eq("entity_id", entityId)
            .order("created_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(limit)
            .retry(false),
        (data) =>
          optionalRows(data, operation).map((row) => parseNote(row, operation)),
      );
    },

    async createActivity(ownerId, input) {
      const operation = "createActivity";
      return query(
        operation,
        () =>
          db
            .from("lead_activities")
            .insert({
              owner_id: ownerId,
              lead_id: input.leadId,
              activity_type: input.activityType,
              summary: input.summary,
              metadata: input.metadata ?? {},
            })
            .select(ACTIVITY_COLUMNS)
            .retry(false),
        (data) => parseActivity(firstRow(data, operation), operation),
      );
    },

    async listLeadActivities(ownerId, leadId, limit) {
      const operation = "listLeadActivities";
      return query(
        operation,
        () =>
          db
            .from("lead_activities")
            .select(ACTIVITY_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("lead_id", leadId)
            .order("created_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(limit)
            .retry(false),
        (data) =>
          optionalRows(data, operation).map((row) =>
            parseActivity(row, operation),
          ),
      );
    },

    async entityExists(ownerId, entityType: CrmEntityType, entityId) {
      const operation = "entityExists";
      const table =
        entityType === "company"
          ? "companies"
          : entityType === "contact"
            ? "contacts"
            : "leads";
      return query(
        operation,
        () =>
          db
            .from(table)
            .select("id")
            .eq("owner_id", ownerId)
            .eq("id", entityId)
            .limit(1)
            .retry(false),
        (data) => Array.isArray(data) && data.length > 0,
      );
    },
  };
}
