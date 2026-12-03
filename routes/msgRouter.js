import express from "express";
import { createMessage, getAllMessages, getMessage, msgRead } from "../controllers/msgController.js";
import { verifyRecaptcha } from "../middleware/verifyRecaptcha.js";

const router = express.Router();

//routes
router.post("/", verifyRecaptcha("contact_form"), createMessage);
router.get("/", getAllMessages);
router.get("/:message", getMessage);
router.patch("/:message", msgRead);

export default router;