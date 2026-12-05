import express from "express";
import {
  createBlog,
  deleteABlog,
  getAllBlogs,
  getBlog,
  getDashboardBlog,
  getDashboardBlogs,
  getLatestBlogs,
  toggleBlogVisibility,
  updateBlog,
  uploadBlogInlineImage,
} from "../controllers/blogController.js";
import { verifyPermission } from "../middleware/verifyPermission.js";
import {
  uploadBlogInlineImageMiddleware,
  uploadBlogThumbnail,
} from "../middleware/uploadBlogImage.js";

const router = express.Router();

// Public read routes (only return visible blogs)
router.get("/allBlogs", getAllBlogs);
router.get("/latestBlogs", getLatestBlogs);
router.get("/getBlog/:slug", getBlog);

// Protected dashboard routes (Admin or Member with 'blogs' permission)
router.get("/dashboard", verifyPermission("blogs"), getDashboardBlogs);
router.get("/dashboard/:slug", verifyPermission("blogs"), getDashboardBlog);
router.post(
  "/upload-image",
  verifyPermission("blogs"),
  uploadBlogInlineImageMiddleware,
  uploadBlogInlineImage,
);
router.post("/", verifyPermission("blogs"), uploadBlogThumbnail, createBlog);
router.patch(
  "/:id/visibility",
  verifyPermission("blogs"),
  toggleBlogVisibility,
);
router.put("/:id", verifyPermission("blogs"), uploadBlogThumbnail, updateBlog);
router.delete("/:id", verifyPermission("blogs"), deleteABlog);

export default router;
