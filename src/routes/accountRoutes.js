import express from "express";
import {
  getAccountProfile,
  updateAccountProfile,
  changePassword,
  updateOrganizationSettings,
  getSetupStatus,
  skipSetupStep,
  getAccountSubscription,
} from "../controller/accountController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";

const accountRouter = express.Router();

accountRouter.get("/account/profile", authentication, getAccountProfile);
// Subscription summary (type, status, dates, blocked) — every role; an
// expired owner may still call it (see EXPIRED_OWNER_ROUTES)
accountRouter.get("/account/subscription", authentication, getAccountSubscription);
accountRouter.put("/account/profile", authentication, updateAccountProfile);
accountRouter.put("/account/change-password", authentication, changePassword);
accountRouter.put(
  "/account/organization",
  authentication,
  authorization("admin"),
  updateOrganizationSettings
);
accountRouter.get("/account/setup-status", authentication, authorization("admin"), getSetupStatus);
accountRouter.put("/account/setup-status/skip", authentication, authorization("admin"), skipSetupStep);

export default accountRouter;
