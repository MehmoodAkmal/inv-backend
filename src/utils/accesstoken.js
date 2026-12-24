import jwt from "jsonwebtoken";

// A shop's session lasts a whole working day; the Super Admin's is shorter.
const SHOP_SESSION = "16h";
const SUPER_ADMIN_SESSION = "10h";

/**
 * The sign-in token for `user`. Used by sign-in, sign-up and change password,
 * so every token has the same claims and lifetime. Pass the user exactly as
 * read from (or returned by) the database: `tv` must belong to the same read
 * as `branchId`, or a token could outlive a branch change.
 */
export const createSessionToken = (user) => jwt.sign(
    {
        id: user._id,
        role: user.role,
        organizationId: user.organizationId,
        branchId: user.branchId,
        // Raising the user's tokenVersion ends this session (see authentication)
        tv: user.tokenVersion ?? 0,
    },
    process.env.ACCESS_SECRET,
    { expiresIn: user.role === "superAdmin" ? SUPER_ADMIN_SESSION : SHOP_SESSION }
);
