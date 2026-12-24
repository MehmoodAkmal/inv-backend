import User, { fakePasswordCheck } from "../Schemas/auth.js";
import { loginSchema, signupSchema } from "../validation/auth.js"
import accessToken from "../utils/accesstoken.js";
import Organization from "../Schemas/organization.js";
import mongoose from "mongoose";
import { validateInput } from "../utils/validation.js";
import { fail, failValidation } from "../utils/controllerHelpers.js";
import { sendError } from "../utils/transaction.js";
import { beginLoginTry } from "../services/loginLimitService.js";
import { endOfKarachiDay, TRIAL_DAYS } from "../utils/subscription.js";
import { addDays, localMidnight, todayLocal } from "../utils/period.js";
import { expiredBody, subscriptionSummary, suspendedBody } from "../utils/subscriptionAccess.js";
import { disabledFeatures } from "../utils/features.js";

const waitText = (seconds) => {
    const [n, unit] = seconds < 60 ? [seconds, "second"] : [Math.ceil(seconds / 60), "minute"];
    return `${n} ${unit}${n === 1 ? "" : "s"}`;
};

// 429, never 401: the app treats a 401 as "your session has ended"
const tooManyTries = (res, retryAfterSeconds) => {
    res.set("Retry-After", String(retryAfterSeconds));
    return fail(res, 429, `Too many wrong tries. Please wait ${waitText(retryAfterSeconds)} and try again.`,
        { code: "TOO_MANY_ATTEMPTS", retryAfterSeconds });
};

export const login = async (req, res) => {
    let uncheckedTry = null;
    try {
        const { error, value } = validateInput(loginSchema, req.body ?? {})

        if (error) return failValidation(res, error);
        const { email, password } = value;

        // Counted before the password is checked (see loginLimitService)
        const loginTry = await beginLoginTry({ email, ip: req.ip });
        if (!loginTry.allowed) return tooManyTries(res, loginTry.retryAfterSeconds);
        uncheckedTry = loginTry;

        const user = await User.findOne({ email: email }).select("+password");
        // An unknown email takes as long as a wrong password
        const isMatch = user ? await user.comparePassword(password) : await fakePasswordCheck(password);
        uncheckedTry = null;
        if (!isMatch) {
            return res.status(400).json({
                success: false,
                message: "Invalid Email or Password"
            })
        }

        // The password was right, so this was no guess, even if the account
        // cannot be used. Only a real sign-in makes the address a known one.
        if (!user.isActive) {
            await loginTry.correctPassword();
            return res.status(403).json({
                success: false,
                message: "Your account has been deactivated. Please contact your administrator."
            });
        }

        // Read the org BEFORE signing: a suspended org (every role) and an
        // expired one (staff only, when SUBSCRIPTION_ENFORCE=true) get no
        // token. An expired owner signs in and only sees the renew page
        // (see EXPIRED_OWNER_ROUTES in middleware/authentication.js).
        const org = user.organizationId
            ? await Organization.findById(user.organizationId).select("-renewals").lean()
            : null;
        if (org && org.isActive === false) {
            await loginTry.correctPassword();
            return res.status(403).json(suspendedBody());
        }
        const subscription = user.role === "superAdmin" ? null : subscriptionSummary(org);
        if (subscription?.blocked && user.role !== "admin") {
            await loginTry.correctPassword();
            return res.status(403).json(expiredBody(subscription));
        }

        const token = accessToken(
            {
                id: user._id,
                role: user.role,
                organizationId: user.organizationId,
                branchId: user.branchId,
                // Lets a password reset end this session (see authentication)
                tv: user.tokenVersion ?? 0,
            },
            process.env.ACCESS_SECRET,
            { expiresIn: '10h' }
        );
        if (!token) {
            return res.status(400).json({
                success: false,
                message: "jwt failed"
            });
        }
        await loginTry.correctPassword({ remember: true });
        const currency = org?.currency || { code: "PKR", symbol: "Rs." };

        return res.status(200).json({
            success: true,
            message: `Welcome back ${user.firstName}`,
            user: {
                id: user._id,
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                role: user.role,
                organizationId: user.organizationId,
                branchId: user.branchId,
                currency: currency,
                mustChangePassword: user.mustChangePassword === true,
                // { type, status, ..., accessEndsAt, blocked }; null for superAdmin
                subscription,
                disabledFeatures: disabledFeatures(org),
            },
            token: token
        })
    } catch (error) {
        // Our fault, not a wrong password: don't count it
        await uncheckedTry?.cancel();
        return sendError(res, error, "login");
    }
}

export const signUp = async (req, res) => {
    // Accounts are created by the super admin (POST /admin/organizations).
    // Self-service signup can be switched back on for local development.
    if (process.env.ALLOW_PUBLIC_SIGNUP !== "true") {
        return res.status(403).json({
            success: false,
            message: "New accounts are created by the Dukaan Plus team. Please contact us.",
        });
    }
    try {
        const { error, value } = validateInput(signupSchema, req.body);
        if (error) return failValidation(res, error);

        const { firstName, lastName, email, password, organizationName, currency, currencyCode, currencySymbol } = value;

        const existingUser = await User.findOne({ email });
        if (existingUser) {
            const message = "Email already exists";
            return res.status(409).json({ success: false, message, code: "DUPLICATE", errors: { email: message } });
        }

        const resolvedCurrency = {
            code: (currency?.code || currencyCode || 'PKR').toUpperCase().trim(),
            symbol: (currency?.symbol || currencySymbol || 'Rs.').trim(),
        };

        // Step 1: create the Organization, on a TRIAL_DAYS free trial
        // (start today, access until the end of today + 14, Karachi days)
        const today = todayLocal();
        const newOrg = await Organization.create({
            name: organizationName,
            currency: resolvedCurrency,
            subscriptionType: "trial",
            subscriptionStart: localMidnight(today),
            paidUntil: endOfKarachiDay(addDays(today, TRIAL_DAYS)),
        });

        // Step 2: create the owner user, tied to that org
        const newUser = await User.create(
            {
                firstName,
                lastName,
                email,
                password, // plain — pre-save hook hashes it
                role: "admin", // hardcoded, never from req.body
                organizationId: newOrg._id,
            }
        );

        const token = accessToken(
            {
                id: newUser._id,
                role: newUser.role,
                organizationId: newUser.organizationId,
                branchId: newUser.branchId,
                tv: newUser.tokenVersion ?? 0,
            },
            process.env.ACCESS_SECRET,
            { expiresIn: '10h' }
        );

        return res.status(201).json({
            success: true,
            message: `Signup successful! Welcome ${newUser.firstName}`,
            token,
            user: {
                id: newUser._id,
                firstName: newUser.firstName,
                lastName: newUser.lastName,
                email: newUser.email,
                role: newUser.role,
                organizationId: newUser.organizationId,
                branchId: newUser.branchId,
                currency: newOrg.currency,
                mustChangePassword: false,
                subscription: subscriptionSummary(newOrg.toObject()),
                disabledFeatures: [],
            },
        });

    } catch (error) {
        console.error("Signup error:", error);
        return res.status(500).json({ success: false, message: "Server error" });
    } finally {
    }
};