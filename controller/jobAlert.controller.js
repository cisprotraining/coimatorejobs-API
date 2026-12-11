import mongoose from "mongoose";
import JobAlert from "../models/jobAlert.model.js";
import JobPost from "../models/jobs.model.js";
import User from "../models/user.model.js";
import { SUPERADMIN_EMAIL } from "../config/env.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import {
  sendJobAlertEmail,
  sendJobAlertSetupConfirmationEmail,
  sendSuperadminAlertEmail,
} from "../utils/mailer.js";
import EventEmitter from "events";

// EventEmitter to handle job alert events (e.g., sending notifications)
const alertEmitter = new EventEmitter();

const jobAlertController = {};

const EXPERIENCE_ENUM = [
  "Less than 1 year",
  "1-3 years",
  "3-5 years",
  "5-10 years",
  "10+ years",
];

const JOB_TYPE_ENUM = [
  "Full-time",
  "Part-time",
  "Contract",
  "Freelance",
  "Internship",
  "Temporary",
];

// normalizeExperienceValue operation.
const normalizeExperienceValue = (value) => {
  if (!value) return undefined;
  const raw = String(value).trim();
  const lower = raw.toLowerCase();

  if (EXPERIENCE_ENUM.includes(raw)) return raw;
  if (lower === "fresher" || lower === "freshers" || lower === "fresh")
    return "Less than 1 year";
  if (
    lower.includes("less") ||
    lower.includes("0-1") ||
    lower.includes("0 year")
  )
    return "Less than 1 year";
  if (lower.includes("1-3")) return "1-3 years";
  if (lower.includes("3-5")) return "3-5 years";
  if (lower.includes("5-10")) return "5-10 years";
  if (lower.includes("10+")) return "10+ years";

  return undefined;
};

// normalizeJobTypeValue operation.
const normalizeJobTypeValue = (value) => {
  if (!value) return undefined;
  const raw = String(value).trim();
  if (JOB_TYPE_ENUM.includes(raw)) return raw;

  const lower = raw.toLowerCase().replace(/\s+/g, "");
  const map = {
    fulltime: "Full-time",
    "full-time": "Full-time",
    parttime: "Part-time",
    "part-time": "Part-time",
    contract: "Contract",
    freelance: "Freelance",
    freelancer: "Freelance",
    internship: "Internship",
    temporary: "Temporary",
  };
  return map[lower];
};

// sanitizeAlertCriteria operation.
const sanitizeAlertCriteria = (criteria = {}) => {
  const next = { ...criteria };
  const normalizedExperience = normalizeExperienceValue(next.experience);
  const normalizedJobType = normalizeJobTypeValue(next.jobType);

  // Remove empty taxonomy ids to avoid ObjectId cast errors
  if (next.industry === "" || next.industry === null) delete next.industry;
  if (next.role === "" || next.role === null) delete next.role;

  // Normalize location payload (avoid empty shells)
  if (next.location && typeof next.location === "object") {
    const city = String(next.location.city || "").trim();
    const country = String(next.location.country || "").trim();
    if (city || country) {
      next.location = {
        ...(city ? { city } : {}),
        ...(country ? { country } : {}),
      };
    } else {
      delete next.location;
    }
  }

  if (normalizedExperience) next.experience = normalizedExperience;
  else delete next.experience;

  if (normalizedJobType) next.jobType = normalizedJobType;
  else delete next.jobType;

  return next;
};

// getAdminAlertRecipients operation.
const getAdminAlertRecipients = async () => {
  const recipients = new Set();

  if (SUPERADMIN_EMAIL) {
    recipients.add(String(SUPERADMIN_EMAIL).trim().toLowerCase());
  }

  const hrAdmins = await User.find({
    role: "hr-admin",
    isActive: true,
    status: "approved",
  }).select("email");

  hrAdmins.forEach((admin) => {
    if (admin?.email) {
      recipients.add(String(admin.email).trim().toLowerCase());
    }
  });

  return Array.from(recipients);
};

// <-- ADDED MISSING HELPER FUNCTION
const parseField = (val) => {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) {
    return [val];
  }
};

/**
 * Creates a job alert for the logged-in candidate.
 * @route POST /api/v1/notification/job-alerts
 * @access Private (Candidate only)
 * @param {Object} req - Express request object (contains user and alert data)
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
// jobAlertController createJobAlert operation handler.
jobAlertController.createJobAlert = async (req, res, next) => {
  try {
    const candidateId = req.user.id;
    const { criteria, frequency } = req.body;

    // Ensure at least one criterion is provided
    if (!criteria || Object.keys(criteria).length === 0) {
      throw new BadRequestError("At least one criterion is required");
    }

    // Normalize values that can come in non-enum formats (e.g., "Fresher")
    const safeCriteria = sanitizeAlertCriteria(criteria);
    Object.assign(criteria, safeCriteria);

    // Validate Master Fields
    if (
      criteria.industry &&
      !(await mongoose.model("Industry").findById(criteria.industry))
    ) {
      throw new BadRequestError("Invalid Industry");
    }

    const faIds = parseField(criteria.functionalAreas);
    if (faIds.length > 0) {
      const faCount = await mongoose
        .model("FunctionalArea")
        .countDocuments({ _id: { $in: faIds } });
      if (faCount !== faIds.length)
        throw new BadRequestError("One or more Functional Areas are invalid");
    }
    criteria.functionalAreas = faIds; // ensure it's an array

    if (
      criteria.role &&
      !(await mongoose.model("Role").findById(criteria.role))
    ) {
      throw new BadRequestError("Invalid Role");
    }

    // Create and save the new job alert
    const newAlert = new JobAlert({
      candidate: candidateId,
      criteria,
      frequency,
    });

    await newAlert.save();

    await sendJobAlertSetupConfirmationEmail({
      recipient: req.user.email,
      name: req.user.name,
      roleLabel:
        criteria.roleLabel || criteria.title || criteria.keywords?.[0] || "",
      locationLabel: criteria.location?.city || "",
      industryLabel: criteria.industryLabel || "",
    });

    const adminRecipients = await getAdminAlertRecipients();
    if (adminRecipients.length > 0) {
      await Promise.allSettled(
        adminRecipients.map((recipient) =>
          sendSuperadminAlertEmail({
            superadminEmail: recipient,
            eventType: "job_applied",
            userEmail: req.user.email,
            userRole: req.user.role,
            message: `Job alert requested by ${req.user.name} | Role: ${
              criteria.roleLabel ||
              criteria.title ||
              criteria.keywords?.[0] ||
              "Any"
            }, Location: ${criteria.location?.city || "Any"}, Industry: ${
              criteria.industryLabel || "Any"
            }`,
            actorEmail: req.user.email,
            dashboardLink: `${process.env.FRONTEND_URL}/hr-admin-dashboard/dashboard`,
          }),
        ),
      );
    }

    return res.status(201).json({
      success: true,
      message: "Job alert created successfully",
      alert: newAlert,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Updates an existing job alert for the logged-in candidate.
 * @route PUT /api/v1/notification/job-alerts/:id
 * @access Private (Candidate only)
 * @param {Object} req - Express request object (contains user and update data)
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
// jobAlertController updateJobAlert operation handler.
jobAlertController.updateJobAlert = async (req, res, next) => {
  try {
    const candidateId = req.user.id;
    const alertId = req.params.id;
    const { criteria, frequency } = req.body;

    // Find alert and check ownership
    const alert = await JobAlert.findById(alertId);
    if (!alert || alert.candidate.toString() !== candidateId.toString()) {
      throw new NotFoundError("Job alert not found or not yours");
    }

    // Validate Master Fields if they are being updated
    if (criteria) {
      const safeCriteria = sanitizeAlertCriteria(criteria);
      Object.assign(criteria, safeCriteria);

      if (
        criteria.industry &&
        criteria.industry !== alert.criteria.industry?.toString()
      ) {
        if (!(await mongoose.model("Industry").findById(criteria.industry)))
          throw new BadRequestError("Invalid Industry");
      }
      if (criteria.functionalAreas) {
        const faIds = parseField(criteria.functionalAreas);
        if (faIds.length > 0) {
          const faCount = await mongoose
            .model("FunctionalArea")
            .countDocuments({ _id: { $in: faIds } });
          if (faCount !== faIds.length)
            throw new BadRequestError(
              "One or more Functional Areas are invalid",
            );
        }
        criteria.functionalAreas = faIds;
      }
      if (criteria.role && criteria.role !== alert.criteria.role?.toString()) {
        if (!(await mongoose.model("Role").findById(criteria.role)))
          throw new BadRequestError("Invalid Role");
      }
      alert.criteria = criteria;
    }

    // Update frequency if provided
    alert.frequency = frequency || alert.frequency;

    await alert.save();

    return res.status(200).json({
      success: true,
      message: "Job alert updated successfully",
      alert,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Deletes a job alert for the logged-in candidate.
 * @route DELETE /api/v1/notification/job-alerts/:id
 * @access Private (Candidate only)
 * @param {Object} req - Express request object (contains user and alert ID)
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
// jobAlertController deleteJobAlert operation handler.
jobAlertController.deleteJobAlert = async (req, res, next) => {
  try {
    const candidateId = req.user.id;
    const alertId = req.params.id;

    // Find alert and check ownership
    const alert = await JobAlert.findById(alertId);
    if (!alert || alert.candidate.toString() !== candidateId.toString()) {
      throw new NotFoundError("Job alert not found or not yours");
    }

    // Delete the alert
    await alert.deleteOne();

    return res.status(200).json({
      success: true,
      message: "Job alert deleted successfully",
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Lists all active job alerts for the logged-in candidate.
 * @route GET /api/v1/notification/job-alerts
 * @access Private (Candidate only)
 * @param {Object} req - Express request object (contains user info)
 * @param {Object} res - Express response object
 * @param {Function} next - Express next middleware function
 */
// jobAlertController listJobAlerts operation handler.
jobAlertController.listJobAlerts = async (req, res, next) => {
  try {
    const candidateId = req.user.id || req.user._id; // Safety fallback

    const alerts = await JobAlert.find({
      candidate: candidateId,
      isActive: true,
    })
      .populate("criteria.industry", "name")
      .populate("criteria.functionalAreas", "name")
      .populate("criteria.role", "name")
      .populate("criteria.skills", "name") // <-- THIS FIXES THE SKILLS NAME ISSUE
      .select("-__v")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      alerts,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Mongoose post-save hook for JobPost.
 * Triggers job alert notifications if a new published job matches any alert criteria.
 */
// JobPost.schema.post('save', async function (doc) {
//   if (doc.status !== 'Published') return;

//   // Get all active alerts
//    const alerts = await JobAlert.find({ isActive: true })
//     .populate('candidate', 'email')
//     .populate({
//       path: 'jobPost',
//       populate: { path: 'companyProfile', select: 'companyName' },
//     });

//   // Check each alert to see if the new job matches its criteria
//    for (const alert of alerts) {
//     if (alert.frequency !== 'Instant') continue; // Handle Daily/Weekly separately

//     const matches = matchJobToAlert(doc, alert.criteria);
//     console.log('matches', matches);

//     if (matches) {
//       await sendJobAlertEmail({
//         recipient: alert.candidate.email,
//         jobTitle: doc.title,
//         companyName: doc.companyProfile.companyName,
//         jobId: doc._id,
//       });
//     }
//   }
// });

// Hook for new job post to trigger alerts
//old one
// JobPost.schema.post('save', async function (doc) {
//   if (doc.status !== 'Published') return;

//   const alerts = await JobAlert.find({ isActive: true })
//     .populate('candidate', 'email')
//     .populate({
//       path: 'jobPost',
//       populate: { path: 'companyProfile', select: 'companyName' },
//     });

//   for (const alert of alerts) {
//     if (alert.frequency !== 'Instant') continue; // Handle Daily/Weekly separately

//     const matches = matchJobToAlert(doc, alert.criteria);
//     if (matches) {
//       await sendJobAlertEmail({
//         recipient: alert.candidate.email,
//         jobTitle: doc.title,
//         companyName: doc.companyProfile.companyName,
//         jobId: doc._id,
//       });
//     }
//   }

// Helper to extract numbers from "2 Lakhs - 5 Lakhs"
function parseJobSalaryString(salaryString) {
  if (!salaryString) return { min: 0, max: 0 };

  // Split "2 Lakhs - 5 Lakhs" into parts
  const parts = salaryString.split(" - ");

  // parsePart operation.
  const parsePart = (str) => {
    if (!str) return 0;
    const val = parseFloat(str);
    if (str.includes("Lakhs")) return val * 100000;
    if (str.includes("Thousands")) return val * 1000;
    return val;
  };

  return {
    min: parsePart(parts[0]),
    max: parsePart(parts[1] || parts[0]), // If no max provided, max = min
  };
}

/**
 * Event listener for jobAlert events.
 * Sends notification (e.g., email/SMS) when a job matches a candidate's alert.
 */
alertEmitter.on("jobAlert", async ({ alertId, jobPostId }) => {
  try {
    const alert = await JobAlert.findById(alertId).populate(
      "candidate",
      "email",
    );
    const job = await JobPost.findById(jobPostId).populate(
      "companyProfile",
      "companyName",
    );
    if (alert && job && alert.candidate.email) {
      console.log(
        `Event emitter: Sending email for alert ${alertId} to ${alert.candidate.email}`,
      );
      await sendJobAlertEmail({
        recipient: alert.candidate.email,
        jobTitle: job.title,
        companyName: job.companyProfile.companyName,
        jobId: job._id,
      });
    } else {
      console.log(`Event emitter: Skipped for alert ${alertId} (missing data)`);
    }
  } catch (error) {
    console.error("Error in jobAlert emitter:", error.message, error.stack);
  }
});
// old one
// alertEmitter.on('jobAlert', async ({ alertId, jobPostId }) => {
//   try {
//     const alert = await JobAlert.findById(alertId).populate('candidate', 'email');
//     const job = await JobPost.findById(jobPostId).populate('companyProfile', 'companyName');
//     if (alert && job && alert.candidate.email) {
//       console.log(`Event emitter: Sending email for alert ${alertId} to ${alert.candidate.email}`);
//       await sendJobAlertEmail({
//         recipient: alert.candidate.email,
//         jobTitle: job.title,
//         companyName: job.companyProfile.companyName,
//         jobId: job._id,
//       });
//     } else {
//       console.log(`Event emitter: Skipped for alert ${alertId} (missing data)`);
//     }
//   } catch (error) {
//     console.error('Error in jobAlert emitter:', error.message, error.stack);
//   }
// });

export default jobAlertController;
