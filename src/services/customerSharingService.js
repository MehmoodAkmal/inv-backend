import Customer from "../Schemas/customer.js";
import Organization from "../Schemas/organization.js";
import { AppError, round2 } from "../utils/transaction.js";
import { assertId } from "../utils/controllerHelpers.js";
import { personSearch } from "../utils/personSearch.js";

/**
 * Customers shared between branches (plans/phase-11-contract.md).
 *
 * Organization.shareCustomers (absent = true): any branch sells on credit to,
 * and collects from, every customer of the shop. Off: only its own customers.
 * The rule follows the branch that sells or collects, so it holds for the
 * owner too.
 *
 * Staff never get the full phone of another branch's customer here, and the
 * balance only for the one customer they picked (collectCustomer, logged).
 */

export const CUSTOMERS_NOT_SHARED = "CUSTOMERS_NOT_SHARED";
export const LOOKUP_LIMIT = 20;

export const sharesCustomers = (org) => org?.shareCustomers !== false;

const isSharing = async (organizationId, session = null) =>
    sharesCustomers(await Organization.findById(organizationId).select("shareCustomers").session(session).lean());

const sameBranch = (a, b) => String(a?._id ?? a) === String(b?._id ?? b);

/** May this branch sell on credit to, or collect from, this customer? */
export const branchMayUseCustomer = async ({ organizationId, customer, branchId, session = null }) =>
    sameBranch(customer.branchId, branchId) || isSharing(organizationId, session);

export const notShared = () => new AppError(403,
    "This customer belongs to another branch, and your shop does not share customers between branches.",
    { code: CUSTOMERS_NOT_SHARED, field: "customerId" });

/** The last 3 digits of a phone, to tell two people with one name apart. Null without a phone. */
export const phoneLast3 = (phone) => String(phone ?? "").replace(/\D/g, "").slice(-3) || null;

/** Enough typed to search the whole shop: 2 letters (any language) or 4 digits. */
export const isLongEnough = (text) =>
    (text.match(/\p{L}/gu) ?? []).length >= 2 || (text.match(/\d/g) ?? []).length >= 4;

const short = (customer, ownBranch) => ({
    _id: customer._id,
    name: customer.name,
    phoneLast3: phoneLast3(customer.phone),
    branch: customer.branchId ? { _id: customer.branchId._id, name: customer.branchId.name } : null,
    ownBranch,
    isActive: customer.isActive !== false,
});

/** `ownBranchId` null = the owner: every branch is their own. */
const isOwn = (customer, ownBranchId) => ownBranchId === null || sameBranch(customer.branchId, ownBranchId);

/**
 * A sale whose customerId is populated, as this person may see it: staff get
 * another branch's customer without phone and address. The populate must select
 * branchId; it is only used for this check and never sent.
 */
export function withCustomerFor(req, sale) {
    if (!sale.customerId) return sale;
    const { branchId, ...customer } = sale.customerId;
    if (req.user.role === "admin" || sameBranch(branchId, req.allowedBranchId)) return { ...sale, customerId: customer };
    const { _id, name, phone } = customer;
    return { ...sale, customerId: { _id, name, phoneLast3: phoneLast3(phone), otherBranch: true } };
}

/** At most LOOKUP_LIMIT customers, switched-off ones (who may still owe) last. */
export async function lookupCustomers({ organizationId, ownBranchId, search }) {
    const filter = { organizationId, $or: personSearch(search) };
    if (ownBranchId !== null && !(await isSharing(organizationId))) filter.branchId = ownBranchId;

    const customers = await Customer.find(filter)
        .select("name phone branchId currentBalance isActive")
        .populate("branchId", "name")
        .sort({ isActive: -1, name: 1, _id: 1 })
        .limit(LOOKUP_LIMIT)
        .lean();

    return customers.map((c) => {
        const own = isOwn(c, ownBranchId);
        return {
            ...short(c, own),
            ...(own ? { phone: c.phone ?? null, currentBalance: round2(c.currentBalance) } : {}),
        };
    });
}

/** The balance of the one customer picked, to take a payment. */
export async function collectCustomer({ organizationId, ownBranchId, userId, customerId }) {
    assertId(customerId, "Customer");
    const balanceAt = new Date(); // before the read: the figure is at least this new
    const customer = await Customer.findOne({ _id: customerId, organizationId })
        .select("name phone branchId currentBalance isActive")
        .populate("branchId", "name")
        .lean();
    if (!customer) throw new AppError(404, "Customer not found");

    const own = isOwn(customer, ownBranchId);
    if (!own) {
        if (!(await isSharing(organizationId))) throw notShared();
        console.info("CUSTOMER_BALANCE_LOOK", JSON.stringify({
            organizationId: String(organizationId), userId: String(userId), branchId: String(ownBranchId),
            customerId: String(customer._id), at: balanceAt.toISOString(),
        }));
    }
    return { ...short(customer, own), currentBalance: round2(customer.currentBalance), balanceAt };
}
