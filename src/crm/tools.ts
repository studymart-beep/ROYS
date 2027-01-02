import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../ai/tools.js";
import {
  LEAD_STAGES,
  type CompanyRecord,
  type ContactRecord,
  type CrmService,
  type LeadRecord,
} from "./types.js";

const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "must be a UUID",
  );

const sourceUrlsSchema = z.array(z.string().trim().min(1).max(2048)).max(20);
const metadataSchema = z.record(z.string(), z.unknown());

function requireOwner(context: ToolContext): string {
  const ownerId = context.source?.ownerId;
  if (typeof ownerId !== "string" || ownerId.length === 0) {
    throw new Error("CRM tools require an authenticated owner context");
  }
  return ownerId;
}

function serializeCompany(company: CompanyRecord): Record<string, unknown> {
  return {
    id: company.id,
    name: company.name,
    domain: company.domain,
    website: company.website,
    industry: company.industry,
    country: company.country,
    description: company.description,
    sourceUrls: company.sourceUrls,
    metadata: company.metadata,
    createdAt: company.createdAt,
    updatedAt: company.updatedAt,
  };
}

function serializeContact(contact: ContactRecord): Record<string, unknown> {
  return {
    id: contact.id,
    companyId: contact.companyId,
    fullName: contact.fullName,
    jobTitle: contact.jobTitle,
    email: contact.email,
    phone: contact.phone,
    linkedinUrl: contact.linkedinUrl,
    sourceUrls: contact.sourceUrls,
    metadata: contact.metadata,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt,
  };
}

function serializeLead(lead: LeadRecord): Record<string, unknown> {
  return {
    id: lead.id,
    companyId: lead.companyId,
    contactId: lead.contactId,
    title: lead.title,
    stage: lead.stage,
    score: lead.score,
    priority: lead.priority,
    qualificationSummary: lead.qualificationSummary,
    qualification: lead.qualification,
    sourceUrls: lead.sourceUrls,
    dedupeKey: lead.dedupeKey,
    nextFollowUpAt: lead.nextFollowUpAt,
    lastContactedAt: lead.lastContactedAt,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

/**
 * CRM tools. Every operation is scoped to the trusted owner from ToolContext;
 * identifiers are validated UUIDs and facts must come from the owner or real
 * research results (the system prompt enforces honesty, the schema enforces
 * shape and ownership).
 */
export function createCrmTools(crm: CrmService): ToolDefinition[] {
  const createCompanyParameters = z.object({
    name: z.string().trim().min(1).max(200),
    website: z.string().trim().min(1).max(2048).optional(),
    domain: z.string().trim().min(1).max(2048).optional(),
    industry: z.string().trim().min(1).max(120).optional(),
    country: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(4000).optional(),
    source_urls: sourceUrlsSchema.optional(),
    metadata: metadataSchema.optional(),
  });

  const createCompanyTool: ToolDefinition<
    z.output<typeof createCompanyParameters>
  > = {
    name: "create_company",
    description:
      "Create or deduplicate a company in the owner's CRM. Use real, verified details only. Include source_urls when the data comes from web research. If the company domain already exists for this owner, the existing record is returned.",
    parameters: createCompanyParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const result = await crm.createCompany(ownerId, {
        name: input.name,
        ...(input.website !== undefined ? { website: input.website } : {}),
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.industry !== undefined ? { industry: input.industry } : {}),
        ...(input.country !== undefined ? { country: input.country } : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        ...(input.source_urls !== undefined
          ? { sourceUrls: input.source_urls }
          : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      });
      return JSON.stringify({
        created: result.created,
        company: serializeCompany(result.company),
      });
    },
  };

  const updateCompanyParameters = z
    .object({
      company_id: uuidSchema,
      name: z.string().trim().min(1).max(200).optional(),
      website: z.string().trim().min(1).max(2048).optional(),
      domain: z.string().trim().min(1).max(2048).optional(),
      industry: z.string().trim().min(1).max(120).optional(),
      country: z.string().trim().min(1).max(120).optional(),
      description: z.string().trim().min(1).max(4000).optional(),
      source_urls: sourceUrlsSchema.optional(),
      metadata: metadataSchema.optional(),
    })
    .refine(
      (value) =>
        value.name !== undefined ||
        value.website !== undefined ||
        value.domain !== undefined ||
        value.industry !== undefined ||
        value.country !== undefined ||
        value.description !== undefined ||
        value.source_urls !== undefined ||
        value.metadata !== undefined,
      { message: "at least one field to update is required" },
    );

  const updateCompanyTool: ToolDefinition<
    z.output<typeof updateCompanyParameters>
  > = {
    name: "update_company",
    description:
      "Update a company record by UUID. Only provided fields change. Use when the owner corrects or enriches an existing company.",
    parameters: updateCompanyParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const company = await crm.updateCompany(ownerId, input.company_id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.website !== undefined ? { website: input.website } : {}),
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.industry !== undefined ? { industry: input.industry } : {}),
        ...(input.country !== undefined ? { country: input.country } : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        ...(input.source_urls !== undefined
          ? { sourceUrls: input.source_urls }
          : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      });
      return JSON.stringify({ company: serializeCompany(company) });
    },
  };

  const searchCompaniesParameters = z.object({
    query: z.string().trim().min(1).max(200).optional(),
    industry: z.string().trim().min(1).max(120).optional(),
    country: z.string().trim().min(1).max(120).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  });

  const searchCompaniesTool: ToolDefinition<
    z.output<typeof searchCompaniesParameters>
  > = {
    name: "search_companies",
    description:
      "Search the owner's CRM companies by name, industry or country. Use before creating a company to avoid duplicates.",
    parameters: searchCompaniesParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const companies = await crm.searchCompanies(ownerId, input);
      return JSON.stringify({
        count: companies.length,
        companies: companies.map(serializeCompany),
      });
    },
  };

  const createContactParameters = z.object({
    full_name: z.string().trim().min(1).max(200),
    company_id: uuidSchema.optional(),
    job_title: z.string().trim().min(1).max(160).optional(),
    email: z.string().trim().min(3).max(320).optional(),
    phone: z.string().trim().min(3).max(60).optional(),
    linkedin_url: z.string().trim().min(1).max(2048).optional(),
    source_urls: sourceUrlsSchema.optional(),
    metadata: metadataSchema.optional(),
  });

  const createContactTool: ToolDefinition<
    z.output<typeof createContactParameters>
  > = {
    name: "create_contact",
    description:
      "Create or deduplicate a contact in the owner's CRM. Emails and phone numbers are deduplicated per owner. Only use genuinely discovered contact details with source_urls; never invent a name, email or phone number.",
    parameters: createContactParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const result = await crm.createContact(ownerId, {
        fullName: input.full_name,
        ...(input.company_id !== undefined
          ? { companyId: input.company_id }
          : {}),
        ...(input.job_title !== undefined ? { jobTitle: input.job_title } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.linkedin_url !== undefined
          ? { linkedinUrl: input.linkedin_url }
          : {}),
        ...(input.source_urls !== undefined
          ? { sourceUrls: input.source_urls }
          : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      });
      return JSON.stringify({
        created: result.created,
        contact: serializeContact(result.contact),
      });
    },
  };

  const updateContactParameters = z
    .object({
      contact_id: uuidSchema,
      full_name: z.string().trim().min(1).max(200).optional(),
      company_id: uuidSchema.optional(),
      job_title: z.string().trim().min(1).max(160).optional(),
      email: z.string().trim().min(3).max(320).optional(),
      phone: z.string().trim().min(3).max(60).optional(),
      linkedin_url: z.string().trim().min(1).max(2048).optional(),
      source_urls: sourceUrlsSchema.optional(),
      metadata: metadataSchema.optional(),
    })
    .refine(
      (value) =>
        value.full_name !== undefined ||
        value.company_id !== undefined ||
        value.job_title !== undefined ||
        value.email !== undefined ||
        value.phone !== undefined ||
        value.linkedin_url !== undefined ||
        value.source_urls !== undefined ||
        value.metadata !== undefined,
      { message: "at least one field to update is required" },
    );

  const updateContactTool: ToolDefinition<
    z.output<typeof updateContactParameters>
  > = {
    name: "update_contact",
    description:
      "Update a contact record by UUID. Only provided fields change. Use when the owner corrects or enriches an existing contact.",
    parameters: updateContactParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const contact = await crm.updateContact(ownerId, input.contact_id, {
        ...(input.full_name !== undefined ? { fullName: input.full_name } : {}),
        ...(input.company_id !== undefined
          ? { companyId: input.company_id }
          : {}),
        ...(input.job_title !== undefined ? { jobTitle: input.job_title } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.linkedin_url !== undefined
          ? { linkedinUrl: input.linkedin_url }
          : {}),
        ...(input.source_urls !== undefined
          ? { sourceUrls: input.source_urls }
          : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      });
      return JSON.stringify({ contact: serializeContact(contact) });
    },
  };

  const searchContactsParameters = z.object({
    query: z.string().trim().min(1).max(200).optional(),
    company_id: uuidSchema.optional(),
    limit: z.number().int().min(1).max(50).default(20),
  });

  const searchContactsTool: ToolDefinition<
    z.output<typeof searchContactsParameters>
  > = {
    name: "search_contacts",
    description:
      "Search the owner's CRM contacts by name, email or company. Use before creating a contact to avoid duplicates.",
    parameters: searchContactsParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const contacts = await crm.searchContacts(ownerId, {
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.company_id !== undefined
          ? { companyId: input.company_id }
          : {}),
        limit: input.limit,
      });
      return JSON.stringify({
        count: contacts.length,
        contacts: contacts.map(serializeContact),
      });
    },
  };

  const createLeadParameters = z.object({
    title: z.string().trim().min(1).max(200),
    company_id: uuidSchema.optional(),
    contact_id: uuidSchema.optional(),
    stage: z.enum(LEAD_STAGES).optional(),
    score: z.number().int().min(0).max(100).optional(),
    priority: z.number().int().min(0).max(100).optional(),
    qualification_summary: z.string().trim().min(1).max(4000).optional(),
    qualification: metadataSchema.optional(),
    source_urls: sourceUrlsSchema.optional(),
    dedupe_key: z.string().trim().min(1).max(200).optional(),
    next_follow_up_at: z.string().trim().datetime({ offset: true }).optional(),
  });

  const createLeadTool: ToolDefinition<z.output<typeof createLeadParameters>> =
    {
      name: "create_lead",
      description:
        "Create or deduplicate a sales lead in the owner's CRM. Qualification scores must be justified by real evidence collected from the owner or research tools. Include source_urls for researched prospects and a stable dedupe_key (for example 'lead:company-domain') to avoid duplicates.",
      parameters: createLeadParameters,
      execute: async (input, context) => {
        const ownerId = requireOwner(context);
        const result = await crm.createLead(ownerId, {
          title: input.title,
          ...(input.company_id !== undefined
            ? { companyId: input.company_id }
            : {}),
          ...(input.contact_id !== undefined
            ? { contactId: input.contact_id }
            : {}),
          ...(input.stage !== undefined ? { stage: input.stage } : {}),
          ...(input.score !== undefined ? { score: input.score } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.qualification_summary !== undefined
            ? { qualificationSummary: input.qualification_summary }
            : {}),
          ...(input.qualification !== undefined
            ? { qualification: input.qualification }
            : {}),
          ...(input.source_urls !== undefined
            ? { sourceUrls: input.source_urls }
            : {}),
          ...(input.dedupe_key !== undefined
            ? { dedupeKey: input.dedupe_key }
            : {}),
          ...(input.next_follow_up_at !== undefined
            ? { nextFollowUpAt: input.next_follow_up_at }
            : {}),
        });
        return JSON.stringify({
          created: result.created,
          lead: serializeLead(result.lead),
        });
      },
    };

  const updateLeadParameters = z
    .object({
      lead_id: uuidSchema,
      title: z.string().trim().min(1).max(200).optional(),
      company_id: uuidSchema.optional(),
      contact_id: uuidSchema.optional(),
      stage: z.enum(LEAD_STAGES).optional(),
      score: z.number().int().min(0).max(100).optional(),
      priority: z.number().int().min(0).max(100).optional(),
      qualification_summary: z.string().trim().min(1).max(4000).optional(),
      qualification: metadataSchema.optional(),
      source_urls: sourceUrlsSchema.optional(),
      dedupe_key: z.string().trim().min(1).max(200).optional(),
      next_follow_up_at: z
        .string()
        .trim()
        .datetime({ offset: true })
        .optional(),
      last_contacted_at: z
        .string()
        .trim()
        .datetime({ offset: true })
        .optional(),
    })
    .refine(
      (value) =>
        value.title !== undefined ||
        value.company_id !== undefined ||
        value.contact_id !== undefined ||
        value.stage !== undefined ||
        value.score !== undefined ||
        value.priority !== undefined ||
        value.qualification_summary !== undefined ||
        value.qualification !== undefined ||
        value.source_urls !== undefined ||
        value.dedupe_key !== undefined ||
        value.next_follow_up_at !== undefined ||
        value.last_contacted_at !== undefined,
      { message: "at least one field to update is required" },
    );

  const updateLeadTool: ToolDefinition<z.output<typeof updateLeadParameters>> =
    {
      name: "update_lead",
      description:
        "Update a sales lead's pipeline stage, score, priority, follow-up time or other fields by UUID. Records an activity history automatically. Use only real facts; do not mark a lead contacted unless the owner confirms contact actually happened.",
      parameters: updateLeadParameters,
      execute: async (input, context) => {
        const ownerId = requireOwner(context);
        const lead = await crm.updateLead(ownerId, input.lead_id, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.company_id !== undefined
            ? { companyId: input.company_id }
            : {}),
          ...(input.contact_id !== undefined
            ? { contactId: input.contact_id }
            : {}),
          ...(input.stage !== undefined ? { stage: input.stage } : {}),
          ...(input.score !== undefined ? { score: input.score } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.qualification_summary !== undefined
            ? { qualificationSummary: input.qualification_summary }
            : {}),
          ...(input.qualification !== undefined
            ? { qualification: input.qualification }
            : {}),
          ...(input.source_urls !== undefined
            ? { sourceUrls: input.source_urls }
            : {}),
          ...(input.dedupe_key !== undefined
            ? { dedupeKey: input.dedupe_key }
            : {}),
          ...(input.next_follow_up_at !== undefined
            ? { nextFollowUpAt: input.next_follow_up_at }
            : {}),
          ...(input.last_contacted_at !== undefined
            ? { lastContactedAt: input.last_contacted_at }
            : {}),
        });
        return JSON.stringify({ lead: serializeLead(lead) });
      },
    };

  const getLeadParameters = z.object({ lead_id: uuidSchema });

  const getLeadTool: ToolDefinition<z.output<typeof getLeadParameters>> = {
    name: "get_lead",
    description:
      "Get a lead by UUID together with its notes and activity history.",
    parameters: getLeadParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const { lead, notes, activities } = await crm.getLead(
        ownerId,
        input.lead_id,
      );
      return JSON.stringify({
        lead: serializeLead(lead),
        notes: notes.map((note) => ({
          id: note.id,
          content: note.content,
          createdAt: note.createdAt,
        })),
        activities: activities.map((activity) => ({
          id: activity.id,
          type: activity.activityType,
          summary: activity.summary,
          metadata: activity.metadata,
          createdAt: activity.createdAt,
        })),
      });
    },
  };

  const searchLeadsParameters = z.object({
    query: z.string().trim().min(1).max(200).optional(),
    stage: z.enum(LEAD_STAGES).optional(),
    company_id: uuidSchema.optional(),
    contact_id: uuidSchema.optional(),
    min_priority: z.number().int().min(0).max(100).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  });

  const searchLeadsTool: ToolDefinition<
    z.output<typeof searchLeadsParameters>
  > = {
    name: "search_leads",
    description:
      "Search and filter the owner's CRM leads by title text, pipeline stage, company, contact or minimum priority. Results are ordered by priority then most recently updated.",
    parameters: searchLeadsParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const leads = await crm.searchLeads(ownerId, {
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.stage !== undefined ? { stage: input.stage } : {}),
        ...(input.company_id !== undefined
          ? { companyId: input.company_id }
          : {}),
        ...(input.contact_id !== undefined
          ? { contactId: input.contact_id }
          : {}),
        ...(input.min_priority !== undefined
          ? { minPriority: input.min_priority }
          : {}),
        limit: input.limit,
      });
      return JSON.stringify({
        count: leads.length,
        leads: leads.map(serializeLead),
      });
    },
  };

  const addNoteParameters = z.object({
    entity_type: z.enum(["company", "contact", "lead"]),
    entity_id: uuidSchema,
    content: z.string().trim().min(1).max(8000),
  });

  const addNoteTool: ToolDefinition<z.output<typeof addNoteParameters>> = {
    name: "add_crm_note",
    description:
      "Add a factual note to a company, contact or lead by UUID. Notes on leads are also added to the activity history.",
    parameters: addNoteParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const note = await crm.addNote(ownerId, {
        entityType: input.entity_type,
        entityId: input.entity_id,
        content: input.content,
      });
      return JSON.stringify({
        note: {
          id: note.id,
          entityType: note.entityType,
          entityId: note.entityId,
          content: note.content,
          createdAt: note.createdAt,
        },
      });
    },
  };

  const listNotesParameters = z.object({
    entity_type: z.enum(["company", "contact", "lead"]),
    entity_id: uuidSchema,
    limit: z.number().int().min(1).max(50).default(20),
  });

  const listNotesTool: ToolDefinition<z.output<typeof listNotesParameters>> = {
    name: "list_crm_notes",
    description:
      "List notes attached to a company, contact or lead by UUID, newest first.",
    parameters: listNotesParameters,
    execute: async (input, context) => {
      const ownerId = requireOwner(context);
      const notes = await crm.listNotes(ownerId, {
        entityType: input.entity_type,
        entityId: input.entity_id,
        limit: input.limit,
      });
      return JSON.stringify({
        count: notes.length,
        notes: notes.map((note) => ({
          id: note.id,
          entityType: note.entityType,
          entityId: note.entityId,
          content: note.content,
          createdAt: note.createdAt,
        })),
      });
    },
  };

  return [
    createCompanyTool,
    updateCompanyTool,
    searchCompaniesTool,
    createContactTool,
    updateContactTool,
    searchContactsTool,
    createLeadTool,
    updateLeadTool,
    getLeadTool,
    searchLeadsTool,
    addNoteTool,
    listNotesTool,
  ];
}
