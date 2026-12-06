import { ObjectId } from "mongodb";
import client from "../config/db.js";
import cloudinary from "../config/cloudinary.js";
import { imageOptimizer } from "../utils/imageOptimizer.js";
import {
  escapeRegex,
  isRichTextEmpty,
  normalizeSlug,
  sanitizeBlogHtml,
} from "../utils/blogHelpers.js";

const blogCollection = client.db("nexoro").collection("Blogs");
const categoryCollection = client.db("nexoro").collection("Categories");

const safeDestroyCloudinary = async (publicId) => {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId);
  } catch (err) {
    console.error("Cloudinary cleanup error:", err.message || err);
  }
};

const parseVisibility = (value) => {
  if (typeof value === "boolean") return value;
  return String(value).toLowerCase() === "true";
};

// Shared paginated blog list query (used by both public and dashboard routes)
const queryPaginatedBlogs = async ({
  page = 1,
  limit = 8,
  visibilityFilter = null, // null = all, true = visible only, false = hidden only
  category = "",
  search = "",
}) => {
  const safePage = Math.max(parseInt(page, 10) || 1, 1);
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 8, 1), 24);
  const skip = (safePage - 1) * safeLimit;

  const matchStage = {};

  if (visibilityFilter === true) {
    matchStage.visibility = true;
  } else if (visibilityFilter === false) {
    matchStage.visibility = { $ne: true };
  }

  if (category && ObjectId.isValid(category)) {
    matchStage.categoryId = new ObjectId(category);
  }

  const trimmedSearch = typeof search === "string" ? search.trim() : "";
  if (trimmedSearch) {
    const regex = new RegExp(escapeRegex(trimmedSearch), "i");
    matchStage.$or = [
      { title: regex },
      { description: regex },
      { author: regex },
      { slug: regex },
    ];
  }

  const totalBlogs = await blogCollection.countDocuments(matchStage);

  const blogs = await blogCollection
    .aggregate([
      { $match: matchStage },
      { $sort: { added: -1 } },
      { $skip: skip },
      { $limit: safeLimit },
      {
        $lookup: {
          from: "Categories",
          localField: "categoryId",
          foreignField: "_id",
          as: "category",
        },
      },
      {
        $unwind: {
          path: "$category",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $project: {
          content: 0,
        },
      },
    ])
    .toArray();

  const optimizedBlogs = blogs.map((blog) => ({
    ...blog,
    visibility:
      typeof blog.visibility === "boolean"
        ? blog.visibility
        : Boolean(blog.visible),
    category: blog.category || { category: "Uncategorized", slug: "uncategorized" },
    image: imageOptimizer(blog.image, 800, 450),
  }));

  const totalPages = Math.ceil(totalBlogs / safeLimit);

  return {
    blogs: optimizedBlogs,
    totalBlogs,
    totalPages,
    currentPage: safePage,
    hasNext: safePage * safeLimit < totalBlogs,
    hasPrev: safePage > 1,
    start: totalBlogs === 0 ? 0 : skip + 1,
    end: Math.min(skip + safeLimit, totalBlogs),
  };
};

// Create a new blog post (Protected: blogs permission)
export const createBlog = async (req, res) => {
  const uploadedPublicId = req.file?.filename;

  try {
    const {
      title,
      slug: customSlug,
      content,
      category,
      description,
      visibility,
    } = req.body;

    if (!title?.trim()) {
      await safeDestroyCloudinary(uploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Blog title is required." });
    }

    if (!description?.trim()) {
      await safeDestroyCloudinary(uploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Short description is required." });
    }

    if (isRichTextEmpty(content)) {
      await safeDestroyCloudinary(uploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Blog content cannot be empty." });
    }

    if (!category || !ObjectId.isValid(category)) {
      await safeDestroyCloudinary(uploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Valid category is required." });
    }

    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "Blog thumbnail image is required." });
    }

    const categoryId = new ObjectId(category);
    const categoryDoc = await categoryCollection.findOne({ _id: categoryId });
    if (!categoryDoc) {
      await safeDestroyCloudinary(uploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Selected category does not exist." });
    }

    const slug =
      normalizeSlug(customSlug?.trim() || title) || `blog-${Date.now()}`;
    const visible = parseVisibility(visibility);
    const sanitizedContent = sanitizeBlogHtml(content);

    // Lock author to authenticated user's profile name
    const author =
      req.mongoUser?.name?.trim() ||
      req.user?.name?.trim() ||
      req.body.author?.trim() ||
      "Nexoro Team";

    const added = new Date();

    const insertResult = await blogCollection.insertOne({
      title: title.trim(),
      slug,
      content: sanitizedContent,
      author,
      categoryId,
      description: description.trim(),
      visibility: visible,
      image: req.file.path,
      public_id: req.file.filename,
      added,
    });

    return res.status(201).json({
      success: true,
      message: "Blog posted successfully",
      blogId: insertResult.insertedId,
      slug,
    });
  } catch (error) {
    await safeDestroyCloudinary(uploadedPublicId);
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: "A blog post with this slug already exists.",
      });
    }
    console.error("Create Blog error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to create blog post." });
  }
};

// Public: Get published blogs only
export const getAllBlogs = async (req, res) => {
  try {
    const result = await queryPaginatedBlogs({
      page: req.query.page,
      limit: req.query.limit || 8,
      visibilityFilter: true,
      category: req.query.category,
      search: req.query.search,
    });
    return res.status(200).json(result);
  } catch (error) {
    console.error("Get All Blogs error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch blogs." });
  }
};

// Dashboard (Protected): Get all blogs with search, category & visibility filters
export const getDashboardBlogs = async (req, res) => {
  try {
    const visibilityParam = String(req.query.visibility || "all").toLowerCase();
    let visibilityFilter = null;
    if (visibilityParam === "visible" || visibilityParam === "true") {
      visibilityFilter = true;
    } else if (visibilityParam === "hidden" || visibilityParam === "false") {
      visibilityFilter = false;
    }

    const result = await queryPaginatedBlogs({
      page: req.query.page,
      limit: req.query.limit || 8,
      visibilityFilter,
      category: req.query.category,
      search: req.query.search,
    });
    return res.status(200).json(result);
  } catch (error) {
    console.error("Get Dashboard Blogs error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch dashboard blogs." });
  }
};

// Shared single-blog lookup
const findSingleBlogBySlug = async (slug, requireVisible) => {
  const match = requireVisible ? { slug, visibility: true } : { slug };
  const result = await blogCollection
    .aggregate([
      { $match: match },
      {
        $lookup: {
          from: "Categories",
          localField: "categoryId",
          foreignField: "_id",
          as: "categoryDoc",
        },
      },
      {
        $unwind: {
          path: "$categoryDoc",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          category: { $ifNull: ["$categoryDoc.category", "Uncategorized"] },
          categorySlug: { $ifNull: ["$categoryDoc.slug", null] },
        },
      },
      {
        $project: {
          categoryDoc: 0,
        },
      },
    ])
    .toArray();

  if (!result.length) return null;

  const doc = result[0];
  return {
    ...doc,
    image: requireVisible ? imageOptimizer(doc.image, 1280, 720) : doc.image,
    visibility:
      typeof doc.visibility === "boolean" ? doc.visibility : Boolean(doc.visible),
  };
};

// Public: Get a single visible blog by slug
export const getBlog = async (req, res) => {
  try {
    const slug = req.params.slug;
    const blog = await findSingleBlogBySlug(slug, true);
    if (!blog) {
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    }
    return res.status(200).json(blog);
  } catch (error) {
    console.error("Get Blog error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
};

// Dashboard (Protected): Get any blog by slug (visible or hidden) for editing
export const getDashboardBlog = async (req, res) => {
  try {
    const slug = req.params.slug;
    const blog = await findSingleBlogBySlug(slug, false);
    if (!blog) {
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    }
    return res.status(200).json(blog);
  } catch (error) {
    console.error("Get Dashboard Blog error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
};

// Public: Get latest visible blogs (optionally excluding current slug)
export const getLatestBlogs = async (req, res) => {
  try {
    const excludeSlug =
      typeof req.query.exclude === "string" ? req.query.exclude.trim() : "";
    const parsedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(Math.max(parsedLimit, 1), 12)
      : 6;

    const matchStage = { visibility: true };
    if (excludeSlug) {
      matchStage.slug = { $ne: excludeSlug };
    }

    const latestBlogs = await blogCollection
      .aggregate([
        { $match: matchStage },
        { $sort: { added: -1 } },
        { $limit: limit },
        {
          $lookup: {
            from: "Categories",
            localField: "categoryId",
            foreignField: "_id",
            as: "category",
          },
        },
        {
          $unwind: {
            path: "$category",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $project: {
            content: 0,
          },
        },
      ])
      .toArray();

    const formatted = latestBlogs.map((blog) => ({
      ...blog,
      image: imageOptimizer(blog.image, 320, 180),
      category: blog.category || { category: "Uncategorized", slug: "uncategorized" },
    }));

    return res.status(200).json(formatted);
  } catch (error) {
    console.error("Get Latest Blogs error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch latest blogs" });
  }
};

// Dashboard (Protected): Delete blog and its server-tracked Cloudinary image
export const deleteABlog = async (req, res) => {
  const { id } = req.params;

  try {
    if (!ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid blog ID" });
    }

    const blogId = new ObjectId(id);
    const existingBlog = await blogCollection.findOne({ _id: blogId });

    if (!existingBlog) {
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    }

    await blogCollection.deleteOne({ _id: blogId });

    if (existingBlog.public_id) {
      await safeDestroyCloudinary(existingBlog.public_id);
    }

    return res.status(200).json({
      success: true,
      message: "Blog deleted successfully",
    });
  } catch (error) {
    console.error("Delete Blog error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to delete blog" });
  }
};

// Dashboard (Protected): Update blog post
export const updateBlog = async (req, res) => {
  const { id } = req.params;
  const newUploadedPublicId = req.file?.filename;

  try {
    if (!ObjectId.isValid(id)) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Invalid blog ID" });
    }

    const { title, slug, content, category, description, visibility } = req.body;

    if (!title?.trim()) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Blog title is required." });
    }

    if (!description?.trim()) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Short description is required." });
    }

    if (isRichTextEmpty(content)) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Blog content cannot be empty." });
    }

    if (!category || !ObjectId.isValid(category)) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Valid category is required." });
    }

    const blogId = new ObjectId(id);
    const existingBlog = await blogCollection.findOne({ _id: blogId });
    if (!existingBlog) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    }

    const categoryId = new ObjectId(category);
    const categoryDoc = await categoryCollection.findOne({ _id: categoryId });
    if (!categoryDoc) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "Selected category does not exist." });
    }

    const normalizedSlug = normalizeSlug(slug?.trim() || title);
    if (!normalizedSlug) {
      await safeDestroyCloudinary(newUploadedPublicId);
      return res
        .status(400)
        .json({ success: false, message: "A valid URL slug is required." });
    }

    const visible = parseVisibility(visibility);
    const sanitizedContent = sanitizeBlogHtml(content);

    const updatedBlog = {
      title: title.trim(),
      slug: normalizedSlug,
      content: sanitizedContent,
      author: existingBlog.author,
      description: description.trim(),
      categoryId,
      visibility: visible,
      updatedOn: new Date(),
    };

    if (req.file) {
      updatedBlog.image = req.file.path;
      updatedBlog.public_id = req.file.filename;
    } else {
      updatedBlog.image = existingBlog.image;
    }

    await blogCollection.updateOne(
      { _id: blogId },
      {
        $set: updatedBlog,
        $unset: { visible: "" },
      },
    );

    // Destroy previous Cloudinary thumbnail only after DB update succeeds
    if (req.file && existingBlog.public_id) {
      await safeDestroyCloudinary(existingBlog.public_id);
    }

    return res.status(200).json({
      success: true,
      message: "Blog updated successfully",
      slug: normalizedSlug,
      image: updatedBlog.image,
      visibility: visible,
    });
  } catch (error) {
    await safeDestroyCloudinary(newUploadedPublicId);
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: "A blog with this slug already exists.",
      });
    }
    console.error("Update Blog error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update blog" });
  }
};

// Dashboard (Protected): Quick-toggle blog visibility
export const toggleBlogVisibility = async (req, res) => {
  const { id } = req.params;

  try {
    if (!ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid blog ID" });
    }

    if (typeof req.body?.visibility !== "boolean") {
      return res
        .status(400)
        .json({ success: false, message: "Visibility must be a boolean." });
    }

    const result = await blogCollection.updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          visibility: req.body.visibility,
          updatedOn: new Date(),
        },
        $unset: { visible: "" },
      },
    );

    if (result.matchedCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Blog not found" });
    }

    return res.status(200).json({
      success: true,
      message: req.body.visibility
        ? "Blog is now visible"
        : "Blog is now hidden",
      visibility: req.body.visibility,
    });
  } catch (error) {
    console.error("Toggle Blog Visibility error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update visibility" });
  }
};

// Dashboard (Protected): Upload inline image for Quill editor to Cloudinary
export const uploadBlogInlineImage = async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No image file provided." });
    }

    return res.status(200).json({
      success: true,
      url: imageOptimizer(req.file.path),
      rawUrl: req.file.path,
      public_id: req.file.filename,
    });
  } catch (error) {
    console.error("Upload Inline Blog Image error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to upload inline image." });
  }
};
