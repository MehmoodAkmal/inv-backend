/**
 * Field-level validation errors for forms.
 *
 * Error responses keep `success` and `message` exactly as before and add
 *   code:   "VALIDATION_ERROR"
 *   errors: { "<joi path joined by .>": "<first message for that path>" }
 * so the frontend can show each message under its field.
 */

/** `{ "name": "...", "items.0.quantity": "..." }` from a joi ValidationError. */
export function joiFieldErrors(joiError) {
    const errors = {};
    for (const d of joiError?.details ?? []) {
        const key = (d.path ?? []).join(".");
        // Object-level rules (e.g. `.min(1)` on the body) have no field to attach to.
        if (!key) continue;
        if (!(key in errors)) errors[key] = d.message;
    }
    return errors;
}

/**
 * Validate with every error collected (abortEarly: false), but keep
 * `error.message` equal to the first message — the same text the old
 * abortEarly: true call returned — so clients comparing messages still match.
 */
export function validateInput(schema, input, opts = {}) {
    const { value, error } = schema.validate(input, { abortEarly: false, ...opts });
    if (error && error.details?.length) {
        error.message = error.details[0].message;
    }
    return { value, error };
}
