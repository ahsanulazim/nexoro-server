import express from "express";
import {
  createCategory,
  deleteCategory,
  getCategories,
  updateCategory,
} from "../controllers/categoryController.js";
import { verifyPermission } from "../middleware/verifyPermission.js";

const router = express.Router();

// Public read
router.get("/allCategories", getCategories);

// Protected write routes (Admin or Member with 'blogs' permission)
router.post("/", verifyPermission("blogs"), createCategory);
router.put("/:id", verifyPermission("blogs"), updateCategory);
router.delete("/:id", verifyPermission("blogs"), deleteCategory);

export default router;
