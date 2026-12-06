import { ObjectId } from "mongodb";
import client from "../config/db.js";
import cloudinary from "../config/cloudinary.js";
import { imageOptimizer } from "../utils/imageOptimizer.js";

const portfolioCollection = client.db("nexoro").collection("Portfolios");
await portfolioCollection.createIndex({ slug: 1 }, { unique: true });

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizePortfolioSlug = (text = "") =>
  String(text)
    .toLowerCase()
    .trim()
    .replace(/[\s\W-]+/g, "-")
    .replace(/^-+|-+$/g, "");

const queryPaginatedPortfolios = async ({
  page = 1,
  limit = 12,
  category = "",
  search = "",
  exclude = "",
  visibilityFilter = null, // null = all (dashboard), true = visible only (public)
}) => {
  const safePage = Math.max(parseInt(page, 10) || 1, 1);
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 24);
  const skip = (safePage - 1) * safeLimit;

  const matchStage = {};

  if (visibilityFilter === true) {
    matchStage.visibility = true;
  } else if (visibilityFilter === false) {
    matchStage.visibility = { $ne: true };
  }

  const trimmedCategory = typeof category === "string" ? category.trim() : "";
  if (trimmedCategory) {
    if (!ObjectId.isValid(trimmedCategory)) {
      return {
        portfolios: [],
        totalPortfolios: 0,
        totalPages: 0,
        currentPage: safePage,
        hasNext: false,
        hasPrev: false,
        start: 0,
        end: 0,
      };
    }
    matchStage.serviceId = new ObjectId(trimmedCategory);
  }

  const trimmedExclude = typeof exclude === "string" ? exclude.trim() : "";
  if (trimmedExclude) {
    matchStage.slug = { $ne: trimmedExclude };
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

  const totalPortfolios = await portfolioCollection.countDocuments(matchStage);

  const portfolios = await portfolioCollection
    .aggregate([
      { $match: matchStage },
      { $sort: { added: -1 } },
      { $skip: skip },
      { $limit: safeLimit },
      {
        $lookup: {
          from: "Services",
          localField: "serviceId",
          foreignField: "_id",
          as: "service",
        },
      },
      {
        $lookup: {
          from: "SubServices",
          localField: "subServiceId",
          foreignField: "_id",
          as: "subService",
        },
      },
      {
        $unwind: {
          path: "$service",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $unwind: {
          path: "$subService",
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

  const optimizedPortfolios = portfolios.map((portfolio) => ({
    ...portfolio,
    service: portfolio.service || { title: "Uncategorized", slug: "" },
    image: imageOptimizer(portfolio.image, 800, 450),
  }));

  const totalPages = Math.ceil(totalPortfolios / safeLimit);

  return {
    portfolios: optimizedPortfolios,
    totalPortfolios,
    totalPages,
    currentPage: safePage,
    hasNext: safePage * safeLimit < totalPortfolios,
    hasPrev: safePage > 1,
    start: totalPortfolios === 0 ? 0 : skip + 1,
    end: Math.min(skip + safeLimit, totalPortfolios),
  };
};

export const createPortfolio = async (req, res) => {
  const {
    title,
    content,
    author,
    service,
    subService,
    visibility,
    carousel,
    description,
  } = req.body;

  const slug = normalizePortfolioSlug(title);

  const visible = visibility === "true";
  const homepage = carousel === "true";

  // Validate service ID
  if (!ObjectId.isValid(service)) {
    return res.status(400).json({ error: "Invalid service ID" });
  }
  const serviceId = new ObjectId(service);

  // Handle optional subService
  let subServiceId;
  if (subService && ObjectId.isValid(subService)) {
    subServiceId = new ObjectId(subService);
  }

  if (!req.file) {
    return res.status(400).json({ success: false, message: "Cover image is required" });
  }

  const { filename, path } = req.file;
  const added = new Date();

  try {
    const portfolioDoc = {
      title,
      slug,
      content,
      author,
      carousel: homepage,
      serviceId,
      description,
      visibility: visible,
      image: path,
      public_id: filename,
      added,
    };

    // Only add subServiceId if it exists
    if (subServiceId) {
      portfolioDoc.subServiceId = subServiceId;
    }

    await portfolioCollection.insertOne(portfolioDoc);

    res.status(200).json({ success: true });
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(400)
        .send({ success: false, message: "Portfolio already exists" });
    }
    res
      .status(500)
      .send({ success: false, message: "Failed to create portfolio" });
  }
};

// Public paginated portfolios (visible only)
export const getAllPortfolios = async (req, res) => {
  try {
    const result = await queryPaginatedPortfolios({
      page: req.query.page,
      limit: req.query.limit || 12,
      category: req.query.category,
      search: req.query.search,
      exclude: req.query.exclude,
      visibilityFilter: true,
    });
    res.status(200).json(result);
  } catch (error) {
    console.error("Error fetching portfolios:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch portfolios" });
  }
};

// Protected dashboard paginated portfolios (all visibility states)
export const getDashboardPortfolios = async (req, res) => {
  try {
    const result = await queryPaginatedPortfolios({
      page: req.query.page,
      limit: req.query.limit || 10,
      category: req.query.category,
      search: req.query.search,
      visibilityFilter: null,
    });
    res.status(200).json(result);
  } catch (error) {
    console.error("Error fetching dashboard portfolios:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch portfolios" });
  }
};

export const getPortfolioServices = async (req, res) => {
  try {
    const [allServices, totalPortfolios] = await Promise.all([
      portfolioCollection
        .aggregate([
          { $match: { visibility: true } },
          {
            $lookup: {
              from: "Services",
              localField: "serviceId",
              foreignField: "_id",
              as: "service",
            },
          },
          { $unwind: "$service" },
          {
            $group: {
              _id: "$service._id",
              serviceTitle: { $first: "$service.title" },
              serviceSlug: { $first: "$service.slug" },
              count: { $sum: 1 },
            },
          },
          { $sort: { serviceTitle: 1 } },
          {
            $project: {
              _id: 1,
              serviceTitle: 1,
              serviceSlug: 1,
              count: 1,
            },
          },
        ])
        .toArray(),
      portfolioCollection.countDocuments({ visibility: true }),
    ]);

    res.status(200).json({ allServices, totalPortfolios });
  } catch (error) {
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch services" });
  }
};

const fetchPortfolioBySlug = async (slug, { onlyVisible = true } = {}) => {
  const match = onlyVisible ? { slug, visibility: true } : { slug };

  const portfolio = await portfolioCollection
    .aggregate([
      { $match: match },
      {
        $lookup: {
          from: "Services",
          localField: "serviceId",
          foreignField: "_id",
          as: "service",
        },
      },
      {
        $lookup: {
          from: "SubServices",
          localField: "subServiceId",
          foreignField: "_id",
          as: "subService",
        },
      },
      {
        $unwind: {
          path: "$service",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $unwind: {
          path: "$subService",
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $replaceRoot: {
          newRoot: {
            $mergeObjects: [
              "$$ROOT",
              {
                service: { $ifNull: ["$service.title", "Uncategorized"] },
                serviceSlug: "$service.slug",
                subService: "$subService.subService",
              },
            ],
          },
        },
      },
    ])
    .toArray();

  return portfolio && portfolio.length > 0 ? portfolio[0] : null;
};

// Public single portfolio (visible only)
export const getPortfolio = async (req, res) => {
  const slug = req.params.slug;
  try {
    const portfolio = await fetchPortfolioBySlug(slug, { onlyVisible: true });

    if (portfolio) {
      return res.status(200).json(portfolio);
    }
    return res
      .status(404)
      .json({ success: false, message: "Portfolio not found" });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
};

// Protected dashboard single portfolio (any visibility)
export const getDashboardPortfolio = async (req, res) => {
  const slug = req.params.slug;
  try {
    const portfolio = await fetchPortfolioBySlug(slug, { onlyVisible: false });

    if (portfolio) {
      return res.status(200).json(portfolio);
    }
    return res
      .status(404)
      .json({ success: false, message: "Portfolio not found" });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Internal server error" });
  }
};

export const deleteAPortfolio = async (req, res) => {
  const id = req.params.id;

  if (!ObjectId.isValid(id)) {
    return res
      .status(400)
      .send({ success: false, message: "Invalid portfolio ID" });
  }

  try {
    const result = await portfolioCollection.deleteOne({
      _id: new ObjectId(id),
    });
    if (result.deletedCount > 0) {
      return res.send({
        success: true,
        message: "Portfolio deleted successfully",
      });
    } else {
      return res.status(404).send({
        success: false,
        message: "Portfolio not found in MongoDB",
      });
    }
  } catch (error) {
    return res
      .status(500)
      .send({ success: false, message: "Failed to delete Portfolio" });
  }
};

export const updatePortfolio = async (req, res) => {
  const id = req.params.id;

  if (!ObjectId.isValid(id)) {
    return res
      .status(400)
      .json({ success: false, message: "Invalid portfolio ID" });
  }

  const {
    title,
    content,
    author,
    carousel,
    service,
    subService,
    description,
    visibility,
  } = req.body;

  const slug = normalizePortfolioSlug(title);

  const visible = visibility === "true";
  const homepage = carousel === "true";

  // Handle optional subService
  let subServiceId;
  if (subService && ObjectId.isValid(subService)) {
    subServiceId = new ObjectId(subService);
  }

  try {
    const existingPortfolio = await portfolioCollection.findOne({
      _id: new ObjectId(id),
    });

    if (!existingPortfolio) {
      return res.status(404).json({ message: "Portfolio not found" });
    }

    const updatedPortfolio = {
      title,
      slug,
      content,
      author,
      carousel: homepage,
      description,
      visibility: visible,
      updatedOn: new Date(),
    };

    if (service && ObjectId.isValid(service)) {
      updatedPortfolio.serviceId = new ObjectId(service);
    }

    const updateOps = { $set: updatedPortfolio };

    if (subServiceId) {
      updatedPortfolio.subServiceId = subServiceId;
    } else if (subService === "") {
      updateOps.$unset = { subServiceId: "" };
    }

    if (req.file) {
      if (existingPortfolio.public_id) {
        cloudinary.uploader.destroy(existingPortfolio.public_id);
      }
      updatedPortfolio.image = req.file.path;
      updatedPortfolio.public_id = req.file.filename;
    } else {
      updatedPortfolio.image = existingPortfolio.image;
    }

    await portfolioCollection.updateOne({ _id: new ObjectId(id) }, updateOps);

    res
      .status(200)
      .json({ success: true, message: "Portfolio Updated Successfully" });
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(400)
        .json({ success: false, message: "A portfolio with this title already exists" });
    }
    console.error("Update Portfolio error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to Update Portfolio" });
  }
};

export const getCarouselPortfolios = async (req, res) => {
  try {
    const carouselPortfolios = await portfolioCollection
      .aggregate([
        { $match: { carousel: true, visibility: true } },
        { $sort: { added: -1 } },
        {
          $lookup: {
            from: "Services",
            localField: "serviceId",
            foreignField: "_id",
            as: "service",
          },
        },
        {
          $unwind: {
            path: "$service",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $lookup: {
            from: "SubServices",
            localField: "subServiceId",
            foreignField: "_id",
            as: "subService",
          },
        },
        {
          $unwind: { path: "$subService", preserveNullAndEmptyArrays: true },
        },
        {
          $project: {
            title: 1,
            slug: 1,
            image: 1,
            serviceTitle: { $ifNull: ["$service.title", "Uncategorized"] },
            subServiceTitle: "$subService.subService",
            added: 1,
          },
        },
      ])
      .toArray();

    const optimizedPortfolios = carouselPortfolios.map((portfolio) => ({
      ...portfolio,
      image: imageOptimizer(portfolio.image),
    }));

    res.status(200).json({ carouselPortfolios: optimizedPortfolios });
  } catch (error) {
    console.error("Error fetching carousel portfolios:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch carousel portfolios" });
  }
};
