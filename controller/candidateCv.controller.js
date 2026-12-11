// controller/candidateCv.controller.js
import CandidateCv from "../models/candidateCv.model.js";
import { BadRequestError, NotFoundError } from "../utils/errors.js";
import path from "path";
import fs from "fs";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import mongoose from "mongoose";
import { pipeline } from "node:stream/promises";
import { s3 } from "../config/aws-s3.js";
import { getPrivateFileUrl } from "../utils/s3SignedUrl.js";

const candidateCvController = {};

// candidateCvController downloadCv operation handler.
candidateCvController.downloadCv = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id))
      throw new BadRequestError("Invalid CV");
    const cv = await CandidateCv.findOne({
      _id: req.params.id,
      candidate: req.user.id,
    });
    if (!cv) throw new NotFoundError("CV not found or not yours");
    const key = await resolveExistingCvKey(cv.file);
    if (!key) throw new NotFoundError("CV file not found in storage");
    const file = await s3.send(
      new GetObjectCommand({ Bucket: process.env.AWS_S3_BUCKET, Key: key }),
    );
    if (!file.Body) throw new NotFoundError("CV file unavailable");
    const filename = (cv.originalName || path.posix.basename(key)).replace(
      /[^a-zA-Z0-9._-]/g,
      "_",
    );
    res.setHeader(
      "Content-Type",
      file.ContentType || "application/octet-stream",
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (file.ContentLength != null)
      res.setHeader("Content-Length", file.ContentLength);
    await pipeline(file.Body, res);
  } catch (error) {
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    next(error);
  }
};

// buildCvKeyCandidates operation.
const buildCvKeyCandidates = (fileValue) => {
  if (!fileValue || typeof fileValue !== "string") return [];

  let key = fileValue.trim();
  if (key.startsWith("https://") && key.includes(".amazonaws.com/")) {
    key = key.split(".amazonaws.com/")[1] || "";
  }

  if (!key) return [];

  const normalized = key.replace(/^\/+/, "");
  const possible = new Set([key, normalized]);
  return [...possible].filter(Boolean);
};

// resolveExistingCvKey operation.
const resolveExistingCvKey = async (fileValue) => {
  const candidates = buildCvKeyCandidates(fileValue);
  for (const key of candidates) {
    try {
      await s3.send(
        new HeadObjectCommand({
          Bucket: process.env.AWS_S3_BUCKET,
          Key: key,
        }),
      );
      return key;
    } catch (_) {
      // try next candidate
    }
  }
  return null;
};

/**
 * Uploads a raw CV file (PDF/DOC/DOCX) for the authenticated candidate.
 * @route POST /api/v1/candidate-dashboard/cvs/upload
 * @access Private (Candidate only)
 * @param {Object} req - Request object (expects single file field 'cv')
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// candidateCvController uploadCv operation handler.
candidateCvController.uploadCv = async (req, res, next) => {
  try {
    if (!req.file) {
      throw new BadRequestError("No file uploaded");
    }

    const candidateId = req.user.id;

    const newCv = new CandidateCv({
      candidate: candidateId,
      file: req.file.location || req.file.key, // S3 URL (or key fallback)
      originalName: req.file.originalname,
    });

    await newCv.save();

    return res.status(201).json({
      success: true,
      message: "CV uploaded successfully",
      cv: newCv,
    });
  } catch (error) {
    // Cleanup uploaded file on error
    if (req.file) {
      const filePath = path.join(
        process.cwd(),
        "public",
        `/uploads/candidate/${req.file.filename}`,
      );
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    next(error);
  }
};

/**
 * Lists all uploaded CVs for the authenticated candidate.
 * @route GET /api/v1/candidate-dashboard/cvs/list
 * @access Private (Candidate only)
 * @param {Object} req - Request object
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// candidateCvController listCvs operation handler.
candidateCvController.listCvs = async (req, res, next) => {
  try {
    const candidateId = req.user.id;

    const cvs = await CandidateCv.find({ candidate: candidateId })
      .select("-__v")
      .sort({ uploadedAt: -1 });

    const cvsWithUrls = await Promise.all(
      cvs.map(async (cv) => {
        const plain = cv.toObject();
        const key = await resolveExistingCvKey(plain.file);
        if (!key) {
          return { ...plain, signedUrl: plain.file || "" };
        }
        const signedUrl = await getPrivateFileUrl(key);
        return { ...plain, signedUrl };
      }),
    );

    return res.status(200).json({
      success: true,
      cvs: cvsWithUrls,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Deletes an uploaded CV for the authenticated candidate.
 * @route DELETE /api/v1/candidate-dashboard/cvs/delete/:id
 * @access Private (Candidate only)
 * @param {Object} req - Request object
 * @param {Object} res - Response object
 * @param {Function} next - Next middleware function
 */
// candidateCvController deleteCv operation handler.
candidateCvController.deleteCv = async (req, res, next) => {
  try {
    const candidateId = req.user.id;
    const cvId = req.params.id;

    const cv = await CandidateCv.findById(cvId);
    if (!cv || cv.candidate.toString() !== candidateId.toString()) {
      throw new NotFoundError("CV not found or not yours");
    }

    // File deletion handled by post('deleteOne') hook in model
    await cv.deleteOne();

    return res.status(200).json({
      success: true,
      message: "CV deleted successfully",
    });
  } catch (error) {
    next(error);
  }
};

export default candidateCvController;
