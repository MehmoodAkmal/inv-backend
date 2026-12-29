import express from "express";
import { getRateHistory, getRates, saveRates } from "../controller/rateController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";

const rateRouter = express.Router();

const owner = [authentication, authorization("admin")];

// Today's rates of the products with "Rate changes daily" (plans/daily-rates.md
// section 3). One rate for every branch.
//
// GET /api/v1/rates
//   data { day, notSet, items [{ id, name, unit, costPrice, rate, rateDay | null }] }   active daily products, by name
// PUT /api/v1/rates { rates [{ itemId, rate, lastRate }] }   1 to 1000 lines, each product once; no Idempotency-Key needed
//   200 data { day, saved, changed }, 400 VALIDATION_ERROR errors["rates.3.rate"],
//   409 RATES_CHANGED changed [{ itemId, rate | null }]: nothing was saved
// GET /api/v1/rates/history   ?itemId&before&limit   newest first, before = createdAt of the last row
//   data [{ id, day, createdAt, by { firstName, lastName }, lines [{ itemId, name, rate, previousRate | null }] }]
//   pagination { hasMore }
rateRouter.get("/rates", ...owner, getRates);
rateRouter.put("/rates", ...owner, saveRates);
rateRouter.get("/rates/history", ...owner, getRateHistory);

export default rateRouter;
