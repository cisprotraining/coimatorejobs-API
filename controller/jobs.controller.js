// Job posting, search, approval, application, and lifecycle operations
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import { Readable } from "stream";
import JobPost from "../models/jobs.model.js";
import CompanyProfile from "../models/companyProfile.model.js";
import User from "../models/user.model.js";
import Application from "../models/jobApply.model.js";
import Role from "../models/role.model.js";
import Location from "../models/location.model.js";
import Skill from "../models/skill.model.js";
import Industry from "../models/industry.model.js";
import FunctionalArea from "../models/functionalArea.model.js";
import EmployerResumeDownloadLog from "../models/employerResumeDownloadLog.model.js";
import {
  sendSuperadminAlertEmail,
  sendEmployerJobPostedEmail,
  sendEmployerJobApprovalAcknowledgementEmail,
  sendJobApprovalAdminNotificationEmail,
  sendEmployerJobApprovalResultEmail,
} from "../utils/mailer.js";
import { SUPERADMIN_EMAIL } from "../config/env.js";
import {
  createNotification,
  notificationPresets,
} from "../utils/notificationHelper.js";
import { sendPushToUsers } from "../utils/fcm.js";
import {
  ForbiddenError,
  BadRequestError,
  NotFoundError,
} from "../utils/errors.js";
import {
  isValidEmailAddress,
  normalizeEmail,
} from "../utils/emailValidation.js";
import { COLLAR_CATEGORIES } from "../models/jobs.model.js";
import { buildPublicJobPath, buildPublicJobUrl } from "../utils/jobSlug.js";
import {
  isPubliclyIndexable,
  notifyJobPublished,
  notifyJobWithdrawal,
} from "../utils/googleIndexing.js";
import {
  getEmployerResumeDownloadUsage,
  getFeatureLimit,
  requireEmployerJobPostLimit,
  resolveEmployerPlan,
} from "../utils/employerPlanAccess.js";
import { getEffectiveEmployerId } from "../utils/roleHelper.js";
import {
  isPublicJobApprovalStatus,
  publicJobApprovalFilter,
} from "../utils/publicJobApproval.js";
import crypto from "crypto";

const jobsController = {};
const MONTHLY_RESUME_LIMIT = 5;
const JOB_ID_PREFIX = "JOB";
const INTERNAL_EMPLOYER_EMAIL_REGEX =
  /^employer_.*_@internal\.coimbatorejobs\.in$/i;
const BULK_JOB_TEMPLATE_COLUMNS = [
  { header: "S.No (Mandatory)", key: "serialNumber", width: 18 },
  { header: "Industry (Mandatory)", key: "industry", width: 28 },
  {
    header: "Functional Area (Department) (Mandatory)",
    key: "functionalAreas",
    width: 36,
  },
  { header: "Role / Job Title (Mandatory)", key: "title", width: 28 },
  { header: "Collar Category (Mandatory)", key: "collarCategory", width: 24 },
  { header: "Job Description (Mandatory)", key: "description", width: 44 },
  { header: "Required Skills (Mandatory)", key: "skills", width: 30 },
  { header: "Contact Email (Mandatory)", key: "contactEmail", width: 30 },
  { header: "Contact Username", key: "contactUsername", width: 24 },
  { header: "Minimum Salary (Mandatory)", key: "salaryMin", width: 22 },
  { header: "Maximum Salary (Mandatory)", key: "salaryMax", width: 22 },
  { header: "Salary Unit (Mandatory)", key: "salaryUnit", width: 22 },
  { header: "Experience (Mandatory)", key: "experience", width: 20 },
  {
    header: "Qualification Type (Mandatory)",
    key: "qualificationType",
    width: 28,
  },
  { header: "Exact Degree (Mandatory)", key: "qualification", width: 32 },
  { header: "Gender", key: "gender", width: 18 },
  { header: "Job Type (Mandatory)", key: "jobType", width: 20 },
  { header: "Career Level (Mandatory)", key: "careerLevel", width: 22 },
  {
    header: "Application Deadline (Mandatory)",
    key: "applicationDeadline",
    width: 26,
  },
  { header: "Number of Openings (Mandatory)", key: "positions", width: 26 },
  { header: "Max Applicants Allowed", key: "maxApplicants", width: 24 },
  { header: "Target Cities (Mandatory)", key: "cities", width: 30 },
  { header: "Country (Mandatory)", key: "country", width: 20 },
  {
    header: "Office Address (HQ) (Mandatory)",
    key: "completeAddress",
    width: 40,
  },
  { header: "Work Arrangement", key: "remoteWork", width: 20 },
  { header: "Job Status", key: "jobStatus", width: 18 },
];

const BULK_JOB_SAMPLE_ROW = {
  serialNumber: "EX",
  industry: "Information Technology",
  functionalAreas: "Software Development",
  title: "React Developer",
  collarCategory: "White Collar",
  description: "Build and maintain web applications.",
  skills: "React, JavaScript, Next.js",
  contactEmail: "hr@example.com",
  contactUsername: "HR Team",
  salaryMin: "3",
  salaryMax: "6",
  salaryUnit: "LPA",
  experience: "1-3 Years",
  qualificationType: "ALL",
  qualification: "BE CSE, BTech AI DS",
  gender: "No Preference",
  jobType: "Full-time",
  careerLevel: "Mid Level",
  applicationDeadline: "2026-12-31",
  positions: "5",
  maxApplicants: "100",
  cities: "Coimbatore, Chennai",
  country: "India",
  completeAddress: "Coimbatore office address",
  remoteWork: "On-site",
  jobStatus: "Published",
};

// Google's default Indexing API quota is 200 publish requests per day for the
// whole project, and the service has no queue. One bulk upload may announce at
// most this many new live jobs, leaving the rest of the day's quota for ordinary
// create / update / close traffic. Jobs beyond the cap are logged, stay in the
// sitemap, and can be submitted later with POST /api/v1/indexing/reindex.
const BULK_INDEXING_NOTIFY_LIMIT = 100;

// buildJobId operation.
const buildJobId = () =>
  `${JOB_ID_PREFIX}-${crypto.randomInt(10000000, 100000000)}`;

// generateUniqueJobId operation.
const generateUniqueJobId = async (session = null) => {
  let candidate = buildJobId();

  while (await JobPost.exists({ jobId: candidate }).session(session)) {
    candidate = buildJobId();
  }

  return candidate;
};

// ensureJobId operation.
const ensureJobId = async (job, session = null) => {
  if (!job) return job;

  const currentJobId = String(job.jobId || "")
    .trim()
    .toUpperCase();
  if (currentJobId) return job;

  job.jobId = await generateUniqueJobId(session);
  if (typeof job.save === "function") {
    await job.save({ session, validateBeforeSave: false });
  } else if (job._id) {
    await JobPost.updateOne(
      {
        _id: job._id,
        $or: [{ jobId: { $exists: false } }, { jobId: "" }, { jobId: null }],
      },
      { $set: { jobId: job.jobId } },
      { session },
    );
  }

  return job;
};

// ensureJobIds operation.
const ensureJobIds = async (jobs = []) => {
  for (const job of jobs) {
    await ensureJobId(job);
  }
  return jobs;
};

// isRealEmail operation.
const isRealEmail = (value = "") => {
  const email = normalizeEmail(value);
  return (
    email &&
    isValidEmailAddress(email) &&
    !email.endsWith("@internal.coimbatorejobs.in") &&
    !INTERNAL_EMPLOYER_EMAIL_REGEX.test(email)
  );
};

// shouldTreatAsSentenceBoundary operation.
const shouldTreatAsSentenceBoundary = (input, index) => {
  const char = input[index];
  if (char === "!" || char === "?") return true;
  if (char !== ".") return false;

  const nextChar = input[index + 1];
  if (!nextChar) return true;

  return (
    /\s/.test(nextChar) ||
    nextChar === "<" ||
    nextChar === "&" ||
    /["')\]}]/.test(nextChar)
  );
};

// copyUnchangedToken operation.
const copyUnchangedToken = (input, startIndex, result) => {
  const remaining = input.slice(startIndex);
  const protectedMatch =
    /^(https?:\/\/|www\.)[^\s<]+|^[^\s@<]+@[^\s@<]+\.[^\s@<]+/i.exec(remaining);

  if (!protectedMatch) {
    return { copied: false, result, nextIndex: startIndex };
  }

  return {
    copied: true,
    result: result + protectedMatch[0],
    nextIndex: startIndex + protectedMatch[0].length - 1,
  };
};

const htmlEntityMap = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

// decodeHtmlEntities operation.
const decodeHtmlEntities = (value = "") =>
  String(value || "").replace(
    /&(#(\d+)|#x([\da-f]+)|[a-z]+);/gi,
    (match, entity, decimal, hex) => {
      if (decimal) return String.fromCodePoint(Number(decimal));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      return htmlEntityMap[entity.toLowerCase()] ?? match;
    },
  );

// stripHtmlToText operation.
const stripHtmlToText = (value = "") =>
  String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(
      /<\/?(p|div|section|article|header|footer|h[1-6]|tr|table|ul|ol)\b[^>]*>/gi,
      "\n",
    )
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");

// escapeHtml operation.
const escapeHtml = (value = "") =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// plainTextToHtml operation.
const plainTextToHtml = (value = "") =>
  normalizeJobDescriptionText(value)
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\n/g, "<br>"))
    .map(
      (paragraph) =>
        `<p>${escapeHtml(paragraph).replace(/&lt;br&gt;/g, "<br>")}</p>`,
    )
    .join("");

// getSafeQuillClassAttribute operation.
const getSafeQuillClassAttribute = (attrs = "") => {
  const classMatch = /\sclass=(["'])(.*?)\1/i.exec(attrs);
  if (!classMatch) return "";

  const safeClasses = classMatch[2]
    .split(/\s+/)
    .filter((className) =>
      /^ql-align-(center|right|justify)$/i.test(className),
    );

  return safeClasses.length ? ` class="${safeClasses.join(" ")}"` : "";
};

// normalizeJobDescriptionText operation.
const normalizeJobDescriptionText = (value = "") => {
  const input = String(value || "");
  const withoutHtml = /<\/?[a-z][\s\S]*>/i.test(input)
    ? stripHtmlToText(input)
    : input;

  return decodeHtmlEntities(withoutHtml)
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00A0/g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n+ */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
};

// sanitizeJobDescriptionHtml operation.
const sanitizeJobDescriptionHtml = (value = "") => {
  const rawInput = String(value || "").trim();
  const input = /&lt;\/?(p|h[1-6]|ul|ol|li|strong|em|span|div|br|a)\b/i.test(
    rawInput,
  )
    ? decodeHtmlEntities(rawInput)
    : rawInput;
  if (!input) return "";
  if (!/<\/?[a-z][\s\S]*>/i.test(input)) return plainTextToHtml(input);

  return input
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<\/?h[4-6]\b[^>]*>/gi, (tag) =>
      tag.startsWith("</") ? "</p>" : "<p>",
    )
    .replace(
      /<span\b([^>]*)>/gi,
      (_match, attrs) => `<span${getSafeQuillClassAttribute(attrs)}>`,
    )
    .replace(
      /<div\b([^>]*)>/gi,
      (_match, attrs) => `<p${getSafeQuillClassAttribute(attrs)}>`,
    )
    .replace(/<\/div>/gi, "</p>")
    .replace(/<b\b[^>]*>/gi, "<strong>")
    .replace(/<\/b>/gi, "</strong>")
    .replace(/<i\b[^>]*>/gi, "<em>")
    .replace(/<\/i>/gi, "</em>")
    .replace(/<a\b[^>]*href=(["'])(.*?)\1[^>]*>/gi, (_match, _quote, href) => {
      const safeHref = /^(https?:\/\/|mailto:|tel:|\/)/i.test(href)
        ? href
        : "#";
      return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">`;
    })
    .replace(/<a\b[^>]*>/gi, '<a href="#">')
    .replace(/<br\b[^>]*\/?>/gi, "<br>")
    .replace(
      /<(p|ul|ol|li|strong|em|u|s|h[1-3])\b([^>]*)>/gi,
      (_match, tag, attrs) =>
        `<${tag.toLowerCase()}${getSafeQuillClassAttribute(attrs)}>`,
    )
    .replace(
      /<\/(p|ul|ol|li|strong|em|u|s|h[1-3]|span)>/gi,
      (_match, tag) => `</${tag.toLowerCase()}>`,
    )
    .replace(
      /<(?!\/?a\b|br\b|\/?(p|ul|ol|li|strong|em|u|s|h[1-3]|span)\b)[^>]+>/gi,
      "",
    )
    .replace(/&nbsp;/gi, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/>\s+</g, "><")
    .trim();
};

// normalizeJobDescriptionSentences operation.
const normalizeJobDescriptionSentences = (value = "") => {
  const input = normalizeJobDescriptionText(value);
  let result = "";
  let shouldCapitalize = true;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];

    if (char === "<") {
      const tagEndIndex = input.indexOf(">", i + 1);
      if (tagEndIndex === -1) {
        result += char;
        continue;
      }

      const tag = input.slice(i, tagEndIndex + 1);
      result += tag;
      if (/^<\/?(p|div|li|br|h[1-6])\b/i.test(tag)) {
        shouldCapitalize = true;
      }
      i = tagEndIndex;
      continue;
    }

    if (char === "&") {
      const entityEndIndex = input.indexOf(";", i + 1);
      if (entityEndIndex !== -1 && entityEndIndex - i <= 12) {
        result += input.slice(i, entityEndIndex + 1);
        i = entityEndIndex;
        continue;
      }
    }

    if (shouldCapitalize) {
      const protectedToken = copyUnchangedToken(input, i, result);
      if (protectedToken.copied) {
        result = protectedToken.result;
        shouldCapitalize = false;
        i = protectedToken.nextIndex;
        continue;
      }
    }

    if (/[A-Za-z]/.test(char)) {
      result += shouldCapitalize ? char.toUpperCase() : char;
      shouldCapitalize = false;
      continue;
    }

    result += char;
    if (shouldTreatAsSentenceBoundary(input, i)) {
      shouldCapitalize = true;
    }
  }

  return result;
};

// addRealEmail operation.
const addRealEmail = (recipients, value) => {
  const email = normalizeEmail(value);
  if (isRealEmail(email)) recipients.add(email);
};

const getEmployerApprovalRecipients = (jobPost) => {
  const recipients = new Set();

  const employer = jobPost?.employer;

  if (employer?.isSystemGeneratedEmail) {
    addRealEmail(recipients, employer?.contactEmail);
  } else {
    addRealEmail(recipients, employer?.email);
    addRealEmail(recipients, employer?.contactEmail);
  }

  addRealEmail(recipients, jobPost?.companyProfile?.email);

  return [...recipients];
};

// buildPublicJobLink operation.
const buildPublicJobLink = (job) => {
  const frontendBaseUrl = String(
    process.env.FRONTEND_URL || "https://coimbatorejobs.in",
  )
    .trim()
    .replace(/\/+$/, "");
  const publicId = job?.slug || job?._id;
  return `${frontendBaseUrl}/job/${publicId}`;
};

// buildEmailJobDetails operation.
const buildEmailJobDetails = (job) => ({
  jobType: job?.jobType,
  experience: job?.experience,
  offeredSalary: job?.offeredSalary,
  industry: job?.industry?.name,
  functionalArea: Array.isArray(job?.functionalAreas)
    ? job.functionalAreas.map((area) => area?.name).filter(Boolean)
    : undefined,
  role: job?.role?.name,
  location: Array.isArray(job?.location?.city)
    ? job.location.city.join(", ")
    : job?.location?.city,
  positions: job?.positions?.total,
  applicationDeadline: job?.applicationDeadline,
});

// getIstMonthKey operation.
const getIstMonthKey = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
  }).format(new Date());

// toSafeString operation.
const toSafeString = (value) => String(value ?? "").trim();
// slugifyValue operation.
const slugifyValue = (value) =>
  toSafeString(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// createUniqueSlug operation.
const createUniqueSlug = async (Model, baseValue) => {
  const base = slugifyValue(baseValue) || `custom-${Date.now()}`;
  let candidate = base;
  let index = 1;
  while (await Model.exists({ slug: candidate })) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  return candidate;
};

// applyCurrentRoleCollarCategory operation.
const applyCurrentRoleCollarCategory = (job) => {
  if (!job) return job;
  const plainJob =
    typeof job.toObject === "function" ? job.toObject() : { ...job };
  const roleDefaultCollar = plainJob?.role?.defaultCollarCategory || "";

  return {
    ...plainJob,
    collarCategory: roleDefaultCollar || plainJob.collarCategory || "",
  };
};

const SALARY_UNITS = ["HOUR", "DAY", "WEEK", "MONTH", "YEAR"];

// Validates and normalizes an optional structured salary payload.
// Returns `undefined` when no usable salary (no min/max) is supplied so the
// stored document stays salary-less; throws BadRequestError on invalid input.
const normalizeSalaryInput = (salary) => {
  if (salary === undefined || salary === null || salary === "")
    return undefined;
  if (typeof salary !== "object" || Array.isArray(salary)) {
    throw new BadRequestError(
      "salary must be an object with min/max/currency/unit",
    );
  }

  const result = {};

  // parseAmount operation.
  const parseAmount = (value, label) => {
    if (value === undefined || value === null || value === "") return undefined;
    const num = Number(value);
    if (Number.isNaN(num) || num < 0) {
      throw new BadRequestError(
        `salary.${label} must be a non-negative number`,
      );
    }
    return num;
  };

  const min = parseAmount(salary.min, "min");
  const max = parseAmount(salary.max, "max");

  // No numeric bounds => treat as no structured salary (keep legacy behavior).
  if (min === undefined && max === undefined) return undefined;

  if (min !== undefined && max !== undefined && min > max) {
    throw new BadRequestError(
      "salary.min must be less than or equal to salary.max",
    );
  }

  if (min !== undefined) result.min = min;
  if (max !== undefined) result.max = max;

  result.currency = salary.currency
    ? String(salary.currency).trim().toUpperCase()
    : "INR";

  const unit = salary.unit ? String(salary.unit).trim().toUpperCase() : "YEAR";
  if (!SALARY_UNITS.includes(unit)) {
    throw new BadRequestError(
      `salary.unit must be one of: ${SALARY_UNITS.join(", ")}`,
    );
  }
  result.unit = unit;

  return result;
};

// Maps the free-text jobType to Google JobPosting `employmentType` enum values.
const EMPLOYMENT_TYPE_MAP = {
  fulltime: "FULL_TIME",
  parttime: "PART_TIME",
  contract: "CONTRACTOR",
  contractor: "CONTRACTOR",
  freelance: "CONTRACTOR",
  internship: "INTERN",
  intern: "INTERN",
  temporary: "TEMPORARY",
};

// Derives normalized, SEO-friendly fields (Google JobPosting) from existing job
// data. Purely additive and read-only — no stored data or schema is changed.
// Fields resolve to `undefined` when unavailable so they are omitted from JSON.
const buildJobPostingSeoFields = (job) => {
  if (!job) return {};

  const employmentKey = String(job.jobType || "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  const employmentType = EMPLOYMENT_TYPE_MAP[employmentKey];

  const jobLocationType =
    String(job.remoteWork || "").toLowerCase() === "remote"
      ? "TELECOMMUTE"
      : undefined;

  const cityValue = Array.isArray(job.location?.city)
    ? job.location.city[0]
    : job.location?.city;
  const addressLocality = cityValue ? String(cityValue).trim() : undefined;

  const educationRequirements =
    Array.isArray(job.qualification) && job.qualification.length > 0
      ? job.qualification
      : undefined;

  const experienceRequirements = job.experience || undefined;

  return {
    ...(employmentType ? { employmentType } : {}),
    ...(jobLocationType ? { jobLocationType } : {}),
    ...(addressLocality ? { addressLocality } : {}),
    ...(educationRequirements ? { educationRequirements } : {}),
    ...(experienceRequirements ? { experienceRequirements } : {}),
  };
};

// resolveIndustryId operation.
const resolveIndustryId = async (industryValue) => {
  const normalized = toSafeString(industryValue);
  if (!normalized) throw new BadRequestError("Invalid or missing industry");

  if (mongoose.Types.ObjectId.isValid(normalized)) {
    const found = await Industry.findById(normalized).select("_id");
    if (found) return found._id;
  }

  const regex = new RegExp(
    `^${normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    "i",
  );
  const existing = await Industry.findOne({ name: regex }).select("_id");
  if (existing) return existing._id;

  const slug = await createUniqueSlug(Industry, normalized);
  const created = await Industry.create({
    name: normalized,
    slug,
    isActive: true,
  });
  return created._id;
};

// resolveFunctionalAreaIds operation.
const resolveFunctionalAreaIds = async (functionalAreasInput, industryId) => {
  if (
    !Array.isArray(functionalAreasInput) ||
    functionalAreasInput.length === 0
  ) {
    throw new BadRequestError("functionalAreas required (array)");
  }

  const ids = [];
  for (const area of functionalAreasInput) {
    const value = toSafeString(area);
    if (!value) continue;

    if (mongoose.Types.ObjectId.isValid(value)) {
      const found = await FunctionalArea.findById(value).select("_id");
      if (found) {
        ids.push(found._id);
        continue;
      }
    }

    const regex = new RegExp(
      `^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "i",
    );
    let existing = await FunctionalArea.findOne({
      name: regex,
      industry: industryId,
    }).select("_id");
    if (!existing) {
      existing = await FunctionalArea.findOne({
        name: regex,
        isGlobal: true,
      }).select("_id");
    }
    if (!existing) {
      // Fallback: name is globally unique in DB (name_1 unique index),
      // so reuse any existing same-name functional area regardless of industry.
      existing = await FunctionalArea.findOne({ name: regex }).select("_id");
    }

    if (existing) {
      ids.push(existing._id);
      continue;
    }

    try {
      const slug = await createUniqueSlug(FunctionalArea, value);
      const created = await FunctionalArea.create({
        name: value,
        slug,
        industry: industryId,
        isGlobal: false,
        isActive: true,
      });
      ids.push(created._id);
    } catch (error) {
      // Handle race/parallel requests creating same functional area name.
      if (error?.code === 11000) {
        const duplicate = await FunctionalArea.findOne({ name: regex }).select(
          "_id",
        );
        if (duplicate) {
          ids.push(duplicate._id);
          continue;
        }
      }
      throw error;
    }
  }

  // uniqueIds operation.
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id))));
  if (!uniqueIds.length) {
    throw new BadRequestError("functionalAreas required (array)");
  }
  return uniqueIds;
};

const resolveRoleId = async (
  roleValue,
  functionalAreaIds,
  actorId = null,
  collarCategory = null,
) => {
  const normalized = toSafeString(roleValue);
  if (!normalized) return null;

  if (mongoose.Types.ObjectId.isValid(normalized)) {
    const found = await Role.findById(normalized).select("_id");
    if (found) return found._id;
  }

  const primaryFaId = functionalAreaIds?.[0];
  if (!primaryFaId) return null;

  const regex = new RegExp(
    `^${normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    "i",
  );
  const existing = await Role.findOne({
    name: regex,
    functionalArea: primaryFaId,
  }).select("_id");
  if (existing) return existing._id;

  const slug = await createUniqueSlug(Role, normalized);
  const created = await Role.create({
    name: normalized,
    slug,
    functionalArea: primaryFaId,
    isGlobal: false,
    isActive: true,
    isCustom: true,
    createdBy: actorId,
    defaultCollarCategory: collarCategory || null,
  });
  return created._id;
};

// resolveSkillIds operation.
const resolveSkillIds = async (skillsInput = []) => {
  if (!Array.isArray(skillsInput) || skillsInput.length === 0) return [];
  const ids = [];

  for (const skill of skillsInput) {
    const value = toSafeString(skill);
    if (!value) continue;

    if (mongoose.Types.ObjectId.isValid(value)) {
      const found = await Skill.findById(value).select("_id");
      if (found) {
        ids.push(found._id);
        continue;
      }
    }

    const regex = new RegExp(
      `^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "i",
    );
    const existing = await Skill.findOne({ name: regex }).select("_id");
    if (existing) {
      ids.push(existing._id);
      continue;
    }

    const slug = await createUniqueSlug(Skill, value);
    const created = await Skill.create({ name: value, slug, isActive: true });
    ids.push(created._id);
  }

  return Array.from(new Set(ids.map((id) => String(id))));
};

// splitBulkValues operation.
const splitBulkValues = (value) =>
  toSafeString(value)
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter(Boolean);

// hasBulkValue operation.
const hasBulkValue = (value) => {
  if (value instanceof Date) return true;
  return Boolean(toSafeString(value));
};

// normalizeHeaderKey operation.
const normalizeHeaderKey = (value) =>
  toSafeString(value)
    .replace(/\(mandatory\)/gi, "")
    .replace(/[^a-z0-9]+/gi, "")
    .toLowerCase();

const BULK_HEADER_KEY_MAP = new Map(
  BULK_JOB_TEMPLATE_COLUMNS.map((column) => [
    normalizeHeaderKey(column.header),
    column.key,
  ]),
);

// getCellText operation.
const getCellText = (cell) => {
  const value = cell?.value;
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if (value.text) return toSafeString(value.text);
    if (value.result !== undefined) return toSafeString(value.result);
    if (Array.isArray(value.richText))
      return value.richText
        .map((part) => part.text || "")
        .join("")
        .trim();
    if (value.hyperlink && value.text) return toSafeString(value.text);
  }
  return toSafeString(value);
};

// getCellDate operation.
const getCellDate = (cell) => {
  const value = cell?.value;
  if (value instanceof Date) return value;
  const text = getCellText(cell);
  if (!text) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

// getBulkJobCycleDateFilter operation.
const getBulkJobCycleDateFilter = (cycle = "Monthly") => {
  if (cycle === "Total") return {};

  const now = new Date();
  const start = new Date(now);
  if (cycle === "Daily") {
    start.setHours(0, 0, 0, 0);
  } else {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
  }
  return { createdAt: { $gte: start } };
};

// ensureBulkJobPlanLimit operation.
const ensureBulkJobPlanLimit = async (req, res, employerId, incomingCount) => {
  if (req.user?.role !== "employer") return true;

  const plan = await resolveEmployerPlan(req.user.id);
  if (!plan) {
    res.status(403).json({
      success: false,
      code: "PLAN_REQUIRED",
      message:
        "Your employer account needs an active payment plan to use this feature.",
    });
    return false;
  }

  const feature = getFeatureLimit(plan, "jobPostingLimit", "jobLimit");
  if (!feature.enabled || feature.limit === 0) {
    res.status(403).json({
      success: false,
      code: "PLAN_LIMIT_REACHED",
      message: "Job posting is not included in your current plan.",
    });
    return false;
  }

  if (feature.limit === -1) return true;

  const used = await JobPost.countDocuments({
    employer: employerId || req.user.id,
    ...getBulkJobCycleDateFilter(feature.cycle),
  });
  const remaining = Math.max(Number(feature.limit || 0) - used, 0);

  if (incomingCount > remaining) {
    res.status(429).json({
      success: false,
      code: "PLAN_LIMIT_REACHED",
      message: `Bulk upload has ${incomingCount} job(s), but your current plan allows only ${remaining} more job post(s) this ${feature.cycle.toLowerCase()} cycle.`,
      limit: feature.limit,
      used,
      remaining,
      cycle: feature.cycle,
    });
    return false;
  }

  return true;
};

// resolveBulkCompanyProfile operation.
const resolveBulkCompanyProfile = async ({ employerId }) => {
  const profiles = await CompanyProfile.find({ employer: employerId })
    .select("_id companyName status employer email")
    .sort({ createdAt: 1 });
  if (!profiles.length) {
    throw new NotFoundError(
      "Company profile not found for this employer, Please create a company profile first.",
    );
  }

  // profile operation.
  const profile = profiles.find((item) => item.status === "approved");
  if (!profile)
    throw new ForbiddenError(
      "Company profile must be approved before posting jobs",
    );

  return profile;
};

// buildBulkJobPayload operation.
const buildBulkJobPayload = (row, companyProfileDoc, req) => {
  const requiredColumns = [
    ["industry", "Industry"],
    ["functionalAreas", "Functional Area (Department)"],
    ["title", "Role / Job Title"],
    ["collarCategory", "Collar Category"],
    ["description", "Job Description"],
    ["contactEmail", "Contact Email"],
    ["salaryMin", "Minimum Salary"],
    ["salaryMax", "Maximum Salary"],
    ["salaryUnit", "Salary Unit"],
    ["experience", "Experience"],
    ["qualificationType", "Qualification Type"],
    ["qualification", "Exact Degree"],
    ["jobType", "Job Type"],
    ["careerLevel", "Career Level"],
    ["applicationDeadline", "Application Deadline"],
    ["positions", "Number of Openings"],
    ["cities", "Target Cities"],
    ["country", "Country"],
    ["completeAddress", "Office Address (HQ)"],
  ];
  const missingColumns = requiredColumns
    .filter(([key]) => !hasBulkValue(row[key]))
    .map(([, label]) => label);

  if (missingColumns.length) {
    throw new BadRequestError(
      `Missing mandatory column values: ${missingColumns.join(", ")}`,
    );
  }

  const salaryUnit = toSafeString(row.salaryUnit);
  const normalizedSalaryUnit = salaryUnit
    .toLowerCase()
    .replace(/₹/g, "rs")
    .replace(/\s+/g, "");
  const isMonthlyK =
    normalizedSalaryUnit.includes("k/month") ||
    normalizedSalaryUnit.includes("kpermonth") ||
    normalizedSalaryUnit.includes("rs k/month".replace(/\s+/g, ""));
  const offeredSalary = isMonthlyK
    ? `${toSafeString(row.salaryMin)}K - ${toSafeString(row.salaryMax)}K /Month`
    : `${toSafeString(row.salaryMin)} - ${toSafeString(row.salaryMax)} LPA`;

  return {
    title: toSafeString(row.title),
    description: normalizeJobDescriptionSentences(
      toSafeString(row.description),
    ),
    contactEmail: toSafeString(row.contactEmail) || companyProfileDoc.email,
    contactUsername: toSafeString(row.contactUsername),
    jobType: toSafeString(row.jobType) || "Full-time",
    offeredSalary,
    careerLevel: toSafeString(row.careerLevel),
    experience: toSafeString(row.experience),
    gender: toSafeString(row.gender) || "No Preference",
    industry: toSafeString(row.industry),
    qualification: splitBulkValues(row.qualification),
    applicationDeadline: row.applicationDeadline,
    location: {
      country: toSafeString(row.country) || "India",
      city: splitBulkValues(row.cities),
      completeAddress: toSafeString(row.completeAddress),
    },
    remoteWork: toSafeString(row.remoteWork) || "On-site",
    positions: { total: Number(row.positions) || 0 },
    maxApplicants: row.maxApplicants ? Number(row.maxApplicants) : null,
    companyProfile: companyProfileDoc._id,
    role: toSafeString(row.title),
    collarCategory: toSafeString(row.collarCategory),
    skills: splitBulkValues(row.skills),
    functionalAreas: splitBulkValues(row.functionalAreas),
    // The template's "Job Status" column. Validated in createJobPostFromPayload.
    status: toSafeString(row.jobStatus),
    postedBy: req.user.id,
  };
};

const JOB_STATUSES = JobPost.schema.path("status").enumValues;

/**
 * Validates a requested job status. Blank keeps the historical default,
 * Published; matching is case-insensitive so spreadsheet input such as "draft"
 * works. Anything else is rejected.
 */
// normalizeRequestedJobStatus operation.
const normalizeRequestedJobStatus = (value) => {
  const text = toSafeString(value);
  if (!text) return "Published";

  const status = JOB_STATUSES.find(
    (candidate) => candidate.toLowerCase() === text.toLowerCase(),
  );
  if (!status) {
    throw new BadRequestError(
      `status must be one of: ${JOB_STATUSES.join(", ")}`,
    );
  }
  return status;
};

/**
 * Lifecycle fields for a NEW job, shared by the single-job and bulk create
 * paths so the two cannot disagree. Produces ONE authoritative status:
 *
 *   admin-posted (hr-admin / superadmin) -> Draft awaiting the employer's
 *     approval, whatever was requested; respondToAdminPostedJob publishes it
 *   employer-posted                      -> the requested status
 *
 * A Closed job also records who closed it, mirroring updateJobPost.
 */
// buildNewJobLifecycleFields operation.
// const buildNewJobLifecycleFields = ({ requestedStatus, userRole, actorId }) => {
//   const isPostedByAdmin = ["hr-admin", "superadmin"].includes(userRole);
//   const status = isPostedByAdmin ? "Draft" : requestedStatus;

//   return {
//     status,
//     ...(status === "Closed"
//       ? {
//           closedAt: new Date(),
//           closedBy: actorId,
//           closedByRole: ["employer", "hr-admin", "superadmin"].includes(
//             userRole,
//           )
//             ? userRole
//             : "system",
//         }
//       : {}),
//     jobApprovalStatus: isPostedByAdmin ? "pending" : "not_required",
//     jobApprovalRequestedAt: isPostedByAdmin ? new Date() : null,
//   };
// };
const buildNewJobLifecycleFields = ({ requestedStatus, userRole, actorId }) => {
  const isPostedByAdmin = ["hr-admin", "superadmin"].includes(userRole);

  // Admin-created jobs must wait for employer approval.
  const status = isPostedByAdmin ? "Pending" : requestedStatus;

  return {
    status,

    ...(status === "Closed"
      ? {
          closedAt: new Date(),
          closedBy: actorId,
          closedByRole: ["employer", "hr-admin", "superadmin"].includes(
            userRole,
          )
            ? userRole
            : "system",
        }
      : {}),

    jobApprovalStatus: isPostedByAdmin ? "pending" : "not_required",

    jobApprovalRequestedAt: isPostedByAdmin ? new Date() : null,

    jobApprovalExpiryNotifiedAt: null,

    jobApprovalRespondedAt: null,

    jobApprovalRespondedBy: null,
  };
};

const createJobPostFromPayload = async ({
  payload,
  employerId,
  userRole,
  actorId,
}) => {
  const {
    title,
    description,
    contactEmail,
    contactUsername,
    jobType,
    offeredSalary,
    salary,
    careerLevel,
    experience,
    gender,
    industry,
    qualification,
    applicationDeadline,
    location,
    remoteWork,
    positions,
    maxApplicants,
    companyProfile,
    role,
    collarCategory,
    skills = [],
    functionalAreas = [],
  } = payload;

  const requiredFields = [
    "title",
    "description",
    "contactEmail",
    "jobType",
    "offeredSalary",
    "careerLevel",
    "experience",
    "skills",
    "qualification",
    "applicationDeadline",
    "positions",
    "location",
    "functionalAreas",
    "collarCategory",
  ];
  // missingFields operation.
  const missingFields = requiredFields.filter((field) => !payload[field]);
  if (missingFields.length > 0) {
    throw new BadRequestError(
      `Missing required fields: ${missingFields.join(", ")}`,
    );
  }

  // Validated before taxonomy resolution, which can create master records.
  const requestedStatus = normalizeRequestedJobStatus(payload.status);

  const normalizedContactEmail = normalizeEmail(contactEmail);
  if (!isValidEmailAddress(normalizedContactEmail)) {
    throw new BadRequestError("Please enter a valid contact email address");
  }

  if (!Array.isArray(qualification) || qualification.length === 0) {
    throw new BadRequestError("At least one qualification is required");
  }

  if (!Array.isArray(skills) || skills.length === 0) {
    throw new BadRequestError("At least one required skill is required");
  }

  if (
    !location ||
    !location.country ||
    !Array.isArray(location.city) ||
    location.city.length === 0 ||
    !location.completeAddress
  ) {
    throw new BadRequestError(
      "Complete location details are required (country, at least one city, completeAddress)",
    );
  }

  const resolvedIndustryId = await resolveIndustryId(industry);
  const resolvedFunctionalAreaIds = await resolveFunctionalAreaIds(
    functionalAreas,
    resolvedIndustryId,
  );
  const resolvedRoleId = await resolveRoleId(
    role,
    resolvedFunctionalAreaIds,
    actorId,
    collarCategory,
  );
  const resolvedSkillIds = await resolveSkillIds(skills);
  if (resolvedSkillIds.length === 0) {
    throw new BadRequestError("At least one required skill is required");
  }

  if (!positions || !positions.total || Number(positions.total) < 1) {
    throw new BadRequestError("Positions must be at least 1");
  }

  const deadlineDate =
    applicationDeadline instanceof Date
      ? applicationDeadline
      : new Date(applicationDeadline);
  if (Number.isNaN(deadlineDate.getTime())) {
    throw new BadRequestError("Invalid application deadline");
  }

  const normalizedSalary = normalizeSalaryInput(salary);

  const newJobPost = new JobPost({
    jobId: await generateUniqueJobId(),
    employer: employerId,
    postedBy: actorId,
    companyProfile,
    title,
    description: sanitizeJobDescriptionHtml(description),
    contactEmail: normalizedContactEmail,
    contactUsername,
    jobType,
    offeredSalary,
    ...(normalizedSalary ? { salary: normalizedSalary } : {}),
    careerLevel,
    experience,
    gender: gender || "No Preference",
    functionalAreas: resolvedFunctionalAreaIds,
    industry: resolvedIndustryId,
    role: resolvedRoleId,
    collarCategory,
    skills: resolvedSkillIds,
    qualification,
    applicationDeadline: deadlineDate,
    maxApplicants: maxApplicants ? Number(maxApplicants) : null,
    location: {
      country: location.country,
      city: location.city,
      completeAddress: location.completeAddress,
    },
    positions: {
      total: Number(positions.total),
      remaining: Number(positions.total),
    },
    remoteWork: remoteWork || "On-site",
    ...buildNewJobLifecycleFields({ requestedStatus, userRole, actorId }),
  });

  await newJobPost.save();
  return newJobPost;
};

// getAdminAlertUsers operation.
const getAdminAlertUsers = async () => {
  const recipientEmails = new Set();

  if (SUPERADMIN_EMAIL) {
    recipientEmails.add(String(SUPERADMIN_EMAIL).trim().toLowerCase());
  }

  const adminUsers = await User.find({
    isActive: true,
    $or: [
      { role: "hr-admin", status: "approved" },
      { role: "superadmin" },
      ...(SUPERADMIN_EMAIL
        ? [{ email: String(SUPERADMIN_EMAIL).trim().toLowerCase() }]
        : []),
    ],
  }).select("_id name email role");

  adminUsers.forEach((admin) => {
    if (admin?.email) {
      recipientEmails.add(String(admin.email).trim().toLowerCase());
    }
  });

  return {
    emails: Array.from(recipientEmails),
    users: adminUsers,
  };
};

const notifyJobApprovalAdmins = async ({
  jobPost,
  status,
  respondedAt = new Date(),
}) => {
  const adminRecipients = await getAdminAlertUsers();

  const recipients = [
    ...new Set([...adminRecipients.emails, "hr@coimbatorejobs.in"]),
  ];

  await sendJobApprovalAdminNotificationEmail({
    recipients,
    companyName: jobPost.companyProfile?.companyName || "N/A",
    jobTitle: jobPost.title,
    status,
    respondedAt,
  });
};

// jobsController downloadBulkJobTemplate operation handler.
jobsController.downloadBulkJobTemplate = async (req, res, next) => {
  try {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Bulk Jobs");
    worksheet.columns = BULK_JOB_TEMPLATE_COLUMNS;
    worksheet.addRow(BULK_JOB_SAMPLE_ROW);

    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF1967D2" },
    };
    headerRow.alignment = { vertical: "middle", wrapText: true };
    headerRow.eachCell((cell) => {
      cell.border = {
        top: { style: "thin", color: { argb: "FFC7D2FE" } },
        left: { style: "thin", color: { argb: "FFC7D2FE" } },
        bottom: { style: "thin", color: { argb: "FFC7D2FE" } },
        right: { style: "thin", color: { argb: "FFC7D2FE" } },
      };
    });

    worksheet.views = [{ state: "frozen", ySplit: 1 }];
    worksheet.getRow(2).alignment = { wrapText: true };
    worksheet.getColumn("applicationDeadline").numFmt = "yyyy-mm-dd";

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      "attachment; filename=bulk-job-upload-format.xlsx",
    );
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    next(error);
  }
};

// jobsController bulkUploadJobPosts operation handler.
jobsController.bulkUploadJobPosts = async (req, res, next) => {
  try {
    const file = req.file;
    if (!file?.buffer) {
      throw new BadRequestError("Excel file is required");
    }

    const { id: loggedInUserId, role: userRole } = req.user;
    let employerId =
      userRole === "employer"
        ? getEffectiveEmployerId(req.user)
        : loggedInUserId;

    if (["hr-admin", "superadmin"].includes(userRole)) {
      if (!req.body.employerId) {
        throw new BadRequestError(
          "employerId is required for HR-Admin or Superadmin",
        );
      }
      employerId = req.body.employerId;
    }

    if (!mongoose.Types.ObjectId.isValid(employerId)) {
      throw new BadRequestError("Invalid employerId");
    }

    const workbook = new ExcelJS.Workbook();
    const fileName = String(file.originalname || "").toLowerCase();
    let worksheet = null;
    if (fileName.endsWith(".csv")) {
      worksheet = await workbook.csv.read(Readable.from(file.buffer));
    } else {
      await workbook.xlsx.load(file.buffer);
      worksheet = workbook.worksheets[0];
    }
    if (!worksheet) throw new BadRequestError("Excel file has no worksheet");

    const headerRow = worksheet.getRow(1);
    const columnKeyByNumber = new Map();
    headerRow.eachCell((cell, colNumber) => {
      const key = BULK_HEADER_KEY_MAP.get(
        normalizeHeaderKey(getCellText(cell)),
      );
      if (key) columnKeyByNumber.set(colNumber, key);
    });

    const missingTemplateColumns = BULK_JOB_TEMPLATE_COLUMNS.filter(
      (column) => !Array.from(columnKeyByNumber.values()).includes(column.key),
    ).map((column) => column.header);

    if (missingTemplateColumns.length) {
      throw new BadRequestError(
        `Invalid template. Missing columns: ${missingTemplateColumns.join(", ")}`,
      );
    }

    const parsedRows = [];
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const item = { rowNumber };
      let hasValue = false;
      for (const [colNumber, key] of columnKeyByNumber.entries()) {
        const cell = row.getCell(colNumber);
        item[key] =
          key === "applicationDeadline"
            ? getCellDate(cell) || getCellText(cell)
            : getCellText(cell);
        if (toSafeString(item[key])) hasValue = true;
      }
      if (hasValue) parsedRows.push(item);
    });

    const jobRows = [];
    const serialErrors = [];

    for (const row of parsedRows) {
      const serialText = toSafeString(row.serialNumber);
      if (serialText.toUpperCase() === "EX") continue;

      if (!/^\d+$/.test(serialText)) {
        serialErrors.push({
          rowNumber: row.rowNumber,
          message: "S.No is mandatory and must be a number like 1, 2, 3",
        });
        continue;
      }

      jobRows.push({
        ...row,
        serialNumber: Number(serialText),
      });
    }

    if (serialErrors.length) {
      return res.status(400).json({
        success: false,
        message: `${serialErrors.length} row(s) have invalid S.No`,
        createdCount: 0,
        failedCount: serialErrors.length,
        createdJobs: [],
        failedRows: serialErrors,
      });
    }

    if (!jobRows.length) {
      throw new BadRequestError("Excel file does not contain any job rows");
    }

    const canPostByPlan = await ensureBulkJobPlanLimit(
      req,
      res,
      employerId,
      jobRows.length,
    );
    if (!canPostByPlan) return;

    const createdJobs = [];
    const createdJobPosts = [];
    const failedRows = [];
    const companyProfileDoc = await resolveBulkCompanyProfile({ employerId });

    for (const row of jobRows) {
      try {
        const payload = buildBulkJobPayload(row, companyProfileDoc, req);
        const jobPost = await createJobPostFromPayload({
          payload,
          employerId,
          userRole,
          actorId: req.user.id,
        });
        createdJobPosts.push(jobPost);
        createdJobs.push({
          rowNumber: row.rowNumber,
          id: jobPost._id,
          jobId: jobPost.jobId,
          title: jobPost.title,
        });
      } catch (error) {
        failedRows.push({
          rowNumber: row.rowNumber,
          message: error.message || "Failed to create job",
        });
      }
    }

    // Every row has now been saved or has failed. Announce only jobs that were
    // actually persisted AND are live public pages: failed rows never reach this
    // list, and admin uploads (Drafts awaiting approval), Draft / Closed rows and
    // past-deadline rows are skipped. Fire-and-forget through the existing
    // helper, so a Google outage cannot fail the upload.
    const liveJobPosts = createdJobPosts.filter((jobPost) =>
      isPubliclyIndexable(jobPost),
    );
    liveJobPosts
      .slice(0, BULK_INDEXING_NOTIFY_LIMIT)
      .forEach((jobPost) => notifyJobPublished(jobPost, "bulk-upload"));

    if (liveJobPosts.length > BULK_INDEXING_NOTIFY_LIMIT) {
      console.warn(
        `[INDEXING] Bulk upload created ${liveJobPosts.length} live job(s); URL_UPDATED sent for the first ` +
          `${BULK_INDEXING_NOTIFY_LIMIT} only (Indexing API quota). The rest remain in the sitemap and can be ` +
          "submitted with POST /api/v1/indexing/reindex.",
      );
    }

    const status =
      createdJobs.length && failedRows.length
        ? 207
        : createdJobs.length
          ? 201
          : 400;
    return res.status(status).json({
      success: createdJobs.length > 0 && failedRows.length === 0,
      partialSuccess: createdJobs.length > 0 && failedRows.length > 0,
      message: failedRows.length
        ? `${createdJobs.length} job(s) uploaded, ${failedRows.length} row(s) failed`
        : `${createdJobs.length} job(s) uploaded successfully`,
      createdCount: createdJobs.length,
      failedCount: failedRows.length,
      createdJobs,
      failedRows,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Creates a new job post for an authenticated employer
 * @param {Object} req - Request object containing job post data
 * @param {Object} res - Response object to send back the result
 * @param {Function} next - Next middleware function
 */
// jobsController createJobPost operation handler.
jobsController.createJobPost = async (req, res, next) => {
  try {
    // Extract employer ID from authenticated user
    const { id: loggedInUserId, role: userRole } = req.user;

    /**
     * Resolve employerId & companyProfile
     * -----------------------------------
     * employer     → own company only
     * hr-admin     → must pass employerId
     * superadmin   → must pass employerId
     */

    let employerId =
      userRole === "employer"
        ? getEffectiveEmployerId(req.user)
        : loggedInUserId;

    // For hr-admin and superadmin, employerId must be provided in body
    if (["hr-admin", "superadmin"].includes(userRole)) {
      if (!req.body.employerId) {
        throw new BadRequestError(
          "employerId is required for HR-Admin or Superadmin",
        );
      }
      employerId = req.body.employerId;
    }

    if (!mongoose.Types.ObjectId.isValid(employerId)) {
      throw new BadRequestError("Invalid employerId");
    }

    const canPostByPlan = await requireEmployerJobPostLimit(
      req,
      res,
      employerId,
    );
    if (!canPostByPlan) return;

    /**
     * Validate company profile
     */
    const companyProfileDoc = await CompanyProfile.findOne({
      employer: employerId,
    });
    if (!companyProfileDoc) {
      throw new NotFoundError(
        "Company profile not found for this employer, Please create a company profile first.",
      );
    }

    if (companyProfileDoc.status !== "approved") {
      throw new ForbiddenError(
        "Company profile must be approved before posting jobs",
      );
    }

    const {
      title,
      description,
      contactEmail,
      contactUsername,
      // specialisms,
      jobType,
      offeredSalary,
      salary, // optional structured salary { min, max, currency, unit }
      careerLevel,
      experience,
      gender,
      industry,
      qualification,
      applicationDeadline,
      location,
      remoteWork,
      positions,
      maxApplicants,
      companyProfile, // Added to allow explicit selection if needed
      role, // singular ID
      collarCategory,
      skills = [],
      functionalAreas = [], // required array of IDs
    } = req.body;

    // Validate required fields
    const requiredFields = [
      "title",
      "description",
      "contactEmail",
      "jobType",
      "offeredSalary",
      "careerLevel",
      "experience",
      "skills",
      "qualification",
      "applicationDeadline",
      "positions",
      "location",
      "functionalAreas",
      "collarCategory",
    ];
    // missingFields operation.
    const missingFields = requiredFields.filter((field) => !req.body[field]);
    if (missingFields.length > 0) {
      throw new BadRequestError(
        `Missing required fields: ${missingFields.join(", ")}`,
      );
    }

    // Respect the requested lifecycle status (the post-job forms offer Draft /
    // Published / Closed); omitting it keeps the historical default, Published.
    // Validated here, before taxonomy resolution, which can create master records.
    const requestedStatus = normalizeRequestedJobStatus(req.body.status);

    const normalizedContactEmail = normalizeEmail(contactEmail);
    if (!isValidEmailAddress(normalizedContactEmail)) {
      throw new BadRequestError("Please enter a valid contact email address");
    }

    // console.log("Creating job post with data:", req.body);

    if (!Array.isArray(qualification) || qualification.length === 0) {
      throw new BadRequestError(
        "At least one qualification is required (must be an array)",
      );
    }

    if (!Array.isArray(skills) || skills.length === 0) {
      throw new BadRequestError("At least one required skill is required");
    }

    // Validate location object (Ensuring city is an array and not empty)
    if (
      !location ||
      !location.country ||
      !Array.isArray(location.city) ||
      location.city.length === 0 ||
      !location.completeAddress
    ) {
      throw new BadRequestError(
        "Complete location details are required (country, at least one city, completeAddress)",
      );
    }

    // commented out old specialism  for now
    // Validate specialisms
    // if (!Array.isArray(specialisms) || specialisms.length === 0) {
    //   throw new BadRequestError('At least one specialism is required');
    // }

    const resolvedIndustryId = await resolveIndustryId(industry);
    const resolvedFunctionalAreaIds = await resolveFunctionalAreaIds(
      functionalAreas,
      resolvedIndustryId,
    );
    const resolvedRoleId = await resolveRoleId(
      role,
      resolvedFunctionalAreaIds,
      req.user.id,
      collarCategory,
    );
    const resolvedSkillIds = await resolveSkillIds(skills);
    if (resolvedSkillIds.length === 0) {
      throw new BadRequestError("At least one required skill is required");
    }

    if (!COLLAR_CATEGORIES.includes(collarCategory)) {
      throw new BadRequestError("Invalid collar category");
    }

    if (!positions || !positions.total || Number(positions.total) < 1) {
      throw new BadRequestError("Positions must be at least 1");
    }

    // Optional structured salary (validated; undefined when not usable)
    const normalizedSalary = normalizeSalaryInput(salary);

    // Validate companyProfile if provided explicitly
    if (companyProfile && !mongoose.Types.ObjectId.isValid(companyProfile)) {
      throw new BadRequestError("Invalid companyProfile ID");
    }

    // Validate skills
    // if (skills && Array.isArray(skills)) {
    //   for (const id of skills) {
    //     if (!mongoose.Types.ObjectId.isValid(id)) {
    //       throw new BadRequestError(`Invalid skill ID: ${id}`);
    //     }
    //     if (!(await Skill.findById(id))) {
    //       throw new NotFoundError(`Skill not found: ${id}`);
    //     }
    //   }
    // }

    // Validate location.city (prefer seeded, but allow custom)
    if (Array.isArray(location.city)) {
      for (const city of location.city) {
        const cityLocation = await Location.findOne({ name: city });
        if (!cityLocation) {
          console.warn(`Custom city added: ${city}`);
        }
      }
    }

    const isPostedByAdmin = ["hr-admin", "superadmin"].includes(userRole);

    let approvalToken = null;

    if (isPostedByAdmin) {
      approvalToken = crypto.randomBytes(32).toString("hex");
    }

    // Create new job post
    const newJobPost = new JobPost({
      jobId: await generateUniqueJobId(),
      employer: employerId, // the actual company owner
      postedBy: req.user.id, // who is posting (employer or hr-admin)
      companyProfile: companyProfile || companyProfileDoc._id, // Use provided ID or default to employer’s profile
      title,
      description,
      contactEmail: normalizedContactEmail,
      contactUsername,
      // specialisms,
      jobType,
      offeredSalary,
      ...(normalizedSalary ? { salary: normalizedSalary } : {}),
      careerLevel,
      experience,
      gender: gender || "No Preference",
      functionalAreas: resolvedFunctionalAreaIds,
      industry: resolvedIndustryId,
      role: resolvedRoleId,
      collarCategory,
      skills: resolvedSkillIds,
      qualification,
      applicationDeadline,
      maxApplicants: maxApplicants ? Number(maxApplicants) : null,
      location: {
        country: location.country,
        city: location.city, // This is now an array
        completeAddress: location.completeAddress,
      },
      positions: {
        total: Number(positions.total),
        remaining: Number(positions.total),
      },
      remoteWork: remoteWork || "On-site", // Default to On-site
      // ONE authoritative status: admin posts start as a Draft awaiting employer
      // approval; employers get the status they requested.
      ...buildNewJobLifecycleFields({
        requestedStatus,
        userRole,
        actorId: req.user.id,
      }),
      ...(isPostedByAdmin
        ? {
            jobApprovalTokenHash: crypto
              .createHash("sha256")
              .update(approvalToken)
              .digest("hex"),

            // jobApprovalTokenExpiresAt: new Date(
            //   Date.now() + 48 * 60 * 60 * 1000,
            // ),
            jobApprovalTokenExpiresAt: new Date(
              Date.now() + 24 * 60 * 60 * 1000,
            ),
          }
        : {}),
    });

    await newJobPost.save();

    // Public job page for this post. Resolved AFTER save() so the canonical slug
    // written by the model's pre-save hook is available; admin notifications link
    // straight to the live job rather than to a dashboard listing.
    const publicJobPath = buildPublicJobPath(newJobPost);
    const publicJobUrl = buildPublicJobUrl(
      newJobPost,
      process.env.FRONTEND_URL,
    );

    // Tell Google about the new JobPosting page. Fire-and-forget by design:
    // notifyJobPublished() never throws and never awaits the round trip, so a
    // slow or unavailable Indexing API cannot delay or fail job creation. It
    // self-skips when the job is not a live public page.
    notifyJobPublished(newJobPost, "create");
    const populatedJobForEmail = await JobPost.findById(newJobPost._id)
      .populate("functionalAreas", "name")
      .populate("industry", "name")
      .populate("role", "name")
      .lean();

    const adminRecipients = await getAdminAlertUsers();
    const recipients = adminRecipients.emails;
    const actor = await User.findById(req.user.id).select("name email role");
    const actorLabel =
      actor?.email ||
      (actor?.role === "superadmin"
        ? "Super Admin"
        : actor?.role === "hr-admin"
          ? "HR Admin"
          : "Employer");

    if (recipients.length) {
      console.log(
        `[JOB_POST_ADMIN_ALERT] Triggered for job="${newJobPost.title}" (${newJobPost._id}) | postedByRole=${userRole || "employer"} | recipients=${recipients.join(", ")}`,
      );

      const emailResults = await Promise.allSettled(
        recipients.map((recipient) =>
          sendSuperadminAlertEmail({
            superadminEmail: recipient,
            eventType: "job_posted",
            userEmail: newJobPost.contactEmail,
            userRole: userRole || "employer",
            message: `Job "${newJobPost.title}" posted for ${companyProfileDoc.companyName} by ${actorLabel}`,
            actorEmail: actorLabel,
            dashboardLink: `${process.env.FRONTEND_URL}/super-admin-dashboard/manage-jobs`,
          }),
        ),
      );

      emailResults.forEach((result, index) => {
        const recipient = recipients[index];
        if (result.status === "fulfilled") {
          console.log(
            `[JOB_POST_ADMIN_ALERT] Sent successfully -> ${recipient}`,
          );
        } else {
          console.error(
            `[JOB_POST_ADMIN_ALERT] Failed -> ${recipient}:`,
            result.reason?.message || result.reason || "Unknown error",
          );
        }
      });

      const adminNotificationPayload = {
        ...notificationPresets.emailUpdate(
          "New Job Posted",
          `A new job, "${newJobPost.title}", was posted for ${companyProfileDoc.companyName} by ${actorLabel}.`,
        ),
        jobPost: newJobPost._id,
        actionUrl: publicJobPath,
      };

      await Promise.allSettled(
        adminRecipients.users.map((adminUser) =>
          createNotification(
            adminUser._id,
            "email_update",
            adminNotificationPayload,
          ),
        ),
      );

      await sendPushToUsers(
        adminRecipients.users.map((adminUser) => adminUser._id),
        {
          title: adminNotificationPayload.title,
          body: adminNotificationPayload.description,
          link: publicJobUrl,
          data: {
            type: "job_posted",
            jobPostId: newJobPost._id,
            actionUrl: adminNotificationPayload.actionUrl,
          },
        },
      );
    } else {
      console.warn(
        `[JOB_POST_ADMIN_ALERT] Skipped for job="${newJobPost.title}" (${newJobPost._id}) because no recipients were found`,
      );
    }

    if (userRole === "employer" && actor?.email) {
      console.log(
        `[JOB_POST_EMPLOYER_CONFIRMATION] Triggered for job="${newJobPost.title}" (${newJobPost._id}) -> ${actor.email}`,
      );
      await sendEmployerJobPostedEmail({
        recipient: actor.email,
        employerName: actor?.name || "Employer",
        jobTitle: newJobPost.title,
        companyName: companyProfileDoc.companyName,
        dashboardLink: `${process.env.FRONTEND_URL}/employers-dashboard/manage-jobs`,
        jobDetailsLink: buildPublicJobLink(populatedJobForEmail || newJobPost),
        jobDetails: buildEmailJobDetails(populatedJobForEmail || newJobPost),
      });
      const employerNotificationPayload = {
        ...notificationPresets.emailUpdate(
          "Job Posted Successfully",
          `Your job "${newJobPost.title}" has been posted and is now live.`,
        ),
        jobPost: newJobPost._id,
        actionUrl: "/employers-dashboard/manage-jobs",
      };
      await createNotification(
        actor._id,
        "email_update",
        employerNotificationPayload,
      );
      await sendPushToUsers([actor._id], {
        title: employerNotificationPayload.title,
        body: employerNotificationPayload.description,
        link: `${process.env.FRONTEND_URL}/employers-dashboard/manage-jobs`,
        data: {
          type: "job_posted",
          jobPostId: newJobPost._id,
          actionUrl: employerNotificationPayload.actionUrl,
        },
      });
      console.log(
        `[JOB_POST_EMPLOYER_CONFIRMATION] Completed for job="${newJobPost.title}" (${newJobPost._id}) -> ${actor.email}`,
      );
    } else if (userRole === "employer") {
      console.warn(
        `[JOB_POST_EMPLOYER_CONFIRMATION] Skipped for job="${newJobPost.title}" (${newJobPost._id}) because employer email not found`,
      );
    } else if (["hr-admin", "superadmin"].includes(userRole)) {
      const selectedEmployer = await User.findById(employerId).select(
        "name email contactEmail isSystemGeneratedEmail",
      );
      const employerEmailRecipients = new Set();

      if (selectedEmployer?.isSystemGeneratedEmail) {
        addRealEmail(employerEmailRecipients, selectedEmployer.contactEmail);
      } else {
        addRealEmail(employerEmailRecipients, selectedEmployer?.email);
        addRealEmail(employerEmailRecipients, selectedEmployer?.contactEmail);
      }
      addRealEmail(employerEmailRecipients, companyProfileDoc.email);

      const employerRecipients = Array.from(employerEmailRecipients);

      // const backendBaseUrl = String(process.env.BACKEND_URL || "")
      //   .trim()
      //   .replace(/\/+$/, "");

      // if (!backendBaseUrl) {
      //   throw new Error("BACKEND_URL is not configured");
      // }

      // const buildEmailApprovalUrl = (action) => {
      //   const params = new URLSearchParams({
      //     token: approvalToken,
      //     action,
      //   });

      //   return (
      //     `${backendBaseUrl}/api/v1/employer-dashboard/jobs/` +
      //     `${newJobPost._id}/email-approval-response?${params.toString()}`
      //   );
      // };

      // const acceptUrl = buildEmailApprovalUrl("accept");
      // const denyUrl = buildEmailApprovalUrl("deny");

      if (employerRecipients.length) {
        console.log(
          `[JOB_POST_ADMIN_EMPLOYER_NOTICE] Triggered for job="${newJobPost.title}" (${newJobPost._id}) -> ${employerRecipients.join(", ")}`,
        );

        const approvalToken = crypto.randomBytes(32).toString("hex");

        const approvalTokenHash = crypto
          .createHash("sha256")
          .update(approvalToken)
          .digest("hex");

        // const approvalTokenExpiresAt = new Date(
        //   Date.now() + 48 * 60 * 60 * 1000,
        // );
        // const approvalTokenExpiresAt = new Date(
        //   Date.now() + 24 * 60 * 60 * 1000,
        // );
        const approvalRequestedAt = new Date(newJobPost.jobApprovalRequestedAt);

        const approvalTokenExpiresAt = new Date(
          approvalRequestedAt.getTime() + 24 * 60 * 60 * 1000,
        );

        // Store only the hashed token.
        const approvalTokenJob = await JobPost.findOneAndUpdate(
          {
            _id: newJobPost._id,
            jobApprovalStatus: "pending",
          },
          {
            $set: {
              jobApprovalTokenHash: approvalTokenHash,
              jobApprovalTokenExpiresAt: approvalTokenExpiresAt,
            },
          },
          {
            new: true,
          },
        );

        if (!approvalTokenJob) {
          throw new BadRequestError(
            "Unable to generate employer job approval link",
          );
        }

        // const frontendBaseUrl = String(
        //   process.env.FRONTEND_URL || "https://coimbatorejobs.in",
        // ).replace(/\/+$/, "");

        // const buildEmailApprovalUrl = (action) => {
        //   const params = new URLSearchParams({
        //     jobId: String(newJobPost._id),
        //     token: approvalToken,
        //     action,
        //   });

        //   return `${frontendBaseUrl}/job-approval?${params.toString()}`;
        // };

        // const acceptUrl = buildEmailApprovalUrl("accept");
        // const denyUrl = buildEmailApprovalUrl("deny");
        const backendBaseUrl = String(process.env.BACKEND_URL || "")
          .trim()
          .replace(/\/+$/, "");

        if (!backendBaseUrl) {
          throw new Error("BACKEND_URL is not configured");
        }

        const buildEmailApprovalUrl = (action) => {
          const params = new URLSearchParams({
            token: approvalToken,
            action,
          });

          return `${backendBaseUrl}/api/v1/employer-dashboard/jobs/${newJobPost._id}/email-approval-response?${params.toString()}`;
        };

        const acceptUrl = buildEmailApprovalUrl("accept");
        const denyUrl = buildEmailApprovalUrl("deny");

        // const employerEmailResults = await Promise.allSettled(
        //   employerRecipients.map((recipient) =>
        //     // sendEmployerJobPostedEmail({
        //     //   recipient,
        //     //   employerName:
        //     //     selectedEmployer?.name ||
        //     //     companyProfileDoc.companyName ||
        //     //     "Employer",
        //     //   jobTitle: newJobPost.title,
        //     //   companyName: companyProfileDoc.companyName,
        //     //   dashboardLink: `${process.env.FRONTEND_URL}/employers-dashboard/manage-jobs`,
        //     //   jobDetailsLink: buildPublicJobLink(
        //     //     populatedJobForEmail || newJobPost,
        //     //   ),
        //     //   postedByAdmin: true,
        //     //   acceptUrl,
        //     //   denyUrl,
        //     //   jobDetails: buildEmailJobDetails(
        //     //     populatedJobForEmail || newJobPost,
        //     //   ),
        //     // }),
        //     sendEmployerJobPostedEmail({
        //       recipient,
        //       employerName:
        //         selectedEmployer?.name ||
        //         companyProfileDoc.companyName ||
        //         "Employer",

        //       jobTitle: newJobPost.title,
        //       companyName: companyProfileDoc.companyName,

        //       dashboardLink: `${process.env.FRONTEND_URL}/employers-dashboard/manage-jobs`,

        //       jobDetailsLink: buildPublicJobLink(
        //         populatedJobForEmail || newJobPost,
        //       ),

        //       postedByAdmin: true,

        //       acceptUrl,
        //       denyUrl,

        //       jobDetails: buildEmailJobDetails(
        //         populatedJobForEmail || newJobPost,
        //       ),
        //     }),
        //   ),
        // );
        const employerEmailResults = await Promise.allSettled(
          employerRecipients.map(async (recipient) => {
            // First: Send the job approval email.
            await sendEmployerJobPostedEmail({
              recipient,

              employerName:
                selectedEmployer?.name ||
                companyProfileDoc.companyName ||
                "Employer",

              jobTitle: newJobPost.title,

              companyName: companyProfileDoc.companyName,

              dashboardLink: `${process.env.FRONTEND_URL}/employers-dashboard/manage-jobs`,

              jobDetailsLink: buildPublicJobLink(
                populatedJobForEmail || newJobPost,
              ),

              postedByAdmin: true,

              acceptUrl,
              denyUrl,

              jobDetails: buildEmailJobDetails(
                populatedJobForEmail || newJobPost,
              ),
            });

            // Second: Send a separate acknowledgement email.
            const acknowledgementSent =
              await sendEmployerJobApprovalAcknowledgementEmail({
                recipient,

                employerName:
                  selectedEmployer?.name ||
                  companyProfileDoc.companyName ||
                  "Employer",

                jobTitle: newJobPost.title,

                companyName: companyProfileDoc.companyName,

                jobDetails: buildEmailJobDetails(
                  populatedJobForEmail || newJobPost,
                ),
              });

            if (!acknowledgementSent) {
              throw new Error(`Acknowledgement email failed for ${recipient}`);
            }

            return {
              recipient,
              approvalEmailSent: true,
              acknowledgementEmailSent: true,
            };
          }),
        );

        employerEmailResults.forEach((result, index) => {
          const recipient = employerRecipients[index];

          if (result.status === "fulfilled") {
            console.log(
              `[JOB_POST_ADMIN_EMPLOYER_NOTICE] Both emails sent successfully -> ${recipient}`,
            );
          } else {
            console.error(
              `[JOB_POST_ADMIN_EMPLOYER_NOTICE] Email sending failed -> ${recipient}:`,
              result.reason?.message || result.reason || "Unknown error",
            );
          }
        });

        employerEmailResults.forEach((result, index) => {
          const recipient = employerRecipients[index];
          if (result.status === "fulfilled") {
            console.log(
              `[JOB_POST_ADMIN_EMPLOYER_NOTICE] Sent successfully -> ${recipient}`,
            );
          } else {
            console.error(
              `[JOB_POST_ADMIN_EMPLOYER_NOTICE] Failed -> ${recipient}:`,
              result.reason?.message || result.reason || "Unknown error",
            );
          }
        });

        if (selectedEmployer?._id) {
          const employerNotificationPayload = {
            ...notificationPresets.emailUpdate(
              "Job Approval Required",
              `Coimbatore Jobs administration prepared "${newJobPost.title}" for ${companyProfileDoc.companyName}. Please accept or ignore it in Manage Jobs.`,
            ),
            jobPost: newJobPost._id,
            actionUrl: "/employers-dashboard/manage-jobs",
          };
          await createNotification(
            selectedEmployer._id,
            "email_update",
            employerNotificationPayload,
          );
          await sendPushToUsers([selectedEmployer._id], {
            title: employerNotificationPayload.title,
            body: employerNotificationPayload.description,
            link: `${process.env.FRONTEND_URL}/employers-dashboard/manage-jobs`,
            data: {
              type: "job_approval_required",
              jobPostId: newJobPost._id,
              actionUrl: employerNotificationPayload.actionUrl,
            },
          });
        }
      } else {
        console.warn(
          `[JOB_POST_ADMIN_EMPLOYER_NOTICE] Skipped for job="${newJobPost.title}" (${newJobPost._id}) because selected employer/company email was not found`,
        );
      }
    }

    return res.status(201).json({
      success: true,
      message: isPostedByAdmin
        ? "Job post created and sent to employer for approval"
        : "Job post created successfully",
      jobPost: newJobPost,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Fetches a list of job posts, filtered by employer for non-superadmins
 * @param {Object} req - Request object
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// jobsController getJobPosts operation handler.
jobsController.getJobPosts = async (req, res, next) => {
  try {
    const { role: userRole, id: userId } = req.user;
    const {
      scope = "all", // hr-admin: assigned | all
      status = "All",
      search = "",
    } = req.query;

    // Build base query
    let query = {};
    const now = new Date();

    // Restrict to employer's own job posts unless superadmin, hr-admin
    if (userRole === "employer") {
      // Employer → jobs of their company
      query.employer = userId;
    }

    if (userRole === "hr-admin" || userRole === "superadmin") {
      if (scope === "assigned") {
        // Assigned scope:
        // hr-admin/superadmin -> employers assigned to any HR admin,
        // admin-created employers, and jobs posted directly by admins.
        let assignedEmployerIds = [];

        const hrAdmins = await User.find({
          role: "hr-admin",
          isActive: true,
        }).select("employerIds");
        assignedEmployerIds = [
          ...new Set(
            hrAdmins.flatMap((hr) =>
              (hr.employerIds || []).map((id) => id.toString()),
            ),
          ),
        ];

        const adminUsers = await User.find({
          role: { $in: ["hr-admin", "superadmin"] },
          isActive: true,
        }).select("_id");
        // adminUserIds operation.
        const adminUserIds = adminUsers.map((admin) => admin._id);

        const createdEmployers = await User.find({
          role: "employer",
          createdBy: { $in: adminUserIds },
          isDeleted: { $ne: true },
        }).select("_id");
        // createdEmployerIds operation.
        const createdEmployerIds = createdEmployers.map((u) =>
          u._id.toString(),
        );

        const effectiveEmployerIds = [
          ...new Set([...assignedEmployerIds, ...createdEmployerIds]),
        ]
          .filter((id) => mongoose.Types.ObjectId.isValid(id))
          .map((id) => new mongoose.Types.ObjectId(id));

        query = {
          $or: [
            { employer: { $in: effectiveEmployerIds } },
            { postedBy: { $in: adminUserIds } },
          ],
        };
      } else {
        // `all` scope = platform-wide for HR Admin / Superadmin
        query = {};
      }
    }

    // Filter expired jobs based on user role
    // HR-Admin (all scope) and Superadmin: see ALL jobs including expired
    // Employers: see only their own jobs (including expired)
    // Candidates/Public: see only active, non-expired jobs
    if (userRole !== "hr-admin" && userRole !== "superadmin") {
      // For candidates/public: exclude expired jobs
      if (userRole !== "employer") {
        query.applicationDeadline = { $gte: now };
      }
    }

    if (status && status !== "All") {
      query.status = status;
    }

    // Candidates may use this authenticated list route, but approval-pending
    // admin posts remain private until explicitly accepted.
    if (userRole === "candidate") query = publicJobApprovalFilter(query);

    // Query and populate related company profile (only name and logo)
    const jobPosts = await JobPost.find(query)
      .populate("companyProfile", "companyName logo email publicPhone phone")
      .populate("employer", "name role email")
      .populate("postedBy", "name role email")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug defaultCollarCategory")
      .populate("skills", "name")
      .select(
        "employer companyProfile title location applicantCount status jobApprovalStatus jobApprovalRequestedAt jobApprovalRespondedAt jobApprovalRespondedBy closedAt closedBy closedByRole candidateSelectionSource candidateSelectionSourceUpdatedAt candidateSelectionSourceUpdatedBy createdAt applicationDeadline postedBy slug salary offeredSalary",
      )
      .select(
        "jobId employer companyProfile title location applicantCount status jobApprovalStatus jobApprovalRequestedAt jobApprovalRespondedAt jobApprovalRespondedBy closedAt closedBy closedByRole candidateSelectionSource candidateSelectionSourceUpdatedAt candidateSelectionSourceUpdatedBy createdAt applicationDeadline postedBy",
      )
      .sort({ createdAt: -1 }); // Most recent first
    await ensureJobIds(jobPosts);

    const normalizedSearch = String(search || "")
      .trim()
      .toLowerCase();
    const filteredJobPosts = normalizedSearch
      ? jobPosts.filter((job) => {
          const title = String(job.title || "").toLowerCase();
          const companyName = String(
            job.companyProfile?.companyName || "",
          ).toLowerCase();
          const companyEmail = String(
            job.companyProfile?.email || "",
          ).toLowerCase();
          return (
            title.includes(normalizedSearch) ||
            companyName.includes(normalizedSearch) ||
            companyEmail.includes(normalizedSearch)
          );
        })
      : jobPosts;

    const monthKey = getIstMonthKey();
    // filteredJobIds operation.
    const filteredJobIds = filteredJobPosts.map((job) => job._id);
    const downloadUsageAgg = filteredJobIds.length
      ? await EmployerResumeDownloadLog.aggregate([
          {
            $match: {
              monthKey,
              jobPost: { $in: filteredJobIds },
            },
          },
          {
            $group: {
              _id: "$jobPost",
              downloadsUsed: { $sum: 1 },
            },
          },
        ])
      : [];

    const downloadUsageMap = new Map(
      downloadUsageAgg.map((item) => [
        String(item._id),
        Number(item.downloadsUsed || 0),
      ]),
    );

    const applicationReleaseAgg = filteredJobIds.length
      ? await Application.aggregate([
          { $match: { jobPost: { $in: filteredJobIds } } },
          {
            $group: {
              _id: "$jobPost",
              totalApplications: { $sum: 1 },
              releasedApplications: {
                $sum: { $cond: [{ $eq: ["$releasedToEmployer", true] }, 1, 0] },
              },
              pendingReleaseApplications: {
                $sum: { $cond: [{ $eq: ["$releasedToEmployer", true] }, 0, 1] },
              },
            },
          },
        ])
      : [];

    const applicationReleaseMap = new Map(
      applicationReleaseAgg.map((item) => [String(item._id), item]),
    );

    let employerResumeUsage = null;
    let employerResumeFeature = {
      enabled: true,
      limit: MONTHLY_RESUME_LIMIT,
      cycle: "Monthly",
    };

    if (userRole === "employer") {
      const plan = await resolveEmployerPlan(userId);
      employerResumeFeature = getFeatureLimit(
        plan,
        "resumeDownloads",
        "resumeLimit",
      );
      employerResumeUsage = await getEmployerResumeDownloadUsage(
        userId,
        employerResumeFeature.cycle,
      );
    }

    // jobPostsWithDownloadUsage operation.
    const jobPostsWithDownloadUsage = filteredJobPosts.map((job) => {
      const jobDownloadsUsed = downloadUsageMap.get(String(job._id)) || 0;
      const downloadsUsed = employerResumeUsage?.total ?? jobDownloadsUsed;
      const limit = employerResumeFeature.limit;
      const jobWithCurrentCollar = applyCurrentRoleCollarCategory(job);
      const releaseStats = applicationReleaseMap.get(String(job._id)) || {};
      const totalApplications = Number(releaseStats.totalApplications || 0);
      const releasedApplications = Number(
        releaseStats.releasedApplications || 0,
      );
      const pendingReleaseApplications = Number(
        releaseStats.pendingReleaseApplications || 0,
      );
      const visibleApplicationCount =
        userRole === "employer"
          ? releasedApplications
          : Number(jobWithCurrentCollar.applicantCount || 0) ||
            totalApplications;

      return {
        ...jobWithCurrentCollar,
        applicantCount: visibleApplicationCount,
        totalApplications,
        releasedApplications,
        pendingReleaseApplications:
          userRole === "employer" ? 0 : pendingReleaseApplications,
        canEmployerApproveJob:
          userRole === "employer" &&
          jobWithCurrentCollar.jobApprovalStatus === "pending" &&
          String(jobWithCurrentCollar.employer || "") === String(userId),
        resumeDownloadUsage: {
          used: downloadsUsed,
          limit,
          label:
            limit === -1
              ? `${downloadsUsed}/Unlimited`
              : `${downloadsUsed}/${limit}`,
          isLimitReached: limit !== -1 && downloadsUsed >= limit,
          limitScope: userRole === "employer" ? "employer" : "job",
          cycle: employerResumeFeature.cycle,
          jobDownloadsUsed,
          profileDownloads: employerResumeUsage?.profileDownloads || 0,
          applicantDownloads:
            employerResumeUsage?.applicantDownloads || jobDownloadsUsed,
        },
      };
    });

    return res.status(200).json({
      success: true,
      jobPosts: jobPostsWithDownloadUsage,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Fetches job posts created by employers themselves.
 *
 * Access Rules:
 * ----------------------------------------------------
 * employer      → can see ONLY their own job posts
 * hr-admin      → can see ALL employer-created job posts
 * superadmin    → can see ALL employer-created job posts
 *
 * Employer-created job condition:
 * ----------------------------------------------------
 * postedBy === employer
 *
 */
// jobsController getEmployerJobPosts operation handler.
jobsController.getEmployerJobPosts = async (req, res, next) => {
  try {
    const { role: userRole, id: userId } = req.user;

    // Base MongoDB query
    let query = {};

    /**
     * EMPLOYER
     * ------------------------------------------------
     * Employers should see ONLY the jobs
     * created under their own employer account.
     */
    if (userRole === "employer") {
      query.employer = userId;
      query.postedBy = userId; // employer created it themselves
    }

    /**
     * HR-ADMIN / SUPERADMIN
     * ------------------------------------------------
     * Admins can view ALL employer-created jobs.
     * We identify employer-created jobs by checking:
     * postedBy === employer
     */
    if (["hr-admin", "superadmin"].includes(userRole)) {
      query.$expr = { $eq: ["$postedBy", "$employer"] };
    }

    // Fetch jobs with minimal required fields
    const jobPosts = await JobPost.find(query)
      .populate("companyProfile", "companyName logo publicPhone phone")
      .populate("employer", "name email")
      .select(
        "jobId title status closedAt closedBy closedByRole candidateSelectionSource candidateSelectionSourceUpdatedAt candidateSelectionSourceUpdatedBy employer companyProfile postedBy createdAt applicationDeadline",
      )
      .sort({ createdAt: -1 });
    await ensureJobIds(jobPosts);

    // Success response
    return res.status(200).json({
      success: true,
      count: jobPosts.length,
      jobPosts,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Fetches job posts created by HR-Admins or Superadmins
 * on behalf of employers.
 *
 * Access Rules:
 * ----------------------------------------------------
 * hr-admin      → sees ONLY jobs posted by themselves
 * superadmin    → sees ALL admin-created job posts
 *
 * Admin-created job condition:
 * ----------------------------------------------------
 * postedBy !== employer
 */
// jobsController getAdminPostedJobs operation handler.
jobsController.getAdminPostedJobs = async (req, res, next) => {
  try {
    const { role: userRole, id: userId } = req.user;

    // Base query for admin-created jobs
    let query = {
      $expr: { $ne: ["$postedBy", "$employer"] },
    };

    /**
     * HR-ADMIN
     * ------------------------------------------------
     * HR-Admin can only see jobs posted by themselves.
     */
    if (userRole === "hr-admin") {
      query.postedBy = userId;
    }

    /**
     * SUPERADMIN
     * ------------------------------------------------
     * Superadmin can see ALL admin-created jobs.
     * No additional filters required.
     */

    const jobPosts = await JobPost.find(query)
      .populate("companyProfile", "companyName logo publicPhone phone")
      .populate("employer", "name email")
      .populate("postedBy", "name role")
      .select(
        "jobId title status closedAt closedBy closedByRole candidateSelectionSource candidateSelectionSourceUpdatedAt candidateSelectionSourceUpdatedBy employer companyProfile postedBy createdAt applicationDeadline",
      )
      .sort({ createdAt: -1 });
    await ensureJobIds(jobPosts);

    return res.status(200).json({
      success: true,
      count: jobPosts.length,
      jobPosts,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Fetches a single job post for editing
 * @param {Object} req - Request object containing job post ID
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// jobsController getJobPost operation handler.
jobsController.getJobPost = async (req, res, next) => {
  try {
    const user = req.user;
    const jobPostId = req.params.id;

    // Accept either a Mongo ObjectId or a SEO slug in the same :id param
    const query = mongoose.Types.ObjectId.isValid(jobPostId)
      ? { _id: jobPostId }
      : { slug: jobPostId };

    // Public SEO-ready projection: explicit whitelist so no PII or internal
    // analytics fields are ever exposed on this public endpoint.
    const PUBLIC_JOB_FIELDS = [
      "jobId",
      "title",
      "description",
      "slug",
      "seoKeywords",
      "jobType",
      "offeredSalary",
      "salary",
      "careerLevel",
      "experience",
      "gender",
      "qualification",
      "remoteWork",
      "collarCategory",
      "location",
      "positions",
      "applicationDeadline",
      "status",
      "companyProfile",
      "industry",
      "functionalAreas",
      "role",
      "skills",
      "createdAt",
      "updatedAt",
    ].join(" ");

    const PRIVATE_JOB_FIELDS = [
      "employer",
      "postedBy",
      "contactEmail",
      "contactUsername",
      "jobApprovalStatus",
    ].join(" ");

    const jobPost = await JobPost.findOne(query)
      .populate({
        path: "companyProfile",
        skipInvalidIds: true,
        // Public job detail responses may expose only public company-card fields.
        // Phone numbers and private contact data stay behind the company-profile
        // authorization endpoint.
        select: "companyName logo slug website industry",
        populate: {
          path: "industry",
          select: "name slug",
          skipInvalidIds: true,
        },
      })
      .populate({
        path: "functionalAreas",
        select: "name slug",
        skipInvalidIds: true,
      })
      .populate({ path: "industry", select: "name slug", skipInvalidIds: true })
      .populate({
        path: "role",
        select: "name slug defaultCollarCategory",
        skipInvalidIds: true,
      })
      .populate({ path: "skills", select: "name", skipInvalidIds: true })
      .select(`${PUBLIC_JOB_FIELDS} ${PRIVATE_JOB_FIELDS}`);

    if (!jobPost) {
      throw new NotFoundError("Job post not found");
    }
    // Check permissions
    // if (user.role !== 'superadmin' && jobPost.employer.toString() !== user.id.toString()) {
    //   throw new ForbiddenError('You do not have permission to access this job post');
    // }

    const jobPostData = applyCurrentRoleCollarCategory(jobPost);
    const canViewPrivateFields = Boolean(
      user &&
      (["hr-admin", "superadmin"].includes(user.role) ||
        String(jobPostData.employer || "") === String(user.id || "") ||
        String(jobPostData.postedBy || "") === String(user.id || "")),
    );

    if (
      !canViewPrivateFields &&
      !isPublicJobApprovalStatus(jobPostData.jobApprovalStatus)
    ) {
      throw new NotFoundError("Job post not found");
    }

    if (!canViewPrivateFields) {
      delete jobPostData.contactEmail;
      delete jobPostData.contactUsername;
    }
    delete jobPostData.employer;
    delete jobPostData.postedBy;
    delete jobPostData.jobApprovalStatus;

    return res.status(200).json({
      success: true,
      jobPost: {
        ...jobPostData,
        ...buildJobPostingSeoFields(jobPostData),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Updates a job post
 * @param {Object} req - Request object containing updated job post data
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// jobsController updateJobPost operation handler.
jobsController.updateJobPost = async (req, res, next) => {
  try {
    const { role: userRole, id: userId } = req.user;
    const jobPostId = req.params.id;

    // commented out old destructuring for now
    // const {
    //   title,
    //   description,
    //   contactEmail,
    //   contactUsername,
    //   // specialisms,
    //   jobType,
    //   offeredSalary,
    //   careerLevel,
    //   experience,
    //   gender,
    //   functionalAreas,
    //   industry,
    //   role,
    //   skills,
    //   qualification,
    //   applicationDeadline,
    //   location,
    //   status,
    //   positions
    // } = req.body;

    const jobPost = await JobPost.findById(jobPostId);
    if (!jobPost) {
      throw new NotFoundError("Job post not found");
    }

    // Rejected jobs cannot be edited.
    if (
      jobPost.status === "Rejected" ||
      jobPost.jobApprovalStatus === "ignored"
    ) {
      throw new BadRequestError(
        "This job was rejected by the employer. Editing is not allowed.",
      );
    }

    // Check permissions
    const isOwner = jobPost.employer.toString() === userId.toString();
    const isPoster = jobPost.postedBy.toString() === userId.toString();
    const isAdmin = ["hr-admin", "superadmin"].includes(userRole);

    if (!isOwner && !isPoster && !isAdmin) {
      throw new ForbiddenError(
        "You do not have permission to modify this job post",
      );
    }

    // commented out old specialisms for now
    // Parse specialisms if string
    // let parsedSpecialisms = specialisms;
    // if (typeof specialisms === 'string') {
    //   try {
    //     parsedSpecialisms = JSON.parse(specialisms);
    //   } catch {
    //     throw new BadRequestError('Invalid specialisms format');
    //   }
    // }

    const updateData = {};

    // Added 'maxApplicants' so it updates properly.
    [
      "title",
      "description",
      "contactEmail",
      "contactUsername",
      "jobType",
      "offeredSalary",
      "careerLevel",
      "experience",
      "gender",
      "qualification",
      "applicationDeadline",
      "remoteWork",
      "status",
      "maxApplicants",
      "collarCategory",
    ].forEach((field) => {
      if (req.body[field] !== undefined) updateData[field] = req.body[field];
    });

    if (Object.prototype.hasOwnProperty.call(updateData, "description")) {
      updateData.description = sanitizeJobDescriptionHtml(
        updateData.description,
      );
    }

    // Structured salary update (independent of offeredSalary). Setting salary to
    // null/empty clears it; a valid object replaces it; omitting leaves it as-is.
    if (Object.prototype.hasOwnProperty.call(req.body, "salary")) {
      if (req.body.salary === null || req.body.salary === "") {
        updateData.salary = undefined;
      } else {
        const normalizedSalary = normalizeSalaryInput(req.body.salary);
        updateData.salary = normalizedSalary; // undefined when not usable
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "collarCategory")) {
      if (!COLLAR_CATEGORIES.includes(req.body.collarCategory)) {
        throw new BadRequestError("Invalid collar category");
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(req.body, "candidateSelectionSource")
    ) {
      const allowedSelectionSources = [
        "unknown",
        "coimbatorejobs",
        "external",
        "not_selected",
      ];
      if (
        !allowedSelectionSources.includes(req.body.candidateSelectionSource)
      ) {
        throw new BadRequestError("Invalid candidate selection source");
      }

      updateData.candidateSelectionSource = req.body.candidateSelectionSource;
      updateData.candidateSelectionSourceUpdatedAt =
        req.body.candidateSelectionSource === "unknown" ? null : new Date();
      updateData.candidateSelectionSourceUpdatedBy =
        req.body.candidateSelectionSource === "unknown" ? null : userId;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "status")) {
      if (req.body.status === "Closed" && jobPost.status !== "Closed") {
        updateData.closedAt = new Date();
        updateData.closedBy = userId;
        updateData.closedByRole = userRole || "system";
      } else if (req.body.status !== "Closed") {
        updateData.closedAt = null;
        updateData.closedBy = null;
        updateData.closedByRole = null;
      }
    }

    // Handle location using strict dot notation
    const parsedLocation = req.body.location;

    if (parsedLocation) {
      if (
        !parsedLocation.country ||
        !parsedLocation.city ||
        parsedLocation.city.length === 0 ||
        !parsedLocation.completeAddress
      ) {
        throw new BadRequestError(
          "Location must include country, at least one city, and completeAddress",
        );
      }

      updateData["location.country"] = parsedLocation.country;
      updateData["location.city"] = parsedLocation.city;
      updateData["location.completeAddress"] = parsedLocation.completeAddress;
    }

    // commented out old update for now
    // Update fields
    // const updateData = {
    //   title: title || jobPost.title,
    //   description: description || jobPost.description,
    //   contactEmail: contactEmail || jobPost.contactEmail,
    //   contactUsername: contactUsername || jobPost.contactUsername,
    //   specialisms: parsedSpecialisms ? (Array.isArray(parsedSpecialisms) ? parsedSpecialisms : [parsedSpecialisms]) : jobPost.specialisms,
    //   jobType: jobType || jobPost.jobType,
    //   offeredSalary: offeredSalary || jobPost.offeredSalary,
    //   careerLevel: careerLevel || jobPost.careerLevel,
    //   experience: experience || jobPost.experience,
    //   gender: gender || jobPost.gender,
    //   industry: industry || jobPost.industry,
    //   qualification: qualification || jobPost.qualification,
    //   applicationDeadline: applicationDeadline || jobPost.applicationDeadline,
    //   status: status || jobPost.status,
    // };

    // if (parsedLocation) {
    //   updateData.location = {
    //     country: parsedLocation.country || jobPost.location.country,
    //     city: parsedLocation.city || jobPost.location.city,
    //     completeAddress: parsedLocation.completeAddress || jobPost.location.completeAddress,
    //   };
    // }

    // Taxonomy fields
    // Handle arrays / refs if provided
    if (req.body.functionalAreas) {
      // Validate array of IDs
      for (const id of req.body.functionalAreas) {
        if (
          !mongoose.Types.ObjectId.isValid(id) ||
          !(await FunctionalArea.findById(id))
        ) {
          throw new BadRequestError(`Invalid functional area: ${id}`);
        }
      }
      updateData.functionalAreas = req.body.functionalAreas;
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "role")) {
      const nextRole = req.body.role;
      if (nextRole === "" || nextRole === null) {
        updateData.role = null;
      } else {
        if (
          !mongoose.Types.ObjectId.isValid(nextRole) ||
          !(await Role.findById(nextRole))
        ) {
          throw new BadRequestError("Invalid role");
        }
        updateData.role = nextRole;
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "skills")) {
      if (!Array.isArray(req.body.skills) || req.body.skills.length === 0) {
        throw new BadRequestError("At least one required skill is required");
      }
      const resolvedSkillIds = await resolveSkillIds(req.body.skills);
      if (resolvedSkillIds.length === 0) {
        throw new BadRequestError("At least one required skill is required");
      }
      updateData.skills = resolvedSkillIds;
    }

    if (req.body.industry) {
      if (
        !mongoose.Types.ObjectId.isValid(req.body.industry) ||
        !(await Industry.findById(req.body.industry))
      ) {
        throw new BadRequestError("Invalid industry");
      }
      updateData.industry = req.body.industry;
    }

    // POSITIONS UPDATE
    if (req.body.positions !== undefined) {
      const positions = req.body.positions;
      let newTotal;

      // Handle both formats:
      // positions: 50
      // positions: { total: 50 }
      if (typeof positions === "object") {
        newTotal = Number(positions.total);
      } else {
        newTotal = Number(positions);
      }

      if (isNaN(newTotal) || newTotal < 0) {
        throw new BadRequestError("Invalid positions value");
      }

      // cannot reduce below already applied count
      if (newTotal < jobPost.applicantCount) {
        throw new BadRequestError(
          `Positions cannot be less than applied count (${jobPost.applicantCount})`,
        );
      }

      const newRemaining = newTotal - jobPost.applicantCount;

      updateData.positions = {
        total: newTotal,
        remaining: newRemaining,
      };

      // Do not auto-close based on openings.
      // Job closure is controlled by status, deadline, or maxApplicants.
    }

    // Whether this job was a live public JobPosting page BEFORE the edit. Read
    // from the pre-update document so a Published -> Closed transition can be
    // detected below and withdrawn from Google.
    const wasPubliclyIndexable = isPubliclyIndexable(jobPost);

    // A future deadline renews an expired post without losing its applications.
    const renewExpiredJob = Boolean(
      updateData.applicationDeadline &&
      jobPost.applicationDeadline &&
      new Date(jobPost.applicationDeadline) < new Date() &&
      new Date(updateData.applicationDeadline) > new Date(),
    );
    if (renewExpiredJob) {
      updateData.status = "Published";
      updateData.createdAt = new Date();
      updateData.closedByRole = null;
      updateData.closedBy = null;
      updateData.closedAt = null;
    }

    // Update job post
    const updatedJobPost = await JobPost.findByIdAndUpdate(
      jobPostId,
      { $set: updateData },
      {
        new: true,
        runValidators: true,
        overwriteImmutable: renewExpiredJob,
        ...(renewExpiredJob ? { timestamps: { createdAt: false } } : {}),
      },
    )
      .populate("functionalAreas role industry skills companyProfile")
      .select("-__v -applicantCount");
    await ensureJobId(updatedJobPost);

    // Keep Google in step with the page's public state. Still live -> refresh
    // it; no longer live (Closed, moved to Draft, or deadline pulled into the
    // past) -> withdraw it. Both calls are fire-and-forget and cannot fail the
    // update request.
    if (isPubliclyIndexable(updatedJobPost)) {
      notifyJobPublished(updatedJobPost, "update");
    } else {
      // Judged from the PRE-update document. A job that was Published but
      // already past its deadline was not indexable a moment ago, yet Google
      // may still hold it if the expiry sweep has not withdrawn it yet.
      notifyJobWithdrawal(jobPost, "update", { wasPubliclyIndexable });
    }

    return res.status(200).json({
      success: true,
      message: "Job post updated successfully",
      jobPost: updatedJobPost,
    });
  } catch (error) {
    next(error);
  }
};

// jobsController respondToAdminPostedJob operation handler.
jobsController.respondToAdminPostedJob = async (req, res, next) => {
  try {
    const { id: userId, role: userRole } = req.user;
    const { id: jobPostId } = req.params;
    const { action } = req.body;

    if (userRole !== "employer") {
      throw new ForbiddenError(
        "Only the employer can respond to this job approval request",
      );
    }

    if (!["accept", "ignore"].includes(action)) {
      throw new BadRequestError("Invalid approval action");
    }

    const jobPost = await JobPost.findById(jobPostId);
    if (!jobPost) {
      throw new NotFoundError("Job post not found");
    }

    if (String(jobPost.employer) !== String(userId)) {
      throw new ForbiddenError(
        "You do not have permission to approve this job post",
      );
    }

    if (jobPost.jobApprovalStatus !== "pending") {
      throw new BadRequestError(
        "This job post approval request has already been handled",
      );
    }

    // Public state BEFORE the response, so an 'ignore' can withdraw a page an
    // admin had already made live.
    const wasPubliclyIndexable = isPubliclyIndexable(jobPost);

    // const updateData = {
    //   jobApprovalStatus: action === "accept" ? "accepted" : "ignored",
    //   jobApprovalRespondedAt: new Date(),
    //   jobApprovalRespondedBy: userId,
    // };

    // if (action === "accept") {
    //   updateData.status = "Published";
    //   updateData.closedAt = null;
    //   updateData.closedBy = null;
    //   updateData.closedByRole = null;
    // } else {
    //   updateData.status = "Draft";
    // }
    const now = new Date();

    const updateData = {
      jobApprovalStatus: action === "accept" ? "accepted" : "ignored",
      jobApprovalRespondedAt: now,
      jobApprovalRespondedBy: userId,
    };

    if (action === "accept") {
      updateData.status = "Published";
      updateData.closedAt = null;
      updateData.closedBy = null;
      updateData.closedByRole = null;
    } else {
      updateData.status = "Rejected";
    }

    const updatedJobPost = await JobPost.findByIdAndUpdate(
      jobPostId,
      { $set: updateData },
      { new: true, runValidators: true },
    )
      .populate("employer", "name email contactEmail isSystemGeneratedEmail")
      .populate("companyProfile", "companyName logo email publicPhone phone")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug defaultCollarCategory")
      .populate("skills", "name");

    await ensureJobId(updatedJobPost);

    // Google is told only after the update has persisted. The pending-status
    // guard above lets each request be answered once, so this runs once.
    if (updatedJobPost) {
      if (action === "accept") {
        // Self-skips unless the published job is a live public page.
        notifyJobPublished(updatedJobPost, "approval");
      } else {
        // An ignored job returns to Draft. Withdraws only if Google may hold it;
        // a pending Draft that was never public sends nothing.
        notifyJobWithdrawal(jobPost, "approval", { wasPubliclyIndexable });
      }
    }

    try {
      const adminRecipients = await getAdminAlertUsers();

      await sendJobApprovalAdminNotificationEmail({
        recipients: [
          ...new Set([...adminRecipients.emails, "hr@coimbatorejobs.in"]),
        ],
        companyName: updatedJobPost.companyProfile?.companyName || "N/A",
        jobTitle: updatedJobPost.title,
        status: action === "accept" ? "accepted" : "denied",
        respondedAt: updatedJobPost.jobApprovalRespondedAt,
      });
    } catch (emailError) {
      console.error("[JOB_APPROVAL_ADMIN_NOTIFICATION] Failed:", emailError);
    }

    // Send approval result confirmation email to employer.
    try {
      await sendEmployerJobApprovalResultEmail({
        recipients: getEmployerApprovalRecipients(updatedJobPost),

        employerName: updatedJobPost.employer?.name || "Employer",

        companyName: updatedJobPost.companyProfile?.companyName || "N/A",

        jobTitle: updatedJobPost.title,

        status: action === "accept" ? "accepted" : "denied",
      });
    } catch (emailError) {
      console.error("[EMPLOYER_JOB_APPROVAL_RESULT_EMAIL] Failed:", emailError);
    }

    return res.status(200).json({
      success: true,
      message:
        action === "accept"
          ? "Job post approved and published successfully"
          : "Job post ignored successfully",
      jobPost: updatedJobPost,
    });
  } catch (error) {
    next(error);
  }
};

// Employer accepts or denies an admin-posted job through email.
// jobsController.respondToAdminPostedJobByEmail = async (req, res, next) => {
//   try {
//     const { id: jobPostId } = req.params;
//     // const { token, action } = req.body;
//     const { token, action } = req.method === "GET" ? req.query : req.body;

//     if (!mongoose.Types.ObjectId.isValid(jobPostId)) {
//       throw new BadRequestError("Invalid job post ID");
//     }

//     if (!token || typeof token !== "string") {
//       throw new BadRequestError("Invalid approval token");
//     }

//     if (!["accept", "deny"].includes(action)) {
//       throw new BadRequestError("Invalid approval action");
//     }

//     const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

//     const jobPost = await JobPost.findById(jobPostId);

//     if (!jobPost) {
//       throw new NotFoundError("Job post not found");
//     }

//     if (jobPost.jobApprovalStatus !== "pending") {
//       throw new BadRequestError(
//         "This job approval request has already been handled",
//       );
//     }

//     const wasPubliclyIndexable = isPubliclyIndexable(jobPost);

//     const updateData = {
//       jobApprovalStatus: action === "accept" ? "accepted" : "ignored",

//       jobApprovalRespondedAt: new Date(),

//       // Email approval is associated with the selected employer.
//       jobApprovalRespondedBy: jobPost.employer,
//     };

//     if (action === "accept") {
//       updateData.status = "Published";
//       updateData.closedAt = null;
//       updateData.closedBy = null;
//       updateData.closedByRole = null;
//     } else {
//       updateData.status = "Draft";
//     }

//     // Atomic update: only one response can consume this token.
//     const updatedJobPost = await JobPost.findOneAndUpdate(
//       {
//         _id: jobPostId,
//         jobApprovalStatus: "pending",
//         jobApprovalTokenHash: tokenHash,
//         jobApprovalTokenExpiresAt: {
//           $gt: new Date(),
//         },
//       },
//       {
//         $set: updateData,
//         $unset: {
//           jobApprovalTokenHash: 1,
//           jobApprovalTokenExpiresAt: 1,
//         },
//       },
//       {
//         new: true,
//         runValidators: true,
//       },
//     )
//       .populate("companyProfile", "companyName logo email publicPhone phone")
//       .populate("functionalAreas", "name slug")
//       .populate("industry", "name slug")
//       .populate("role", "name slug defaultCollarCategory")
//       .populate("skills", "name");

//     if (!updatedJobPost) {
//       throw new BadRequestError(
//         "This approval link is invalid, expired, or already used",
//       );
//     }

//     await ensureJobId(updatedJobPost);

//     if (action === "accept") {
//       notifyJobPublished(updatedJobPost, "approval");
//     } else {
//       notifyJobWithdrawal(jobPost, "approval", {
//         wasPubliclyIndexable,
//       });
//     }

//     // return res.status(200).json({
//     //   success: true,

//     //   message:
//     //     action === "accept"
//     //       ? "Job approved and published successfully"
//     //       : "Job denied successfully",

//     //   jobPost: updatedJobPost,
//     // });
//     const successMessage =
//       action === "accept"
//         ? "Job approved and published successfully."
//         : "Job denied successfully. This job will not be published.";

//     return res.status(200).send(`
//   <!DOCTYPE html>
//   <html>
//     <head>
//       <title>Job Approval - Coimbatore Jobs</title>
//       <meta name="viewport" content="width=device-width, initial-scale=1.0">
//       <style>
//         body {
//           font-family: Arial, sans-serif;
//           background: #f5f6fa;
//           display: flex;
//           align-items: center;
//           justify-content: center;
//           min-height: 100vh;
//           margin: 0;
//           padding: 20px;
//           box-sizing: border-box;
//         }

//         .container {
//           background: #ffffff;
//           max-width: 480px;
//           width: 100%;
//           padding: 35px 25px;
//           border-radius: 12px;
//           text-align: center;
//           box-shadow: 0 4px 20px rgba(0,0,0,0.08);
//           box-sizing: border-box;
//         }

//         h2 {
//           color: ${action === "accept" ? "#16834b" : "#dc4444"};
//         }

//         p {
//           color: #555;
//           line-height: 1.6;
//         }
//       </style>
//     </head>

//     <body>
//       <div class="container">
//         <h2>
//           ${action === "accept" ? "Job Accepted Successfully!" : "Job Denied Successfully!"}
//         </h2>

//         <p>${successMessage}</p>

//         <p>
//           Thank you for responding to the Coimbatore Jobs
//           employer approval request.
//         </p>
//       </div>
//     </body>
//   </html>
// `);
//   } catch (error) {
//     next(error);
//   }
// };
jobsController.respondToAdminPostedJobByEmail = async (req, res, next) => {
  try {
    // const { id: jobPostId } = req.params;
    // const { token, action } = req.query;
    const { id: jobPostId } = req.params;

    const { token, action } = req.method === "GET" ? req.query : req.body;

    if (!mongoose.Types.ObjectId.isValid(jobPostId)) {
      return res.status(400).send("Invalid job approval link.");
    }

    if (!token || !["accept", "deny"].includes(action)) {
      return res.status(400).send("Invalid approval request.");
    }

    // GET requests must never change the job status.
    // They only display a confirmation page.
    if (req.method === "GET") {
      const safeToken = String(token);
      const safeAction = action === "accept" ? "accept" : "deny";

      return res.status(200).send(`
    <!DOCTYPE html>
    <html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Confirm Job Approval</title>
      </head>

      <body style="
        font-family:Arial,sans-serif;
        background:#f4f6fa;
        padding:30px;
      ">

        <div style="
          max-width:480px;
          margin:50px auto;
          padding:30px;
          background:white;
          border-radius:12px;
          text-align:center;
        ">

          <h2>Confirm Your Job Response</h2>

          <p>
            You are about to ${
              safeAction === "accept" ? "accept" : "deny"
            } this job posting.
          </p>

          <form method="POST"
            action="/api/v1/employer-dashboard/jobs/${jobPostId}/email-approval-response">

            <input
              type="hidden"
              name="token"
              value="${safeToken}"
            />

            <input
              type="hidden"
              name="action"
              value="${safeAction}"
            />

            <button type="submit" style="
              padding:13px 25px;
              background:${safeAction === "accept" ? "#16834a" : "#dc3f3f"};
              color:white;
              border:0;
              border-radius:6px;
              cursor:pointer;
              font-weight:700;
            ">
              Confirm ${safeAction === "accept" ? "Accept" : "Deny"}
            </button>

          </form>

        </div>
      </body>
    </html>
  `);
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(String(token))
      .digest("hex");

    const now = new Date();

    const updateData = {
      jobApprovalStatus: action === "accept" ? "accepted" : "ignored",

      jobApprovalRespondedAt: now,

      jobApprovalTokenHash: null,
      jobApprovalTokenExpiresAt: null,
    };

    if (action === "accept") {
      updateData.status = "Published";
      updateData.closedAt = null;
      updateData.closedBy = null;
      updateData.closedByRole = null;
    } else {
      // updateData.status = "Draft";
      updateData.status = "Rejected";
    }

    const updatedJobPost = await JobPost.findOneAndUpdate(
      {
        _id: jobPostId,
        jobApprovalStatus: "pending",
        jobApprovalTokenHash: tokenHash,
        jobApprovalTokenExpiresAt: { $gt: now },
      },
      {
        $set: updateData,
      },
      {
        new: true,
        runValidators: true,
      },
    )
      .populate("employer", "name email contactEmail isSystemGeneratedEmail")
      .populate("companyProfile", "companyName logo email")
      .populate("functionalAreas", "name")
      .populate("industry", "name")
      .populate("role", "name")
      .populate("skills", "name");

    if (!updatedJobPost) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Approval Link Invalid</title>
        </head>
        <body style="margin:0;background:#f4f6fa;font-family:Arial,sans-serif;">
          <div style="max-width:520px;margin:100px auto;background:white;padding:35px;border-radius:12px;text-align:center;">
            <h2 style="color:#dc3f3f;">Approval Link Invalid or Expired</h2>
            <p>This approval link has already been used, is invalid, or has expired.</p>
            <p>Please contact the Coimbatore Jobs HR team for assistance.</p>
          </div>
        </body>
        </html>
      `);
    }

    await ensureJobId(updatedJobPost);

    if (action === "accept") {
      notifyJobPublished(updatedJobPost, "approval");
    } else {
      notifyJobWithdrawal(updatedJobPost, "approval", {
        wasPubliclyIndexable: false,
      });
    }

    try {
      const adminRecipients = await getAdminAlertUsers();

      await sendJobApprovalAdminNotificationEmail({
        recipients: [
          ...new Set([...adminRecipients.emails, "hr@coimbatorejobs.in"]),
        ],
        companyName: updatedJobPost.companyProfile?.companyName || "N/A",
        jobTitle: updatedJobPost.title,
        status: action === "accept" ? "accepted" : "denied",
        respondedAt: updatedJobPost.jobApprovalRespondedAt,
      });
    } catch (emailError) {
      console.error("[JOB_APPROVAL_ADMIN_NOTIFICATION] Failed:", emailError);
    }

    // Send approval result confirmation email to employer.
    try {
      await sendEmployerJobApprovalResultEmail({
        recipients: getEmployerApprovalRecipients(updatedJobPost),

        employerName: updatedJobPost.employer?.name || "Employer",

        companyName: updatedJobPost.companyProfile?.companyName || "N/A",

        jobTitle: updatedJobPost.title,

        status: action === "accept" ? "accepted" : "denied",
      });
    } catch (emailError) {
      console.error("[EMPLOYER_JOB_APPROVAL_RESULT_EMAIL] Failed:", emailError);
    }

    const accepted = action === "accept";

    const companyName =
      updatedJobPost.companyProfile?.companyName || "Your Company";

    const safeText = (value) =>
      String(value ?? "-")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

    const detailRows = [
      ["Job Title", updatedJobPost.title],
      ["Company", companyName],
      ["Location", updatedJobPost.location?.city],
      ["Open Positions", updatedJobPost.positions?.total],
      [
        "Application Deadline",
        updatedJobPost.applicationDeadline
          ? new Date(updatedJobPost.applicationDeadline).toLocaleDateString(
              "en-IN",
            )
          : "-",
      ],
      ["Response", accepted ? "Accepted" : "Denied"],
    ];

    const rowsHtml = detailRows
      .map(
        ([label, value]) => `
          <tr>
            <td style="padding:11px;border-bottom:1px solid #e2e8f0;color:#64748b;">
              ${safeText(label)}
            </td>
            <td style="padding:11px;border-bottom:1px solid #e2e8f0;font-weight:600;">
              ${safeText(Array.isArray(value) ? value.join(", ") : value)}
            </td>
          </tr>
        `,
      )
      .join("");

    const heading = accepted
      ? "Job Accepted Successfully!"
      : "Job Declined Successfully!";

    const message = accepted
      ? "Your company has successfully approved this job post. The job has been approved and published on Coimbatore Jobs."
      : "Your company has declined this job post. The job will not be published and its status is now Rejected on Coimbatore Jobs.";

    return res.status(200).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${heading}</title>
      </head>

      <body style="margin:0;background:#f4f6fa;font-family:Arial,sans-serif;color:#334155;">

        <div style="max-width:650px;margin:50px auto;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 5px 25px rgba(0,0,0,0.08);">

          <div style="background:#0f172a;color:white;padding:25px 30px;">
            <h2 style="margin:0;">Coimbatore Jobs</h2>
            <p style="margin:8px 0 0;color:#cbd5e1;">Employer Job Approval</p>
          </div>

          <div style="padding:30px;">

            <h2 style="text-align:center;color:${accepted ? "#16834a" : "#dc3f3f"};">
              ${heading}
            </h2>

            <p style="text-align:center;line-height:1.7;">
              ${message}
            </p>

            <table style="width:100%;border-collapse:collapse;background:#f8fafc;margin-top:25px;">
              <tbody>
                ${rowsHtml}
              </tbody>
            </table>

            <p style="text-align:center;margin-top:28px;line-height:1.6;">
              Thank you for responding to the Coimbatore Jobs employer approval request.
            </p>

            <p style="margin-top:30px;">
              Regards,<br>
              <strong>Coimbatore Jobs Administration</strong>
            </p>

          </div>
        </div>

      </body>
      </html>
    `);
  } catch (error) {
    next(error);
  }
};

/**
 * Deletes a job post
 * @param {Object} req - Request object containing job post ID
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// jobsController deleteJobPost operation handler.
jobsController.deleteJobPost = async (req, res, next) => {
  try {
    const { role: userRole, id: userId } = req.user;
    const jobPostId = req.params.id;

    const jobPost = await JobPost.findById(jobPostId);
    if (!jobPost) {
      throw new NotFoundError("Job post not found");
    }

    if (
      userRole === "employer" &&
      (jobPost.status === "Rejected" || jobPost.jobApprovalStatus === "ignored")
    ) {
      throw new ForbiddenError(
        "This job was rejected by the employer. Deletion is not allowed.",
      );
    }

    // Check permissions
    const isOwner = jobPost.employer.toString() === userId.toString();
    const isPoster = jobPost.postedBy.toString() === userId.toString();
    const isAdmin = ["hr-admin", "superadmin"].includes(userRole);

    if (!isOwner && !isPoster && !isAdmin) {
      throw new ForbiddenError(
        "You do not have permission to modify this job post",
      );
    }

    // Capture the public state before the document disappears — after the
    // delete there is no slug left to build a canonical URL from.
    const wasPubliclyIndexable = isPubliclyIndexable(jobPost);

    // Delete job post
    await JobPost.findByIdAndDelete(jobPostId);

    // Withdraw the page from Google. Covers jobs that were live a moment ago
    // and Published jobs already past their deadline that the expiry sweep has
    // not withdrawn yet; a Draft that was never announced is left alone.
    notifyJobWithdrawal(jobPost, "delete", { wasPubliclyIndexable });

    return res.status(200).json({
      success: true,
      message: "Job post deleted successfully",
    });
  } catch (error) {
    next(error);
  }
};

// common pagination function
const paginate = (req) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const limit = Math.min(50, Number(req.query.limit || 20));
  return { skip: (page - 1) * limit, limit };
};

// Public sitemap feed: minimal, SEO-safe fields for sitemap-eligible jobs only.
// Eligible = Published + non-expired deadline + a valid, non-empty slug.
// No auth, no populate, lean read. Returns all eligible jobs (pagination deferred).
jobsController.getSitemapJobs = async (req, res, next) => {
  try {
    const jobs = await JobPost.find(
      publicJobApprovalFilter({
        status: "Published",
        applicationDeadline: { $gte: new Date() },
        slug: { $exists: true, $nin: [null, ""], $regex: /\S/ }, // reject null/empty/whitespace-only
      }),
    )
      .select("slug status createdAt updatedAt applicationDeadline -_id")
      .sort({ updatedAt: -1 })
      .lean();

    return res.status(200).json({ success: true, count: jobs.length, jobs });
  } catch (error) {
    next(error);
  }
};

// New SEO-focused APIs
jobsController.getJobsByLocation = async (req, res, next) => {
  try {
    const { city } = req.params;
    const { skip, limit } = paginate(req);

    const jobs = await JobPost.find(
      publicJobApprovalFilter({
        status: "Published",
        "location.city": { $regex: new RegExp(`^${city}$`, "i") },
      }),
    )
      .populate("companyProfile", "companyName logo publicPhone phone")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug")
      .populate("skills", "name")
      .select(
        "title role location status createdAt applicationDeadline slug seoKeywords salary offeredSalary",
      )
      .select("jobId title role location status createdAt slug seoKeywords")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);
    await ensureJobIds(jobs);
    res.json({ success: true, jobs });
  } catch (error) {
    next(error);
  }
};

// jobsController getJobsByCategory operation handler.
jobsController.getJobsByCategory = async (req, res, next) => {
  try {
    const { categorySlug } = req.params;
    const functionalArea = await FunctionalArea.findOne({ slug: categorySlug });
    if (!functionalArea) throw new NotFoundError("Category not found");
    const jobs = await JobPost.find(
      publicJobApprovalFilter({
        status: "Published",
        functionalAreas: functionalArea._id,
      }),
    )
      .populate("companyProfile", "companyName logo publicPhone phone")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug")
      .populate("skills", "name")
      .sort({ createdAt: -1 });
    await ensureJobIds(jobs);
    res.json({ success: true, jobs });
  } catch (error) {
    next(error);
  }
};

// jobsController getJobsByRole operation handler.
jobsController.getJobsByRole = async (req, res, next) => {
  try {
    const { roleSlug } = req.params;
    const role = await Role.findOne({ slug: roleSlug });
    if (!role) throw new NotFoundError("Role not found");
    const jobs = await JobPost.find(
      publicJobApprovalFilter({ status: "Published", role: role._id }),
    )
      .populate("companyProfile", "companyName logo publicPhone phone")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug")
      .populate("skills", "name")
      .sort({ createdAt: -1 });
    await ensureJobIds(jobs);
    res.json({ success: true, jobs });
  } catch (error) {
    next(error);
  }
};

// jobsController getJobsByRoleAndCity operation handler.
jobsController.getJobsByRoleAndCity = async (req, res, next) => {
  try {
    const { roleSlug, city } = req.params;

    const role = await Role.findOne({ slug: roleSlug });
    if (!role) throw new NotFoundError("Role not found");

    const jobs = await JobPost.find(
      publicJobApprovalFilter({
        role: role._id,
        status: "Published",
        "location.city": { $regex: new RegExp(`^${city}$`, "i") },
      }),
    )
      .populate("companyProfile", "companyName logo publicPhone phone")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug")
      .sort({ createdAt: -1 });
    await ensureJobIds(jobs);

    res.json({ success: true, jobs });
  } catch (err) {
    next(err);
  }
};

// Publish an admin-posted job when the employer does not respond
// within the 24-hour approval period.
jobsController.publishExpiredAdminPostedJob = async (req, res, next) => {
  try {
    const { id: jobPostId } = req.params;
    const { id: adminId, role: adminRole } = req.user;

    // Only HR Admin and Super Admin can publish after the timeout.
    if (!["hr-admin", "superadmin"].includes(adminRole)) {
      throw new ForbiddenError(
        "Only HR Admin or Super Admin can publish this job.",
      );
    }

    if (!mongoose.Types.ObjectId.isValid(jobPostId)) {
      throw new BadRequestError("Invalid job post ID.");
    }

    const jobPost = await JobPost.findById(jobPostId);

    if (!jobPost) {
      throw new NotFoundError("Job post not found.");
    }

    // This action is only for admin-created jobs awaiting employer approval.
    // if (jobPost.jobApprovalStatus !== "pending") {
    //   throw new BadRequestError(
    //     "This job is no longer waiting for employer approval.",
    //   );
    // }
    if (
      jobPost.status !== "Pending" ||
      jobPost.jobApprovalStatus !== "pending"
    ) {
      throw new BadRequestError(
        "This job is no longer waiting for employer approval.",
      );
    }

    if (!jobPost.jobApprovalRequestedAt) {
      throw new BadRequestError(
        "Employer approval request time is unavailable.",
      );
    }

    const requestedAt = new Date(jobPost.jobApprovalRequestedAt);

    if (Number.isNaN(requestedAt.getTime())) {
      throw new BadRequestError("Invalid employer approval request time.");
    }

    const approvalDeadline = requestedAt.getTime() + 24 * 60 * 60 * 1000;

    if (Date.now() < approvalDeadline) {
      throw new BadRequestError(
        "The 24-hour employer approval period has not completed yet.",
      );
    }

    const wasPubliclyIndexable = isPubliclyIndexable(jobPost);
    const publishedAt = new Date();

    // Atomic update prevents two admins from publishing the same pending job.
    const updatedJobPost = await JobPost.findOneAndUpdate(
      // {
      //   _id: jobPostId,
      //   jobApprovalStatus: "pending",
      //   jobApprovalRequestedAt: {
      //     $lte: new Date(approvalDeadline),
      //   },
      // },
      {
        _id: jobPostId,
        status: "Pending",
        jobApprovalStatus: "pending",
        jobApprovalRequestedAt: {
          $lte: new Date(approvalDeadline),
        },
      },
      {
        $set: {
          status: "Published",
          jobApprovalStatus: "admin_published",
          jobApprovalRespondedAt: publishedAt,
          jobApprovalRespondedBy: adminId,
          jobApprovalTokenHash: null,
          jobApprovalTokenExpiresAt: null,
          closedAt: null,
          closedBy: null,
          closedByRole: null,
        },
      },
      {
        new: true,
        runValidators: true,
      },
    )
      // .populate("companyProfile", "companyName logo email publicPhone phone")
      // .populate("employer", "name email")
      // .populate("postedBy", "name role email")
      .populate("companyProfile", "companyName logo email publicPhone phone")
      .populate("employer", "name email contactEmail isSystemGeneratedEmail")
      .populate("postedBy", "name role email")
      .populate("functionalAreas", "name slug")
      .populate("industry", "name slug")
      .populate("role", "name slug defaultCollarCategory")
      .populate("skills", "name");

    if (!updatedJobPost) {
      throw new BadRequestError(
        "This job has already been handled or the approval period has not completed.",
      );
    }

    await ensureJobId(updatedJobPost);

    // // Notify Google only after the job has been published.
    // if (isPubliclyIndexable(updatedJobPost)) {
    //   notifyJobPublished(updatedJobPost, "approval-timeout");
    // } else {
    //   notifyJobWithdrawal(jobPost, "approval-timeout", {
    //     wasPubliclyIndexable,
    //   });
    // }
    // Notify Google only after the job has been published.
    if (isPubliclyIndexable(updatedJobPost)) {
      notifyJobPublished(updatedJobPost, "approval-timeout");
    }

    // Send notification emails to HR Admin and Super Admin.
    try {
      const adminRecipients = await getAdminAlertUsers();

      await sendJobApprovalAdminNotificationEmail({
        recipients: [
          ...new Set([...adminRecipients.emails, "hr@coimbatorejobs.in"]),
        ],

        companyName: updatedJobPost.companyProfile?.companyName || "N/A",

        jobTitle: updatedJobPost.title,

        status: "admin_published",

        respondedAt: publishedAt,
      });
    } catch (emailError) {
      console.error("[ADMIN_PUBLISHED_NOTIFICATION] Failed:", emailError);
    }

    // Send confirmation email to employer.
    try {
      await sendEmployerJobApprovalResultEmail({
        recipients: getEmployerApprovalRecipients(updatedJobPost),

        employerName: updatedJobPost.employer?.name || "Employer",

        companyName: updatedJobPost.companyProfile?.companyName || "N/A",

        jobTitle: updatedJobPost.title,

        status: "admin_published",
      });
    } catch (emailError) {
      console.error("[EMPLOYER_ADMIN_PUBLISHED_EMAIL] Failed:", emailError);
    }

    return res.status(200).json({
      success: true,
      // message: "The employer did not respond within 24 hours. The job has been published by the admin.",
      message:
        "The employer did not respond within 24 hours. The job was manually published by the admin.",
      jobPost: updatedJobPost,
    });
  } catch (error) {
    next(error);
  }
};

export default jobsController;
