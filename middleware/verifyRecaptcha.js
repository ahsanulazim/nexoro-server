import axios from "axios";

const RECAPTCHA_VERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";

/**
 * Middleware to verify Google reCAPTCHA v3 tokens on public form submissions.
 * @param {string} [expectedAction] - Optional action name to match against Google's response.
 * @param {number} [minScore] - Minimum acceptable human score (0.0 to 1.0). Defaults to RECAPTCHA_MIN_SCORE or 0.5.
 */
export const verifyRecaptcha = (expectedAction, minScore) => {
  return async (req, res, next) => {
    const secretKey = process.env.RECAPTCHA_SECRET_KEY;

    if (!secretKey) {
      console.error("RECAPTCHA_SECRET_KEY is not configured in environment variables.");
      return res.status(500).json({
        success: false,
        message: "reCAPTCHA verification is not configured on the server.",
      });
    }

    const token = req.body?.recaptchaToken || req.headers["x-recaptcha-token"];

    if (!token || typeof token !== "string") {
      return res.status(400).json({
        success: false,
        message: "reCAPTCHA verification token is missing.",
      });
    }

    const configuredMinScore = parseFloat(process.env.RECAPTCHA_MIN_SCORE);
    const threshold =
      typeof minScore === "number"
        ? minScore
        : Number.isFinite(configuredMinScore)
          ? configuredMinScore
          : 0.5;

    try {
      const params = new URLSearchParams();
      params.append("secret", secretKey);
      params.append("response", token);

      const forwardedFor = req.headers["x-forwarded-for"];
      const remoteIp =
        (typeof forwardedFor === "string"
          ? forwardedFor.split(",")[0].trim()
          : undefined) ||
        req.ip ||
        req.socket?.remoteAddress;

      if (remoteIp) {
        params.append("remoteip", remoteIp);
      }

      const { data } = await axios.post(RECAPTCHA_VERIFY_URL, params.toString(), {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        timeout: 5000,
      });

      if (!data?.success) {
        console.warn("reCAPTCHA verification failed:", data?.["error-codes"]);
        return res.status(403).json({
          success: false,
          message: "reCAPTCHA verification failed. Please try again.",
        });
      }

      if (expectedAction && data.action !== expectedAction) {
        console.warn(
          `reCAPTCHA action mismatch: expected "${expectedAction}", got "${data.action}"`,
        );
        return res.status(403).json({
          success: false,
          message: "reCAPTCHA verification failed due to action mismatch.",
        });
      }

      if (typeof data.score !== "number" || data.score < threshold) {
        console.warn(
          `reCAPTCHA low score blocked: score=${data.score}, threshold=${threshold}`,
        );
        return res.status(403).json({
          success: false,
          message: "Submission flagged as potential spam. Please try again.",
        });
      }

      req.recaptcha = {
        score: data.score,
        action: data.action,
        hostname: data.hostname,
      };

      return next();
    } catch (error) {
      console.error("Error verifying reCAPTCHA token:", error.message);
      return res.status(502).json({
        success: false,
        message: "Unable to verify reCAPTCHA right now. Please try again later.",
      });
    }
  };
};
