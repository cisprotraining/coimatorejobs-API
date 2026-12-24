import mongoose from "mongoose";

import "../config/env.js";

import connectToDatabase from "../database/mongodb.js";

import { sweepExpiredJobApprovals } from "../utils/jobApprovalExpirySweep.js";

const main = async () => {
  await connectToDatabase();

  const summary = await sweepExpiredJobApprovals();

  console.log("Job approval expiry sweep completed.");
  console.log(summary);

  await mongoose.disconnect();
};

main().catch(async (error) => {
  console.error("Job approval expiry sweep failed:", error);

  try {
    await mongoose.disconnect();
  } catch {
    // Ignore disconnect errors during shutdown.
  }

  process.exitCode = 1;
});
