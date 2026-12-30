/**
 * setOrgQuota.js - Sets the resource quota limits for an org. Only cloud admins can do this.
 * Quotas apply from the next command. A limit set below the current usage blocks any growth
 * but nothing is ever deleted. Setting all limits blank removes the quota for the org.
 *
 * Params - 0 - org, or * to apply to all orgs which have no explicit quota, 1 - max VMs,
 *  2 - max cores, 3 - max memory in MB, 4 - max disk in GB, 5 - max IPs.
 *  Limits are whole numbers, a blank limit means no limit.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const quota = require(`${KLOUD_CONSTANTS.LIBDIR}/quota.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

const PARAM_RULES = [   // in param order after the org
    {resource_type: quota.RESOURCE_TYPES.VM, rule: "max_vms"}, {resource_type: quota.RESOURCE_TYPES.VM, rule: "max_cores"},
    {resource_type: quota.RESOURCE_TYPES.VM, rule: "max_memory_mb"}, {resource_type: quota.RESOURCE_TYPES.VM, rule: "max_disk_gb"},
    {resource_type: quota.RESOURCE_TYPES.IP, rule: "max_ips"}];

/**
 * Sets the quota limits for the given org
 * @param {array} params The incoming params, see above.
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [org_raw, ...limits_raw] = [...params], org = org_raw?.trim();
    if (!org) {const err = "Org is needed, use * for all orgs."; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

    const rulesByType = {};     // collect and validate all the limits first, so a bad value changes nothing
    for (const [i, {resource_type, rule}] of PARAM_RULES.entries()) {
        const rawValue = limits_raw[i]?.trim(); rulesByType[resource_type] = rulesByType[resource_type]||{};
        if (!rawValue) continue;    // blank means no limit
        if (!/^\d+$/.test(rawValue)) {const err = `Limit ${rule} must be a whole number which is zero or more.`;
            params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
        rulesByType[resource_type][rule] = parseInt(rawValue);
    }

    for (const [resource_type, rules] of Object.entries(rulesByType)) {
        const validationError = quota.validateRules(resource_type, rules);
        if (validationError) {params.consoleHandlers.LOGERROR(validationError); return CMD_CONSTANTS.FALSE_RESULT(validationError);}

        const saved = Object.keys(rules).length ? await dbAbstractor.setQuota(org, resource_type, rules) :
            await dbAbstractor.deleteQuota(org, resource_type);
        if (!saved) {const err = `Unable to save the ${resource_type} quota for ${org}.`;
            params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
    }

    const out = `Quota for ${org} saved. ${JSON.stringify(rulesByType)}`;
    params.consoleHandlers.LOGINFO(out); return {...CMD_CONSTANTS.TRUE_RESULT(out), metadata: `Quota updated for org ${org}`};
}
