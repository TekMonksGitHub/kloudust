/**
 * listOrgQuotas.js - Lists the resource quotas. Only cloud admins can do this.
 *
 * Params - 0 - org, optional, if given only the quota for this org is listed
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Lists the quotas, one entry per org with the limits of all resource types merged
 * @param {array} params The incoming params, see above.
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [org_raw] = [...params];
    const quotas = await dbAbstractor.listQuotas(org_raw?.trim()||undefined);
    if (!quotas) {const err = "Unable to list the quotas."; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

    const quotasByOrg = {}; for (const quota of quotas)
        quotasByOrg[quota.org] = {...(quotasByOrg[quota.org]||{org: quota.org}), ...quota.rules};
    const orgQuotas = Object.values(quotasByOrg);

    let formattedOut = `Quotas follow, ${orgQuotas.length} found`; for (const orgQuota of orgQuotas) {
        const {org, ...limits} = orgQuota; formattedOut += `\n${org} - ${JSON.stringify(limits)}`; }
    params.consoleHandlers.LOGINFO(formattedOut);
    return {result: true, stderr: "", err: "", out: formattedOut, stdout: formattedOut, quotas: orgQuotas};
}
