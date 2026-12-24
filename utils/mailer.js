import nodemailer from "nodemailer";
import ResumeAlert from "../models/resumeAlert.model.js";
import { cleanRecipients, getAdminAlertRecipients } from "./mailRecipients.js";
import { BadRequestError } from "./errors.js";

const isProd = process.env.NODE_ENV === "production";

// mail delay helper
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const liveHrMailAddress = process.env.MAIL_HR || "hr@coimbatorejobs.in";
// Keep SES feedback (bounce/complaint) traffic separate from the human sender
// mailbox. Configure this as a monitored mailbox or an SNS/SES feedback route
// in production (for example: MAIL_BOUNCE=bounces@coimbatorejobs.in).
const defaultFromAddress = isProd
  ? liveHrMailAddress
  : process.env.EMAIL_USER ||
    process.env.MAIL_FROM ||
    "no-reply@coimbatorejobs.in";
const primaryInboundMailAddress = isProd
  ? liveHrMailAddress
  : process.env.EMAIL_USER ||
    process.env.SUPERADMIN_EMAIL ||
    process.env.MAIL_GENERAL;
const bounceMailAddress = process.env.MAIL_BOUNCE || defaultFromAddress;

// escapeHtml operation.
const escapeHtml = (value = "") =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

let transporter;
const smtpPoolOptions = {
  pool: true,
  maxConnections: Number(process.env.SMTP_MAX_CONNECTIONS || 3),
  maxMessages: Number(process.env.SMTP_MAX_MESSAGES || 100),
  rateDelta: 1000,
  rateLimit: Number(process.env.SMTP_RATE_LIMIT || 5),
};

if (isProd) {
  // AWS SES in Production
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "email-smtp.ap-south-1.amazonaws.com",
    port: parseInt(process.env.SMTP_PORT) || 587,
    secure: false, // TLS
    auth: {
      user: process.env.SMTP_USERNAME,
      pass: process.env.SMTP_PASSWORD,
    },
    tls: {
      rejectUnauthorized: false, // Required for SES in some environments
    },
    ...smtpPoolOptions,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
  });
} else {
  // Development â†’ Mailtrap
  // transporter = nodemailer.createTransport({
  //   host: process.env.MAILTRAP_HOST,
  //   port: process.env.MAILTRAP_PORT,
  //   auth: {
  //     user: process.env.MAILTRAP_USER,
  //     pass: process.env.MAILTRAP_PASS,
  //   },
  // });
  // Development â†’ google gmail
  transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
    tls: {
      ciphers: "SSLv3",
      rejectUnauthorized: false, // REQUIRED on Render
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 10000,
    ...smtpPoolOptions,
  });
}

// Verify connection on startup
transporter.verify((error) => {
  if (error) {
    console.error("Email transporter failed to connect:", error);
  } else {
    console.log(
      `Email transporter connected successfully (${isProd ? "AWS SES" : "Google SMTP"})`,
    );
  }
});

// SMTP TRANSPORTER (HYBRID)
/**
 * commented out mailtrap transporter for development to avoid missing emails due to Gmail's security blocks.old one
 */
// const transporter = nodemailer.createTransport(
//   isProd
//     ? {
//         host: "smtp.gmail.com",
//         port: 587,
//         secure: false,
//         auth: {
//           user: process.env.EMAIL_USER,
//           pass: process.env.EMAIL_PASS,
//         },
//         tls: {
//           ciphers: "SSLv3",
//           rejectUnauthorized: false, // REQUIRED on Render
//         },
//         connectionTimeout: 10000,
//         greetingTimeout: 10000,
//         socketTimeout: 10000
//       }
//     : {

//          // ðŸ§ª DEVELOPMENT â†’ Mailtrap
//         host: process.env.MAILTRAP_HOST,
//         port: process.env.MAILTRAP_PORT,
//         auth: {
//           user: process.env.MAILTRAP_USER,
//           pass: process.env.MAILTRAP_PASS,
//         },
//          pool: false,

//         //  development â†’ Gmail SMTP
//         // host: "smtp.gmail.com",
//         // port: 587,
//         // secure: false,
//         // auth: {
//         //   user: process.env.EMAIL_USER,
//         //   pass: process.env.EMAIL_PASS,
//         // },
//       }
// );

// BASE EMAIL SENDER (DO NOT CHANGE UI)

// resolveFromAddress operation.
const resolveFromAddress = (from) => {
  if (isProd) {
    return `"Coimbatore Jobs" <${defaultFromAddress}>`;
  }

  return from || `"Coimbatore Jobs" <${defaultFromAddress}>`;
};

// sendMail operation.
const sendMail = async ({
  to,
  subject,
  html,
  text = "",
  cc = [],
  from,
  replyTo,
  attachments = [],
}) => {
  try {
    const recipients = cleanRecipients(to);
    // copies operation.
    const copies = cleanRecipients(cc).filter(
      (email) => !recipients.includes(email),
    );
    if (!recipients.length) throw new Error("No valid primary email recipient");
    const info = await transporter.sendMail({
      from: resolveFromAddress(from),
      // Nodemailer uses this envelope sender for the SMTP MAIL FROM value.
      // SES sends feedback to it when no Return-Path is supplied.
      envelope: { from: bounceMailAddress, to: [...recipients, ...copies] },
      to: recipients,
      cc: copies,
      replyTo,
      subject,
      text,
      html,
      attachments,
    });

    console.log(
      `Email sent successfully’ ${to} | MessageId: ${info.messageId}`,
    );
    return info;
  } catch (error) {
    console.error("Email sending failed:", error);
    throw error;
  }
};

// resolveFrontendBaseUrl operation.
const resolveFrontendBaseUrl = () => {
  const raw =
    process.env.FRONTEND_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    "https://coimbatorejobs.in";
  return String(raw).trim().replace(/\/+$/, "");
};

// Function to send job alert email
const sendJobAlertEmail = async ({
  recipient,
  jobTitle,
  companyName,
  jobId,
}) => {
  try {
    if (!recipient) {
      throw new Error("Recipient email is missing");
    }

    await sendMail({
      to: recipient,
      subject: `New Job Alert: ${jobTitle}`,
      html: `
        <h2>New Job Opportunity!</h2>
        <p>A new job matching your alert criteria has been posted:</p>
        <p><strong>Job Title:</strong> ${jobTitle}</p>
        <p><strong>Company:</strong> ${companyName}</p>
        <p><a href="${process.env.FRONTEND_URL}/job/${jobId}">View Job Details</a></p>
        <p>Update your job alerts or apply directly via your dashboard.</p>
        <p>Best regards,<br><strong>Coimbatore Jobs Team</strong></p>
      `,
      cc: [process.env.MAIL_JOBS], // Provision for other mails (e.g., jobalerts@)
    });
    console.log(`Job alert sent to ${recipient} for ${jobTitle}`);
  } catch (error) {
    console.error(`Failed to send job alert to ${recipient}:`, error);
    throw new BadRequestError("Failed to send job alert email");
  }
};

// Send resume alert email
const sendResumeAlertEmail = async ({
  recipient,
  candidateName,
  jobTitle,
  profileId,
  alert,
  matchScore,
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    const frontendBaseUrl = resolveFrontendBaseUrl();
    await sendMail({
      to: recipient,
      subject: `New Resume Match: ${candidateName} for "${alert.title}"`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #2563eb;">New Candidate Match!</h2>
          <p>We found a new candidate who closely matches your alert <strong>"${alert.title}"</strong>.</p>
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <p><strong>Candidate:</strong> ${candidateName}</p>
            <p><strong>Job Title:</strong> ${jobTitle}</p>
            <p><strong>Match Score:</strong> ${matchScore ? matchScore.toFixed(1) + "%" : "N/A"}</p>
            <p><strong>Criteria:</strong></p>
            <ul>
              ${
                alert.criteria.categories?.length
                  ? `<li>Categories: ${alert.criteria.categories.join(", ")}</li>`
                  : ""
              }
              ${
                alert.criteria.location?.city
                  ? `<li>Location: ${alert.criteria.location.city}</li>`
                  : ""
              }
              ${
                alert.criteria.experience
                  ? `<li>Experience: ${alert.criteria.experience}</li>`
                  : ""
              }
              ${
                alert.criteria.skills?.length
                  ? `<li>Skills: ${alert.criteria.skills.join(", ")}</li>`
                  : ""
              }
              ${
                alert.criteria.educationLevels?.length
                  ? `<li>Education: ${alert.criteria.educationLevels.join(", ")}</li>`
                  : ""
              }
            </ul>
          </div>
          <div style="text-align: center; margin-top: 20px;">
            <a href="${frontendBaseUrl}/candidates-single/${profileId}"
               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              View Candidate Profile
            </a>
          </div>
          <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #e2e8f0;">
            <p style="color: #64748b; font-size: 14px;">
              Youâ€™re receiving this email because you set up a resume alert on our platform.<br>
              <a href="${frontendBaseUrl}/employers-dashboard/resume-alerts" style="color: #2563eb;">Manage this alert</a> |
              <a href="${frontendBaseUrl}/employers-dashboard/dashboard" style="color: #2563eb;">Notification Settings</a>
            </p>
          </div>
        </div>
      `,
      cc: [process.env.MAIL_SUPPORT], // Provision for other mails (e.g., support@)
    });
    console.log(
      `Resume alert sent to ${recipient} for candidate ${candidateName} (${matchScore?.toFixed(1) || "N/A"}%)`,
    );
    // Update alert stats in DB
    await ResumeAlert.findByIdAndUpdate(alert._id, {
      $inc: { "stats.emailsSent": 1, "stats.totalMatches": 1 },
      $set: { "stats.lastMatch": new Date() },
    });
  } catch (error) {
    console.error(`Failed to send resume alert email to ${recipient}:`, error);
    throw new Error("Failed to send resume alert email");
  }
};

// PASSWORD RESET EMAIL FUNCTION
const sendPasswordResetEmail = async ({ recipient, name, resetUrl }) => {
  try {
    if (!recipient) {
      throw new Error("Recipient email is missing");
    }
    await sendMail({
      to: recipient,
      subject: "Password Reset Request",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; color: #333;">
          <h2 style="color: #2563eb;">Reset Your Password</h2>
          <p>Hello ${name || "User"},</p>
          <p>You requested to reset your password on Coimbatore Jobs.</p>
          <div style="text-align: center; margin: 30px 0;">
            <a href="${resetUrl}" style="background: #2563eb; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold;">
              Reset Password
            </a>
          </div>
          <p><small>This link expires in 10 minutes.</small></p>
          <p>If you didn't request this, ignore this email.</p>
          <hr>
          <p style="color: #666; font-size: 12px;">Â© ${new Date().getFullYear()} Coimbatore Jobs by Cispro</p>
        </div>
      `,
      cc: [process.env.MAIL_SECURITY], // Provision for security@ or other
    });
    console.log(`Password reset email sent to ${recipient}`);
  } catch (error) {
    console.error("Password reset email failed:", error);
    throw new Error("Failed to send password reset email");
  }
};

const sendEmployerAccessInvitationEmail = async ({
  recipient,
  name,
  invitedBy,
  setupUrl,
  expiresInHours = 24,
}) => {
  if (!recipient || !setupUrl) {
    throw new Error("Recipient email and password setup URL are required");
  }

  const safeName = escapeHtml(name || "there");

  const safeInvitedBy = escapeHtml(invitedBy || "Your company administrator");

  await sendMail({
    to: recipient,

    subject: "You have been invited to CoimbatoreJobs",

    text: `
Hello ${name || "there"},

${invitedBy || "Your company administrator"} has created a CoimbatoreJobs dashboard account for you.

Create your password using the following link:

${setupUrl}

This link expires in ${expiresInHours} hours and can only be used once.
`,

    html: `
      <div style="
        font-family: Arial, sans-serif;
        max-width: 620px;
        margin: 0 auto;
        color: #253047;
        border: 1px solid #e8eaf0;
        border-radius: 12px;
        overflow: hidden;
      ">

        <div style="
          background: #ad684d;
          padding: 24px 28px;
          color: #ffffff;
        ">
          <h2>Welcome to CoimbatoreJobs</h2>
          <p>Your dashboard access is ready to set up.</p>
        </div>

        <div style="padding: 28px;">

          <p>Hello ${safeName},</p>

          <p>
            ${safeInvitedBy} has created a
            CoimbatoreJobs dashboard access account for you.
          </p>

          <p>
            Create your password to activate your account.
          </p>

          <div style="
            text-align: center;
            margin: 30px 0;
          ">
            <a
              href="${setupUrl}"
              style="
                display: inline-block;
                background: #ad684d;
                color: #ffffff;
                padding: 14px 28px;
                text-decoration: none;
                border-radius: 7px;
                font-weight: 700;
              "
            >
              Set Your Password
            </a>
          </div>

          <p style="
            font-size: 13px;
            color: #64748b;
          ">
            This one-time link expires in
            ${expiresInHours} hours.
          </p>

          <p style="
            font-size: 12px;
            color: #94a3b8;
            word-break: break-all;
          ">
            If the button does not work, open this link:
            ${setupUrl}
          </p>

        </div>

        <div style="
          padding: 16px 28px;
          background: #f8f8fa;
          color: #64748b;
          font-size: 12px;
          text-align: center;
        ">
          © ${new Date().getFullYear()}
          CoimbatoreJobs by Cispro.
          All rights reserved.
        </div>

      </div>
    `,
  });
};

// Candidate/Employer login OTP email
const sendLoginOtpEmail = async ({
  recipient,
  name,
  otp,
  expiresInMinutes = 10,
  role = "candidate",
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    const roleLabel = role === "employer" ? "Employer" : "Candidate";

    await sendMail({
      to: recipient,
      subject: "Your Coimbatore Jobs login OTP",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #2563eb;">${roleLabel} Login Verification</h2>
          <p>Hello ${name || roleLabel},</p>
          <p>Your One Time Password (OTP) for login is:</p>
          <div style="margin: 20px 0; text-align: center;">
            <span style="display: inline-block; font-size: 28px; letter-spacing: 8px; font-weight: 700; color: #0f172a; background: #f1f5f9; padding: 14px 20px; border-radius: 10px;">
              ${otp}
            </span>
          </div>
          <p>This OTP expires in <strong>${expiresInMinutes} minutes</strong>.</p>
          <p>If you did not try to login, please reset your password immediately.</p>
          <hr style="margin: 28px 0; border: none; border-top: 1px solid #e2e8f0;" />
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro
          </p>
        </div>
      `,
    });

    console.log(`${roleLabel} login OTP email sent to ${recipient}`);
  } catch (error) {
    console.error(`Failed to send login OTP to ${recipient}:`, error);
    throw new Error("Failed to send login OTP email");
  }
};

// Send welcome email to new user
const sendWelcomeEmail = async ({ recipient, name }) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    await sendMail({
      from: `"Welcome to Coimbatore Jobs" <${defaultFromAddress}>`,
      to: recipient,
      subject: "Welcome to Coimbatore Jobs - Your Registration is Successful!",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #2563eb;">Welcome, ${name}!</h2>
         
          <p>Thank you for registering with <strong>Coimbatore Jobs</strong>. Your account has been successfully created.</p>
         
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <p><strong>What's Next?</strong></p>
            <ul style="list-style-type: disc; padding-left: 20px;">
              <li>Complete your profile to get better job matches</li>
              <li>Browse and apply to jobs in Coimbatore</li>
              <li>Set up job alerts for personalized notifications</li>
            </ul>
          </div>
         
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}/login"
               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              Go to Dashboard
            </a>
          </div>
         
          <p>If you have any questions, our support team is here to help at support@coimbatorejobs.com.</p>
         
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
         
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.<br />
            This is an automated message - please do not reply.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_SUPPORT], // Provision for support@ or other
    });
    console.log(`Welcome email sent to ${recipient}`);
  } catch (error) {
    console.error(`Failed to send welcome email to ${recipient}:`, error);
  }
};

// Helper to get status color & icon
const getStatusStyle = (eventType) => {
  switch (eventType) {
    case "job_posted":
      return { color: "#2563eb", icon: "🧾", label: "Job Posted" };
    case "job_applied":
      return { color: "#7c3aed", icon: "📨", label: "Job Applied" };
    case "approved":
      return { color: "#22c55e", icon: "âœ…", label: "Approved" };
    case "rejected":
      return { color: "#ef4444", icon: "âŒ", label: "Rejected" };
    case "deleted":
      return { color: "#ef4444", icon: "ðŸ—‘ï¸", label: "Deleted" };
    case "password_reset":
      return { color: "#f59e0b", icon: "ðŸ”‘", label: "Password Reset" };
    case "create_profile":
      return { color: "#0bf5f5", icon: "ðŸ‘", label: "Create Profile" };
    case "new_registration":
    default:
      return { color: "#3b82f6", icon: "ðŸ””", label: "New Registration" };
  }
};

// Unified superadmin alert sender (used for all events)
const sendSuperadminAlertEmail = async ({
  superadminEmail,
  eventType = "new_registration", // approved, rejected, deleted, password_reset, new_registration, job_posted, job_applied
  userEmail,
  userRole,
  message = "",
  actorEmail = "", // who performed the action (admin/hr-admin)
  dashboardLink = `${process.env.FRONTEND_URL}/super-admin/user-status`,
}) => {
  try {
    if (!superadminEmail) throw new Error("Superadmin email not configured");
    const recipients = getAdminAlertRecipients(
      superadminEmail,
      process.env.MAIL_ALERT_CC === "true"
        ? [process.env.MAIL_GENERAL, process.env.MAIL_SECURITY]
        : [],
      process.env.MAIL_ADMIN_BLOCKED_RECIPIENTS,
    );
    if (!recipients.to.length) {
      console.log(
        `Admin alert skipped: primary recipient excluded (${eventType})`,
      );
      return;
    }

    const { color, icon, label } = getStatusStyle(eventType);
    const subjectPrefix =
      {
        new_registration: "New User Registered",
        approved: "User / Profile Approved",
        rejected: "User / Profile Rejected",
        deleted: "User / Profile Deleted",
        password_reset: "User Password Reset by Admin",
        create_profile: "New Profile Created",
        job_posted: "New Job Posted",
        job_applied: "New Job Application",
      }[eventType] || "Platform Alert";

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
        <h2 style="color: ${color};">${icon} ${label} Alert</h2>
        
        <p>A ${eventType.replace("_", " ")} event occurred on Coimbatore Jobs:</p>
        
        <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 5px solid ${color};">
          <p><strong>User Email:</strong> ${userEmail}</p>
          <p><strong>Role:</strong> ${userRole ? userRole.charAt(0).toUpperCase() + userRole.slice(1) : "User"}</p>
          ${actorEmail ? `<p><strong>Performed by:</strong> ${actorEmail}</p>` : ""}
          <p><strong>Time:</strong> ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</p>
          ${message ? `<p><strong>Details:</strong> ${message}</p>` : ""}
        </div>
        
        <div style="text-align: center; margin: 30px 0;">
          <a href="${dashboardLink}"
             style="background: ${color}; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">
            View in Dashboard
          </a>
        </div>
        
        <p>This is an automated alert for monitoring and moderation purposes.</p>
        
        <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
        
        <p style="color: #64748b; font-size: 12px; text-align: center;">
          © ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.<br>
          This is a system-generated notification - please do not reply.
        </p>
      </div>
    `;

    await sendMail({
      from: `"System Alert" <${defaultFromAddress}>`,
      to: recipients.to,
      subject: `${subjectPrefix}: ${userEmail || "Unknown"} (${userRole || "User"})`,
      html,
      // Do not fan out every admin alert to general/security mailboxes. A
      // single stale CC address creates a SES bounce even when the main alert
      // recipient is valid. Opt in only when these are confirmed mailboxes.
      cc: recipients.cc,
    });

    console.log(`Superadmin alert sent: ${eventType} for ${userEmail}`);
  } catch (error) {
    console.error(`Failed to send superadmin alert (${eventType}):`, error);
  }
};

// Send user status update email (approved/rejected)
const sendUserStatusUpdateEmail = async ({ recipient, name, status, role }) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    const isCandidateApproved = role === "candidate" && status === "approved";
    await sendMail({
      from: `"Account Update" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Your ${role} Account Status Updated`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: ${status === "approved" ? "#22c55e" : "#ef4444"};">Account Status Update</h2>
          
          <p>Dear ${name},</p>
          <p>Your ${role} account on Coimbatore Jobs has been <strong>${status}</strong>.</p>
          
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <p>
              ${
                isCandidateApproved
                  ? "Your candidate account has been approved. Please logout and login again, then go to My Profile to create your candidate profile."
                  : status === "approved"
                    ? "You can now log in and start using our platform."
                    : "If you believe this is an error, please contact support."
              }
            </p>
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}${status === "approved" ? "/login" : "/support"}"
               style="background: ${status === "approved" ? "#22c55e" : "#ef4444"}; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              ${status === "approved" ? "Log In Now" : "Contact Support"}
            </a>
          </div>
          
          <p>Best regards,<br>Coimbatore Jobs Team</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [],
    });
    console.log(`User status update (${status}) sent to ${recipient}`);
  } catch (error) {
    console.error(`Failed to send status update email to ${recipient}:`, error);
  }
};

// Send password reset success email
const sendPasswordResetSuccessEmail = async ({ recipient, name }) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    await sendMail({
      from: `"Security Alert" <${defaultFromAddress}>`,
      to: recipient,
      subject: "Password Reset Successful",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #22c55e;">Password Reset Complete</h2>
          
          <p>Dear ${name},</p>
          <p>Your password has been successfully reset on Coimbatore Jobs.</p>
          
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <p>If you didn't request this change, please contact our security team immediately.</p>
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}/login"
               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              Log In to Your Account
            </a>
          </div>
          
          <p>For security, we recommend reviewing your recent account activity.</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_SECURITY], // Provision for report@
    });
    console.log(`Password reset success email sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send password reset success email to ${recipient}:`,
      error,
    );
  }
};

// Send admin-initiated password reset email
const sendAdminPasswordResetEmail = async ({ recipient, name, adminEmail }) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    await sendMail({
      from: `"Admin Notification" <${defaultFromAddress}>`,
      to: recipient,
      subject: "Your Password Has Been Reset by Admin",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #ef4444;">Password Reset Notification</h2>
          
          <p>Dear ${name},</p>
          <p>Your password has been reset by an administrator (${adminEmail}).</p>
          
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <p>Please log in with your new password and change it immediately for security reasons.</p>
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}/login"
               style="background: #ef4444; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              Log In Now
            </a>
          </div>
          
          <p>If you have any concerns, please contact support.</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_SECURITY, process.env.MAIL_SUPPORT], // Provisions for report@ and support@
    });
    console.log(`Admin password reset email sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send admin password reset email to ${recipient}:`,
      error,
    );
  }
};

// Send profile deletion email
const sendProfileDeletionEmail = async ({
  recipient,
  name,
  role,
  deletedBy,
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    await sendMail({
      from: `"Account Update" <${defaultFromAddress}>`,
      to: recipient,
      subject: "Your Profile Has Been Deleted",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #ef4444;">Profile Deletion Notification</h2>
          
          <p>Dear ${name},</p>
          <p>Your ${role} profile on Coimbatore Jobs has been deleted by ${deletedBy}.</p>
          
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            <p>If this was not intended, please contact our support team immediately.</p>
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}/support"
               style="background: #ef4444; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              Contact Support
            </a>
          </div>
          
          <p>We're sorry to see you go. If you'd like to create a new account, visit our website.</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_PRIVACY, process.env.MAIL_SUPPORT], // Provisions for privacy@ and support@
    });
    console.log(`Profile deletion email sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send profile deletion email to ${recipient}:`,
      error,
    );
  }
};

const sendCandidateAccountDeletedAlertEmail = async ({
  recipient,
  candidateName,
  candidateEmail,
  deletedBy,
  deletedByRole = "admin",
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");

    await sendMail({
      from: `"Account Alert" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Candidate Account Deleted: ${candidateEmail || candidateName || "Unknown Candidate"}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #ef4444;">Candidate Account Deleted</h2>

          <p>A candidate account has been deleted on Coimbatore Jobs.</p>

          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 5px solid #ef4444;">
            <p><strong>Candidate Name:</strong> ${candidateName || "N/A"}</p>
            <p><strong>Candidate Email:</strong> ${candidateEmail || "N/A"}</p>
            <p><strong>Deleted By:</strong> ${deletedBy || "N/A"}</p>
            <p><strong>Deleted By Role:</strong> ${deletedByRole || "admin"}</p>
            <p><strong>Deleted At:</strong> ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</p>
          </div>

          <p>This is an automated account deletion alert for admin, privacy, and security monitoring.</p>

          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />

          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [],
    });

    console.log(`Candidate deletion alert sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send candidate deletion alert to ${recipient}:`,
      error,
    );
  }
};

// Send company profile status update email
const sendCompanyProfileStatusEmail = async ({
  recipient,
  name,
  companyName,
  status,
  rejectionReason,
  dashboardUrl,
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    await sendMail({
      from: `"Profile Update" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Your Company Profile Status: ${status.charAt(0).toUpperCase() + status.slice(1)}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: ${status === "approved" ? "#22c55e" : "#ef4444"};">Company Profile Update</h2>
          
          <p>Dear ${name},</p>
          <p>Your company profile for <strong>${companyName}</strong> has been <strong>${status}</strong>.</p>
          
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            ${
              status === "approved"
                ? "<p>You can now post jobs and manage your company page.</p>"
                : `<p>Reason: ${rejectionReason || "N/A"}</p><p>Please update and resubmit your profile.</p>`
            }
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${dashboardUrl}"
               style="background: ${status === "approved" ? "#22c55e" : "#ef4444"}; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              Go to Dashboard
            </a>
          </div>
          
          <p>If you have questions, contact support@coimbatorejobs.com</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_EMPLOYERS], // Provision for employers@
    });
    console.log(`Company profile status (${status}) sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send company profile status email to ${recipient}:`,
      error,
    );
  }
};

// Send candidate profile status update email
const sendCandidateProfileStatusEmail = async ({
  recipient,
  name,
  status,
  rejectionReason,
  dashboardUrl,
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    await sendMail({
      from: `"Profile Update" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Your Candidate Profile Status: ${status.charAt(0).toUpperCase() + status.slice(1)}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: ${status === "approved" ? "#22c55e" : "#ef4444"};">Candidate Profile Update</h2>
          
          <p>Dear ${name},</p>
          <p>Your candidate profile has been <strong>${status}</strong>.</p>
          
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
            ${
              status === "approved"
                ? "<p>You can now apply for jobs and be visible to employers.</p>"
                : `<p>Reason: ${rejectionReason || "N/A"}</p><p>Please update and resubmit your profile.</p>`
            }
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${dashboardUrl}"
               style="background: ${status === "approved" ? "#22c55e" : "#ef4444"}; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px;">
              Go to Dashboard
            </a>
          </div>
          
          <p>If you have questions, contact support@coimbatorejobs.com</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_SUPPORT], // Provision for support@
    });
    console.log(`Candidate profile status (${status}) sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send candidate profile status email to ${recipient}:`,
      error,
    );
  }
};

// CONTACT FORM EMAILS
export const sendContactEmails = async ({
  name,
  email,
  subject,
  message,
  formType,
  ipAddress,
}) => {
  // Admin email
  const adminHtml = `
    <h2>ðŸ“© New Contact Form Submission</h2>
    <p><strong>Form Type:</strong> ${formType}</p>
    <p><strong>Name:</strong> ${name}</p>
    <p><strong>Email:</strong> ${email}</p>
    <p><strong>Subject:</strong> ${subject}</p>
    <p><strong>Message:</strong></p>
    <p style="white-space: pre-line">${message}</p>
    <hr />
    <p><strong>IP Address:</strong> ${ipAddress}</p>
    <p><strong>Submitted At:</strong> ${new Date().toLocaleString()}</p>
  `;

  await sendMail({
    to: primaryInboundMailAddress,
    subject: `New Contact Inquiry (${formType})`,
    html: adminHtml,
    replyTo: email,
    cc: isProd ? [] : [process.env.MAIL_SUPPORT],
  });

  // User auto-reply
  const userHtml = `
    <p>Hi ${name},</p>
    <p>Thank you for contacting <strong>Coimbatore Jobs</strong>.</p>

    <p>Weâ€™ve received your message and our team will respond within
    <strong>24â€“48 hours</strong>.</p>

    <blockquote style="background:#f8fafc;padding:10px;border-left:4px solid #2563eb">
      ${message.substring(0, 200)}${message.length > 200 ? "..." : ""}
    </blockquote>

    <p>Regards,<br />
    <strong>Coimbatore Jobs Team</strong></p>
  `;

  // Small delay only for local Gmail/Mailtrap testing.
  if (!isProd) {
    await new Promise((resolve) => setTimeout(resolve, 8000));
  }

  await sendMail({
    to: email,
    subject: "We received your message â€“ Coimbatore Jobs",
    html: userHtml,
  });
};

// Send job application notification email to employer
const sendJobApplicationNotificationEmail = async ({
  employerEmail,
  employerName,
  candidateName,
  jobTitle,
  companyName,
  dashboardLink,
}) => {
  try {
    if (!employerEmail) throw new Error("Employer email is missing");
    await sendMail({
      from: `"Job Application Alert" <${defaultFromAddress}>`,
      to: employerEmail,
      subject: `New Application for ${jobTitle} - ${candidateName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #2563eb;">New Job Application Received</h2>
          
          <p>Dear ${employerName},</p>
          <p>A new candidate has applied for your job posting!</p>
          
          <div style="background: #f0f9ff; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #2563eb;">
            <p style="margin: 5px 0;"><strong>Job Title:</strong> ${jobTitle}</p>
            <p style="margin: 5px 0;"><strong>Company:</strong> ${companyName}</p>
            <p style="margin: 5px 0;"><strong>Candidate Name:</strong> ${candidateName}</p>
            <p style="margin: 5px 0;"><strong>Application Date:</strong> ${new Date().toLocaleDateString()}</p>
          </div>
          
          <p>Review the full application details and candidate resume by clicking the button below:</p>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${dashboardLink}"
               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
              View Application
            </a>
          </div>
          
          <p style="color: #64748b; font-size: 14px;">Managing your applications becomes easier on our dashboard. Check it regularly to stay updated with all applications.</p>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
    });
    console.log(`Job application notification sent to ${employerEmail}`);
  } catch (error) {
    console.error(
      `Failed to send job application notification to ${employerEmail}:`,
      error,
    );
  }
};

const sendEmployerApplicantsReleasedEmail = async ({
  employerEmail,
  employerName,
  jobTitle,
  companyName,
  releasedCount,
  totalReleasedCount,
  dashboardLink,
}) => {
  try {
    if (!employerEmail) throw new Error("Employer email is missing");

    const safeReleasedCount = Number(releasedCount || 0);
    const safeTotalReleasedCount = Number(
      totalReleasedCount || safeReleasedCount,
    );

    await sendMail({
      from: `"Coimbatore Jobs Applications" <${defaultFromAddress}>`,
      to: employerEmail,
      subject: `${safeTotalReleasedCount} candidates available for ${jobTitle}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #2563eb;">Candidates Are Ready to Review</h2>
          <p>Dear ${escapeHtml(employerName || "Employer")},</p>
          <p>Our admin team has reviewed and released candidates for your job role.</p>

          <div style="background: #f0f9ff; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #2563eb;">
            <p style="margin: 5px 0;"><strong>Job Title:</strong> ${escapeHtml(jobTitle || "Job Role")}</p>
            <p style="margin: 5px 0;"><strong>Company:</strong> ${escapeHtml(companyName || "Company")}</p>
            <p style="margin: 5px 0;"><strong>New Candidates Released:</strong> ${safeReleasedCount}</p>
            <p style="margin: 5px 0;"><strong>Total Candidates Available:</strong> ${safeTotalReleasedCount}</p>
          </div>

          <p>${safeTotalReleasedCount} candidates have applied for this job role and are now available in your dashboard. Please check your dashboard and start the hiring process.</p>

          <div style="text-align: center; margin: 30px 0;">
            <a href="${dashboardLink}"
               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
              View Candidates
            </a>
          </div>

          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
    });
    console.log(`Released applicants email sent to ${employerEmail}`);
  } catch (error) {
    console.error(
      `Failed to send released applicants email to ${employerEmail}:`,
      error,
    );
  }
};

// Send job application confirmation email to candidate
const sendCandidateApplicationConfirmationEmail = async ({
  candidateEmail,
  candidateName,
  jobTitle,
  companyName,
  jobId,
}) => {
  try {
    if (!candidateEmail) throw new Error("Candidate email is missing");
    await sendMail({
      from: `"Application Confirmation" <${defaultFromAddress}>`,
      to: candidateEmail,
      subject: `Application Confirmation - ${jobTitle} at ${companyName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #22c55e;">Application Submitted Successfully</h2>
          
          <p>Dear ${candidateName},</p>
          <p>Thank you for applying! Your application has been successfully submitted.</p>
          
          <div style="background: #f0fdf4; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #22c55e;">
            <p style="margin: 5px 0;"><strong>Position:</strong> ${jobTitle}</p>
            <p style="margin: 5px 0;"><strong>Company:</strong> ${companyName}</p>
            <p style="margin: 5px 0;"><strong>Application Date:</strong> ${new Date().toLocaleDateString()} at ${new Date().toLocaleTimeString()}</p>
          </div>
          
          <h3 style="color: #1e293b; margin-top: 30px; margin-bottom: 10px;">Next Steps</h3>
          <ul style="color: #475569; line-height: 1.8;">
            <li>The employer will review your application shortly</li>
            <li>If shortlisted, you will receive an email notification</li>
            <li>Keep checking your email regularly for updates on your application status</li>
            <li>Make sure your profile is complete and up-to-date</li>
          </ul>
          
          <div style="background: #fef3c7; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #f59e0b;">
            <p style="margin: 0; color: #92400e;"><strong>💡 Tip:</strong> Enable email notifications to stay updated on all job-related activities and new opportunities matching your profile.</p>
          </div>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}/candidates-dashboard/applied-jobs"
               style="background: #22c55e; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
              View Your Applications
            </a>
          </div>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            If you have any questions, feel free to contact our support team.<br/>
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
    });
    console.log(`Application confirmation sent to ${candidateEmail}`);
  } catch (error) {
    console.error(
      `Failed to send application confirmation to ${candidateEmail}:`,
      error,
    );
  }
};

// Send job application status update email to candidate
const sendApplicationStatusUpdateEmail = async ({
  candidateEmail,
  candidateName,
  jobTitle,
  companyName,
  status,
}) => {
  try {
    if (!candidateEmail) throw new Error("Candidate email is missing");

    let statusColor = "#6366f1";
    let statusMessage = "";
    let nextSteps = "";

    if (status === "shortlisted") {
      statusColor = "#22c55e";
      statusMessage = "Congratulations! Your application has been shortlisted!";
      nextSteps =
        "<li>The employer will schedule an interview or next round soon</li><li>Check your email regularly for interview details</li><li>Prepare your profile and answers for potential interview questions</li>";
    } else if (status === "selected") {
      statusColor = "#22c55e";
      statusMessage = "Great news! You have been selected for this job role.";
      nextSteps =
        "<li>Open your Applied Jobs page and confirm whether you are joining this company</li><li>Review the offer details shared by the employer</li><li>Contact the employer or HR team for any clarifications</li>";
    } else if (status === "rejected") {
      statusColor = "#ef4444";
      statusMessage = "Thank you for applying";
      nextSteps =
        "<li>Don't be discouraged! This is part of the job search process</li><li>Continue applying to similar positions</li><li>Update your profile with new skills and experience</li><li>Explore other job opportunities on Coimbatore Jobs</li>";
    } else if (status === "reviewed") {
      statusColor = "#f59e0b";
      statusMessage = "Your application is under review";
      nextSteps =
        "<li>The employer is reviewing your application</li><li>You will receive an update soon</li><li>Check your email for further communication</li>";
    }

    await sendMail({
      from: `"Application Status Update" <${defaultFromAddress}>`,
      to: candidateEmail,
      subject: `Application Status Update - ${jobTitle} at ${companyName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: ${statusColor};">Application Status: ${status.charAt(0).toUpperCase() + status.slice(1)}</h2>
          
          <p>Dear ${candidateName},</p>
          <p>${statusMessage}</p>
          
          <div style="background: ${statusColor === "#ef4444" ? "#fef2f2" : statusColor === "#f59e0b" ? "#fefce8" : "#f0fdf4"}; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid ${statusColor};">
            <p style="margin: 5px 0;"><strong>Position:</strong> ${jobTitle}</p>
            <p style="margin: 5px 0;"><strong>Company:</strong> ${companyName}</p>
            <p style="margin: 5px 0;"><strong>Status Update Date:</strong> ${new Date().toLocaleDateString()} at ${new Date().toLocaleTimeString()}</p>
          </div>
          
          <h3 style="color: #1e293b; margin-top: 30px; margin-bottom: 10px;">Next Steps</h3>
          <ul style="color: #475569; line-height: 1.8;">
            ${nextSteps}
          </ul>
          
          <div style="text-align: center; margin: 30px 0;">
            <a href="${process.env.FRONTEND_URL}/candidates-dashboard/applied-jobs"
               style="background: ${statusColor}; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
              View Application Details
            </a>
          </div>
          
          <hr style="margin: 30px 0; border: none; border-top: 1px solid #e2e8f0;" />
          
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            Keep checking Coimbatore Jobs for more opportunities<br/>
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
    });
    console.log(`Application status update sent to ${candidateEmail}`);
  } catch (error) {
    console.error(
      `Failed to send application status update to ${candidateEmail}:`,
      error,
    );
  }
};

const sendJobAlertSetupConfirmationEmail = async ({
  recipient,
  name,
  roleLabel,
  locationLabel,
  industryLabel,
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");
    const selectedRows = [
      roleLabel
        ? `<p style="margin: 6px 0;"><strong>Role:</strong> ${roleLabel}</p>`
        : "",
      locationLabel
        ? `<p style="margin: 6px 0;"><strong>Location:</strong> ${locationLabel}</p>`
        : "",
      industryLabel
        ? `<p style="margin: 6px 0;"><strong>Industry:</strong> ${industryLabel}</p>`
        : "",
    ]
      .filter(Boolean)
      .join("");

    await sendMail({
      to: recipient,
      subject: "Job Alert Created Successfully",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #2563eb;">Job Alert is Active</h2>
          <p>Hello ${name || "Candidate"},</p>
          <p>Your job alert has been created. We will notify you instantly when matching jobs are posted.</p>
          ${
            selectedRows
              ? `<div style="background: #f8fafc; padding: 16px; border-radius: 8px; margin: 18px 0;">${selectedRows}</div>`
              : ""
          }
          <p>Thanks,<br><strong>Coimbatore Jobs Team</strong></p>
        </div>
      `,
    });
  } catch (error) {
    console.error(
      `Failed to send job alert setup email to ${recipient}:`,
      error,
    );
  }
};

// formatEmailValue operation.
const formatEmailValue = (value) => {
  if (Array.isArray(value)) return value.filter(Boolean).join(", ");
  return value || "-";
};

// formatEmailDate operation.
const formatEmailDate = (value) => {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

// Send job post confirmation email to employer
// const sendEmployerJobPostedEmail = async ({
//   recipient,
//   employerName,
//   jobTitle,
//   companyName,
//   dashboardLink,
//   jobDetailsLink,
//   postedByAdmin = false,
//   jobDetails = {},
// }) => {
const sendEmployerJobPostedEmail = async ({
  recipient,
  employerName,
  jobTitle,
  companyName,
  dashboardLink,
  jobDetailsLink,
  postedByAdmin = false,
  jobDetails = {},
  acceptUrl,
  denyUrl,
}) => {
  try {
    if (!recipient) throw new Error("Employer email is missing");
    const actionLink = postedByAdmin
      ? dashboardLink ||
        resolveFrontendBaseUrl("/employers-dashboard/manage-jobs")
      : jobDetailsLink || dashboardLink || resolveFrontendBaseUrl();
    const subjectPrefix = postedByAdmin
      ? "Action Required: Approve Job Posted for Your Company"
      : "Job Posted Successfully";
    const introText = postedByAdmin
      ? "Coimbatore Jobs Administration has created a job post for your company. Please check the job details in your Manage Jobs page and approve it to publish the job."
      : "Your new job has been posted successfully on Coimbatore Jobs.";
    const titleText = postedByAdmin
      ? "Please Approve This Job Post"
      : "Your Job Post is Live";
    const detailRows = [
      ["Job Title", jobTitle],
      ["Company", companyName],
      ["Job Type", jobDetails.jobType],
      ["Experience", jobDetails.experience],
      ["Salary", jobDetails.offeredSalary],
      ["Industry", jobDetails.industry],
      ["Functional Area", jobDetails.functionalArea],
      ["Role", jobDetails.role],
      ["Location", jobDetails.location],
      ["Open Positions", jobDetails.positions],
      ["Application Deadline", formatEmailDate(jobDetails.applicationDeadline)],
      [
        "Posted On",
        new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
      ],
    ]
      .filter(([, value]) => formatEmailValue(value) !== "-")
      .map(
        ([label, value]) => `
        <tr>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; color: #64748b; width: 42%;">${escapeHtml(label)}</td>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; color: #0f172a; font-weight: 600;">${escapeHtml(formatEmailValue(value))}</td>
        </tr>
      `,
      )
      .join("");

    // await sendMail({
    //   from: `"Coimbatore Jobs Administration" <${defaultFromAddress}>`,
    //   to: recipient,
    //   subject: `${subjectPrefix} - ${jobTitle}`,
    //   html: `
    //     <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; color: #1e293b; background: #ffffff;">
    //       <div style="background: #0f172a; color: #ffffff; padding: 24px 28px; border-radius: 14px 14px 0 0;">
    //         <h2 style="margin: 0; font-size: 24px; line-height: 1.3;">${escapeHtml(titleText)}</h2>
    //         <p style="margin: 8px 0 0; color: #cbd5e1;">Coimbatore Jobs</p>
    //       </div>
    //       <div style="border: 1px solid #e2e8f0; border-top: 0; padding: 26px; border-radius: 0 0 14px 14px;">
    //         <p style="margin-top: 0;">Dear ${escapeHtml(employerName || "Employer")},</p>
    //         <p>${escapeHtml(introText)}</p>
    //         <table style="width: 100%; border-collapse: collapse; margin: 22px 0; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden;">
    //           <tbody>
    //             ${detailRows}
    //           </tbody>
    //         </table>
    //         ${
    //           postedByAdmin
    //             ? `
    //   <p style="margin-top: 20px; line-height: 1.6;">
    //     Coimbatore Jobs Administration has posted this job
    //     for your company.

    //     Please review the job details and select your response.
    //   </p>

    //   <div style="
    //     display: flex;
    //     justify-content: center;
    //     gap: 14px;
    //     margin: 30px 0;
    //     text-align: center;
    //   ">

    //     <a
    //       href="${escapeHtml(acceptUrl || "")}"
    //       style="
    //         background: #16834b;
    //         color: #ffffff;
    //         padding: 14px 25px;
    //         text-decoration: none;
    //         border-radius: 6px;
    //         display: inline-block;
    //         font-weight: 700;
    //       "
    //     >
    //       ✓ Accept Job
    //     </a>

    //     <a
    //       href="${escapeHtml(denyUrl || "")}"
    //       style="
    //         background: #dc4444;
    //         color: #ffffff;
    //         padding: 14px 25px;
    //         text-decoration: none;
    //         border-radius: 6px;
    //         display: inline-block;
    //         font-weight: 700;
    //       "
    //     >
    //       ✕ Deny Job
    //     </a>

    //   </div>

    //   <p style="
    //     color: #64748b;
    //     font-size: 13px;
    //     text-align: center;
    //   ">
    //     This approval link expires in 48 hours.
    //   </p>
    // `
    //             : `
    //   <p>
    //     Please review the job details and let us know
    //     if any changes are required.
    //   </p>

    //   <div style="text-align: center; margin: 30px 0;">
    //     <a
    //       href="${escapeHtml(actionLink)}"
    //       style="
    //         background: #2563eb;
    //         color: white;
    //         padding: 13px 24px;
    //         text-decoration: none;
    //         border-radius: 6px;
    //         display: inline-block;
    //         font-weight: 700;
    //       "
    //     >
    //       View Job Details
    //     </a>
    //   </div>
    // `
    //         }
    //         <p style="margin-bottom: 0;">Regards,<br><strong>Coimbatore Jobs Administration</strong></p>
    //         <p style="color: #64748b; font-size: 12px; text-align: center; margin-top: 26px;">
    //           &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
    //         </p>
    //       </div>
    //     </div>
    //   `,
    // });
    await sendMail({
      from: `"Coimbatore Jobs Administration" <${defaultFromAddress}>`,
      to: recipient,
      subject: postedByAdmin
        ? `Action Required: Job Approval - ${jobTitle}`
        : `Job Posted Successfully - ${jobTitle}`,
      html: `
    <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1e293b;background:#ffffff;">

      <div style="background:#0f172a;color:#ffffff;padding:24px 28px;border-radius:14px 14px 0 0;">
        <h2 style="margin:0;font-size:24px;line-height:1.3;">
          ${escapeHtml(titleText)}
        </h2>
        <p style="margin:8px 0 0;color:#cbd5e1;">Coimbatore Jobs</p>
      </div>

      <div style="border:1px solid #e2e8f0;border-top:0;padding:26px;border-radius:0 0 14px 14px;">

        <p style="margin-top:0;">
          Dear ${escapeHtml(employerName || "Employer")},
        </p>

        <p>${escapeHtml(introText)}</p>

        ${
          postedByAdmin
            ? `
      <div style="
        background:#fff7ed;
        border:1px solid #fed7aa;
        border-left:4px solid #ea580c;
        padding:15px;
        border-radius:7px;
        margin:18px 0;
      ">
        <p style="margin:0 0 8px;font-weight:700;color:#9a3412;">
          Important: Please Check Your Email
        </p>

        <p style="margin:0;color:#7c2d12;line-height:1.6;">
          You will receive a separate acknowledgement email regarding
          this job approval request. Please check your inbox within
          24 hours after receiving this job approval email.
          If you cannot find the acknowledgement email in your inbox,
          please check your Spam or Junk folder.
        </p>
      </div>
    `
            : ""
        }

        <table style="width:100%;border-collapse:collapse;margin:22px 0;background:#f8fafc;border:1px solid #e2e8f0;">
          <tbody>
            ${detailRows}
          </tbody>
        </table>

        ${
          postedByAdmin
            ? `
              <p>
                Please review the job details and select whether your company accepts or declines this job post.
              </p>

              <table role="presentation" style="margin:26px auto;border-collapse:separate;">
                <tr>
                  <td style="padding-right:12px;">
                    <a href="${escapeHtml(acceptUrl || "#")}"
                       style="display:inline-block;background:#16834a;color:#ffffff;padding:14px 22px;text-decoration:none;border-radius:7px;font-weight:700;">
                      &#10003; Accept Job
                    </a>
                  </td>

                  <td style="padding-left:12px;">
                    <a href="${escapeHtml(denyUrl || "#")}"
                       style="display:inline-block;background:#dc3f3f;color:#ffffff;padding:14px 22px;text-decoration:none;border-radius:7px;font-weight:700;">
                      &#10005; Deny Job
                    </a>
                  </td>
                </tr>
              </table>

              <div style="background:#fff7ed;border:1px solid #fed7aa;padding:15px;border-radius:7px;margin-top:20px;">
                <p style="margin:0 0 7px;font-weight:700;color:#9a3412;">
                  Acknowledgement
                </p>
                <p style="margin:0;color:#7c2d12;line-height:1.6;">
                  Please respond to this job approval request within 24 hours.
                  If we do not receive your response within 24 hours,
                  our HR Admin or Super Admin team will review the job
                  and may manually publish it on behalf of your company.
                </p>
              </div>
            `
            : `
              <p>
                Please review the job details and let us know if any changes are required.
              </p>

              <div style="text-align:center;margin:30px 0;">
                <a href="${escapeHtml(actionLink)}"
                   style="background:#2563eb;color:white;padding:13px 24px;text-decoration:none;border-radius:6px;display:inline-block;font-weight:700;">
                  View Job Details
                </a>
              </div>
            `
        }

        <p style="margin-top:28px;margin-bottom:0;">
          Regards,<br>
          <strong>Coimbatore Jobs Administration</strong>
        </p>

        <p style="color:#64748b;font-size:12px;text-align:center;margin-top:26px;">
          &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro.
          All rights reserved.
        </p>

      </div>
    </div>
  `,
    });
    console.log(`Employer job-post confirmation sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send employer job-post confirmation to ${recipient}:`,
      error,
    );
  }
};

export const sendEmployerJobApprovalAcknowledgementEmail = async ({
  recipient,
  employerName,
  jobTitle,
  companyName,
  jobDetails = {},
}) => {
  try {
    if (!recipient) {
      throw new Error("Employer email is missing");
    }

    const detailRows = [
      ["Job Title", jobTitle],
      ["Company", companyName],
      ["Location", jobDetails.location],
      ["Open Positions", jobDetails.positions],
    ]
      .filter(([, value]) => formatEmailValue(value) !== "-")
      .map(
        ([label, value]) => `
          <tr>
            <td style="
              padding:11px 12px;
              border-bottom:1px solid #e2e8f0;
              color:#64748b;
              width:40%;
            ">
              ${escapeHtml(label)}
            </td>

            <td style="
              padding:11px 12px;
              border-bottom:1px solid #e2e8f0;
              color:#0f172a;
              font-weight:600;
            ">
              ${escapeHtml(formatEmailValue(value))}
            </td>
          </tr>
        `,
      )
      .join("");

    await sendMail({
      from: `"Coimbatore Jobs Administration" <${defaultFromAddress}>`,

      to: recipient,

      subject: `Acknowledgement: Job Approval Required Within 24 Hours - ${jobTitle}`,

      html: `
        <div style="
          font-family:Arial,sans-serif;
          max-width:640px;
          margin:0 auto;
          color:#1e293b;
          background:#ffffff;
        ">

          <div style="
            background:#0f172a;
            color:#ffffff;
            padding:24px 28px;
            border-radius:14px 14px 0 0;
          ">
            <h2 style="margin:0;font-size:23px;">
              Job Approval Acknowledgement
            </h2>

            <p style="margin:8px 0 0;color:#cbd5e1;">
              Coimbatore Jobs
            </p>
          </div>

          <div style="
            border:1px solid #e2e8f0;
            border-top:0;
            padding:26px;
            border-radius:0 0 14px 14px;
          ">

            <p style="margin-top:0;">
              Dear ${escapeHtml(employerName || "Employer")},
            </p>

            <p>
              This is an acknowledgement email regarding the job approval
              request sent to you by the Coimbatore Jobs Administration team.
            </p>

            <p>
              Please review the job details and submit your response
              by clicking the Accept Job or Deny Job button in the
              job approval email.
            </p>

            <table style="
              width:100%;
              border-collapse:collapse;
              margin:22px 0;
              background:#f8fafc;
            ">
              <tbody>
                ${detailRows}
              </tbody>
            </table>

            <div style="
              background:#fff7ed;
              border:1px solid #fed7aa;
              border-left:4px solid #ea580c;
              padding:18px;
              border-radius:7px;
              margin:22px 0;
            ">

              <h3 style="
                margin:0 0 10px;
                color:#9a3412;
                font-size:17px;
              ">
                Important: 24-Hour Response Deadline
              </h3>

              <p style="
                margin:0;
                color:#7c2d12;
                line-height:1.7;
              ">
                You are requested to respond to this job approval request
                within 24 hours of receiving the job approval email.

                If we do not receive your response within 24 hours,
                the HR Admin or Super Admin team will review the job
                and may manually publish it on behalf of your company.
              </p>

            </div>

            <p>
              If you have already submitted your response, please
              disregard this acknowledgement email.
            </p>

            <p style="margin-top:28px;">
              Regards,<br>
              <strong>Coimbatore Jobs Administration</strong>
            </p>

            <p style="
              color:#64748b;
              font-size:12px;
              text-align:center;
              margin-top:26px;
            ">
              &copy; ${new Date().getFullYear()}
              Coimbatore Jobs by Cispro. All rights reserved.
            </p>

          </div>
        </div>
      `,
    });

    console.log(`[JOB_APPROVAL_ACKNOWLEDGEMENT] Email sent to ${recipient}`);

    return true;
  } catch (error) {
    console.error(
      `[JOB_APPROVAL_ACKNOWLEDGEMENT] Failed for ${recipient}:`,
      error,
    );

    return false;
  }
};

export const sendEmployerJobApprovalResultEmail = async ({
  recipients = [],
  employerName,
  companyName,
  jobTitle,
  status,
}) => {
  const emailContent = {
    accepted: {
      subject: "Your Job Has Been Approved and Published",
      heading: "Job Approved Successfully",
      message:
        "You have accepted the job posted for your company. The job is now published and available to candidates.",
      color: "#16834a",
    },

    denied: {
      subject: "Job Approval Response Recorded",
      heading: "Job Rejected",
      message:
        "Your decision to reject this job posting has been recorded. The job will remain unpublished and cannot be edited or deleted.",
      color: "#dc3f3f",
    },

    admin_published: {
      subject: "Your Job Has Been Published",
      heading: "Job Published by Coimbatore Jobs Administration",
      message:
        "As no response was received within 24 hours, the HR Admin or Super Admin team has manually published this job on behalf of your company.",
      color: "#16834a",
    },
  };

  const content = emailContent[status];

  if (!content) {
    throw new Error("Invalid employer job approval result status");
  }

  const validRecipients = [
    ...new Set(
      recipients
        .map((email) =>
          String(email || "")
            .trim()
            .toLowerCase(),
        )
        .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)),
    ),
  ];

  if (!validRecipients.length) {
    throw new Error("Employer email recipients not found");
  }

  const safe = (value) => escapeHtml(String(value || "N/A"));

  await sendMail({
    from: `"Coimbatore Jobs Administration" <${defaultFromAddress}>`,

    to: validRecipients,

    subject: `${content.subject} - ${jobTitle}`,

    html: `
      <div style="
        font-family:Arial,sans-serif;
        max-width:640px;
        margin:0 auto;
        color:#1e293b;
      ">

        <div style="
          background:#0f172a;
          color:#ffffff;
          padding:24px;
        ">
          <h2 style="margin:0;">${safe(content.heading)}</h2>
          <p>Coimbatore Jobs</p>
        </div>

        <div style="border:1px solid #e2e8f0;padding:28px;">

          <p>Dear ${safe(employerName)},</p>

          <h3 style="color:${content.color};">
            ${safe(content.heading)}
          </h3>

          <p>${safe(content.message)}</p>

          <table style="width:100%;border-collapse:collapse;">
            <tr>
              <td style="padding:10px;">Company</td>
              <td style="padding:10px;font-weight:600;">
                ${safe(companyName)}
              </td>
            </tr>

            <tr>
              <td style="padding:10px;">Job Title</td>
              <td style="padding:10px;font-weight:600;">
                ${safe(jobTitle)}
              </td>
            </tr>

            <tr>
              <td style="padding:10px;">Status</td>
              <td style="
                padding:10px;
                color:${content.color};
                font-weight:700;
              ">
                ${safe(status)}
              </td>
            </tr>
          </table>

          <p style="margin-top:25px;">
            Regards,<br>
            <strong>Coimbatore Jobs Administration</strong>
          </p>

        </div>
      </div>
    `,
  });

  return true;
};

export const sendJobApprovalAdminNotificationEmail = async ({
  recipients = [],
  companyName,
  jobTitle,
  status,
  respondedAt,
}) => {
  const statusContent = {
    // accepted: {
    //   heading: "Employer Accepted the Job",
    //   message: "The employer has accepted the job approval request.",
    //   color: "#16834a",
    // },
    accepted: {
      heading: "Employer Accepted – Job Published",
      message:
        "The employer has accepted the job approval request. The job has now been published successfully and is available to candidates.",
      color: "#16834a",
    },
    // denied: {
    //   heading: "Employer Denied the Job",
    //   message:
    //     "The employer has denied the job approval request. The job will remain in Draft status.",
    //   color: "#dc3f3f",
    // },
    denied: {
      heading: "Employer Denied the Job",
      message:
        "The employer has denied this job posting. The job has been marked as Rejected and will not be published. Editing and deleting are disabled.",
      color: "#dc3f3f",
    },
    expired: {
      heading: "24-Hour Approval Period Completed",
      message:
        "The employer has not responded within 24 hours. Please review the job in Manage Jobs and publish it if appropriate.",
      color: "#b45309",
    },
    admin_published: {
      heading: "Job Manually Published by Admin",
      message:
        "The job has been manually published by HR Admin or Super Admin after the employer did not respond within 24 hours.",
      color: "#16834a",
    },
  };

  const content = statusContent[status];

  if (!content) {
    throw new Error("Invalid job approval notification status");
  }

  const validRecipients = [
    ...new Set(
      recipients
        .map((email) =>
          String(email || "")
            .trim()
            .toLowerCase(),
        )
        .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)),
    ),
  ];

  if (!validRecipients.length) {
    throw new Error("Admin notification recipients not found");
  }

  const safe = (value) => escapeHtml(String(value || "N/A"));

  await sendMail({
    from: `"Coimbatore Jobs Administration" <${defaultFromAddress}>`,

    to: validRecipients,

    subject: `${content.heading} - ${jobTitle}`,

    html: `
      <div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;color:#1e293b;">

        <div style="background:#0f172a;color:white;padding:24px;">
          <h2 style="margin:0;">Job Approval Notification</h2>
          <p style="margin:8px 0 0;color:#cbd5e1;">Coimbatore Jobs</p>
        </div>

        <div style="border:1px solid #e2e8f0;padding:26px;">

          <h2 style="color:${content.color};">
            ${safe(content.heading)}
          </h2>

          <p>${safe(content.message)}</p>

          <table style="width:100%;border-collapse:collapse;background:#f8fafc;">
            <tr>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">
                Company Name
              </td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-weight:600;">
                ${safe(companyName)}
              </td>
            </tr>

            <tr>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">
                Job Role
              </td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-weight:600;">
                ${safe(jobTitle)}
              </td>
            </tr>

            <tr>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;">
                Status
              </td>
              <td style="padding:12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:${content.color};">
                ${safe(content.heading)}
              </td>
            </tr>

            <tr>
              <td style="padding:12px;">Date & Time</td>
              <td style="padding:12px;">
                ${safe(
                  respondedAt
                    ? new Date(respondedAt).toLocaleString("en-IN", {
                        timeZone: "Asia/Kolkata",
                      })
                    : new Date().toLocaleString("en-IN", {
                        timeZone: "Asia/Kolkata",
                      }),
                )}
              </td>
            </tr>
          </table>

          <p style="margin-top:25px;">
            Please log in to your respective admin dashboard to review this job.
          </p>

          <p style="margin-top:25px;">
            Regards,<br>
            <strong>Coimbatore Jobs Administration</strong>
          </p>

        </div>
      </div>
    `,
  });

  return true;
};

const sendJobApprovalExpiredEmail = async ({
  recipient,
  employerName,
  companyName,
  jobTitle,
}) => {
  try {
    if (!recipient) {
      throw new Error("Employer email is missing");
    }

    await sendMail({
      from: `"Coimbatore Jobs Administration" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Job Approval Deadline Expired - ${jobTitle}`,

      html: `
        <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1e293b;">

          <div style="background:#0f172a;color:#ffffff;padding:24px;border-radius:12px 12px 0 0;">
            <h2 style="margin:0;">Job Approval Deadline Expired</h2>
            <p style="margin:8px 0 0;color:#cbd5e1;">Coimbatore Jobs</p>
          </div>

          <div style="border:1px solid #e2e8f0;padding:28px;border-radius:0 0 12px 12px;">

            <p>Dear ${escapeHtml(employerName || "Employer")},</p>

            <p>
              The 24-hour response period for the following job approval request has expired.
            </p>

            <p>
              <strong>Job Title:</strong> ${escapeHtml(jobTitle)}<br>
              <strong>Company:</strong> ${escapeHtml(companyName)}
            </p>

            <p>
              The 24-hour response period has ended.
              We have not received your approval or denial.
            </p>

            <p>
              Your job has not been published yet.
              It is now awaiting manual review by our HR Admin
              or Super Admin team.
              Our administration team will decide whether to
              publish this job on behalf of your company.
            </p>

            <p>
              Our HR Admin or Super Admin team will review
              the job and decide whether to publish it.
            </p>

            <p style="margin-top:28px;">
              Regards,<br>
              <strong>Coimbatore Jobs Administration</strong>
            </p>

            <p style="color:#64748b;font-size:12px;text-align:center;margin-top:25px;">
              &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro.
              All rights reserved.
            </p>

          </div>
        </div>
      `,
    });

    console.log(
      `[JOB_APPROVAL_EXPIRED_EMAIL] Sent to ${recipient} for ${jobTitle}`,
    );
  } catch (error) {
    console.error(
      `[JOB_APPROVAL_EXPIRED_EMAIL] Failed for ${recipient}:`,
      error.message,
    );
    throw error;
  }
};

const sendDemandCandidateStatusEmail = async ({
  recipient,
  employerName,
  companyName,
  roleTitle,
  statusLabel = "Updated",
  previousStatusLabel = "",
  dashboardLink,
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");

    await sendMail({
      from: `"Candidate Demand Update" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Candidate enquiry status updated - ${roleTitle}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b;">
          <h2 style="color: #2563eb;">Candidate Enquiry Updated</h2>
          <p>Dear ${employerName || "Employer"},</p>
          <p>Your candidate demand enquiry for <strong>${roleTitle}</strong> has been updated by our admin team.</p>
          <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #2563eb;">
            <p style="margin: 5px 0;"><strong>Company:</strong> ${companyName || "-"}</p>
            <p style="margin: 5px 0;"><strong>Requested role:</strong> ${roleTitle}</p>
            ${previousStatusLabel ? `<p style="margin: 5px 0;"><strong>Previous status:</strong> ${previousStatusLabel}</p>` : ""}
            <p style="margin: 5px 0;"><strong>Current status:</strong> ${statusLabel}</p>
          </div>
          <p>Please log in to your employer dashboard to view your enquiry details and current status.</p>
          <div style="text-align: center; margin: 30px 0;">
            <a href="${dashboardLink}"
               style="background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
              View Enquiry Updates
            </a>
          </div>
          <p style="color: #64748b; font-size: 12px; text-align: center;">
            &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
          </p>
        </div>
      `,
      cc: [process.env.MAIL_SUPPORT].filter(Boolean),
    });
    console.log(`Candidate demand update sent to ${recipient}`);
  } catch (error) {
    console.error(
      `Failed to send candidate demand update to ${recipient}:`,
      error,
    );
  }
};

// formatReceiptCurrency operation.
const formatReceiptCurrency = (amount = 0, currency = "INR") =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(Number(amount || 0));

const sendPlanReceiptEmail = async ({
  recipient,
  employerName,
  planName,
  amount = 0,
  currency = "INR",
  receipt,
  paymentId,
  activatedAt,
  expiresAt,
  paymentMode,
  billingDetails = {},
  accountEmail = "",
  attachments = [],
}) => {
  try {
    if (!recipient) throw new Error("Recipient email is missing");

    const activatedDate = activatedAt
      ? new Date(activatedAt).toLocaleString("en-IN", {
          timeZone: "Asia/Kolkata",
        })
      : new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    const expiryDate = expiresAt
      ? new Date(expiresAt).toLocaleDateString("en-IN", {
          timeZone: "Asia/Kolkata",
        })
      : "No expiry";

    await sendMail({
      from: `"Coimbatore Jobs Receipts" <${defaultFromAddress}>`,
      to: recipient,
      subject: `Payment Receipt - ${planName}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; color: #1f2937;">
          <div style="background: #6b3f2a; color: #ffffff; padding: 22px 26px; border-radius: 14px 14px 0 0;">
            <h2 style="margin: 0; font-size: 24px;">Coimbatore Jobs Receipt</h2>
            <p style="margin: 8px 0 0; color: #f6d7bd;">Your employer plan has been activated successfully.</p>
          </div>
          <div style="border: 1px solid #eadfd2; border-top: 0; padding: 26px; border-radius: 0 0 14px 14px;">
            <p>Dear ${employerName || "Employer"},</p>
            <p>Thank you for choosing the <strong>${planName}</strong> plan.</p>
            <table style="width: 100%; border-collapse: collapse; margin: 22px 0;">
              <tbody>
                ${
                  billingDetails?.companyName
                    ? `
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Company</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${escapeHtml(billingDetails.companyName)}</td>
                </tr>
                `
                    : ""
                }
                ${
                  billingDetails?.email
                    ? `
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Billing Email</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${escapeHtml(billingDetails.email)}</td>
                </tr>
                `
                    : ""
                }
                ${
                  accountEmail
                    ? `
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Account Email</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${escapeHtml(accountEmail)}</td>
                </tr>
                `
                    : ""
                }
                ${
                  billingDetails?.phone
                    ? `
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Phone</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${escapeHtml(billingDetails.phone)}</td>
                </tr>
                `
                    : ""
                }
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Receipt No</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${receipt || "-"}</td>
                </tr>
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Plan</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${planName}</td>
                </tr>
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Amount</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${formatReceiptCurrency(amount, currency)}</td>
                </tr>
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Payment ID</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${paymentId || (Number(amount) > 0 ? "-" : "Free activation")}</td>
                </tr>
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Activated On</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${activatedDate}</td>
                </tr>
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Valid Till</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${expiryDate}</td>
                </tr>
                <tr>
                  <td style="padding: 12px; border: 1px solid #f0e7dc; background: #fffaf4;"><strong>Mode</strong></td>
                  <td style="padding: 12px; border: 1px solid #f0e7dc;">${paymentMode || "Online"}</td>
                </tr>
              </tbody>
            </table>
            <p style="color: #64748b; font-size: 13px;">This is an automatically generated receipt from Coimbatore Jobs.</p>
            <p style="color: #64748b; font-size: 12px; text-align: center; margin-top: 26px;">
              &copy; ${new Date().getFullYear()} Coimbatore Jobs by Cispro. All rights reserved.
            </p>
          </div>
        </div>
      `,
      attachments,
    });
    console.log(`Plan receipt email sent to ${recipient}`);
    return true;
  } catch (error) {
    console.error(`Failed to send plan receipt email to ${recipient}:`, error);
    return false;
  }
};

// export {
//   sendJobAlertEmail,
//   sendJobAlertSetupConfirmationEmail,
//   sendResumeAlertEmail,
//   sendPasswordResetEmail,
//   sendLoginOtpEmail,
//   sendWelcomeEmail,
//   sendSuperadminAlertEmail,
//   sendUserStatusUpdateEmail,
//   sendPasswordResetSuccessEmail,
//   sendAdminPasswordResetEmail,
//   sendProfileDeletionEmail,
//   sendCandidateAccountDeletedAlertEmail,
//   sendCompanyProfileStatusEmail,
//   sendCandidateProfileStatusEmail,
//   sendJobApplicationNotificationEmail,
//   sendEmployerApplicantsReleasedEmail,
//   sendCandidateApplicationConfirmationEmail,
//   sendApplicationStatusUpdateEmail,
//   sendEmployerJobPostedEmail,
//   sendDemandCandidateStatusEmail,
//   sendPlanReceiptEmail,
// };
export {
  sendJobAlertEmail,
  sendJobAlertSetupConfirmationEmail,
  sendResumeAlertEmail,
  sendPasswordResetEmail,
  sendEmployerAccessInvitationEmail,
  sendLoginOtpEmail,
  sendWelcomeEmail,
  sendSuperadminAlertEmail,
  sendUserStatusUpdateEmail,
  sendPasswordResetSuccessEmail,
  sendAdminPasswordResetEmail,
  sendProfileDeletionEmail,
  sendCandidateAccountDeletedAlertEmail,
  sendCompanyProfileStatusEmail,
  sendCandidateProfileStatusEmail,
  sendJobApplicationNotificationEmail,
  sendEmployerApplicantsReleasedEmail,
  sendCandidateApplicationConfirmationEmail,
  sendApplicationStatusUpdateEmail,
  sendEmployerJobPostedEmail,
  sendDemandCandidateStatusEmail,
  sendPlanReceiptEmail,
  sendJobApprovalExpiredEmail,
};
