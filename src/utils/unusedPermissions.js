import { visibleCatalog } from "./features.js";

/**
 * Access rights that do nothing for a role (SEC-S15), worked out from the
 * guards of the running routes: authorization() carries `allowedRoles` and
 * checkPermission() carries `permission` for this purpose.
 *
 * A right is "not used" when at least one route asks for it and none of those
 * routes lets the role in. A right no route asks for is read inside a
 * controller (today only sales.editPrice), so it is never listed here;
 * test/staffControl.test.js pins those.
 */

const rightsByApp = new WeakMap();

/** Map "module.action" → [the roles each route asking for it lets in (null = every role)]. */
export function routeRights(app) {
    const cached = rightsByApp.get(app);
    if (cached) return cached;

    const rights = new Map();
    const routes = app.router.stack
        .flatMap((layer) => layer.handle?.stack ?? [])
        .map((layer) => layer.route)
        .filter(Boolean);
    for (const { stack } of routes) {
        const handlers = stack.map((layer) => layer.handle);
        const roleLists = handlers.map((h) => h.allowedRoles).filter(Boolean);
        const roles = roleLists.length
            ? roleLists.reduce((kept, list) => kept.filter((role) => list.includes(role)))
            : null;
        for (const { permission } of handlers) {
            if (!permission) continue;
            const key = `${permission.module}.${permission.action}`;
            rights.set(key, [...(rights.get(key) ?? []), roles]);
        }
    }
    rightsByApp.set(app, rights);
    return rights;
}

/** { module: [action, ...] } the server never allows for `role`; hidden features are left out. */
export function unusedPermissions(app, role, disabledFeatures = []) {
    const rights = routeRights(app);
    const isUnused = (module, action) => {
        const routes = rights.get(`${module}.${action}`);
        return Boolean(routes) && !routes.some((roles) => roles === null || roles.includes(role));
    };
    return Object.fromEntries(
        Object.entries(visibleCatalog(disabledFeatures))
            .map(([module, actions]) => [module, actions.filter((action) => isUnused(module, action))])
            .filter(([, actions]) => actions.length > 0)
    );
}
