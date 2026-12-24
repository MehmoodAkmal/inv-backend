export const authorization = (...allowedRoles) => {
    const guard = (req , res , next) => {
        if(!allowedRoles.includes(req.user.role)){
            return res.status(403).json({
                success: false,
                message: "You do not have permission to perform this action"
            });
        }
        next();

    }
    // Read by utils/unusedPermissions.js
    return Object.assign(guard, { allowedRoles });
};
