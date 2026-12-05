import multer from "multer";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import cloudinary from "../config/cloudinary.js";

const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/gif",
]);

const createBlogImageUploader = ({ folder, maxSizeMB }) => {
  const storage = new CloudinaryStorage({
    cloudinary,
    params: async (_req, file) => {
      const cleanName = (file.originalname || "blog-image")
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .substring(0, 80);
      const nameWithoutExt =
        cleanName.substring(0, cleanName.lastIndexOf(".")) || cleanName;

      return {
        folder,
        resource_type: "image",
        public_id: `${nameWithoutExt}-${Date.now()}`,
      };
    },
  });

  const fileFilter = (_req, file, cb) => {
    if (!ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
      const err = new Error(
        "Invalid file type. Only JPG, PNG, WEBP, AVIF, and GIF images are allowed.",
      );
      err.statusCode = 400;
      return cb(err, false);
    }
    cb(null, true);
  };

  const uploader = multer({
    storage,
    limits: { fileSize: maxSizeMB * 1024 * 1024 },
    fileFilter,
  }).single("image");

  return (req, res, next) => {
    uploader(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          success: false,
          message: `Image file size must be less than ${maxSizeMB}MB.`,
        });
      }
      return res.status(err.statusCode || 400).json({
        success: false,
        message: err.message || "Failed to upload image.",
      });
    });
  };
};

// Blog thumbnail uploader (strict 2MB limit)
export const uploadBlogThumbnail = createBlogImageUploader({
  folder: "blogs",
  maxSizeMB: 2,
});

// Quill inline content image uploader (5MB limit)
export const uploadBlogInlineImageMiddleware = createBlogImageUploader({
  folder: "blogs/content",
  maxSizeMB: 5,
});
