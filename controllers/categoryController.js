import { ObjectId } from "mongodb";
import client from "../config/db.js";
import { escapeRegex, normalizeSlug } from "../utils/blogHelpers.js";

const categoryCollection = client.db("nexoro").collection("Categories");
const blogCollection = client.db("nexoro").collection("Blogs");

// Create a category (Protected: blogs permission)
export const createCategory = async (req, res) => {
  try {
    const rawCategory = req.body?.category?.trim();
    const rawSlug = req.body?.slug?.trim();
    const description = (req.body?.description || "").trim();

    if (!rawCategory) {
      return res
        .status(400)
        .json({ success: false, message: "Category name is required." });
    }

    const slug = normalizeSlug(rawSlug || rawCategory);
    if (!slug) {
      return res
        .status(400)
        .json({ success: false, message: "A valid category slug is required." });
    }

    // Case-insensitive duplicate check for category name or slug
    const existing = await categoryCollection.findOne({
      $or: [
        { slug },
        { category: new RegExp(`^${escapeRegex(rawCategory)}$`, "i") },
      ],
    });

    if (existing) {
      return res.status(400).json({
        success: false,
        message: "A category with this name or slug already exists.",
      });
    }

    const added = new Date();
    const doc = {
      category: rawCategory,
      slug,
      description,
      added,
    };

    const result = await categoryCollection.insertOne(doc);

    return res.status(201).json({
      success: true,
      message: "Category added successfully",
      category: {
        _id: result.insertedId,
        ...doc,
        blogCount: 0,
      },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: "Category already exists.",
      });
    }
    console.error("Create Category error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to create category." });
  }
};

// Get all categories with blog usage counts
export const getCategories = async (_req, res) => {
  try {
    const categories = await categoryCollection
      .aggregate([
        {
          $lookup: {
            from: "Blogs",
            localField: "_id",
            foreignField: "categoryId",
            as: "blogs",
          },
        },
        {
          $addFields: {
            blogCount: { $size: "$blogs" },
            publishedBlogCount: {
              $size: {
                $filter: {
                  input: "$blogs",
                  as: "b",
                  cond: { $eq: ["$$b.visibility", true] },
                },
              },
            },
          },
        },
        {
          $project: {
            blogs: 0,
          },
        },
        { $sort: { category: 1 } },
      ])
      .toArray();

    return res.status(200).json(categories);
  } catch (error) {
    console.error("Get Categories error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch categories." });
  }
};

// Update a category (Protected: blogs permission)
export const updateCategory = async (req, res) => {
  const { id } = req.params;

  try {
    if (!ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid category ID." });
    }

    const rawCategory = req.body?.category?.trim();
    const rawSlug = req.body?.slug?.trim();
    const description = (req.body?.description || "").trim();

    if (!rawCategory) {
      return res
        .status(400)
        .json({ success: false, message: "Category name is required." });
    }

    const slug = normalizeSlug(rawSlug || rawCategory);
    if (!slug) {
      return res
        .status(400)
        .json({ success: false, message: "A valid category slug is required." });
    }

    const categoryObjectId = new ObjectId(id);

    const duplicate = await categoryCollection.findOne({
      _id: { $ne: categoryObjectId },
      $or: [
        { slug },
        { category: new RegExp(`^${escapeRegex(rawCategory)}$`, "i") },
      ],
    });

    if (duplicate) {
      return res.status(400).json({
        success: false,
        message: "Another category with this name or slug already exists.",
      });
    }

    const result = await categoryCollection.updateOne(
      { _id: categoryObjectId },
      {
        $set: {
          category: rawCategory,
          slug,
          description,
          updatedOn: new Date(),
        },
      },
    );

    if (result.matchedCount === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Category not found." });
    }

    return res.status(200).json({
      success: true,
      message: "Category updated successfully",
      category: {
        _id: id,
        category: rawCategory,
        slug,
        description,
      },
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: "Category name or slug already exists.",
      });
    }
    console.error("Update Category error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to update category." });
  }
};

// Delete a category safely (Protected: blogs permission)
export const deleteCategory = async (req, res) => {
  const { id } = req.params;

  try {
    if (!ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid category ID." });
    }

    const categoryObjectId = new ObjectId(id);
    const existing = await categoryCollection.findOne({ _id: categoryObjectId });
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Category not found." });
    }

    const attachedBlogsCount = await blogCollection.countDocuments({
      categoryId: categoryObjectId,
    });

    if (attachedBlogsCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete "${existing.category}" because ${attachedBlogsCount} blog(s) are assigned to it. Reassign those blogs first.`,
      });
    }

    await categoryCollection.deleteOne({ _id: categoryObjectId });

    return res.status(200).json({
      success: true,
      message: "Category deleted successfully",
    });
  } catch (error) {
    console.error("Delete Category error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to delete category." });
  }
};
