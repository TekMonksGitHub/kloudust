/**
 * quota.js - Org resource quota enforcement. Commands which create or grow resources must
 * reserve the quota first (reserve), and release it (release) once the resource is in the
 * database or the command has failed - createScope helps commands do both. Reserved quota counts
 * as used quota, so parallel commands can't both pass while the first one is still provisioning.
 *
 * Reservations of dead commands expire after QUOTA_RESERVATION_TTL, see kloudust.json.
 * Limits are set per org and resource type, org * applies to all orgs with no explicit entry.
 * Cloud admins are exempt.
 *
 * Rules per resource type
 *  vm - max_vms, max_cores, max_memory_mb, max_disk_gb
 *  ip - max_ips
 * A missing rule means no limit for that dimension.
 *
 * The check and the reservation are one SQL statement (see dbAbstractor.reserveQuota), so they
 * are atomic across all requests and all processes using the same DB, no in-process lock is needed.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const crypto = require("crypto");
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);

const DEFAULT_RESERVATION_TTL = 2700000;    // 45 minutes, must be longer than the slowest command
const RESOURCE_TYPES = Object.freeze({VM: "vm", IP: "ip"});
const DIMENSIONS = Object.freeze({  // rule name, key in usage and amounts, display name
    [RESOURCE_TYPES.VM]: [{rule: "max_vms", amount: "vms", label: "virtual machines"},
        {rule: "max_cores", amount: "cores", label: "cores"},
        {rule: "max_memory_mb", amount: "memory_mb", label: "memory in MB"},
        {rule: "max_disk_gb", amount: "disk_gb", label: "disk in GB"}],
    [RESOURCE_TYPES.IP]: [{rule: "max_ips", amount: "ips", label: "IPs"}]
});
const NO_QUOTA_IMPOSED = Object.freeze({allowed: true, message: "", token: null});

exports.RESOURCE_TYPES = RESOURCE_TYPES; exports.DIMENSIONS = DIMENSIONS;

/**
 * Checks the quota for the current org and reserves the requested amounts if allowed.
 * @param {string} resource_type One of RESOURCE_TYPES
 * @param {object} amounts The requested amounts, e.g. {vms, cores, memory_mb, disk_gb} for vm or {ips} for ip.
 *                         For growth of an existing resource pass only the increase.
 * @param {string} command The name of the command asking, for diagnostics
 * @return {allowed, message, token} - if allowed, token must be passed to release when done, token is
 *          null if nothing was reserved. If not allowed then message says why.
 */
exports.reserve = async function(resource_type, amounts, command) {
    if (roleman.isCloudAdminLoggedIn()) return NO_QUOTA_IMPOSED;
    const org = roleman.getCurrentOrg();

    const rules = await dbAbstractor.getQuota(org, resource_type);
    const dimensions = (DIMENSIONS[resource_type]||[]).filter(dimension => _isLimit(rules?.[dimension.rule]));
    if (!dimensions.length) return NO_QUOTA_IMPOSED;    // no quota applies

    for (const dimension of dimensions) if (!_isValidAmount(amounts?.[dimension.amount])) {
        const message = "Invalid resource request, unable to check the quota.";
        KLOUD_CONSTANTS.LOGERROR(`${message} Command ${command}, org ${org}, request ${JSON.stringify(amounts)}`);
        return {allowed: false, message, token: null};
    }

    await dbAbstractor.purgeExpiredQuotaReservations();
    // only dimensions being grown are checked, others are allowed to stay above their limit
    const checks = dimensions.filter(dimension => amounts[dimension.amount] > 0).map(dimension =>
        ({amount: dimension.amount, requested: amounts[dimension.amount], limit: rules[dimension.rule]}));
    const token = crypto.randomUUID(), ttl = KLOUD_CONSTANTS.CONF.QUOTA_RESERVATION_TTL||DEFAULT_RESERVATION_TTL;
    const reserved = await dbAbstractor.reserveQuota(token, org, resource_type, amounts, checks, command, Date.now()+ttl);

    if (reserved === null) {    // can't verify, so don't allow growth
        const message = "Unable to reserve the quota, please try again.";
        KLOUD_CONSTANTS.LOGERROR(`${message} Command ${command}, org ${org}`);
        return {allowed: false, message, token: null};
    }
    if (!reserved) {
        const message = await _getExceededMessage(org, resource_type, dimensions, amounts, rules);
        KLOUD_CONSTANTS.LOGWARN(`${command} refused for org ${org}. ${message}`);
        return {allowed: false, message, token: null};
    }
    return {allowed: true, message: "", token};
}

/**
 * Releases a reservation made by reserve. Safe to call with a null token and more than once.
 * Never throws as it is meant to be called from finally blocks.
 * @param {string} token The token returned by reserve
 */
exports.release = async function(token) {
    if (!token) return;
    try {
        if (!(await dbAbstractor.releaseQuotaReservation(token)))
            KLOUD_CONSTANTS.LOGERROR(`Unable to release quota reservation ${token}, it will expire on its own.`);
    } catch (err) {
        KLOUD_CONSTANTS.LOGERROR(`Unable to release quota reservation ${token}, it will expire on its own. ${err}`);
    }
}

/**
 * Renews a reservation made by reserve, so it gets a fresh QUOTA_RESERVATION_TTL. Commands which run
 * for long, like cloneVM making many clones, renew it before each step. Safe to call with a null token.
 * @param {string} token The token returned by reserve
 */
exports.renew = async function(token) {
    if (!token) return;
    const ttl = KLOUD_CONSTANTS.CONF.QUOTA_RESERVATION_TTL||DEFAULT_RESERVATION_TTL;
    if (!(await dbAbstractor.renewQuotaReservation(token, Date.now()+ttl)))
        KLOUD_CONSTANTS.LOGERROR(`Unable to renew quota reservation ${token}.`);
}

/**
 * Creates a reservation scope for one command run. The command reserves through the scope, and its exec
 * calls releaseAll in a finally block, so every reservation is released on every path, including errors.
 * @return {reserve, releaseAll} - reserve takes the same arguments as exports.reserve
 */
exports.createScope = function() {
    const tokens = [];
    return {
        reserve: async (resource_type, amounts, command) => {
            const reservation = await exports.reserve(resource_type, amounts, command);
            if (reservation.token) tokens.push(reservation.token);
            return reservation;
        },
        releaseAll: async _ => {for (const token of tokens.splice(0)) await exports.release(token);}
    };
}

/**
 * Validates quota rules.
 * @param {string} resource_type The resource type
 * @param {object} rules The rules object
 * @return null if valid, or the error message
 */
exports.validateRules = function(resource_type, rules) {
    const dimensions = DIMENSIONS[resource_type]; if (!dimensions) return `Unknown resource type ${resource_type}.`;
    if ((!rules) || (typeof rules != "object") || Array.isArray(rules)) return "Quota rules must be a JSON object.";

    const knownRules = dimensions.map(dimension => dimension.rule);
    for (const [rule, value] of Object.entries(rules)) {
        if (!knownRules.includes(rule)) return `Unknown rule ${rule} for ${resource_type}, valid rules are ${knownRules.join(", ")}.`;
        if (!_isLimit(value)) return `Rule ${rule} must be a whole number which is zero or more.`;
    }
    return null;
}

/**
 * Builds the refusal message. This re-reads usage after the atomic refusal, only to explain it, so the
 * numbers may have moved in the meantime. Never used to decide.
 */
async function _getExceededMessage(org, resource_type, dimensions, amounts, rules) {
    const usage = await dbAbstractor.getOrgUsage(org), reserved = await dbAbstractor.sumQuotaReservations(org, resource_type);
    for (const dimension of dimensions) {
        const requested = amounts[dimension.amount]; if (requested <= 0) continue;
        const limit = rules[dimension.rule], inUse = _round((usage?.[dimension.amount]||0) + (reserved?.[dimension.amount]||0));
        if (inUse + requested > limit) return `Quota exceeded for ${dimension.label}. Your organization has ${inUse} in use, ` +
            `${_round(requested)} requested and the limit is ${limit}. Please contact your cloud administrator.`;
    }
    return "Quota exceeded. Please try again or contact your cloud administrator.";
}

const _isLimit = value => Number.isInteger(value) && value >= 0;
const _isValidAmount = value => Number.isFinite(value) && value >= 0;
const _round = value => Math.round(value*100)/100;
