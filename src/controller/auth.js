import bcrypt from "bcrypt"
import User from "../Schemas/auth.js";
import { loginSchema, signupSchema } from "../validation/auth.js"
import accessToken from "../utils/accesstoken.js";
import Organization from "../Schemas/organization.js";
import mongoose from "mongoose";
import { validateInput } from "../utils/validation.js";
import { failValidation } from "../utils/controllerHelpers.js";

export const login = async (req, res) => {
    try {
        const { error, value } = validateInput(loginSchema, req.body)

        if (error) return failValidation(res, error);
        const { email, password } = value;
        const user = await User.findOne({ email: email }).select("+password");
        if (!user) {
            return res.status(400).json({
                success: false,
                message: "Invalid Email or Password"
            })
        }
        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            return res.status(400).json({
                success: false,
                message: "Invalid Email or Password"
            })
        }

        if (!user.isActive) {
            return res.status(403).json({
                success: false,
                message: "Your account has been deactivated. Please contact your administrator."
            });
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
        const org = user.organizationId ? await Organization.findById(user.organizationId).lean() : null;
        const currency = org?.currency || { code: "PKR", symbol: "Rs." };

        return res.status(200).json({
            success: true,
            message: `Welcom Back ${user.firstName}`,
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
            },
            token: token
        })
    } catch (error) {
        console.log("🚀 ~ login ~ error:", error)
        return res.status(400).json({ message: error.message })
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

        // Step 1: create the Organization
        const newOrg = await Organization.create({
            name: organizationName,
            currency: resolvedCurrency,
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
            },
        });

    } catch (error) {
        console.error("Signup error:", error);
        return res.status(500).json({ success: false, message: "Server error" });
    } finally {
    }
};