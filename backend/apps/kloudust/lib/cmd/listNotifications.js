/**
 * Lists notification settings visible to the current admin and form options.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);

module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.lookup_org)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const cloudAdmin = roleman.isCloudAdminLoggedIn();
    const org = KLOUD_CONSTANTS.env.org();
    const project = KLOUD_CONSTANTS.env.prj();
    const notifications = await dbAbstractor.listNotifications(org, project);
    if (!notifications) {const err = "Unable to list notification settings."; params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}

    const roles = cloudAdmin ? [KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN, KLOUD_CONSTANTS.ROLES.ORG_ADMIN, KLOUD_CONSTANTS.ROLES.USER] :
        [KLOUD_CONSTANTS.ROLES.ORG_ADMIN, KLOUD_CONSTANTS.ROLES.USER];
    const projects = [KLOUD_CONSTANTS.env.prj(), "*"].filter((project, index, all) => project && all.indexOf(project) == index);
    const orgs = cloudAdmin ? ["*", KLOUD_CONSTANTS.env.org()].filter((org, index, all) => org && all.indexOf(org) == index) : [];
    const commands = CMD_CONSTANTS.NOTIFIABLE_COMMANDS.map(command => ({value: command, label: command}));
    return {result: true, err: "", out: "", notifications, roles, projects, orgs,
        currentOrg: KLOUD_CONSTANTS.env.org(), currentProject: KLOUD_CONSTANTS.env.prj(), commands};
}
