/**
 * Owner-scoped CRM domain types and storage contract.
 *
 * The CRM stores only facts supplied by the owner or collected by real tools
 * (search/website research). The AI layer must never invent companies,
 * contacts, leads, notes or source provenance.
 */

export const LEAD_STAGES = [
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
] as const;

export type LeadStage = (typeof LEAD_STAGES)[number];

export type CrmEntityType = "company" | "contact" | "lead";

export type LeadActivityType =
  | "created"
  | "updated"
  | "stage_changed"
  | "note_added"
  | "contacted"
  | "follow_up_scheduled";

export interface CompanyRecord {
  id: string;
  ownerId: string;
  name: string;
  domain: string | null;
  website: string | null;
  industry: string | null;
  country: string | null;
  description: string | null;
  sourceUrls: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ContactRecord {
  id: string;
  ownerId: string;
  companyId: string | null;
  fullName: string;
  jobTitle: string | null;
  email: string | null;
  phone: string | null;
  linkedinUrl: string | null;
  sourceUrls: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface LeadRecord {
  id: string;
  ownerId: string;
  companyId: string | null;
  contactId: string | null;
  title: string;
  stage: LeadStage;
  score: number;
  priority: number;
  qualificationSummary: string | null;
  qualification: Record<string, unknown>;
  sourceUrls: string[];
  dedupeKey: string | null;
  nextFollowUpAt: string | null;
  lastContactedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrmNoteRecord {
  id: string;
  ownerId: string;
  entityType: CrmEntityType;
  entityId: string;
  content: string;
  createdAt: string;
}

export interface LeadActivityRecord {
  id: string;
  ownerId: string;
  leadId: string;
  activityType: LeadActivityType;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface CreateCompanyInput {
  name: string;
  domain?: string | null;
  website?: string | null;
  industry?: string | null;
  country?: string | null;
  description?: string | null;
  sourceUrls?: string[];
  metadata?: Record<string, unknown>;
}

export interface UpdateCompanyInput {
  name?: string;
  domain?: string | null;
  website?: string | null;
  industry?: string | null;
  country?: string | null;
  description?: string | null;
  sourceUrls?: string[];
  metadata?: Record<string, unknown>;
}

export interface CreateContactInput {
  fullName: string;
  companyId?: string | null;
  jobTitle?: string | null;
  email?: string | null;
  phone?: string | null;
  linkedinUrl?: string | null;
  sourceUrls?: string[];
  metadata?: Record<string, unknown>;
}

export interface UpdateContactInput {
  fullName?: string;
  companyId?: string | null;
  jobTitle?: string | null;
  email?: string | null;
  phone?: string | null;
  linkedinUrl?: string | null;
  sourceUrls?: string[];
  metadata?: Record<string, unknown>;
}

export interface CreateLeadInput {
  title: string;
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
}

export interface UpdateLeadInput {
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
}

export interface CompanySearchFilters {
  query?: string;
  industry?: string;
  country?: string;
  limit: number;
}

export interface ContactSearchFilters {
  query?: string;
  companyId?: string;
  limit: number;
}

export interface LeadSearchFilters {
  query?: string;
  stage?: LeadStage;
  companyId?: string;
  contactId?: string;
  minPriority?: number;
  limit: number;
}

export interface CreateNoteInput {
  entityType: CrmEntityType;
  entityId: string;
  content: string;
}

export interface CreateActivityInput {
  leadId: string;
  activityType: LeadActivityType;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface CrmStore {
  createCompany(
    ownerId: string,
    input: CreateCompanyInput,
  ): Promise<CompanyRecord>;
  updateCompany(
    ownerId: string,
    companyId: string,
    patch: UpdateCompanyInput,
  ): Promise<CompanyRecord | null>;
  findCompanyByDomain(
    ownerId: string,
    domain: string,
  ): Promise<CompanyRecord | null>;
  getCompany(ownerId: string, companyId: string): Promise<CompanyRecord | null>;
  searchCompanies(
    ownerId: string,
    filters: CompanySearchFilters,
  ): Promise<CompanyRecord[]>;

  createContact(
    ownerId: string,
    input: CreateContactInput,
  ): Promise<ContactRecord>;
  updateContact(
    ownerId: string,
    contactId: string,
    patch: UpdateContactInput,
  ): Promise<ContactRecord | null>;
  findContactByEmail(
    ownerId: string,
    email: string,
  ): Promise<ContactRecord | null>;
  findContactByPhone(
    ownerId: string,
    phone: string,
  ): Promise<ContactRecord | null>;
  getContact(ownerId: string, contactId: string): Promise<ContactRecord | null>;
  searchContacts(
    ownerId: string,
    filters: ContactSearchFilters,
  ): Promise<ContactRecord[]>;

  createLead(ownerId: string, input: CreateLeadInput): Promise<LeadRecord>;
  updateLead(
    ownerId: string,
    leadId: string,
    patch: UpdateLeadInput,
  ): Promise<LeadRecord | null>;
  findLeadByDedupeKey(
    ownerId: string,
    dedupeKey: string,
  ): Promise<LeadRecord | null>;
  getLead(ownerId: string, leadId: string): Promise<LeadRecord | null>;
  searchLeads(
    ownerId: string,
    filters: LeadSearchFilters,
  ): Promise<LeadRecord[]>;

  createNote(ownerId: string, input: CreateNoteInput): Promise<CrmNoteRecord>;
  listNotes(
    ownerId: string,
    entityType: CrmEntityType,
    entityId: string,
    limit: number,
  ): Promise<CrmNoteRecord[]>;

  createActivity(
    ownerId: string,
    input: CreateActivityInput,
  ): Promise<LeadActivityRecord>;
  listLeadActivities(
    ownerId: string,
    leadId: string,
    limit: number,
  ): Promise<LeadActivityRecord[]>;

  entityExists(
    ownerId: string,
    entityType: CrmEntityType,
    entityId: string,
  ): Promise<boolean>;
}

export interface CompanyResult {
  company: CompanyRecord;
  created: boolean;
}

export interface ContactResult {
  contact: ContactRecord;
  created: boolean;
}

export interface LeadResult {
  lead: LeadRecord;
  created: boolean;
}

export interface CrmService {
  createCompany(ownerId: string, input: unknown): Promise<CompanyResult>;
  updateCompany(
    ownerId: string,
    companyId: string,
    patch: unknown,
  ): Promise<CompanyRecord>;
  getCompany(ownerId: string, companyId: string): Promise<CompanyRecord>;
  searchCompanies(ownerId: string, filters?: unknown): Promise<CompanyRecord[]>;

  createContact(ownerId: string, input: unknown): Promise<ContactResult>;
  updateContact(
    ownerId: string,
    contactId: string,
    patch: unknown,
  ): Promise<ContactRecord>;
  getContact(ownerId: string, contactId: string): Promise<ContactRecord>;
  searchContacts(ownerId: string, filters?: unknown): Promise<ContactRecord[]>;

  createLead(ownerId: string, input: unknown): Promise<LeadResult>;
  updateLead(
    ownerId: string,
    leadId: string,
    patch: unknown,
  ): Promise<LeadRecord>;
  getLead(
    ownerId: string,
    leadId: string,
  ): Promise<{
    lead: LeadRecord;
    notes: CrmNoteRecord[];
    activities: LeadActivityRecord[];
  }>;
  searchLeads(ownerId: string, filters?: unknown): Promise<LeadRecord[]>;

  addNote(ownerId: string, input: unknown): Promise<CrmNoteRecord>;
  listNotes(ownerId: string, input: unknown): Promise<CrmNoteRecord[]>;
  listLeadActivities(
    ownerId: string,
    input: unknown,
  ): Promise<LeadActivityRecord[]>;
}
