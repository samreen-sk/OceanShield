const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const env = require("../config/env");
const { errorResponse } = require("../utils/apiResponse");

const uploadDir = path.resolve(__dirname, "../../uploads");
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_MIME_TYPES = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm"
};

/**
 * Inspect file magic bytes to verify genuine file format (prevents spoofed MIME/extensions)
 * @param {string} filePath Absolute path on disk
 * @param {string} mimeType Declared MIME type
 * @returns {boolean}
 */
const hasValidMagicBytes = (filePath, mimeType) => {
  try {
    const fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buffer, 0, 16, 0);
    fs.closeSync(fd);

    if (bytesRead < 4) return false;

    if (mimeType === "image/jpeg" || mimeType === "image/jpg") {
      return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }

    if (mimeType === "image/png") {
      return (
        bytesRead >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    }

    if (mimeType === "image/webp") {
      return (
        bytesRead >= 12 &&
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP"
      );
    }

    if (mimeType === "video/mp4") {
      return bytesRead >= 8 && buffer.toString("ascii", 4, 8) === "ftyp";
    }

    if (mimeType === "video/webm") {
      return (
        buffer[0] === 0x1a &&
        buffer[1] === 0x45 &&
        buffer[2] === 0xdf &&
        buffer[3] === 0xa3
      );
    }

    return false;
  } catch (error) {
    return false;
  }
};

/**
 * Remove uploaded files from disk (used for orphan cleanup on validation/DB failure)
 * @param {Array} files req.files array
 */
const cleanupUploadedFiles = (files = []) => {
  if (!Array.isArray(files)) return;
  for (const file of files) {
    if (file && file.path && fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch (err) {
        console.warn(`[Upload Cleanup] Could not delete ${file.path}: ${err.message}`);
      }
    }
  }
};

/**
 * Remove a stored filename safely from uploads/ (prevents path traversal)
 */
const removeStoredFile = (filename) => {
  if (!filename || typeof filename !== "string") return;
  const safeBase = path.basename(filename);
  const fullPath = path.join(uploadDir, safeBase);
  if (fs.existsSync(fullPath)) {
    try {
      fs.unlinkSync(fullPath);
    } catch (err) {
      console.warn(`[Upload Cleanup] Could not delete ${safeBase}: ${err.message}`);
    }
  }
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const randomHex = crypto.randomBytes(16).toString("hex");
    const extension = ALLOWED_MIME_TYPES[file.mimetype] || ".bin";
    const safeExtension = extension.replace(/[^a-z0-9.]/gi, "");
    cb(null, `${Date.now()}-${randomHex}${safeExtension}`);
  }
});

const fileFilter = (req, file, cb) => {
  if (ALLOWED_MIME_TYPES[file.mimetype]) {
    cb(null, true);
  } else {
    const error = new Error(
      `Unsupported file type '${file.mimetype}'. Allowed formats: JPEG, PNG, WEBP, MP4, WEBM`
    );
    error.statusCode = 400;
    cb(error, false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: env.UPLOAD_MAX_SIZE_MB * 1024 * 1024,
    files: 5
  }
});

/**
 * Middleware to verify magic bytes of all uploaded files after Multer writes them.
 * Cleans up all uploaded files if any file fails signature verification.
 */
const validateUploadedSignatures = (req, res, next) => {
  if (!req.files || req.files.length === 0) {
    return next();
  }

  for (const file of req.files) {
    if (!hasValidMagicBytes(file.path, file.mimetype)) {
      cleanupUploadedFiles(req.files);
      return errorResponse(
        res,
        `File signature mismatch for '${file.originalname}'. Uploaded content does not match declared type '${file.mimetype}'.`,
        400
      );
    }
  }

  next();
};

const getFileUrl = (req, filename) => {
  return `${req.protocol}://${req.get("host")}/uploads/${filename}`;
};

module.exports = {
  upload,
  uploadDir,
  getFileUrl,
  hasValidMagicBytes,
  validateUploadedSignatures,
  cleanupUploadedFiles,
  removeStoredFile
};
