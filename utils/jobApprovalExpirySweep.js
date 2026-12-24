// import JobPost from "../models/jobs.model.js";
// import User from "../models/user.model.js";

// import { sendJobApprovalExpiredEmail } from "./mailer.js";

// import { notifyJobPublished } from "./googleIndexing.js";

// const HOUR_IN_MS = 60 * 60 * 1000;

// export const sweepExpiredJobApprovals = async ({
//   now = new Date(),
//   logger = console,
// } = {}) => {
//   const cutoff = new Date(now.getTime() - 24 * HOUR_IN_MS);

//   const pendingJobs = await JobPost.find({
//     status: "Draft",
//     jobApprovalStatus: "pending",
//     jobApprovalRequestedAt: {
//       $lte: cutoff,
//     },
//   })
//     .select("_id")
//     .sort({ jobApprovalRequestedAt: 1 })
//     .limit(200)
//     .lean();

//   const summary = {
//     checked: pendingJobs.length,
//     published: 0,
//     emailsSent: 0,
//     emailFailed: 0,
//   };

//   for (const item of pendingJobs) {
//     try {
//       // Atomic update: if the employer responds at the same time,
//       // only one of the two actions can succeed.
//       const updatedJob = await JobPost.findOneAndUpdate(
//         {
//           _id: item._id,
//           status: "Draft",
//           jobApprovalStatus: "pending",
//           jobApprovalRequestedAt: {
//             $lte: cutoff,
//           },
//         },
//         {
//           $set: {
//             status: "Published",
//             jobApprovalStatus: "auto_published",
//             jobApprovalRespondedAt: now,
//             jobApprovalTokenHash: null,
//             jobApprovalTokenExpiresAt: null,
//             closedAt: null,
//             closedBy: null,
//             closedByRole: null,
//           },
//         },
//         {
//           new: true,
//           runValidators: true,
//         },
//       ).populate("companyProfile", "companyName email");

//       // Another process may already have handled this job.
//       if (!updatedJob) {
//         continue;
//       }

//       summary.published += 1;

//       notifyJobPublished(updatedJob, "approval-timeout");

//       const employer = await User.findById(updatedJob.employer).select(
//         "name email contactEmail isSystemGeneratedEmail",
//       );

//       const recipients = new Set();

//       const addEmail = (value) => {
//         const email = String(value || "")
//           .trim()
//           .toLowerCase();

//         if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
//           recipients.add(email);
//         }
//       };

//       if (employer?.isSystemGeneratedEmail) {
//         addEmail(employer.contactEmail);
//       } else {
//         addEmail(employer?.email);
//         addEmail(employer?.contactEmail);
//       }

//       addEmail(updatedJob.companyProfile?.email);

//       for (const recipient of recipients) {
//         try {
//           await sendJobApprovalExpiredEmail({
//             recipient,
//             employerName:
//               employer?.name ||
//               updatedJob.companyProfile?.companyName ||
//               "Employer",
//             companyName:
//               updatedJob.companyProfile?.companyName || "Your Company",
//             jobTitle: updatedJob.title,
//           });

//           summary.emailsSent += 1;
//         } catch (emailError) {
//           summary.emailFailed += 1;

//           logger.error(
//             `[JOB_APPROVAL_EXPIRY] Email failed for ${updatedJob._id}:`,
//             emailError.message,
//           );
//         }
//       }

//       logger.log(`[JOB_APPROVAL_EXPIRY] Auto-published job ${updatedJob._id}`);
//     } catch (error) {
//       logger.error(
//         `[JOB_APPROVAL_EXPIRY] Failed for ${item._id}:`,
//         error.message,
//       );
//     }
//   }

//   logger.log("[JOB_APPROVAL_EXPIRY] Summary:", summary);

//   return summary;
// };

import JobPost from "../models/jobs.model.js";
import User from "../models/user.model.js";

import {
  sendJobApprovalExpiredEmail,
  sendJobApprovalAdminNotificationEmail,
} from "./mailer.js";

const HOUR_IN_MS = 60 * 60 * 1000;

export const sweepExpiredJobApprovals = async ({
  now = new Date(),
  logger = console,
} = {}) => {
  const cutoff = new Date(now.getTime() - 24 * HOUR_IN_MS);

  // const pendingJobs = await JobPost.find({
  //   status: "Draft",
  //   jobApprovalStatus: "pending",
  //   jobApprovalRequestedAt: {
  //     $lte: cutoff,
  //   },
  // })
  const pendingJobs = await JobPost.find({
    status: "Pending",
    jobApprovalStatus: "pending",
    jobApprovalRequestedAt: {
      $lte: cutoff,
    },
  })
    .populate("companyProfile", "companyName email")
    .select(
      "_id title employer status jobApprovalStatus jobApprovalRequestedAt companyProfile",
    )
    .sort({ jobApprovalRequestedAt: 1 })
    .limit(200);

  const summary = {
    checked: pendingJobs.length,
    notificationsSent: 0,
    failed: 0,
  };

  const adminUsers = await User.find({
    isActive: true,
    $or: [{ role: "hr-admin", status: "approved" }, { role: "superadmin" }],
  }).select("email");

  const adminRecipients = [
    ...new Set([
      "hr@coimbatorejobs.in",
      ...adminUsers.map((user) => user.email).filter(Boolean),
    ]),
  ];

  for (const job of pendingJobs) {
    try {
      // Prevent duplicate expiry notifications.
      const claimedJob = await JobPost.findOneAndUpdate(
        // {
        //   _id: job._id,
        //   status: "Draft",
        //   jobApprovalStatus: "pending",
        //   jobApprovalRequestedAt: {
        //     $lte: cutoff,
        //   },
        //   jobApprovalExpiryNotifiedAt: null,
        // },
        {
          _id: job._id,
          status: "Pending",
          jobApprovalStatus: "pending",
          jobApprovalRequestedAt: {
            $lte: cutoff,
          },
          jobApprovalExpiryNotifiedAt: null,
        },
        {
          $set: {
            jobApprovalExpiryNotifiedAt: now,
          },
        },
        {
          new: true,
        },
      );

      if (!claimedJob) continue;

      const employer = await User.findById(job.employer).select(
        "name email contactEmail isSystemGeneratedEmail",
      );

      const employerRecipients = new Set();

      const addEmail = (value) => {
        const email = String(value || "")
          .trim()
          .toLowerCase();

        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          employerRecipients.add(email);
        }
      };

      if (employer?.isSystemGeneratedEmail) {
        addEmail(employer.contactEmail);
      } else {
        addEmail(employer?.email);
        addEmail(employer?.contactEmail);
      }

      addEmail(job.companyProfile?.email);

      for (const recipient of employerRecipients) {
        await sendJobApprovalExpiredEmail({
          recipient,
          employerName:
            employer?.name || job.companyProfile?.companyName || "Employer",
          companyName: job.companyProfile?.companyName || "Your Company",
          jobTitle: job.title,
        });
      }

      await sendJobApprovalAdminNotificationEmail({
        recipients: adminRecipients,
        companyName: job.companyProfile?.companyName || "N/A",
        jobTitle: job.title,
        status: "expired",
        respondedAt: now,
      });

      summary.notificationsSent += 1;

      logger.log(`[JOB_APPROVAL_EXPIRY] Notification sent for ${job._id}`);
    } catch (error) {
      summary.failed += 1;

      logger.error(
        `[JOB_APPROVAL_EXPIRY] Failed for ${job._id}:`,
        error.message,
      );
    }
  }

  logger.log("[JOB_APPROVAL_EXPIRY] Summary:", summary);

  return summary;
};
