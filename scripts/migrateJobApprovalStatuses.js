import connectToDatabase from "../database/mongodb.js";
import JobPost from "../models/jobs.model.js";

const migrate = async () => {
  try {
    await connectToDatabase();

    const pendingResult = await JobPost.updateMany(
      {
        status: "Draft",
        jobApprovalStatus: "pending",
      },
      {
        $set: {
          status: "Pending",
        },
      },
    );

    const rejectedResult = await JobPost.updateMany(
      {
        status: "Draft",
        jobApprovalStatus: "ignored",
      },
      {
        $set: {
          status: "Rejected",
        },
      },
    );

    console.log("Job approval migration completed.");

    console.log("Pending jobs updated:", pendingResult.modifiedCount);

    console.log("Rejected jobs updated:", rejectedResult.modifiedCount);
  } catch (error) {
    console.error("Job approval migration failed:", error);
    process.exitCode = 1;
  } finally {
    process.exit();
  }
};

migrate();
