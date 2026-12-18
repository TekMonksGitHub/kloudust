/**
 * listOrgVMChanges.js - Lists the VM changes (create, resize, delete, clone, IPs...), newest first.
 *
 * Params - 0 - org, empty for all orgs (only cloud admins can select it), 1 - project, empty for all,
 *  2 - from and 3 - to in epoch ms, 4 - page, from 0, 5 - page size, empty for every row,
 *  6 - operation (command name), empty for all
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const auditlog = require(`${KLOUD_CONSTANTS.LIBDIR}/auditlog.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Lists the VM changes
 * @param {array} params The incoming params, as documented above
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_usage)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [org_raw="", project="", from_raw, to_raw, page_raw, pagesize_raw, operation=""] = [...params];
    const isCloudAdmin = roleman.isCloudAdminLoggedIn(), org = isCloudAdmin ? org_raw : roleman.getCurrentOrg();
    const from = parseInt(from_raw) || 0, to = parseInt(to_raw) || Date.now();

    const allCounts = await auditlog.countVMChanges(from, to);
    const allowed = (allCounts || []).filter(change => isCloudAdmin || change.org == org);
    const inOrg = allowed.filter(change => !org || change.org == org);
    const inProject = inOrg.filter(change => !project || change.project == project);
    const filters = {orgs: distinct([org, ...allowed.map(change => change.org)]), projects: org ? distinct(inOrg.map(change => change.project)) : [],
        operations: distinct(inProject.map(change => change.command))};

    const counts = {}; let totalrows = 0;
    for (const {command, count} of inProject) if (!operation || command == operation) {
        counts[command] = (counts[command] || 0) + count; totalrows += count; }

    const page = parseInt(page_raw) || 0, pagesize = parseInt(pagesize_raw) || totalrows;
    const rows = allCounts && await auditlog.getVMChanges({org, project, operation, from, to, limit: pagesize, offset: page * pagesize});
    if (!rows) {const err = "Error reading the audit log"; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

    const out = `${totalrows} VM changes found.`;
    return {result: true, stdout: out, out, err: "", stderr: "", rows, page, pagesize, totalrows, counts, filters};
}

const distinct = values => [...new Set(values.filter(value => value))].sort();
