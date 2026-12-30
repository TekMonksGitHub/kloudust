/** 
 * deleteProject.js - Deletes the given project
 * 
 * Params - 0 - project name, only used if orgadmin or cloud admin is calling,
 *  1 - org - only used if cloud admin is calling
 * 
 * (C) 2020 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

/**
 * Deletes the given Project
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org)) { 
        params.consoleHandlers.LOGERROR("User is unauthorized for this operation."); return CMD_CONSTANTS.FALSE_RESULT(); }
    const project = roleman.getNormalizedProject(params[0]||KLOUD_CONSTANTS.env.prj());
    if(project === KLOUD_CONSTANTS.DEFAULT_PROJECT) { params.consoleHandlers.LOGWARN("Cannot delete project default."); return CMD_CONSTANTS.FALSE_RESULT("Cannot delete project default."); }
    const org = roleman.getNormalizedOrg(params[1]||KLOUD_CONSTANTS.env.org());
    const resourceChecks = [
        ["virtual machines", () => dbAbstractor.listVMsForOrgOrProject(["*"], org, project)],
        ["virtual networks", () => dbAbstractor.listVnets(project, org)],
        ["routers", () => dbAbstractor.listRouters(project, org)],
        ["load balancers", () => dbAbstractor.listLoadBalancers(project, org)],
        ["firewall rulesets", () => dbAbstractor.listFirewallRulesets(project, org)],
        ["snapshots", () => dbAbstractor.listSnapshots("*", project, org)]
    ];
    const resources = [];
    for (const [resourceType, getResources] of resourceChecks) {
        const found = await getResources();
        if (found === false) {
            const error = `Could not check project resources; ${project} was not deleted.`;
            params.consoleHandlers.LOGERROR(error);
            return CMD_CONSTANTS.FALSE_RESULT(error);
        }
        if (found?.length) resources.push(resourceType);
    }

    if (resources.length) {
        const resourceList = resources.length === 1 ? resources[0] : `${resources.slice(0, -1).join(", ")} and ${resources[resources.length - 1]}`;
        const error = `Project ${project} cannot be deleted because it still contains ${resourceList}. Delete these resources, then try again.`;
        params.consoleHandlers.LOGWARN(error);
        return CMD_CONSTANTS.FALSE_RESULT(error);
    }
    const result = {result: await dbAbstractor.deleteProject(project, org), err: "", out: ""};
    return CMD_CONSTANTS.RESULT_WITH_METADATA(result, `Project ${project} deleted from org ${org}`);
}