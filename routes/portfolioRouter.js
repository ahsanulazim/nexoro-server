import express from "express";
import {
  createPortfolio,
  deleteAPortfolio,
  getAllPortfolios,
  getCarouselPortfolios,
  getDashboardPortfolio,
  getDashboardPortfolios,
  getPortfolio,
  getPortfolioServices,
  updatePortfolio,
} from "../controllers/portfolioController.js";
import upload from "../middleware/uploadCloudinary.js";
import { deleteFromCloudinary } from "../middleware/deleteCloudinary.js";
import { verifyPermission } from "../middleware/verifyPermission.js";

const router = express.Router();

// Public read routes (visible portfolios only)
router.get("/allPortfolios", getAllPortfolios);
router.get("/categories", getPortfolioServices);
router.get("/getportfolio/carousel", getCarouselPortfolios);

// Protected dashboard read routes (all visibility states)
router.get("/dashboard", verifyPermission("portfolio"), getDashboardPortfolios);
router.get(
  "/dashboard/:slug",
  verifyPermission("portfolio"),
  getDashboardPortfolio,
);

// Public single portfolio by slug (must come after static GET routes)
router.get("/:slug", getPortfolio);

// Mutations
router.post("/", upload.single("image"), createPortfolio);
router.post("/portfolioImages", upload.array("images"), (req, res) => {
  res.status(200).json({ success: true, files: req.files || [] });
});
router.delete("/:id", deleteFromCloudinary, deleteAPortfolio);
router.put("/updatePortfolio/:id", upload.single("image"), updatePortfolio);

export default router;
