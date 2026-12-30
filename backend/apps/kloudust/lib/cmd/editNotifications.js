/**
 * Creates, updates or deletes command completion notification settings.
 * Params - action, id, org, project, commands, roles.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */

const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const kdutils = require(`${KLOUD_CONSTANTS.LIBDIR}/utils.js`);

module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_org)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}

    const [action, id, orgRaw, projectRaw, commandsRaw, rolesRaw] = [...params];
    if (action == "delete") {
        if (!id || !await dbAbstractor.deleteNotification(id)) return _error("Unable to delete notification setting.", params);
        return {result: true, err: "", out: "Notification setting deleted."};
    }
    if (action != "save") return _error("Invalid notification action.", params);

    const cloudAdmin = roleman.isCloudAdminLoggedIn();
    const currentOrg = KLOUD_CONSTANTS.env.org();
    const org = cloudAdmin ? orgRaw : currentOrg;
    const currentProject = KLOUD_CONSTANTS.env.prj();
    const project = projectRaw;
    let commands = _array(commandsRaw), roles = _array(rolesRaw);
    if (commands.includes("*")) commands = ["*"];
    if (roles.includes("*")) roles = cloudAdmin ? Object.values(KLOUD_CONSTANTS.ROLES) :
        [KLOUD_CONSTANTS.ROLES.ORG_ADMIN, KLOUD_CONSTANTS.ROLES.USER];
    if (!commands.length || !roles.length) return _error("Choose at least one command and role.", params);
    if (!commands.every(command => command == "*" || CMD_CONSTANTS.NOTIFIABLE_COMMANDS.includes(command)))
        return _error("Invalid command.", params);
    if (!roles.every(role => role == KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN || role == KLOUD_CONSTANTS.ROLES.ORG_ADMIN ||
            role == KLOUD_CONSTANTS.ROLES.USER)) return _error("Invalid role.", params);

    if (cloudAdmin) {
        if (org != "*" && org != currentOrg) return _error("Cloud admins can only select all orgs or their current org.", params);
        if (project != "*" && project != currentProject)
            return _error("Cloud admins can only select all projects or their current project.", params);
    } else {
        if (!roleman.isOrgAdminLoggedIn() || (project != "*" && project != currentProject))
            return _error("Org admins can only set notifications for their current org and project.", params);
        if (roles.includes(KLOUD_CONSTANTS.ROLES.CLOUD_ADMIN)) return _error("Org admins cannot notify cloud admins.", params);
    }

    const notificationID = id || kdutils.nanoid("notification_");
    const saved = await dbAbstractor.saveNotification({id: notificationID, org, project, commands, roles,
        createdby: roleman.getCurrentuser()});
    if (!saved) return _error("Unable to save notification setting.", params);
    return {result: true, err: "", out: "Notification setting saved.", id: notificationID};
}

function _array(value) {
    const values = Array.isArray(value) ? value : value ? [value] : [];
    return values.flatMap(item => String(item).split(",")).map(item => item.trim()).filter(Boolean);
}
function _error(err, params) {params.consoleHandlers.LOGERROR(err); return CMD_CONSTANTS.FALSE_RESULT(err);}
