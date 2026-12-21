import Account from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import { addDays, financialYearOf, localDateString, localMidnight, todayLocal } from "../../utils/period.js";
import {
    REPORT_MAX_TIME_MS, accountOut, ledgerOf, notReady, parseDay, resolveBranchParam, rs, sumLines, withUrdu,
} from "./reports.js";

/**
 * Balance sheet from the journal (plans/general-ledger-phase3.md sections 2 and 7).
 *
 * - One journal pass (`sumLines`, two buckets: everything up to the end of the
 *   Karachi day `asOf`, and the part before the start of that day's July
 *   financial year). All sums are integer paisa; the response is in rupees
 *   like the trial balance.
 * - Every entry balances inside every branch partition (null = Head office),
 *   because of the Head office account line. So each partition satisfies
 *   Assets = Liabilities + Equity and the All view is their sum, with the
 *   Head office account cancelling to 0 (and hidden).
 * - Profit is computed, not closed: income and expense accounts are summed
 *   into "profit of earlier years" and "profit this year" by the FY of asOf.
 * - Read only. No cache (a stale balance is worse than a slow one).
 */

const ASSET_ORDER = ["cash", "bank", "wallet", "otherMoney", "receivable", "inventory", "transit", "fixed", "ho", "advances"];
// "other" = the owner's manual-journal liabilities (accrued expenses, loans and other payables).
const LIABILITY_ORDER = ["payable", "other", "ho", "advances"];

const rank = (order, group) => order.indexOf(group);
const sortLines = (lines, order) => lines.sort((a, b) => (
    rank(order, a.group) - rank(order, b.group)
    || String(a.account?.code ?? "").localeCompare(String(b.account?.code ?? ""))
    || String(a.key).localeCompare(String(b.key))
));

const MONEY_GROUP = { cash: "cash", bank: "bank", wallet: "wallet" };

/**
 * Builds one sheet from the summed rows for a view.
 * `part`: "all" | "head" | a branch id. All sums are paisa.
 */
function buildView({ part, rows, accounts, branchNames }) {
    const inView = (r) => part === "all" || (part === "head" ? r.branchId === null : r.branchId === part);
    const perAccount = new Map(); // accountId -> { net, prior } (debit - credit)
    let hoNet = 0;
    const hoByBranch = new Map(); // branchId -> net (debit - credit) of that branch's ho_account line
    const hoId = [...accounts.values()].find((a) => a.systemKey === "ho_account")?._id;
    for (const r of rows) {
        const a = accounts.get(r.accountId);
        if (!a) continue;
        if (a.systemKey === "ho_account" && r.branchId) hoByBranch.set(r.branchId, (hoByBranch.get(r.branchId) ?? 0) + r.allDr - r.allCr);
        if (!inView(r)) continue;
        const cur = perAccount.get(r.accountId) ?? { net: 0, prior: 0 };
        cur.net += r.allDr - r.allCr;
        cur.prior += r.priorDr - r.priorCr;
        perAccount.set(r.accountId, cur);
        if (a.systemKey === "ho_account") hoNet += r.allDr - r.allCr;
    }

    const drill = { branch: part };
    const warnings = [];
    const assets = [];
    const liabilities = [];
    const equity = { capital: null, opening: null, drawings: null };
    let profitAll = 0;
    let profitPrior = 0;
    const eq = (kind, a, amount) => {
        const cur = equity[kind] ?? { account: a, amount: 0 };
        cur.amount += amount;
        equity[kind] = cur;
    };

    const accountLine = (a, amount, group, extra = {}) => ({
        key: `acct:${a._id}`,
        group,
        labelKey: null,
        account: accountOut({ ...withUrdu(a), branchId: a.branchId ?? null }),
        amount,
        drill: { accountId: String(a._id), ...drill },
        ...extra,
    });
    const synthetic = (key, group, labelKey, amount, acct, extra = {}) => ({
        key, group, labelKey,
        account: acct ? accountOut({ ...withUrdu(acct), branchId: acct.branchId ?? null }) : null,
        amount,
        drill: acct ? { accountId: String(acct._id), ...drill } : null,
        ...extra,
    });
    const flagNegative = (line, branchId) => {
        line.negative = true;
        warnings.push({ code: "NEGATIVE_LINE", accountId: line.account?.id, ...(branchId ? { branchId } : {}) });
    };
    const branchOfView = part !== "all" && part !== "head" ? part : null;

    for (const [accountId, { net, prior }] of perAccount) {
        const a = accounts.get(accountId);
        if (a.type === "income" || a.type === "expense") {
            profitAll += -net;
            profitPrior += -prior;
            continue;
        }
        if (a.systemKey === "ho_account") continue; // handled below
        if (net === 0) continue;

        if (a.type === "asset") {
            if (a.group === "receivable") {
                if (net > 0) assets.push(accountLine(a, net, "receivable"));
                else {
                    liabilities.push(synthetic("customerAdvances", "advances", "customerAdvances", -net, a, { reclassified: true }));
                    warnings.push({ code: "RECLASSIFIED", accountId: String(a._id) });
                }
                continue;
            }
            const group = a.isMoney ? (MONEY_GROUP[a.group] ?? "otherMoney")
                : a.group === "inventory" ? "inventory" : a.group === "transit" ? "transit"
                : a.group === "fixed_assets" ? "fixed" : "otherMoney";
            const line = accountLine(a, net, group);
            if (net < 0) flagNegative(line, branchOfView);
            assets.push(line);
        } else if (a.type === "liability") {
            if (a.group === "payable") {
                if (net < 0) liabilities.push(accountLine(a, -net, "payable"));
                else {
                    assets.push(synthetic("supplierAdvances", "advances", "supplierAdvances", net, a, { reclassified: true }));
                    warnings.push({ code: "RECLASSIFIED", accountId: String(a._id) });
                }
                continue;
            }
            const line = accountLine(a, -net, a.group === "accruals" ? "other" : "payable");
            if (net > 0) flagNegative(line, branchOfView);
            liabilities.push(line);
        } else if (a.type === "equity") {
            if (a.group === "drawings") eq("drawings", a, -net);
            else if (a.group === "opening") eq("opening", a, -net);
            else eq("capital", a, -net); // owner capital and any other equity account
        }
    }

    // Head office account (section 2.3).
    const hoAcct = hoId ? accounts.get(String(hoId)) : null;
    let hoAccount = { side: null, amount: 0, label: "branches", byBranch: null };
    if (part === "all") {
        hoAccount = { side: hoNet === 0 ? null : (hoNet > 0 ? "due_from" : "due_to"), amount: rs(Math.abs(hoNet)), label: "branches", byBranch: null };
    } else if (hoNet !== 0 || (part === "head" && hoByBranch.size)) {
        const isHead = part === "head";
        const label = isHead ? "branches" : "branch";
        const debit = hoNet > 0;
        let byBranch = null;
        if (isHead) {
            byBranch = [...hoByBranch.entries()]
                .filter(([, n]) => n !== 0)
                .map(([branchId, n]) => ({ branchId, name: branchNames.get(branchId)?.name ?? null, amount: rs(-n) }))
                .sort((x, y) => String(x.name).localeCompare(String(y.name)));
        }
        hoAccount = { side: hoNet === 0 ? null : (debit ? "due_from" : "due_to"), amount: rs(Math.abs(hoNet)), label, byBranch };
        if (hoNet !== 0) {
            if (debit) {
                assets.push(synthetic(isHead ? "dueFromBranches" : "dueFromHo", "ho", isHead ? "dueFromBranches" : "dueFromHo", hoNet, hoAcct));
            } else {
                liabilities.push(synthetic(isHead ? "dueToBranches" : "dueToHo", "ho", isHead ? "dueToBranches" : "dueToHo", -hoNet, hoAcct));
            }
        }
    }

    sortLines(assets, ASSET_ORDER);
    sortLines(liabilities, LIABILITY_ORDER);

    const equityLines = [];
    const eqLine = (key, kind) => {
        const e = equity[kind];
        if (!e || e.amount === 0) return;
        equityLines.push({
            key, account: accountOut({ ...withUrdu(e.account), branchId: e.account.branchId ?? null }), amount: e.amount,
            drill: { accountId: String(e.account._id), ...drill },
        });
    };
    eqLine("capital", "capital");
    eqLine("opening", "opening");
    eqLine("drawings", "drawings");
    const profitThis = profitAll - profitPrior;
    equityLines.push({ key: "profitEarlier", account: null, amount: profitPrior, drill: null });
    equityLines.push({ key: "profitThisFy", account: null, amount: profitThis, drill: { pl: { period: "year" } } });

    const sum = (lines) => lines.reduce((s, l) => s + l.amount, 0);
    const totalAssets = sum(assets);
    const totalLiabilities = sum(liabilities);
    const totalEquity = sum(equityLines);
    const difference = totalAssets - (totalLiabilities + totalEquity);

    const out = (lines) => lines.map((l) => ({ ...l, amount: rs(l.amount) }));
    return {
        assets: { lines: out(assets), total: rs(totalAssets) },
        liabilities: { lines: out(liabilities), total: rs(totalLiabilities) },
        equity: { lines: out(equityLines), total: rs(totalEquity) },
        difference: rs(difference),
        balanced: difference === 0,
        hoAccount,
        warnings,
        raw: { totalAssets, totalLiabilities, totalEquity, profit: profitAll, difference },
    };
}

export async function balanceSheet({ organizationId, asOf, branch: branchParam, maxTimeMS = REPORT_MAX_TIME_MS }) {
    const day = asOf ? parseDay(asOf, "asOf") : todayLocal();
    const { branch, branchId } = await resolveBranchParam(organizationId, branchParam);

    const ledger = await ledgerOf(organizationId);
    const waiting = notReady(ledger);
    if (waiting) return waiting;
    if (day < ledger.startDate) return { started: true, beforeStart: true, startDate: ledger.startDate, asOf: day };

    const fy = financialYearOf(day);
    const fyStart = localMidnight(fy.startDate);
    const end = localMidnight(addDays(day, 1));
    // Profit before the FY start is "earlier years". Nothing is "earlier" when go-live is inside the FY.
    const priorTo = fyStart > ledger.startedAt ? fyStart : ledger.startedAt;

    const [rows, branches] = await Promise.all([
        sumLines({
            organizationId, scanFrom: ledger.startedAt, scanTo: end, maxTimeMS,
            buckets: [{ key: "all", from: null, to: null }, { key: "prior", from: null, to: priorTo }],
        }),
        Branch.find({ organizationId }).select("name isActive createdAt").maxTimeMS(REPORT_MAX_TIME_MS).lean(),
    ]);
    const accountList = rows.length
        ? await Account.find({ _id: { $in: [...new Set(rows.map((r) => r.accountId))] }, organizationId }).maxTimeMS(REPORT_MAX_TIME_MS).lean()
        : [];
    const accounts = new Map(accountList.map((a) => [String(a._id), a]));
    const branchNames = new Map(branches.map((b) => [String(b._id), b]));

    const view = buildView({ part: branch === "all" ? "all" : (branch === "head" ? "head" : String(branchId)), rows, accounts, branchNames });
    const { raw, ...sheet } = view;

    let partitions = null;
    if (branch === "all") {
        const hasRows = (id) => rows.some((r) => r.branchId === id);
        const list = [{ part: "head", name: null, isActive: true, id: null }];
        for (const b of branches) {
            const id = String(b._id);
            const v = buildView({ part: id, rows, accounts, branchNames });
            const active = b.isActive !== false;
            const nonZero = v.raw.totalAssets !== 0 || v.raw.totalLiabilities !== 0 || v.raw.totalEquity !== 0 || hasRows(id);
            if (!active && !nonZero) continue;
            list.push({ part: id, name: b.name, isActive: active, id, v });
            if (!active && (v.raw.totalAssets !== 0 || v.raw.totalLiabilities !== 0 || v.raw.profit !== 0)) {
                sheet.warnings.push({ code: "INACTIVE_BRANCH_BALANCE", branchId: id });
            }
        }
        partitions = list.map((p) => {
            const v = p.v ?? buildView({ part: p.part, rows, accounts, branchNames });
            return {
                branch: p.part,
                name: p.name,
                isActive: p.isActive,
                totalAssets: rs(v.raw.totalAssets),
                totalLiabilities: rs(v.raw.totalLiabilities),
                equity: rs(v.raw.totalEquity),
                profit: rs(v.raw.profit),
                difference: rs(v.raw.difference),
            };
        });
    }

    let branchName = null;
    let branchOpenedOn = null;
    if (branchId) {
        const b = branchNames.get(String(branchId));
        branchName = b?.name ?? null;
        const openedOn = b?.createdAt ? localDateString(b.createdAt) : null;
        branchOpenedOn = openedOn && openedOn > ledger.startDate ? openedOn : null;
    }
    // Wire the P&L drill with the date once known.
    for (const line of sheet.equity.lines) if (line.drill?.pl) line.drill = { pl: { period: "year", date: day } };

    return {
        started: true,
        beforeStart: false,
        startDate: ledger.startDate,
        asOf: day,
        branch,
        branchName,
        generatedAt: new Date().toISOString(),
        branchOpenedOn,
        beforeBranchOpened: branchOpenedOn ? day < branchOpenedOn : false,
        fy: { key: fy.key, label: fy.label, startDate: fy.startDate },
        assets: sheet.assets,
        liabilities: sheet.liabilities,
        equity: sheet.equity,
        difference: sheet.difference,
        balanced: sheet.balanced,
        hoAccount: sheet.hoAccount,
        partitions,
        warnings: sheet.warnings,
    };
}
