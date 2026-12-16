/**
 * A bug in a posting rule or a draft that cannot be made into a balanced
 * entry (unknown account key, negative amount, a line with both sides...).
 * It is thrown BEFORE any write, so it is safe to skip the posting and let
 * the business event succeed (see postingService.post). A database error is
 * never a LedgerRuleError: it propagates and rolls the event back.
 */
export class LedgerRuleError extends Error {
    constructor(message) {
        super(message);
        this.name = "LedgerRuleError";
    }
}
